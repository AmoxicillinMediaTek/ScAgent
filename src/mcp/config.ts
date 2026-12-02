/** How the agent reaches a Model Context Protocol server. */
export type McpTransport = "remote" | "local";

/** One Model Context Protocol server the agent may call tools on. */
export type McpServerConfig = {
  id: string;
  name: string;
  /** remote is Streamable HTTP; local is an npx process spoken to over stdio. */
  transport: McpTransport;
  /** Remote only; empty for local servers. */
  url: string;
  headers: Record<string, string>;
  /** Local only: the npm package `npx -y` installs and runs. */
  package: string;
  /** Local only: arguments after the package. */
  args: string[];
  /** Local only: environment variables for the process. */
  env: Record<string, string>;
  enabled: boolean;
};

export type McpServerDraft = {
  id?: string;
  name: string;
  transport?: McpTransport;
  url?: string;
  headers?: string | Record<string, string>;
  package?: string;
  args?: string[] | string;
  env?: string | Record<string, string>;
  enabled?: boolean;
};

export const MAX_MCP_SERVERS = 20;

const SERVER_ID = /^[a-z][a-z0-9-]{0,31}$/;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const PACKAGE = /^(?:@[A-Za-z0-9][\w.-]*\/)?[A-Za-z0-9][\w.-]*(?:@[\w.^~<>=|*-]+)?$/;
const MAX_HEADERS = 20;
const MAX_HEADER_VALUE = 4_096;
const MAX_URL = 500;
const MAX_ARGS = 40;
const MAX_ARG = 2_048;
const MAX_PACKAGE = 214;

export function slugifyMcpServerId(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  if (!slug) return "server";
  return /^[a-z]/.test(slug) ? slug : `s-${slug}`.slice(0, 32);
}

export function allocateMcpServerId(name: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const base = slugifyMcpServerId(name);
  if (!used.has(base)) return base;
  for (let n = 2; n < 100; n++) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, 32 - suffix.length)}${suffix}`;
    if (!used.has(candidate)) return candidate;
  }
  throw new Error("Could not allocate a unique MCP server id.");
}

/** Keeps http(s) URLs usable as-is; MCP endpoints often carry a path such as `/mcp`. */
export function normalizeMcpUrl(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_URL) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  if (parsed.username || parsed.password) return undefined;
  if (!parsed.hostname) return undefined;
  parsed.hash = "";
  return parsed.toString().replace(/\/$/, "") || undefined;
}

/** An npm package name with an optional scope and version tag, as `npx` expects it. */
export function sanitizeMcpPackage(value: unknown): string | undefined {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > MAX_PACKAGE || !PACKAGE.test(text)) return undefined;
  return text;
}

export function sanitizeMcpHeaders(value: unknown): Record<string, string> {
  return sanitizeNamedValues(value, HEADER_NAME);
}

/** One-line environment values that a shell can export. */
export function sanitizeMcpEnv(value: unknown): Record<string, string> {
  return sanitizeNamedValues(value, ENV_NAME);
}

function sanitizeNamedValues(value: unknown, namePattern: RegExp): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const entries: Record<string, string> = {};
  let count = 0;
  for (const [name, raw] of Object.entries(value as Record<string, unknown>)) {
    if (count >= MAX_HEADERS) break;
    if (!namePattern.test(name) || typeof raw !== "string") continue;
    const entry = raw.trim();
    if (!entry || entry.length > MAX_HEADER_VALUE || /[\r\n]/.test(entry)) continue;
    entries[name] = entry;
    count += 1;
  }
  return entries;
}

export function sanitizeMcpArgs(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const args: string[] = [];
  for (const item of value) {
    if (args.length >= MAX_ARGS) break;
    if (typeof item !== "string") continue;
    const arg = item.trim();
    if (!arg || arg.length > MAX_ARG || /[\0\r\n]/.test(arg)) continue;
    args.push(arg);
  }
  return args;
}

/** Headers as typed in the settings form: a JSON object, or blank for none. */
export function parseMcpHeadersText(text: string): Record<string, string> {
  return parseJsonObject(
    text,
    "Headers",
    sanitizeMcpHeaders,
    "Some headers were rejected: names may only use letters, digits and dashes, values one line each.",
  );
}

/** Environment as typed in the settings form: a JSON object, or blank for none. */
export function parseMcpEnvText(text: string): Record<string, string> {
  return parseJsonObject(
    text,
    "Environment",
    sanitizeMcpEnv,
    "Some variables were rejected: names may only use letters, digits and underscores, values one line each.",
  );
}

function parseJsonObject(
  text: string,
  label: string,
  sanitize: (value: unknown) => Record<string, string>,
  rejected: string,
): Record<string, string> {
  const trimmed = text.trim();
  if (!trimmed) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error(`${label} must be a JSON object, for example {"KEY": "value"}.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error(`${label} must be a JSON object, for example {"KEY": "value"}.`);
  const sanitized = sanitize(parsed);
  if (Object.keys(sanitized).length !== Object.keys(parsed).length) throw new Error(rejected);
  return sanitized;
}

/** Arguments as typed in the settings form: one per line. */
export function parseMcpArgsText(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, MAX_ARGS);
}

export function sanitizeMcpServer(
  value: unknown,
  taken: Iterable<string> = [],
): McpServerConfig | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name.trim().slice(0, 80) : "";
  if (!name) return undefined;
  // Servers saved before local transport existed are remote.
  const transport: McpTransport = record.transport === "local" ? "local" : "remote";
  const url = transport === "remote" ? normalizeMcpUrl(String(record.url ?? "")) : undefined;
  const pkg = transport === "local" ? sanitizeMcpPackage(record.package) : undefined;
  if (transport === "remote" ? !url : !pkg) return undefined;
  const existingId = typeof record.id === "string" ? record.id.trim().toLowerCase() : undefined;
  if (existingId && !SERVER_ID.test(existingId)) return undefined;
  const id =
    existingId && ![...taken].includes(existingId) ? existingId : allocateMcpServerId(name, taken);
  return {
    id,
    name,
    transport,
    url: url ?? "",
    headers: transport === "remote" ? sanitizeMcpHeaders(record.headers) : {},
    package: pkg ?? "",
    args: transport === "local" ? sanitizeMcpArgs(record.args) : [],
    env: transport === "local" ? sanitizeMcpEnv(record.env) : {},
    enabled: record.enabled !== false,
  };
}

export function sanitizeMcpServers(value: unknown): McpServerConfig[] {
  if (!Array.isArray(value)) return [];
  const servers: McpServerConfig[] = [];
  const taken: string[] = [];
  for (const item of value) {
    if (servers.length >= MAX_MCP_SERVERS) break;
    const server = sanitizeMcpServer(item, taken);
    if (!server) continue;
    taken.push(server.id);
    servers.push(server);
  }
  return servers;
}

export function finalizeMcpServer(
  draft: McpServerDraft,
  existing: readonly McpServerConfig[],
): McpServerConfig {
  const name = draft.name.trim().slice(0, 80);
  if (!name) throw new Error("Enter a name for this MCP server.");
  const current = draft.id ? existing.find((server) => server.id === draft.id) : undefined;
  if (draft.id && !current) throw new Error("That MCP server no longer exists.");
  const transport = draft.transport ?? current?.transport ?? "remote";
  const url = transport === "remote" ? normalizeMcpUrl(draft.url ?? current?.url ?? "") : undefined;
  if (transport === "remote" && !url)
    throw new Error("Enter the server's http(s) URL, for example https://example.com/mcp");
  const pkg =
    transport === "local" ? sanitizeMcpPackage(draft.package ?? current?.package) : undefined;
  if (transport === "local" && !pkg)
    throw new Error(
      "Enter the npm package for this local server, for example @modelcontextprotocol/server-filesystem.",
    );
  const taken = existing.filter((server) => server.id !== draft.id).map((server) => server.id);
  const id = current?.id ?? allocateMcpServerId(name, taken);
  const headers =
    transport === "remote"
      ? typeof draft.headers === "string"
        ? parseMcpHeadersText(draft.headers)
        : sanitizeMcpHeaders(draft.headers ?? current?.headers ?? {})
      : {};
  const args =
    transport === "local"
      ? typeof draft.args === "string"
        ? parseMcpArgsText(draft.args)
        : sanitizeMcpArgs(draft.args ?? current?.args ?? [])
      : [];
  const env =
    transport === "local"
      ? typeof draft.env === "string"
        ? parseMcpEnvText(draft.env)
        : sanitizeMcpEnv(draft.env ?? current?.env ?? {})
      : {};
  return {
    id,
    name,
    transport,
    url: url ?? "",
    headers,
    package: pkg ?? "",
    args,
    env,
    enabled: draft.enabled ?? current?.enabled ?? true,
  };
}

/** The command the local transport runs inside Acode Terminal's Alpine sandbox. */
export function mcpServerCommand(config: McpServerConfig): string[] {
  return ["npx", "-y", config.package, ...config.args];
}

/** What the settings and `read_mcp` show for a server: its URL or its npx command. */
export function mcpServerTarget(config: McpServerConfig): string {
  if (config.transport === "remote") return config.url;
  return mcpServerCommand(config)
    .map((part) => (/^[\w@%+=:,./-]+$/.test(part) ? part : `'${part.replace(/'/g, `'\\''`)}'`))
    .join(" ");
}

export function upsertMcpServer(
  existing: readonly McpServerConfig[],
  server: McpServerConfig,
): McpServerConfig[] {
  const next = existing.filter((item) => item.id !== server.id);
  next.unshift(server);
  return next.slice(0, MAX_MCP_SERVERS);
}

export function sameMcpServer(a: McpServerConfig, b: McpServerConfig): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.transport === b.transport &&
    a.url === b.url &&
    a.package === b.package &&
    a.enabled === b.enabled &&
    sameHeaders(a.headers, b.headers) &&
    sameList(a.args, b.args) &&
    sameHeaders(a.env, b.env)
  );
}

function sameHeaders(a: Record<string, string>, b: Record<string, string>): boolean {
  const names = Object.keys(a);
  if (names.length !== Object.keys(b).length) return false;
  return names.every((name) => a[name] === b[name]);
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}
