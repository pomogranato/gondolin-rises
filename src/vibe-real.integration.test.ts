import assert from "node:assert/strict";
import { writeFile, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { VibeAgentSocketServer } from "./vibe-agent-socket.ts";
import { createPrivateSocketDirectory } from "./vibe-cli.ts";

const enabled = process.env.GONDOLIN_VIBE_REAL_TEST === "1";
let nextId = 1;

async function request(socketPath: string, method: string, params: unknown) {
  return new Promise<any>((resolve, reject) => {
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
      resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

test(
  "real Gondolin VM isolates host files and kills timed-out process group",
  { skip: !enabled, timeout: 180000 },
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
      assert.equal(initialized.result.protocolVersion, 2);
      assert.equal(initialized.result.workspace, process.cwd());
      assert.ok(initialized.result.python);

      const hostOnly = path.join(directory, "host-only-marker");
      await writeFile(hostOnly, "host secret");
      const isolated = await request(socketPath, "sandbox/execute", {
        command: `test ! -e ${JSON.stringify(hostOnly)}`,
        cwd: process.cwd(),
        timeout: 10,
      });
      assert.equal(isolated.result.exitCode, 0, isolated.result.stderr);
      const hidden = await request(socketPath, "sandbox/readFile", {
        path: hostOnly,
        maxBytes: 1024,
      });
      assert.equal(hidden.result.contentBase64, null);

      const guestFile = `/tmp/vibe-real-${process.pid}.txt`;
      const written = await request(socketPath, "sandbox/execute", {
        command: `printf guest-content > ${JSON.stringify(guestFile)}`,
        cwd: process.cwd(),
        timeout: 10,
      });
      assert.equal(written.result.exitCode, 0, written.result.stderr);
      const read = await request(socketPath, "sandbox/readFile", {
        path: guestFile,
        maxBytes: 1024,
      });
      assert.equal(
        Buffer.from(read.result.contentBase64, "base64").toString(),
        "guest-content",
      );

      const pidFile = `/tmp/vibe-real-${process.pid}.pid`;
      const timedOut = await request(socketPath, "sandbox/execute", {
        command: `sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait`,
        cwd: process.cwd(),
        timeout: 0.1,
      });
      assert.equal(timedOut.error.code, -32001);
      const pidRead = await request(socketPath, "sandbox/readFile", {
        path: pidFile,
        maxBytes: 64,
      });
      const pid = Number(
        Buffer.from(pidRead.result.contentBase64, "base64").toString().trim(),
      );
      assert.ok(Number.isInteger(pid) && pid > 0);
      const alive = await request(socketPath, "sandbox/execute", {
        command: `kill -0 ${pid} 2>/dev/null`,
        cwd: process.cwd(),
        timeout: 5,
      });
      assert.notEqual(alive.result.exitCode, 0, "background child survived timeout");
    } finally {
      await server?.close();
      await sandbox.close();
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  },
);
