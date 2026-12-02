import type { ToolRegistration } from "@earendil-works/pi-durable";
import { afterEach, expect, test, vi } from "vitest";
import { McpClient } from "../src/mcp/client.ts";
import {
  finalizeMcpServer,
  mcpServerTarget,
  parseMcpArgsText,
  parseMcpHeadersText,
  sanitizeMcpServers,
  type McpServerConfig,
  type McpServerDraft,
} from "../src/mcp/config.ts";
import { McpManager } from "../src/mcp/manager.ts";
import { McpStdioClient, type McpStdioSpawner } from "../src/mcp/stdio.ts";
import { createEditMcpTool, createMcpTool, mcpToolName } from "../src/mcp/tools.ts";
import { runTool, type ToolOutput } from "./toolHarness.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const SERVER: McpServerConfig = {
  id: "docs",
  name: "Docs",
  transport: "remote",
  url: "https://example.com/mcp",
  headers: { Authorization: "Bearer token" },
  package: "",
  args: [],
  env: {},
  enabled: true,
};

const LOCAL: McpServerConfig = {
  id: "files",
  name: "Files",
  transport: "local",
  url: "",
  headers: {},
  package: "@modelcontextprotocol/server-filesystem",
  args: ["/public"],
  env: { API_KEY: "secret" },
  enabled: true,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function text(result: ToolOutput): string {
  return result.content.map((part) => part.text ?? "").join("\n");
}

type Call = { body: Record<string, unknown>; headers: Headers };

/** A stand-in server: SSE on initialize, JSON afterwards, and the session id it hands out. */
function fakeServer(options: { failList?: boolean } = {}) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ body, headers: new Headers(init?.headers) });
    if (body.method === "initialize")
      return new Response(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { protocolVersion: "2025-06-18", serverInfo: { name: "fake" } },
        })}\n\n`,
        {
          status: 200,
          headers: { "content-type": "text/event-stream", "mcp-session-id": "session-1" },
        },
      );
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/list") {
      if (options.failList) return jsonResponse({ error: "nope" }, 500);
      return jsonResponse({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          tools: [
            {
              name: "weather",
              description: "Read the weather",
              inputSchema: { type: "object", properties: { city: { type: "string" } } },
            },
          ],
        },
      });
    }
    if (body.method === "tools/call")
      return jsonResponse({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          content: [
            { type: "text", text: "Sunny" },
            { type: "image", data: "AAAA", mimeType: "image/png" },
          ],
        },
      });
    return new Response("unexpected", { status: 400 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

test("MCP server settings keep valid URLs, headers and unique ids", () => {
  const servers = sanitizeMcpServers([
    { name: "Docs", url: "https://example.com/mcp/", headers: { Authorization: "Bearer a" } },
    { name: "Docs", url: "ftp://example.com" },
    { name: "Docs again", url: "https://example.com/mcp" },
    { name: "Broken", url: "not a url" },
  ]);
  expect(servers.map((server) => server.id)).toEqual(["docs", "docs-again"]);
  expect(servers[0]?.url).toBe("https://example.com/mcp");
  expect(servers[0]?.headers).toEqual({ Authorization: "Bearer a" });
  expect(servers[0]?.enabled).toBe(true);
});

test("header text must be a JSON object of one-line values", () => {
  expect(parseMcpHeadersText("")).toEqual({});
  expect(parseMcpHeadersText('{"X-Key": "v"}')).toEqual({ "X-Key": "v" });
  expect(() => parseMcpHeadersText("[1]")).toThrow(/JSON object/);
  expect(() => parseMcpHeadersText('{"X-Key": "a\\nb"}')).toThrow(/rejected/);
});

test("a saved MCP server keeps its id and settings", () => {
  const existing = sanitizeMcpServers([SERVER]);
  const saved = finalizeMcpServer(
    { id: "docs", name: "Docs", url: "https://example.com/mcp", headers: '{"X-Team": "a"}' },
    existing,
  );
  expect(saved).toMatchObject({ id: "docs", enabled: true, headers: { "X-Team": "a" } });
  expect(() => finalizeMcpServer({ name: "", url: SERVER.url }, existing)).toThrow(/name/);
});

test("the client initializes over SSE and keeps the session id", async () => {
  const { calls, fetchImpl } = fakeServer();
  const client = new McpClient(SERVER, fetchImpl);
  await client.connect();
  const tools = await client.listTools();
  expect(tools.map((tool) => tool.name)).toEqual(["weather"]);
  expect(client.serverInfo?.name).toBe("fake");

  const list = calls.find((call) => call.body.method === "tools/list");
  expect(list?.headers.get("mcp-session-id")).toBe("session-1");
  expect(list?.headers.get("mcp-protocol-version")).toBe("2025-06-18");
  expect(list?.headers.get("authorization")).toBe("Bearer token");
  expect(calls[1]?.body.method).toBe("notifications/initialized");
});

test("an MCP tool returns text and images and keeps the server name", async () => {
  const { fetchImpl } = fakeServer();
  const client = new McpClient(SERVER, fetchImpl);
  await client.connect();
  const [definition] = await client.listTools();
  const tool = createMcpTool(client, SERVER, definition!);
  expect(tool.name).toBe("mcp_docs_weather");
  expect(tool.description).toContain("Read the weather");

  const result = await runTool(tool, { city: "Paris" });
  expect(result.content[0]).toEqual({ type: "text", text: "Sunny" });
  expect(result.content[1]).toEqual({ type: "image", data: "AAAA", mimeType: "image/png" });
  expect(result.details).toMatchObject({ server: "Docs", tool: "weather" });
});

test("MCP failures reach the model as readable errors", async () => {
  const { fetchImpl } = fakeServer({ failList: true });
  const client = new McpClient(SERVER, fetchImpl);
  await client.connect();
  await expect(client.listTools()).rejects.toThrow(/HTTP 500/);
});

test("MCP tool names stay inside provider limits", () => {
  const name = mcpToolName("docs", "Search Files With A Very Long Descriptive Tool Name Indeed");
  expect(name.length).toBeLessThanOrEqual(64);
  expect(name).toMatch(/^[a-z0-9_]+$/);
});

test("the manager registers tools per server and drops them on removal", async () => {
  const registered = new Map<string, unknown>();
  const manager = new McpManager({
    register: (tool) => {
      registered.set(tool.name, tool);
      return () => registered.delete(tool.name);
    },
    createClient: () => ({
      connect: async () => {},
      listTools: async () => [
        { name: "search", description: "Search docs", inputSchema: { type: "object" } },
      ],
      callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
      close: async () => {},
    }),
  });
  await manager.sync([SERVER]);
  expect([...registered.keys()]).toEqual(["read_mcp", "mcp_docs_search"]);
  expect(manager.statuses()).toEqual([
    {
      id: "docs",
      name: "Docs",
      transport: "remote",
      url: "https://example.com/mcp",
      enabled: true,
      state: "ready",
      toolCount: 1,
      tools: ["mcp_docs_search"],
    },
  ]);

  await manager.sync([]);
  expect([...registered.keys()]).toEqual(["read_mcp"]);
  expect(manager.statuses()).toEqual([]);
});

test("read_mcp tells the model which servers and tools are available", async () => {
  const registered = new Map<string, ToolRegistration>();
  const manager = new McpManager({
    register: (tool) => {
      registered.set(tool.name, tool);
      return () => registered.delete(tool.name);
    },
    createClient: () => ({
      connect: async () => {},
      listTools: async () => [
        { name: "search", description: "Search docs", inputSchema: { type: "object" } },
      ],
      callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
      close: async () => {},
    }),
  });
  const readMcp = registered.get("read_mcp");
  expect(readMcp).toBeDefined();

  const empty = await runTool(readMcp!, {});
  expect(text(empty)).toContain("No MCP servers are configured");

  await manager.sync([SERVER]);
  const connected = await runTool(readMcp!, {});
  expect(text(connected)).toContain("Docs (docs), remote, ready, 1 tool");
  expect(text(connected)).toContain("mcp_docs_search");
  expect(text(connected)).toContain("tool_search");
  expect(connected.details).toEqual({ servers: 1, ready: 1 });

  await manager.sync([{ ...SERVER, enabled: false }]);
  expect(text(await runTool(readMcp!, {}))).toContain("Docs (docs), remote, off");
  await manager.dispose();
  expect(registered.size).toBe(0);
});

test("edit_mcp updates a server, clears its token, and removes it", async () => {
  const managed: McpServerConfig = {
    ...SERVER,
    headers: { Authorization: "Bearer old", "X-Team": "a" },
  };
  const saved: McpServerDraft[] = [];
  const removed: string[] = [];
  const tool = createEditMcpTool({
    servers: () => [managed],
    save: (draft) => {
      saved.push(draft);
      return { ...managed, name: draft.name };
    },
    remove: (id) => removed.push(id),
  });

  const updated = await runTool(tool, { id: "docs", name: "Docs API", token: "new" });
  expect(text(updated)).toContain("Docs API");
  expect(saved[0]).toEqual({
    id: "docs",
    name: "Docs API",
    transport: "remote",
    url: "https://example.com/mcp",
    headers: { "X-Team": "a", Authorization: "Bearer new" },
    package: "",
    args: [],
    env: {},
    enabled: true,
  });
  expect(updated.details).toEqual({ id: "docs", action: "update", enabled: true });

  await runTool(tool, { id: "docs", token: "Bearer abc" });
  expect(saved[1]?.headers).toEqual({ "X-Team": "a", Authorization: "Bearer abc" });

  await runTool(tool, { id: "docs", token: "" });
  expect(saved[2]?.headers).toEqual({ "X-Team": "a" });

  const removedResult = await runTool(tool, { id: "docs", remove: true });
  expect(removed).toEqual(["docs"]);
  expect(removedResult.details).toEqual({ id: "docs", action: "remove", enabled: false });

  await expect(runTool(tool, { id: "missing", name: "x" })).rejects.toThrow(/read_mcp/);
});

test("a server that cannot connect reports why and offers nothing", async () => {
  const registered = new Map<string, unknown>();
  const manager = new McpManager({
    register: (tool) => {
      registered.set(tool.name, tool);
      return () => registered.delete(tool.name);
    },
    createClient: () => ({
      connect: async () => {
        throw new Error('MCP server "Docs" answered HTTP 401.');
      },
      listTools: async () => [],
      callTool: async () => ({}),
      close: async () => {},
    }),
  });
  await manager.sync([SERVER]);
  expect([...registered.keys()]).toEqual(["read_mcp"]);
  expect(manager.statuses()[0]).toMatchObject({
    state: "error",
    toolCount: 0,
    tools: [],
    error: 'MCP server "Docs" answered HTTP 401.',
  });
});

test("a disabled server is listed but never connected", async () => {
  let connections = 0;
  const manager = new McpManager({
    register: () => () => {},
    createClient: () => {
      connections += 1;
      return {
        connect: async () => {},
        listTools: async () => [],
        callTool: async () => ({}),
        close: async () => {},
      };
    },
  });
  await manager.sync([{ ...SERVER, enabled: false }]);
  expect(connections).toBe(0);
  expect(manager.statuses()[0]?.state).toBe("disabled");
});

test("saved settings keep local servers and default old ones to remote", () => {
  const servers = sanitizeMcpServers([
    { name: "Docs", url: "https://example.com/mcp" },
    {
      name: "Files",
      transport: "local",
      package: "@scope/server",
      args: ["/public"],
      env: { A: "1" },
    },
    { name: "Broken", transport: "local", package: "not a package" },
  ]);
  expect(servers.map((server) => [server.transport, server.package])).toEqual([
    ["remote", ""],
    ["local", "@scope/server"],
  ]);
  expect(mcpServerTarget(servers[1]!)).toBe("npx -y @scope/server /public");
});

test("a local draft needs a package and parses arguments and environment", () => {
  const saved = finalizeMcpServer(
    {
      name: "Files",
      transport: "local",
      package: "@modelcontextprotocol/server-filesystem",
      args: "/public\n/tmp\n",
      env: '{"API_KEY": "secret"}',
    },
    [],
  );
  expect(saved).toMatchObject({
    transport: "local",
    url: "",
    package: "@modelcontextprotocol/server-filesystem",
    args: ["/public", "/tmp"],
    env: { API_KEY: "secret" },
  });
  expect(() => finalizeMcpServer({ name: "No package", transport: "local" }, [])).toThrow(
    /npm package/,
  );
  expect(parseMcpArgsText(" -y\n\n/x ")).toEqual(["-y", "/x"]);
});

/** A stand-in local server: answers each request on stdout and records stdin. */
function fakeStdio(options: { echo?: boolean } = {}) {
  const written: Array<Record<string, unknown>> = [];
  let emit: ((line: string) => void) | undefined;
  let stopped = 0;
  const spawn: McpStdioSpawner = async (_config, handlers) => {
    emit = handlers.onStdout;
    return {
      write: async (data) => {
        const message = JSON.parse(data) as Record<string, unknown> & {
          id?: number;
          method?: string;
        };
        written.push(message);
        if (message.id === undefined) return;
        if (options.echo) emit?.(data.trim());
        const result =
          message.method === "initialize"
            ? { protocolVersion: "2025-06-18", serverInfo: { name: "fake-local" } }
            : message.method === "tools/list"
              ? { tools: [{ name: "search", inputSchema: { type: "object" } }] }
              : message.method === "tools/call"
                ? { content: [{ type: "text", text: "local ok" }] }
                : {};
        emit?.(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
      },
      stop: async () => {
        stopped += 1;
      },
    };
  };
  return {
    spawn,
    written,
    get stopped() {
      return stopped;
    },
    send: (message: Record<string, unknown>) => emit?.(JSON.stringify(message)),
  };
}

test("the local client speaks JSON-RPC over stdio and ignores its own echo", async () => {
  const server = fakeStdio({ echo: true });
  const client = new McpStdioClient(LOCAL, server.spawn);
  await client.connect();
  expect(client.serverInfo?.name).toBe("fake-local");
  expect((await client.listTools()).map((tool) => tool.name)).toEqual(["search"]);

  const result = await client.callTool("search", { query: "x" });
  expect(result.content?.[0]?.text).toBe("local ok");

  server.send({ jsonrpc: "2.0", id: 99, method: "ping" });
  await vi.waitFor(() =>
    expect(server.written).toContainEqual({ jsonrpc: "2.0", id: 99, result: {} }),
  );

  await client.close();
  expect(server.stopped).toBe(1);
  expect(server.written.filter((message) => message.error)).toEqual([]);
});

test("a local server starts npx through Acode's executor with its environment", async () => {
  const started: Array<{ command: string; alpine?: boolean }> = [];
  const written: string[] = [];
  const stopped: string[] = [];
  let deliver: ((type: string, data: string) => void) | undefined;
  let stopService = 0;
  vi.stubGlobal("Executor", {
    start: async (
      command: string,
      onData: (type: string, data: string) => void,
      alpine?: boolean,
    ) => {
      started.push({ command, alpine });
      deliver = onData;
      return "process-1";
    },
    write: async (_id: string, input: string) => {
      written.push(input);
      const message = JSON.parse(input) as { id?: number; method?: string };
      if (message.id === undefined) return "";
      const result =
        message.method === "initialize" ? { protocolVersion: "2025-06-18" } : { tools: [] };
      deliver?.("stdout", JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
      return "";
    },
    stop: async (id: string) => {
      stopped.push(id);
      return "";
    },
    listProcesses: async () => [],
    stopService: async () => {
      stopService += 1;
      return "";
    },
  });

  const client = new McpStdioClient(LOCAL);
  await client.connect();
  expect(await client.listTools()).toEqual([]);

  expect(started).toHaveLength(1);
  expect(started[0]?.alpine).toBe(true);
  expect(started[0]?.command).toContain("stty -echo");
  expect(started[0]?.command).toContain("npx");
  expect(started[0]?.command).toContain("'@modelcontextprotocol/server-filesystem'");
  expect(started[0]?.command).toContain("'/public'");
  expect(started[0]?.command).toContain("export API_KEY='secret'");
  expect(written[0]).toMatch(/}\n$/);
  expect(JSON.parse(written[0]!).method).toBe("initialize");

  await client.close();
  expect(stopped).toEqual(["process-1"]);
  await vi.waitFor(() => expect(stopService).toBe(1));
});

test("a local server that exits before answering reports its stderr", async () => {
  const client = new McpStdioClient(LOCAL, async (_config, handlers) => {
    queueMicrotask(() => {
      handlers.onStderr("npm ERR! 404 Not Found");
      handlers.onExit(1);
    });
    return { write: () => {}, stop: () => {} };
  });
  await expect(client.connect()).rejects.toThrow(/404 Not Found/);
});

test("the manager reports a local server by its npx command", async () => {
  const manager = new McpManager({
    register: () => () => {},
    createClient: () => ({
      connect: async () => {},
      listTools: async () => [],
      callTool: async () => ({}),
      close: async () => {},
    }),
  });
  await manager.sync([LOCAL]);
  expect(manager.statuses()[0]).toMatchObject({
    transport: "local",
    url: "npx -y @modelcontextprotocol/server-filesystem /public",
    state: "ready",
  });
  await manager.dispose();
});

test("edit_mcp switches a server to local", async () => {
  const drafts: McpServerDraft[] = [];
  const tool = createEditMcpTool({
    servers: () => [SERVER],
    save: (draft) => {
      drafts.push(draft);
      return { ...SERVER, transport: "local", package: "pkg" };
    },
    remove: () => {},
  });
  const result = await runTool(tool, {
    id: "docs",
    transport: "local",
    package: "@scope/server",
    args: ["/public"],
    env: { A: "1" },
  });
  expect(text(result)).toContain("Docs");
  expect(drafts[0]).toMatchObject({
    transport: "local",
    package: "@scope/server",
    args: ["/public"],
    env: { A: "1" },
    url: "https://example.com/mcp",
  });
});
