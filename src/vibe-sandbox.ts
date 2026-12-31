import path from "node:path";
import {
  MAX_READ_BYTES,
  type AgentSandbox,
  type SandboxExecResult,
  type SandboxInitializeResult,
} from "./vibe-agent-socket.ts";

export const GUEST_READ_FILE_SCRIPT = [
  "import base64, json, os, stat, sys",
  "limit = int(sys.argv[2])",
  "try:",
  "    metadata = os.stat(sys.argv[1])",
  "except (FileNotFoundError, NotADirectoryError):",
  "    metadata = None",
  "if metadata is None or not stat.S_ISREG(metadata.st_mode):",
  "    content = None",
  "else:",
  "    try:",
  "        descriptor = os.open(sys.argv[1], os.O_RDONLY | os.O_NONBLOCK)",
  "    except (FileNotFoundError, NotADirectoryError, IsADirectoryError):",
  "        descriptor = None",
  "    if descriptor is None:",
  "        content = None",
  "    else:",
  "        with os.fdopen(descriptor, 'rb') as handle:",
  "            if stat.S_ISREG(os.fstat(handle.fileno()).st_mode):",
  "                content = base64.b64encode(handle.read(limit)).decode('ascii')",
  "            else:",
  "                content = None",
  "sys.stdout.write(json.dumps({'contentBase64': content}, separators=(',', ':')))",
].join("\n");

export const MAX_EXEC_OUTPUT_BYTES = 10 * 1024 * 1024;
const GUEST_EXEC_OUTPUT_OVERHEAD_BYTES = 64 * 1024;
const GUEST_EXEC_WINDOW_BYTES = 64 * 1024;

export type GondolinExecOutput = {
  stream: "stdout" | "stderr";
  data: Buffer;
};

export interface GondolinExecProcess extends PromiseLike<SandboxExecResult> {
  output(): AsyncIterable<GondolinExecOutput>;
  kill(signal: "SIGKILL"): boolean;
}

export type GondolinExecOptions = {
  cwd?: string;
  signal?: AbortSignal;
  killSignal?: "SIGKILL";
  stdout?: "pipe";
  stderr?: "pipe";
  windowBytes?: number;
};

export interface GondolinVmLike {
  exec(
    command: string | string[],
    options: GondolinExecOptions,
  ): GondolinExecProcess;
}

type GondolinVibeSandboxOptions = {
  localCwd: string;
  ensureVm: () => Promise<{
    vm: GondolinVmLike;
    mountRoots: readonly string[];
  }>;
  closeVm: () => Promise<void>;
  instructions?: string;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function collectExecOutput(
  process: GondolinExecProcess,
  maxOutputBytes: number,
): Promise<SandboxExecResult> {
  const resultPromise = Promise.resolve(process);
  let stdoutChunks: Buffer[] = [];
  let stderrChunks: Buffer[] = [];
  let combinedBytes = 0;
  let limitedStream: "stdout" | "stderr" | null = null;
  const outputPromise = (async () => {
    try {
      for await (const chunk of process.output()) {
        if (limitedStream) continue;
        if (combinedBytes + chunk.data.length > maxOutputBytes) {
          limitedStream = chunk.stream;
          stdoutChunks = [];
          stderrChunks = [];
          process.kill("SIGKILL");
          continue;
        }
        combinedBytes += chunk.data.length;
        if (chunk.stream === "stdout") stdoutChunks.push(chunk.data);
        else stderrChunks.push(chunk.data);
      }
    } catch (error) {
      process.kill("SIGKILL");
      throw error;
    }
  })();
  const [resultSettled, outputSettled] = await Promise.allSettled([
    resultPromise,
    outputPromise,
  ]);
  if (limitedStream) {
    throw new Error(
      `Guest exec exceeded combined output cap ${maxOutputBytes} bytes on ${limitedStream}; killed guest process group`,
    );
  }
  if (resultSettled.status === "rejected") throw resultSettled.reason;
  if (outputSettled.status === "rejected") throw outputSettled.reason;
  const result = resultSettled.value;
  return {
    exitCode: result.exitCode,
    stdout: Buffer.concat(stdoutChunks).toString("utf8"),
    stderr: Buffer.concat(stderrChunks).toString("utf8"),
  };
}

async function runGuestExec(
  vm: GondolinVmLike,
  command: string | string[],
  options: Pick<
    GondolinExecOptions,
    "cwd" | "signal" | "killSignal"
  >,
  maxOutputBytes: number,
): Promise<SandboxExecResult> {
  const process = vm.exec(command, {
    ...options,
    stdout: "pipe",
    stderr: "pipe",
    windowBytes: GUEST_EXEC_WINDOW_BYTES,
  });
  return collectExecOutput(process, maxOutputBytes);
}

function pythonDetectionScript(candidate: "python3" | "python"): string {
  return [
    "set -eu",
    `path=$(command -v ${candidate} 2>/dev/null || true)`,
    '[ -n "$path" ] || exit 1',
    'case "$path" in /*) ;; *) exit 1 ;; esac',
    '"$path" -c \'import sys; sys.version_info >= (3, 9) or sys.exit(1); print(sys.executable)\'',
  ].join("\n");
}

async function detectPython(vm: GondolinVmLike): Promise<string> {
  for (const candidate of ["python3", "python"] as const) {
    const result = await runGuestExec(
      vm,
      ["/bin/sh", "-c", pythonDetectionScript(candidate)],
      { cwd: "/", killSignal: "SIGKILL" },
      GUEST_EXEC_OUTPUT_OVERHEAD_BYTES,
    );
    if (result.exitCode !== 0) continue;
    const lines = result.stdout.trim().split(/\r?\n/);
    const executable = lines.at(-1) ?? "";
    if (!path.posix.isAbsolute(executable)) {
      throw new Error(
        `Guest ${candidate} returned invalid executable path: ${JSON.stringify(result.stdout)}`,
      );
    }
    return executable;
  }
  throw new Error(
    "Guest image has no Python 3.9+ on PATH (tried python3 and python). " +
      "Add `python3` to `alpine.rootfsPackages` in `gondolin-build-config.json`, " +
      "then run `gondolin-vibe --gondolin-update-image`.",
  );
}

function decodeReadResult(stdout: string, maxBytes: number): Buffer | null {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch (error) {
    throw new Error("Guest readFile returned invalid JSON", { cause: error });
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Guest readFile returned invalid result");
  }
  const encoded = (value as Record<string, unknown>).contentBase64;
  if (encoded === null) return null;
  if (
    typeof encoded !== "string" ||
    encoded.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)
  ) {
    throw new Error("Guest readFile returned invalid base64");
  }
  const content = Buffer.from(encoded, "base64");
  if (content.toString("base64") !== encoded) {
    throw new Error("Guest readFile returned non-canonical base64");
  }
  if (content.length > maxBytes) {
    throw new Error(
      `Guest readFile exceeded maxBytes limit ${maxBytes}: ${content.length}`,
    );
  }
  return content;
}

export class GondolinVibeSandbox implements AgentSandbox {
  private localCwd: string;
  private ensureVm: GondolinVibeSandboxOptions["ensureVm"];
  private closeVm: () => Promise<void>;
  private instructions: string | undefined;
  private initialization: Promise<SandboxInitializeResult> | null = null;
  private vm: GondolinVmLike | null = null;
  private mountRoots: readonly string[];
  private closed = false;
  private closePromise: Promise<void> | null = null;

  constructor(options: GondolinVibeSandboxOptions) {
    this.localCwd = options.localCwd;
    this.ensureVm = options.ensureVm;
    this.closeVm = options.closeVm;
    this.instructions = options.instructions;
    this.mountRoots = [options.localCwd];
  }

  initialize(): Promise<SandboxInitializeResult> {
    if (this.closed) {
      return Promise.reject(new Error("Gondolin sandbox is shut down"));
    }
    this.initialization ??= this.start();
    return this.initialization;
  }

  private async start(): Promise<SandboxInitializeResult> {
    const running = await this.ensureVm();
    if (this.closed) throw new Error("Gondolin sandbox is shut down");
    this.vm = running.vm;
    this.mountRoots = [this.localCwd, ...running.mountRoots];
    const python = await detectPython(running.vm);
    if (this.closed) throw new Error("Gondolin sandbox is shut down");
    return {
      workspace: this.localCwd.split(path.sep).join(path.posix.sep),
      python,
      ...(this.instructions === undefined
        ? {}
        : { instructions: this.instructions }),
    };
  }

  hostMountRoots(): readonly string[] {
    return [...this.mountRoots];
  }

  private readyVm(): GondolinVmLike {
    if (this.closed) throw new Error("Gondolin sandbox is shut down");
    if (!this.vm) throw new Error("Gondolin sandbox is not initialized");
    return this.vm;
  }

  async execute(
    command: string,
    cwd: string,
    signal: AbortSignal,
  ): Promise<SandboxExecResult> {
    signal.throwIfAborted();
    await this.initialize();
    signal.throwIfAborted();
    const vm = this.readyVm();
    return runGuestExec(
      vm,
      ["/bin/sh", "-c", command],
      { cwd, signal, killSignal: "SIGKILL" },
      MAX_EXEC_OUTPUT_BYTES,
    );
  }

  async readFile(
    filePath: string,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<Buffer | null> {
    if (!Number.isInteger(maxBytes) || maxBytes < 0 || maxBytes > MAX_READ_BYTES) {
      throw new Error(`Invalid readFile maxBytes limit: ${maxBytes}`);
    }
    signal.throwIfAborted();
    const initialized = await this.initialize();
    signal.throwIfAborted();
    const vm = this.readyVm();
    const result = await runGuestExec(
      vm,
      [
        initialized.python,
        "-c",
        GUEST_READ_FILE_SCRIPT,
        filePath,
        String(maxBytes),
      ],
      { cwd: "/", signal, killSignal: "SIGKILL" },
      GUEST_EXEC_OUTPUT_OVERHEAD_BYTES + 4 * Math.ceil(maxBytes / 3),
    );
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() || errorMessage(result);
      throw new Error(
        `Guest readFile failed with exit ${result.exitCode}: ${detail}`,
      );
    }
    return decodeReadResult(result.stdout, maxBytes);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = (async () => this.closeVm())();
    return this.closePromise;
  }
}
