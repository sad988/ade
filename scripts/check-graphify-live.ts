/**
 * MEM-1 read-only live check: verify that the Graphify MCP config ADE generates
 * for its agents actually works against the real server.
 *
 * The script loads the stored plugin settings (~/.paseo/plugin-settings/ade/
 * ade-config.json), applies the same migration the plugin host applies
 * (ade-config v10 rewrites the legacy `/sse` default to `/mcp`), resolves the
 * memory config and builds the agent MCP servers exactly as
 * `buildAgentMcpServers` does — then performs a read-only MCP `initialize` +
 * `tools/list` handshake over Streamable HTTP. No `tools/call`, no writes.
 *
 * There is no standalone TS runner for the repo's extensionless imports, so
 * the check is executed through vitest:
 *
 *   ADE_LIVE_MEMORY=1 npx vitest run tests/graphify-live.test.ts
 *
 * `tests/setup/no-live-memory.ts` blocks fetches to ports 8888/8889 unless
 * ADE_LIVE_MEMORY=1, so plain `npm test` never touches the live servers.
 */

import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { adeSettings, type AdeSettings } from "../shared/settings";
import { buildAgentMcpServers, resolveMemoryConfig } from "../server/memory";

const MCP_PROTOCOL_VERSION = "2025-03-26";
const MCP_TIMEOUT_MS = 6000;

export interface GraphifyLiveCheckResult {
  ok: boolean;
  /** True when the resolved transport is SSE — this script only verifies HTTP. */
  skipped?: boolean;
  reason?: string;
  settingsPath?: string;
  storedVersion?: number;
  graphifyUrl?: string;
  transport?: string;
  serverName?: string;
  serverVersion?: string;
  toolCount?: number;
  toolNames?: string[];
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Same wire parsing as server/memory.ts: plain JSON or an SSE stream of JSON-RPC frames. */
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

/** Read-only MCP handshake: initialize → notifications/initialized → tools/list. */
async function mcpListTools(
  url: string,
): Promise<
  | { ok: true; serverName?: string; serverVersion?: string; tools: { name: string }[] }
  | { ok: false; reason: string }
> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MCP_TIMEOUT_MS);
  const session: McpSession = { sessionId: null };
  try {
    const initRes = await mcpPost(
      url,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "ade-graphify-live-check", version: "0.0.0" },
        },
      },
      session,
      controller.signal,
    );
    if (!initRes || !initRes.ok) {
      return { ok: false, reason: `initialize HTTP ${initRes?.status ?? "unreachable"}` };
    }
    const initMsg = await parseMcpResponse(initRes, 1);
    if (!initMsg || initMsg.error || !isRecord(initMsg.result)) {
      return { ok: false, reason: "initialize returned no result" };
    }
    const serverInfo = isRecord(initMsg.result.serverInfo) ? initMsg.result.serverInfo : {};

    await mcpPost(
      url,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      session,
      controller.signal,
    );

    const listRes = await mcpPost(
      url,
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      session,
      controller.signal,
    );
    if (!listRes || !listRes.ok) {
      return { ok: false, reason: `tools/list HTTP ${listRes?.status ?? "unreachable"}` };
    }
    const listMsg = await parseMcpResponse(listRes, 2);
    if (!listMsg || listMsg.error || !isRecord(listMsg.result)) {
      return { ok: false, reason: "tools/list returned no result" };
    }
    const tools = Array.isArray(listMsg.result.tools) ? listMsg.result.tools : null;
    if (!tools) return { ok: false, reason: "tools/list result has no tools array" };
    return {
      ok: true,
      serverName: typeof serverInfo.name === "string" ? serverInfo.name : undefined,
      serverVersion: typeof serverInfo.version === "string" ? serverInfo.version : undefined,
      tools: tools
        .filter((t): t is { name: string } => isRecord(t) && typeof t.name === "string")
        .map((t) => ({ name: t.name })),
    };
  } catch {
    return { ok: false, reason: "request failed or timed out" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Load the stored ade-config the same way the plugin host does: read
 * `{version, values}`, run the v10 migration when the stored version is older,
 * then parse with the current schema.
 */
async function loadStoredSettings(
  settingsPath: string,
): Promise<{ settings: AdeSettings; storedVersion: number }> {
  const raw = JSON.parse(await readFile(settingsPath, "utf8")) as {
    version?: unknown;
    values?: unknown;
  };
  const storedVersion = typeof raw.version === "number" ? raw.version : 0;
  const values =
    storedVersion >= adeSettings.version
      ? adeSettings.schema.parse(raw.values)
      : ((await adeSettings.migrate?.(raw.values, storedVersion)) ??
        adeSettings.schema.parse(raw.values));
  return { settings: values as AdeSettings, storedVersion };
}

export async function checkGraphifyLive(options?: {
  settingsPath?: string;
}): Promise<GraphifyLiveCheckResult> {
  const settingsPath =
    options?.settingsPath ??
    path.join(os.homedir(), ".paseo", "plugin-settings", "ade", "ade-config.json");

  let settings: AdeSettings;
  let storedVersion: number;
  try {
    ({ settings, storedVersion } = await loadStoredSettings(settingsPath));
  } catch (error) {
    return {
      ok: false,
      reason: `cannot load settings ${settingsPath}: ${error instanceof Error ? error.message : String(error)}`,
      settingsPath,
    };
  }

  // The exact config ADE generates for an agent role (executor is always in scope).
  const memory = resolveMemoryConfig(settings);
  const servers = buildAgentMcpServers(memory, "executor");
  const graphify = servers?.graphify;
  if (!graphify || !("url" in graphify)) {
    return {
      ok: false,
      reason: "buildAgentMcpServers produced no graphify URL entry (disabled or out of scope)",
      settingsPath,
      storedVersion,
    };
  }

  const base: GraphifyLiveCheckResult = {
    ok: false,
    settingsPath,
    storedVersion,
    graphifyUrl: graphify.url,
    transport: graphify.type,
  };

  if (graphify.type !== "http") {
    return {
      ...base,
      ok: true,
      skipped: true,
      reason: `resolved transport is "${graphify.type}"; this check only verifies Streamable HTTP`,
    };
  }

  const listed = await mcpListTools(graphify.url);
  if (!listed.ok) {
    return { ...base, reason: listed.reason };
  }
  return {
    ...base,
    ok: true,
    serverName: listed.serverName,
    serverVersion: listed.serverVersion,
    toolCount: listed.tools.length,
    toolNames: listed.tools.map((t) => t.name),
  };
}

export function formatGraphifyLiveCheck(result: GraphifyLiveCheckResult): string {
  const lines = [
    `settings: ${result.settingsPath} (stored v${result.storedVersion})`,
    `graphify: ${result.graphifyUrl} transport=${result.transport}`,
  ];
  if (result.skipped) {
    lines.push(`SKIP: ${result.reason}`);
  } else if (result.ok) {
    lines.push(
      `OK: initialize + tools/list succeeded — server=${result.serverName ?? "?"} v${result.serverVersion ?? "?"}, ${result.toolCount} tools`,
    );
    if (result.toolNames?.length) lines.push(`tools: ${result.toolNames.join(", ")}`);
  } else {
    lines.push(`FAIL: ${result.reason}`);
  }
  return lines.join("\n");
}
