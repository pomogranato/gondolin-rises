import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  VibeAgentSocketServer,
  type AgentSandbox,
} from "./vibe-agent-socket.ts";

export const VIBE_CLI_USAGE = `Usage:
  gondolin-vibe [--gondolin-config-dir DIR] -p PROMPT [Vibe options]
  gondolin-vibe [--gondolin-config-dir DIR] --prompt-file FILE [Vibe options]
  gondolin-vibe [--gondolin-config-dir DIR] --gondolin-update-image

Runs headless Vibe tools in Gondolin. Interactive Vibe is not supported.
Default config: \${VIBE_HOME:-~/.vibe}/gondolin-rises
Vibe binary override: GONDOLIN_VIBE_BINARY`;

type NoticeLevel = "info" | "warning" | "error";
type Notify = (message: string, level: NoticeLevel) => void;

export interface VibeCliSandbox extends AgentSandbox {
  hostMountRoots(): readonly string[];
  close(): Promise<void>;
}

export interface VibeChildProcess extends EventEmitter {
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals): boolean;
}

type VibeSignalEmitter = {
  on(signal: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  off(signal: "SIGINT" | "SIGTERM", listener: () => void): unknown;
};

export type VibeCliDependencies = {
  env?: NodeJS.ProcessEnv;
  signals?: VibeSignalEmitter;
  homeDir?: string;
  cwd?: string;
  platform?: NodeJS.Platform;
  vibeBinary?: string;
  createSandbox?: (options: {
    configDir: string;
    notify: Notify;
  }) => VibeCliSandbox | Promise<VibeCliSandbox>;
  updateImage?: (
    configDir: string,
    notify: Notify,
  ) => string | null | Promise<string | null>;
  spawnProcess?: (
    command: string,
    args: readonly string[],
    options: { cwd: string; env: NodeJS.ProcessEnv; stdio: "inherit" },
  ) => VibeChildProcess;
  makeSocketDirectory?: (mountRoots: readonly string[]) => Promise<string>;
  stdout?: (message: string) => void;
  stderr?: (message: string) => void;
};

export class VibeCliUsageError extends Error {}

export type ParsedVibeCliArgs = {
  configDir: string;
  updateImage: boolean;
  help: boolean;
  vibeArgs: string[];
};

function optionValue(arg: string, name: string): string | null {
  return arg.startsWith(`${name}=`) ? arg.slice(name.length + 1) : null;
}

function shortCluster(arg: string): { prompt: boolean; continue: boolean } {
  const result = { prompt: false, continue: false };
  if (arg.length < 3 || arg[0] !== "-" || arg[1] === "-") return result;
  for (const flag of arg.slice(1)) {
    if (flag === "p") {
      result.prompt = true;
      break;
    }
    if (flag === "c") {
      result.continue = true;
      break;
    }
    if (flag !== "v") break;
  }
  return result;
}

export function parseVibeCliArgs(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
  cwd: string = process.cwd(),
): ParsedVibeCliArgs {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    const vibeHome = env.VIBE_HOME
      ? path.resolve(cwd, env.VIBE_HOME)
      : path.join(homeDir, ".vibe");
    return {
      configDir: path.join(vibeHome, "gondolin-rises"),
      updateImage: false,
      help: true,
      vibeArgs: [],
    };
  }

  let configFlag: string | undefined;
  let updateImage = false;
  const vibeArgs: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--gondolin-config-dir") {
      if (configFlag !== undefined) {
        throw new VibeCliUsageError("Duplicate --gondolin-config-dir");
      }
      const value = args[index + 1];
      if (!value) {
        throw new VibeCliUsageError("--gondolin-config-dir requires a directory");
      }
      configFlag = value;
      index++;
      continue;
    }
    const inlineConfig = optionValue(arg, "--gondolin-config-dir");
    if (inlineConfig !== null) {
      if (configFlag !== undefined || !inlineConfig) {
        throw new VibeCliUsageError("Invalid --gondolin-config-dir");
      }
      configFlag = inlineConfig;
      continue;
    }
    if (arg === "--gondolin-update-image") {
      if (updateImage) {
        throw new VibeCliUsageError("Duplicate --gondolin-update-image");
      }
      updateImage = true;
      continue;
    }
    vibeArgs.push(arg);
  }

  if (updateImage && vibeArgs.length > 0) {
    throw new VibeCliUsageError(
      "--gondolin-update-image cannot be combined with Vibe arguments",
    );
  }
  for (const arg of vibeArgs) {
    if (arg === "--agent-socket" || optionValue(arg, "--agent-socket") !== null) {
      throw new VibeCliUsageError("Caller --agent-socket is not allowed");
    }
    if (shortCluster(arg).continue) {
      throw new VibeCliUsageError(
        "-c is incompatible with Gondolin sandbox",
      );
    }
    for (const name of [
      "--workdir",
      "--worktree",
      "--add-dir",
      "--continue",
      "-c",
    ]) {
      if (arg === name || optionValue(arg, name) !== null) {
        throw new VibeCliUsageError(`${name} is incompatible with Gondolin sandbox`);
      }
    }
  }
  if (!updateImage) {
    const hasPrompt = vibeArgs.some(
      (arg) =>
        arg === "-p" ||
        shortCluster(arg).prompt ||
        arg === "--prompt" ||
        arg === "--prompt-file" ||
        optionValue(arg, "--prompt") !== null ||
        optionValue(arg, "--prompt-file") !== null,
    );
    if (!hasPrompt) {
      throw new VibeCliUsageError(
        "gondolin-vibe requires Vibe -p/--prompt or --prompt-file; interactive Vibe is unsupported",
      );
    }
  }

  const configured = configFlag ?? env.GONDOLIN_RISES_CONFIG_DIR;
  const configDir = configured
    ? path.resolve(cwd, configured)
    : path.join(
        env.VIBE_HOME
          ? path.resolve(cwd, env.VIBE_HOME)
          : path.join(homeDir, ".vibe"),
        "gondolin-rises",
      );
  return { configDir, updateImage, help: false, vibeArgs };
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

async function canonical(pathValue: string): Promise<string> {
  try {
    return await realpath(pathValue);
  } catch {
    return path.resolve(pathValue);
  }
}

function defaultSocketCandidates(): string[] {
  const candidates: string[] = [];
  if (process.platform === "linux" && process.geteuid) {
    candidates.push(`/run/user/${process.geteuid()}`);
  }
  candidates.push("/tmp", os.tmpdir(), os.homedir());
  return [...new Set(candidates)];
}

export async function createPrivateSocketDirectory(
  mountRoots: readonly string[],
  candidates: readonly string[] = defaultSocketCandidates(),
): Promise<string> {
  const canonicalMounts = await Promise.all(mountRoots.map(canonical));
  for (const candidate of [...new Set(candidates)]) {
    let directory: string | undefined;
    try {
      const root = await realpath(candidate);
      directory = await mkdtemp(path.join(root, "gv-"));
      await chmod(directory, 0o700);
      const canonicalDirectory = await realpath(directory);
      if (Buffer.byteLength(path.join(canonicalDirectory, "s.sock")) > 103) {
        throw new Error("Socket path too long");
      }
      if (canonicalMounts.some((mount) => isWithin(mount, canonicalDirectory))) {
        throw new Error("Socket directory is inside a host mount");
      }
      return canonicalDirectory;
    } catch {
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }
  throw new Error(
    "No safe short socket directory outside host mounts; change CWD/mounts or TMPDIR",
  );
}

async function defaultCreateSandbox(options: {
  configDir: string;
  notify: Notify;
}): Promise<VibeCliSandbox> {
  const { createConfiguredVibeSandbox } = await import("./vibe-config.ts");
  return createConfiguredVibeSandbox(options);
}

async function defaultUpdateImage(
  configDir: string,
  notify: Notify,
): Promise<string | null> {
  const { updateGondolinImage } = await import("./vibe-config.ts");
  return updateGondolinImage(configDir, notify);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function signalExitCode(signal: NodeJS.Signals): number {
  const number = os.constants.signals[signal];
  return number === undefined ? 1 : 128 + number;
}

async function waitForChild(child: VibeChildProcess): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { code: child.exitCode, signal: child.signalCode };
  }
  return new Promise((resolve) => {
    const onError = (error: Error) => {
      cleanup();
      resolve({ code: null, signal: null, error });
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      resolve({ code, signal });
    };
    const cleanup = () => {
      child.off("error", onError);
      child.off("exit", onExit);
    };
    child.on("error", onError);
    child.on("exit", onExit);
  });
}

export async function runVibeCli(
  args: readonly string[],
  dependencies: VibeCliDependencies = {},
): Promise<number> {
  const env = dependencies.env ?? process.env;
  const signals = dependencies.signals ?? process;
  const homeDir = dependencies.homeDir ?? os.homedir();
  const cwd = dependencies.cwd ?? process.cwd();
  const stdout = dependencies.stdout ?? ((message: string) => console.log(message));
  const stderr = dependencies.stderr ?? ((message: string) => console.error(message));
  let options: ParsedVibeCliArgs;
  try {
    options = parseVibeCliArgs(args, env, homeDir, cwd);
  } catch (error) {
    stderr(`gondolin-vibe: ${errorMessage(error)}`);
    return 1;
  }
  if (options.help) {
    stdout(VIBE_CLI_USAGE);
    return 0;
  }
  if ((dependencies.platform ?? process.platform) === "win32") {
    stderr("gondolin-vibe: Vibe agent sockets require Unix");
    return 1;
  }
  const notify: Notify = (message, level) => {
    if (level !== "error") stderr(`gondolin-vibe: ${message}`);
  };
  if (options.updateImage) {
    try {
      const update = dependencies.updateImage ?? defaultUpdateImage;
      const image = await update(options.configDir, notify);
      stdout(
        image ?? "No Gondolin build config found; nothing to build.",
      );
      return 0;
    } catch (error) {
      stderr(`gondolin-vibe: ${errorMessage(error)}`);
      return 1;
    }
  }

  let sandbox: VibeCliSandbox | undefined;
  let server: VibeAgentSocketServer | undefined;
  let socketDirectory: string | undefined;
  let child: VibeChildProcess | undefined;
  let receivedSignal: NodeJS.Signals | undefined;
  let forwardedSignal = false;
  let sandboxClosePromise: Promise<void> | null = null;

  const cleanup = async () => {
    if (
      receivedSignal &&
      !forwardedSignal &&
      child &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      forwardedSignal = true;
      child.kill(receivedSignal);
    }
    let failure: unknown;
    try {
      await server?.close();
    } catch (error) {
      failure = error;
    }
    try {
      if (sandbox) sandboxClosePromise ??= sandbox.close();
      await sandboxClosePromise;
    } catch (error) {
      failure ??= error;
    }
    if (socketDirectory) {
      try {
        await rm(socketDirectory, { recursive: true, force: true });
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
  };
  const onSigint = () => {
    receivedSignal ??= "SIGINT";
    void cleanup().catch((error) =>
      stderr(`gondolin-vibe: cleanup failed: ${errorMessage(error)}`),
    );
  };
  const onSigterm = () => {
    receivedSignal ??= "SIGTERM";
    void cleanup().catch((error) =>
      stderr(`gondolin-vibe: cleanup failed: ${errorMessage(error)}`),
    );
  };
  signals.on("SIGINT", onSigint);
  signals.on("SIGTERM", onSigterm);

  try {
    const create = dependencies.createSandbox ?? defaultCreateSandbox;
    sandbox = await create({ configDir: options.configDir, notify });
    if (receivedSignal) return signalExitCode(receivedSignal);
    await sandbox.initialize();
    if (receivedSignal) return signalExitCode(receivedSignal);
    const makeDirectory =
      dependencies.makeSocketDirectory ?? createPrivateSocketDirectory;
    socketDirectory = await makeDirectory(sandbox.hostMountRoots());
    if (receivedSignal) return signalExitCode(receivedSignal);
    const socketPath = path.join(socketDirectory, "s.sock");
    server = new VibeAgentSocketServer(socketPath, sandbox, {
      onError: (error) =>
        stderr(`gondolin-vibe: socket error: ${errorMessage(error)}`),
    });
    await server.listen();
    if (receivedSignal) return signalExitCode(receivedSignal);
    const spawnProcess =
      dependencies.spawnProcess ??
      ((command, spawnArgs, spawnOptions) =>
        spawn(command, [...spawnArgs], spawnOptions));
    child = spawnProcess(
      dependencies.vibeBinary ?? env.GONDOLIN_VIBE_BINARY ?? "vibe",
      [...options.vibeArgs, "--agent-socket", socketPath],
      { cwd, env, stdio: "inherit" },
    );
    const outcome = await waitForChild(child);
    if (outcome.error) throw outcome.error;
    if (outcome.code !== null) return outcome.code;
    if (outcome.signal) return signalExitCode(outcome.signal);
    if (receivedSignal) return signalExitCode(receivedSignal);
    return 1;
  } catch (error) {
    if (receivedSignal) return signalExitCode(receivedSignal);
    stderr(`gondolin-vibe: ${errorMessage(error)}`);
    return 2;
  } finally {
    signals.off("SIGINT", onSigint);
    signals.off("SIGTERM", onSigterm);
    try {
      await cleanup();
    } catch (error) {
      stderr(`gondolin-vibe: cleanup failed: ${errorMessage(error)}`);
    }
  }
}
