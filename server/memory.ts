import os from "node:os";
import path from "node:path";
import type { PaseoAgentConfig } from "@getpaseo/client";
import { projectBankSlug } from "../shared/project-config";
import { normalizeGraphifyUrl } from "../shared/settings";

export { normalizeGraphifyUrl };
export { projectBankSlug };

export type AdeMcpServers = NonNullable<PaseoAgentConfig["mcpServers"]>;

export type MemoryScope = "all_roles" | "debate_only" | "execution_only";
export type AgentMemoryRole =
  | "proposer"
  | "critic"
  | "synthesizer"
  | "executor"
  | "reviewer";

/** Host→server path mapping for Graphify's `project_path` hint. */
export interface GraphifyPathMapping {
  hostPath: string;
  serverPath: string;
}

/** Which Hindsight bank a resolved memory config reads and writes. */
export type HindsightBankSource = "user" | "project" | "shared";
export type HindsightBankMode = "per_project" | "shared";

const DEFAULT_GRAPHIFY_PATH_MAPPINGS: GraphifyPathMapping[] = [
  { hostPath: "~/projects", serverPath: "/workspace" },
];

export interface ResolvedMemoryConfig {
  enabled: boolean;
  hindsightEnabled: boolean;
  hindsightUrl: string;
  /**
   * Explicit per-project bank URL override. When set (and different from the
   * shared `hindsightUrl`) it wins over every other bank source; using a new
   * bank URL may create a new bank server-side on first `retain`.
   */
  hindsightBankUrl?: string;
  /**
   * Bank selection (ade-config v10): "per_project" derives each Paseo project's
   * own bank from `projectRootPath` (same bank the interactive session uses);
   * "shared" keeps every project on `hindsightUrl` isolated by `project:<id>`
   * tags only.
   */
  hindsightBankMode: HindsightBankMode;
  /**
   * Paseo project root on the host (never a worktree path). Used to derive the
   * per-project bank slug and the Graphify `project_path`; absent → shared bank.
   */
  projectRootPath?: string;
  /**
   * Explicit opt-in: allow ADE to call the non-destructive `update_bank` only
   * when `get_bank` confirms a valid response with an empty bank. Default false.
   */
  hindsightAllowBankInit?: boolean;
  graphifyEnabled: boolean;
  graphifyUrl: string;
  /** Host→server path mappings for the Graphify `project_path` hint. */
  graphifyPathMappings: GraphifyPathMapping[];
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

type McpPostResult = { ok: true; res: Response } | { ok: false; reason: string };

/** Shared abort state: distinguishes the call timeout from an outer abort. */
interface McpCallState {
  timedOut: boolean;
}

function describeFetchError(err: unknown, state: McpCallState, timeoutMs: number, outerAborted: boolean): string {
  if (state.timedOut) return `timed out after ${timeoutMs}ms`;
  if (outerAborted) return "aborted by caller";
  const msg = err instanceof Error ? err.message : String(err);
  const short = msg.length > 120 ? `${msg.slice(0, 117)}...` : msg;
  return `network error${short ? `: ${short}` : ""}`;
}

async function mcpPost(
  url: string,
  body: Record<string, unknown>,
  session: McpSession,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  state: McpCallState,
): Promise<McpPostResult> {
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
    return { ok: true, res };
  } catch (err) {
    return {
      ok: false,
      reason: describeFetchError(err, state, timeoutMs, signal?.aborted === true && !state.timedOut),
    };
  }
}

type McpInitializeResult = { ok: true; session: McpSession } | { ok: false; reason: string };

async function mcpInitialize(
  url: string,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  state: McpCallState,
): Promise<McpInitializeResult> {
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
    timeoutMs,
    state,
  );
  if (!res.ok) return { ok: false, reason: `initialize failed: ${res.reason}` };
  if (!res.res.ok) return { ok: false, reason: `initialize failed: HTTP ${res.res.status}` };
  const msg = await parseMcpResponse(res.res, 1);
  if (!msg) return { ok: false, reason: "initialize failed: no JSON-RPC response" };
  if (msg.error) {
    return {
      ok: false,
      reason: `initialize failed: JSON-RPC error ${msg.error.code ?? "?"}: ${msg.error.message ?? "unknown"}`,
    };
  }

  // Notify initialized (best-effort; some servers don't require it)
  await mcpPost(
    url,
    { jsonrpc: "2.0", method: "notifications/initialized" },
    session,
    signal,
    timeoutMs,
    state,
  );
  return { ok: true, session };
}

/** Concatenated text content of an MCP tool result (empty string when absent). */
function mcpResultText(result: Record<string, unknown>): string {
  const content = result.content;
  if (!Array.isArray(content)) return "";
  return content
    .map((c) => (isRecord(c) && c.type === "text" && typeof c.text === "string" ? c.text : ""))
    .filter(Boolean)
    .join("\n\n")
    .trim();
}

export type McpToolCallResult = { ok: true; text: string } | { ok: false; reason: string };

/**
 * Call an MCP tool over streamable HTTP with an explicit outcome: `ok` carries
 * the concatenated text content; `reason` is a short human-readable cause —
 * HTTP status, JSON-RPC error, tool `isError` text (first 200 chars), timeout,
 * or network error. Tool-level `isError` results are failures, not content.
 */
export async function callMcpToolDetailed(
  url: string,
  toolName: string,
  args: Record<string, unknown>,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<McpToolCallResult> {
  const timeoutMs = options?.timeoutMs ?? MCP_TIMEOUT_MS;
  const controller = new AbortController();
  const state: McpCallState = { timedOut: false };
  const timer = setTimeout(() => {
    state.timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onOuterAbort = () => controller.abort();
  options?.signal?.addEventListener("abort", onOuterAbort, { once: true });

  try {
    const init = await mcpInitialize(url, controller.signal, timeoutMs, state);
    if (!init.ok) return init;

    const res = await mcpPost(
      url,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: toolName, arguments: args },
      },
      init.session,
      controller.signal,
      timeoutMs,
      state,
    );
    if (!res.ok) return { ok: false, reason: res.reason };
    if (!res.res.ok) return { ok: false, reason: `HTTP ${res.res.status}` };

    const msg = await parseMcpResponse(res.res, 2);
    if (!msg) return { ok: false, reason: "no JSON-RPC response" };
    if (msg.error) {
      return {
        ok: false,
        reason: `JSON-RPC error ${msg.error.code ?? "?"}: ${msg.error.message ?? "unknown"}`,
      };
    }
    if (!isRecord(msg.result)) return { ok: false, reason: "malformed tool result" };
    if (msg.result.isError === true) {
      const detail = mcpResultText(msg.result).slice(0, 200);
      return { ok: false, reason: `tool error: ${detail || "tool reported isError"}` };
    }
    return { ok: true, text: mcpResultText(msg.result) };
  } catch (err) {
    return {
      ok: false,
      reason: describeFetchError(
        err,
        state,
        timeoutMs,
        options?.signal?.aborted === true && !state.timedOut,
      ),
    };
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener("abort", onOuterAbort);
  }
}

/**
 * Call an MCP tool over streamable HTTP. Returns the concatenated text content
 * or null on any failure (see `callMcpToolDetailed` for the reason).
 */
export async function callMcpToolHttp(
  url: string,
  toolName: string,
  args: Record<string, unknown>,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<string | null> {
  const result = await callMcpToolDetailed(url, toolName, args, options);
  return result.ok && result.text ? result.text : null;
}

/**
 * MCP transport for a Graphify URL: a path ending in `/sse` (after stripping
 * trailing slashes) selects the SSE transport; everything else — including the
 * `/mcp` Streamable HTTP endpoint — selects `http`.
 */
export function graphifyTransportFor(url: string): "http" | "sse" {
  try {
    const pathname = new URL(url).pathname.replace(/\/+$/, "");
    return pathname.endsWith("/sse") ? "sse" : "http";
  } catch {
    return "http";
  }
}

/**
 * Derive a project's own bank URL from the shared `hindsightUrl` by swapping
 * the final `/mcp/<bank>/` path segment, e.g.
 * `http://localhost:8888/mcp/memory/` + `tci-clm` →
 * `http://localhost:8888/mcp/tci-clm/`. Returns null when the URL has no
 * `/mcp/<bank>/` segment to swap or the slug is empty.
 */
export function deriveProjectBankUrl(hindsightUrl: string, slug: string): string | null {
  const bank = slug.trim();
  if (!bank) return null;
  try {
    const parsed = new URL(hindsightUrl);
    const segment = /\/mcp\/[^/]+\/?$/;
    if (!segment.test(parsed.pathname)) return null;
    parsed.pathname = parsed.pathname.replace(segment, `/mcp/${bank}/`);
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Resolve which Hindsight bank a memory config uses, in priority order:
 * 1. `hindsightBankUrl` — explicit user opt-in (ignored when identical to the
 *    shared URL, matching the previous `usesDedicatedHindsightBank` rule);
 * 2. per-project bank — `hindsightBankMode === "per_project"` with a known
 *    `projectRootPath`, a non-empty slug and a derivable `/mcp/<bank>/` URL;
 * 3. the shared `hindsightUrl`.
 */
export function resolveHindsightBank(
  memory: ResolvedMemoryConfig,
): { url: string; source: HindsightBankSource } {
  const sharedUrl = memory.hindsightUrl.trim();
  const userUrl = memory.hindsightBankUrl?.trim();
  if (userUrl && userUrl !== sharedUrl) return { url: userUrl, source: "user" };

  if (memory.hindsightBankMode === "per_project") {
    const root = memory.projectRootPath?.trim();
    if (root) {
      const slug = projectBankSlug(path.basename(root));
      if (slug) {
        const url = deriveProjectBankUrl(sharedUrl, slug);
        if (url) return { url, source: "project" };
      }
    }
  }
  return { url: sharedUrl, source: "shared" };
}

function expandHomePath(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

/**
 * Translate a host-side project root into the path the Graphify server sees on
 * its own filesystem. The longest `graphifyPathMappings` entry whose `hostPath` is a
 * whole-segment prefix of `projectPath` wins (`~` is expanded in both the
 * mapping and the input); the remainder is appended to `serverPath`. Returns
 * null when no mapping matches.
 */
export function mapToGraphifyPath(
  projectPath: string,
  mappings: readonly GraphifyPathMapping[] | null | undefined,
): string | null {
  const input = projectPath.trim();
  if (!input || !mappings?.length) return null;
  const target = path.normalize(expandHomePath(input));

  let best: { hostLength: number; serverPath: string; rest: string } | null = null;
  for (const mapping of mappings) {
    const hostRaw = mapping.hostPath?.trim();
    const serverPath = mapping.serverPath?.trim();
    if (!hostRaw || !serverPath) continue;
    const host = path.normalize(expandHomePath(hostRaw));
    const prefix = host.endsWith(path.sep) ? host : host + path.sep;
    if (target !== host && !target.startsWith(prefix)) continue;
    let rest = target === host ? "" : target.slice(host.length);
    if (rest && !rest.startsWith(path.sep)) rest = path.sep + rest;
    if (!best || host.length > best.hostLength) {
      best = { hostLength: host.length, serverPath, rest };
    }
  }
  if (!best) return null;
  const joined = best.serverPath.replace(/\/+$/, "") + best.rest;
  return joined || "/";
}

/**
 * Resolve the effective memory configuration for a run by merging plugin settings
 * with optional per-run overrides. `graphifyUrl` is normalized on both layers so
 * a stored legacy `/sse` default resolves to the `/mcp` endpoint.
 */
export function resolveMemoryConfig(
  settings: {
    memoryEnabled: boolean;
    hindsightEnabled: boolean;
    hindsightUrl: string;
    hindsightBankMode?: HindsightBankMode;
    graphifyEnabled: boolean;
    graphifyUrl: string;
    graphifyPathMappings?: GraphifyPathMapping[];
    memoryScope: MemoryScope;
  } | null,
  runOverride?: {
    enabled?: boolean;
    hindsightEnabled?: boolean;
    hindsightUrl?: string;
    hindsightBankUrl?: string;
    hindsightBankMode?: HindsightBankMode;
    hindsightAllowBankInit?: boolean;
    projectRootPath?: string;
    graphifyEnabled?: boolean;
    graphifyUrl?: string;
    graphifyPathMappings?: GraphifyPathMapping[];
    scope?: MemoryScope;
  } | null,
): ResolvedMemoryConfig {
  const base: ResolvedMemoryConfig = {
    enabled: settings?.memoryEnabled ?? true,
    hindsightEnabled: settings?.hindsightEnabled ?? true,
    hindsightUrl: settings?.hindsightUrl ?? "http://localhost:8888/mcp/memory/",
    hindsightBankMode: settings?.hindsightBankMode ?? "per_project",
    graphifyEnabled: settings?.graphifyEnabled ?? true,
    graphifyUrl: normalizeGraphifyUrl(
      settings?.graphifyUrl ?? "http://localhost:8889/mcp",
    ),
    graphifyPathMappings:
      settings?.graphifyPathMappings ?? DEFAULT_GRAPHIFY_PATH_MAPPINGS,
    scope: settings?.memoryScope ?? "all_roles",
  };
  if (!runOverride) return base;
  return {
    enabled: runOverride.enabled ?? base.enabled,
    hindsightEnabled: runOverride.hindsightEnabled ?? base.hindsightEnabled,
    hindsightUrl: runOverride.hindsightUrl ?? base.hindsightUrl,
    hindsightBankUrl: runOverride.hindsightBankUrl ?? base.hindsightBankUrl,
    hindsightBankMode: runOverride.hindsightBankMode ?? base.hindsightBankMode,
    projectRootPath: runOverride.projectRootPath ?? base.projectRootPath,
    hindsightAllowBankInit: runOverride.hindsightAllowBankInit ?? base.hindsightAllowBankInit,
    graphifyEnabled: runOverride.graphifyEnabled ?? base.graphifyEnabled,
    graphifyUrl: normalizeGraphifyUrl(runOverride.graphifyUrl ?? base.graphifyUrl),
    graphifyPathMappings: runOverride.graphifyPathMappings ?? base.graphifyPathMappings,
    scope: runOverride.scope ?? base.scope,
  };
}

/**
 * Effective Hindsight bank endpoint for a resolved memory config: the explicit
 * `hindsightBankUrl` when set, else the per-project bank derived from
 * `projectRootPath` (per_project mode), else the shared `hindsightUrl`.
 */
export function resolveHindsightBankUrl(memory: ResolvedMemoryConfig): string {
  return resolveHindsightBank(memory).url;
}

/** True when the project uses a dedicated bank (explicit URL or per-project) instead of the shared bank. */
export function usesDedicatedHindsightBank(memory: ResolvedMemoryConfig): boolean {
  return resolveHindsightBank(memory).source !== "shared";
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

/**
 * Normalize memory tags for the wire: trimmed, lowercased, deduplicated. The
 * `project:<id>` tag is appended only when `includeProject` is set — callers
 * pass it only for the shared bank, where tags are the isolation mechanism
 * (a per-project or user bank already isolates by endpoint).
 */
function normalizeMemoryTags(
  tags: readonly string[] | undefined,
  projectId: string | null | undefined,
  includeProject: boolean,
): string[] {
  const out: string[] = [];
  const push = (tag: string) => {
    const value = tag.trim().toLowerCase();
    if (value && !out.includes(value)) out.push(value);
  };
  for (const tag of tags ?? []) push(tag);
  if (includeProject && projectId?.trim()) push(projectMemoryTag(projectId));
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
  const bankUrl = resolveHindsightBankUrl(memory);
  if (memory.hindsightEnabled && bankUrl) {
    servers.hindsight = { type: "http", url: bankUrl };
  }
  if (memory.graphifyEnabled && memory.graphifyUrl.trim()) {
    const url = memory.graphifyUrl.trim();
    servers.graphify = { type: graphifyTransportFor(url), url };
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

/** Outcome of a Hindsight `recall`: memories formatted for the brief, none, or a failure reason. */
export type RecallMemoryResult =
  | { kind: "ok"; count: number; section: string }
  | { kind: "empty" }
  | { kind: "error"; reason: string };

/** Hindsight recall budget: keep the injected brief small and cheap. */
const RECALL_MAX_TOKENS = 1500;

const RECALL_STALE_WARNING =
  "Hindsight memories may be outdated — verify them against the current code before relying on them.";

function recallDateOf(item: Record<string, unknown>): string {
  for (const key of ["occurred_start", "mentioned_at"] as const) {
    const value = item[key];
    if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)) {
      return value.slice(0, 10);
    }
  }
  return "undated";
}

/** One compact `- (fact_type, YYYY-MM-DD) text` line per recalled memory. */
function formatRecallItem(item: unknown): string | null {
  if (!isRecord(item)) return null;
  const raw = typeof item.text === "string" ? item.text : "";
  const text = raw.replace(/\s+/g, " ").trim();
  if (!text) return null;
  const factType =
    typeof item.fact_type === "string" && item.fact_type.trim() ? item.fact_type.trim() : "memory";
  return `- (${factType}, ${recallDateOf(item)}) ${text}`;
}

function recallResultsOf(parsed: unknown): unknown[] | null {
  if (Array.isArray(parsed)) return parsed;
  if (isRecord(parsed) && Array.isArray(parsed.results)) return parsed.results;
  return null;
}

/**
 * Recall relevant memories from the resolved Hindsight bank for a run goal.
 * Returns `ok` with a compact markdown section (content, date and fact type per
 * memory plus a stale-memory warning — never raw JSON), `empty` for a valid
 * reply with no results, or `error` with a short reason (transport failure or
 * a reply that is not the expected JSON shape).
 *
 * The `project:<id>` isolation tag is sent if and only if the resolved bank is
 * the shared one and a projectId exists — a per-project or user bank already
 * isolates by endpoint.
 */
export async function recallMemory(
  memory: ResolvedMemoryConfig,
  query: string,
  options?: { signal?: AbortSignal; projectId?: string | null },
): Promise<RecallMemoryResult> {
  if (!memory.enabled || !memory.hindsightEnabled || !query.trim()) {
    return { kind: "empty" };
  }
  const bank = resolveHindsightBank(memory);
  const projectId = options?.projectId?.trim() || null;
  const sharedBank = bank.source === "shared";
  const tags = normalizeMemoryTags(undefined, projectId, sharedBank && projectId !== null);
  const call = await callMcpToolDetailed(
    bank.url,
    "recall",
    {
      query: query.trim(),
      max_tokens: RECALL_MAX_TOKENS,
      budget: "low",
      prefer_observations: true,
      ...(tags.length > 0 ? { tags } : {}),
    },
    { signal: options?.signal },
  );
  if (!call.ok) return { kind: "error", reason: call.reason };

  let parsed: unknown;
  try {
    parsed = JSON.parse(call.text);
  } catch {
    return { kind: "error", reason: "recall reply was not JSON" };
  }
  const results = recallResultsOf(parsed);
  if (!results) return { kind: "error", reason: "recall reply had no results array" };

  // Count the lines actually injected into the brief so `ok`/`empty` and the
  // logged "Recalled N" all agree on the same n.
  const lines = results.map(formatRecallItem).filter((l): l is string => l !== null);
  if (lines.length === 0) return { kind: "empty" };
  const section = `## Recalled Memory (hindsight)\n\n_${RECALL_STALE_WARNING}_\n\n${lines.join("\n")}`;
  return { kind: "ok", count: lines.length, section };
}

/** Outcome of a Hindsight `retain`: accepted with its operation id, or a failure reason. */
export type RetainMemoryResult =
  | { ok: true; operationId: string }
  | { ok: false; reason: string };

function truncateReason(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

/**
 * Classify a `retain` reply. Hindsight confirms an asynchronous accept with
 * `{status:"accepted", operation_id}`; every other shape — including
 * `{status:"error"}` handler replies and tool `isError` text — is a failure
 * carrying a short reason. Success is never inferred from transport alone.
 */
function retainOutcomeOf(text: string): RetainMemoryResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: `unexpected retain reply: ${truncateReason(text) || "empty"}` };
  }
  if (!isRecord(parsed)) {
    return { ok: false, reason: "unexpected retain reply: not a JSON object" };
  }
  const status = typeof parsed.status === "string" ? parsed.status : null;
  const operationId =
    typeof parsed.operation_id === "string" && parsed.operation_id.trim()
      ? parsed.operation_id.trim()
      : null;
  if (status === "accepted" && operationId) return { ok: true, operationId };
  if (status === "accepted") {
    return { ok: false, reason: "retain reply missing operation_id" };
  }
  const detail =
    typeof parsed.message === "string" && parsed.message.trim()
      ? parsed.message.trim()
      : status
        ? `status ${status}`
        : "missing status/operation_id";
  return { ok: false, reason: `retain not accepted: ${truncateReason(detail)}` };
}

/**
 * Retain a run summary into the resolved Hindsight bank. `metadata` must be
 * `Record<string, string>` — the server schema rejects non-string values.
 * `documentId` maps to the MCP `document_id` argument so a retried retain of
 * the same run updates one document instead of duplicating it. Returns
 * `{ok:true, operationId}` only when Hindsight confirms `status:"accepted"`
 * with an `operation_id`; retain is asynchronous, so acceptance means the
 * operation was queued, not that the memory is already stored.
 */
export async function retainMemory(
  memory: ResolvedMemoryConfig,
  payload: {
    content: string;
    context?: string;
    tags?: string[];
    /** Paseo project id; merged in as the `project:<id>` tag on the shared bank only. */
    projectId?: string | null;
    /** Stable document id (e.g. `ade-run:<runId>`) so retries do not duplicate. */
    documentId?: string;
    /** String→string metadata only; the Hindsight schema rejects other types. */
    metadata?: Record<string, string>;
  },
  options?: { signal?: AbortSignal },
): Promise<RetainMemoryResult> {
  if (!memory.enabled || !memory.hindsightEnabled || !payload.content.trim()) {
    return { ok: false, reason: "memory disabled or empty content" };
  }
  const bank = resolveHindsightBank(memory);
  const sharedBank = bank.source === "shared";
  const tags = normalizeMemoryTags(payload.tags, payload.projectId, sharedBank);
  const call = await callMcpToolDetailed(
    bank.url,
    "retain",
    {
      content: payload.content.trim(),
      context: payload.context ?? "ade_run",
      tags,
      metadata: payload.metadata ?? {},
      ...(payload.documentId ? { document_id: payload.documentId } : {}),
    },
    { signal: options?.signal },
  );
  if (!call.ok) return { ok: false, reason: call.reason };
  return retainOutcomeOf(call.text);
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
