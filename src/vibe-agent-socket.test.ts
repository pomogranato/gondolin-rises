import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  MAX_READ_BYTES,
  VibeAgentSocketServer,
  type AgentSandbox,
  type SandboxExecResult,
} from "./vibe-agent-socket.ts";

const exec = promisify(execFile);
let nextId = 1;

type RpcResult = {
  protocolVersion: number;
  workspace: string;
  python: string;
  instructions: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  contentBase64: string | null;
};

type RpcError = {
  code: number;
  message: string;
  data: { timeoutSeconds: number };
};

type RpcReply = {
  jsonrpc: string;
  id: string | number | null;
  result?: RpcResult;
  error?: RpcError;
};

function resultOf(reply: RpcReply): RpcResult {
  assert.ok(reply.result, reply.error?.message);
  return reply.result;
}

function errorOf(reply: RpcReply): RpcError {
  assert.ok(reply.error);
  return reply.error;
}

class FakeSandbox implements AgentSandbox {
  initializeCalls = 0;
  executeCalls: { command: string; cwd: string; signal: AbortSignal }[] = [];
  readCalls: { path: string; maxBytes: number; signal: AbortSignal }[] = [];
  initializeResult = {
    workspace: "/work/project",
    python: "/usr/bin/python3",
    instructions: "Guest instructions",
  };
  executeResult: SandboxExecResult = {
    exitCode: 0,
    stdout: "out",
    stderr: "",
  };
  readResult: Buffer | null = Buffer.from("content");

  async initialize() {
    this.initializeCalls++;
    return this.initializeResult;
  }

  async execute(command: string, cwd: string, signal: AbortSignal) {
    this.executeCalls.push({ command, cwd, signal });
    return this.executeResult;
  }

  async readFile(filePath: string, maxBytes: number, signal: AbortSignal) {
    this.readCalls.push({ path: filePath, maxBytes, signal });
    return this.readResult;
  }
}

async function harness(
  run: (context: {
    sandbox: FakeSandbox;
    server: VibeAgentSocketServer;
    socketPath: string;
    directory: string;
  }) => Promise<void>,
) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "vibe-protocol-"));
  await chmod(directory, 0o755);
  const socketPath = path.join(directory, "s.sock");
  const sandbox = new FakeSandbox();
  const server = new VibeAgentSocketServer(socketPath, sandbox);
  await server.listen();
  try {
    await run({ sandbox, server, socketPath, directory });
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
}

async function rawRequest(
  socketPath: string,
  line: string,
): Promise<RpcReply> {
  return new Promise<RpcReply>((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("socket request timed out"));
    }, 2000);
    socket.on("connect", () => socket.write(line));
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", () => {
      clearTimeout(timer);
      const text = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(JSON.parse(text) as RpcReply);
      } catch (error) {
        reject(error);
      }
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function request(
  socketPath: string,
  method: string,
  params: unknown,
): Promise<RpcReply> {
  const id = nextId++;
  return rawRequest(
    socketPath,
    `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
  );
}

async function initialize(socketPath: string) {
  return request(socketPath, "agent/initialize", {
    protocolVersion: 2,
    vibeVersion: "3.2.10",
  });
}

test("handshake, execute, read, and unknown method follow protocol v2", async () => {
  await harness(async ({ sandbox, socketPath }) => {
    const initialized = await initialize(socketPath);
    assert.equal(initialized.jsonrpc, "2.0");
    assert.deepEqual(resultOf(initialized), {
      protocolVersion: 2,
      workspace: "/work/project",
      python: "/usr/bin/python3",
      instructions: "Guest instructions",
    });

    sandbox.executeResult = { exitCode: 7, stdout: "bad", stderr: "error" };
    const executed = await request(socketPath, "sandbox/execute", {
      command: "exit 7",
      cwd: "/work/project",
      timeout: null,
    });
    const executeResult = resultOf(executed);
    assert.equal(executeResult.exitCode, 7);
    assert.equal(executeResult.stdout, "bad");
    assert.equal(executeResult.stderr, "error");
    assert.equal(sandbox.executeCalls[0].command, "exit 7");
    assert.equal(sandbox.executeCalls[0].cwd, "/work/project");

    const read = await request(socketPath, "sandbox/readFile", {
      path: "/work/project/a.txt",
      maxBytes: 1024,
    });
    const content = resultOf(read).contentBase64;
    if (typeof content !== "string") assert.fail("Missing read content");
    assert.equal(Buffer.from(content, "base64").toString(), "content");
    assert.equal(sandbox.readCalls[0].maxBytes, 1024);

    const unknown = await request(socketPath, "tools/call", {});
    assert.equal(errorOf(unknown).code, -32601);
  });
});

test("socket directory and socket have owner-only permissions", async () => {
  await harness(async ({ directory, socketPath }) => {
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    assert.equal((await stat(socketPath)).mode & 0o777, 0o600);
  });
});

test("requests run concurrently", { timeout: 2000 }, async () => {
  await harness(async ({ sandbox, socketPath }) => {
    await initialize(socketPath);
    const bothStarted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let active = 0;
    let peak = 0;
    sandbox.execute = async (command, cwd, signal) => {
      sandbox.executeCalls.push({ command, cwd, signal });
      active++;
      peak = Math.max(peak, active);
      if (sandbox.executeCalls.length === 2) bothStarted.resolve();
      await release.promise;
      active--;
      return { exitCode: 0, stdout: command, stderr: "" };
    };
    const first = request(socketPath, "sandbox/execute", {
      command: "first",
      cwd: "/",
      timeout: null,
    });
    const second = request(socketPath, "sandbox/execute", {
      command: "second",
      cwd: "/",
      timeout: null,
    });
    await bothStarted.promise;
    release.resolve();
    const replies = await Promise.all([first, second]);
    assert.deepEqual(
      replies.map((reply) => resultOf(reply).stdout).sort(),
      ["first", "second"],
    );
    assert.equal(peak, 2);
  });
});

test("execute timeout aborts guest exec and returns -32001", async () => {
  await harness(async ({ sandbox, socketPath }) => {
    await initialize(socketPath);
    const aborted = Promise.withResolvers<void>();
    sandbox.execute = async (_command, _cwd, signal) => {
      sandbox.executeCalls.push({
        command: "sleep 10",
        cwd: "/",
        signal,
      });
      signal.addEventListener(
        "abort",
        () => {
          aborted.resolve();
        },
        { once: true },
      );
      await new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => reject(new Error("exec aborted")),
          { once: true },
        );
      });
      throw new Error("unreachable");
    };
    const reply = await request(socketPath, "sandbox/execute", {
      command: "sleep 10",
      cwd: "/",
      timeout: 0.02,
    });
    const error = errorOf(reply);
    assert.equal(error.code, -32001);
    assert.equal(error.data.timeoutSeconds, 0.02);
    await aborted.promise;
  });
});

test("real sandbox failure is not misreported as command timeout", async () => {
  await harness(async ({ sandbox, socketPath }) => {
    await initialize(socketPath);
    sandbox.execute = async () => {
      throw new Error("VM connection lost");
    };
    const reply = await request(socketPath, "sandbox/execute", {
      command: "true",
      cwd: "/",
      timeout: 1,
    });
    const error = errorOf(reply);
    assert.equal(error.code, -32603);
    assert.match(error.message, /VM connection lost/);
  });
});

test("read limits are validated before guest access", async () => {
  await harness(async ({ sandbox, socketPath }) => {
    await initialize(socketPath);
    for (const maxBytes of [-1, 1.5, MAX_READ_BYTES + 1]) {
      const reply = await request(socketPath, "sandbox/readFile", {
        path: "/work/project/a.txt",
        maxBytes,
      });
      assert.equal(errorOf(reply).code, -32602);
    }
    assert.equal(sandbox.readCalls.length, 0);
    sandbox.readResult = null;
    const missing = await request(socketPath, "sandbox/readFile", {
      path: "/missing",
      maxBytes: 0,
    });
    assert.equal(resultOf(missing).contentBase64, null);
  });
});

test("malformed JSON and invalid params return JSON-RPC errors", async () => {
  await harness(async ({ socketPath }) => {
    const malformed = await rawRequest(socketPath, "not-json\n");
    assert.equal(errorOf(malformed).code, -32600);
    assert.equal(malformed.id, null);

    const invalid = await request(socketPath, "agent/initialize", {
      protocolVersion: 1,
      vibeVersion: "old",
    });
    assert.equal(errorOf(invalid).code, -32602);

    await initialize(socketPath);
    const wrongParams = await request(socketPath, "sandbox/execute", {
      command: 42,
      cwd: "/",
      timeout: null,
    });
    assert.equal(errorOf(wrongParams).code, -32602);
  });
});

test("client disconnect aborts active guest exec", async () => {
  await harness(async ({ sandbox, socketPath }) => {
    await initialize(socketPath);
    const started = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    sandbox.execute = async (_command, _cwd, signal) => {
      started.resolve();
      signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      await new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => reject(new Error("exec aborted")),
          { once: true },
        );
      });
      throw new Error("unreachable");
    };
    const socket = net.createConnection(socketPath);
    await new Promise<void>((resolve) => socket.on("connect", resolve));
    socket.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 999,
        method: "sandbox/execute",
        params: { command: "sleep 10", cwd: "/", timeout: null },
      })}\n`,
    );
    await started.promise;
    socket.destroy();
    await aborted.promise;
  });
});

test("close aborts active requests and is idempotent", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "vibe-close-"));
  const socketPath = path.join(directory, "s.sock");
  const sandbox = new FakeSandbox();
  const server = new VibeAgentSocketServer(socketPath, sandbox);
  await server.listen();
  await initialize(socketPath);
  const started = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  sandbox.execute = async (_command, _cwd, signal) => {
    started.resolve();
    signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    await new Promise((_resolve, reject) => {
      signal.addEventListener(
        "abort",
        () => reject(new Error("exec aborted")),
        { once: true },
      );
    });
    throw new Error("unreachable");
  };
  const pending = request(socketPath, "sandbox/execute", {
    command: "sleep 10",
    cwd: "/",
    timeout: null,
  }).catch(() => null);
  await started.promise;
  await Promise.all([server.close(), server.close()]);
  await aborted.promise;
  await pending;
  await rm(directory, { recursive: true, force: true });
});

test("close during listen leaves no listener behind", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "vibe-listen-close-"));
  const socketPath = path.join(directory, "s.sock");
  const moduleUrl = pathToFileURL(
    path.join(process.cwd(), "src/vibe-agent-socket.ts"),
  ).href;
  const script = `
    import net from "node:net";
    import { VibeAgentSocketServer } from ${JSON.stringify(moduleUrl)};
    const server = new VibeAgentSocketServer(${JSON.stringify(socketPath)}, {});
    const listening = server.listen();
    const closing = server.close();
    await closing;
    await listening.catch(() => {});
    const connected = await new Promise((resolve) => {
      const socket = net.createConnection(${JSON.stringify(socketPath)});
      const timer = setTimeout(() => {
        socket.destroy();
        resolve(false);
      }, 500);
      socket.once("connect", () => {
        clearTimeout(timer);
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
    process.exit(connected ? 1 : 0);
  `;
  try {
    await exec(process.execPath, ["--input-type=module", "--eval", script], {
      timeout: 3000,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
