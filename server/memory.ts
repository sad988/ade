import type { PaseoAgentConfig } from "@getpaseo/client";

export type AdeMcpServers = NonNullable<PaseoAgentConfig["mcpServers"]>;

export type MemoryScope = "all_roles" | "debate_only" | "execution_only";
export type AgentMemoryRole =
  | "proposer"
  | "critic"
  | "synthesizer"
  | "executor"
  | "reviewer";

export interface ResolvedMemoryConfig {
  enabled: boolean;
  hindsightEnabled: boolean;
  hindsightUrl: string;
  graphifyEnabled: boolean;
  graphifyUrl: string;
  scope: MemoryScope;
}

const MCP_TIMEOUT_MS = 6000;
const MCP_PROTOCOL_VERSION = "2025-03-26";

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse a fetch response that may be plain JSON or an SSE stream of JSON-RPC messages. */
async function parseMcpResponse(response: Response, id: number): Promise<JsonRpcResponse | null> {
  const contentType = response.headers.get("content-type") ?? "";
  const text = await response.text();
  if (!text.trim()) return null;

  if (contentType.includes("text/event-stream")) {
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const msg = JSON.parse(payload) as JsonRpcResponse;
        if (msg.id === id) return msg;
      } catch {
        // ignore non-JSON SSE frames
      }
    }
    return null;
  }

  try {
    const msg = JSON.parse(text) as JsonRpcResponse;
    return msg.id === id ? msg : msg;
  } catch {
    return null;
  }
}

interface McpSession {
  sessionId: string | null;
}

async function mcpPost(
  url: string,
  body: Record<string, unknown>,
  session: McpSession,
  signal?: AbortSignal,
): Promise<Response | null> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(session.sessionId ? { "mcp-session-id": session.sessionId } : {}),
      },
      body: JSON.stringify(body),
      signal,
    });
    const sid = res.headers.get("mcp-session-id");
    if (sid) session.sessionId = sid;
    return res;
  } catch {
    return null;
  }
}

async function mcpInitialize(url: string, signal?: AbortSignal): Promise<McpSession | null> {
  const session: McpSession = { sessionId: null };
  const res = await mcpPost(
    url,
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "ade-plugin", version: "0.0.0" },
      },
    },
    session,
    signal,
  );
  if (!res || !res.ok) return null;
  const msg = await parseMcpResponse(res, 1);
  if (!msg || msg.error) return null;

  // Notify initialized (best-effort; some servers don't require it)
  await mcpPost(
    url,
    { jsonrpc: "2.0", method: "notifications/initialized" },
    session,
    signal,
  );
  return session;
}

/** Call an MCP tool over streamable HTTP. Returns the concatenated text content or null. */
export async function callMcpToolHttp(
  url: string,
  toolName: string,
  args: Record<string, unknown>,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<string | null> {
  const timeoutMs = options?.timeoutMs ?? MCP_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onOuterAbort = () => controller.abort();
  options?.signal?.addEventListener("abort", onOuterAbort, { once: true });

  try {
    const session = await mcpInitialize(url, controller.signal);
    if (!session) return null;

    const res = await mcpPost(
      url,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: toolName, arguments: args },
      },
      session,
      controller.signal,
    );
    if (!res || !res.ok) return null;

    const msg = await parseMcpResponse(res, 2);
    if (!msg || msg.error || !isRecord(msg.result)) return null;

    const content = msg.result.content;
    if (!Array.isArray(content)) return null;
    const texts = content
      .map((c) => (isRecord(c) && c.type === "text" && typeof c.text === "string" ? c.text : ""))
      .filter(Boolean);
    return texts.join("\n\n").trim() || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener("abort", onOuterAbort);
  }
}

/**
 * Resolve the effective memory configuration for a run by merging plugin settings
 * with optional per-run overrides.
 */
export function resolveMemoryConfig(
  settings: {
    memoryEnabled: boolean;
    hindsightEnabled: boolean;
    hindsightUrl: string;
    graphifyEnabled: boolean;
    graphifyUrl: string;
    memoryScope: MemoryScope;
  } | null,
  runOverride?: {
    enabled?: boolean;
    hindsightEnabled?: boolean;
    hindsightUrl?: string;
    graphifyEnabled?: boolean;
    graphifyUrl?: string;
    scope?: MemoryScope;
  } | null,
): ResolvedMemoryConfig {
  const base: ResolvedMemoryConfig = {
    enabled: settings?.memoryEnabled ?? false,
    hindsightEnabled: settings?.hindsightEnabled ?? true,
    hindsightUrl: settings?.hindsightUrl ?? "http://localhost:8888/mcp/memory/",
    graphifyEnabled: settings?.graphifyEnabled ?? true,
    graphifyUrl: settings?.graphifyUrl ?? "http://localhost:8889/sse",
    scope: settings?.memoryScope ?? "all_roles",
  };
  if (!runOverride) return base;
  return {
    enabled: runOverride.enabled ?? base.enabled,
    hindsightEnabled: runOverride.hindsightEnabled ?? base.hindsightEnabled,
    hindsightUrl: runOverride.hindsightUrl ?? base.hindsightUrl,
    graphifyEnabled: runOverride.graphifyEnabled ?? base.graphifyEnabled,
    graphifyUrl: runOverride.graphifyUrl ?? base.graphifyUrl,
    scope: runOverride.scope ?? base.scope,
  };
}

const DEBATE_ROLES = new Set<AgentMemoryRole>(["proposer", "critic", "synthesizer"]);
const EXECUTION_ROLES = new Set<AgentMemoryRole>(["executor", "reviewer"]);

/**
 * Build the mcpServers map to attach to an ADE agent's session config, or undefined
 * when memory integration is disabled or the role is outside the configured scope.
 */
export function buildAgentMcpServers(
  memory: ResolvedMemoryConfig | null | undefined,
  role: AgentMemoryRole,
): AdeMcpServers | undefined {
  if (!memory?.enabled) return undefined;

  const inScope =
    memory.scope === "all_roles" ||
    (memory.scope === "debate_only" && DEBATE_ROLES.has(role)) ||
    (memory.scope === "execution_only" && EXECUTION_ROLES.has(role));
  if (!inScope) return undefined;

  const servers: AdeMcpServers = {};
  if (memory.hindsightEnabled && memory.hindsightUrl.trim()) {
    servers.hindsight = { type: "http", url: memory.hindsightUrl.trim() };
  }
  if (memory.graphifyEnabled && memory.graphifyUrl.trim()) {
    servers.graphify = { type: "sse", url: memory.graphifyUrl.trim() };
  }
  return Object.keys(servers).length > 0 ? servers : undefined;
}

/** Quick reachability probe for a memory endpoint (used for workspace profiles). */
export async function probeEndpoint(url: string, timeoutMs = 1500): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    await fetch(url, {
      method: "GET",
      signal: controller.signal,
      headers: { Accept: "*/*" },
    });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Recall relevant memories from hindsight for a run goal. Returns a markdown
 * section suitable for appending to the docs context brief, or null on failure.
 */
export async function recallMemory(
  memory: ResolvedMemoryConfig,
  query: string,
  options?: { signal?: AbortSignal; maxTokens?: number },
): Promise<string | null> {
  if (!memory.enabled || !memory.hindsightEnabled || !query.trim()) return null;
  const text = await callMcpToolHttp(
    memory.hindsightUrl,
    "recall",
    {
      query: query.trim(),
      max_tokens: options?.maxTokens ?? 2048,
      budget: "mid",
    },
    { signal: options?.signal },
  );
  if (!text) return null;
  return `## Recalled Memory (hindsight)\n\n${text}`;
}

/**
 * Retain a run summary into hindsight long-term memory. Best-effort; returns
 * true when the retain call produced a response.
 */
export async function retainMemory(
  memory: ResolvedMemoryConfig,
  payload: {
    content: string;
    context?: string;
    tags?: string[];
    metadata?: Record<string, unknown>;
  },
  options?: { signal?: AbortSignal },
): Promise<boolean> {
  if (!memory.enabled || !memory.hindsightEnabled || !payload.content.trim()) return false;
  const text = await callMcpToolHttp(
    memory.hindsightUrl,
    "retain",
    {
      content: payload.content.trim(),
      context: payload.context ?? "ade_run",
      tags: payload.tags ?? [],
      metadata: payload.metadata ?? {},
    },
    { signal: options?.signal },
  );
  return text !== null;
}
