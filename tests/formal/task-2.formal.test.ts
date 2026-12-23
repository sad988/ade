import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdeRun, WorkspaceTargetInput } from "../../shared/contracts";
import { adeSettingsSchema } from "../../shared/settings";
import { AdeDebateEngine } from "../../server/debate-engine";
import { recallMemory, resolveMemoryConfig, retainMemory, type ResolvedMemoryConfig } from "../../server/memory";
import { AdeRunStore } from "../../server/store";

/**
 * Property tests for the proved AnTT model in `formal/src/Lib.antt`
 * (conformance/task-2.json):
 * - FP-3 `retain-success-iff-accepted`: retainMemory accepts iff the reply was
 *   received without isError, carried status "accepted" and a non-empty
 *   operation_id; success is never inferred from transport alone.
 * - FP-4 `recall-ok-implies-nonempty`: recallMemory classifies a failed call or
 *   unusable reply as error, a valid reply whose items format to zero lines as
 *   empty, and any with formatted lines as ok — ok implies a successful call
 *   and count equals the number of lines injected into the brief.
 * - FP-5 `retain-at-most-once-after-enable`: across repeated settleDelivery
 *   calls and direct retainRunMemory calls on a failed-terminal run (the
 *   settle/resume/retainAttempt/failTerminal events of the model) a run
 *   retains at most once and only once retention is enabled — after
 *   deliverySettledAt for completed runs, or after the failed-terminal retain
 *   path; run.memoryRetain is the durable dedupe.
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
// FP-3 retain-success-iff-accepted
// ---------------------------------------------------------------------------

describe("FP-3 retain-success-iff-accepted", () => {
  type ReplyCase = {
    label: string;
    /** HTTP/RPC layer delivered a result envelope (model: received). */
    received: boolean;
    /** MCP result carried isError (model: isError). */
    isError: boolean;
    /** Parsed reply status field (model: statusAccepted = status === "accepted"). */
    status: string | null;
    /** Parsed reply operation_id (model: hasOperationId = non-empty string). */
    operationId: string | null;
    /** Non-JSON-RPC failure (HTTP error / rpc error) — received=false. */
    rpcError?: boolean;
    /** Tool text payload that is not the expected JSON object. */
    rawText?: string;
  };

  const cases: ReplyCase[] = [];
  for (const received of [true, false]) {
    for (const isError of [true, false]) {
      for (const status of ["accepted", "error", "queued", null] as const) {
        for (const operationId of ["op-1", "  ", null] as const) {
          cases.push({
            label: `received=${received} isError=${isError} status=${status} opId=${JSON.stringify(operationId)}`,
            received,
            isError,
            status,
            operationId,
          });
        }
      }
    }
  }
  cases.push(
    { label: "rpc error", received: false, isError: false, status: null, operationId: null, rpcError: true },
    { label: "non-JSON reply", received: true, isError: false, status: null, operationId: null, rawText: "OK-ish" },
    { label: "JSON array reply", received: true, isError: false, status: null, operationId: null, rawText: "[1,2]" },
    { label: "accepted but whitespace opId", received: true, isError: false, status: "accepted", operationId: "   " },
  );

  it("retainMemory ok iff received && !isError && status accepted && operation_id present", async () => {
    for (const c of cases) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string; id?: number };
          const rpc = (result: unknown) =>
            new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 2, result }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          if (body.method === "initialize") {
            return rpc({ protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "f", version: "0" } });
          }
          if (c.rpcError) {
            return new Response(
              JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 2, error: { code: -32000, message: "boom" } }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (!c.received) return new Response("oops", { status: 500 });
          if (c.isError) {
            return rpc({
              isError: true,
              content: [{ type: "text", text: JSON.stringify({ status: c.status, operation_id: c.operationId }) }],
            });
          }
          const text =
            c.rawText ??
            JSON.stringify({ status: c.status, operation_id: c.operationId, message: "m" });
          return rpc({ content: [{ type: "text", text }] });
        }),
      );

      const result = await retainMemory(memoryWith({ hindsightUrl: "http://bank:1/mcp/memory/" }), {
        content: "run summary",
        documentId: "ade-run:r1",
      });

      const statusAccepted = c.status === "accepted";
      const hasOperationId = typeof c.operationId === "string" && c.operationId.trim().length > 0;
      const expectedOk = c.received && !c.isError && statusAccepted && hasOperationId;
      expect(result.ok, c.label).toBe(expectedOk);
      if (result.ok) {
        // retainOutcomeAccepted → retainSuccessLogged: ok carries the operation id.
        expect(result.operationId.length).toBeGreaterThan(0);
      } else {
        expect(result.reason.length).toBeGreaterThan(0);
      }
    }
  });
});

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
// FP-5 retain-at-most-once-after-settle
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

describe("FP-5 retain-at-most-once-after-enable", () => {
  it("settle/resume/retainAttempt/failTerminal events retain at most once, only once enabled", async () => {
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

    // run A: completed, unsettled — the settle event fires retain once.
    store.upsert(fpRun(wsDir, { id: "run_a" }));
    // run B: completed with memoryRetain already recorded — retainAttempt is a no-op.
    store.upsert(
      fpRun(wsDir, {
        id: "run_b",
        memoryRetain: { status: "accepted", operationId: "op-prev", at: "2026-12-23T00:00:01.000Z" },
      }),
    );
    // run C: still executing — no settle, no retain.
    store.upsert(fpRun(wsDir, { id: "run_c", status: "executing" }));
    // run D: failed terminally with one completed task — the failed-run path
    // (evFailTerminal) enables retain without deliverySettledAt.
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

    // Event sequence: settle, then resume-like repeated settles/retain attempts.
    await engine.settleDelivery("run_a");
    await waitFor(() => store.get("run_a")?.memoryRetain, 8000, "run_a retained");
    for (let i = 0; i < 5; i++) {
      await engine.settleDelivery("run_a");
      await engine.settleDelivery("run_b");
      await engine.settleDelivery("run_c");
    }

    // failTerminal event: the failed-run path retains directly (the lifecycle
    // awaits retainRunMemory); repeated attempts are deduped.
    await engine.retainRunMemory("run_d");
    await engine.retainRunMemory("run_d");
    await engine.retainRunMemory("run_d");
    await waitFor(() => store.get("run_d")?.memoryRetain, 8000, "run_d retained");

    const a = store.get("run_a")!;
    const b = store.get("run_b")!;
    const c = store.get("run_c")!;
    const d = store.get("run_d")!;

    // retainCalls ≤ 1 per run; run_a retained once via settle, run_d once via
    // the failed-terminal path — two retain calls total.
    expect(fake.retainCalls).toHaveLength(2);
    expect(a.memoryRetain).toMatchObject({ status: "accepted", operationId: "op-fp5" });
    // retainCalls = 1 ⇒ enabled: the retain stamp is not before the enabling
    // event — deliverySettledAt for the completed run, the failed-terminal
    // retain itself for run_d (which never settles).
    expect(a.deliverySettledAt).toBeTruthy();
    expect(a.memoryRetain!.at >= a.deliverySettledAt!).toBe(true);
    expect(d.memoryRetain).toMatchObject({ status: "accepted", operationId: "op-fp5" });
    expect(d.deliverySettledAt).toBeUndefined();
    // The failed-run retain carries status "failed" and no commit/branch.
    const dRetain = fake.retainCalls.find((c) => (c.metadata as Record<string, unknown>)?.run_id === "run_d");
    expect(dRetain).toBeTruthy();
    expect((dRetain!.metadata as Record<string, unknown>).status).toBe("failed");
    expect((dRetain!.metadata as Record<string, unknown>).commit).toBeUndefined();
    // The accepted outcome produced the success log (retainSuccessLogged).
    expect(a.logs.some((l) => l.message.includes("accepted the run summary"))).toBe(true);

    // Dedupe: run_b settled but its recorded retain blocked a second call.
    expect(b.deliverySettledAt).toBeTruthy();
    expect(b.memoryRetain?.operationId).toBe("op-prev");
    // run_c never settled → never retained.
    expect(c.deliverySettledAt).toBeUndefined();
    expect(c.memoryRetain).toBeUndefined();
  }, 30000);
});
