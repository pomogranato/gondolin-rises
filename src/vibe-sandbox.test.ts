import assert from "node:assert/strict";
import { test } from "node:test";
import type { SandboxExecResult } from "./vibe-agent-socket.ts";
import {
  GUEST_READ_FILE_SCRIPT,
  GondolinVibeSandbox,
  type GondolinVmLike,
} from "./vibe-sandbox.ts";

type ExecCall = {
  command: string | string[];
  options: {
    cwd?: string;
    signal?: AbortSignal;
    killSignal?: string;
    stdout?: string;
    stderr?: string;
    windowBytes?: number;
  };
};

class FakeVm implements GondolinVmLike {
  calls: ExecCall[] = [];
  killCalls: (string | undefined)[] = [];
  handler: (call: ExecCall) => Promise<SandboxExecResult> = async () => ({
    exitCode: 0,
    stdout: "",
    stderr: "",
  });

  exec(command: string | string[], options: ExecCall["options"]) {
    const call = { command, options };
    this.calls.push(call);
    const result = this.handler(call);
    return Object.assign(result, {
      output: async function* () {
        const resolved = await result;
        if (resolved.stdout) {
          yield {
            stream: "stdout" as const,
            data: Buffer.from(resolved.stdout),
          };
        }
        if (resolved.stderr) {
          yield {
            stream: "stderr" as const,
            data: Buffer.from(resolved.stderr),
          };
        }
      },
      kill: (signal?: string) => {
        this.killCalls.push(signal);
        return true;
      },
    });
  }
}

function pythonResult(executable = "/usr/bin/python3"): SandboxExecResult {
  return { exitCode: 0, stdout: `${executable}\n`, stderr: "" };
}

function setup(
  handler?: (call: ExecCall) => Promise<SandboxExecResult>,
  instructions = "Guest instructions",
) {
  const vm = new FakeVm();
  vm.handler = async (call) => {
    if (handler) return handler(call);
    if (
      Array.isArray(call.command) &&
      call.command[0] === "/bin/sh" &&
      call.command[2]?.includes("command -v python3")
    ) {
      return pythonResult();
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  let ensureCalls = 0;
  let closeCalls = 0;
  const sandbox = new GondolinVibeSandbox({
    localCwd: "/host/project",
    ensureVm: async () => {
      ensureCalls++;
      return { vm, mountRoots: ["/host/shared"] };
    },
    closeVm: async () => {
      closeCalls++;
    },
    instructions,
  });
  return {
    vm,
    sandbox,
    ensureCalls: () => ensureCalls,
    closeCalls: () => closeCalls,
  };
}

test("concurrent initialize shares VM startup and Python detection", async () => {
  const h = setup();
  const [first, second] = await Promise.all([
    h.sandbox.initialize(),
    h.sandbox.initialize(),
  ]);
  assert.deepEqual(first, {
    workspace: "/host/project",
    python: "/usr/bin/python3",
    instructions: "Guest instructions",
  });
  assert.deepEqual(second, first);
  assert.equal(h.ensureCalls(), 1);
  assert.equal(h.vm.calls.length, 1);
  assert.deepEqual(h.sandbox.hostMountRoots(), [
    "/host/project",
    "/host/shared",
  ]);
  await h.sandbox.close();
});

test("Python detection falls back from python3 to python", async () => {
  const h = setup(async (call) => {
    const script = Array.isArray(call.command) ? call.command[2] : "";
    if (script?.includes("command -v python3")) {
      return { exitCode: 1, stdout: "", stderr: "missing" };
    }
    if (script?.includes("command -v python")) return pythonResult("/bin/python");
    return { exitCode: 0, stdout: "", stderr: "" };
  });
  const initialized = await h.sandbox.initialize();
  assert.equal(initialized.python, "/bin/python");
  assert.equal(h.vm.calls.length, 2);
  await h.sandbox.close();
});

test("missing Python fails with custom-image guidance", async () => {
  const h = setup(async () => ({
    exitCode: 1,
    stdout: "",
    stderr: "not found",
  }));
  await assert.rejects(h.sandbox.initialize(), /python3.*gondolin-build-config\.json.*gondolin-vibe --gondolin-update-image/s);
  await h.sandbox.close();
});

test("execute uses guest sh, preserves nonzero result, and passes kill signal", async () => {
  const h = setup();
  await h.sandbox.initialize();
  h.vm.handler = async () => ({
    exitCode: 23,
    stdout: "out",
    stderr: "err",
  });
  const controller = new AbortController();
  const result = await h.sandbox.execute(
    "exit 23",
    "/host/project",
    controller.signal,
  );
  assert.deepEqual(result, { exitCode: 23, stdout: "out", stderr: "err" });
  const call = h.vm.calls.at(-1);
  assert.ok(call);
  assert.deepEqual(call.command, ["/bin/sh", "-c", "exit 23"]);
  assert.equal(call.options.cwd, "/host/project");
  assert.equal(call.options.killSignal, "SIGKILL");
  assert.equal(call.options.signal, controller.signal);
  await h.sandbox.close();
});

test("execute bounds streamed output and kills guest process group", async () => {
  const h = setup();
  await h.sandbox.initialize();
  h.vm.handler = async () => ({
    exitCode: 0,
    stdout: "x".repeat(10 * 1024 * 1024 + 1),
    stderr: "",
  });
  await assert.rejects(
    h.sandbox.execute("generate-output", "/", new AbortController().signal),
    /combined output|output cap/i,
  );
  const call = h.vm.calls.at(-1);
  assert.equal(call?.options.stdout, "pipe");
  assert.equal(call?.options.stderr, "pipe");
  assert.equal(h.vm.killCalls.at(-1), "SIGKILL");
  await h.sandbox.close();
});

test("output cap waits for killed exec result", { timeout: 2000 }, async () => {
  const h = setup();
  await h.sandbox.initialize();
  const result = Promise.withResolvers<SandboxExecResult>();
  const killed = Promise.withResolvers<void>();
  const process = Object.assign(result.promise, {
    output: async function* () {
      yield {
        stream: "stdout" as const,
        data: Buffer.alloc(10 * 1024 * 1024 + 1),
      };
    },
    kill: (_signal?: string) => {
      killed.resolve();
      return true;
    },
  });
  h.vm.exec = () => process;
  let settled = false;
  const executing = h.sandbox.execute(
    "generate-output",
    "/",
    new AbortController().signal,
  );
  const observed = executing.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await killed.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  result.resolve({ exitCode: 137, stdout: "", stderr: "" });
  await assert.rejects(executing, /combined output cap/);
  await observed;
  await h.sandbox.close();
});

test("exec failure waits for output stream settlement", { timeout: 2000 }, async () => {
  const h = setup();
  await h.sandbox.initialize();
  const result = Promise.withResolvers<SandboxExecResult>();
  const outputStarted = Promise.withResolvers<void>();
  const finishOutput = Promise.withResolvers<void>();
  const process = Object.assign(result.promise, {
    output: async function* () {
      outputStarted.resolve();
      await finishOutput.promise;
    },
    kill: (_signal?: string) => true,
  });
  h.vm.exec = () => process;
  let settled = false;
  const executing = h.sandbox.execute(
    "output",
    "/",
    new AbortController().signal,
  );
  const observed = executing.catch(() => {
    settled = true;
  });
  await outputStarted.promise;
  result.reject(new Error("VM connection lost"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  finishOutput.resolve();
  await assert.rejects(executing, /VM connection lost/);
  await observed;
  await h.sandbox.close();
});

test("output stream failure kills exec and waits for its result", async () => {
  const h = setup();
  await h.sandbox.initialize();
  const result = Promise.withResolvers<SandboxExecResult>();
  const process = Object.assign(result.promise, {
    output: async function* () {
      yield { stream: "stdout" as const, data: Buffer.from("partial") };
      throw new Error("output stream lost");
    },
    kill: (signal?: string) => {
      h.vm.killCalls.push(signal);
      return true;
    },
  });
  h.vm.exec = () => process;
  let settled = false;
  const executing = h.sandbox.execute(
    "output",
    "/",
    new AbortController().signal,
  );
  const observed = executing.catch(() => {
    settled = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(h.vm.killCalls.at(-1), "SIGKILL");
  assert.equal(settled, false);
  result.resolve({ exitCode: 137, stdout: "", stderr: "" });
  await assert.rejects(executing, /output stream lost/);
  await observed;
  await h.sandbox.close();
});

test("streamed output preserves split UTF-8 and both streams", async () => {
  const h = setup();
  await h.sandbox.initialize();
  const encoded = Buffer.from("A€B");
  const result = Promise.resolve<SandboxExecResult>({
    exitCode: 0,
    stdout: "ignored",
    stderr: "ignored",
  });
  const process = Object.assign(result, {
    output: async function* () {
      yield { stream: "stdout" as const, data: encoded.subarray(0, 2) };
      yield { stream: "stderr" as const, data: Buffer.from("error") };
      yield { stream: "stdout" as const, data: encoded.subarray(2) };
    },
    kill: (_signal?: string) => true,
  });
  h.vm.exec = () => process;
  assert.deepEqual(
    await h.sandbox.execute("output", "/", new AbortController().signal),
    { exitCode: 0, stdout: "A€B", stderr: "error" },
  );
  await h.sandbox.close();
});

test("Python detection and read helper output are bounded", async () => {
  const detection = setup(async () => ({
    exitCode: 0,
    stdout: "x".repeat(64 * 1024 + 1),
    stderr: "",
  }));
  await assert.rejects(detection.sandbox.initialize(), /output cap 65536/);
  assert.equal(detection.vm.killCalls.at(-1), "SIGKILL");
  await detection.sandbox.close();

  const read = setup();
  await read.sandbox.initialize();
  read.vm.handler = async () => ({
    exitCode: 0,
    stdout: "x".repeat(64 * 1024 + 1),
    stderr: "",
  });
  await assert.rejects(
    read.sandbox.readFile("/file", 0, new AbortController().signal),
    /output cap 65536/,
  );
  assert.equal(read.vm.killCalls.at(-1), "SIGKILL");
  await read.sandbox.close();
});

test("already-aborted execute never starts guest command", async () => {
  const h = setup();
  await h.sandbox.initialize();
  const calls = h.vm.calls.length;
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    h.sandbox.execute("touch /host/project/pwned", "/", controller.signal),
    /aborted/i,
  );
  assert.equal(h.vm.calls.length, calls);
  await h.sandbox.close();
});

test("readFile uses bounded guest Python read and decodes base64", async () => {
  const h = setup();
  await h.sandbox.initialize();
  h.vm.handler = async () => ({
    exitCode: 0,
    stdout: JSON.stringify({
      contentBase64: Buffer.from("abc").toString("base64"),
    }),
    stderr: "",
  });
  const controller = new AbortController();
  const content = await h.sandbox.readFile(
    "/host/project/a.txt",
    3,
    controller.signal,
  );
  assert.equal(content?.toString(), "abc");
  const call = h.vm.calls.at(-1);
  assert.ok(call);
  assert.ok(Array.isArray(call.command));
  assert.equal(call.command[0], "/usr/bin/python3");
  assert.equal(call.command[1], "-c");
  assert.equal(call.command[2], GUEST_READ_FILE_SCRIPT);
  assert.equal(call.command[3], "/host/project/a.txt");
  assert.equal(call.command[4], "3");
  assert.equal(call.options.cwd, "/");
  assert.equal(call.options.killSignal, "SIGKILL");
  await h.sandbox.close();
});

test("readFile returns null for missing or non-regular file", async () => {
  const h = setup();
  await h.sandbox.initialize();
  h.vm.handler = async () => ({
    exitCode: 0,
    stdout: '{"contentBase64":null}',
    stderr: "",
  });
  assert.equal(
    await h.sandbox.readFile("/missing", 1024, new AbortController().signal),
    null,
  );
  await h.sandbox.close();
});

test("readFile treats helper failure and malformed replies as sandbox failure", async () => {
  const h = setup();
  await h.sandbox.initialize();
  h.vm.handler = async () => ({
    exitCode: 1,
    stdout: "",
    stderr: "permission denied",
  });
  await assert.rejects(
    h.sandbox.readFile("/secret", 10, new AbortController().signal),
    /permission denied/,
  );
  h.vm.handler = async () => ({
    exitCode: 0,
    stdout: '{"contentBase64":"%%%"}',
    stderr: "",
  });
  await assert.rejects(
    h.sandbox.readFile("/bad", 10, new AbortController().signal),
    /base64/i,
  );
  h.vm.handler = async () => ({
    exitCode: 0,
    stdout: JSON.stringify({
      contentBase64: Buffer.from("too large").toString("base64"),
    }),
    stderr: "",
  });
  await assert.rejects(
    h.sandbox.readFile("/large", 3, new AbortController().signal),
    /maxBytes|limit/i,
  );
  await h.sandbox.close();
});

test("close is idempotent and prevents later execution", async () => {
  const h = setup();
  await h.sandbox.initialize();
  await Promise.all([h.sandbox.close(), h.sandbox.close()]);
  assert.equal(h.closeCalls(), 1);
  await assert.rejects(
    h.sandbox.execute("true", "/", new AbortController().signal),
    /shut down/i,
  );
});

test("close during startup stops publication and guest exec", async () => {
  const vm = new FakeVm();
  const starting = Promise.withResolvers<{
    vm: GondolinVmLike;
    mountRoots: readonly string[];
  }>();
  let closeCalls = 0;
  const sandbox = new GondolinVibeSandbox({
    localCwd: "/host/project",
    ensureVm: () => starting.promise,
    closeVm: async () => {
      closeCalls++;
    },
  });
  const initializing = sandbox.initialize();
  await sandbox.close();
  assert.equal(closeCalls, 1);
  starting.resolve({ vm, mountRoots: [] });
  await assert.rejects(initializing, /shut down/i);
  assert.equal(vm.calls.length, 0);
});
