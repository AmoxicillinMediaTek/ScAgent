import plugin from "../../plugin.json";
import {
  beginAgentExecutorUse,
  endAgentExecutorUse,
  shellQuote,
  type TerminalExecutor,
} from "../tools/terminalShell";
import {
  collectMcpTools,
  MCP_CALL_TIMEOUT_MS,
  type McpCallResult,
  type McpToolDefinition,
} from "./client";
import { mcpServerCommand, type McpServerConfig } from "./config";

const PROTOCOL_VERSION = "2025-06-18";
const CLIENT_INFO = { name: "scagent", version: plugin.version };
// The first connect may download the package with npx before the server answers.
const CONNECT_TIMEOUT_MS = 120_000;
const STDERR_LINES = 12;
/** Methods this client sends as requests; a pty echoing one must never be answered. */
const CLIENT_METHODS = new Set(["initialize", "tools/list", "tools/call"]);

type InitializeResult = {
  protocolVersion?: string;
  serverInfo?: { name?: string; version?: string };
};

type JsonRpcMessage = {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
};

type Pending = {
  method: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};

type McpExecutor = TerminalExecutor & {
  write(uuid: string, input: string): Promise<unknown>;
};

export type McpStdioHandlers = {
  onStdout(line: string): void;
  onStderr(line: string): void;
  onExit(code: number): void;
};

export type McpStdioProcess = {
  write(data: string): Promise<unknown> | unknown;
  stop(): Promise<unknown> | unknown;
};

export type McpStdioSpawner = (
  config: McpServerConfig,
  handlers: McpStdioHandlers,
) => Promise<McpStdioProcess>;

/**
 * Starts a local server inside Acode Terminal's Alpine sandbox and exchanges one JSON-RPC
 * message per line over its stdin and stdout. Node and npm must exist in that sandbox; npx
 * installs the package into its cache on first run. Echo is turned off first so the terminal
 * does not feed our own requests back as output.
 */
export function spawnMcpStdio(
  config: McpServerConfig,
  handlers: McpStdioHandlers,
): Promise<McpStdioProcess> {
  const executor = mcpExecutor();
  if (!executor)
    return Promise.reject(
      new Error(
        `MCP server "${config.name}" is local, which needs Acode Terminal. Switch it to Remote or open Acode.`,
      ),
    );
  return startMcpProcess(executor, config, handlers);
}

async function startMcpProcess(
  executor: McpExecutor,
  config: McpServerConfig,
  handlers: McpStdioHandlers,
): Promise<McpStdioProcess> {
  await beginAgentExecutorUse(executor);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    void endAgentExecutorUse(executor);
  };
  let id: string;
  try {
    id = await executor.start(
      mcpStdioCommand(config),
      (type, data) => {
        if (type === "stdout" || type === "unknown") handlers.onStdout(String(data));
        else if (type === "stderr") {
          if (!/proot warning/i.test(data)) handlers.onStderr(String(data));
        } else if (type === "exit") {
          release();
          handlers.onExit(Number.parseInt(String(data), 10) || 0);
        }
      },
      true,
    );
  } catch (error) {
    release();
    throw error;
  }
  return {
    write: (data) => executor.write(id, data),
    stop: async () => {
      try {
        await executor.stop(id);
      } finally {
        release();
      }
    },
  };
}

function mcpStdioCommand(config: McpServerConfig): string {
  const exports = Object.entries(config.env)
    .map(([key, value]) => `export ${key}=${shellQuote(value)}; `)
    .join("");
  const command = mcpServerCommand(config).map(shellQuote).join(" ");
  return `${exports}stty -echo 2>/dev/null; exec ${command}`;
}

function mcpExecutor(): McpExecutor | undefined {
  const value = (globalThis as typeof globalThis & { Executor?: McpExecutor }).Executor;
  return value &&
    typeof value.start === "function" &&
    typeof value.stop === "function" &&
    typeof value.write === "function"
    ? value
    : undefined;
}

/** The MCP client for a local server, speaking JSON-RPC 2.0 over the process's stdio. */
export class McpStdioClient {
  readonly config: McpServerConfig;
  serverInfo?: InitializeResult["serverInfo"];
  #spawn: McpStdioSpawner;
  #process?: McpStdioProcess;
  #pending = new Map<number, Pending>();
  #stderr: string[] = [];
  #nextId = 1;
  #exitError?: Error;
  #closed = false;

  constructor(config: McpServerConfig, spawn: McpStdioSpawner = spawnMcpStdio) {
    this.config = config;
    this.#spawn = spawn;
  }

  get label(): string {
    return `MCP server "${this.config.name}"`;
  }

  async connect(signal?: AbortSignal): Promise<void> {
    if (this.#closed) throw new Error(`${this.label} is closed.`);
    this.#process = await this.#spawn(this.config, {
      onStdout: (line) => this.#receive(line),
      onStderr: (line) => this.#recordStderr(line),
      onExit: (code) => this.#exited(code),
    });
    if (this.#exitError) throw this.#exitError;
    const result = await this.#request<InitializeResult>(
      "initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO,
      },
      signal,
      CONNECT_TIMEOUT_MS,
    );
    this.serverInfo = result.serverInfo;
    await this.#notify("notifications/initialized");
  }

  async listTools(signal?: AbortSignal): Promise<McpToolDefinition[]> {
    return collectMcpTools((cursor) =>
      this.#request<{ tools?: McpToolDefinition[]; nextCursor?: string }>(
        "tools/list",
        cursor ? { cursor } : {},
        signal,
        CONNECT_TIMEOUT_MS,
      ),
    );
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpCallResult> {
    return this.#request<McpCallResult>(
      "tools/call",
      { name, arguments: args },
      signal,
      MCP_CALL_TIMEOUT_MS,
    );
  }

  /** Stops the process; the executor use count drops with it. */
  async close(): Promise<void> {
    this.#closed = true;
    this.#rejectPending(new Error(`${this.label} was disconnected.`));
    const process = this.#process;
    this.#process = undefined;
    if (!process) return;
    try {
      await process.stop();
    } catch {}
  }

  #receive(line: string): void {
    const text = line.trim();
    if (!text) return;
    const parsed = safeParse(text);
    if (parsed === undefined) return;
    for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
      if (!message || typeof message !== "object") continue;
      this.#handle(message as JsonRpcMessage);
    }
  }

  #handle(message: JsonRpcMessage): void {
    if (typeof message.method === "string") {
      if (message.id === undefined || message.id === null) return;
      // A pty may echo what we wrote; never answer our own request.
      if (this.#pending.has(Number(message.id)) || CLIENT_METHODS.has(message.method)) return;
      this.#answer(message);
      return;
    }
    if (message.id === undefined || message.id === null) return;
    const id = Number(message.id);
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    if (message.error) {
      const detail = message.error.message?.trim() || "unknown error";
      pending.reject(new Error(`${this.label} rejected ${pending.method}: ${detail}`));
      return;
    }
    pending.resolve(message.result ?? {});
  }

  /** Answers the server's own requests: ping and roots/list, and nothing else. */
  #answer(message: JsonRpcMessage): void {
    const id = message.id;
    const payload =
      message.method === "ping"
        ? { jsonrpc: "2.0", id, result: {} }
        : message.method === "roots/list"
          ? { jsonrpc: "2.0", id, result: { roots: [] } }
          : {
              jsonrpc: "2.0",
              id,
              error: { code: -32601, message: `Method not found: ${message.method}` },
            };
    void this.#write(payload).catch(() => undefined);
  }

  #request<T>(
    method: string,
    params: Record<string, unknown> | undefined,
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<T> {
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const settle = (error?: Error, value?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve(value as T);
      };
      const onAbort = () => {
        this.#pending.delete(id);
        settle(new DOMException("The operation was aborted.", "AbortError"));
      };
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        settle(
          new Error(
            `The MCP server did not answer within ${Math.round(timeoutMs / 1000)} seconds.`,
          ),
        );
      }, timeoutMs);
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(id, {
        method,
        timer,
        resolve: (value) => settle(undefined, value),
        reject: (error) => settle(error),
      });
      void this.#write({ jsonrpc: "2.0", id, method, params }).catch((error) => {
        this.#pending.delete(id);
        settle(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  async #notify(method: string, params?: Record<string, unknown>): Promise<void> {
    try {
      await this.#write({ jsonrpc: "2.0", method, params });
    } catch {
      // A server that exits right after initialize fails on its next request instead.
    }
  }

  async #write(message: Record<string, unknown>): Promise<void> {
    const process = this.#process;
    if (!process) throw this.#exitError ?? new Error(`${this.label} is not running.`);
    await process.write(`${JSON.stringify(message)}\n`);
  }

  #recordStderr(line: string): void {
    const text = line
      .replace(/[\r\n]+$/, "")
      .trim()
      .slice(0, 400);
    if (!text) return;
    this.#stderr.push(text);
    if (this.#stderr.length > STDERR_LINES) this.#stderr.shift();
  }

  #exited(code: number): void {
    this.#process = undefined;
    const hint = this.#stderr.some((line) =>
      /(?:npx|node): (?:not found|command not found)|env: '?node'?:/i.test(line),
    )
      ? ' Node and npm are needed in Acode Terminal: run "apk add nodejs npm".'
      : "";
    const error = new Error(this.#withStderr(`${this.label} stopped (exit code ${code}).${hint}`));
    this.#exitError = error;
    this.#rejectPending(error);
  }

  #rejectPending(error: Error): void {
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const entry of pending) entry.reject(error);
  }

  #withStderr(message: string): string {
    if (!this.#stderr.length) return message;
    return `${message}\n${this.#stderr.join("\n")}`;
  }
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
