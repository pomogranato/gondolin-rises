import assert from "node:assert/strict";
import { writeFile, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { VibeAgentSocketServer } from "./vibe-agent-socket.ts";
import { createPrivateSocketDirectory } from "./vibe-cli.ts";

const enabled = process.env.GONDOLIN_VIBE_REAL_TEST === "1";
let nextId = 1;

type RpcResult = {
  protocolVersion: number;
  workspace: string;
  python: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  contentBase64: string | null;
};

type RpcReply = {
  result?: RpcResult;
  error?: {
    code: number;
    message: string;
    data?: { timeoutSeconds?: number };
  };
};

async function request(
  socketPath: string,
  method: string,
  params: unknown,
): Promise<RpcReply> {
  return new Promise<RpcReply>((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Real VM request timed out: ${method}`));
    }, 90000);
    socket.on("connect", () => {
      socket.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params })}\n`,
      );
    });
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", () => {
      clearTimeout(timer);
      resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as RpcReply);
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

async function execute(
  socketPath: string,
  command: string,
  cwd: string,
  timeout: number | null,
): Promise<RpcResult> {
  const reply = await request(socketPath, "sandbox/execute", {
    command,
    cwd,
    timeout,
  });
  assert.ok(reply.result, reply.error?.message);
  return reply.result;
}

async function readContent(
  socketPath: string,
  filePath: string,
  maxBytes = 1024,
): Promise<Buffer | null> {
  const reply = await request(socketPath, "sandbox/readFile", {
    path: filePath,
    maxBytes,
  });
  assert.ok(reply.result, reply.error?.message);
  const encoded = reply.result.contentBase64;
  if (encoded === null) return null;
  if (typeof encoded !== "string") {
    throw new Error("Real readFile reply omitted contentBase64");
  }
  return Buffer.from(encoded, "base64");
}

test(
  "real Gondolin VM isolates host files, bounds output, and kills process groups",
  { skip: !enabled, timeout: 240000 },
  async () => {
    const { createConfiguredVibeSandbox } = await import("./vibe-config.ts");
    const configDir =
      process.env.GONDOLIN_RISES_CONFIG_DIR ??
      path.join(
        process.env.VIBE_HOME ?? path.join(os.homedir(), ".vibe"),
        "gondolin-rises",
      );
    const sandbox = await createConfiguredVibeSandbox({
      configDir,
      notify: (message) => console.error(message),
    });
    let directory: string | undefined;
    let server: VibeAgentSocketServer | undefined;
    try {
      await sandbox.initialize();
      directory = await createPrivateSocketDirectory(sandbox.hostMountRoots());
      const socketPath = path.join(directory, "s.sock");
      server = new VibeAgentSocketServer(socketPath, sandbox);
      await server.listen();
      const initialized = await request(socketPath, "agent/initialize", {
        protocolVersion: 2,
        vibeVersion: "real-integration-test",
      });
      assert.ok(initialized.result, initialized.error?.message);
      assert.equal(initialized.result.protocolVersion, 2);
      assert.equal(initialized.result.workspace, process.cwd());
      assert.ok(initialized.result.python);
      const python = initialized.result.python;

      const hostOnly = path.join(directory, "host-only-marker");
      await writeFile(hostOnly, "host secret");
      const isolated = await execute(
        socketPath,
        `test ! -e ${shellQuote(hostOnly)}`,
        process.cwd(),
        10,
      );
      assert.equal(isolated.exitCode, 0, isolated.stderr);
      assert.equal(await readContent(socketPath, hostOnly), null);

      const guestFile = `/tmp/vibe-real-${process.pid}.txt`;
      const written = await execute(
        socketPath,
        `printf guest-content > ${shellQuote(guestFile)}`,
        process.cwd(),
        10,
      );
      assert.equal(written.exitCode, 0, written.stderr);
      assert.equal(
        (await readContent(socketPath, guestFile))?.toString(),
        "guest-content",
      );
      assert.equal(
        (await readContent(socketPath, guestFile, 3))?.toString(),
        "gue",
      );

      const guestLink = `/tmp/vibe-real-${process.pid}-link.txt`;
      const guestDirectory = `/tmp/vibe-real-${process.pid}-dir`;
      const guestFifo = `/tmp/vibe-real-${process.pid}-fifo`;
      const specialFiles = await execute(
        socketPath,
        [
          `ln -sf ${shellQuote(guestFile)} ${shellQuote(guestLink)}`,
          `mkdir -p ${shellQuote(guestDirectory)}`,
          `mkfifo ${shellQuote(guestFifo)}`,
        ].join("; "),
        process.cwd(),
        10,
      );
      assert.equal(specialFiles.exitCode, 0, specialFiles.stderr);
      assert.equal(
        (await readContent(socketPath, guestLink))?.toString(),
        "guest-content",
      );
      assert.equal(await readContent(socketPath, guestDirectory), null);
      assert.equal(await readContent(socketPath, guestFifo), null);

      const pidFile = `/tmp/vibe-real-${process.pid}.pid`;
      const timedOut = await request(socketPath, "sandbox/execute", {
        command: `sleep 30 & echo $! > ${shellQuote(pidFile)}; wait`,
        cwd: process.cwd(),
        timeout: 1,
      });
      assert.ok(timedOut.error);
      assert.equal(timedOut.error.code, -32001);
      const pidContent = await readContent(socketPath, pidFile, 64);
      assert.ok(pidContent);
      const pid = Number(pidContent.toString().trim());
      assert.ok(Number.isInteger(pid) && pid > 0);
      let stopped = false;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const alive = await execute(
          socketPath,
          `kill -0 ${pid} 2>/dev/null`,
          process.cwd(),
          5,
        );
        if (alive.exitCode !== 0) {
          stopped = true;
          break;
        }
        await delay(50);
      }
      assert.equal(stopped, true, "background child survived timeout");

      const program =
        'import sys; sys.stdout.buffer.write(b"x"*(10*1024*1024+1))';
      const capped = await request(socketPath, "sandbox/execute", {
        command: `${shellQuote(python)} -c ${shellQuote(program)}`,
        cwd: process.cwd(),
        timeout: 30,
      });
      assert.ok(capped.error);
      assert.equal(capped.error.code, -32603);
      assert.match(capped.error.message, /combined output cap/);
      const responsive = await execute(
        socketPath,
        "printf responsive",
        process.cwd(),
        10,
      );
      assert.equal(responsive.exitCode, 0, responsive.stderr);
      assert.equal(responsive.stdout, "responsive");
    } finally {
      await server?.close();
      await sandbox.close();
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  },
);
