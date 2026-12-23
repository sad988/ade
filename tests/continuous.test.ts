import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AdeDebateEngine, isRunGreen, resumePointFor } from "../server/debate-engine";
import { memoryHintForRun, registerAdeHooks, unattendedPermissionReply } from "../server/hooks";
import { resolveJobDependencies } from "../server/job-deps";
import { inboxJobFromText, parseInboxMarkdown } from "../server/jobs/inbox";
import { AGING_PASSES, gatePolicyConfig, RunScheduler } from "../server/scheduler";
import { AdeRunStore, runsDirFor } from "../server/store";
import { type AdeRun, type GateResult, type WorkspaceTargetInput, type WorkspaceTaskExecution } from "../shared/contracts";
import type { ExecFn } from "../server/continuous-extras";
import { adeSettings, adeSettingsSchema, type AdeSettings } from "../shared/settings";

const tmpDirs: string[] = [];
const engines: AdeDebateEngine[] = [];

async function makeTmpDir(prefix = "ade-continuous-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const trackedStores: AdeRunStore[] = [];
function trackStore(store: AdeRunStore): AdeRunStore {
  trackedStores.push(store);
  return store;
}

afterEach(async () => {
  for (const e of engines.splice(0)) e.dispose();
  await new Promise((r) => setTimeout(r, 20));
  // Debounced store writes would re-create the folders after they are removed.
  await Promise.all(trackedStores.splice(0).map((st) => st.flush().catch(() => undefined)));
  await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function settingsWith(overrides: Partial<AdeSettings> = {}) {
  const values = adeSettingsSchema.parse({ memoryEnabled: false, inboxFolderEnabled: false, ...overrides });
  return {
    async read() {
      return { status: "ready" as const, revision: "1", values };
    },
    subscribe() {
      return () => {};
    },
  };
}

const notifications = {
  sent: [] as { title: string; body: string }[],
  async send(input: { title: string; body: string }) {
    notifications.sent.push(input);
    return { status: "sent" as const };
  },
};

const FAKE_DESLOP = path.join(__dirname, "fixtures", "fake-deslop.mjs");
const FAKE_E2E = path.join(__dirname, "fixtures", "fake-e2e.mjs");

function gateSettings(
  overrides: {
    deslop?: boolean;
    e2e?: { enabled: boolean; command?: string[]; commandSource?: "settings" | "manifest" };
    maxGateAttempts?: number;
    deliveryMode?: "branch" | "commit";
  } = {},
): Partial<AdeSettings> {
  return {
    deliveryMode: overrides.deliveryMode ?? "branch",
    maxGateAttempts: overrides.maxGateAttempts ?? 2,
    qualityGates: {
      deslop: {
        enabled: overrides.deslop ?? false,
        binaryPath: FAKE_DESLOP,
        lang: "auto",
        ignoreLints: [],
        timeoutSeconds: 30,
      },
      e2e: {
        enabled: overrides.e2e?.enabled ?? false,
        command: overrides.e2e?.command ?? [],
        commandSource: overrides.e2e?.commandSource ?? "settings",
        timeoutSeconds: 30,
      },
    },
  };
}

interface FakeOptions {
  wsDir: string;
  /** Executor turn delay, to keep runs busy. */
  execDelayMs?: number;
  /** Executor output per task title (default "Executed cleanly."). Throwing fails the turn. */
  onExec?: (title: string, prompt: string) => string | Promise<string>;
  reviewVerdict?: "APPROVED" | "CHANGES_REQUESTED";
  tasks?: { id: string; title: string; dependsOn?: string[] }[];
  projects?: { projectId: string; projectDisplayName: string; projectRootPath: string; projectKind: "git" | "directory" | "non_git" }[];
}

function makeFakePaseo(opts: FakeOptions) {
  const turns: { title: string; prompt: string }[] = [];
  const createdWorkspaces: unknown[] = [];
  const agents = new Map<string, ReturnType<typeof makeAgent>>();
  const tasks = opts.tasks ?? [{ id: "t1", title: "Run step" }];
  const proposal = `<ade_proposal>${JSON.stringify({
    summary: "Plan OK",
    tasks: tasks.map((t) => ({
      id: t.id,
      title: t.title,
      description: `Do ${t.title}`,
      targetCwd: opts.wsDir,
      useWorktree: false,
      acceptanceCriteria: ["Done"],
      dependsOn: t.dependsOn ?? [],
    })),
  })}</ade_proposal>`;

  function makeAgent(title: string) {
    const id = `agt_${Math.random().toString(36).slice(2, 9)}`;
    const agent = {
      id,
      title,
      async run(prompt: string) {
        turns.push({ title, prompt });
        let text: string;
        if (title.includes("Proposer")) text = proposal;
        else if (title.includes("Critic")) {
          text = `<ade_critic>{"verdict":"CONSENSUS","summary":"Agreed","concerns":[],"suggestions":[]}</ade_critic>`;
        } else if (title.includes("Review")) {
          text = `<ade_review>{"verdict":"${opts.reviewVerdict ?? "APPROVED"}","summary":"Reviewed","issues":[]}</ade_review>`;
        } else {
          if (opts.execDelayMs) await new Promise((r) => setTimeout(r, opts.execDelayMs));
          text = opts.onExec ? await opts.onExec(title, prompt) : "Executed cleanly.";
        }
        return { status: "idle" as const, final: null, error: null, lastMessage: text };
      },
      async waitForFinish() {
        return { status: "idle" as const, final: null, error: null, lastMessage: "" };
      },
      subscribe() {
        return () => {};
      },
      async refresh() {
        return null;
      },
      timeline: {
        async refetch() {
          return { entries: [] };
        },
      },
    };
    agents.set(id, agent);
    return agent;
  }

  const wsHandle = (id: string) => ({
    id,
    name: `ws-${id}`,
    directory: opts.wsDir,
    agents: {
      async create(o: { title?: string }) {
        return makeAgent(o.title ?? "agent");
      },
    },
  });

  const paseo = {
    providers: {
      async waitForReady() {
        return {
          entries: [
            {
              provider: "antigravity",
              enabled: true,
              status: "ready",
              label: "Antigravity",
              models: [{ provider: "antigravity", id: "gemini-4-hydrogen", label: "Gemini 4", isDefault: true }],
              modes: [{ id: "plan", label: "Plan" }, { id: "accept-edits", label: "Accept edits" }],
            },
          ],
        };
      },
      async snapshot() {
        return { entries: [] };
      },
      async listModels() {
        return { models: [] };
      },
    },
    workspaces: {
      ref: wsHandle,
      async create(o: unknown) {
        createdWorkspaces.push(o);
        return wsHandle(`wks_created_${createdWorkspaces.length}`);
      },
      async open() {
        return wsHandle("wks_opened");
      },
    },
    agents: {
      ref(id: string) {
        return agents.get(id) ?? makeAgent(`[ADE Exec] resumed ${id}`);
      },
    },
    projects: {
      async list() {
        return { requestId: "r1", projects: opts.projects ?? [] };
      },
    },
  };
  return { paseo, turns, createdWorkspaces };
}

function target(wsDir: string): WorkspaceTargetInput {
  return { workspaceId: "wks_full", cwd: wsDir, name: "app", projectName: "app", isGit: false, targetRole: "full" };
}

interface SetupExtra {
  exec?: ExecFn;
  resolveTimeoutMs?: (minutes: number) => number;
}

async function setup(opts: Partial<FakeOptions> & { settings?: Partial<AdeSettings>; storeFile?: string } & SetupExtra = {}) {
  const dir = await makeTmpDir();
  const wsDir = path.join(dir, "ws");
  await mkdir(wsDir, { recursive: true });
  await writeFile(path.join(wsDir, "README.md"), "# Demo", "utf8");
  const store = trackStore(new AdeRunStore(opts.storeFile ?? path.join(dir, "runs.json")));
  await store.init();
  const fake = makeFakePaseo({ wsDir, ...opts });
  const engine = new AdeDebateEngine({
    paseo: fake.paseo as never,
    store,
    settings: settingsWith(opts.settings) as never,
    notifications: notifications as never,
    maxActiveRuns: opts.settings?.maxActiveRuns ?? 2,
    ...(opts.exec ? { exec: opts.exec } : {}),
    ...(opts.resolveTimeoutMs ? { resolveTimeoutMs: opts.resolveTimeoutMs } : {}),
  });
  engines.push(engine);
  return { dir, wsDir, store, engine, ...fake };
}

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 3000, label = "condition"): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const noGates = { requirePlanApproval: false, requireFinalApproval: false, maxReviewCycles: 0 } as const;

describe("RunScheduler", () => {
  it("limits active runs, orders by resume-first then priority then queue time, and pauses fresh runs only", async () => {
    const s = new RunScheduler({ limit: 1 });
    const order: string[] = [];
    await s.acquire("a", { kind: "fresh", priority: 5, queuedAt: "2026-01-01T00:00:00Z" });
    const pB = s.acquire("b", { kind: "fresh", priority: 5, queuedAt: "2026-01-01T00:00:01Z" }).then(() => order.push("b"));
    const pC = s.acquire("c", { kind: "fresh", priority: 9, queuedAt: "2026-01-01T00:00:02Z" }).then(() => order.push("c"));
    const pD = s.acquire("d", { kind: "resume", priority: 0, queuedAt: "2026-01-01T00:00:03Z" }).then(() => order.push("d"));
    expect(s.snapshot().waitingRunIds).toEqual(["d", "c", "b"]);

    s.setPaused(true);
    s.release("a");
    await pD; // resume waiters run even while paused
    expect(order).toEqual(["d"]);
    s.release("d");
    await new Promise((r) => setTimeout(r, 5));
    expect(order).toEqual(["d"]); // fresh runs wait while paused
    s.setPaused(false);
    await pC;
    s.release("c");
    await pB;
    expect(order).toEqual(["d", "c", "b"]);
  });

  const at = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString();

  it("is idempotent for a waiting run: one waiter, the same promise, no slot after a gate release", async () => {
    const s = new RunScheduler({ limit: 1 });
    await s.acquire("a", { kind: "fresh", priority: 5, queuedAt: at(0) });
    const p1 = s.acquire("b", { kind: "fresh", priority: 5, queuedAt: at(1) });
    const p2 = s.acquire("b", { kind: "resume", priority: 9, queuedAt: at(1) });
    expect(p2).toBe(p1);
    expect(s.snapshot().waitingRunIds).toEqual(["b"]);
    s.release("a");
    await p1;
    s.release("b"); // b waits at a gate: a stale second waiter must not hand it the slot again
    expect(s.isActive("b")).toBe(false);
    expect(s.snapshot().waitingRunIds).toEqual([]);
  });

  it("ages waiters: resumed runs cycling through gates cannot starve a fresh job (AnTT S6)", () => {
    const s = new RunScheduler({ limit: 1 });
    void s.acquire("r1", { kind: "resume", priority: 0, queuedAt: at(0) });
    void s.acquire("fresh", { kind: "fresh", priority: 9, queuedAt: at(5) }).catch(() => {});
    void s.acquire("r2", { kind: "resume", priority: 0, queuedAt: at(1) }).catch(() => {});
    let rounds = 0;
    while (!s.isActive("fresh") && rounds < 100) {
      const holder = s.isActive("r1") ? "r1" : "r2";
      s.release(holder); // reaches a gate, the user asks for a revision: it queues again as resume
      void s.acquire(holder, { kind: "resume", priority: 0, queuedAt: at(holder === "r1" ? 0 : 1) }).catch(() => {});
      rounds++;
    }
    expect(s.isActive("fresh")).toBe(true);
    expect(rounds).toBeLessThanOrEqual(2 * AGING_PASSES + 2);
  });

  it("ages waiters: a stream of higher-priority jobs delays a low-priority job only a bounded time", () => {
    const s = new RunScheduler({ limit: 1 });
    void s.acquire("job0", { kind: "fresh", priority: 9, queuedAt: at(0) });
    void s.acquire("low", { kind: "fresh", priority: 0, queuedAt: at(1) }).catch(() => {});
    let current = "job0";
    let rounds = 0;
    while (!s.isActive("low") && rounds < 200) {
      rounds++;
      void s.acquire(`job${rounds}`, { kind: "fresh", priority: 9, queuedAt: at(1 + rounds) }).catch(() => {});
      s.release(current);
      current = s.snapshot().activeRunIds[0]!;
    }
    expect(s.isActive("low")).toBe(true);
    // Score 0 + passes/AGING_PASSES must pass 9: about 2 × 10 passes, not unbounded.
    expect(rounds).toBeLessThanOrEqual(AGING_PASSES * 10 + 1);
    expect(rounds).toBeGreaterThan(5); // priority still matters for a while
  });

  it("removes a waiter when its signal aborts, re-prioritizes waiters, and grows with setLimit", async () => {
    const s = new RunScheduler({ limit: 1 });
    await s.acquire("a", { kind: "fresh", priority: 5, queuedAt: "1" });
    const ctrl = new AbortController();
    const pB = s.acquire("b", { kind: "fresh", priority: 5, queuedAt: "2" }, ctrl.signal);
    const pC = s.acquire("c", { kind: "fresh", priority: 5, queuedAt: "3" });
    s.reprioritize("c", 8);
    expect(s.snapshot().waitingRunIds).toEqual(["c", "b"]);
    ctrl.abort();
    await expect(pB).rejects.toThrow(/canceled/);
    expect(s.snapshot().waitingRunIds).toEqual(["c"]);
    s.setLimit(2);
    await pC;
    expect(s.snapshot().activeRunIds.sort()).toEqual(["a", "c"]);
  });

  it("maps gate policies to run config", () => {
    expect(gatePolicyConfig("manual")).toMatchObject({ requirePlanApproval: true, requireFinalApproval: true, approvalTimeoutMinutes: 0, finalAutoApproveIfGreen: false });
    expect(gatePolicyConfig("review_plan")).toMatchObject({ requirePlanApproval: true, finalAutoApproveIfGreen: true });
    expect(gatePolicyConfig("auto_if_green")).toMatchObject({ requirePlanApproval: false, finalAutoApproveIfGreen: true });
    expect(gatePolicyConfig("full_auto")).toMatchObject({ requirePlanApproval: false, requireFinalApproval: false });
  });
});

describe("settings v6", () => {
  it("adds Continuous Mode defaults", () => {
    expect(adeSettings.version).toBeGreaterThanOrEqual(6);
    const migrated = adeSettingsSchema.parse(adeSettings.migrate!({ defaultMaxDebateRounds: 2 }, 5));
    expect(migrated).toMatchObject({
      defaultMaxDebateRounds: 2,
      maxActiveRuns: 6,
      pauseQueueAfterFailures: 3,
      maxResumeAttempts: 3,
      intakeDefaultGatePolicy: "review_plan",
      submitToolScope: "all_agents",
      inboxFolderEnabled: true,
      autoArchiveWorktreesDays: 0,
    });
  });
});

describe("engine queue", () => {
  it("keeps runs queued beyond maxActiveRuns and starts them as slots free up", async () => {
    const { engine, store, wsDir } = await setup({ execDelayMs: 80, settings: { maxActiveRuns: 1 } });
    const a = await engine.startRun({ goal: "A", targets: [target(wsDir)], knowledgePaths: [], referenceUrls: [], configOverrides: noGates });
    const b = await engine.startRun({ goal: "B", targets: [target(wsDir)], knowledgePaths: [], referenceUrls: [], configOverrides: noGates });

    await waitFor(() => store.get(a.id)?.status === "executing", 3000, "A executing");
    expect(store.get(b.id)?.status).toBe("queued");
    expect(engine.getQueueState()).toMatchObject({ activeRunIds: [a.id], waitingRunIds: [b.id] });

    await waitFor(() => store.get(a.id)?.status === "completed", 3000, "A completed");
    await waitFor(() => store.get(b.id)?.status === "completed", 3000, "B completed");
    expect(store.get(b.id)?.startedAt! >= store.get(a.id)?.startedAt!).toBe(true);
  });

  it("gives the slot back while a run waits at a gate", async () => {
    const { engine, store, wsDir } = await setup({ settings: { maxActiveRuns: 1 } });
    const gated = await engine.startRun({
      goal: "Gated",
      targets: [target(wsDir)],
      knowledgePaths: [],
      referenceUrls: [],
      configOverrides: { requirePlanApproval: true, approvalTimeoutMinutes: 0, requireFinalApproval: false, maxReviewCycles: 0 },
    });
    const other = await engine.startRun({ goal: "Other", targets: [target(wsDir)], knowledgePaths: [], referenceUrls: [], configOverrides: noGates });

    await waitFor(() => store.get(gated.id)?.status === "awaiting_plan_approval", 3000, "gate");
    await waitFor(() => store.get(other.id)?.status === "completed", 3000, "other completed");
    expect(engine.getQueueState().gateRunIds).toEqual([gated.id]);

    engine.resolveApproval({ runId: gated.id, decision: "approve" });
    await waitFor(() => store.get(gated.id)?.status === "completed", 3000, "gated completed");
  });

  it("pauses the queue after N consecutive failures and resets on resume", async () => {
    const { engine, store, wsDir } = await setup({
      settings: { maxActiveRuns: 1, pauseQueueAfterFailures: 2 },
      onExec: () => {
        throw new Error("provider down");
      },
    });
    await engine.start();
    const runs: AdeRun[] = [];
    for (const goal of ["F1", "F2", "F3"]) {
      runs.push(
        await engine.startRun({
          goal,
          targets: [target(wsDir)],
          knowledgePaths: [],
          referenceUrls: [],
          configOverrides: { ...noGates, requireFinalApproval: false },
          intake: { source: "rpc", priority: 5, queuedAt: new Date().toISOString() },
        }),
      );
    }
    // Failed executions: with no final gate the run is "failed" when no task completed.
    await waitFor(() => engine.getQueueState().paused, 15000, "queue paused");
    expect(engine.getQueueState().pausedReason).toMatch(/2 runs failed in a row/);
    expect(store.get(runs[2]!.id)?.status).toBe("queued");
    expect(notifications.sent.some((n) => n.title === "ADE: hàng đợi đã tạm dừng")).toBe(true);

    // A run started from the New Run form is not held back by a paused queue.
    const formRun = await engine.startRun({
      goal: "Form run",
      targets: [target(wsDir)],
      knowledgePaths: [],
      referenceUrls: [],
      configOverrides: { requirePlanApproval: true, approvalTimeoutMinutes: 0, requireFinalApproval: false, maxReviewCycles: 0 },
    });
    await waitFor(() => store.get(formRun.id)?.status === "awaiting_plan_approval", 3000, "form run started");
    expect(store.get(runs[2]!.id)?.logs.some((l) => l.message.includes("Waiting for a free slot"))).toBe(true);
    engine.cancelRun(formRun.id);

    engine.setQueuePaused(false);
    expect(engine.getQueueState()).toMatchObject({ paused: false, consecutiveFailures: 0 });
    await waitFor(() => store.get(runs[2]!.id)?.status === "failed", 15000, "third run ran");
  }, 25000);

  it("auto-approves the final gate when every task is green (review_plan / auto_if_green)", async () => {
    const { engine, store, wsDir } = await setup({ reviewVerdict: "APPROVED" });
    const run = await engine.startRun({
      goal: "Green",
      targets: [target(wsDir)],
      knowledgePaths: [],
      referenceUrls: [],
      configOverrides: { ...gatePolicyConfig("auto_if_green"), maxReviewCycles: 1 },
    });
    const done = await waitFor(() => (store.get(run.id)?.status === "completed" ? store.get(run.id) : null), 4000, "completed");
    expect(done.gateHistory.at(-1)).toMatchObject({ kind: "final", decision: "auto_approved" });
    expect(isRunGreen(done)).toBe(true);
  });

  it("waits at the final gate when a review is not approved", async () => {
    const { engine, store, wsDir } = await setup({ reviewVerdict: "CHANGES_REQUESTED" });
    const run = await engine.startRun({
      goal: "Not green",
      targets: [target(wsDir)],
      knowledgePaths: [],
      referenceUrls: [],
      configOverrides: { ...gatePolicyConfig("auto_if_green"), maxReviewCycles: 1 },
    });
    await waitFor(() => store.get(run.id)?.status === "awaiting_final_approval", 6000, "final gate");
    expect(store.get(run.id)?.pendingGate?.expiresAt).toBeUndefined();
    engine.cancelRun(run.id);
  }, 10000);

  it("runs deslop after an approved review, grants one extra cycle for a gate-only failure, and posts gate results", async () => {
    let wsDir = "";
    let execCalls = 0;
    const { engine, store, turns, wsDir: dir } = await setup({
      reviewVerdict: "APPROVED",
      settings: gateSettings({ deslop: true, maxGateAttempts: 2 }),
      onExec: async () => {
        execCalls += 1;
        await writeFile(
          path.join(wsDir, ".deslop-fixture.json"),
          JSON.stringify({ diagnostics: execCalls === 1 ? [{ lint: "long-file", key: "a.ts" }] : [] }),
          "utf8",
        );
        return "done";
      },
    });
    wsDir = dir;
    const oldPaseoHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = path.join(dir, "paseo-home");
    try {
      const run = await engine.startRun({
        goal: "Gate fix",
        targets: [target(wsDir)],
        knowledgePaths: [],
        referenceUrls: [],
        configOverrides: { requirePlanApproval: false, requireFinalApproval: false, maxReviewCycles: 1 },
      });
      const done = await waitFor(
        () => {
          const r = store.get(run.id);
          return r && (r.status === "completed" || r.status === "failed") ? r : null;
        },
        8000,
        "run settled",
      );
      expect(done.status).toBe("completed");
      expect(execCalls).toBe(2);
      expect(turns.filter((t) => t.title.includes("Review"))).toHaveLength(2);
      // The gate failure became a fix turn, and the final APPROVED verdict only
      // came after the re-review that followed a passing last gate cycle.
      expect(turns.filter((t) => t.prompt.includes("Reviewer Feedback (Cycle"))).toHaveLength(1);
      expect(done.executions[0]?.lastReviewVerdict).toBe("APPROVED");
      const deslop = (done.gates ?? []).filter((g) => g.gate === "deslop");
      expect(deslop.map((g) => g.status)).toEqual(["failed", "passed"]);
      expect(deslop.at(-1)?.attempts).toBe(2);
      expect(deslop.at(-1)?.counted).toEqual([]);
      expect(done.forum.posts.some((p) => p.kind === "verification" && p.summary.includes("Deslop gate FAILED"))).toBe(true);
      expect(done.forum.posts.some((p) => p.kind === "verification" && p.summary.includes("Deslop gate PASSED"))).toBe(true);
    } finally {
      if (oldPaseoHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = oldPaseoHome;
    }
  }, 12000);

  it("does not grant an extra review cycle when maxGateAttempts is 1", async () => {
    let wsDir = "";
    let execCalls = 0;
    const { engine, store, turns, wsDir: dir } = await setup({
      reviewVerdict: "APPROVED",
      settings: gateSettings({ deslop: true, maxGateAttempts: 1 }),
      onExec: async () => {
        execCalls += 1;
        await writeFile(
          path.join(wsDir, ".deslop-fixture.json"),
          JSON.stringify({ diagnostics: [{ lint: "tangle", key: "b.ts" }] }),
          "utf8",
        );
        return "done";
      },
    });
    wsDir = dir;
    const oldPaseoHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = path.join(dir, "paseo-home");
    try {
      const run = await engine.startRun({
        goal: "Gate exhausted",
        targets: [target(wsDir)],
        knowledgePaths: [],
        referenceUrls: [],
        configOverrides: { requirePlanApproval: false, requireFinalApproval: false, maxReviewCycles: 1 },
      });
      const done = await waitFor(() => (store.get(run.id)?.status === "failed" ? store.get(run.id) : null), 8000, "failed run");
      expect(done.status).toBe("failed");
      expect(execCalls).toBe(1);
      expect(turns.filter((t) => t.title.includes("Review"))).toHaveLength(1);
      // The single allowed gate attempt was spent: no fix turn ran.
      expect(turns.filter((t) => t.prompt.includes("Reviewer Feedback (Cycle"))).toHaveLength(0);
      expect((done.gates ?? []).filter((g) => g.gate === "deslop").map((g) => g.status)).toEqual(["failed"]);
      expect(done.executions[0]?.lastReviewVerdict).toBe("CHANGES_REQUESTED");
    } finally {
      if (oldPaseoHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = oldPaseoHome;
    }
  }, 12000);

  it("still runs deslop when reviews are off and a failed gate fails the run", async () => {
    let wsDir = "";
    let execCalls = 0;
    const { engine, store, turns, wsDir: dir } = await setup({
      settings: gateSettings({ deslop: true }),
      onExec: async () => {
        execCalls += 1;
        await writeFile(
          path.join(wsDir, ".deslop-fixture.json"),
          JSON.stringify({ diagnostics: [{ lint: "wide-directory", key: "src" }] }),
          "utf8",
        );
        return "done";
      },
    });
    wsDir = dir;
    const oldPaseoHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = path.join(dir, "paseo-home");
    try {
      const run = await engine.startRun({
        goal: "No reviews",
        targets: [target(wsDir)],
        knowledgePaths: [],
        referenceUrls: [],
        configOverrides: noGates,
      });
      const done = await waitFor(() => (store.get(run.id)?.status === "failed" ? store.get(run.id) : null), 8000, "failed run");
      expect(done.status).toBe("failed");
      expect(execCalls).toBe(1);
      expect(turns.filter((t) => t.title.includes("Review"))).toHaveLength(0);
      // maxReviewCycles = 0: the failed gate fails the run without any fix turn.
      expect(turns.filter((t) => t.prompt.includes("Reviewer Feedback (Cycle"))).toHaveLength(0);
      expect((done.gates ?? []).filter((g) => g.gate === "deslop").map((g) => g.status)).toEqual(["failed"]);
      expect(done.error).toContain("quality gate");
    } finally {
      if (oldPaseoHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = oldPaseoHome;
    }
  }, 12000);

  it("runs the manifest e2e command, includes the gate table in the final summary, and posts the result", async () => {
    const { engine, store, wsDir } = await setup({
      reviewVerdict: "APPROVED",
      settings: gateSettings({ e2e: { enabled: true, commandSource: "manifest" } }),
    });
    await mkdir(path.join(wsDir, ".ade"), { recursive: true });
    await writeFile(path.join(wsDir, ".ade", "e2e.json"), JSON.stringify({ command: ["/bin/true"] }), "utf8");
    const run = await engine.startRun({
      goal: "E2E gate",
      targets: [target(wsDir)],
      knowledgePaths: [],
      referenceUrls: [],
      configOverrides: {
        requirePlanApproval: false,
        requireFinalApproval: true,
        approvalTimeoutMinutes: 0,
        finalAutoApproveIfGreen: false,
        maxReviewCycles: 1,
      },
    });
    const waiting = await waitFor(() => (store.get(run.id)?.status === "awaiting_final_approval" ? store.get(run.id) : null), 8000, "final gate");
    expect(waiting.pendingGate?.summary).toContain("| e2e | t1 | PASSED | 1 |");
    expect(waiting.pendingGate?.summary).toContain("Quality gates");
    expect(waiting.forum.posts.some((p) => p.kind === "verification" && p.summary.includes("E2E gate PASSED"))).toBe(true);
    engine.resolveApproval({ runId: run.id, decision: "approve" });
    await waitFor(() => (store.get(run.id)?.status === "completed" ? store.get(run.id) : null), 4000, "completed");
  }, 12000);

  it("runs the settings e2e command after an approved review, grants an extra cycle for a gate-only failure, and posts gate results", async () => {
    let wsDir = "";
    let execCalls = 0;
    const { engine, store, turns, wsDir: dir } = await setup({
      reviewVerdict: "APPROVED",
      settings: gateSettings({ e2e: { enabled: true, command: ["node", FAKE_E2E] }, maxGateAttempts: 2 }),
      onExec: async () => {
        execCalls += 1;
        // First execution leaves the workspace failing; the fix turn clears it.
        if (execCalls === 1) {
          await writeFile(path.join(wsDir, ".e2e-fixture-fail"), "fail", "utf8");
        } else {
          await rm(path.join(wsDir, ".e2e-fixture-fail"), { force: true });
        }
        return "done";
      },
    });
    wsDir = dir;
    const oldPaseoHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = path.join(dir, "paseo-home");
    try {
      const run = await engine.startRun({
        goal: "E2E gate fix",
        targets: [target(wsDir)],
        knowledgePaths: [],
        referenceUrls: [],
        configOverrides: { requirePlanApproval: false, requireFinalApproval: false, maxReviewCycles: 1 },
      });
      const done = await waitFor(
        () => {
          const r = store.get(run.id);
          return r && (r.status === "completed" || r.status === "failed") ? r : null;
        },
        8000,
        "run settled",
      );
      expect(done.status).toBe("completed");
      expect(execCalls).toBe(2);
      // The executor was told about the e2e gate up front.
      expect(turns.some((t) => t.prompt.includes("e2e quality gate"))).toBe(true);
      expect(turns.filter((t) => t.title.includes("Review"))).toHaveLength(2);
      // The failed gate became exactly one fix turn; APPROVED only came after
      // the re-review that followed the passing gate.
      expect(turns.filter((t) => t.prompt.includes("Reviewer Feedback (Cycle"))).toHaveLength(1);
      expect(done.executions[0]?.lastReviewVerdict).toBe("APPROVED");
      const e2e = (done.gates ?? []).filter((g) => g.gate === "e2e");
      expect(e2e.map((g) => g.status)).toEqual(["failed", "passed"]);
      expect(e2e.at(-1)?.attempts).toBe(2);
      expect(e2e.at(-1)?.cwd).toBe(wsDir);
      expect(done.forum.posts.some((p) => p.kind === "verification" && p.summary.includes("E2E gate FAILED"))).toBe(true);
      expect(done.forum.posts.some((p) => p.kind === "verification" && p.summary.includes("E2E gate PASSED"))).toBe(true);
    } finally {
      if (oldPaseoHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = oldPaseoHome;
    }
  }, 12000);
});

function persistedRun(wsDir: string, overrides: Partial<AdeRun>): AdeRun {
  const now = "2026-12-20T00:00:00.000Z";
  return {
    id: "run_resume",
    title: "Resume me",
    goal: "Resume goal",
    status: "queued",
    createdAt: now,
    updatedAt: now,
    targets: [target(wsDir)],
    knowledgePaths: [],
    referenceUrls: [],
    config: {
      maxDebateRounds: 2,
      maxReviewCycles: 0,
      requirePlanApproval: true,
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
    debateWorkspaceId: "wks_full",
    spec: null,
    docs: [],
    docsContextSummary: "## Docs",
    currentRound: 1,
    consensusReached: true,
    debateMessages: [
      {
        id: "m1",
        round: 1,
        role: "proposer",
        agentId: "agt_old_proposer",
        provider: "antigravity/gemini-4-hydrogen",
        title: "Round 1 — Proposer",
        status: "completed",
        summary: "Plan",
        fullText: "OLD PROPOSAL TEXT",
        createdAt: now,
      },
    ],
    agreedPlanSummary: "Agreed plan",
    tasksPlan: [
      { id: "t1", title: "First", description: "Do first", targetCwd: wsDir, useWorktree: false, acceptanceCriteria: ["ok"], dependsOn: [] },
      { id: "t2", title: "Second", description: "Do second", targetCwd: wsDir, useWorktree: false, acceptanceCriteria: ["ok"], dependsOn: ["t1"] },
    ],
    executions: [],
    pendingGate: null,
    gateHistory: [],
    logs: [],
    forum: { threads: [], posts: [] },
    startedAt: now,
    ...overrides,
  };
}

/** Write a run into a store file as if a previous process had left it there, then load a fresh store. */
async function restartWith(run: AdeRun, opts: Partial<FakeOptions> & { settings?: Partial<AdeSettings> } & SetupExtra = {}) {
  const dir = await makeTmpDir();
  const storeFile = path.join(dir, "runs.json");
  const before = trackStore(new AdeRunStore(storeFile));
  await before.init();
  before.upsert(run);
  await before.flush();
  return setup({ ...opts, storeFile });
}

describe("restart recovery", () => {
  it("computes resume points from persisted state", async () => {
    const wsDir = "/tmp/x";
    expect(resumePointFor(persistedRun(wsDir, { status: "queued" }))).toBe("start");
    expect(resumePointFor(persistedRun(wsDir, { status: "debating" }))).toBe("start");
    expect(resumePointFor(persistedRun(wsDir, { status: "awaiting_plan_approval" }))).toBe("plan_gate");
    expect(resumePointFor(persistedRun(wsDir, { status: "awaiting_plan_approval", tasksPlan: [] }))).toBe("start");
    expect(resumePointFor(persistedRun(wsDir, { status: "executing" }))).toBe("execute");
    expect(resumePointFor(persistedRun(wsDir, { status: "awaiting_final_approval", executions: [] }))).toBe("start");
  });

  it("re-opens a persisted plan gate and accepts an approval sent before the gate is back", async () => {
    const dir = await makeTmpDir();
    const wsDir = path.join(dir, "ws");
    await mkdir(wsDir, { recursive: true });
    const gate = { kind: "plan" as const, requestedAt: "2026-12-20T00:00:00.000Z", summary: "Persisted plan summary" };
    const { engine, store } = await restartWith(
      persistedRun(wsDir, { status: "awaiting_plan_approval", pendingGate: gate }),
    );
    expect(store.get("run_resume")?.interruptedAt).toBeTypeOf("string");

    await engine.start();
    // The approval arrives while the resumed lifecycle is still on its way to the gate.
    engine.resolveApproval({ runId: "run_resume", decision: "approve" });
    const done = await waitFor(() => (store.get("run_resume")?.status === "completed" ? store.get("run_resume") : null), 4000, "completed");
    expect(done.gateHistory.at(-1)).toMatchObject({ kind: "plan", decision: "approved", summary: "Persisted plan summary" });
    expect(done.interruptedAt).toBeUndefined();
    expect(done.executions.map((e) => e.status)).toEqual(["completed", "completed"]);
  });

  it("revising a resumed plan gives the fresh proposer its previous proposal", async () => {
    const dir = await makeTmpDir();
    const wsDir = path.join(dir, "ws");
    await mkdir(wsDir, { recursive: true });
    const gate = { kind: "plan" as const, requestedAt: "2026-12-20T00:00:00.000Z", summary: "Plan" };
    const { engine, store, turns } = await restartWith(persistedRun(wsDir, { status: "awaiting_plan_approval", pendingGate: gate }));
    await engine.start();
    await waitFor(() => engine.getQueueState().gateRunIds.includes("run_resume"), 3000, "gate re-opened");
    engine.resolveApproval({ runId: "run_resume", decision: "revise", note: "Smaller steps" });
    await waitFor(() => store.get("run_resume")?.pendingGate?.summary === "Plan OK", 3000, "revised plan gate");
    const proposerTurn = turns.find((t) => t.title.includes("Proposer"));
    expect(proposerTurn?.prompt).toContain("OLD PROPOSAL TEXT");
    expect(proposerTurn?.prompt).toContain("Smaller steps");
    engine.cancelRun("run_resume");
  });

  it("resumes execution: finished tasks stay finished, interrupted ones run again with a resume note", async () => {
    const dir = await makeTmpDir();
    const wsDir = path.join(dir, "ws");
    await mkdir(wsDir, { recursive: true });
    const now = "2026-12-20T00:00:00.000Z";
    const run = persistedRun(wsDir, {
      status: "executing",
      executions: [
        { taskId: "t1", title: "First", description: "Do first", targetCwd: wsDir, isWorktree: false, status: "completed", reviewCycles: 0, lastExecutorOutput: "first output", updatedAt: now },
        { taskId: "t2", title: "Second", description: "Do second", targetCwd: wsDir, isWorktree: false, status: "executing", reviewCycles: 0, updatedAt: now },
      ],
    });
    const { engine, store, turns } = await restartWith(run);
    await engine.start();
    const done = await waitFor(() => (store.get("run_resume")?.status === "completed" ? store.get("run_resume") : null), 4000, "completed");
    const execTurns = turns.filter((t) => t.title.includes("Exec"));
    expect(execTurns).toHaveLength(1);
    expect(execTurns[0]!.title).toContain("Second");
    expect(execTurns[0]!.prompt).toContain("Resumed After A Restart");
    expect(execTurns[0]!.prompt).toContain("first output"); // dependency output carried over
    expect(done.resumeCount).toBe(1);
    expect(done.logs.some((l) => l.message.includes('Resuming after restart at phase "execute"'))).toBe(true);
  });

  it("after a restart, a started run gets the slot before queued runs that never started", async () => {
    const dir = await makeTmpDir();
    const wsDir = path.join(dir, "ws");
    await mkdir(wsDir, { recursive: true });
    const storeFile = path.join(dir, "runs.json");
    const before = trackStore(new AdeRunStore(storeFile));
    await before.init();
    // Listed first and queued earlier, but never started.
    before.upsert({
      ...persistedRun(wsDir, { status: "queued", startedAt: undefined }),
      id: "run_fresh",
      intake: { source: "ui", priority: 5, gatePolicy: "manual", queuedAt: "2026-12-19T00:00:00.000Z" },
    });
    before.upsert({
      ...persistedRun(wsDir, { status: "debating", startedAt: "2026-12-20T00:00:00.000Z" }),
      id: "run_started",
      intake: { source: "ui", priority: 9, gatePolicy: "manual", queuedAt: "2026-12-20T00:00:00.000Z" },
    });
    await before.flush();
    const { engine, store } = await setup({ storeFile, settings: { maxActiveRuns: 1 } });
    expect(store.get("run_fresh")?.interruptedAt).toBeUndefined();
    expect(store.get("run_fresh")?.logs.some((l) => l.message.includes("Interrupted"))).toBe(false);
    expect(store.get("run_started")?.interruptedAt).toBeTypeOf("string");
    await engine.start();
    expect(engine.getQueueState().activeRunIds).toEqual(["run_started"]);
    expect(engine.getQueueState().waitingRunIds).toEqual(["run_fresh"]);
    engine.cancelRun("run_started");
    engine.cancelRun("run_fresh");
  });

  it("fails a run that was interrupted more times than maxResumeAttempts", async () => {
    const dir = await makeTmpDir();
    const wsDir = path.join(dir, "ws");
    await mkdir(wsDir, { recursive: true });
    const { engine, store } = await restartWith(persistedRun(wsDir, { status: "debating", resumeCount: 1 }), {
      settings: { maxResumeAttempts: 1 },
    });
    await engine.start();
    expect(store.get("run_resume")).toMatchObject({ status: "failed" });
    expect(store.get("run_resume")?.error).toMatch(/Interrupted by restarts 2 times/);
  });

  it("applies a gate decision recorded before the restart instead of re-opening the gate", async () => {
    const dir = await makeTmpDir();
    const wsDir = path.join(dir, "ws");
    await mkdir(wsDir, { recursive: true });
    const { engine, store } = await restartWith(
      persistedRun(wsDir, {
        status: "awaiting_plan_approval",
        pendingGate: null,
        decidedGate: { kind: "plan", decision: "approve", selectedTaskIds: ["t1"] },
        gateHistory: [{ kind: "plan", requestedAt: "2026-12-20T00:00:00.000Z", summary: "Plan", decision: "approved" }],
      }),
    );
    await engine.start();
    const done = await waitFor(() => (store.get("run_resume")?.status === "completed" ? store.get("run_resume") : null), 4000, "completed");
    expect(done.gateHistory).toHaveLength(1); // no second gate
    expect(done.executions.map((e) => e.taskId)).toEqual(["t1"]); // task selection kept
    expect(done.decidedGate).toBeUndefined();
  });

  it("re-runs every task when a final-gate revision was interrupted", async () => {
    const dir = await makeTmpDir();
    const wsDir = path.join(dir, "ws");
    await mkdir(wsDir, { recursive: true });
    const now = "2026-12-20T00:00:00.000Z";
    const { engine, store, turns } = await restartWith(
      persistedRun(wsDir, {
        status: "executing",
        tasksPlan: [{ id: "t1", title: "First", description: "Do first", targetCwd: wsDir, useWorktree: false, acceptanceCriteria: ["ok"], dependsOn: [] }],
        activeRevision: { kind: "final", note: "Rename the helper" },
        executions: [
          { taskId: "t1", title: "First", description: "Do first", targetCwd: wsDir, isWorktree: false, status: "completed", reviewCycles: 0, executorAgentId: "agt_gone", updatedAt: now },
        ],
      }),
    );
    await engine.start();
    await waitFor(() => store.get("run_resume")?.status === "completed", 4000, "completed");
    const exec = turns.filter((t) => t.title.includes("Exec"));
    expect(exec).toHaveLength(1);
    expect(exec[0]!.prompt).toContain("Rename the helper");
    expect(store.get("run_resume")?.activeRevision).toBeUndefined();
  });

  it("drops an early decision made on a gate that does not come back", async () => {
    const dir = await makeTmpDir();
    const wsDir = path.join(dir, "ws");
    await mkdir(wsDir, { recursive: true });
    const gate = { kind: "plan" as const, requestedAt: "2026-12-20T00:00:00.000Z", summary: "Old plan" };
    // No tasks: resumes from "start", so the debate runs again and opens a new gate.
    const { engine, store } = await restartWith(
      persistedRun(wsDir, { status: "awaiting_plan_approval", pendingGate: gate, tasksPlan: [], startedAt: undefined }),
    );
    engine.resolveApproval({ runId: "run_resume", decision: "approve" });
    await waitFor(() => store.get("run_resume")?.pendingGate?.summary === "Plan OK", 4000, "new gate");
    expect(store.get("run_resume")?.status).toBe("awaiting_plan_approval");
    expect(store.get("run_resume")?.logs.some((l) => l.message.includes("please decide again"))).toBe(true);
    engine.cancelRun("run_resume");
  });

  it("keeps the queue paused across a restart even when the engine is built before the store loads", async () => {
    const dir = await makeTmpDir();
    const wsDir = path.join(dir, "ws");
    await mkdir(wsDir, { recursive: true });
    const storeFile = path.join(dir, "runs.json");
    const before = trackStore(new AdeRunStore(storeFile));
    await before.init();
    before.setQueueMeta({ paused: true, pausedReason: "maintenance", pausedAt: "2026-12-20T00:00:00.000Z" });
    before.upsert(persistedRun(wsDir, { status: "queued", startedAt: undefined, intake: { source: "rpc", priority: 5, queuedAt: "2026-12-20T00:00:00.000Z" } }));
    await before.flush();

    const store = trackStore(new AdeRunStore(storeFile));
    const fake = makeFakePaseo({ wsDir });
    const engine = new AdeDebateEngine({ paseo: fake.paseo as never, store, settings: settingsWith() as never, notifications: notifications as never });
    engines.push(engine);
    await store.init();
    await engine.start();
    expect(engine.getQueueState()).toMatchObject({ paused: true, pausedReason: "maintenance", waitingRunIds: ["run_resume"] });
    await new Promise((r) => setTimeout(r, 50));
    expect(store.get("run_resume")?.status).toBe("queued");
  });

  it("a disposed engine does not resume runs even if start() was in flight", async () => {
    const dir = await makeTmpDir();
    const wsDir = path.join(dir, "ws");
    await mkdir(wsDir, { recursive: true });
    const { engine, store, turns } = await restartWith(persistedRun(wsDir, { status: "debating" }));
    const starting = engine.start();
    engine.dispose();
    await starting;
    await new Promise((r) => setTimeout(r, 50));
    expect(turns).toHaveLength(0);
    expect(store.get("run_resume")?.status).toBe("debating");
  });

  it("stopping the plugin leaves runs resumable instead of canceling them", async () => {
    const { engine, store, wsDir } = await setup();
    const run = await engine.startRun({
      goal: "Survive restart",
      targets: [target(wsDir)],
      knowledgePaths: [],
      referenceUrls: [],
      configOverrides: { requirePlanApproval: true, approvalTimeoutMinutes: 0, requireFinalApproval: false, maxReviewCycles: 0 },
    });
    await waitFor(() => store.get(run.id)?.status === "awaiting_plan_approval", 3000, "gate");
    engine.dispose();
    await new Promise((r) => setTimeout(r, 30));
    expect(store.get(run.id)?.status).toBe("awaiting_plan_approval");
    expect(store.get(run.id)?.pendingGate).not.toBeNull();
  });
});

describe("intake", () => {
  it("submitJob resolves the project by path, applies the gate policy, defers the worktree, and dedupes", async () => {
    const dir = await makeTmpDir();
    const projectRoot = path.join(dir, "repo");
    await mkdir(path.join(projectRoot, "pkg"), { recursive: true });
    const { engine, store, createdWorkspaces } = await setup({
      settings: { maxActiveRuns: 1 },
      execDelayMs: 50,
      projects: [
        { projectId: "prj_outer", projectDisplayName: "outer", projectRootPath: dir, projectKind: "directory" },
        { projectId: "prj_repo", projectDisplayName: "repo", projectRootPath: projectRoot, projectKind: "git" },
      ],
    });
    // Occupy the only slot so the job stays queued.
    const blocker = await engine.startRun({ goal: "Blocker", targets: [target(projectRoot)], knowledgePaths: [], referenceUrls: [], configOverrides: noGates });
    await waitFor(() => store.get(blocker.id)?.status !== "queued", 3000, "blocker started");

    const { run, deduplicated } = await engine.submitJob({
      goal: "Add a health endpoint",
      projectPath: path.join(projectRoot, "pkg"),
      priority: 7,
      knowledgePaths: [],
      referenceUrls: [],
      submittedBy: "tester",
      dedupeKey: "job-1",
      source: "rpc",
    });
    expect(deduplicated).toBe(false);
    expect(run.status).toBe("queued");
    expect(run.intake).toMatchObject({ source: "rpc", priority: 7, gatePolicy: "review_plan", submittedBy: "tester" });
    expect(run.config).toMatchObject({ requirePlanApproval: true, approvalTimeoutMinutes: 0, finalAutoApproveIfGreen: true });
    expect(run.targets[0]).toMatchObject({ workspaceId: "proj:prj_repo", cwd: projectRoot });
    expect(createdWorkspaces).toHaveLength(0);

    const again = await engine.submitJob({ goal: "Add a health endpoint", projectPath: projectRoot, knowledgePaths: [], referenceUrls: [], dedupeKey: "job-1", source: "rpc" });
    expect(again).toMatchObject({ deduplicated: true, run: { id: run.id } });

    // Once it gets the slot the worktree workspace is created and replaces the placeholder.
    await waitFor(() => store.get(run.id)?.status === "awaiting_plan_approval", 4000, "job at plan gate");
    expect(createdWorkspaces).toHaveLength(1);
    expect(createdWorkspaces[0]).toMatchObject({ source: { kind: "worktree", projectId: "prj_repo", action: "branch-off" } });
    const started = store.get(run.id)!;
    expect(started.targets[0]!.workspaceId).toBe("wks_created_1");
    expect(started.createdWorkspaceIds).toEqual(["wks_created_1"]);
    expect(started.deferredProjects).toBeUndefined();
    engine.cancelRun(run.id);

    await expect(
      engine.submitJob({ goal: "x", projectPath: "/definitely/not/a/project", knowledgePaths: [], referenceUrls: [], source: "rpc" }),
    ).rejects.toThrow(/No Paseo project contains/);
  });

  it("parses inbox markdown and validates fields", () => {
    expect(parseInboxMarkdown("---\ntitle: T\npriority: 3 # comment\n---\nBody text")).toEqual({
      meta: { title: "T", priority: "3" },
      body: "Body text",
    });
    const job = inboxJobFromText("---\ngate: full_auto\nproject: pkg\nurls: https://a.dev, nope\nby: alice\n---\nDo it", "/r/.ade/inbox/a.md", "/r", 1000);
    expect(job).toMatchObject({ gatePolicy: "full_auto", projectPath: "/r/pkg", referenceUrls: ["https://a.dev"], submittedBy: "alice", goal: "Do it" });
    expect(() => inboxJobFromText("---\npriority: 12\n---\nx", "/r/a.md", "/r", 1)).toThrow(/priority/);
    expect(() => inboxJobFromText("---\ngate: yolo\n---\nx", "/r/a.md", "/r", 1)).toThrow(/gate/);
    expect(() => inboxJobFromText("---\nproject: ../other\n---\nx", "/r/a.md", "/r", 1)).toThrow(/inside/);
    expect(() => inboxJobFromText("---\ntitle: only\n---\n", "/r/a.md", "/r", 1)).toThrow(/no goal/);
  });

  it("polls project inbox folders, queues jobs, and moves files to processed/ or failed/", async () => {
    const dir = await makeTmpDir();
    const projectRoot = path.join(dir, "repo");
    const inbox = path.join(projectRoot, ".ade", "inbox");
    await mkdir(inbox, { recursive: true });
    const old = new Date(Date.now() - 60_000);
    await writeFile(path.join(inbox, "good.md"), "---\ntitle: From inbox\npriority: 8\ngate: manual\n---\nWrite docs", "utf8");
    await writeFile(path.join(inbox, "bad.md"), "---\ngate: nope\n---\nx", "utf8");
    await utimes(path.join(inbox, "good.md"), old, old);
    await utimes(path.join(inbox, "bad.md"), old, old);

    const { engine, store } = await setup({
      settings: { maxActiveRuns: 1 },
      projects: [{ projectId: "prj_repo", projectDisplayName: "repo", projectRootPath: projectRoot, projectKind: "directory" }],
    });
    const res = await engine.pollInboxOnce();
    expect(res.queued).toHaveLength(1);
    expect(res.failed).toEqual([path.join(inbox, "bad.md")]);

    const run = store.get(res.queued[0]!)!;
    expect(run.title).toBe("From inbox");
    expect(run.intake).toMatchObject({ source: "inbox_folder", priority: 8, gatePolicy: "manual" });
    expect(run.intake?.inboxFile).toContain(path.join(".ade", "inbox", "processed"));

    expect((await readdir(inbox)).filter((f) => f.endsWith(".md"))).toEqual([]);
    const failed = await readdir(path.join(inbox, "failed"));
    expect(await readFile(path.join(inbox, "failed", failed[0]!), "utf8")).toMatch(/not queued: row 1: gate must be one of/);

    // The result file is written next to the processed file when the run finishes.
    engine.cancelRun(run.id);
    await waitFor(() => store.get(run.id)?.status === "canceled", 3000, "canceled");
    const resultFile = `${store.get(run.id)!.intake!.inboxFile}.result.json`;
    let result: unknown = null;
    for (let i = 0; i < 100 && !result; i++) {
      result = await readFile(resultFile, "utf8").then(JSON.parse, () => null);
      if (!result) await new Promise((r) => setTimeout(r, 20));
    }
    expect(result).toMatchObject({ runs: [{ runId: run.id, status: "canceled" }] });
  });

  it("picks up JSON and CSV job files with several jobs; one bad row rejects the whole file", async () => {
    const dir = await makeTmpDir();
    const projectRoot = path.join(dir, "repo");
    const { engine, store } = await setup({
      settings: { maxActiveRuns: 1 },
      projects: [{ projectId: "prj_repo", projectDisplayName: "repo", projectRootPath: projectRoot, projectKind: "directory" }],
    });
    engine.setQueuePaused(true);
    const inbox = path.join(projectRoot, ".ade", "inbox");
    await mkdir(inbox, { recursive: true });
    const old = new Date(Date.now() - 10_000);
    const files: Record<string, string> = {
      "a.json": JSON.stringify([{ title: "fix: Crash", goal: "Fix the crash", priority: 7 }, { title: "Docs", type: "docs", goal: "Write docs" }]),
      "b.csv": "title;type;goal\nCleanup;chore;Remove dead code\n",
      "c.csv": "title,priority,goal\nOk,5,fine\nBad,99,nope\n",
    };
    for (const [name, body] of Object.entries(files)) {
      await writeFile(path.join(inbox, name), body, "utf8");
      await utimes(path.join(inbox, name), old, old);
    }
    const { queued, failed } = await engine.pollInboxOnce();
    expect(queued).toHaveLength(3);
    expect(failed).toEqual([path.join(inbox, "c.csv")]);
    const runs = queued.map((id) => store.get(id)!);
    expect(runs.map((r) => [r.title, r.intake?.commitType, r.intake?.priority, r.intake?.source])).toEqual([
      ["Crash", "fix", 7, "inbox_folder"],
      ["Docs", "docs", 5, "inbox_folder"],
      ["Cleanup", "chore", 5, "inbox_folder"],
    ]);
    const processed = await readdir(path.join(inbox, "processed"));
    expect(processed.filter((f) => f.endsWith(".json") || f.endsWith(".csv"))).toHaveLength(2);
    expect(processed.some((f) => f.endsWith(".ade.txt"))).toBe(true);
    // The JSON file stays valid JSON after the move (the note is a side file).
    const movedJson = processed.find((f) => f.endsWith("-a.json"))!;
    expect(() => JSON.parse(readFileSync(path.join(inbox, "processed", movedJson), "utf8"))).not.toThrow();
    const failedFiles = await readdir(path.join(inbox, "failed"));
    const note = failedFiles.find((f) => f.endsWith(".ade.txt"))!;
    expect(await readFile(path.join(inbox, "failed", note), "utf8")).toMatch(/row 3: priority must be/);
    for (const id of queued) engine.cancelRun(id);
  });
});

describe("job dependencies (ordered linked jobs)", () => {
  const depProjects = (root: string) => [
    { projectId: "prj_dep", projectDisplayName: "dep", projectRootPath: root, projectKind: "directory" as const },
  ];

  /** Write a finished run into the store's archive folder before the store loads it. */
  async function seedArchivedRun(storeFile: string, run: AdeRun) {
    const archiveDir = path.join(runsDirFor(storeFile), "archive");
    await mkdir(archiveDir, { recursive: true });
    await writeFile(path.join(archiveDir, `${run.id}.json`), JSON.stringify(run), "utf8");
  }

  it("resolveJobDependencies resolves run ids, external ids and dedupe keys; rejects unknown, ambiguous and cyclic", async () => {
    const dir = await makeTmpDir();
    const wsDir = path.join(dir, "ws");
    await mkdir(wsDir, { recursive: true });
    const store = trackStore(new AdeRunStore(path.join(dir, "runs.json")));
    await store.init();
    const intake = (extra: Record<string, unknown> = {}) => ({
      source: "rpc" as const,
      priority: 5,
      queuedAt: "2026-12-20T00:00:00.000Z",
      ...extra,
    });
    store.upsert(persistedRun(wsDir, { id: "run_a", status: "queued", intake: intake({ dedupeKey: "job:k:a", externalUrl: "T-1" }) }));
    store.upsert(persistedRun(wsDir, { id: "run_b", status: "completed", intake: intake({ externalUrl: "T-9" }) }));

    const res = await resolveJobDependencies(
      [{ dependsOn: ["run_a", "T-9", "job:k:a"], label: "row 1" }],
      store,
    );
    expect(res[0]).toEqual({ runIds: ["run_a", "run_b"], rowDeps: [] });

    await expect(resolveJobDependencies([{ dependsOn: ["nope"], label: "row 1" }], store)).rejects.toThrow(
      /row 1: unknown dependency "nope"/,
    );

    store.upsert(persistedRun(wsDir, { id: "run_c", status: "queued", intake: intake({ dedupeKey: "job:k:c", externalUrl: "T-1" }) }));
    await expect(resolveJobDependencies([{ dependsOn: ["T-1"], label: "row 1" }], store)).rejects.toThrow(
      /several unfinished runs/,
    );

    await expect(
      resolveJobDependencies(
        [
          { externalId: "x", dependsOn: ["y"], label: "row 1" },
          { externalId: "y", dependsOn: ["x"], label: "row 2" },
        ],
        store,
      ),
    ).rejects.toThrow(/dependency cycle/);
    await expect(
      resolveJobDependencies([{ externalId: "self", dependsOn: ["self"], label: "row 1" }], store),
    ).rejects.toThrow(/dependency cycle/);

    const seq = await resolveJobDependencies([{}, {}, {}], store, { sequential: true });
    expect(seq.map((r) => r.rowDeps)).toEqual([[], [0], [1]]);
  });

  it("submitJob and submitJobs resolve dependsOn into intake.dependsOnRunIds", async () => {
    const dir = await makeTmpDir();
    const root = path.join(dir, "repo");
    await mkdir(root, { recursive: true });
    const { engine, store } = await setup({ settings: { maxActiveRuns: 6 }, projects: depProjects(root) });
    engine.setQueuePaused(true);

    const a = await engine.submitJob({
      goal: "Job A",
      projectPath: root,
      knowledgePaths: [],
      referenceUrls: [],
      dedupeKey: "k-a",
      externalUrl: "T-1",
      source: "rpc",
    });
    const b = await engine.submitJob({
      goal: "Job B",
      projectPath: root,
      knowledgePaths: [],
      referenceUrls: [],
      dependsOn: [a.run.id, "T-1", "k-a"],
      source: "rpc",
    });
    expect(store.get(b.run.id)?.intake?.dependsOnRunIds).toEqual([a.run.id]);

    // A reference to a finished run's external id resolves to that (already satisfied) run.
    const done = await engine.submitJob({
      goal: "Done earlier",
      projectPath: root,
      knowledgePaths: [],
      referenceUrls: [],
      gatePolicy: "full_auto",
      configOverrides: { maxReviewCycles: 0 },
      externalUrl: "T-9",
      source: "ui",
    });
    engine.setQueuePaused(false);
    await waitFor(() => store.get(done.run.id)?.status === "completed", 5000, "done completed");
    engine.setQueuePaused(true);
    const c = await engine.submitJob({
      goal: "Job C",
      projectPath: root,
      knowledgePaths: [],
      referenceUrls: [],
      dependsOn: ["T-9"],
      source: "rpc",
    });
    expect(store.get(c.run.id)?.intake?.dependsOnRunIds).toEqual([done.run.id]);

    // Unknown references reject the submission and queue nothing.
    const before = store.listUnfinished().length;
    await expect(
      engine.submitJob({
        goal: "Job X",
        projectPath: root,
        knowledgePaths: [],
        referenceUrls: [],
        dependsOn: ["missing-ref"],
        source: "rpc",
      }),
    ).rejects.toThrow(/unknown dependency "missing-ref"/);
    expect(store.listUnfinished()).toHaveLength(before);
  });

  it("importJobs: in-file ids, forward references and sequential chains; a cycle rejects the file", async () => {
    const dir = await makeTmpDir();
    const root = path.join(dir, "repo");
    await mkdir(root, { recursive: true });
    const { engine, store } = await setup({ settings: { maxActiveRuns: 6 }, projects: depProjects(root) });
    engine.setQueuePaused(true);

    const content = JSON.stringify([
      { title: "One", id: "j1", goal: "g1" },
      { title: "Two", id: "j2", goal: "g2", dependsOn: ["j1"] },
      { title: "Three", id: "j3", goal: "g3" },
    ]);
    const { runs } = await engine.importJobs({ content, projectPath: root, sequential: true });
    expect(runs).toHaveLength(3);
    expect(store.get(runs[1]!.id)?.intake?.dependsOnRunIds).toEqual([runs[0]!.id]);
    expect(store.get(runs[2]!.id)?.intake?.dependsOnRunIds).toEqual([runs[1]!.id]);

    // A forward reference to a later row's id still resolves (created in dependency order).
    const fwd = await engine.importJobs({
      content: JSON.stringify([
        { title: "F", id: "f", goal: "g", dependsOn: ["z"] },
        { title: "Z", id: "z", goal: "g" },
      ]),
      projectPath: root,
    });
    expect(store.get(fwd.runs[0]!.id)?.intake?.dependsOnRunIds).toEqual([fwd.runs[1]!.id]);

    const before = store.listUnfinished().length;
    await expect(
      engine.importJobs({
        content: JSON.stringify([
          { title: "A", id: "a", goal: "g", dependsOn: ["b"] },
          { title: "B", id: "b", goal: "g", dependsOn: ["a"] },
        ]),
        projectPath: root,
      }),
    ).rejects.toThrow(/dependency cycle/);
    await expect(
      engine.importJobs({
        content: JSON.stringify([{ title: "B", goal: "g", dependsOn: ["missing"] }]),
        projectPath: root,
      }),
    ).rejects.toThrow(/unknown dependency "missing"/);
    expect(store.listUnfinished()).toHaveLength(before);
  });

  it("inbox files: dependsOn links rows of one file; an unresolvable reference moves the file to failed/", async () => {
    const dir = await makeTmpDir();
    const projectRoot = path.join(dir, "repo");
    const inbox = path.join(projectRoot, ".ade", "inbox");
    await mkdir(inbox, { recursive: true });
    const old = new Date(Date.now() - 60_000);
    await writeFile(
      path.join(inbox, "good.json"),
      JSON.stringify([
        { title: "First", goal: "g1", id: "i1" },
        { title: "Second", goal: "g2", id: "i2", dependsOn: ["i1"] },
      ]),
      "utf8",
    );
    await writeFile(path.join(inbox, "bad.json"), JSON.stringify([{ title: "Bad", goal: "g", dependsOn: ["nope"] }]), "utf8");
    for (const name of ["good.json", "bad.json"]) await utimes(path.join(inbox, name), old, old);

    const { engine, store } = await setup({
      settings: { maxActiveRuns: 6 },
      projects: depProjects(projectRoot),
    });
    engine.setQueuePaused(true);
    const res = await engine.pollInboxOnce();
    expect(res.queued).toHaveLength(2);
    expect(res.failed).toEqual([path.join(inbox, "bad.json")]);
    const runs = res.queued.map((id) => store.get(id)!);
    expect(store.get(runs[1]!.id)?.intake?.dependsOnRunIds).toEqual([runs[0]!.id]);
    const failedNote = await readdir(path.join(inbox, "failed"));
    expect(await readFile(path.join(inbox, "failed", failedNote.find((f) => f.endsWith(".ade.txt"))!), "utf8")).toMatch(
      /unknown dependency "nope"/,
    );
  });

  it("a dependent holds no slot and starts only after its predecessor's delivery settles", async () => {
    const dir = await makeTmpDir();
    const root = path.join(dir, "repo");
    await mkdir(root, { recursive: true });
    const { engine, store } = await setup({ settings: { maxActiveRuns: 6 }, projects: depProjects(root) });

    const a = await engine.submitJob({
      goal: "Job A",
      projectPath: root,
      knowledgePaths: [],
      referenceUrls: [],
      gatePolicy: "full_auto",
      source: "ui",
    });
    const b = await engine.submitJob({
      goal: "Job B",
      projectPath: root,
      knowledgePaths: [],
      referenceUrls: [],
      dependsOn: [a.run.id],
      gatePolicy: "full_auto",
      source: "ui",
    });

    // B parks on its dependency without taking a scheduler slot, even though slots are free.
    const parked = await waitFor(() => {
      const r = store.get(b.run.id);
      return r?.dependencyWait?.runIds.includes(a.run.id) ? r : null;
    }, 5000);
    expect(parked.status).toBe("queued");
    expect(engine.getQueueState().activeRunIds).not.toContain(b.run.id);
    expect(engine.getQueueState().waitingOnDependencyRunIds).toEqual([{ runId: b.run.id, waitingOnRunIds: [a.run.id] }]);

    const doneA = await waitFor(() => {
      const r = store.get(a.run.id);
      return r?.status === "completed" && r.deliverySettledAt ? r : null;
    }, 8000);
    const doneB = await waitFor(() => {
      const r = store.get(b.run.id);
      return r?.status === "completed" ? r : null;
    }, 8000);
    expect(Date.parse(doneB.startedAt!)).toBeGreaterThanOrEqual(Date.parse(doneA.deliverySettledAt!));
    expect(store.get(b.run.id)!.dependencyWait).toBeUndefined();
  });

  it("canceling a predecessor cascades to its dependents, transitively", async () => {
    const dir = await makeTmpDir();
    const root = path.join(dir, "repo");
    await mkdir(root, { recursive: true });
    const { engine, store } = await setup({ settings: { maxActiveRuns: 6 }, projects: depProjects(root) });
    engine.setQueuePaused(true); // keep every run queued so the cancel hits parked dependents

    const a = await engine.submitJob({ goal: "A", projectPath: root, knowledgePaths: [], referenceUrls: [], source: "ui" });
    const b = await engine.submitJob({
      goal: "B",
      projectPath: root,
      knowledgePaths: [],
      referenceUrls: [],
      dependsOn: [a.run.id],
      source: "ui",
    });
    const c = await engine.submitJob({
      goal: "C",
      projectPath: root,
      knowledgePaths: [],
      referenceUrls: [],
      dependsOn: [b.run.id],
      source: "ui",
    });

    engine.cancelRun(a.run.id);
    await waitFor(
      () =>
        ["canceled", "failed", "completed"].includes(store.get(b.run.id)?.status ?? "") &&
        ["canceled", "failed", "completed"].includes(store.get(c.run.id)?.status ?? "")
          ? true
          : null,
      5000,
      "cascade",
    );
    expect(store.get(a.run.id)!.status).toBe("canceled");
    expect(store.get(b.run.id)).toMatchObject({ status: "canceled" });
    expect(store.get(b.run.id)!.error).toMatch(/dependency .* canceled/);
    expect(store.get(c.run.id)).toMatchObject({ status: "canceled" });
    expect(store.get(c.run.id)!.error).toMatch(/dependency .* canceled/);
  });

  it("a dependent is canceled when its predecessor failed or no longer exists", async () => {
    const dir = await makeTmpDir();
    const root = path.join(dir, "repo");
    await mkdir(root, { recursive: true });
    const { engine, store } = await setup({ settings: { maxActiveRuns: 6 }, projects: depProjects(root) });

    const intake = (dependsOnRunIds: string[]) => ({
      source: "rpc" as const,
      priority: 5,
      queuedAt: "2026-12-20T00:00:00.000Z",
      dependsOnRunIds,
    });
    store.upsert(persistedRun(root, { id: "run_dead", title: "Dead predecessor", status: "failed", error: "boom" }));
    store.upsert(persistedRun(root, { id: "run_dep_failed", status: "queued", intake: intake(["run_dead"]) }));
    store.upsert(persistedRun(root, { id: "run_dep_ghost", status: "queued", intake: intake(["run_ghost"]) }));

    expect(engine.resumeRun("run_dep_failed")).toBe(true);
    expect(engine.resumeRun("run_dep_ghost")).toBe(true);
    const failed = await waitFor(() => (store.get("run_dep_failed")?.status === "canceled" ? store.get("run_dep_failed") : null), 5000);
    expect(failed.error).toMatch(/dependency "Dead predecessor" failed/);
    const ghost = await waitFor(() => (store.get("run_dep_ghost")?.status === "canceled" ? store.get("run_dep_ghost") : null), 5000);
    expect(ghost.error).toMatch(/dependency "run_ghost" missing/);
  });

  it("a dependent waits while its predecessor's delivery is unsettled (crash before delivery), then proceeds", async () => {
    const dir = await makeTmpDir();
    const root = path.join(dir, "repo");
    await mkdir(root, { recursive: true });
    // Hold every git call open: the predecessor's delivery stays in flight, so it remains
    // completed-but-unsettled for as long as the test needs. The dependent's own wait is what
    // drives settleDelivery here (no engine.start(), so no boot sweep).
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const gitCalls: string[] = [];
    const execFake: ExecFn = async (cmd, args) => {
      if (cmd === "git") {
        gitCalls.push(args.join(" "));
        await gate;
      }
      return { stdout: "", stderr: "" };
    };
    const { engine, store } = await setup({
      settings: { maxActiveRuns: 6, deliveryMode: "commit" },
      projects: depProjects(root),
      exec: execFake,
    });

    const now = "2026-12-20T00:00:00.000Z";
    store.upsert(
      persistedRun(root, {
        id: "run_pred",
        status: "completed",
        createdWorkspaceIds: ["wks_full"],
        targets: [{ workspaceId: "wks_full", cwd: root, name: "app", projectName: "app", isGit: true, targetRole: "full" }],
        executions: [
          { taskId: "t1", title: "T", description: "T", targetCwd: root, isWorktree: false, status: "completed", reviewCycles: 0, updatedAt: now },
        ],
        intake: { source: "rpc", priority: 5, queuedAt: now },
      }),
    );
    store.upsert(
      persistedRun(root, {
        id: "run_waiter",
        status: "queued",
        intake: { source: "rpc", priority: 5, queuedAt: now, dependsOnRunIds: ["run_pred"] },
      }),
    );
    expect(engine.resumeRun("run_waiter")).toBe(true);

    // Completed but unsettled is NOT a failure: the dependent parks, it is not canceled.
    const parked = await waitFor(() => {
      const r = store.get("run_waiter");
      return r?.dependencyWait ? r : null;
    }, 5000);
    expect(parked.dependencyWait?.runIds).toEqual(["run_pred"]);
    await new Promise((r) => setTimeout(r, 150));
    expect(store.get("run_waiter")!.status).toBe("queued");
    expect(store.get("run_pred")!.deliverySettledAt).toBeUndefined();

    // The lazy settle retry is already in flight (single-flight): releasing git lets it finish,
    // stamp the predecessor and wake the dependent.
    release();
    await waitFor(() => (store.get("run_pred")?.deliverySettledAt ? store.get("run_pred") : null), 5000);
    // The dependent triggered the settle itself: the delivery's git calls ran.
    expect(gitCalls.some((c) => c.includes("rev-parse"))).toBe(true);
    await waitFor(() => {
      const r = store.get("run_waiter");
      return r && !r.dependencyWait ? r : null;
    }, 5000);
    expect(store.get("run_waiter")!.status).not.toBe("canceled");
    engine.cancelRun("run_waiter");
  });

  it("a dependent on an archived completed run proceeds; on an archived failed run it is canceled", async () => {
    const dir = await makeTmpDir();
    const root = path.join(dir, "repo");
    await mkdir(root, { recursive: true });
    const storeFile = path.join(dir, "runs.json");
    const intake = (dependsOnRunIds: string[]) => ({
      source: "rpc" as const,
      priority: 5,
      queuedAt: "2026-12-20T00:00:00.000Z",
      dependsOnRunIds,
    });
    // The completed one deliberately has no deliverySettledAt: an archived run can never be
    // settled again, so archived completed must count as satisfied on its own.
    await seedArchivedRun(storeFile, persistedRun(root, { id: "run_old_ok", title: "Old completed", status: "completed" }));
    await seedArchivedRun(storeFile, persistedRun(root, { id: "run_old_bad", title: "Old failed", status: "failed" }));
    const { engine, store } = await setup({ settings: { maxActiveRuns: 6 }, projects: depProjects(root), storeFile });
    expect(store.get("run_old_ok")).toBeNull();
    expect(await store.getArchived("run_old_ok")).toMatchObject({ status: "completed" });

    store.upsert(persistedRun(root, { id: "run_dep_ok", status: "queued", intake: intake(["run_old_ok"]) }));
    store.upsert(persistedRun(root, { id: "run_dep_bad", status: "queued", intake: intake(["run_old_bad"]) }));
    expect(engine.resumeRun("run_dep_ok")).toBe(true);
    expect(engine.resumeRun("run_dep_bad")).toBe(true);

    const bad = await waitFor(() => (store.get("run_dep_bad")?.status === "canceled" ? store.get("run_dep_bad") : null), 5000);
    expect(bad.error).toMatch(/dependency "Old failed" failed/);
    const ok = await waitFor(() => {
      const r = store.get("run_dep_ok");
      return r && r.status !== "queued" && !r.dependencyWait ? r : null;
    }, 8000);
    expect(ok.status).not.toBe("canceled");
  });

  it("queue state stops listing an archived completed predecessor as a wait", async () => {
    const dir = await makeTmpDir();
    const root = path.join(dir, "repo");
    await mkdir(root, { recursive: true });
    const storeFile = path.join(dir, "runs.json");
    await seedArchivedRun(storeFile, persistedRun(root, { id: "run_old_ok", title: "Old completed", status: "completed" }));
    const { engine, store } = await setup({ settings: { maxActiveRuns: 6 }, projects: depProjects(root), storeFile });
    store.upsert(
      persistedRun(root, {
        id: "run_dep_ok",
        status: "queued",
        intake: { source: "rpc", priority: 5, queuedAt: "2026-12-20T00:00:00.000Z", dependsOnRunIds: ["run_old_ok"] },
      }),
    );

    // The archive cache starts cold (the dep may be listed once); the display probe warms it
    // and the satisfied archived run drops out of waitingOnDependencyRunIds.
    await waitFor(
      () => (engine.getQueueState().waitingOnDependencyRunIds.some((w) => w.runId === "run_dep_ok") ? null : true),
      5000,
    );
  });

  it("a dependency waiter re-parks after a restart and starts once the predecessor settles", async () => {
    const dir = await makeTmpDir();
    const root = path.join(dir, "repo");
    await mkdir(root, { recursive: true });
    const storeFile = path.join(dir, "runs.json");
    const now = "2026-12-20T00:00:00.000Z";
    const noGates = {
      maxDebateRounds: 2,
      maxReviewCycles: 0,
      requirePlanApproval: false,
      requireFinalApproval: false,
      approvalTimeoutMinutes: 0,
      onPlanTimeout: "auto_approve" as const,
      onFinalTimeout: "auto_approve" as const,
      autoCreateWorktree: false,
      proposerProvider: "auto",
      criticProvider: "auto",
      synthesizerProvider: "auto",
      executorProvider: "auto",
      reviewerProvider: "auto",
    };
    // Persist an unfinished predecessor and its queued dependent as a previous process left them.
    const seed = trackStore(new AdeRunStore(storeFile));
    await seed.init();
    seed.upsert(
      persistedRun(root, { id: "run_a", title: "Predecessor", status: "queued", config: noGates, intake: { source: "rpc", priority: 5, queuedAt: now } }),
    );
    seed.upsert(
      persistedRun(root, {
        id: "run_b",
        title: "Dependent",
        status: "queued",
        config: noGates,
        startedAt: undefined, // a queued run has not started; the lifecycle stamps it
        intake: { source: "rpc", priority: 5, queuedAt: now, dependsOnRunIds: ["run_a"] },
      }),
    );
    await seed.flush();

    // execDelayMs keeps the predecessor's executor turn on a real timer, so the dependent's
    // parked state is observable across macrotasks instead of draining in one microtask flush.
    const { engine, store } = await setup({ settings: { maxActiveRuns: 6 }, projects: depProjects(root), storeFile, execDelayMs: 50 });
    await engine.start();
    // The new engine re-parks the dependent instead of starting it alongside its predecessor.
    const parked = await waitFor(() => {
      const r = store.get("run_b");
      return r?.dependencyWait?.runIds.includes("run_a") ? r : null;
    }, 8000);
    expect(parked.status).toBe("queued");
    expect(engine.getQueueState().activeRunIds).not.toContain("run_b");

    const doneA = await waitFor(() => {
      const r = store.get("run_a");
      return r?.status === "completed" && r.deliverySettledAt ? r : null;
    }, 10000);
    const doneB = await waitFor(() => {
      const r = store.get("run_b");
      return r?.status === "completed" ? r : null;
    }, 10000);
    expect(Date.parse(doneB.startedAt!)).toBeGreaterThanOrEqual(Date.parse(doneA.deliverySettledAt!));
  }, 20000);

  it("an A→B→C chain never has two linked runs active at once", async () => {
    const dir = await makeTmpDir();
    const root = path.join(dir, "repo");
    await mkdir(root, { recursive: true });
    const { engine, store } = await setup({ settings: { maxActiveRuns: 6 }, projects: depProjects(root) });

    const submit = (goal: string, dependsOn?: string[]) =>
      engine.submitJob({
        goal,
        projectPath: root,
        knowledgePaths: [],
        referenceUrls: [],
        gatePolicy: "full_auto",
        source: "ui",
        ...(dependsOn ? { dependsOn } : {}),
      });
    const a = await submit("Chain A");
    const b = await submit("Chain B", [a.run.id]);
    const c = await submit("Chain C", [b.run.id]);
    const linked = new Set([a.run.id, b.run.id, c.run.id]);

    let maxActive = 0;
    const sampler = setInterval(() => {
      maxActive = Math.max(maxActive, engine.getQueueState().activeRunIds.filter((id) => linked.has(id)).length);
    }, 5);
    try {
      await waitFor(() => (store.get(c.run.id)?.status === "completed" ? store.get(c.run.id) : null), 20000, "chain done");
    } finally {
      clearInterval(sampler);
    }
    expect(maxActive).toBeLessThanOrEqual(1);
    const [ra, rb, rc] = [store.get(a.run.id)!, store.get(b.run.id)!, store.get(c.run.id)!];
    expect(Date.parse(rb.startedAt!)).toBeGreaterThanOrEqual(Date.parse(ra.deliverySettledAt!));
    expect(Date.parse(rc.startedAt!)).toBeGreaterThanOrEqual(Date.parse(rb.deliverySettledAt!));
  });

  it("a dependent holds no slot while its predecessor sits at an approval gate; an independent job starts anyway", async () => {
    const dir = await makeTmpDir();
    const root = path.join(dir, "repo");
    await mkdir(root, { recursive: true });
    const { engine, store } = await setup({ settings: { maxActiveRuns: 6 }, projects: depProjects(root) });

    const a = await engine.submitJob({ goal: "Gated A", projectPath: root, knowledgePaths: [], referenceUrls: [], gatePolicy: "manual", source: "ui" });
    const b = await engine.submitJob({
      goal: "Dependent B",
      projectPath: root,
      knowledgePaths: [],
      referenceUrls: [],
      dependsOn: [a.run.id],
      gatePolicy: "full_auto",
      source: "ui",
    });
    const c = await engine.submitJob({ goal: "Independent C", projectPath: root, knowledgePaths: [], referenceUrls: [], gatePolicy: "full_auto", source: "ui" });

    await waitFor(() => (store.get(a.run.id)?.status === "awaiting_plan_approval" ? store.get(a.run.id) : null), 8000, "A at plan gate");
    const parked = await waitFor(() => {
      const r = store.get(b.run.id);
      return r?.dependencyWait ? r : null;
    }, 5000);
    expect(parked.status).toBe("queued");
    expect(engine.getQueueState().activeRunIds).not.toContain(b.run.id);

    // With 6 slots and only a gate-held A, C runs to completion while B stays parked.
    const doneC = await waitFor(() => (store.get(c.run.id)?.status === "completed" ? store.get(c.run.id) : null), 10000);
    expect(doneC.startedAt).toBeTruthy();
    expect(store.get(a.run.id)!.status).toBe("awaiting_plan_approval");
    expect(store.get(b.run.id)!.status).toBe("queued");
    expect(engine.getQueueState().activeRunIds).not.toContain(b.run.id);
    engine.cancelRun(a.run.id); // cascades to B
  });

  const TERMINAL = new Set(["completed", "failed", "canceled"]);
  const depSatisfied = (store: AdeRunStore, id: string) => {
    const r = store.get(id);
    return !!r && r.status === "completed" && !!r.deliverySettledAt;
  };

  it("FP-1: a job is active or finished only if every predecessor is completed and settled", async () => {
    // Varied dependency shapes and slot limits over the real engine.
    const shapes: { name: string; count: number; depsOf: number[][] }[] = [
      { name: "linear", count: 4, depsOf: [[], [0], [1], [2]] },
      { name: "fork-join", count: 4, depsOf: [[], [0], [0], [1, 2]] },
      { name: "diamond", count: 5, depsOf: [[], [0], [0], [1, 2], [3]] },
    ];
    for (const limit of [1, 2, 6]) {
      for (const shape of shapes) {
        const label = `FP-1 ${shape.name} limit=${limit}`;
        const dir = await makeTmpDir();
        const root = path.join(dir, "repo");
        await mkdir(root, { recursive: true });
        const { engine, store } = await setup({ settings: { maxActiveRuns: limit }, projects: depProjects(root), execDelayMs: 10 });

        const submitted: { run: AdeRun }[] = [];
        for (let i = 0; i < shape.count; i += 1) {
          const deps = shape.depsOf[i].map((p) => submitted[p].run.id);
          submitted.push(
            await engine.submitJob({
              goal: `${label}-job${i}`,
              projectPath: root,
              knowledgePaths: [],
              referenceUrls: [],
              gatePolicy: "full_auto",
              source: "ui",
              ...(deps.length ? { dependsOn: deps } : {}),
            }),
          );
        }
        const edges = shape.depsOf
          .map((preds, i) => ({ id: submitted[i].run.id, preds: preds.map((p) => submitted[p].run.id) }))
          .filter((e) => e.preds.length > 0);

        const violations: string[] = [];
        const sampler = setInterval(() => {
          const active = new Set(engine.getQueueState().activeRunIds);
          for (const e of edges) {
            const r = store.get(e.id);
            const started = !!r?.startedAt || r?.status === "completed";
            const isActive = active.has(e.id) || (r ? ["reading_docs", "debating", "executing"].includes(r.status) : false);
            if ((started || isActive) && e.preds.some((p) => !depSatisfied(store, p))) {
              violations.push(`${e.id} status=${r?.status} while ${e.preds.filter((p) => !depSatisfied(store, p)).join(",")} unsettled`);
            }
          }
        }, 5);
        try {
          await waitFor(
            () => submitted.every((s) => TERMINAL.has(store.get(s.run.id)?.status ?? "")),
            30000,
            label,
          );
        } finally {
          clearInterval(sampler);
        }
        expect(violations, label).toEqual([]);
        for (const s of submitted) {
          const r = store.get(s.run.id)!;
          expect(r.status, `${label}: ${s.run.id}`).toBe("completed");
        }
        for (const e of edges) {
          const r = store.get(e.id)!;
          for (const p of e.preds) {
            const pr = store.get(p)!;
            expect(pr.status, `${label}: pred ${p} of ${e.id}`).toBe("completed");
            expect(Date.parse(r.startedAt!), `${label}: ${e.id} startedAt`).toBeGreaterThanOrEqual(
              Date.parse(pr.deliverySettledAt!),
            );
          }
        }
      }
    }
  }, 120000);

  it("FP-2: at most one linked job is active, for slot limits 1, 2, 6 and 8", async () => {
    for (const limit of [1, 2, 6, 8]) {
      const label = `FP-2 limit=${limit}`;
      const dir = await makeTmpDir();
      const root = path.join(dir, "repo");
      await mkdir(root, { recursive: true });
      const { engine, store } = await setup({ settings: { maxActiveRuns: limit }, projects: depProjects(root), execDelayMs: 10 });

      // A chain of four linked jobs plus one independent job that may use free slots.
      const chain: { run: AdeRun }[] = [];
      for (let i = 0; i < 4; i += 1) {
        const deps = i === 0 ? undefined : [chain[i - 1].run.id];
        chain.push(
          await engine.submitJob({
            goal: `${label}-chain${i}`,
            projectPath: root,
            knowledgePaths: [],
            referenceUrls: [],
            gatePolicy: "full_auto",
            source: "ui",
            ...(deps ? { dependsOn: deps } : {}),
          }),
        );
      }
      const independent = await engine.submitJob({
        goal: `${label}-independent`,
        projectPath: root,
        knowledgePaths: [],
        referenceUrls: [],
        gatePolicy: "full_auto",
        source: "ui",
      });
      const linked = new Set(chain.map((s) => s.run.id));

      let maxLinkedActive = 0;
      const sampler = setInterval(() => {
        maxLinkedActive = Math.max(
          maxLinkedActive,
          engine.getQueueState().activeRunIds.filter((id) => linked.has(id)).length,
        );
      }, 5);
      try {
        await waitFor(
          () => [...chain, independent].every((s) => TERMINAL.has(store.get(s.run.id)?.status ?? "")),
          30000,
          label,
        );
      } finally {
        clearInterval(sampler);
      }
      expect(maxLinkedActive, label).toBeLessThanOrEqual(1);
      for (let i = 0; i < chain.length; i += 1) {
        const r = store.get(chain[i].run.id)!;
        expect(r.status, `${label}: chain${i}`).toBe("completed");
        if (i > 0) {
          const prev = store.get(chain[i - 1].run.id)!;
          expect(Date.parse(r.startedAt!), `${label}: chain${i} startedAt`).toBeGreaterThanOrEqual(
            Date.parse(prev.deliverySettledAt!),
          );
        }
      }
      expect(store.get(independent.run.id)!.status).toBe("completed");
    }
  }, 120000);

  it("FP-3: after a cancel or failure at position k, no later linked job ever starts", async () => {
    // Cancel at each position of a four-job chain.
    for (const k of [0, 1, 2]) {
      const label = `FP-3 cancel k=${k}`;
      const dir = await makeTmpDir();
      const root = path.join(dir, "repo");
      await mkdir(root, { recursive: true });
      const { engine, store } = await setup({ settings: { maxActiveRuns: 6 }, projects: depProjects(root), execDelayMs: 60 });

      const chain: { run: AdeRun }[] = [];
      for (let i = 0; i < 4; i += 1) {
        const deps = i === 0 ? undefined : [chain[i - 1].run.id];
        chain.push(
          await engine.submitJob({
            goal: `${label}-job${i}`,
            projectPath: root,
            knowledgePaths: [],
            referenceUrls: [],
            gatePolicy: "full_auto",
            source: "ui",
            ...(deps ? { dependsOn: deps } : {}),
          }),
        );
      }
      const later = chain.slice(k + 1).map((s) => s.run.id);
      const laterStarted: string[] = [];
      const sampler = setInterval(() => {
        for (const id of later) {
          const r = store.get(id);
          if (r?.startedAt || engine.getQueueState().activeRunIds.includes(id)) laterStarted.push(id);
        }
      }, 5);

      // Cancel the k-th job while it holds a slot (its predecessors already settled).
      await waitFor(
        () => {
          const r = store.get(chain[k].run.id);
          return !!r?.startedAt || engine.getQueueState().activeRunIds.includes(chain[k].run.id);
        },
        30000,
        `${label}: job${k} active`,
      );
      engine.cancelRun(chain[k].run.id);
      try {
        await waitFor(
          () => chain.every((s) => TERMINAL.has(store.get(s.run.id)?.status ?? "")),
          20000,
          label,
        );
      } finally {
        clearInterval(sampler);
      }

      expect(laterStarted, `${label}: later jobs never held a slot`).toEqual([]);
      for (const id of later) {
        const r = store.get(id)!;
        expect(r.status, `${label}: ${id}`).toBe("canceled");
        expect(r.startedAt, `${label}: ${id} never started`).toBeUndefined();
        expect(r.error ?? "", `${label}: ${id} cancel reason`).toMatch(/dependency/i);
      }
      for (let i = 0; i < k; i += 1) {
        expect(store.get(chain[i].run.id)!.status, `${label}: job${i}`).toBe("completed");
      }
      expect(store.get(chain[k].run.id)!.status, `${label}: job${k}`).toBe("canceled");
    }

    // A real failure (executor turn throws on every attempt) cascades the same way.
    const label = "FP-3 executor failure";
    const dir = await makeTmpDir();
    const root = path.join(dir, "repo");
    await mkdir(root, { recursive: true });
    const { engine, store } = await setup({
      settings: { maxActiveRuns: 6 },
      projects: depProjects(root),
      execDelayMs: 5,
      onExec: (_title, prompt) => {
        if (prompt.includes("fp3-fail")) throw new Error("executor exploded");
        return "Executed cleanly.";
      },
    });
    const a = await engine.submitJob({ goal: "fp3-ok-a", projectPath: root, knowledgePaths: [], referenceUrls: [], gatePolicy: "full_auto", source: "ui" });
    const b = await engine.submitJob({ goal: "fp3-fail-b", projectPath: root, knowledgePaths: [], referenceUrls: [], gatePolicy: "full_auto", source: "ui", dependsOn: [a.run.id] });
    const c = await engine.submitJob({ goal: "fp3-ok-c", projectPath: root, knowledgePaths: [], referenceUrls: [], gatePolicy: "full_auto", source: "ui", dependsOn: [b.run.id] });

    await waitFor(() => store.get(b.run.id)?.status === "failed", 40000, `${label}: b failed`);
    await waitFor(() => TERMINAL.has(store.get(c.run.id)?.status ?? ""), 15000, `${label}: c terminal`);
    const rc = store.get(c.run.id)!;
    expect(rc.status).toBe("canceled");
    expect(rc.startedAt).toBeUndefined();
    expect(rc.error ?? "").toMatch(/dependency/i);
    expect(store.get(a.run.id)!.status).toBe("completed");
  }, 120000);
});

describe("agent intake tools", () => {
  it("attaches ade_submit_job/ade_job_status to ordinary interactive agents, not history or ADE agents", async () => {
    const dir = await makeTmpDir();
    const store = trackStore(new AdeRunStore(path.join(dir, "runs.json")));
    await store.init();
    const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();
    const server = {
      addHook(name: string, handler: (payload: unknown, ctx: unknown) => Promise<unknown>) {
        hooks.set(name, handler);
        return () => {};
      },
    };
    const seen: unknown[] = [];
    const submitted: unknown[] = [];
    const imported: unknown[] = [];
    registerAdeHooks(server as never, {
      store,
      settings: settingsWith() as never,
      intake: {
        onPaseo: (p) => seen.push(p),
        submitJob: async (input) => {
          submitted.push(input);
          const run = persistedRun("/w", { id: "run_tool", status: "queued", intake: { source: "agent_tool", priority: 5, queuedAt: "x" } });
          return { run, deduplicated: false };
        },
        importJobs: async (input) => {
          imported.push(input);
          const run = persistedRun("/w", { id: "run_imp", status: "queued", intake: { source: "file_import", priority: 5, queuedAt: "x" } });
          return { runs: [run], deduplicated: 0 };
        },
        queueState: () => ({
          paused: false,
          consecutiveFailures: 0,
          maxActiveRuns: 2,
          activeRunIds: [],
          waitingRunIds: ["run_tool"],
          waitingOnDependencyRunIds: [],
          gateRunIds: [],
          engineReady: true,
        }),
      },
    });
    expect(Array.from(hooks.keys())).toEqual(
      expect.arrayContaining(["agent.open.before", "agent.permission.before", "agent.create.after", "agent.turn.after"]),
    );

    const baseRequest = {
      purpose: "interactive",
      labels: {},
      tools: [],
      capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] },
    };
    const open = hooks.get("agent.open.before")!;
    const res = (await open({ request: baseRequest }, { paseo: "P" })) as { tools: { name: string; execute: Function }[] };
    expect(res.tools.map((t) => t.name)).toEqual(["ade_submit_job", "ade_import_jobs", "ade_job_status"]);
    expect(seen).toContain("P");

    expect(await open({ request: { ...baseRequest, purpose: "history" } }, { paseo: "P" })).toBeUndefined();
    const adeAgent = (await open({ request: { ...baseRequest, labels: { "ade/tools": "true", "ade/role": "executor", "ade/run": "r" } } }, { paseo: "P" })) as {
      tools: { name: string }[];
    };
    expect(adeAgent.tools.map((t) => t.name)).not.toContain("ade_submit_job");

    const submit = res.tools[0]!;
    const out = await submit.execute(
      { goal: "Refactor X", priority: 6 },
      { agent: { id: "agt_1", title: "Helper", cwd: "/home/u/repo" }, paseo: "P", signal: new AbortController().signal },
    );
    expect(submitted[0]).toMatchObject({ goal: "Refactor X", priority: 6, projectPath: "/home/u/repo", source: "agent_tool", submittedBy: "agent Helper" });
    expect(out.text).toContain("Queued for ADE.");
    expect(out.text).toContain("position 1 in queue");

    const typed = await submit.execute(
      { goal: "Crash on save", commitType: "bug" },
      { agent: { id: "agt_1", title: "Helper", cwd: "/home/u/repo" }, paseo: "P", signal: new AbortController().signal },
    );
    expect(typed.isError).toBeUndefined();
    expect(submitted[1]).toMatchObject({ commitType: "fix" });

    const importTool = res.tools.find((t) => t.name === "ade_import_jobs")!;
    const imp = await importTool.execute(
      { path: "backlog.csv" },
      { agent: { id: "agt_1", title: "Helper", cwd: "/home/u/repo" }, paseo: "P", signal: new AbortController().signal },
    );
    expect(imported[0]).toMatchObject({ path: "/home/u/repo/backlog.csv", submittedBy: "agent Helper" });
    expect(imp.text).toContain("Queued 1 job(s) from /home/u/repo/backlog.csv");

    const linked = await submit.execute(
      { goal: "Linked follow-up", dependsOn: ["run_prev"] },
      { agent: { id: "agt_1", title: "Helper", cwd: "/home/u/repo" }, paseo: "P", signal: new AbortController().signal },
    );
    expect(linked.isError).toBeUndefined();
    expect(submitted[2]).toMatchObject({ dependsOn: ["run_prev"] });

    await importTool.execute(
      { path: "chain.csv", sequential: true },
      { agent: { id: "agt_1", title: "Helper", cwd: "/home/u/repo" }, paseo: "P", signal: new AbortController().signal },
    );
    expect(imported[1]).toMatchObject({ path: "/home/u/repo/chain.csv", sequential: true });

    // "Waiting on" shows only while a run actually waits: a completed dependent with declared
    // deps must not look blocked, a queued one must.
    const statusTool = res.tools.find((t) => t.name === "ade_job_status")!;
    const ctx = { agent: { id: "agt_1", title: "Helper", cwd: "/home/u/repo" }, paseo: "P", signal: new AbortController().signal };
    store.upsert(persistedRun("/w", { id: "run_pred", title: "Prep work" }));
    store.upsert(
      persistedRun("/w", {
        id: "run_done_dep",
        title: "Done dependent",
        status: "completed",
        intake: { source: "rpc", priority: 5, queuedAt: "x", dependsOnRunIds: ["run_pred"] },
      }),
    );
    store.upsert(
      persistedRun("/w", {
        id: "run_queued_dep",
        title: "Queued dependent",
        status: "queued",
        intake: { source: "rpc", priority: 5, queuedAt: "x", dependsOnRunIds: ["run_pred"] },
      }),
    );
    const doneText = (await statusTool.execute({ runId: "run_done_dep" }, ctx)).text as string;
    expect(doneText).not.toContain("Waiting on");
    const queuedText = (await statusTool.execute({ runId: "run_queued_dep" }, ctx)).text as string;
    expect(queuedText).toContain("Waiting on: Prep work");
  });
});

describe("store persistence", () => {
  it("keeps the legacy file when the runs folder cannot be written, and re-queues failed writes", async () => {
    const dir = await makeTmpDir();
    const file = path.join(dir, "runs.json");
    await writeFile(file, JSON.stringify([persistedRun(dir, { status: "completed" })]), "utf8");
    await writeFile(path.join(dir, "runs"), "not a folder", "utf8"); // mkdir of the runs folder fails

    const store = trackStore(new AdeRunStore(file));
    await store.init();
    expect(store.get("run_resume")?.status).toBe("completed");
    await expect(readFile(file, "utf8")).resolves.toContain("run_resume"); // not renamed to .migrated

    // Once the folder becomes writable, the re-queued write lands.
    await rm(path.join(dir, "runs"));
    await store.flush();
    await expect(readFile(store.runFilePath("run_resume"), "utf8")).resolves.toContain("run_resume");
  });
});

describe("unattended permission replies", () => {
  it("declines plan exits and questions with an instruction to continue", () => {
    expect(unattendedPermissionReply({ kind: "plan", name: "ExitPlanMode" })).toMatch(/Do not leave plan mode/);
    expect(unattendedPermissionReply({ kind: "tool", name: "ExitPlanMode" })).toMatch(/Do not leave plan mode/);
    expect(unattendedPermissionReply({ kind: "question", name: "AskUserQuestion" })).toMatch(/No human is available/);
    expect(unattendedPermissionReply({ kind: "tool", name: "Bash" })).toBeNull();
    expect(unattendedPermissionReply({ kind: "mode", name: "switch" })).toBeNull();
  });
});

describe("quality gate delivery safety (AC-7)", () => {
  const now = "2026-12-20T00:00:00.000Z";
  const failedGate = (wsDir: string, gate: GateResult["gate"] = "deslop"): GateResult => ({
    gate,
    taskId: "t1",
    cwd: wsDir,
    status: "failed",
    attempts: 1,
    counted: [{ lint: "shallow-module", key: "x.ts" }],
    inherited: [],
    outputTail: "1 diagnostic",
    at: now,
    finished: true,
  });
  const doneExec = (wsDir: string, taskId: string): WorkspaceTaskExecution => ({
    taskId,
    title: taskId,
    description: "Do it",
    targetCwd: wsDir,
    isWorktree: false,
    status: "completed",
    reviewCycles: 0,
    lastExecutorOutput: "done",
    updatedAt: now,
  });

  it("(i) without a final gate, a failed gate means failed — no commit", async () => {
    const dir = await makeTmpDir();
    const wsDir = path.join(dir, "ws");
    await mkdir(wsDir, { recursive: true });
    const run = persistedRun(wsDir, {
      status: "executing",
      executions: [doneExec(wsDir, "t1"), doneExec(wsDir, "t2")],
      gates: [failedGate(wsDir)],
    });
    const { engine, store } = await restartWith(run, { settings: { deliveryMode: "commit" } });
    await engine.start();
    const done = await waitFor(() => {
      const r = store.get("run_resume");
      return r?.status === "failed" ? r : null;
    }, 6000, "failed");
    expect(done.error).toMatch(/quality gate/i);
    expect(done.delivery).toBeUndefined();
  });

  it("(ii) final-gate auto_approve timeout with a failed gate keeps waiting and notifies", async () => {
    const dir = await makeTmpDir();
    const wsDir = path.join(dir, "ws");
    await mkdir(wsDir, { recursive: true });
    const base = persistedRun(wsDir, {});
    const run = persistedRun(wsDir, {
      status: "awaiting_final_approval",
      pendingGate: {
        kind: "final",
        requestedAt: new Date(Date.now() - 1_000).toISOString(),
        expiresAt: new Date(Date.now()).toISOString(),
        timeoutAction: "auto_approve",
        summary: "Final",
      },
      executions: [doneExec(wsDir, "t1"), doneExec(wsDir, "t2")],
      gates: [failedGate(wsDir, "e2e")],
      config: { ...base.config, requireFinalApproval: true, approvalTimeoutMinutes: 5, onFinalTimeout: "auto_approve" },
    });
    const notesBefore = notifications.sent.length;
    const { engine, store } = await restartWith(run, { settings: { deliveryMode: "branch" } });
    await engine.start();
    // The persisted deadline fires ~1s after the gate re-opens; it must not auto-approve.
    await new Promise((r) => setTimeout(r, 2_000));
    const waiting = store.get("run_resume");
    expect(waiting?.status).toBe("awaiting_final_approval");
    expect(waiting?.pendingGate?.kind).toBe("final");
    expect(waiting?.gateHistory.some((g) => g.decision === "auto_approved")).toBe(false);
    expect(notifications.sent.slice(notesBefore).some((n) => n.title.includes("quality gate"))).toBe(true);
    // A person can still approve explicitly: that is the only way a failed gate completes.
    engine.resolveApproval({ runId: "run_resume", decision: "approve" });
    const done = await waitFor(() => {
      const r = store.get("run_resume");
      return r?.status === "completed" ? r : null;
    }, 4000, "completed");
    expect(done.gateHistory.at(-1)?.decision).toBe("approved");
  }, 10000);

  it("(iv) deliver() refuses to commit a failed gate without a person's approval", async () => {
    const dir = await makeTmpDir();
    const wsDir = path.join(dir, "ws");
    await mkdir(wsDir, { recursive: true });
    const calls: string[] = [];
    const exec: ExecFn = async (_cmd, args) => {
      calls.push(args.join(" "));
      return { stdout: "", stderr: "" };
    };
    const run = persistedRun(wsDir, {
      status: "completed",
      executions: [{ ...doneExec(wsDir, "t1"), isWorktree: true, executionCwd: wsDir }],
      gates: [failedGate(wsDir)],
      gateHistory: [],
    });
    const { engine, store } = await restartWith(run, { settings: { deliveryMode: "commit" }, exec });
    await engine.settleDelivery("run_resume");
    const delivery = store.get("run_resume")?.delivery ?? [];
    expect(delivery.length).toBeGreaterThan(0);
    expect(delivery.every((e) => e.skipped?.includes("quality gate"))).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("(iii) deliver() commits a failed gate that a person approved", async () => {
    const dir = await makeTmpDir();
    const wsDir = path.join(dir, "ws");
    await mkdir(wsDir, { recursive: true });
    const calls: string[] = [];
    const exec: ExecFn = async (_cmd, args) => {
      calls.push(args.join(" "));
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { stdout: "ade/task-1\n", stderr: "" };
      if (args[0] === "rev-list") return { stdout: "0\n", stderr: "" };
      return { stdout: "", stderr: "" };
    };
    const run = persistedRun(wsDir, {
      status: "completed",
      executions: [{ ...doneExec(wsDir, "t1"), isWorktree: true, executionCwd: wsDir }],
      gates: [failedGate(wsDir)],
      gateHistory: [{ kind: "final", requestedAt: now, resolvedAt: now, decision: "approved", summary: "ok" }],
    });
    const { engine, store } = await restartWith(run, { settings: { deliveryMode: "commit" }, exec });
    await engine.settleDelivery("run_resume");
    const delivery = store.get("run_resume")?.delivery ?? [];
    expect(calls.length).toBeGreaterThan(0);
    expect(delivery.every((e) => e.skipped !== "quality gate failed and no person approved the final gate")).toBe(true);
  });
});

describe("in-run task dependencies", () => {
  it("FP-7: dependents of a failed code task are skipped without an agent turn, cascading", async () => {
    const { engine, store, wsDir, turns } = await setup({
      tasks: [
        { id: "t1", title: "First step" },
        { id: "t2", title: "Second step", dependsOn: ["t1"] },
        { id: "t3", title: "Third step", dependsOn: ["t2"] },
        { id: "t4", title: "Independent step" },
      ],
      onExec: (title) => {
        if (title.includes("First step")) throw new Error("executor exploded");
        return "Executed cleanly.";
      },
    });
    const run = await engine.startRun({
      goal: "Deps",
      targets: [target(wsDir)],
      knowledgePaths: [],
      referenceUrls: [],
      configOverrides: noGates,
    });
    await waitFor(
      () => ["completed", "failed", "canceled"].includes(store.get(run.id)?.status ?? ""),
      30000,
      "run terminal",
    );
    const done = store.get(run.id)!;
    const byId = new Map(done.executions.map((e) => [e.taskId, e]));
    expect(byId.get("t1")?.status).toBe("failed");
    expect(byId.get("t2")?.status).toBe("skipped");
    expect(byId.get("t2")?.error).toMatch(/dependency t1 did not complete/);
    expect(byId.get("t3")?.status).toBe("skipped");
    expect(byId.get("t3")?.error).toMatch(/dependency t2 did not complete/);
    expect(byId.get("t4")?.status).toBe("completed");
    const execTitles = turns.filter((t) => t.title.includes("Exec")).map((t) => t.title);
    expect(execTitles.some((t) => t.includes("Second step") || t.includes("Third step"))).toBe(false);
    expect(execTitles.some((t) => t.includes("Independent step"))).toBe(true);
    expect(done.logs.some((l) => l.message.includes('Task "Second step" skipped: dependency t1 did not complete'))).toBe(true);
  }, 45000);

  it("FP-7: a cyclic plan skips the stuck tasks without starting them", async () => {
    const { engine, store, wsDir, turns } = await setup({
      tasks: [
        { id: "a", title: "Task A", dependsOn: ["b"] },
        { id: "b", title: "Task B", dependsOn: ["a"] },
        { id: "c", title: "Task C" },
      ],
    });
    const run = await engine.startRun({
      goal: "Cycle",
      targets: [target(wsDir)],
      knowledgePaths: [],
      referenceUrls: [],
      configOverrides: noGates,
    });
    await waitFor(
      () => ["completed", "failed", "canceled"].includes(store.get(run.id)?.status ?? ""),
      30000,
      "run terminal",
    );
    const done = store.get(run.id)!;
    const byId = new Map(done.executions.map((e) => [e.taskId, e]));
    expect(byId.get("a")?.status).toBe("skipped");
    expect(byId.get("a")?.error).toMatch(/dependency cycle or unmet dependency/);
    expect(byId.get("b")?.status).toBe("skipped");
    expect(byId.get("b")?.error).toMatch(/dependency cycle or unmet dependency/);
    expect(byId.get("c")?.status).toBe("completed");
    const execTitles = turns.filter((t) => t.title.includes("Exec")).map((t) => t.title);
    expect(execTitles.some((t) => t.includes("Task A") || t.includes("Task B"))).toBe(false);
    expect(execTitles.some((t) => t.includes("Task C"))).toBe(true);
  }, 45000);
});

describe("MEM-1 memory wiring", () => {
  it("persists memoryContext with the project bank, slug and project-root graph", async () => {
    const dir = await makeTmpDir();
    const projectRoot = path.join(dir, "TCI_CLM");
    const wtDir = path.join(projectRoot, ".ade-wt");
    await mkdir(path.join(projectRoot, "graphify-out"), { recursive: true });
    await writeFile(path.join(projectRoot, "graphify-out", "graph.json"), "{}", "utf8");
    await mkdir(wtDir, { recursive: true });
    await writeFile(path.join(wtDir, "README.md"), "# wt", "utf8");

    const { engine, store } = await setup({
      settings: {
        memoryEnabled: true,
        hindsightEnabled: true,
        graphifyEnabled: true,
        graphifyPathMappings: [{ hostPath: dir, serverPath: "/workspace" }],
      },
      projects: [
        {
          projectId: "prj_tci",
          projectDisplayName: "TCI",
          projectRootPath: projectRoot,
          projectKind: "git",
        },
      ],
    });
    const wtTarget: WorkspaceTargetInput = {
      workspaceId: "wks_wt",
      cwd: wtDir,
      name: "wt",
      projectName: "TCI_CLM",
      isGit: true,
      targetRole: "full",
    };
    const run = await engine.startRun({
      goal: "wire memory",
      targets: [wtTarget],
      knowledgePaths: [],
      referenceUrls: [],
      configOverrides: noGates,
    });
    const done = await waitFor(
      () => {
        const r = store.get(run.id);
        return r && (r.status === "completed" || r.status === "failed") ? r : null;
      },
      15000,
      "run finished",
    );
    expect(done.status).toBe("completed");
    expect(done.memoryContext?.bankSource).toBe("project");
    expect(done.memoryContext?.bankUrl).toBe("http://localhost:8888/mcp/tci-clm/");
    expect(done.memoryContext?.projectSlug).toBe("tci-clm");
    expect(done.memoryContext?.projectRootPath).toBe(projectRoot);
    expect(done.memoryContext?.graphPresent).toBe(true);
    expect(done.memoryContext?.graphifyProjectPath).toBe("/workspace/TCI_CLM");
    expect(
      done.logs.some((l) =>
        l.message.includes("Hindsight bank http://localhost:8888/mcp/tci-clm/ (project)"),
      ),
    ).toBe(true);
    expect(done.docsContextSummary ?? "").toContain("graphify knowledge graph — project root");
    expect(done.docsContextSummary ?? "").toContain("base branch");
  }, 30000);

  it("falls back to the shared bank when no project root is known", async () => {
    const { engine, store, wsDir } = await setup({
      settings: { memoryEnabled: true, hindsightEnabled: true, graphifyEnabled: true },
      projects: [],
    });
    const run = await engine.startRun({
      goal: "shared bank",
      targets: [target(wsDir)],
      knowledgePaths: [],
      referenceUrls: [],
      configOverrides: noGates,
    });
    const done = await waitFor(
      () => {
        const r = store.get(run.id);
        return r && (r.status === "completed" || r.status === "failed") ? r : null;
      },
      15000,
      "run finished",
    );
    expect(done.memoryContext?.bankSource).toBe("shared");
    expect(done.memoryContext?.bankUrl).toBe("http://localhost:8888/mcp/memory/");
    expect(done.memoryContext?.projectRootPath).toBeUndefined();
  }, 30000);

  it("resolves the project root from a real git worktree outside the project root", async () => {
    // Production layout: the target is a linked worktree under
    // ~/.paseo/worktrees, not inside the project checkout. With no Paseo
    // project, pref or deferred root, the git common-dir fallback must find
    // the main checkout — never the worktree directory name.
    const dir = await makeTmpDir();
    const projectRoot = path.join(dir, "TCI_CLM");
    const wtDir = path.join(dir, "paseo-worktrees", "ade-mx123");
    await mkdir(projectRoot, { recursive: true });
    await mkdir(path.join(projectRoot, "graphify-out"), { recursive: true });
    await writeFile(path.join(projectRoot, "graphify-out", "graph.json"), "{}", "utf8");
    await writeFile(path.join(projectRoot, "app.ts"), "export {};\n", "utf8");
    const git = (args: string[]) =>
      execFileSync("git", args, { cwd: projectRoot, encoding: "utf8" });
    git(["init", "-q"]);
    git(["-c", "user.email=t@t", "-c", "user.name=t", "add", "-A"]);
    git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
    await mkdir(path.dirname(wtDir), { recursive: true });
    git(["worktree", "add", "-q", wtDir, "-b", "ade/test-wt"]);

    const { engine, store } = await setup({
      settings: {
        memoryEnabled: true,
        hindsightEnabled: true,
        graphifyEnabled: true,
        deliveryMode: "branch",
        graphifyPathMappings: [{ hostPath: dir, serverPath: "/workspace" }],
      },
      projects: [],
    });
    const run = await engine.startRun({
      goal: "worktree outside root",
      targets: [
        {
          workspaceId: "wks_paseo_wt",
          cwd: wtDir,
          name: "ade-mx123",
          projectName: "TCI_CLM",
          isGit: true,
          targetRole: "full",
        },
      ],
      knowledgePaths: [],
      referenceUrls: [],
      configOverrides: noGates,
    });
    const done = await waitFor(
      () => {
        const r = store.get(run.id);
        return r && (r.status === "completed" || r.status === "failed") ? r : null;
      },
      30000,
      "run finished",
    );
    expect(done.status).toBe("completed");
    // git may report the common dir through a symlink-resolved path.
    const expectedRoot = await realpath(projectRoot);
    expect([projectRoot, expectedRoot]).toContain(done.memoryContext?.projectRootPath);
    expect(done.memoryContext?.bankSource).toBe("project");
    expect(done.memoryContext?.bankUrl).toBe("http://localhost:8888/mcp/tci-clm/");
    expect(done.memoryContext?.projectSlug).toBe("tci-clm");
    expect(done.memoryContext?.graphPresent).toBe(true);
    expect(done.memoryContext?.graphifyProjectPath).toBe("/workspace/TCI_CLM");
    expect(
      done.logs.some((l) =>
        l.message.includes("Hindsight bank http://localhost:8888/mcp/tci-clm/ (project)"),
      ),
    ).toBe(true);
  }, 60000);
});

// ---------------------------------------------------------------------------
// MEM-1 retain timing: honest accept, non-blocking after deliverySettledAt,
// at most one retain per run. Fake Streamable HTTP MCP server on an ephemeral
// port (the live-memory guard only blocks 8888/8889).
// ---------------------------------------------------------------------------

import http from "node:http";
import type { AddressInfo } from "node:net";

type FakeToolReply =
  | { kind: "json"; value: unknown }
  | { kind: "toolError"; text?: string }
  | { kind: "delay"; ms: number; then: FakeToolReply };

interface FakeMcpServer {
  url: (bank?: string) => string;
  calls: { path: string; name: string; args: Record<string, unknown> }[];
  replies: Record<string, FakeToolReply>;
  close: () => Promise<void>;
}

async function startFakeMcp(): Promise<FakeMcpServer> {
  const calls: FakeMcpServer["calls"] = [];
  const replies: Record<string, FakeToolReply> = {};
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: {
        id?: number | string | null;
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        res.writeHead(400).end();
        return;
      }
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
      if (body.method === "tools/call") {
        const name = body.params?.name ?? "";
        calls.push({ path: req.url ?? "", name, args: body.params?.arguments ?? {} });
        const respond = (r: FakeToolReply): void => {
          if (r.kind === "delay") {
            setTimeout(() => respond(r.then), r.ms);
            return;
          }
          if (r.kind === "toolError") {
            reply({ isError: true, content: [{ type: "text", text: r.text ?? "tool failed" }] });
            return;
          }
          reply({ content: [{ type: "text", text: JSON.stringify(r.value) }] });
        };
        respond(replies[name] ?? { kind: "json", value: {} });
        return;
      }
      reply({});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: (bank = "memory") => `http://127.0.0.1:${port}/mcp/${bank}/`,
    calls,
    replies,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("MEM-1 retain timing", () => {
  const fakeServers: FakeMcpServer[] = [];
  afterEach(async () => {
    await Promise.all(fakeServers.splice(0).map((s) => s.close()));
  });

  it("completed run: deliverySettledAt stamps without waiting for a slow retain; exactly one retain", async () => {
    const fake = await startFakeMcp();
    fakeServers.push(fake);
    fake.replies.recall = { kind: "json", value: { results: [] } };
    fake.replies.retain = {
      kind: "delay",
      ms: 3000,
      then: { kind: "json", value: { status: "accepted", operation_id: "op-1", message: "queued" } },
    };
    const { engine, store, wsDir } = await setup({
      settings: {
        memoryEnabled: true,
        hindsightEnabled: true,
        graphifyEnabled: false,
        hindsightUrl: fake.url("memory"),
        deliveryMode: "branch",
      },
    });
    const run = await engine.startRun({
      goal: "retain timing",
      targets: [target(wsDir)],
      knowledgePaths: [],
      referenceUrls: [],
      configOverrides: noGates,
    });
    // The retain request reached the server while the run was already settled:
    // deliverySettledAt is stamped and memoryRetain not yet recorded (reply pending).
    await waitFor(
      () =>
        fake.calls.some((c) => c.name === "retain") &&
        Boolean(store.get(run.id)?.deliverySettledAt),
      8000,
      "retain in flight after settle",
    );
    expect(store.get(run.id)?.memoryRetain).toBeUndefined();

    const done = await waitFor(
      () => {
        const r = store.get(run.id);
        return r?.memoryRetain ? r : null;
      },
      8000,
      "memoryRetain recorded",
    );
    expect(done.memoryRetain).toMatchObject({ status: "accepted", operationId: "op-1" });
    expect(
      done.logs.some((l) => l.message.includes("operation op-1") && l.message.includes("asynchronous")),
    ).toBe(true);
    const retainCalls = fake.calls.filter((c) => c.name === "retain");
    expect(retainCalls).toHaveLength(1);
    // Metadata is strings-only and carries run_id/status/project (+commit/branch when known).
    const meta = retainCalls[0]!.args.metadata as Record<string, unknown>;
    expect(meta.run_id).toBe(run.id);
    expect(meta.status).toBe("completed");
    for (const v of Object.values(meta)) expect(typeof v).toBe("string");
    expect(retainCalls[0]!.args.document_id).toBe(`ade-run:${run.id}`);

    // A second settleDelivery (or a resume hitting the same path) sends no second retain.
    await engine.settleDelivery(run.id);
    await engine.settleDelivery(run.id);
    expect(fake.calls.filter((c) => c.name === "retain")).toHaveLength(1);
  }, 30000);

  it("failed run with completed tasks retains once, without a commit", async () => {
    const fake = await startFakeMcp();
    fakeServers.push(fake);
    fake.replies.recall = { kind: "json", value: { results: [] } };
    fake.replies.retain = {
      kind: "json",
      value: { status: "accepted", operation_id: "op-fail", message: "queued" },
    };
    const { engine, store, wsDir, turns } = await setup({
      settings: {
        memoryEnabled: true,
        hindsightEnabled: true,
        graphifyEnabled: false,
        hindsightUrl: fake.url("memory"),
        deliveryMode: "branch",
      },
      tasks: [
        { id: "t1", title: "Good task" },
        { id: "t2", title: "Bad task" },
      ],
      onExec: (title) => {
        if (title.includes("Bad task")) throw new Error("executor exploded");
        return "Executed cleanly.";
      },
    });
    const run = await engine.startRun({
      goal: "partial failure",
      targets: [target(wsDir)],
      knowledgePaths: [],
      referenceUrls: [],
      configOverrides: noGates,
    });
    const done = await waitFor(
      () => {
        const r = store.get(run.id);
        return r?.status === "failed" && r.memoryRetain ? r : null;
      },
      15000,
      "failed run retained",
    );
    expect(done.status).toBe("failed");
    expect(done.memoryRetain).toMatchObject({ status: "accepted", operationId: "op-fail" });
    const retainCalls = fake.calls.filter((c) => c.name === "retain");
    expect(retainCalls).toHaveLength(1);
    const meta = retainCalls[0]!.args.metadata as Record<string, unknown>;
    expect(meta.status).toBe("failed");
    expect(meta.commit).toBeUndefined();
    expect(meta.branch).toBeUndefined();
    expect(turns.some((t) => t.title.includes("Exec"))).toBe(true);
  }, 30000);
});

// ---------------------------------------------------------------------------
// MEM-1 agent hint: the system-prompt memory hint names the resolved bank and
// only carries the Graphify project_path (with the base-branch caveat) when a
// graph was actually detected under the project root.
// ---------------------------------------------------------------------------

describe("agent memory hint", () => {
  function openHooks(store: AdeRunStore) {
    const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();
    registerAdeHooks(
      {
        addHook(name: string, handler: (payload: unknown, ctx: unknown) => Promise<unknown>) {
          hooks.set(name, handler);
          return () => {};
        },
      } as never,
      { store, settings: settingsWith() as never },
    );
    return hooks.get("agent.open.before")!;
  }

  const adeRequest = (runId: string, memory = true) => ({
    request: {
      purpose: "interactive",
      labels: {
        "ade/tools": "true",
        "ade/role": "executor",
        "ade/run": runId,
        ...(memory ? { "ade/memory": "true" } : {}),
      },
      tools: [],
      capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] },
    },
  });

  const promptText = (res: unknown): string =>
    ((res as { appendSystemPrompt?: string[] }).appendSystemPrompt ?? []).join("\n");

  it("names the run's bank and passes project_path only when a project graph exists", async () => {
    const dir = await makeTmpDir();
    const store = trackStore(new AdeRunStore(path.join(dir, "runs.json")));
    await store.init();
    const wsDir = path.join(dir, "ws");
    store.upsert(
      persistedRun(wsDir, {
        id: "run_mem_graph",
        memoryContext: {
          bankUrl: "http://localhost:8888/mcp/tci-clm/",
          bankSource: "project",
          projectSlug: "tci-clm",
          projectRootPath: "/home/u/projects/TCI_CLM",
          graphifyProjectPath: "/workspace/TCI_CLM",
          graphPresent: true,
        },
      }),
    );
    store.upsert(
      persistedRun(wsDir, {
        id: "run_mem_nograph",
        memoryContext: {
          bankUrl: "http://localhost:8888/mcp/memory/",
          bankSource: "shared",
          graphPresent: false,
        },
      }),
    );
    store.upsert(persistedRun(wsDir, { id: "run_mem_legacy" }));
    const open = openHooks(store);

    const withGraph = promptText(await open(adeRequest("run_mem_graph"), { paseo: "P" }));
    expect(withGraph).toContain("hindsight bank http://localhost:8888/mcp/tci-clm/");
    expect(withGraph).toContain('project_path="/workspace/TCI_CLM"');
    expect(withGraph).toContain("base branch");
    expect(withGraph).toContain("not this worktree");

    const noGraph = promptText(await open(adeRequest("run_mem_nograph"), { paseo: "P" }));
    expect(noGraph).toContain("hindsight bank http://localhost:8888/mcp/memory/");
    expect(noGraph).not.toContain("project_path=");
    expect(noGraph).toContain("No graphify knowledge graph is available for this project");

    const legacy = promptText(await open(adeRequest("run_mem_legacy"), { paseo: "P" }));
    expect(legacy).toContain("Memory tools are attached");
    expect(legacy).toContain("when a graphify-out graph exists");
    expect(legacy).not.toContain("project_path=");

    const noMemory = promptText(await open(adeRequest("run_mem_graph", false), { paseo: "P" }));
    expect(noMemory).not.toContain("Memory tools are attached");
    expect(noMemory).not.toContain("hindsight bank");
    expect(noMemory).not.toContain("No graphify knowledge graph is available");
  });

  it("memoryHintForRun: project_path requires both graphPresent and a mapped path", () => {
    const base = { bankUrl: "http://x/mcp/memory/", bankSource: "shared" as const, graphPresent: false };
    expect(memoryHintForRun(undefined)).toContain("when a graphify-out graph exists");
    const noGraphHint = memoryHintForRun(base);
    expect(noGraphHint).not.toContain("project_path=");
    expect(noGraphHint).toContain("No graphify knowledge graph is available for this project");
    expect(
      memoryHintForRun({ ...base, graphPresent: true, graphifyProjectPath: "/workspace/P" }),
    ).toContain('project_path="/workspace/P"');
    // Path without a detected graph, or a graph without a mapped path: unavailable note.
    for (const m of [
      { ...base, graphifyProjectPath: "/workspace/P" },
      { ...base, graphPresent: true },
      { ...base, graphPresent: true, graphifyProjectPath: "  " },
    ]) {
      const h = memoryHintForRun(m);
      expect(h).not.toContain("project_path=");
      expect(h).toContain("No graphify knowledge graph is available for this project");
    }
    expect(memoryHintForRun({ ...base, bankSource: "project", bankUrl: "http://x/mcp/tci-clm/" })).toContain(
      "http://x/mcp/tci-clm/",
    );
  });
});

describe("MEM-1 retain rejection is honest", () => {
  const fakeServers: FakeMcpServer[] = [];
  afterEach(async () => {
    await Promise.all(fakeServers.splice(0).map((s) => s.close()));
  });

  it.each([
    ["status error reply", { kind: "json", value: { status: "error", message: "schema rejected metadata" } } as FakeToolReply],
    ["tool isError reply", { kind: "toolError", text: "retain backend exploded" } as FakeToolReply],
    ["missing operation_id", { kind: "json", value: { status: "accepted" } } as FakeToolReply],
  ])("a rejected retain (%s) records memoryRetain failed, warns, and never logs success", async (_label, retainReply) => {
    const fake = await startFakeMcp();
    fakeServers.push(fake);
    fake.replies.recall = { kind: "json", value: { results: [] } };
    fake.replies.retain = retainReply;
    const { engine, store, wsDir } = await setup({
      settings: {
        memoryEnabled: true,
        hindsightEnabled: true,
        graphifyEnabled: false,
        hindsightUrl: fake.url("memory"),
        deliveryMode: "branch",
      },
    });
    const run = await engine.startRun({
      goal: "retain rejected",
      targets: [target(wsDir)],
      knowledgePaths: [],
      referenceUrls: [],
      configOverrides: noGates,
    });
    const done = await waitFor(
      () => {
        const r = store.get(run.id);
        return r?.memoryRetain ? r : null;
      },
      15000,
      "memoryRetain recorded",
    );
    expect(done.memoryRetain?.status).toBe("failed");
    expect(done.memoryRetain?.reason?.length).toBeGreaterThan(0);
    expect(done.logs.some((l) => l.message.includes("accepted the run summary"))).toBe(false);
    expect(
      done.logs.some((l) => l.level === "warn" && l.message.startsWith("Hindsight retain not accepted:")),
    ).toBe(true);
  }, 30000);
});

describe("MEM-1 recall logs, retain dedupe guard and commit metadata", () => {
  const fakeServers: FakeMcpServer[] = [];
  afterEach(async () => {
    await Promise.all(fakeServers.splice(0).map((s) => s.close()));
  });

  const memSettings = (fake: FakeMcpServer, extra: Record<string, unknown> = {}) => ({
    memoryEnabled: true,
    hindsightEnabled: true,
    graphifyEnabled: false,
    hindsightUrl: fake.url("memory"),
    deliveryMode: "branch" as const,
    ...extra,
  });

  it("recall returning 0 results logs '0 results' and never a 'Recalled' success line", async () => {
    const fake = await startFakeMcp();
    fakeServers.push(fake);
    fake.replies.recall = { kind: "json", value: { results: [] } };
    fake.replies.retain = { kind: "json", value: { status: "accepted", operation_id: "op-r" } };
    const { engine, store, wsDir } = await setup({ settings: memSettings(fake) });
    const run = await engine.startRun({
      goal: "empty recall",
      targets: [target(wsDir)],
      knowledgePaths: [],
      referenceUrls: [],
      configOverrides: noGates,
    });
    const done = await waitFor(() => {
      const r = store.get(run.id);
      return r?.status === "completed" ? r : null;
    }, 15000, "completed");
    expect(done.logs.some((l) => l.message.includes("0 results"))).toBe(true);
    expect(done.logs.some((l) => l.message.startsWith("Recalled"))).toBe(false);
  }, 30000);

  it("recall tool error logs 'Hindsight recall failed: <reason>' and the run still completes", async () => {
    const fake = await startFakeMcp();
    fakeServers.push(fake);
    fake.replies.recall = { kind: "toolError", text: "recall backend down" };
    fake.replies.retain = { kind: "json", value: { status: "accepted", operation_id: "op-r2" } };
    const { engine, store, wsDir } = await setup({ settings: memSettings(fake) });
    const run = await engine.startRun({
      goal: "recall fails",
      targets: [target(wsDir)],
      knowledgePaths: [],
      referenceUrls: [],
      configOverrides: noGates,
    });
    const done = await waitFor(() => {
      const r = store.get(run.id);
      return r?.status === "completed" ? r : null;
    }, 15000, "completed despite recall failure");
    const recallLog = done.logs.find((l) => l.message.startsWith("Hindsight recall failed:"));
    expect(recallLog?.level).toBe("warn");
    expect(recallLog?.message).toContain("recall backend down");
    expect(done.logs.some((l) => l.message.startsWith("Recalled"))).toBe(false);
  }, 30000);

  it("settleDelivery on a completed run that already has memoryRetain exercises the dedupe guard — zero retain calls", async () => {
    const fake = await startFakeMcp();
    fakeServers.push(fake);
    const wsDir = path.join(await makeTmpDir(), "ws");
    await mkdir(wsDir, { recursive: true });
    const run = persistedRun(wsDir, {
      status: "completed",
      memoryRetain: { status: "accepted", operationId: "op-prev", at: "2026-12-23T00:00:01.000Z" },
    });
    const { engine, store } = await restartWith(run, { settings: memSettings(fake) });
    await engine.settleDelivery("run_resume");
    // Give the fire-and-forget retain a beat to (not) happen.
    await new Promise((r) => setTimeout(r, 300));
    const settled = store.get("run_resume")!;
    // deliverySettledAt was absent, so settleDeliveryInner ran and DID reach
    // retainRunMemory — the memoryRetain guard stopped the second retain.
    expect(settled.deliverySettledAt).toBeTruthy();
    expect(fake.calls.filter((c) => c.name === "retain")).toHaveLength(0);
    expect(settled.memoryRetain?.operationId).toBe("op-prev");
  }, 30000);

  it("deliveryMode commit: retain metadata carries commit and branch as strings", async () => {
    const fake = await startFakeMcp();
    fakeServers.push(fake);
    fake.replies.recall = { kind: "json", value: { results: [] } };
    fake.replies.retain = { kind: "json", value: { status: "accepted", operation_id: "op-c" } };
    const dir = await makeTmpDir();
    const wsDir = path.join(dir, "ws");
    await mkdir(wsDir, { recursive: true });
    const exec: ExecFn = async (_cmd, args) => {
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { stdout: "ade/task-1\n", stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--short") return { stdout: "abc1234\n", stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "HEAD") {
        return { stdout: "abc1234def5678901234567890abcdef12345678\n", stderr: "" };
      }
      if (args[0] === "rev-list") return { stdout: "1\n", stderr: "" };
      return { stdout: "", stderr: "" }; // git status --porcelain → clean tree
    };
    const now = "2026-12-23T00:00:00.000Z";
    const run = persistedRun(wsDir, {
      status: "completed",
      executions: [
        {
          taskId: "t1",
          title: "Task",
          description: "Do it",
          targetCwd: wsDir,
          isWorktree: true,
          executionCwd: wsDir,
          status: "completed",
          reviewCycles: 0,
          lastExecutorOutput: "done",
          updatedAt: now,
        },
      ],
    });
    const { engine, store } = await restartWith(run, {
      settings: memSettings(fake, { deliveryMode: "commit" }),
      exec,
    });
    await engine.settleDelivery("run_resume");
    const done = await waitFor(() => {
      const r = store.get("run_resume");
      return r?.memoryRetain ? r : null;
    }, 8000, "memoryRetain after commit delivery");
    expect(done.memoryRetain?.status).toBe("accepted");
    const retainCall = fake.calls.find((c) => c.name === "retain")!;
    const meta = retainCall.args.metadata as Record<string, unknown>;
    expect(typeof meta.commit).toBe("string");
    expect(meta.commit).toBe("abc1234def5678901234567890abcdef12345678");
    expect(typeof meta.branch).toBe("string");
    expect(meta.branch).toBe("ade/task-1");
    expect(meta.run_id).toBe("run_resume");
    expect(meta.status).toBe("completed");
  }, 30000);
});
