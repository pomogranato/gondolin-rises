import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { SandboxExecResult } from "./vibe-agent-socket.ts";
import {
  createPrivateSocketDirectory,
  parseVibeCliArgs,
  runVibeCli,
  VibeCliUsageError,
  type VibeChildProcess,
  type VibeCliSandbox,
} from "./vibe-cli.ts";

test("parse wrapper config, prompt, help, and update mode", () => {
  assert.deepEqual(
    parseVibeCliArgs(
      ["--gondolin-config-dir", "/cfg", "-p", "hello", "--max-turns", "2"],
      {},
      "/home/test",
    ),
    {
      configDir: "/cfg",
      updateImage: false,
      help: false,
      vibeArgs: ["-p", "hello", "--max-turns", "2"],
    },
  );
  assert.equal(
    parseVibeCliArgs(["-p", "hello"], { VIBE_HOME: "/vibe" }, "/home/test")
      .configDir,
    "/vibe/gondolin-rises",
  );
  assert.equal(
    parseVibeCliArgs(
      ["--prompt-file", "prompt.txt"],
      { GONDOLIN_RISES_CONFIG_DIR: "/env-config", VIBE_HOME: "/vibe" },
      "/home/test",
    ).configDir,
    "/env-config",
  );
  assert.equal(parseVibeCliArgs(["--help"], {}, "/home/test").help, true);
  assert.deepEqual(
    parseVibeCliArgs(["--gondolin-update-image"], {}, "/home/test"),
    {
      configDir: "/home/test/.vibe/gondolin-rises",
      updateImage: true,
      help: false,
      vibeArgs: [],
    },
  );
});

test("parse rejects missing prompt, host socket, incompatible options, and mixed update", () => {
  for (const args of [
    [],
    ["--max-turns", "2"],
    ["-p", "hello", "--agent-socket", "/tmp/host.sock"],
    ["-p", "hello", "--workdir", "/other"],
    ["-p", "hello", "--worktree"],
    ["-p", "hello", "--add-dir", "/other"],
    ["-p", "hello", "--continue"],
    ["-p", "hello", "-c"],
    ["--gondolin-update-image", "-p", "hello"],
  ]) {
    assert.throws(() => parseVibeCliArgs(args, {}, "/home/test"), VibeCliUsageError);
  }
});

test("parse accepts attached prompt values and rejects clustered continue", () => {
  for (const args of [["-phello"], ["-p=hello"], ["--prompt=hello"]]) {
    assert.deepEqual(parseVibeCliArgs(args, {}, "/home/test").vibeArgs, args);
  }
  assert.throws(
    () => parseVibeCliArgs(["-cphello"], {}, "/home/test"),
    /continue|incompatible/i,
  );
});

test("private socket directory skips host mounts and uses owner-only mode", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe-socket-test-"));
  const mounted = path.join(root, "mounted");
  const safe = path.join(root, "safe");
  await mkdir(mounted);
  await mkdir(safe);
  let directory: string | undefined;
  try {
    directory = await createPrivateSocketDirectory([mounted], [mounted, safe]);
    assert.equal(path.dirname(directory), safe);
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    assert.ok(Buffer.byteLength(path.join(directory, "s.sock")) <= 103);
    await assert.rejects(
      createPrivateSocketDirectory([mounted], [mounted]),
      /No safe short socket directory/,
    );
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

class FakeCliSandbox implements VibeCliSandbox {
  initializeCalls = 0;
  closeCalls = 0;
  failInitialize = false;

  async initialize() {
    this.initializeCalls++;
    if (this.failInitialize) throw new Error("VM unavailable");
    return {
      workspace: "/host/project",
      python: "/usr/bin/python3",
    };
  }

  async execute(): Promise<SandboxExecResult> {
    return { exitCode: 0, stdout: "guest", stderr: "" };
  }

  async readFile(): Promise<Buffer | null> {
    return Buffer.from("guest");
  }

  hostMountRoots(): readonly string[] {
    return [];
  }

  async close() {
    this.closeCalls++;
  }
}

class FakeChild extends EventEmitter implements VibeChildProcess {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killCalls: NodeJS.Signals[] = [];

  kill(signal: NodeJS.Signals = "SIGTERM") {
    this.killCalls.push(signal);
    this.signalCode = signal;
    queueMicrotask(() => this.emit("exit", null, signal));
    return true;
  }

  finish(code: number) {
    this.exitCode = code;
    queueMicrotask(() => this.emit("exit", code, null));
  }
}

type InitializeReply = { result: { workspace: string } };

async function socketRequest(socketPath: string): Promise<InitializeReply> {
  return new Promise<InitializeReply>((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const chunks: Buffer[] = [];
    socket.on("connect", () => {
      socket.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "agent/initialize",
          params: { protocolVersion: 2, vibeVersion: "test" },
        })}\n`,
      );
    });
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", () =>
      resolve(
        JSON.parse(Buffer.concat(chunks).toString()) as InitializeReply,
      ),
    );
    socket.on("error", reject);
  });
}

test("wrapper starts sandbox, serves socket to Vibe child, and cleans up", async () => {
  const sandbox = new FakeCliSandbox();
  const child = new FakeChild();
  let spawned = false;
  let socketDirectory = "";
  let receivedArgs: readonly string[] = [];
  const errors: string[] = [];
  const code = await runVibeCli(["-p", "hello", "--output", "json"], {
    createSandbox: () => sandbox,
    spawnProcess: (_command, args) => {
      spawned = true;
      assert.equal(sandbox.initializeCalls, 1);
      receivedArgs = args;
      const socketPath = args[args.indexOf("--agent-socket") + 1];
      assert.ok(socketPath);
      socketDirectory = path.dirname(socketPath);
      void socketRequest(socketPath).then((reply) => {
        assert.equal(reply.result.workspace, "/host/project");
        child.finish(0);
      }, (error) => child.emit("error", error));
      return child;
    },
    stderr: (message) => errors.push(message),
  });
  assert.equal(code, 0);
  assert.equal(spawned, true);
  assert.deepEqual(receivedArgs.slice(0, 2), ["-p", "hello"]);
  assert.equal(receivedArgs.includes("--output"), true);
  assert.equal(sandbox.closeCalls, 1);
  await assert.rejects(stat(socketDirectory), /ENOENT/);
  assert.deepEqual(errors, []);
});

test("wrapper preserves Vibe exit code and closes sandbox", async () => {
  const sandbox = new FakeCliSandbox();
  const child = new FakeChild();
  const code = await runVibeCli(["-p", "hello"], {
    createSandbox: () => sandbox,
    spawnProcess: () => {
      child.finish(7);
      return child;
    },
    stderr: () => {},
  });
  assert.equal(code, 7);
  assert.equal(sandbox.closeCalls, 1);
});

test("startup failure never spawns Vibe and returns infrastructure failure", async () => {
  const sandbox = new FakeCliSandbox();
  sandbox.failInitialize = true;
  let spawned = false;
  const errors: string[] = [];
  const code = await runVibeCli(["-p", "hello"], {
    createSandbox: () => sandbox,
    spawnProcess: () => {
      spawned = true;
      return new FakeChild();
    },
    stderr: (message) => errors.push(message),
  });
  assert.equal(code, 2);
  assert.equal(spawned, false);
  assert.equal(sandbox.closeCalls, 1);
  assert.match(errors.join("\n"), /VM unavailable/);
});

test("non-Unix host fails before sandbox creation", async () => {
  let sandboxCreated = false;
  const errors: string[] = [];
  const code = await runVibeCli(["-p", "hello"], {
    platform: "win32",
    createSandbox: () => {
      sandboxCreated = true;
      return new FakeCliSandbox();
    },
    stderr: (message) => errors.push(message),
  });
  assert.equal(code, 1);
  assert.equal(sandboxCreated, false);
  assert.match(errors.join("\n"), /Unix/);
});

test("wrapper forwards signals and preserves Vibe exit code", async () => {
  const sandbox = new FakeCliSandbox();
  const child = new FakeChild();
  const signals = new EventEmitter();
  child.kill = (signal: NodeJS.Signals = "SIGTERM") => {
    child.killCalls.push(signal);
    return true;
  };
  const code = await runVibeCli(["-p", "hello"], {
    signals,
    createSandbox: () => sandbox,
    spawnProcess: () => {
      setTimeout(() => signals.emit("SIGTERM"), 5);
      setTimeout(() => child.finish(3), 20);
      return child;
    },
    stderr: () => {},
  });
  assert.equal(code, 3);
  assert.deepEqual(child.killCalls, ["SIGTERM"]);
  assert.equal(sandbox.closeCalls, 1);
});

test("update mode and help do not start sandbox", async () => {
  let sandboxCreated = false;
  const output: string[] = [];
  const dependencies = {
    homeDir: "/home/test",
    env: {},
    createSandbox: () => {
      sandboxCreated = true;
      return new FakeCliSandbox();
    },
    stdout: (message: string) => output.push(message),
    stderr: () => {},
  };
  assert.equal(
    await runVibeCli(["--gondolin-update-image"], {
      ...dependencies,
      updateImage: async (configDir) => {
        assert.equal(configDir, "/home/test/.vibe/gondolin-rises");
        return "/cache/image";
      },
    }),
    0,
  );
  assert.equal(
    await runVibeCli(["--help"], dependencies),
    0,
  );
  assert.equal(sandboxCreated, false);
  assert.match(output.join("\n"), /\/cache\/image/);
  assert.match(output.join("\n"), /gondolin-vibe/);
});

test("usage errors return 1 without starting sandbox", async () => {
  let sandboxCreated = false;
  const errors: string[] = [];
  const code = await runVibeCli([], {
    createSandbox: () => {
      sandboxCreated = true;
      return new FakeCliSandbox();
    },
    stderr: (message) => errors.push(message),
  });
  assert.equal(code, 1);
  assert.equal(sandboxCreated, false);
  assert.match(errors.join("\n"), /requires.*-p|prompt/i);
});

test("wrapper sends every sandbox notice level to stderr", async () => {
  const sandbox = new FakeCliSandbox();
  const child = new FakeChild();
  const errors: string[] = [];
  const output: string[] = [];
  const code = await runVibeCli(["-p", "hello"], {
    createSandbox: ({ notify }) => {
      notify("information", "info");
      notify("warning", "warning");
      notify("error", "error");
      return sandbox;
    },
    spawnProcess: () => {
      child.finish(0);
      return child;
    },
    stdout: (message) => output.push(message),
    stderr: (message) => errors.push(message),
  });
  assert.equal(code, 0);
  assert.deepEqual(output, []);
  assert.match(errors.join("\n"), /information/);
  assert.match(errors.join("\n"), /warning/);
  assert.match(errors.join("\n"), /error/);
});
