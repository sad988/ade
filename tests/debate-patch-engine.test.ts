import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdeDebateEngine } from "../server/debate-engine";
import { AdeRunStore } from "../server/store";
import type { AdeRun, DebateMessage, WorkspaceTargetInput } from "../shared/contracts";
import { adeSettingsSchema } from "../shared/settings";

type Role = "proposer" | "critic" | "synthesizer" | "executor" | "reviewer";
interface Turn {
  role: Role;
  title: string;
  provider: string;
  prompt: string;
}
/** Scripted replies per role, consumed in order across all agents of that role. */
type Script = Partial<Record<Role, string[]>>;

const API = "api-health";
const CLI = "cli-health";
const DOCS = "docs-health";
const FAKE_TASK_TITLE = "Execute agreed plan";
const VIETNAMESE = /[ăâđêôơưàáảãạèéẻẽẹìíỉĩịòóỏõọùúủũụỳýỷỹỵấầẩẫậắằẳẵặếềểễệốồổỗộớờởỡợứừửữự]/i;

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function makeWorkspace() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ade-patch-engine-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const wsDir = path.join(dir, "ws");
  await mkdir(wsDir, { recursive: true });
  await writeFile(path.join(wsDir, "README.md"), "# Demo", "utf8");
  return { wsDir, storeFile: path.join(dir, "runs.json") };
}

function roleOf(title: string): Role {
  if (title.includes("Proposer")) return "proposer";
  if (title.includes("Critic")) return "critic";
  if (title.includes("Synthesizer")) return "synthesizer";
  return title.startsWith("[ADE Review]") ? "reviewer" : "executor";
}

const DEFAULT_REPLY: Record<Role, string> = {
  proposer: "UNSCRIPTED PROPOSER TURN",
  critic: "UNSCRIPTED CRITIC TURN",
  synthesizer: "UNSCRIPTED SYNTHESIZER TURN",
  executor: "Executed cleanly.",
  reviewer: `<ade_review>{"verdict":"APPROVED","summary":"Reviewed","issues":[]}</ade_review>`,
};

function makeFakePaseo(wsDir: string, script: Script, onTurn?: (turn: Turn) => void) {
  const turns: Turn[] = [];
  let agentCount = 0;
  const entries = [
    ["claude", "opus"],
    ["openai", "gpt-5.2"],
    ["google", "gemini-3-pro"],
  ].map(([provider, id]) => ({
    provider,
    enabled: true,
    status: "ready",
    label: provider,
    models: [{ provider, id, label: id, isDefault: true }],
    modes: [
      { id: "plan", label: "Plan" },
      { id: "accept-edits", label: "Accept edits" },
    ],
  }));
  const makeAgent = (title: string, provider: string) => ({
    id: `agt_${++agentCount}`,
    async run(prompt: string) {
      const role = roleOf(title);
      const turn = { role, title, provider, prompt };
      turns.push(turn);
      onTurn?.(turn);
      const lastMessage = script[role]?.shift() ?? DEFAULT_REPLY[role];
      return { status: "idle" as const, final: null, error: null, lastMessage };
    },
    async waitForFinish() {
      return { status: "idle" as const, final: null, error: null, lastMessage: "" };
    },
    subscribe: () => () => {},
    refresh: async () => null,
    timeline: { refetch: async () => ({ entries: [] }) },
  });
  const workspace = (id: string) => ({
    id,
    name: id,
    directory: wsDir,
    agents: {
      create: async (o: { title?: string; config?: { provider?: string } }) =>
        makeAgent(o.title ?? "agent", o.config?.provider ?? "unknown/unknown"),
    },
  });
  const paseo = {
    providers: {
      waitForReady: async () => ({ entries }),
      snapshot: async () => ({ entries }),
      listModels: async () => ({ models: [] }),
    },
    workspaces: {
      ref: workspace,
      create: async () => workspace("wks_created"),
      open: async () => workspace("wks_opened"),
    },
    agents: { ref: (id: string) => makeAgent(`[ADE] resumed ${id}`, "unknown/unknown") },
    projects: { list: async () => ({ requestId: "r1", projects: [] }) },
  };
  return { paseo, turns };
}

async function boot(
  ws: { wsDir: string; storeFile: string },
  script: Script,
  onTurn?: (turn: Turn) => void,
) {
  const store = new AdeRunStore(ws.storeFile);
  await store.init();
  const { paseo, turns } = makeFakePaseo(ws.wsDir, script, onTurn);
  const values = adeSettingsSchema.parse({
    memoryEnabled: false,
    hindsightEnabled: false,
    graphifyEnabled: false,
    inboxFolderEnabled: false,
  });
  const engine = new AdeDebateEngine({
    paseo: paseo as never,
    store,
    settings: {
      read: async () => ({ status: "ready" as const, revision: "1", values }),
      subscribe: () => () => {},
    } as never,
    notifications: { send: async () => ({ status: "sent" as const }) } as never,
  });
  const stop = async () => {
    engine.dispose();
    await store.flush();
  };
  cleanups.push(stop);
  return { store, engine, turns, stop, of: (role: Role) => turns.filter((t) => t.role === role) };
}

type Booted = Awaited<ReturnType<typeof boot>>;

async function startRun({ engine }: Booted, wsDir: string, overrides: Record<string, unknown> = {}): Promise<string> {
  const target: WorkspaceTargetInput = {
    workspaceId: "wks_full",
    cwd: wsDir,
    name: "app",
    projectName: "app",
    isGit: false,
    targetRole: "full",
  };
  const run = await engine.startRun({
    title: "Patch run",
    goal: "Expose service status",
    targets: [target],
    knowledgePaths: [],
    referenceUrls: [],
    configOverrides: {
      maxDebateRounds: 3,
      maxReviewCycles: 1,
      requirePlanApproval: true,
      requireFinalApproval: false,
      specMode: "embedded",
      proposerProvider: "claude/opus",
      criticProvider: "openai/gpt-5.2",
      synthesizerProvider: "claude/opus",
      executorProvider: "claude/opus",
      reviewerProvider: "openai/gpt-5.2",
      ...overrides,
    },
  });
  return run.id;
}

/** Resolves once the run matches; rejects when it ends in another state. */
function waitForRun(store: AdeRunStore, runId: string, matches: (run: AdeRun) => boolean): Promise<AdeRun> {
  return new Promise((resolve, reject) => {
    let unsubscribe = () => {};
    const check = (): boolean => {
      const run = store.get(runId);
      if (!run) return false;
      if (matches(run)) resolve(run);
      else if (["completed", "failed", "canceled"].includes(run.status)) {
        reject(new Error(`Run ended as ${run.status}: ${run.error ?? "no error"}`));
      } else return false;
      unsubscribe();
      return true;
    };
    if (!check()) unsubscribe = store.subscribe(() => void check());
  });
}

const atPlanGate = (round: number) => (run: AdeRun) =>
  run.status === "awaiting_plan_approval" && run.pendingGate?.kind === "plan" && run.currentRound === round;
const isCompleted = (run: AdeRun) => run.status === "completed";

const SPEC_MARKDOWN =
  "## Goal\nExpose status.\n## Constraints\nNo new dependency.\n## Requirement IDs\n- REQ-1: HTTP status\n- REQ-2: CLI status";

function task(wsDir: string, id: string, description: string) {
  return {
    id,
    title: `Build ${id}`,
    description,
    targetCwd: wsDir,
    useWorktree: false,
    acceptanceCriteria: [id === CLI ? "REQ-2 works" : "REQ-1 works"],
    dependsOn: [],
  };
}

function planJson(wsDir: string, tasks = [task(wsDir, API, "api v1"), task(wsDir, CLI, "cli v1")]): string {
  return JSON.stringify({ summary: "Status plan", spec: { title: "Status", markdown: SPEC_MARKDOWN }, tasks });
}
const proposal = (wsDir: string, tasks?: ReturnType<typeof task>[]) =>
  `<ade_proposal>${planJson(wsDir, tasks)}</ade_proposal>`;

const replaceTask = (wsDir: string, id: string, description: string) =>
  `Fixed as asked.\n<ade_patch>${JSON.stringify({
    tasks: [{ op: "replace", id, task: task(wsDir, id, description) }],
  })}</ade_patch>`;

function critic(verdict: "CONSENSUS" | "CONCERNS", concerns: unknown[] = []): string {
  return `<ade_critic>${JSON.stringify({ verdict, summary: `Verdict ${verdict}`, concerns, suggestions: [] })}</ade_critic>`;
}
const BLOCKING = critic("CONCERNS", [{ text: "CLI exit code is undefined", severity: "blocking" }]);
const AGREED = critic("CONSENSUS");

const plan = (run: AdeRun) => Object.fromEntries(run.tasksPlan.map((t) => [t.id, t.description]));
const warnings = (run: AdeRun) => run.logs.filter((l) => l.level === "warn").map((l) => l.message);
function message(run: AdeRun, role: DebateMessage["role"], round: number): DebateMessage {
  const found = run.debateMessages.find((m) => m.role === role && m.round === round);
  if (!found) throw new Error(`No ${role} message in round ${round}`);
  return found;
}

describe("debate engine: proposal patches", () => {
  it("merges a round-2 patch and shows the critic the full proposal plus what changed", async () => {
    const ws = await makeWorkspace();
    const patch = replaceTask(ws.wsDir, CLI, "cli v2");
    const ade = await boot(ws, { proposer: [proposal(ws.wsDir), patch], critic: [BLOCKING, AGREED] });
    const run = await waitForRun(ade.store, await startRun(ade, ws.wsDir), atPlanGate(2));

    expect(plan(run)).toEqual({ [API]: "api v1", [CLI]: "cli v2" });
    expect(run.spec?.markdown).toContain("No new dependency.");
    expect(run.consensusReached).toBe(true);

    const revised = message(run, "proposer", 2);
    expect(revised.fullText).toBe(patch);
    const merged = revised.mergedProposalText ?? "";
    for (const part of ["api v1", "cli v2", "REQ-1: HTTP status"]) expect(merged).toContain(part);
    expect(merged).not.toContain("cli v1");
    expect(merged).not.toContain("ade_patch");

    const criticPrompt = ade.of("critic")[1]!.prompt;
    expect(criticPrompt).toContain(merged);
    const aroundProposal = criticPrompt.replace(merged, "");
    expect(aroundProposal).toContain(CLI);
    expect(aroundProposal).not.toContain(API);
    expect(ade.of("proposer")).toHaveLength(2);
  });

  it("asks once for the full proposal when a patch names an unknown task", async () => {
    const ws = await makeWorkspace();
    const full = proposal(ws.wsDir, [task(ws.wsDir, API, "api v1"), task(ws.wsDir, CLI, "cli v3")]);
    const ade = await boot(ws, {
      proposer: [proposal(ws.wsDir), replaceTask(ws.wsDir, "ghost-task", "nothing"), full],
      critic: [BLOCKING, AGREED],
    });
    const run = await waitForRun(ade.store, await startRun(ade, ws.wsDir), atPlanGate(2));

    const proposerTurns = ade.of("proposer");
    expect(proposerTurns).toHaveLength(3);
    const retry = proposerTurns[2]!.prompt;
    expect(retry).toContain("<ade_proposal>");
    expect(retry).toContain("ghost-task");
    expect(retry).toContain("cli v1");
    expect(ade.of("critic")).toHaveLength(2);

    expect(plan(run)).toEqual({ [API]: "api v1", [CLI]: "cli v3" });
    expect(message(run, "proposer", 2).mergedProposalText).toContain("cli v3");
    expect(warnings(run).some((w) => VIETNAMESE.test(w))).toBe(true);
  });

  it("keeps the previous proposal when the patch and its retry are both invalid", async () => {
    const ws = await makeWorkspace();
    const ade = await boot(ws, {
      proposer: [proposal(ws.wsDir), "<ade_patch>{not json</ade_patch>", replaceTask(ws.wsDir, "ghost-task", "nothing")],
      critic: [BLOCKING, AGREED],
    });
    const run = await waitForRun(ade.store, await startRun(ade, ws.wsDir), atPlanGate(2));

    expect(ade.of("proposer")).toHaveLength(3);
    expect(plan(run)).toEqual({ [API]: "api v1", [CLI]: "cli v1" });
    expect(run.spec?.markdown).toContain("REQ-2: CLI status");
    expect(warnings(run).some((w) => VIETNAMESE.test(w))).toBe(true);
    const criticPrompt = ade.of("critic")[1]!.prompt;
    for (const part of ["api v1", "cli v1"]) expect(criticPrompt).toContain(part);
  });

  it("revises the merged proposal after a restart at the plan gate", async () => {
    const ws = await makeWorkspace();
    const first = await boot(ws, {
      proposer: [proposal(ws.wsDir), replaceTask(ws.wsDir, CLI, "cli v2")],
      critic: [BLOCKING, AGREED],
    });
    const runId = await startRun(first, ws.wsDir);
    const before = await waitForRun(first.store, runId, atPlanGate(2));
    const merged = message(before, "proposer", 2).mergedProposalText ?? "";
    expect(merged).toContain("cli v2");
    await first.stop();

    const second = await boot(ws, { proposer: [replaceTask(ws.wsDir, API, "api v2")], critic: [AGREED] });
    expect(message(second.store.get(runId)!, "proposer", 2).fullText).toContain("<ade_patch>");
    await second.engine.start();
    second.engine.resolveApproval({ runId, decision: "revise", note: "Also cover the API" });
    const run = await waitForRun(second.store, runId, atPlanGate(3));

    const [prompt, ...extra] = second.of("proposer").map((t) => t.prompt);
    expect(extra).toEqual([]);
    expect(prompt).toContain(merged);
    expect(prompt).toContain("Also cover the API");
    expect(plan(run)).toEqual({ [API]: "api v2", [CLI]: "cli v2" });
  });

  it("hands the merged proposal to the next model when the proposer runs out of quota", async () => {
    const ws = await makeWorkspace();
    const ade = await boot(ws, {
      proposer: [
        proposal(ws.wsDir),
        replaceTask(ws.wsDir, CLI, "cli v2"),
        "Individual quota reached. Resets in 2h.",
        replaceTask(ws.wsDir, API, "api v2"),
      ],
      critic: [BLOCKING, BLOCKING, AGREED],
    });
    const run = await waitForRun(ade.store, await startRun(ade, ws.wsDir), atPlanGate(3));

    const swapped = ade.of("proposer")[3]!;
    expect(swapped.provider).toBe("google/gemini-3-pro");
    expect(swapped.prompt).toContain("Model Fallback Handoff");
    expect(swapped.prompt).toContain(message(run, "proposer", 2).mergedProposalText ?? "missing merged text");
    expect(plan(run)).toEqual({ [API]: "api v2", [CLI]: "cli v2" });
  });

  it("gives a model that takes over the retry the feedback and the rejected revision", async () => {
    const ws = await makeWorkspace();
    const ade = await boot(ws, {
      proposer: [
        proposal(ws.wsDir),
        replaceTask(ws.wsDir, "no-such-task", "lost idea"),
        "Individual quota reached. Resets in 2h.",
        proposal(ws.wsDir, [task(ws.wsDir, API, "api v1"), task(ws.wsDir, CLI, "cli v2")]),
      ],
      critic: [BLOCKING, AGREED],
    });
    const run = await waitForRun(ade.store, await startRun(ade, ws.wsDir), atPlanGate(2));

    const takeover = ade.of("proposer")[3]!;
    expect(takeover.provider).toBe("google/gemini-3-pro");
    expect(takeover.prompt).toContain("CLI exit code is undefined");
    expect(takeover.prompt).toContain("lost idea");
    expect(plan(run)).toEqual({ [API]: "api v1", [CLI]: "cli v2" });
  });

  it("logs why a first proposal is invalid", async () => {
    const ws = await makeWorkspace();
    const broken = { ...task(ws.wsDir, CLI, "cli v1"), dependsOn: ["ghost"] as never[] };
    const ade = await boot(ws, { proposer: [proposal(ws.wsDir, [task(ws.wsDir, API, "api v1"), broken])], critic: [AGREED] });
    const run = await waitForRun(ade.store, await startRun(ade, ws.wsDir), atPlanGate(1));
    expect(warnings(run).some((w) => w.includes("ghost"))).toBe(true);
  });

  it("falls back to the last merged plan when the synthesizer reply is unreadable", async () => {
    const ws = await makeWorkspace();
    const ade = await boot(ws, {
      proposer: [proposal(ws.wsDir), replaceTask(ws.wsDir, CLI, "cli v2")],
      critic: [BLOCKING, BLOCKING],
      synthesizer: ["I could not decide.", "Still undecided."],
    });
    const runId = await startRun(ade, ws.wsDir, { maxDebateRounds: 2 });
    const run = await waitForRun(ade.store, runId, atPlanGate(2));

    const synthTurns = ade.of("synthesizer");
    expect(synthTurns.length).toBeGreaterThanOrEqual(1);
    expect(synthTurns.length).toBeLessThanOrEqual(2);
    for (const part of ["api v1", "cli v2"]) expect(synthTurns[0]!.prompt).toContain(part);
    expect(plan(run)).toEqual({ [API]: "api v1", [CLI]: "cli v2" });
    expect(run.tasksPlan.map((t) => t.title)).not.toContain(FAKE_TASK_TITLE);
    expect(run.spec?.markdown).toContain("REQ-2: CLI status");
    expect(run.consensusReached).toBe(false);
    expect(warnings(run).some((w) => VIETNAMESE.test(w))).toBe(true);
  });

  it("applies a plan-gate revision patch on top of the synthesizer's plan", async () => {
    const ws = await makeWorkspace();
    const synthTasks = [
      task(ws.wsDir, API, "api synth"),
      task(ws.wsDir, CLI, "cli synth"),
      task(ws.wsDir, DOCS, "docs synth"),
    ];
    const ade = await boot(ws, {
      proposer: [proposal(ws.wsDir), replaceTask(ws.wsDir, DOCS, "docs revised")],
      critic: [BLOCKING, AGREED],
      synthesizer: [`<ade_plan>${planJson(ws.wsDir, synthTasks)}</ade_plan>`],
    });
    const runId = await startRun(ade, ws.wsDir, { maxDebateRounds: 1 });
    const gated = await waitForRun(ade.store, runId, atPlanGate(1));
    expect(plan(gated)).toEqual({ [API]: "api synth", [CLI]: "cli synth", [DOCS]: "docs synth" });

    ade.engine.resolveApproval({ runId, decision: "revise", note: "Rework the docs task" });
    const run = await waitForRun(ade.store, runId, atPlanGate(2));

    const proposerTurns = ade.of("proposer");
    expect(proposerTurns).toHaveLength(2);
    // The proposer never saw the synthesizer's plan, so the prompt has to carry it.
    expect(proposerTurns[1]!.prompt).toContain("docs synth");
    expect(plan(run)).toEqual({ [API]: "api synth", [CLI]: "cli synth", [DOCS]: "docs revised" });
  });
});

describe("debate engine: concern severity", () => {
  it("ends on minor-only concerns and carries them to the gate, executor and reviewer", async () => {
    const ws = await makeWorkspace();
    const scoped = "Name the exit code constant";
    const general = "Prefer short log lines";
    const ade = await boot(ws, {
      proposer: [proposal(ws.wsDir)],
      critic: [
        critic("CONCERNS", [
          { text: scoped, severity: "minor", taskIds: [CLI] },
          { text: general, severity: "minor" },
        ]),
      ],
    });
    const runId = await startRun(ade, ws.wsDir);
    const gated = await waitForRun(ade.store, runId, atPlanGate(1));

    expect(gated.consensusReached).toBe(true);
    expect(ade.of("proposer")).toHaveLength(1);
    expect(ade.of("synthesizer")).toHaveLength(0);
    expect(gated.minorConcerns).toMatchObject([{ text: scoped, taskIds: [CLI] }, { text: general }]);
    expect(gated.pendingGate?.summary).toContain(scoped);
    expect(gated.pendingGate?.summary).toContain(general);

    ade.engine.resolveApproval({ runId, decision: "approve" });
    await waitForRun(ade.store, runId, isCompleted);
    for (const role of ["executor", "reviewer"] as const) {
      const promptFor = (id: string) => ade.of(role).find((t) => t.title.includes(id))?.prompt ?? "";
      expect(promptFor(CLI)).toContain(scoped);
      expect(promptFor(CLI)).toContain(general);
      expect(promptFor(API)).toContain(general);
      expect(promptFor(API)).not.toContain(scoped);
    }
  });

  it("shows open minor concerns to the next critic turn and logs the ones it settles", async () => {
    const ws = await makeWorkspace();
    const minor = { text: "Prefer short log lines", severity: "minor" };
    const ade = await boot(ws, {
      proposer: [proposal(ws.wsDir), replaceTask(ws.wsDir, CLI, "cli v2")],
      critic: [critic("CONCERNS", [{ text: "Broken", severity: "blocking" }, minor]), AGREED],
    });
    const run = await waitForRun(ade.store, await startRun(ade, ws.wsDir), atPlanGate(2));
    expect(ade.of("critic")[1]!.prompt).toContain("Minor Concerns From The Previous Pass");
    expect(ade.of("critic")[1]!.prompt).toContain(minor.text);
    expect(run.logs.some((l) => l.message.includes("không nêu lại") && l.message.includes(minor.text))).toBe(true);
  });

  it.each([
    ["legacy string concerns", critic("CONCERNS", ["CLI exit code is undefined"])],
    ["CONSENSUS that lists a blocking concern", critic("CONSENSUS", [{ text: "CLI exit code is undefined", severity: "blocking" }])],
  ])("opens another round for %s", async (_name, firstCritique) => {
    const ws = await makeWorkspace();
    const ade = await boot(ws, {
      proposer: [proposal(ws.wsDir), replaceTask(ws.wsDir, CLI, "cli v2")],
      critic: [firstCritique, AGREED],
    });
    const run = await waitForRun(ade.store, await startRun(ade, ws.wsDir), (r) => r.status === "awaiting_plan_approval");

    expect(run.currentRound).toBe(2);
    expect(message(run, "critic", 1).verdict).toBe("CONCERNS");
    expect(ade.of("proposer")[1]!.prompt).toContain("CLI exit code is undefined");
    expect(run.consensusReached).toBe(true);
    expect(run.minorConcerns ?? []).toEqual([]);
  });
});

describe("debate engine: timings", () => {
  it("records each phase and logs one summary line when code starts", async () => {
    const ws = await makeWorkspace();
    // Only the clock is faked: it moves when a scripted turn or the person at the gate takes time.
    vi.useFakeTimers({ toFake: ["Date"] });
    let clock = Date.parse("2026-12-25T00:00:00.000Z");
    const spend = (seconds: number) => {
      clock += seconds * 1000;
      vi.setSystemTime(clock);
    };
    spend(0);
    const seconds: Partial<Record<Role, number>> = { proposer: 60, critic: 20, executor: 300 };
    const ade = await boot(
      ws,
      { proposer: [proposal(ws.wsDir), replaceTask(ws.wsDir, CLI, "cli v2")], critic: [BLOCKING, AGREED] },
      (turn) => spend(seconds[turn.role] ?? 0),
    );
    const runId = await startRun(ade, ws.wsDir);
    await waitForRun(ade.store, runId, atPlanGate(2));
    spend(90);
    ade.engine.resolveApproval({ runId, decision: "approve" });
    const run = await waitForRun(ade.store, runId, isCompleted);

    expect(run.timings).toMatchObject({
      proposerMs: 120_000,
      criticMs: 40_000,
      debateMs: 160_000,
      planGateWaitMs: 90_000,
      firstCodeStartedAt: "2026-12-25T00:04:10.000Z",
      startToFirstCodeMs: 250_000,
    });
    expect(ade.of("executor").length).toBeGreaterThanOrEqual(2);
    expect(run.logs.filter((l) => l.message.startsWith("Bắt đầu code sau"))).toHaveLength(1);
  });

  it("does not invent a first code start for a resumed run from before timings", async () => {
    const ws = await makeWorkspace();
    const first = await boot(ws, { proposer: [proposal(ws.wsDir)], critic: [AGREED] });
    const runId = await startRun(first, ws.wsDir);
    await waitForRun(first.store, runId, atPlanGate(1));
    first.engine.resolveApproval({ runId, decision: "approve" });
    await waitForRun(first.store, runId, isCompleted);
    first.store.mutate(runId, (r) => {
      r.status = "executing";
      r.executions[1]!.status = "executing";
      r.logs = [];
      delete r.timings;
    });
    await first.stop();

    const second = await boot(ws, {});
    await second.engine.start();
    const run = await waitForRun(second.store, runId, isCompleted);
    expect(second.turns.filter((t) => t.prompt.includes("ADE Executor Agent"))).toHaveLength(1);
    expect(run.timings?.firstCodeStartedAt).toBeUndefined();
    expect(run.logs.some((l) => l.message.startsWith("Bắt đầu code"))).toBe(false);
  });
});
