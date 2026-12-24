import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdeRun, WorkspaceTargetInput } from "../../shared/contracts";
import { adeSettingsSchema } from "../../shared/settings";
import { AdeDebateEngine } from "../../server/debate-engine";
import { recallMemory, resolveMemoryConfig, type ResolvedMemoryConfig } from "../../server/memory";
import { AdeRunStore } from "../../server/store";

/**
 * Property tests for the AnTT model archived in
 * `formal/runs/ade-mxzjy5gg-vuu6k` (conformance/task-2.json):
 * - FP-4 `recall-ok-implies-nonempty`: recallMemory classifies a failed call or
 *   unusable reply as error, a valid reply whose items format to zero lines as
 *   empty, and any with formatted lines as ok — ok implies a successful call
 *   and count equals the number of lines injected into the brief.
 * - FP-3 and FP-5 described the run-summary retain. ADE no longer writes to
 *   Hindsight, so both are replaced by the stronger property that no lifecycle
 *   event ever produces a retain call.
 */

function memoryWith(patch: Partial<ResolvedMemoryConfig>): ResolvedMemoryConfig {
  return { ...resolveMemoryConfig(null, null), ...patch };
}

const tmpDirs: string[] = [];
const engines: AdeDebateEngine[] = [];

afterEach(async () => {
  for (const e of engines.splice(0)) e.dispose();
  vi.unstubAllGlobals();
  await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function makeTmpDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ade-fp-"));
  tmpDirs.push(dir);
  return dir;
}

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 8000, label = "condition"): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

// ---------------------------------------------------------------------------
// FP-4 recall-ok-implies-nonempty
// ---------------------------------------------------------------------------

describe("FP-4 recall-ok-implies-nonempty", () => {
  const memory = memoryWith({ hindsightUrl: "http://bank:1/mcp/memory/" });

  function recallFetch(handler: (body: { method?: string; id?: number }) => Response) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string; id?: number };
        return handler(body);
      }),
    );
  }

  const rpcOk = (result: unknown) =>
    new Response(JSON.stringify({ jsonrpc: "2.0", id: 2, result }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  const initOk = () =>
    new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  const recallReply = (payload: unknown, isError = false) => {
    recallFetch((body) =>
      body.method === "initialize"
        ? initOk()
        : isError
          ? rpcOk({ isError: true, content: [{ type: "text", text: "tool failed" }] })
          : rpcOk({ content: [{ type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload) }] }),
    );
  };

  const item = (i: number) => ({
    text: `memory ${i}`,
    fact_type: "fact",
    occurred_start: "2026-01-0" + ((i % 9) + 1),
  });

  it("kind = error on call failure, ok iff results non-empty, empty iff zero", async () => {
    // callFailed = true cases → recallError.
    const failureCases: { label: string; setup: () => void }[] = [
      { label: "http 500", setup: () => recallFetch(() => new Response("bad", { status: 500 })) },
      {
        label: "fetch throws",
        setup: () =>
          vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
              throw new Error("conn refused");
            }),
          ),
      },
      {
        label: "tool isError",
        setup: () => recallReply({ results: [item(0)] }, true),
      },
      { label: "non-JSON reply", setup: () => recallReply("not json{") },
      { label: "JSON without results", setup: () => recallReply({ nope: 1 }) },
      { label: "results not an array", setup: () => recallReply({ results: "x" }) },
      { label: "JSON array top-level ok but non-record items only", setup: () => recallReply([{ a: 1 }]) },
    ];
    for (const c of failureCases) {
      vi.unstubAllGlobals();
      c.setup();
      const res = await recallMemory(memory, "goal");
      // The model's recallError covers every failure-to-produce-results path;
      // non-record items format to zero lines → empty is also acceptable only
      // when a valid results array existed. Assert precisely per case below.
      if (c.label === "JSON array top-level ok but non-record items only") {
        expect(res.kind, c.label).toBe("empty");
      } else {
        expect(res.kind, c.label).toBe("error");
      }
    }

    // callFailed = false: formattedLineCount = 0 → empty; > 0 → ok, and
    // ok ⇒ count = the number of lines actually injected into the brief.
    for (const n of [0, 1, 2, 3, 5]) {
      vi.unstubAllGlobals();
      recallReply({ results: Array.from({ length: n }, (_, i) => item(i)) });
      const res = await recallMemory(memory, "goal");
      if (n === 0) {
        expect(res.kind, `n=${n}`).toBe("empty");
      } else {
        expect(res.kind, `n=${n}`).toBe("ok");
        if (res.kind === "ok") {
          expect(res.count).toBe(n);
          expect(res.count).toBeGreaterThan(0);
          expect(res.section).toContain("may be outdated");
        }
      }
    }

    // Mixed items: unformattable entries are dropped, so ok/empty and count
    // are decided on the formatted lines — never on results.length.
    vi.unstubAllGlobals();
    recallReply({ results: [item(0), { a: 1 }, item(2), "junk", { text: "   " }, item(3)] });
    const mixed = await recallMemory(memory, "goal");
    expect(mixed.kind).toBe("ok");
    if (mixed.kind === "ok") {
      expect(mixed.count).toBe(3);
      expect(mixed.section.match(/^- \(/gm)).toHaveLength(3);
    }
    vi.unstubAllGlobals();
    recallReply({ results: [{ a: 1 }, { text: 42 }, null] });
    expect((await recallMemory(memory, "goal")).kind).toBe("empty");

    // Disabled memory / empty query short-circuit to empty without a call.
    vi.unstubAllGlobals();
    recallReply({ results: [item(0)] });
    expect((await recallMemory(memoryWith({ enabled: false }), "goal")).kind).toBe("empty");
    expect((await recallMemory(memory, "   ")).kind).toBe("empty");
  });
});

// ---------------------------------------------------------------------------
// No lifecycle event writes to Hindsight (replaces FP-3 and FP-5)
// ---------------------------------------------------------------------------

interface FakeMcp {
  url: string;
  retainCalls: Record<string, unknown>[];
  close: () => Promise<void>;
}

async function startFakeMcp(): Promise<FakeMcp> {
  const retainCalls: Record<string, unknown>[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}") as {
        id?: number | string | null;
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      const reply = (result: unknown) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? null, result }));
      };
      if (body.method === "initialize") {
        reply({ protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fake", version: "0" } });
        return;
      }
      if (typeof body.method === "string" && body.method.startsWith("notifications/")) {
        res.writeHead(202).end();
        return;
      }
      if (body.method === "tools/call" && body.params?.name === "retain") {
        retainCalls.push(body.params.arguments ?? {});
        reply({ content: [{ type: "text", text: JSON.stringify({ status: "accepted", operation_id: "op-fp5" }) }] });
        return;
      }
      reply({ content: [{ type: "text", text: "{}" }] });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/mcp/memory/`,
    retainCalls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const fakeMcpServers: FakeMcp[] = [];
afterEach(async () => {
  await Promise.all(fakeMcpServers.splice(0).map((s) => s.close()));
});

function fpTarget(wsDir: string): WorkspaceTargetInput {
  return { workspaceId: "wks_fp", cwd: wsDir, name: "app", projectName: "app", isGit: false, targetRole: "full" };
}

function fpRun(wsDir: string, overrides: Partial<AdeRun>): AdeRun {
  const now = "2026-12-23T00:00:00.000Z";
  return {
    id: "run_fp",
    title: "FP run",
    goal: "fp goal",
    status: "completed",
    createdAt: now,
    updatedAt: now,
    targets: [fpTarget(wsDir)],
    knowledgePaths: [],
    referenceUrls: [],
    config: {
      maxDebateRounds: 1,
      maxReviewCycles: 0,
      requirePlanApproval: false,
      requireFinalApproval: false,
      approvalTimeoutMinutes: 0,
      onPlanTimeout: "auto_approve",
      onFinalTimeout: "auto_approve",
      autoCreateWorktree: false,
      proposerProvider: "auto",
      criticProvider: "auto",
      synthesizerProvider: "auto",
      executorProvider: "auto",
      reviewerProvider: "auto",
    },
    debateWorkspaceId: "wks_fp",
    spec: null,
    docs: [],
    docsContextSummary: "",
    currentRound: 1,
    consensusReached: true,
    debateMessages: [],
    agreedPlanSummary: "plan",
    tasksPlan: [],
    executions: [],
    pendingGate: null,
    gateHistory: [],
    logs: [],
    forum: { threads: [], posts: [] },
    ...overrides,
  };
}

describe("ADE never writes to Hindsight", () => {
  it("settling completed, failed and running runs sends no retain call", async () => {
    const fake = await startFakeMcp();
    fakeMcpServers.push(fake);
    const dir = await makeTmpDir();
    const wsDir = path.join(dir, "ws");
    const store = new AdeRunStore(path.join(dir, "runs.json"));
    await store.init();
    const values = adeSettingsSchema.parse({
      memoryEnabled: true,
      hindsightEnabled: true,
      graphifyEnabled: false,
      hindsightUrl: fake.url,
      deliveryMode: "branch",
      inboxFolderEnabled: false,
    });
    const settings = {
      async read() {
        return { status: "ready" as const, revision: "1", values };
      },
      subscribe() {
        return () => {};
      },
    };
    const engine = new AdeDebateEngine({
      paseo: {} as never,
      store,
      settings: settings as never,
      notifications: { async send() { return { status: "sent" as const }; } } as never,
    });
    engines.push(engine);

    // run A: completed, unsettled.
    store.upsert(fpRun(wsDir, { id: "run_a" }));
    // run B: completed, with the retain record of an older ADE version.
    store.upsert(
      fpRun(wsDir, {
        id: "run_b",
        memoryRetain: { status: "accepted", operationId: "op-prev", at: "2026-12-23T00:00:01.000Z" },
      }),
    );
    // run C: still executing.
    store.upsert(fpRun(wsDir, { id: "run_c", status: "executing" }));
    // run D: failed terminally with one completed task.
    store.upsert(
      fpRun(wsDir, {
        id: "run_d",
        status: "failed",
        consensusReached: false,
        executions: [
          {
            taskId: "t1",
            title: "done task",
            description: "",
            targetCwd: wsDir,
            isWorktree: false,
            status: "completed",
            reviewCycles: 0,
            updatedAt: "2026-12-23T00:00:00.000Z",
          },
        ],
      }),
    );

    for (let i = 0; i < 3; i++) {
      for (const id of ["run_a", "run_b", "run_c", "run_d"]) await engine.settleDelivery(id);
    }
    // Let any fire-and-forget request reach the server.
    await new Promise((r) => setTimeout(r, 300));

    expect(fake.retainCalls).toHaveLength(0);
    expect(store.get("run_a")!.deliverySettledAt).toBeTruthy();
    expect(store.get("run_a")!.memoryRetain).toBeUndefined();
    expect(store.get("run_b")!.memoryRetain?.operationId).toBe("op-prev");
    expect(store.get("run_c")!.deliverySettledAt).toBeUndefined();
    expect(store.get("run_d")!.memoryRetain).toBeUndefined();
  }, 30000);
});
