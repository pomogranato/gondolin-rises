import { chmod } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

export const VIBE_PROTOCOL_VERSION = 2;
export const MAX_READ_BYTES = 32 * 1024 * 1024;

const MAX_LINE_BYTES = 64 * 1024 * 1024;
const MAX_SOCKET_PATH_BYTES = 103;
const TIMEOUT_ERROR_CODE = -32001;

export type SandboxExecResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

export type SandboxInitializeResult = {
  workspace: string;
  python: string;
  instructions?: string;
};

export interface AgentSandbox {
  initialize(): Promise<SandboxInitializeResult>;
  execute(
    command: string,
    cwd: string,
    signal: AbortSignal,
  ): Promise<SandboxExecResult>;
  readFile(
    path: string,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<Buffer | null>;
}

type JsonRpcId = string | number | null;
type JsonRpcRequest = {
  jsonrpc: "2.0";
  id: string | number;
  method: string;
  params: Record<string, unknown>;
};

type ServerOptions = {
  onError?: (error: unknown) => void;
};

class RequestError extends Error {
  code: number;
  id: JsonRpcId;
  data?: unknown;

  constructor(code: number, message: string, id: JsonRpcId = null, data?: unknown) {
    super(message);
    this.code = code;
    this.id = id;
    if (data !== undefined) this.data = data;
  }
}

class ExecuteTimeout extends Error {
  seconds: number;

  constructor(seconds: number) {
    super(`Command timed out after ${seconds} seconds`);
    this.seconds = seconds;
  }
}

class ClientDisconnected extends Error {}
class ServerClosing extends Error {}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resultReply(id: JsonRpcId, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function errorReply(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
) {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message,
      ...(data === undefined ? {} : { data }),
    },
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRequest(line: Buffer): JsonRpcRequest {
  let value: unknown;
  try {
    value = JSON.parse(line.toString("utf8"));
  } catch {
    throw new RequestError(-32600, "Invalid JSON request");
  }
  if (!isObject(value) || value.jsonrpc !== "2.0") {
    throw new RequestError(-32600, "Invalid JSON-RPC 2.0 request");
  }
  const id = value.id;
  if (
    (typeof id !== "string" && typeof id !== "number") ||
    (typeof id === "number" && !Number.isFinite(id))
  ) {
    throw new RequestError(-32600, "Request id must be a string or number");
  }
  if (typeof value.method !== "string" || !isObject(value.params)) {
    throw new RequestError(-32600, "Invalid request method or params", id);
  }
  return {
    jsonrpc: "2.0",
    id,
    method: value.method,
    params: value.params,
  };
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("Request aborted");
}

async function abortable<T>(
  operation: () => T | PromiseLike<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) throw abortReason(signal);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      aborted,
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

async function readLine(
  socket: net.Socket,
  signal: AbortSignal,
): Promise<Buffer | null> {
  if (signal.aborted) throw abortReason(signal);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;

    const cleanup = () => {
      socket.off("data", onData);
      socket.off("end", onEnd);
      socket.off("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const fail = (error: unknown) => {
      cleanup();
      reject(error);
    };
    const onAbort = () => fail(abortReason(signal));
    const onError = (error: Error) => fail(error);
    const onEnd = () => {
      if (size === 0) {
        cleanup();
        resolve(null);
      } else {
        fail(new RequestError(-32600, "Request line must end with newline"));
      }
    };
    const onData = (chunk: Buffer) => {
      const newline = chunk.indexOf(0x0a);
      const part = newline >= 0 ? chunk.subarray(0, newline) : chunk;
      size += part.length;
      if (size > MAX_LINE_BYTES) {
        fail(new RequestError(-32600, "Request line exceeds 64 MiB"));
        return;
      }
      if (part.length > 0) chunks.push(part);
      if (newline >= 0) {
        cleanup();
        resolve(Buffer.concat(chunks, size));
      }
    };

    socket.on("data", onData);
    socket.on("end", onEnd);
    socket.on("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function writeLine(socket: net.Socket, line: Buffer): Promise<void> {
  if (socket.destroyed || !socket.writable) return;
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => socket.off("error", onError);
    socket.once("error", onError);
    socket.end(line, () => {
      cleanup();
      resolve();
    });
  });
}

export class VibeAgentSocketServer {
  readonly socketPath: string;
  private sandbox: AgentSandbox;
  private onError: ((error: unknown) => void) | undefined;
  private server: net.Server | null = null;
  private listenPromise: Promise<void> | null = null;
  private sockets = new Set<net.Socket>();
  private controllers = new Set<AbortController>();
  private handlers = new Set<Promise<void>>();
  private closePromise: Promise<void> | null = null;
  private closing = false;
  private initializeStarted = false;
  private ready = false;

  constructor(
    socketPath: string,
    sandbox: AgentSandbox,
    options: ServerOptions = {},
  ) {
    this.socketPath = socketPath;
    this.sandbox = sandbox;
    this.onError = options.onError;
  }

  listen(): Promise<void> {
    if (this.closing) {
      return Promise.reject(new Error("Agent socket server is shut down"));
    }
    this.listenPromise ??= this.startListen();
    return this.listenPromise;
  }

  private async startListen(): Promise<void> {
    if (process.platform === "win32") {
      throw new Error("Vibe agent sockets require Unix");
    }
    if (Buffer.byteLength(this.socketPath) > MAX_SOCKET_PATH_BYTES) {
      throw new Error("Agent socket path exceeds portable Unix limit");
    }
    await chmod(path.dirname(this.socketPath), 0o700);
    if (this.closing) throw new Error("Agent socket server is shut down");
    const server = net.createServer((socket) => this.accept(socket));
    this.server = server;
    server.on("error", (error) => this.onError?.(error));
    const previousUmask = process.umask(0o177);
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => reject(error);
        server.once("error", onError);
        server.listen(this.socketPath, () => {
          server.off("error", onError);
          resolve();
        });
      });
    } catch (error) {
      this.server = null;
      throw error;
    } finally {
      process.umask(previousUmask);
    }
    await chmod(this.socketPath, 0o600);
    if (this.closing) throw new Error("Agent socket server is shut down");
  }

  private accept(socket: net.Socket): void {
    if (this.closing) {
      socket.destroy();
      return;
    }
    this.sockets.add(socket);
    const controller = new AbortController();
    this.controllers.add(controller);
    let finished = false;
    socket.on("error", () => {});
    socket.on("close", () => {
      if (!finished) controller.abort(new ClientDisconnected());
    });
    const handler: Promise<void> = this.handleConnection(socket, controller)
      .catch((error) => this.onError?.(error))
      .finally(() => {
        finished = true;
        this.controllers.delete(controller);
        this.sockets.delete(socket);
        this.handlers.delete(handler);
        if (!socket.destroyed) socket.destroy();
      });
    this.handlers.add(handler);
  }

  private async handleConnection(
    socket: net.Socket,
    controller: AbortController,
  ): Promise<void> {
    let id: JsonRpcId = null;
    try {
      const line = await readLine(socket, controller.signal);
      if (!line) return;
      let request: JsonRpcRequest;
      try {
        request = parseRequest(line);
        id = request.id;
      } catch (error) {
        if (error instanceof RequestError) {
          await this.reply(socket, errorReply(error.id, error.code, error.message, error.data));
          return;
        }
        throw error;
      }
      const response = await this.dispatch(request, controller);
      await this.reply(socket, response);
    } catch (error) {
      const reason = controller.signal.reason;
      if (reason instanceof ClientDisconnected || reason instanceof ServerClosing) {
        return;
      }
      if (error instanceof ClientDisconnected || error instanceof ServerClosing) {
        return;
      }
      if (error instanceof RequestError) {
        await this.reply(socket, errorReply(error.id ?? id, error.code, error.message, error.data));
        return;
      }
      if (error instanceof ExecuteTimeout || reason instanceof ExecuteTimeout) {
        const timeout = error instanceof ExecuteTimeout ? error : reason;
        await this.reply(
          socket,
          errorReply(
            id,
            TIMEOUT_ERROR_CODE,
            timeout.message,
            timeout.seconds > 0
              ? { timeoutSeconds: timeout.seconds }
              : undefined,
          ),
        );
        return;
      }
      this.onError?.(error);
      await this.reply(
        socket,
        errorReply(id, -32603, `Sandbox failure: ${errorMessage(error)}`),
      );
    }
  }

  private async reply(socket: net.Socket, response: unknown): Promise<void> {
    let line = Buffer.from(`${JSON.stringify(response)}\n`);
    if (line.length > MAX_LINE_BYTES) {
      const id = isObject(response) && (typeof response.id === "string" || typeof response.id === "number")
        ? response.id
        : null;
      line = Buffer.from(
        `${JSON.stringify(errorReply(id, -32603, "Sandbox reply exceeds 64 MiB"))}\n`,
      );
    }
    await writeLine(socket, line);
  }

  private async dispatch(
    request: JsonRpcRequest,
    controller: AbortController,
  ): Promise<unknown> {
    const { id, method, params } = request;
    if (method === "agent/initialize") {
      return this.initialize(id, params, controller.signal);
    }
    if (method !== "sandbox/execute" && method !== "sandbox/readFile") {
      throw new RequestError(-32601, `Method not found: ${method}`, id);
    }
    if (!this.ready) {
      throw new RequestError(-32600, "Initialize agent socket first", id);
    }
    if (method === "sandbox/execute") {
      return this.execute(id, params, controller);
    }
    return this.readFile(id, params, controller.signal);
  }

  private async initialize(
    id: string | number,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (this.initializeStarted) {
      throw new RequestError(-32600, "Agent socket already initialized", id);
    }
    if (params.protocolVersion !== VIBE_PROTOCOL_VERSION) {
      throw new RequestError(-32602, "Protocol version must be 2", id, {
        protocolVersion: VIBE_PROTOCOL_VERSION,
      });
    }
    if (typeof params.vibeVersion !== "string") {
      throw new RequestError(-32602, "vibeVersion must be a string", id);
    }
    this.initializeStarted = true;
    const initialized = await abortable(() => this.sandbox.initialize(), signal);
    if (
      !isObject(initialized) ||
      typeof initialized.workspace !== "string" ||
      !path.posix.isAbsolute(initialized.workspace) ||
      typeof initialized.python !== "string" ||
      initialized.python.length === 0 ||
      (initialized.instructions !== undefined &&
        typeof initialized.instructions !== "string")
    ) {
      throw new Error("Sandbox returned invalid initialize result");
    }
    this.ready = true;
    return resultReply(id, {
      protocolVersion: VIBE_PROTOCOL_VERSION,
      workspace: initialized.workspace,
      python: initialized.python,
      ...(initialized.instructions?.trim()
        ? { instructions: initialized.instructions }
        : {}),
    });
  }

  private async execute(
    id: string | number,
    params: Record<string, unknown>,
    controller: AbortController,
  ): Promise<unknown> {
    const { command, cwd, timeout } = params;
    if (typeof command !== "string" || typeof cwd !== "string" || cwd.length === 0) {
      throw new RequestError(-32602, "command and cwd must be strings", id);
    }
    if (
      timeout !== null &&
      (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout < 0)
    ) {
      throw new RequestError(-32602, "timeout must be null or a nonnegative number", id);
    }
    const seconds = timeout as number | null;
    if (seconds === 0) {
      const reason = new ExecuteTimeout(0);
      controller.abort(reason);
      throw reason;
    }
    const timer = seconds === null
      ? null
      : setTimeout(() => controller.abort(new ExecuteTimeout(seconds)), seconds * 1000);
    try {
      const result = await abortable(
        () => this.sandbox.execute(command, cwd, controller.signal),
        controller.signal,
      );
      if (
        !isObject(result) ||
        !Number.isInteger(result.exitCode) ||
        typeof result.stdout !== "string" ||
        typeof result.stderr !== "string"
      ) {
        throw new Error("Sandbox returned invalid execute result");
      }
      return resultReply(id, {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async readFile(
    id: string | number,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown> {
    const { path: filePath, maxBytes } = params;
    if (typeof filePath !== "string" || filePath.length === 0) {
      throw new RequestError(-32602, "path must be a non-empty string", id);
    }
    if (
      typeof maxBytes !== "number" ||
      !Number.isInteger(maxBytes) ||
      maxBytes < 0 ||
      maxBytes > MAX_READ_BYTES
    ) {
      throw new RequestError(
        -32602,
        `maxBytes must be an integer from 0 to ${MAX_READ_BYTES}`,
        id,
      );
    }
    const content = await abortable(
      () => this.sandbox.readFile(filePath, maxBytes, signal),
      signal,
    );
    if (content !== null && (!Buffer.isBuffer(content) || content.length > maxBytes)) {
      throw new Error("Sandbox returned invalid readFile result");
    }
    return resultReply(id, {
      contentBase64: content === null ? null : content.toString("base64"),
    });
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = (async () => {
      for (const controller of this.controllers) {
        controller.abort(new ServerClosing());
      }
      for (const socket of this.sockets) socket.destroy();
      await this.listenPromise?.catch(() => {});
      const server = this.server;
      this.server = null;
      if (server?.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      await Promise.allSettled([...this.handlers]);
    })();
    return this.closePromise;
  }
}
