import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  inspectHindsightBank,
  projectMemoryTag,
  registerHindsightProject,
  resolveHindsightBankUrl,
  resolveMemoryConfig,
  usesDedicatedHindsightBank,
  withProjectMemoryTags,
} from "../server/memory";
import {
  defaultMemoryStatusPath,
  ProjectMemoryStatusStore,
} from "../server/memory-status-store";

const tmpDirs: string[] = [];

async function makeTmpDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ade-memreg-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  vi.unstubAllGlobals();
});

const baseMemory = resolveMemoryConfig({
  memoryEnabled: true,
  hindsightEnabled: true,
  hindsightUrl: "http://localhost:8888/mcp/memory/",
  graphifyEnabled: true,
  graphifyUrl: "http://localhost:8889/sse",
  memoryScope: "all_roles",
});

// ---------------------------------------------------------------------------
// ProjectMemoryStatusStore
// ---------------------------------------------------------------------------

describe("ProjectMemoryStatusStore", () => {
  it("persists to ~/.paseo/ade-project-memory-status.json by default", () => {
    expect(defaultMemoryStatusPath()).toMatch(/ade-project-memory-status\.json$/);
    expect(defaultMemoryStatusPath()).not.toContain("ade-project-prefs.json");
  });

  it("round-trips status through the file and merges sub-objects", async () => {
    const dir = await makeTmpDir();
    const file = path.join(dir, "status.json");
    const store = new ProjectMemoryStatusStore(file);
    await store.init();

    store.update("proj-1", {
      hindsight: { bankCheck: "okWithMission", sharedBank: true, checkedAt: "2026-12-22T00:00:00Z" },
    });
    store.update("proj-1", {
      graphify: { status: "ready", hint: "graphify-out/graph.json found" },
    });
    await store.flush();

    const reloaded = new ProjectMemoryStatusStore(file);
    await reloaded.init();
    const status = reloaded.get("proj-1");
    expect(status?.hindsight?.bankCheck).toBe("okWithMission");
    expect(status?.graphify?.status).toBe("ready");
    expect(status?.updatedAt).toBeTruthy();
  });

  it("loses zero updates across back-to-back and concurrent writes", async () => {
    const dir = await makeTmpDir();
    const file = path.join(dir, "status.json");
    const store = new ProjectMemoryStatusStore(file);
    await store.init();

    // Fire many updates without awaiting: the serialized queue must keep all.
    for (let i = 0; i < 25; i++) {
      store.update(`proj-${i}`, { graphify: { status: i % 2 ? "missing" : "ready" } });
    }
    store.update("proj-a", { hindsight: { bankCheck: "okEmpty" } });
    store.update("proj-b", { hindsight: { bankCheck: "error" } });
    await Promise.all([store.flush(), store.flush()]);

    const raw = JSON.parse(await readFile(file, "utf8")) as { projectId: string }[];
    expect(raw).toHaveLength(27);
    const ids = new Set(raw.map((r) => r.projectId));
    for (let i = 0; i < 25; i++) expect(ids.has(`proj-${i}`)).toBe(true);
    expect(ids.has("proj-a")).toBe(true);
    expect(ids.has("proj-b")).toBe(true);

    const reloaded = new ProjectMemoryStatusStore(file);
    await reloaded.init();
    expect(reloaded.get("proj-a")?.hindsight?.bankCheck).toBe("okEmpty");
    expect(reloaded.get("proj-b")?.hindsight?.bankCheck).toBe("error");
  });

  it("ignores malformed entries on load", async () => {
    const dir = await makeTmpDir();
    const file = path.join(dir, "status.json");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      file,
      JSON.stringify([
        { projectId: "ok", graphify: { status: "unavailable" }, updatedAt: "2026-01-01T00:00:00Z" },
        { nope: true },
        "garbage",
        { projectId: "bad-status", graphify: { status: "registered" }, updatedAt: "x" },
      ]),
      "utf8",
    );
    const store = new ProjectMemoryStatusStore(file);
    await store.init();
    expect(store.get("ok")?.graphify?.status).toBe("unavailable");
    // Invalid enum values are dropped, but a record with a valid projectId survives.
    expect(store.get("bad-status")?.graphify).toBeUndefined();
    expect(store.list()).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Hindsight URL / tag helpers
// ---------------------------------------------------------------------------

describe("hindsight bank url & project tags", () => {
  it("keeps the configured shared hindsightUrl by default", () => {
    expect(resolveHindsightBankUrl(baseMemory)).toBe("http://localhost:8888/mcp/memory/");
    expect(usesDedicatedHindsightBank(baseMemory)).toBe(false);
  });

  it("honors an explicit hindsightBankUrl override only", () => {
    const dedicated = resolveMemoryConfig(
      {
        memoryEnabled: true,
        hindsightEnabled: true,
        hindsightUrl: "http://localhost:8888/mcp/memory/",
        graphifyEnabled: true,
        graphifyUrl: "http://localhost:8889/sse",
        memoryScope: "all_roles",
      },
      { hindsightBankUrl: "http://localhost:9999/mcp/memory/" },
    );
    expect(resolveHindsightBankUrl(dedicated)).toBe("http://localhost:9999/mcp/memory/");
    expect(usesDedicatedHindsightBank(dedicated)).toBe(true);
  });

  it("treats a bankUrl equal to hindsightUrl as shared", () => {
    const same = resolveMemoryConfig(
      {
        memoryEnabled: true,
        hindsightEnabled: true,
        hindsightUrl: "http://localhost:8888/mcp/memory/",
        graphifyEnabled: true,
        graphifyUrl: "http://localhost:8889/sse",
        memoryScope: "all_roles",
      },
      { hindsightBankUrl: "http://localhost:8888/mcp/memory/" },
    );
    expect(usesDedicatedHindsightBank(same)).toBe(false);
  });

  it("withProjectMemoryTags adds project:<id> once, deduplicated", () => {
    expect(projectMemoryTag("proj-1")).toBe("project:proj-1");
    expect(withProjectMemoryTags(["ade", "run:r1"], "proj-1")).toEqual([
      "ade",
      "run:r1",
      "project:proj-1",
    ]);
    expect(withProjectMemoryTags(["project:proj-1"], "proj-1")).toEqual(["project:proj-1"]);
    expect(withProjectMemoryTags(undefined, null)).toEqual([]);
    expect(withProjectMemoryTags(["ade"], "  ")).toEqual(["ade"]);
  });
});

// ---------------------------------------------------------------------------
// inspectHindsightBank / registerHindsightProject
// ---------------------------------------------------------------------------

function mockMcpFetch(toolResult: unknown, captured?: { calls: { body: Record<string, unknown> }[] }) {
  return vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    captured?.calls.push({ body });
    const id = body.id;
    const result =
      body.method === "tools/call"
        ? { content: [{ type: "text", text: typeof toolResult === "string" ? toolResult : JSON.stringify(toolResult) }] }
        : { protocolVersion: "2025-03-26", capabilities: {} };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
}

describe("inspectHindsightBank", () => {
  it("classifies a bank with mission as okWithMission", async () => {
    vi.stubGlobal("fetch", mockMcpFetch({ name: "memory", mission: "shared bank" }));
    const res = await inspectHindsightBank("http://hs/mcp/memory/");
    expect(res.outcome).toBe("okWithMission");
    expect(res.mission).toBe("shared bank");
  });

  it("classifies empty name+mission as okEmpty", async () => {
    vi.stubGlobal("fetch", mockMcpFetch({ name: "", mission: "" }));
    const res = await inspectHindsightBank("http://hs/mcp/memory/");
    expect(res.outcome).toBe("okEmpty");
  });

  it("unwraps a nested bank object", async () => {
    vi.stubGlobal("fetch", mockMcpFetch({ bank: { name: "", mission: "  " } }));
    const res = await inspectHindsightBank("http://hs/mcp/memory/");
    expect(res.outcome).toBe("okEmpty");
  });

  it("classifies transport failure as error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("connection refused");
      }),
    );
    const res = await inspectHindsightBank("http://hs/mcp/memory/");
    expect(res.outcome).toBe("error");
  });

  it("classifies non-JSON and shape-less responses as unknownShape", async () => {
    vi.stubGlobal("fetch", mockMcpFetch("not json at all"));
    expect((await inspectHindsightBank("http://hs/mcp/memory/")).outcome).toBe("unknownShape");

    vi.stubGlobal("fetch", mockMcpFetch({ something: "else" }));
    expect((await inspectHindsightBank("http://hs/mcp/memory/")).outcome).toBe("unknownShape");

    vi.stubGlobal("fetch", mockMcpFetch({ name: 42, mission: "x" }));
    expect((await inspectHindsightBank("http://hs/mcp/memory/")).outcome).toBe("unknownShape");
  });

  it("returns error for an empty URL without calling fetch", async () => {
    const spy = vi.fn();
    vi.stubGlobal("fetch", spy);
    const res = await inspectHindsightBank("   ");
    expect(res.outcome).toBe("error");
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("registerHindsightProject", () => {
  it("calls update_bank with a mission mentioning the project tag", async () => {
    const captured = { calls: [] as { body: Record<string, unknown> }[] };
    vi.stubGlobal("fetch", mockMcpFetch({ ok: true }, captured));
    const ok = await registerHindsightProject("http://hs/mcp/memory/", {
      projectId: "proj-9",
      projectName: "Demo",
    });
    expect(ok).toBe(true);
    const toolCall = captured.calls.find((c) => c.body.method === "tools/call");
    const params = toolCall?.body.params as { name?: string; arguments?: Record<string, unknown> };
    expect(params?.name).toBe("update_bank");
    expect(String(params?.arguments?.mission)).toContain("project:proj-9");
    expect(String(params?.arguments?.mission)).toContain("Demo");
    // Never destructive tools.
    const names = captured.calls
      .map((c) => (c.body.params as { name?: string } | undefined)?.name)
      .filter(Boolean);
    expect(names).not.toContain("delete_bank");
    expect(names).not.toContain("clear_memories");
  });

  it("returns false when the endpoint is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("down");
      }),
    );
    await expect(
      registerHindsightProject("http://hs/mcp/memory/", { projectId: "p" }),
    ).resolves.toBe(false);
  });

  it("returns false for empty project id without calling fetch", async () => {
    const spy = vi.fn();
    vi.stubGlobal("fetch", spy);
    await expect(
      registerHindsightProject("http://hs/mcp/memory/", { projectId: "  " }),
    ).resolves.toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// memory-registry: ensureHindsightMemory / inspectGraphify / ensureProjectMemory
// ---------------------------------------------------------------------------

import { mkdir, writeFile } from "node:fs/promises";
import {
  ensureHindsightMemory,
  ensureProjectMemory,
  inspectGraphify,
  memoryConfigEcho,
  resolveProjectMemoryContext,
} from "../server/memory-registry";
import { ProjectPrefsStore } from "../server/project-prefs";
import { ProjectPrefsSchema } from "../shared/contracts";

const adeSettingsValues = {
  memoryEnabled: true,
  hindsightEnabled: true,
  hindsightUrl: "http://localhost:8888/mcp/memory/",
  graphifyEnabled: true,
  graphifyUrl: "http://localhost:8889/sse",
  memoryScope: "all_roles" as const,
};

function memoryWith(patch: Record<string, unknown> = {}) {
  return { ...baseMemory, ...patch };
}

describe("ensureHindsightMemory", () => {
  it("okWithMission -> ready, retain allowed, update_bank never called", async () => {
    const captured = { calls: [] as { body: Record<string, unknown> }[] };
    vi.stubGlobal("fetch", mockMcpFetch({ name: "memory", mission: "shared" }, captured));
    const res = await ensureHindsightMemory(memoryWith({ hindsightAllowBankInit: true }), {
      projectId: "p1",
    });
    expect(res.status).toBe("ready");
    expect(res.retain).toBe(true);
    expect(res.updateBank).toBe(false);
    expect(res.deleteBank).toBe(false);
    expect(res.clearMemories).toBe(false);
    expect(res.ticketFailed).toBe(false);
    expect(res.bankCheck).toBe("okWithMission");
    const names = captured.calls.map((c) => (c.body.params as { name?: string })?.name);
    expect(names).toContain("get_bank");
    expect(names).not.toContain("update_bank");
    expect(names).not.toContain("delete_bank");
    expect(names).not.toContain("clear_memories");
  });

  it("okEmpty + allowBankInit -> registered via update_bank", async () => {
    const captured = { calls: [] as { body: Record<string, unknown> }[] };
    vi.stubGlobal("fetch", mockMcpFetch({ name: "", mission: "" }, captured));
    const res = await ensureHindsightMemory(memoryWith({ hindsightAllowBankInit: true }), {
      projectId: "p2",
      projectName: "Demo",
    });
    expect(res.status).toBe("registered");
    expect(res.updateBank).toBe(true);
    expect(res.retain).toBe(true);
    const names = captured.calls.map((c) => (c.body.params as { name?: string })?.name).filter(Boolean);
    expect(names).toEqual(["get_bank", "update_bank"]);
  });

  it("okEmpty without opt-in -> skipped, no writes at all", async () => {
    const captured = { calls: [] as { body: Record<string, unknown> }[] };
    vi.stubGlobal("fetch", mockMcpFetch({ name: "", mission: "" }, captured));
    const res = await ensureHindsightMemory(memoryWith({ hindsightAllowBankInit: false }), {
      projectId: "p3",
    });
    expect(res.status).toBe("skipped");
    expect(res.updateBank).toBe(false);
    expect(res.retain).toBe(false);
    const names = captured.calls.map((c) => (c.body.params as { name?: string })?.name).filter(Boolean);
    expect(names).toEqual(["get_bank"]);
  });

  it("default config (no allowBankInit) never calls update_bank", async () => {
    const captured = { calls: [] as { body: Record<string, unknown> }[] };
    vi.stubGlobal("fetch", mockMcpFetch({ name: "", mission: "" }, captured));
    const res = await ensureHindsightMemory(baseMemory, { projectId: "p4" });
    expect(res.status).toBe("skipped");
    expect(res.updateBank).toBe(false);
    expect(baseMemory.hindsightAllowBankInit).not.toBe(true);
  });

  it("error and unknownShape -> unavailable, never update_bank", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("down");
      }),
    );
    const resErr = await ensureHindsightMemory(memoryWith({ hindsightAllowBankInit: true }), {
      projectId: "p5",
    });
    expect(resErr.status).toBe("unavailable");
    expect(resErr.bankCheck).toBe("error");
    expect(resErr.updateBank).toBe(false);
    expect(resErr.ticketFailed).toBe(false);

    const captured = { calls: [] as { body: Record<string, unknown> }[] };
    vi.stubGlobal("fetch", mockMcpFetch("garbage", captured));
    const resShape = await ensureHindsightMemory(memoryWith({ hindsightAllowBankInit: true }), {
      projectId: "p6",
    });
    expect(resShape.status).toBe("unavailable");
    expect(resShape.bankCheck).toBe("unknownShape");
    expect(resShape.updateBank).toBe(false);
    const names = captured.calls.map((c) => (c.body.params as { name?: string })?.name);
    expect(names).not.toContain("update_bank");
  });

  it("uses the explicit hindsightBankUrl override and marks sharedBank=false", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        urls.push(String(input));
        const body = { jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: '{"name":"b","mission":"m"}' }] } };
        return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
      }),
    );
    const res = await ensureHindsightMemory(
      memoryWith({ hindsightBankUrl: "http://dedicated:7777/mcp/memory/" }),
      { projectId: "p7" },
    );
    expect(res.sharedBank).toBe(false);
    expect(res.bankUrl).toBe("http://dedicated:7777/mcp/memory/");
    expect(urls.every((u) => u.startsWith("http://dedicated:7777/"))).toBe(true);
  });
});

describe("inspectGraphify", () => {
  it("reports ready when graphify-out/graph.json exists locally", async () => {
    const dir = await makeTmpDir();
    await mkdir(path.join(dir, "graphify-out"), { recursive: true });
    await writeFile(path.join(dir, "graphify-out", "graph.json"), "{}", "utf8");
    const res = await inspectGraphify({ rootDirs: [dir], endpointUrl: null });
    expect(res.status).toBe("ready");
    expect(res.graphPath).toContain("graphify-out");
  });

  it("reports unavailable on HTTP 404 (tested before missing)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 404 })));
    const res = await inspectGraphify({ rootDirs: [], endpointUrl: "http://g:1/sse" });
    expect(res.status).toBe("unavailable");
    expect(res.hint).toContain("404");
  });

  it("reports ready on 2xx endpoint and unavailable on network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("ok", { status: 200 })));
    expect((await inspectGraphify({ rootDirs: [], endpointUrl: "http://g:1/sse" })).status).toBe("ready");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("timeout");
      }),
    );
    const res = await inspectGraphify({ rootDirs: [], endpointUrl: "http://g:1/sse" });
    expect(res.status).toBe("unavailable");
  });

  it("reports missing when nothing is configured or present", async () => {
    const dir = await makeTmpDir();
    const res = await inspectGraphify({ rootDirs: [dir], endpointUrl: null });
    expect(res.status).toBe("missing");
  });

  it("reports missing when disabled", async () => {
    const res = await inspectGraphify({ rootDirs: [], endpointUrl: "http://g:1/sse", enabled: false });
    expect(res.status).toBe("missing");
  });
});

describe("resolveProjectMemoryContext / ensureProjectMemory", () => {
  async function makePrefsStore() {
    const dir = await makeTmpDir();
    const store = new ProjectPrefsStore(path.join(dir, "prefs.json"));
    await store.init();
    return store;
  }

  it("resolves project prefs memory config over global settings", async () => {
    const prefs = await makePrefsStore();
    prefs.save({
      projectId: "proj-x",
      projectName: "X",
      rootPath: "/tmp/x",
      memory: { hindsightUrl: "http://proj-hs/mcp/", hindsightAllowBankInit: true },
    });
    await prefs.flush();
    const ctx = resolveProjectMemoryContext(prefs, adeSettingsValues, { projectId: "proj-x" });
    expect("error" in ctx).toBe(false);
    if ("error" in ctx) return;
    expect(ctx.memory.hindsightUrl).toBe("http://proj-hs/mcp/");
    expect(ctx.memory.hindsightAllowBankInit).toBe(true);
    expect(ctx.memory.graphifyUrl).toBe("http://localhost:8889/mcp");
    const echo = memoryConfigEcho(ctx.memory);
    expect(echo.sharedBank).toBe(true);
    expect(echo.bankUrl).toBe("http://proj-hs/mcp/");
  });

  it("ensureProjectMemory persists hindsight+graphify status for the project", async () => {
    const dir = await makeTmpDir();
    const projectRoot = path.join(dir, "proj-root");
    await mkdir(path.join(projectRoot, "graphify-out"), { recursive: true });
    await writeFile(path.join(projectRoot, "graphify-out", "manifest.json"), "{}", "utf8");

    const prefs = await makePrefsStore();
    prefs.save({
      projectId: "proj-y",
      projectName: "Y",
      rootPath: projectRoot,
      memory: { hindsightEnabled: false },
    });
    const statusDir = path.join(dir, "status");
    const statusStore = new ProjectMemoryStatusStore(path.join(statusDir, "mem.json"));
    await statusStore.init();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("ok", { status: 200 })),
    );

    const res = await ensureProjectMemory(
      { prefs, statusStore },
      adeSettingsValues,
      { projectId: "proj-y" },
    );
    expect("error" in res).toBe(false);
    if ("error" in res) return;
    expect(res.graphify.status).toBe("ready");
    expect(res.hindsight).toBeNull();
    await statusStore.flush();
    await prefs.flush();

    const stored = statusStore.get("proj-y");
    expect(stored?.graphify?.status).toBe("ready");
    expect(stored?.hindsight?.note).toContain("disabled");

    // Round-trip through a fresh store instance.
    const reloaded = new ProjectMemoryStatusStore(path.join(statusDir, "mem.json"));
    await reloaded.init();
    expect(reloaded.get("proj-y")?.graphify?.status).toBe("ready");
  });

  it("ensureProjectMemory never throws on unreachable hindsight", async () => {
    const prefs = await makePrefsStore();
    const statusStore = new ProjectMemoryStatusStore(path.join((await makeTmpDir()), "s.json"));
    await statusStore.init();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("connection refused");
      }),
    );
    const res = await ensureProjectMemory(
      { prefs, statusStore },
      adeSettingsValues,
      { projectId: "proj-z", rootPath: "/tmp/nowhere" },
    );
    expect("error" in res).toBe(false);
    if ("error" in res) return;
    expect(res.hindsight?.status).toBe("unavailable");
    expect(res.hindsight?.ticketFailed).toBe(false);
    // graphify endpoint also unreachable -> unavailable, still recorded
    expect(res.graphify.status).toBe("unavailable");
    await prefs.flush();
    await statusStore.flush();
  });
});

// ---------------------------------------------------------------------------
// Reviewer follow-ups: strict get_bank shape, MCP isError, MCP server URL
// ---------------------------------------------------------------------------

describe("inspectHindsightBank strict shape (reviewer)", () => {
  it("classifies partial payloads { name: \"\" } and { mission: \"\" } as unknownShape", async () => {
    vi.stubGlobal("fetch", mockMcpFetch({ name: "" }));
    expect((await inspectHindsightBank("http://hs/mcp/memory/")).outcome).toBe("unknownShape");

    vi.stubGlobal("fetch", mockMcpFetch({ mission: "" }));
    expect((await inspectHindsightBank("http://hs/mcp/memory/")).outcome).toBe("unknownShape");

    vi.stubGlobal("fetch", mockMcpFetch({ name: "bank" }));
    expect((await inspectHindsightBank("http://hs/mcp/memory/")).outcome).toBe("unknownShape");
  });

  it("classifies MCP isError:true tool results as error, not unknownShape", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const result =
          body.method === "tools/call"
            ? { isError: true, content: [{ type: "text", text: "bank exploded" }] }
            : { protocolVersion: "2025-03-26", capabilities: {} };
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
    expect((await inspectHindsightBank("http://hs/mcp/memory/")).outcome).toBe("error");
  });
});

describe("registerHindsightProject MCP isError (reviewer)", () => {
  it("returns false when update_bank answers isError:true", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const result =
          body.method === "tools/call"
            ? { isError: true, content: [{ type: "text", text: "cannot update" }] }
            : { protocolVersion: "2025-03-26", capabilities: {} };
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
    await expect(
      registerHindsightProject("http://hs/mcp/memory/", { projectId: "p" }),
    ).resolves.toBe(false);
  });
});

describe("buildAgentMcpServers bank URL (reviewer)", () => {
  it("uses hindsightBankUrl for the agent MCP session when configured", async () => {
    const { buildAgentMcpServers } = await import("../server/memory");
    const dedicated = memoryWith({ hindsightBankUrl: "http://dedicated:7777/mcp/memory/" });
    const servers = buildAgentMcpServers(dedicated, "executor");
    expect(servers?.hindsight).toEqual({ type: "http", url: "http://dedicated:7777/mcp/memory/" });
    // default stays on the shared URL
    expect(buildAgentMcpServers(baseMemory, "executor")?.hindsight).toEqual({
      type: "http",
      url: "http://localhost:8888/mcp/memory/",
    });
  });
});

// ---------------------------------------------------------------------------
// FP-3 conformance: formal/src/Lib.antt hindsight-ensure-call-order-safe-nonblocking
// ---------------------------------------------------------------------------

describe("formal conformance (formal/src/Lib.antt)", () => {
  it("FP-3 hindsight-ensure-call-order-safe-nonblocking: update_bank iff allowBankInit && okEmpty; never delete/clear; always non-blocking", async () => {
    type Outcome = "okWithMission" | "okEmpty" | "error" | "unknownShape";
    const payloads: Record<Outcome, unknown> = {
      okWithMission: { name: "memory", mission: "shared bank" },
      okEmpty: { name: "", mission: "" },
      error: "__throw__",
      unknownShape: "not json",
    };
    const nonBlocking = new Set(["ready", "registered", "skipped", "unavailable"]);

    for (const allow of [false, true]) {
      for (const outcome of Object.keys(payloads) as Outcome[]) {
        const payload = payloads[outcome];
        vi.stubGlobal(
          "fetch",
          payload === "__throw__"
            ? vi.fn(async () => {
                throw new Error("down");
              })
            : mockMcpFetch(payload),
        );
        const res = await ensureHindsightMemory(
          memoryWith({ hindsightAllowBankInit: allow }),
          { projectId: `fp3-${allow}-${outcome}` },
        );

        // update_bank emitted iff allowBankInit && get_bank = okEmpty
        expect(res.updateBank).toBe(allow && outcome === "okEmpty");
        // delete_bank / clear_memories never emitted
        expect(res.deleteBank).toBe(false);
        expect(res.clearMemories).toBe(false);
        // ticket never fails; every path ends in a non-blocking status
        expect(res.ticketFailed).toBe(false);
        expect(nonBlocking.has(res.status)).toBe(true);
        // get_bank always ran first (proven by bankCheck being set for reachable outcomes)
        if (outcome !== "error") expect(res.bankCheck).toBeDefined();
        vi.unstubAllGlobals();
      }
    }
  });
});

describe("ensureProjectMemory disabled hindsight clears stale probe fields", () => {
  it("a later disabled probe does not keep the previous bankCheck/init", async () => {
    const dir = await makeTmpDir();
    const prefs = new ProjectPrefsStore(path.join(dir, "prefs.json"));
    await prefs.init();
    const statusStore = new ProjectMemoryStatusStore(path.join(dir, "mem.json"));
    await statusStore.init();

    // First probe: hindsight enabled, shared bank with mission -> ready/none.
    vi.stubGlobal("fetch", mockMcpFetch({ name: "memory", mission: "m" }));
    const first = await ensureProjectMemory(
      { prefs, statusStore },
      adeSettingsValues,
      { projectId: "proj-stale", rootPath: dir },
    );
    expect("error" in first).toBe(false);
    await statusStore.flush();
    await prefs.flush();
    expect(statusStore.get("proj-stale")?.hindsight?.bankCheck).toBe("okWithMission");

    // Second probe: hindsight disabled via project prefs -> stale fields cleared.
    prefs.save({
      projectId: "proj-stale",
      projectName: "Stale",
      rootPath: dir,
      memory: { hindsightEnabled: false },
    });
    await prefs.flush();
    const second = await ensureProjectMemory(
      { prefs, statusStore },
      adeSettingsValues,
      { projectId: "proj-stale", rootPath: dir },
    );
    expect("error" in second).toBe(false);
    await statusStore.flush();

    const stored = statusStore.get("proj-stale")?.hindsight;
    expect(stored?.note).toContain("disabled");
    expect(stored?.bankCheck).toBeUndefined();
    expect(stored?.bankUrl).toBeUndefined();
    expect(stored?.init).toBeUndefined();
  });
});
