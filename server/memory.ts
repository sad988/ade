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
  /**
   * Explicit opt-in per-project bank URL override. When set it replaces
   * `hindsightUrl` for this project's memory calls; using a new bank URL may
   * create a new bank server-side on first `retain` and isolates the project
   * from the shared bank. Never set implicitly.
   */
  hindsightBankUrl?: string;
  /**
   * Explicit opt-in: allow ADE to call the non-destructive `update_bank` only
   * when `get_bank` confirms a valid response with an empty bank. Default false.
   */
  hindsightAllowBankInit?: boolean;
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
    // MCP tool-level errors (isError: true) are failures, not content.
    if (msg.result.isError === true) return null;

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
    hindsightBankUrl?: string;
    hindsightAllowBankInit?: boolean;
    graphifyEnabled?: boolean;
    graphifyUrl?: string;
    scope?: MemoryScope;
  } | null,
): ResolvedMemoryConfig {
  const base: ResolvedMemoryConfig = {
    enabled: settings?.memoryEnabled ?? true,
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
    hindsightBankUrl: runOverride.hindsightBankUrl ?? base.hindsightBankUrl,
    hindsightAllowBankInit: runOverride.hindsightAllowBankInit ?? base.hindsightAllowBankInit,
    graphifyEnabled: runOverride.graphifyEnabled ?? base.graphifyEnabled,
    graphifyUrl: runOverride.graphifyUrl ?? base.graphifyUrl,
    scope: runOverride.scope ?? base.scope,
  };
}

/**
 * Effective Hindsight bank endpoint for a resolved memory config.
 *
 * By default this is the configured shared `hindsightUrl`, left completely
 * unchanged so memories already stored in the shared bank stay usable; project
 * isolation happens via `project:<projectId>` tags on recall/retain. A custom
 * per-project `hindsightBankUrl` is honored only when the user explicitly
 * configured it (documented opt-in; may create a new bank server-side).
 */
export function resolveHindsightBankUrl(memory: ResolvedMemoryConfig): string {
  const override = memory.hindsightBankUrl?.trim();
  return override || memory.hindsightUrl.trim();
}

/** True when the project uses an explicit per-project bank URL instead of the shared bank. */
export function usesDedicatedHindsightBank(memory: ResolvedMemoryConfig): boolean {
  const override = memory.hindsightBankUrl?.trim();
  return !!override && override !== memory.hindsightUrl.trim();
}

/** Tag isolating a Paseo project's memories inside the shared Hindsight bank. */
export function projectMemoryTag(projectId: string): string {
  return `project:${projectId}`;
}

/**
 * Merge the `project:<projectId>` isolation tag into a tag list (deduplicated,
 * order-preserving). Used on both `recall` and `retain` so shared-bank memories
 * stay attributable to their project.
 */
export function withProjectMemoryTags(
  tags: readonly string[] | undefined,
  projectId: string | null | undefined,
): string[] {
  const out = [...(tags ?? [])];
  const tag = projectId?.trim() ? projectMemoryTag(projectId.trim()) : null;
  if (tag && !out.includes(tag)) out.push(tag);
  return out;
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
    servers.hindsight = { type: "http", url: resolveHindsightBankUrl(memory) };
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
  options?: { signal?: AbortSignal; maxTokens?: number; projectId?: string | null },
): Promise<string | null> {
  if (!memory.enabled || !memory.hindsightEnabled || !query.trim()) return null;
  const projectId = options?.projectId?.trim();
  const text = await callMcpToolHttp(
    resolveHindsightBankUrl(memory),
    "recall",
    {
      query: query.trim(),
      max_tokens: options?.maxTokens ?? 2048,
      budget: "mid",
      // Isolate shared-bank recall to this project's tagged memories.
      ...(projectId ? { tags: [projectMemoryTag(projectId)] } : {}),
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
    /** Paseo project id; merged in as the `project:<id>` isolation tag. */
    projectId?: string | null;
    metadata?: Record<string, unknown>;
  },
  options?: { signal?: AbortSignal },
): Promise<boolean> {
  if (!memory.enabled || !memory.hindsightEnabled || !payload.content.trim()) return false;
  const text = await callMcpToolHttp(
    resolveHindsightBankUrl(memory),
    "retain",
    {
      content: payload.content.trim(),
      context: payload.context ?? "ade_run",
      tags: withProjectMemoryTags(payload.tags, payload.projectId),
      metadata: payload.metadata ?? {},
    },
    { signal: options?.signal },
  );
  return text !== null;
}

// ---------------------------------------------------------------------------
// Hindsight bank inspection & opt-in initialization
// ---------------------------------------------------------------------------

/**
 * Strict classification of a `get_bank` probe:
 * - `okWithMission`: valid bank response carrying a name or mission.
 * - `okEmpty`:    valid bank response with empty `name` AND empty `mission`.
 * - `error`:      the call failed (transport, MCP error, timeout).
 * - `unknownShape`: a response arrived but is not a recognizable bank record.
 */
export type HindsightBankCheck = "okWithMission" | "okEmpty" | "error" | "unknownShape";

export interface HindsightBankInspection {
  outcome: HindsightBankCheck;
  name?: string;
  mission?: string;
  /** Human-readable detail for status display (never contains secrets). */
  detail?: string;
}

function bankRecordOf(parsed: unknown): Record<string, unknown> | null {
  if (!isRecord(parsed)) return null;
  for (const key of ["bank", "data", "result"] as const) {
    const nested = parsed[key];
    if (isRecord(nested)) return nested;
  }
  return parsed;
}

function bankStringField(record: Record<string, unknown>, key: string): string | null | undefined {
  if (!(key in record)) return undefined;
  const value = record[key];
  return typeof value === "string" ? value : null;
}

/**
 * Probe the Hindsight bank behind `url` with the MCP `get_bank` tool and
 * classify the result strictly. This is read-only: it never calls
 * `update_bank`, `delete_bank`, or `clear_memories`.
 */
export async function inspectHindsightBank(
  url: string,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<HindsightBankInspection> {
  const trimmed = url.trim();
  if (!trimmed) {
    return { outcome: "error", detail: "No Hindsight URL configured." };
  }
  const text = await callMcpToolHttp(trimmed, "get_bank", {}, {
    signal: options?.signal,
    timeoutMs: options?.timeoutMs,
  });
  if (text === null) {
    return { outcome: "error", detail: "get_bank call failed or timed out." };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { outcome: "unknownShape", detail: "get_bank did not return JSON." };
  }
  const record = bankRecordOf(parsed);
  if (!record) {
    return { outcome: "unknownShape", detail: "get_bank returned a non-object payload." };
  }

  const name = bankStringField(record, "name");
  const mission = bankStringField(record, "mission");
  // Strict shape: a valid bank record carries BOTH `name` and `mission` as
  // strings. Anything else (missing field, wrong type) is unknownShape so the
  // ensure path never writes to a bank it cannot identify.
  if (name === undefined || mission === undefined) {
    return { outcome: "unknownShape", detail: "get_bank response is missing the name or mission field." };
  }
  if (name === null || mission === null) {
    return { outcome: "unknownShape", detail: "get_bank name/mission fields have unexpected types." };
  }

  if (!name.trim() && !mission.trim()) {
    return { outcome: "okEmpty", name, mission };
  }
  return { outcome: "okWithMission", name, mission };
}

/**
 * Non-destructive bank initialization: calls `update_bank` to record the
 * project's mission/description. Callers must gate this behind
 * `hindsightAllowBankInit === true` AND an `okEmpty` `inspectHindsightBank`
 * outcome — this function performs no checks of its own beyond a non-empty URL.
 * It never calls `delete_bank` or `clear_memories`.
 */
export async function registerHindsightProject(
  url: string,
  project: { projectId: string; projectName?: string; mission?: string },
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<boolean> {
  const trimmed = url.trim();
  const projectId = project.projectId.trim();
  if (!trimmed || !projectId) return false;

  const label = project.projectName?.trim() || projectId;
  const mission =
    project.mission?.trim() ||
    `ADE project "${label}" (id: ${projectId}). Memories for this project are tagged "${projectMemoryTag(projectId)}"; the shared bank stays usable for other projects.`;

  const text = await callMcpToolHttp(
    trimmed,
    "update_bank",
    { mission },
    { signal: options?.signal, timeoutMs: options?.timeoutMs },
  );
  return text !== null;
}
