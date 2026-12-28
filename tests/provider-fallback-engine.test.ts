import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdeDebateEngine } from "../server/debate-engine";
import { AdeRunStore } from "../server/store";
import contribute from "../index.server";
import { getQueueRpc, listProvidersRpc, type AdeRun, type WorkspaceTargetInput } from "../shared/contracts";
import { adeSettingsSchema, type AdeSettings } from "../shared/settings";
import { block, fakeCommands, fakeJobReply, flowsReply, stepOf } from "./support/fake-job";

const tmpDirs: string[] = [];
const engines: AdeDebateEngine[] = [];
const trackedStores: AdeRunStore[] = [];

async function makeTmpDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ade-fallback-"));
  tmpDirs.push(dir);
  return dir;
}

function trackStore(store: AdeRunStore): AdeRunStore {
  trackedStores.push(store);
  return store;
}

afterEach(async () => {
  vi.useRealTimers();
  for (const e of engines.splice(0)) e.dispose();
  await new Promise((r) => setTimeout(r, 20));
  await Promise.all(trackedStores.splice(0).map((st) => st.flush().catch(() => undefined)));
  await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function settingsWith(overrides: Partial<AdeSettings> = {}) {
  const values = adeSettingsSchema.parse({
    inboxFolderEnabled: false,
    ...overrides,
  });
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
  async send() {
    return { status: "sent" as const };
  },
};

interface ProviderSpec {
  provider: string;
  label: string;
  models: { id: string; label: string; isDefault?: boolean }[];
}

interface TurnCall {
  provider: string;
  title: string;
  prompt: string;
}

const QUOTA_TEXT = "Individual quota reached … Resets in 1m30s.";

const agree = fakeJobReply({});
const defaultTurn = async ({ title, prompt }: TurnCall) => ({ text: await agree(title, prompt) });

function makeFakePaseo(opts: {
  wsDir: string;
  providers: ProviderSpec[];
  onTurn: (call: TurnCall, callIndex: number) => { text?: string; error?: string } | Promise<{ text?: string; error?: string }>;
}) {
  const turns: TurnCall[] = [];
  const agents = new Map<string, ReturnType<typeof makeAgent>>();
  const entries = opts.providers.map((p) => ({
    provider: p.provider,
    enabled: true,
    status: "ready",
    label: p.label,
    models: p.models.map((m) => ({ provider: p.provider, id: m.id, label: m.label, isDefault: m.isDefault })),
    modes: [
      { id: "plan", label: "Plan" },
      { id: "accept-edits", label: "Accept edits" },
    ],
  }));

  function makeAgent(title: string, providerModel: string) {
    const id = `agt_${Math.random().toString(36).slice(2, 9)}`;
    const agent = {
      id,
      title,
      providerModel,
      async run(prompt: string) {
        turns.push({ provider: providerModel, title, prompt });
        const out = await opts.onTurn({ provider: providerModel, title, prompt }, turns.length - 1);
        if (out.error !== undefined) {
          return { status: "error" as const, final: null, error: out.error, lastMessage: null };
        }
        return { status: "idle" as const, final: null, error: null, lastMessage: out.text ?? "" };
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
      async create(o: { title?: string; config?: { provider?: string } }) {
        return makeAgent(o.title ?? "agent", o.config?.provider ?? "unknown/unknown");
      },
    },
  });

  const paseo = {
    providers: {
      async waitForReady() {
        return { entries };
      },
      async snapshot() {
        return { entries };
      },
      async listModels(provider: string) {
        const p = opts.providers.find((x) => x.provider === provider);
        return { models: (p?.models ?? []).map((m) => ({ id: m.id, label: m.label })) };
      },
    },
    workspaces: {
      ref: wsHandle,
      async create() {
        return wsHandle("wks_created_1");
      },
      async open() {
        return wsHandle("wks_opened");
      },
    },
    agents: {
      ref(id: string) {
        return agents.get(id) ?? makeAgent(`[ADE] resumed ${id}`, "unknown/unknown");
      },
    },
    projects: {
      async list() {
        return { requestId: "r1", projects: [] };
      },
    },
  };
  return { paseo, turns, agents };
}

function target(wsDir: string): WorkspaceTargetInput {
  return { workspaceId: "wks_full", cwd: wsDir, name: "app", projectName: "app", isGit: false, targetRole: "full" };
}

const THREE_PROVIDERS: ProviderSpec[] = [
  { provider: "claude", label: "Claude", models: [{ id: "opus", label: "Opus", isDefault: true }] },
  { provider: "openai", label: "OpenAI", models: [{ id: "gpt-5.2", label: "GPT-5.2" }] },
  { provider: "google", label: "Google", models: [{ id: "gemini-3-pro", label: "Gemini 3 Pro" }] },
];

async function setup(opts: {
  settings?: Partial<AdeSettings>;
  providers?: ProviderSpec[];
  commands?: ReturnType<typeof fakeCommands>;
  onTurn?: (call: TurnCall, callIndex: number) => { text?: string; error?: string } | Promise<{ text?: string; error?: string }>;
} = {}) {
  const dir = await makeTmpDir();
  const wsDir = path.join(dir, "ws");
  await mkdir(wsDir, { recursive: true });
  await writeFile(path.join(wsDir, "README.md"), "# Demo", "utf8");
  const store = trackStore(new AdeRunStore(path.join(dir, "runs.json")));
  await store.init();
  const fake = makeFakePaseo({
    wsDir,
    providers: opts.providers ?? THREE_PROVIDERS,
    onTurn: opts.onTurn ?? ((call) => defaultTurn(call)),
  });
  const engine = new AdeDebateEngine({
    job: opts.commands ?? fakeCommands(),
    paseo: fake.paseo as never,
    store,
    settings: settingsWith(opts.settings) as never,
    notifications: notifications as never,
    maxActiveRuns: 6,
  });
  engines.push(engine);
  return { dir, wsDir, store, engine, ...fake };
}

function persistedRun(wsDir: string, id: string): AdeRun {
  const now = "2026-12-20T00:00:00.000Z";
  return {
    id,
    title: "Quota run",
    goal: "g",
    status: "debating",
    createdAt: now,
    updatedAt: now,
    targets: [target(wsDir)],
    knowledgePaths: [],
    config: {
      proposerProvider: "auto",
      criticProvider: "auto",
      executorProvider: "auto",
      reviewerProvider: "auto",
    },
    spec: null,
    docs: [],
    docsContextSummary: "",
    currentRound: 0,
    consensusReached: false,
    debateMessages: [],
    agreedPlanSummary: "",
    tasksPlan: [],
    executions: [],
    pendingGate: null,
    gateHistory: [],
    logs: [],
    forum: { threads: [], posts: [] },
  } as AdeRun;
}

type FakeWorkspace = {
  agents: {
    create(o: { title?: string; config?: { provider?: string } }): Promise<{
      id: string;
      providerModel: string;
      run(prompt: string): Promise<unknown>;
      waitForFinish(): Promise<unknown>;
      subscribe(): () => void;
      refresh(): Promise<null>;
      timeline: { refetch(): Promise<{ entries: never[] }> };
    }>;
  };
};

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 10000, label = "condition"): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const noGates = {
} as const;

describe("quota fallback — engine", () => {
  it("proposer quota hit on claude retries on google (not the critic's openai), persists the override, and the flows use it", async () => {
    let reviews = 0;
    const { engine, store, wsDir, turns, agents } = await setup({
      settings: noGates,
      onTurn: async (call) => {
        if (call.provider === "claude/opus") return { text: QUOTA_TEXT };
        if (stepOf(call.prompt, call.title) === "review" && (reviews += 1) === 1) {
          return { text: block("ade_contract_review", { summary: "Needs work", concerns: [{ text: "Say what happens on empty input", where: "R1" }] }) };
        }
        return defaultTurn(call);
      },
    });
    const run = await engine.startRun({
      goal: "Debate fallback",
      targets: [target(wsDir)],
      knowledgePaths: [],
      configOverrides: {
        ...noGates,
        proposerProvider: "claude/opus",
        criticProvider: "openai/gpt-5.2",
        executorProvider: "openai/gpt-5.2",
        reviewerProvider: "google/gemini-3-pro",
      },
    });
    const done = await waitFor(() => {
      const r = store.get(run.id);
      return r && (r.status === "completed" || r.status === "failed" || r.status === "awaiting_final_approval") ? r : null;
    }, 15000, "run to settle");
    expect(done.status).not.toBe("failed");

    // Override persisted; the swap picked google — neither claude (current) nor openai (critic).
    expect(done.roleOverrides?.proposer).toBe("google/gemini-3-pro");

    // Exactly one swap status post and one warn log line.
    const swapPosts = done.forum.posts.filter(
      (p) => p.kind === "status" && p.summary.includes("switched to google/gemini-3-pro"),
    );
    expect(swapPosts).toHaveLength(1);
    expect(swapPosts[0]!.provider).toBe("google/gemini-3-pro");
    const swapLogs = done.logs.filter((l) => l.level === "warn" && l.message.includes("quota exhausted on claude/opus"));
    expect(swapLogs).toHaveLength(1);

    // The first turn is tried again on google, with a handoff; the debate of the flow starts there.
    const proposerTurns = turns.filter((t) => t.title.includes("Đề xuất"));
    expect(proposerTurns.map((t) => t.provider)).toEqual(["claude/opus", ...Array(3).fill("google/gemini-3-pro")]);
    expect(proposerTurns.map((t) => t.prompt.includes("Model Fallback Handoff"))).toEqual([false, true, false, false]);
    expect(proposerTurns[1]!.prompt).toContain("claude/opus");
    const proposals = done.debateMessages.filter((m) => m.role === "proposer");
    expect(proposals.map((m) => [m.flowId, m.round])).toEqual([[undefined, 1], ["L1", 1], ["L1", 2]]);

    // The post and the debate message of the retried turn name the agent that answered.
    const proposalPost = done.forum.posts.find((p) => p.kind === "proposal");
    expect(proposalPost?.provider).toBe("google/gemini-3-pro");
    expect(proposals[0]).toMatchObject({ provider: "google/gemini-3-pro", agentId: proposalPost?.agentId });
    expect(agents.get(proposals[0]!.agentId!)?.providerModel).toBe("google/gemini-3-pro");

    // A flow records the model that answered: the quota-hit model never reaches it.
    const flowOne = done.flows?.flows.find(({ id }) => id === "L1");
    expect(flowOne?.models.filter(({ role }) => role === "proposer").map(({ providerModel }) => providerModel)).toEqual([
      "google/gemini-3-pro",
    ]);
  }, 20000);

  it("executor swap recreates the agent, updates executorAgentId/executorProvider, and the prompt carries the git note", async () => {
    const { engine, store, wsDir, turns, agents } = await setup({
      settings: noGates,
      onTurn: (call) => {
        const step = stepOf(call.prompt, call.title);
        // claude/opus prepares the worktree first, so the flow has a setup turn before its code turn.
        if (step === "split") return { text: flowsReply(wsDir, undefined, { setup: "npm ci" }) };
        if (call.provider === "claude/opus" && step === "code") return { text: QUOTA_TEXT };
        return defaultTurn(call);
      },
    });
    const run = await engine.startRun({
      goal: "Executor fallback",
      targets: [target(wsDir)],
      knowledgePaths: [],
      configOverrides: {
        ...noGates,
        proposerProvider: "openai/gpt-5.2",
        criticProvider: "google/gemini-3-pro",
        executorProvider: "claude/opus",
        reviewerProvider: "openai/gpt-5.2",
      },
    });
    const done = await waitFor(() => {
      const r = store.get(run.id);
      return r && (r.status === "completed" || r.status === "failed") ? r : null;
    }, 15000, "run to settle");
    expect(done.status).toBe("completed");

    // The debate and the review of the tests have a Critic of their own; the review remembers nothing of the debate.
    const critics = done.debateMessages.filter((m) => m.role === "critic" && m.flowId === "L1");
    const [reviewer] = critics.filter(({ title }) => title?.endsWith("· Soi test")).map(({ agentId }) => agentId);
    expect(reviewer).toBeDefined();
    expect(critics.filter(({ title }) => !title?.endsWith("· Soi test")).map(({ agentId }) => agentId)).not.toContain(reviewer);

    expect(done.roleOverrides?.executor).toBe("google/gemini-3-pro");
    const ex = done.executions.find((e) => e.taskId === "L1")!;
    expect(ex.status).toBe("completed");
    expect(ex.executorProvider).toBe("google/gemini-3-pro");
    expect(ex.executorAgentId).toBeDefined();
    expect(agents.get(ex.executorAgentId!)?.providerModel).toBe("google/gemini-3-pro");

    // The executor models of the flow: the quota-hit claude/opus code turn is not recorded, the setup turn is not either.
    const flowOne = done.flows?.flows.find(({ id }) => id === "L1");
    expect(flowOne?.models.filter(({ role }) => role === "executor").map(({ providerModel }) => providerModel)).toEqual([
      "google/gemini-3-pro",
    ]);

    const execTurns = turns.filter((t) => stepOf(t.prompt, t.title) === "code");
    expect(execTurns).toHaveLength(2);
    expect(execTurns[0]!.provider).toBe("claude/opus");
    const retried = execTurns[1]!;
    expect(retried.provider).toBe("google/gemini-3-pro");
    expect(retried.prompt).toContain("Model Fallback Handoff");
    expect(retried.prompt).toContain("git status");
    expect(retried.prompt).toContain("git diff");
  }, 20000);

  it("maxModelFallbacks 0 fails the turn with 'All models for <role> are out of quota'", async () => {
    const { engine, store, wsDir } = await setup({
      settings: { ...noGates, maxModelFallbacks: 0 },
      onTurn: (call) => {
        if (call.provider === "claude/opus") return { text: QUOTA_TEXT };
        return defaultTurn(call);
      },
    });
    const run = await engine.startRun({
      goal: "No fallback budget",
      targets: [target(wsDir)],
      knowledgePaths: [],
      configOverrides: {
        ...noGates,
        proposerProvider: "claude/opus",
        criticProvider: "openai/gpt-5.2",
        executorProvider: "openai/gpt-5.2",
        reviewerProvider: "google/gemini-3-pro",
      },
    });
    const done = await waitFor(() => {
      const r = store.get(run.id);
      return r && (r.status === "failed" || r.status === "canceled" || r.status === "completed") ? r : null;
    }, 15000, "run to settle");
    expect(done.status).toBe("failed");
    const blob = JSON.stringify({ error: done.error, logs: done.logs, posts: done.forum.posts });
    expect(blob).toMatch(/Model fallback budget exhausted for proposer|All models for proposer are out of quota/);
  }, 20000);

  it("waits for an earliest reset within 10 minutes, then retries the turn", async () => {
    let calls = 0;
    const { engine, store, wsDir, paseo } = await setup({
      settings: noGates,
      providers: [{ provider: "solo", label: "Solo", models: [{ id: "m1", label: "M1", isDefault: true }] }],
      onTurn: () => {
        calls += 1;
        return calls === 1 ? { text: "Individual quota reached. Resets in 2s." } : { text: "done" };
      },
    });
    store.upsert(persistedRun(wsDir, "run_quota_wait"));
    const ws = (paseo as unknown as { workspaces: { ref(id: string): FakeWorkspace } }).workspaces.ref("wks_full");
    const agent = await ws.agents.create({ title: "[ADE Code] wait", config: { provider: "solo/m1" } });
    const controller = new AbortController();

    vi.useFakeTimers();
    try {
      const pending = (
        engine as unknown as {
          runRoleTurnWithFallback(
            runId: string,
            slot: { agent: unknown; providerModel: string },
            opts: Record<string, unknown>,
          ): Promise<{ text: string }>;
        }
      ).runRoleTurnWithFallback("run_quota_wait", { agent, providerModel: "solo/m1" }, {
        role: "executor",
        workspace: ws,
        recreate: async () => agent,
        forumThreadId: "thread-general",
        signal: controller.signal,
        prompt: "do the thing",
        onPermissionPause: () => {},
      });
      await vi.advanceTimersByTimeAsync(40_000);
      const res = await pending;
      expect(res.text).toBe("done");
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  }, 20000);

  it("fails immediately when the earliest reset is more than 10 minutes away", async () => {
    const { engine, store, wsDir, paseo } = await setup({
      settings: noGates,
      providers: [{ provider: "solo", label: "Solo", models: [{ id: "m1", label: "M1", isDefault: true }] }],
      onTurn: () => ({ text: "Individual quota reached. Resets in 2h." }),
    });
    store.upsert(persistedRun(wsDir, "run_quota_far"));
    const ws = (paseo as unknown as { workspaces: { ref(id: string): FakeWorkspace } }).workspaces.ref("wks_full");
    const agent = await ws.agents.create({ title: "[ADE Code] far", config: { provider: "solo/m1" } });
    const controller = new AbortController();
    await expect(
      (
        engine as unknown as {
          runRoleTurnWithFallback(runId: string, slot: unknown, opts: Record<string, unknown>): Promise<unknown>;
        }
      ).runRoleTurnWithFallback("run_quota_far", { agent, providerModel: "solo/m1" }, {
        role: "executor",
        workspace: ws,
        recreate: async () => agent,
        signal: controller.signal,
        prompt: "do the thing",
        onPermissionPause: () => {},
      }),
    ).rejects.toThrow(/All models for executor are out of quota/);
  }, 20000);

  for (const { name, status, sends, outcome } of [
    { name: "keeps waiting for an agent that is still working instead of re-sending the prompt", status: "running", sends: 1, outcome: "done" },
    { name: "re-sends the prompt and then fails when the agent is no longer alive", status: "error", sends: 3, outcome: "timed out" },
  ]) {
    it(`turn wait timeout: ${name}`, async () => {
      const { wsDir, store, engine } = await setup();
      store.upsert(persistedRun(wsDir, "run_slow_turn"));
      let runs = 0;
      let waits = 0;
      const agent = {
        id: "agt_slow",
        async run() {
          runs += 1;
          return { status: "timeout", final: null, error: null, lastMessage: null };
        },
        async waitForFinish() {
          waits += 1;
          return waits < 3
            ? { status: "timeout", final: null, error: null, lastMessage: null }
            : { status: "idle", final: null, error: null, lastMessage: "done" };
        },
        subscribe: () => () => {},
        refresh: async () => ({ agent: { status, pendingPermissions: [] } }),
        timeline: { refetch: async () => ({ entries: [] }) },
      };
      vi.useFakeTimers();
      try {
        const result = (
          engine as unknown as {
            runRoleTurnWithFallback(runId: string, slot: unknown, opts: Record<string, unknown>): Promise<{ text: string }>;
          }
        )
          .runRoleTurnWithFallback("run_slow_turn", { agent, providerModel: "solo/m1" }, {
            role: "executor",
            workspace: {},
            recreate: async () => agent,
            signal: new AbortController().signal,
            prompt: "do the thing",
            onPermissionPause: () => {},
          })
          .then((r) => r.text, (e: Error) => e.message);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(await result).toContain(outcome);
        expect(runs).toBe(sends);
      } finally {
        vi.useRealTimers();
      }
    });
  }

  it("quotaFallbackEnabled=false keeps the old retry behaviour for transient rate limits", async () => {
    let calls = 0;
    const { engine, store, wsDir, paseo } = await setup({
      settings: { ...noGates, quotaFallbackEnabled: false },
      providers: [{ provider: "solo", label: "Solo", models: [{ id: "m1", label: "M1", isDefault: true }] }],
      onTurn: () => {
        calls += 1;
        return { error: "429 Too Many Requests" };
      },
    });
    store.upsert(persistedRun(wsDir, "run_quota_disabled"));
    const ws = (paseo as unknown as { workspaces: { ref(id: string): FakeWorkspace } }).workspaces.ref("wks_full");
    const agent = await ws.agents.create({ title: "[ADE Code] disabled", config: { provider: "solo/m1" } });
    const controller = new AbortController();

    vi.useFakeTimers();
    try {
      const pending = (
        engine as unknown as {
          runRoleTurnWithFallback(runId: string, slot: unknown, opts: Record<string, unknown>): Promise<unknown>;
        }
      ).runRoleTurnWithFallback("run_quota_disabled", { agent, providerModel: "solo/m1" }, {
        role: "executor",
        workspace: ws,
        recreate: async () => agent,
        signal: controller.signal,
        prompt: "do the thing",
        onPermissionPause: () => {},
      });
      const assertion = expect(pending).rejects.toThrow(/429 Too Many Requests|quota/i);
      await vi.advanceTimersByTimeAsync(15_000);
      await assertion;
      // MAX_TURN_ATTEMPTS (3) ordinary retries — no instant failure, no swap.
      expect(calls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  }, 20000);

  it("a failed swap skips that candidate and tries the next one within the budget", async () => {
    const providers: ProviderSpec[] = ["a", "b", "c", "d"].map((p) => ({
      provider: p,
      label: p,
      models: [{ id: "m1", label: "M1", isDefault: true }],
    }));
    let recreates = 0;
    const { engine, store, wsDir, paseo } = await setup({
      settings: noGates,
      providers,
      onTurn: (call) => {
        if (call.provider === "a/m1" || call.provider === "b/m1") {
          return { text: "Individual quota reached. Resets in 2h." };
        }
        return { text: "done" };
      },
    });
    store.upsert(persistedRun(wsDir, "run_swap_fail"));
    const ws = (paseo as unknown as { workspaces: { ref(id: string): FakeWorkspace } }).workspaces.ref("wks_full");
    const agent = await ws.agents.create({ title: "[ADE Code] swapfail", config: { provider: "a/m1" } });
    const controller = new AbortController();

    const res = await (
      engine as unknown as {
        runRoleTurnWithFallback(
          runId: string,
          slot: { agent: unknown; providerModel: string },
          opts: Record<string, unknown>,
        ): Promise<{ text: string }>;
      }
    ).runRoleTurnWithFallback("run_swap_fail", { agent, providerModel: "a/m1" }, {
      role: "executor",
      workspace: ws,
      recreate: async (providerModel: string) => {
        recreates += 1;
        if (providerModel === "b/m1") throw new Error("daemon refused agent creation");
        return ws.agents.create({ title: "[ADE Code] swapfail", config: { provider: providerModel } });
      },
      signal: controller.signal,
      prompt: "do the thing",
      onPermissionPause: () => {},
    });

    expect(res.text).toBe("done");
    // b/m1 was picked first, its swap failed, c/m1 was picked next and succeeded.
    expect(recreates).toBe(2);
    const run = store.get("run_swap_fail")!;
    expect(run.roleOverrides?.executor).toBe("c/m1");
    expect(run.logs.some((l) => l.level === "warn" && l.message.includes("fallback to b/m1 failed"))).toBe(true);
  }, 20000);
});

describe("quota cooldown lookup — engine", () => {
  it("lists only the given models that are on quota cooldown now", async () => {
    const { engine } = await setup();
    const ids = ["claude/opus", "google/gemini-3-pro", "openai/gpt-5.2"];
    expect(engine.exhaustedOf(ids)).toEqual([]);

    const exhaustedModels = (engine as unknown as { exhaustedModels: { mark(id: string, untilMs: number): void } })
      .exhaustedModels;
    exhaustedModels.mark("claude/opus", Date.now() + 60_000);
    exhaustedModels.mark("not-given/model", Date.now() + 60_000);
    expect(engine.exhaustedOf(ids)).toEqual(["claude/opus"]);
  });

  it("drops a model from the list once its cooldown has passed", async () => {
    const { engine } = await setup();
    const start = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(start);
    const exhaustedModels = (engine as unknown as { exhaustedModels: { mark(id: string, untilMs: number): void } })
      .exhaustedModels;
    exhaustedModels.mark("google/gemini-3-pro", start + 1_000);

    expect(engine.exhaustedOf(["google/gemini-3-pro"])).toEqual(["google/gemini-3-pro"]);
    vi.setSystemTime(start + 2_000);
    expect(engine.exhaustedOf(["google/gemini-3-pro"])).toEqual([]);
  });

  it("the providers list reply carries the exhausted models, empty when none", () => {
    expect(listProvidersRpc.output.parse({ providers: [], suggestions: [] })).toEqual({
      providers: [],
      suggestions: [],
      exhausted: [],
    });
    expect(
      listProvidersRpc.output.parse({ providers: [], suggestions: [], exhausted: ["claude/opus"] }).exhausted,
    ).toEqual(["claude/opus"]);
  });

  it("the providers list handler reports the engine's exhausted models, none before the engine exists", async () => {
    const dir = await makeTmpDir();
    const wsDir = path.join(dir, "ws");
    await mkdir(wsDir, { recursive: true });
    const { paseo } = makeFakePaseo({ wsDir, providers: THREE_PROVIDERS, onTurn: defaultTurn });

    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const fakeServer = {
      registerSettings() {
        return settingsWith();
      },
      addHook() {
        return () => {};
      },
      handle(rpc: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) {
        handlers.set(rpc.name, handler);
      },
      notifications,
    };
    const ids = ["claude/opus", "openai/gpt-5.2", "google/gemini-3-pro"];
    const ctx = { paseo };
    const prevPaseoHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = dir;
    const stop = contribute(fakeServer as never);
    const listProviders = handlers.get(listProvidersRpc.name)!;
    const getQueue = handlers.get(getQueueRpc.name)!;

    try {
      const before = (await listProviders({}, ctx)) as { providers: { id: string }[]; exhausted: string[] };
      expect(before.providers.map(({ id }) => id).sort()).toEqual([...ids].sort());
      expect(before.exhausted).toEqual([]);

      await getQueue({}, ctx);
      const spy = vi.spyOn(AdeDebateEngine.prototype, "exhaustedOf").mockReturnValue(["claude/opus"]);
      try {
        const after = (await listProviders({}, ctx)) as { providers: { id: string }[]; exhausted: string[] };
        expect(after.exhausted).toEqual(["claude/opus"]);
        expect(after.providers.map(({ id }) => id).sort()).toEqual([...ids].sort());
        const asked = spy.mock.calls.at(-1)?.[0] as string[];
        expect([...asked].sort()).toEqual([...ids].sort());
      } finally {
        spy.mockRestore();
      }
    } finally {
      await stop();
      if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevPaseoHome;
    }
  }, 30000);
});

describe("models recorded on the flows of a job", () => {
  it("records the reviewer of a blame for failed final tests on every flow of the board", async () => {
    let finalRuns = 0;
    let blamed = false;
    const answer = fakeJobReply({ flows: [{ id: "L1", title: "Run step" }, { id: "L2", title: "Other step" }] });
    const { engine, store, wsDir, turns } = await setup({
      settings: noGates,
      // Only the first run of the final tests fails, so the job can go on once the blame is answered.
      commands: fakeCommands((argv) => (argv[0] === "final-tests" && (finalRuns += 1) === 1 ? "FAIL final L1" : undefined)),
      onTurn: async (call) => {
        if (blamed || stepOf(call.prompt, call.title) !== "assign") return { text: await answer(call.title, call.prompt) };
        blamed = true;
        return {
          text: block("ade_assign", {
            flows: [{ id: "L1", reason: "breaks the final tests", evidence: "FAIL final L1", root: true }],
            open: [],
          }),
        };
      },
    });
    const run = await engine.startRun({
      goal: "Blame records the reviewer",
      targets: [target(wsDir)],
      knowledgePaths: [],
      configOverrides: {
        ...noGates,
        proposerProvider: "openai/gpt-5.2",
        criticProvider: "openai/gpt-5.2",
        executorProvider: "openai/gpt-5.2",
        reviewerProvider: "google/gemini-3-pro",
      },
    });
    const done = await waitFor(() => {
      const r = store.get(run.id);
      return r && (r.status === "completed" || r.status === "failed" || r.status === "awaiting_final_approval") ? r : null;
    }, 15000, "run to settle");

    const flows = done.flows?.flows ?? [];
    expect(flows.map(({ id }) => id)).toEqual(["L1", "L2"]);
    expect(turns.some((t) => stepOf(t.prompt, t.title) === "assign")).toBe(true);
    // L1 is sent back by the blame, so its proposer answers again after the reviewer; L2 got the reviewer last.
    const [flowOne, flowTwo] = flows;
    const reviewerAt = flowOne!.models.findIndex(({ role }) => role === "reviewer");
    const proposerAt = flowOne!.models.findIndex(({ role }) => role === "proposer");
    expect(reviewerAt).toBeGreaterThan(-1);
    expect(proposerAt).toBeGreaterThan(reviewerAt);
    const lastOfTwo = flowTwo!.models[flowTwo!.models.length - 1];
    expect(lastOfTwo).toMatchObject({ role: "reviewer", providerModel: "google/gemini-3-pro" });
    for (const flow of flows) {
      expect(flow.models).toContainEqual(expect.objectContaining({ role: "reviewer", providerModel: "google/gemini-3-pro" }));
    }
  }, 20000);
});

describe("FP-5 fallback-swaps-bounded", () => {
  // AnTT model.BudgetModel.fallback-swaps-bounded:
  // swaps ≤ max, and once failed=true further quota events change nothing.
  // Stated against the real runRoleTurnWithFallback: each agent recreation is a
  // swap, bounded by maxModelFallbacks; after the budget is spent the turn
  // fails and performs no further swaps.
  it("FP-5: swaps never exceed maxModelFallbacks and a failed turn swaps no more", async () => {
    const providers: ProviderSpec[] = ["a", "b", "c", "d"].map((p) => ({
      provider: p,
      label: p,
      models: [{ id: "m1", label: "M1", isDefault: true }],
    }));

    for (const maxSwaps of [0, 1, 2, 3]) {
      let recreates = 0;
      const { engine, store, wsDir, paseo } = await setup({
        settings: { maxModelFallbacks: maxSwaps },
        providers,
        onTurn: () => ({ text: "Individual quota reached. Resets in 2h." }),
      });
      store.upsert(persistedRun(wsDir, `run_fp5_${maxSwaps}`));
      const ws = (paseo as unknown as { workspaces: { ref(id: string): FakeWorkspace } }).workspaces.ref("wks_full");
      const agent = await ws.agents.create({ title: "[ADE Code] fp5", config: { provider: "a/m1" } });
      const controller = new AbortController();

      await expect(
        (
          engine as unknown as {
            runRoleTurnWithFallback(runId: string, slot: unknown, opts: Record<string, unknown>): Promise<unknown>;
          }
        ).runRoleTurnWithFallback(`run_fp5_${maxSwaps}`, { agent, providerModel: "a/m1" }, {
          role: "executor",
          workspace: ws,
          recreate: async (providerModel: string) => {
            recreates += 1;
            return ws.agents.create({ title: "[ADE Code] fp5", config: { provider: providerModel } });
          },
          signal: controller.signal,
          prompt: "do the thing",
          onPermissionPause: () => {},
        }),
      ).rejects.toThrow(/out of quota|budget exhausted/);

      // Every candidate except the exhausted current can be swapped to at most once.
      expect(recreates).toBeLessThanOrEqual(maxSwaps);
      expect(recreates).toBe(Math.min(maxSwaps, providers.length - 1));
    }
  }, 30000);
});
