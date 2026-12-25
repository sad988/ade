import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdeDebateEngine } from "../server/debate-engine";
import { AdeRunStore } from "../server/store";
import type { AdeRun, PlanPieceId, WorkspaceTargetInput } from "../shared/contracts";
import { FORMAL_TASK_ID } from "../shared/formal";
import { DEBATE_THREAD_ID } from "../shared/forum";
import { type AdeSettings, adeSettingsSchema } from "../shared/settings";

type Role = "proposer" | "critic" | "synthesizer" | "executor" | "reviewer";
/** `tasks/critic` in the staged flow, `critic` in the classic flow and during execution. */
type TurnKey = `${PlanPieceId}/${Role}` | Role;
interface Turn {
  key: TurnKey;
  title: string;
  provider: string;
  agentId: string;
  prompt: string;
}
type Reply = string | { error: string };
/** Replies per kind of turn, used in order; afterwards the default reply of that kind. */
type Script = Partial<Record<TurnKey, Reply[]>>;

const API = "api-health";
const CLI = "cli-health";
const UNRESOLVED = "Vấn đề chưa giải quyết";
const VIETNAMESE = /[ăâđêôơưàáảãạèéẻẽẹìíỉĩịòóỏõọùúủũụỳýỷỹỵấầẩẫậắằẳẵặếềểễệốồổỗộớờởỡợứừửữự]/i;
const PIECE_LABELS: Record<PlanPieceId, string> = {
  requirements: "Yêu cầu",
  formal: "Tính chất AnTT",
  tasks: "Chia task",
  cross_check: "Kiểm tra chéo",
};

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Lets everything that does not wait on a held turn run. */
async function settle() {
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
}

async function makeWorkspace() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ade-staged-engine-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const wsDir = path.join(dir, "ws");
  await mkdir(wsDir, { recursive: true });
  await writeFile(path.join(wsDir, "README.md"), "# Demo", "utf8");
  return { wsDir, storeFile: path.join(dir, "runs.json") };
}

// ---------------------------------------------------------------------------
// Plan fixtures: REQ-1 <- api-health, FP-1; REQ-2 <- cli-health, FP-2
// ---------------------------------------------------------------------------

const requirementLines = (cli: string) => `- REQ-1: HTTP status\n- REQ-2: ${cli}`;
const SPEC = {
  title: "Status",
  markdown: `## Goal\nExpose status.\n## Constraints\nNo new dependency.\n## Requirement IDs\n${requirementLines("CLI status")}`,
};

const task = (wsDir: string, id: string, description: string) => {
  const req = id === CLI ? "REQ-2" : "REQ-1";
  return {
    id,
    title: `Build ${id}`,
    description,
    targetCwd: wsDir,
    useWorktree: false,
    requirementIds: [req],
    acceptanceCriteria: [`${req} works`],
    dependsOn: [],
  };
};
const property = (id: "FP-1" | "FP-2", statement: string) => ({
  id,
  statement,
  theorem: id === "FP-1" ? "http-safe" : "cli-safe",
  requirementIds: [id === "FP-1" ? "REQ-1" : "REQ-2"],
  codeRefs: ["status.ts#check"],
});

const proposal = (body: object) => `<ade_proposal>${JSON.stringify(body)}</ade_proposal>`;
const patch = (body: object) => `<ade_patch>${JSON.stringify(body)}</ade_patch>`;
const requirementsPart = () => proposal({ summary: "Status plan", spec: SPEC });
const tasksPart = (wsDir: string, api = "api v1", cli = "cli v1") =>
  proposal({ tasks: [task(wsDir, API, api), task(wsDir, CLI, cli)] });
const formalPart = (http = "http v1", cli = "cli v1") =>
  proposal({ formalProperties: [property("FP-1", http), property("FP-2", cli)] });

const changeReq2 = patch({
  spec: { sections: [{ op: "replace", heading: "Requirement IDs", markdown: requirementLines("CLI status as JSON") }] },
});
const replaceTask = (wsDir: string, id: string, description: string) =>
  patch({ tasks: [{ op: "replace", id, task: task(wsDir, id, description) }] });
const replaceProperty = (id: "FP-1" | "FP-2", statement: string) =>
  patch({ formalProperties: [{ op: "replace", id, property: property(id, statement) }] });

const critic = (verdict: "CONSENSUS" | "CONCERNS", concerns: object[] = []) =>
  `<ade_critic>${JSON.stringify({ verdict, summary: `Verdict ${verdict}`, concerns, suggestions: [] })}</ade_critic>`;
const AGREED = critic("CONSENSUS");
const objection = (text: string) => critic("CONCERNS", [{ text, severity: "blocking" }]);
const reopen = (requirementIds: string[], reason: string) =>
  `<ade_reopen>${JSON.stringify({ requirementIds, reason })}</ade_reopen>`;

function defaultReply(key: TurnKey, wsDir: string): string {
  if (key === "executor") return "Executed cleanly.";
  if (key === "reviewer") return `<ade_review>{"verdict":"APPROVED","summary":"Reviewed","issues":[]}</ade_review>`;
  if (key.endsWith("critic")) return AGREED;
  if (key.startsWith("requirements/")) return requirementsPart();
  if (key.startsWith("tasks/")) return tasksPart(wsDir);
  if (key.startsWith("formal/")) return formalPart();
  return proposal({
    summary: "Status plan",
    spec: SPEC,
    tasks: [task(wsDir, API, "api v1"), task(wsDir, CLI, "cli v1")],
    formalProperties: [property("FP-1", "http v1"), property("FP-2", "cli v1")],
  });
}

// ---------------------------------------------------------------------------
// Fake Paseo
// ---------------------------------------------------------------------------

function pieceOf(title: string, prompt: string): PlanPieceId | null {
  const labelled = (Object.keys(PIECE_LABELS) as PlanPieceId[]).filter((id) => title.includes(PIECE_LABELS[id]));
  if (labelled.length === 0) return null;
  if (labelled[0] === "formal") return "formal";
  // The main agent keeps the title of its first part, so its prompt says which part this turn is about.
  return promptPiece(prompt) ?? labelled[0]!;
}

function promptPiece(prompt: string): PlanPieceId | null {
  if (prompt.includes("cross-check of the whole plan")) return "cross_check";
  if (prompt.includes("requirements (`summary` and `spec`)")) return "requirements";
  return prompt.includes("task list (`tasks`)") ? "tasks" : null;
}

function keyOf(title: string, prompt: string): TurnKey {
  if (title.startsWith("[ADE Review]")) return "reviewer";
  const role = (["proposer", "critic", "synthesizer"] as const).find((r) => title.toLowerCase().includes(r));
  if (!role) return "executor";
  const piece = pieceOf(title, prompt);
  return piece ? `${piece}/${role}` : role;
}

function makeFakePaseo(wsDir: string, script: Script) {
  const turns: Turn[] = [];
  /** `start tasks/proposer`, `end tasks/proposer`, in the order they happened. */
  const events: string[] = [];
  const stopped = new Set<string>();
  const holds = new Map<TurnKey, { started: ReturnType<typeof deferred>; released: ReturnType<typeof deferred> }>();
  /** Keeps the next turn of this kind open until `release`. */
  const hold = (key: TurnKey) => {
    const gate = { started: deferred(), released: deferred() };
    holds.set(key, gate);
    cleanups.push(gate.released.resolve);
    return { started: gate.started.promise, release: gate.released.resolve };
  };

  let agentCount = 0;
  const makeAgent = (title: string, provider: string) => {
    const id = `agt_${++agentCount}`;
    const stop = deferred();
    // Paseo's handle can only archive; the other names cover an engine that goes through another API.
    const stopAgent = async () => {
      stopped.add(id);
      stop.resolve();
      return { archivedAt: "2026-12-25T00:00:00.000Z" };
    };
    return {
      id,
      async run(prompt: string) {
        const key = keyOf(title, prompt);
        turns.push({ key, title, provider, agentId: id, prompt });
        events.push(`start ${key}`);
        const next = script[key]?.shift() ?? defaultReply(key, wsDir);
        const gate = holds.get(key);
        if (gate) {
          holds.delete(key);
          gate.started.resolve();
          await Promise.race([gate.released.promise, stop.promise]);
        }
        events.push(`end ${key}`);
        const error = stopped.has(id) ? "Agent was archived." : typeof next === "string" ? null : next.error;
        return error === null
          ? { status: "idle" as const, final: null, error: null, lastMessage: next as string }
          : { status: "error" as const, final: null, error, lastMessage: null };
      },
      waitForFinish: async () => ({ status: "idle" as const, final: null, error: null, lastMessage: "" }),
      archive: stopAgent,
      cancel: stopAgent,
      interrupt: stopAgent,
      stop: stopAgent,
      subscribe: () => () => {},
      refresh: async () => null,
      timeline: { refetch: async () => ({ entries: [] }) },
    };
  };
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
  return { paseo, turns, events, stopped, hold };
}

interface Workspace {
  wsDir: string;
  storeFile: string;
}

async function boot(ws: Workspace, script: Script = {}, settings: Partial<AdeSettings> = {}) {
  const store = new AdeRunStore(ws.storeFile);
  await store.init();
  const { paseo, ...fake } = makeFakePaseo(ws.wsDir, script);
  const values = adeSettingsSchema.parse({
    memoryEnabled: false,
    hindsightEnabled: false,
    graphifyEnabled: false,
    inboxFolderEnabled: false,
    verificationMode: "antt",
    anttBinaryPath: path.join(ws.wsDir, "no-such-antt"),
    ...settings,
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
    await settle();
    await store.flush();
  };
  cleanups.push(stop);
  const of = (key: TurnKey) => fake.turns.filter((t) => t.key === key);
  return { ...fake, store, engine, stop, of };
}
type Booted = Awaited<ReturnType<typeof boot>>;

async function startRun(ade: Booted, wsDir: string, overrides: Record<string, unknown> = {}): Promise<string> {
  const target: WorkspaceTargetInput = {
    workspaceId: "wks_full",
    cwd: wsDir,
    name: "app",
    projectName: "app",
    isGit: false,
    targetRole: "full",
  };
  const run = await ade.engine.startRun({
    title: "Status run",
    goal: "Expose service status",
    targets: [target],
    knowledgePaths: [],
    referenceUrls: [],
    configOverrides: {
      planFlow: "staged",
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

/** The run waits at its n-th plan gate. */
const atPlanGate = (n = 1) => (run: AdeRun) =>
  run.status === "awaiting_plan_approval" &&
  run.pendingGate?.kind === "plan" &&
  run.gateHistory.filter((g) => g.kind === "plan").length === n - 1;

const planned = (run: AdeRun, id: string) => run.tasksPlan.find((t) => t.id === id);
const provable = (run: AdeRun, id: string) => run.formal?.properties.find((p) => p.id === id);
const piece = (run: AdeRun, id: PlanPieceId) => run.planStages?.pieces.find((p) => p.id === id);
/** The unit as it is stored in the draft, for byte-level comparison. */
function drafted(run: AdeRun, list: "tasks" | "formalProperties", id: string): string {
  const json = /<ade_proposal>([\s\S]*)<\/ade_proposal>/.exec(run.planStages?.draftText ?? "")?.[1] ?? "{}";
  const units = (JSON.parse(json) as Record<string, { id: string }[] | undefined>)[list] ?? [];
  return JSON.stringify(units.find((u) => u.id === id) ?? null);
}

/** Starts a run and stops it with both parallel drafters working. */
async function startInParallelPhase(ws: Workspace, script: Script = {}, overrides: Record<string, unknown> = {}) {
  const ade = await boot(ws, script);
  const tasks = ade.hold("tasks/proposer");
  const formal = ade.hold("formal/proposer");
  const runId = await startRun(ade, ws.wsDir, overrides);
  await Promise.all([tasks.started, formal.started]);
  return { ade, runId, tasks, formal };
}

describe("staged plan debate: happy path", () => {
  it("locks requirements, runs tasks and properties at the same time, then cross-checks", async () => {
    const ws = await makeWorkspace();
    const { ade, runId, tasks, formal } = await startInParallelPhase(ws);

    // Both drafters are working now, on locked requirements.
    const during = ade.store.get(runId)!;
    expect(piece(during, "requirements")).toMatchObject({ status: "locked", lockedBy: "consensus", version: 1 });
    expect(piece(during, "tasks")?.status).toBe("drafting");
    expect(piece(during, "formal")?.status).toBe("drafting");
    expect(ade.events.slice(0, 4)).toEqual([
      "start requirements/proposer",
      "end requirements/proposer",
      "start requirements/critic",
      "end requirements/critic",
    ]);
    tasks.release();
    formal.release();
    const run = await waitForRun(ade.store, runId, atPlanGate());

    for (const role of ["proposer", "critic"] as const) {
      expect(ade.of(`tasks/${role}`)).toHaveLength(1);
      expect(ade.of(`formal/${role}`)).toHaveLength(1);
      expect(ade.of(`tasks/${role}`)[0]!.agentId).not.toBe(ade.of(`formal/${role}`)[0]!.agentId);
    }
    expect(ade.of("cross_check/critic")).toHaveLength(1);
    expect(ade.events.slice(-2)).toEqual(["start cross_check/critic", "end cross_check/critic"]);
    expect(ade.turns).toHaveLength(7);

    expect(run.debateMessages.map((m) => `${m.piece}/${m.role}`).sort()).toEqual(ade.turns.map((t) => t.key).sort());
    expect(run.debateMessages.every((m) => m.status === "completed")).toBe(true);
    expect(run.planStages?.pieces.map((p) => [p.id, p.status]).sort()).toEqual(
      Object.keys(PIECE_LABELS).map((id) => [id, "locked"]).sort(),
    );
    const posts = run.forum.posts.filter((p) => p.threadId === DEBATE_THREAD_ID).map((p) => p.summary.toLowerCase());
    for (const label of Object.values(PIECE_LABELS)) {
      expect(posts.some((summary) => summary.includes(label.toLowerCase())), label).toBe(true);
    }
  });

  it("hands over the same plan a classic run would", async () => {
    const ws = await makeWorkspace();
    const planFrom = async (planFlow: string) => {
      const ade = await boot({ ...ws, storeFile: `${ws.storeFile}.${planFlow}` });
      const run = await waitForRun(ade.store, await startRun(ade, ws.wsDir, { planFlow }), atPlanGate());
      return {
        spec: { ...run.spec, id: "", updatedAt: "" },
        tasksPlan: run.tasksPlan,
        formal: run.formal,
        agreedPlanSummary: run.agreedPlanSummary,
        consensusReached: run.consensusReached,
      };
    };
    const staged = await planFrom("staged");
    expect(staged.tasksPlan.map((t) => t.id)).toEqual([FORMAL_TASK_ID, API, CLI]);
    expect(staged.formal?.properties.map((p) => p.id)).toEqual(["FP-1", "FP-2"]);
    expect(staged.consensusReached).toBe(true);
    expect(staged).toEqual(await planFrom("classic"));
  });
});

describe("staged plan debate: revision at the plan gate", () => {
  it("redoes only what is linked to the named requirement", async () => {
    const ws = await makeWorkspace();
    const ade = await boot(ws, {
      "requirements/proposer": [requirementsPart(), changeReq2],
      "tasks/proposer": [tasksPart(ws.wsDir), replaceTask(ws.wsDir, CLI, "cli v2")],
      "formal/proposer": [formalPart(), replaceProperty("FP-2", "cli v2")],
    });
    const runId = await startRun(ade, ws.wsDir);
    const before = await waitForRun(ade.store, runId, atPlanGate());
    ade.engine.resolveApproval({ runId, decision: "revise", note: "REQ-2: the CLI must print JSON" });
    const run = await waitForRun(ade.store, runId, atPlanGate(2));

    expect(ade.of("requirements/proposer")[1]!.prompt).toContain("the CLI must print JSON");
    expect(run.spec?.markdown).toContain("CLI status as JSON");
    for (const key of ["requirements/proposer", "tasks/proposer", "formal/proposer"] as const) {
      expect(ade.of(key), key).toHaveLength(2);
    }
    expect(planned(run, API)).toEqual(planned(before, API));
    expect(drafted(run, "tasks", API)).toBe(drafted(before, "tasks", API));
    expect(planned(run, CLI)?.description).toBe("cli v2");
    expect(provable(run, "FP-1")).toEqual(provable(before, "FP-1"));
    expect(drafted(run, "formalProperties", "FP-1")).toBe(drafted(before, "formalProperties", "FP-1"));
    expect(provable(run, "FP-2")?.statement).toBe("cli v2");
    expect(run.consensusReached).toBe(true);
    // A person asked for this one, so the automatic reopening is still available.
    expect(run.planStages?.autoReopens).toBe(0);
  });

  it("refuses a change to a task that is not linked to the reopened requirement", async () => {
    const ws = await makeWorkspace();
    const ade = await boot(
      ws,
      {
        "requirements/proposer": [requirementsPart(), changeReq2],
        "tasks/proposer": [
          tasksPart(ws.wsDir),
          tasksPart(ws.wsDir, "api rewritten", "cli v2"),
          tasksPart(ws.wsDir, "api v1", "cli v2"),
        ],
      },
      { verificationMode: "off" },
    );
    const runId = await startRun(ade, ws.wsDir);
    const before = await waitForRun(ade.store, runId, atPlanGate());
    ade.engine.resolveApproval({ runId, decision: "revise", note: "REQ-2: the CLI must print JSON" });
    const run = await waitForRun(ade.store, runId, atPlanGate(2));

    expect(ade.of("tasks/proposer")).toHaveLength(3);
    expect(ade.of("tasks/proposer")[2]!.prompt).toContain(API);
    expect(drafted(run, "tasks", API)).toBe(drafted(before, "tasks", API));
    expect(planned(run, CLI)?.description).toBe("cli v2");
  });

  it("redoes everything when the note names no requirement", async () => {
    const ws = await makeWorkspace();
    const ade = await boot(ws, {
      "requirements/proposer": [requirementsPart(), changeReq2],
      "tasks/proposer": [tasksPart(ws.wsDir), tasksPart(ws.wsDir, "api v2", "cli v2")],
      "formal/proposer": [formalPart(), formalPart("http v2", "cli v2")],
    });
    const runId = await startRun(ade, ws.wsDir);
    await waitForRun(ade.store, runId, atPlanGate());
    ade.engine.resolveApproval({ runId, decision: "revise", note: "Make the whole plan smaller" });
    const run = await waitForRun(ade.store, runId, atPlanGate(2));

    expect(ade.of("requirements/proposer")).toHaveLength(2);
    expect(ade.of("requirements/proposer")[1]!.prompt).toContain("Make the whole plan smaller");
    expect([planned(run, API)?.description, planned(run, CLI)?.description]).toEqual(["api v2", "cli v2"]);
    expect(run.formal?.properties.map((p) => p.statement)).toEqual(["http v2", "cli v2"]);
  });
});

describe("staged plan debate: restart, cancel and failure in the parallel phase", () => {
  it("does not draft locked requirements again after a restart", async () => {
    const ws = await makeWorkspace();
    const { ade: first, runId } = await startInParallelPhase(ws);
    await first.stop();

    const second = await boot(ws);
    await second.engine.start();
    const run = await waitForRun(second.store, runId, atPlanGate());
    expect(second.turns.filter((t) => t.key.startsWith("requirements/"))).toEqual([]);
    expect(piece(run, "requirements")?.version).toBe(1);
    expect(run.spec?.markdown).toContain("REQ-2: CLI status");
    // The new agent never saw the requirements, so its prompt has to carry them.
    expect(second.of("tasks/proposer").map((t) => t.prompt.includes("REQ-2: CLI status"))).toEqual([true]);
    expect(second.of("formal/proposer")).toHaveLength(1);
    expect(run.tasksPlan.map((t) => t.id)).toEqual([FORMAL_TASK_ID, API, CLI]);
  });

  it("keeps a parallel part that was already locked before the restart", async () => {
    const ws = await makeWorkspace();
    const first = await boot(ws, { "tasks/proposer": [tasksPart(ws.wsDir, "api before restart")] });
    const formal = first.hold("formal/proposer");
    const runId = await startRun(first, ws.wsDir);
    await formal.started;
    await waitForRun(first.store, runId, (r) => piece(r, "tasks")?.status === "locked");
    await first.stop();

    const second = await boot(ws);
    await second.engine.start();
    const run = await waitForRun(second.store, runId, atPlanGate());
    expect(second.turns.map((t) => t.key)).toEqual(["formal/proposer", "formal/critic", "cross_check/critic"]);
    expect(planned(run, API)?.description).toBe("api before restart");
  });

  it("stops both agents and starts nothing more when the run is canceled", async () => {
    const ws = await makeWorkspace();
    const { ade, runId } = await startInParallelPhase(ws);
    const turnsBefore = ade.turns.length;
    const working = [ade.of("tasks/proposer")[0]!.agentId, ade.of("formal/proposer")[0]!.agentId];
    ade.engine.cancelRun(runId);

    await vi.waitFor(() => expect([...ade.stopped]).toEqual(expect.arrayContaining(working)));
    await settle();
    expect(ade.store.get(runId)?.status).toBe("canceled");
    expect(ade.turns).toHaveLength(turnsBefore);
  });

  it("stops the other part and fails the run when one part fails for good", async () => {
    const ws = await makeWorkspace();
    const crash = { error: "Provider crashed while planning tasks" };
    const { ade, runId, tasks } = await startInParallelPhase(ws, { "tasks/proposer": [crash, crash, crash] });
    const formalAgent = ade.of("formal/proposer")[0]!.agentId;
    tasks.release();

    const run = await waitForRun(ade.store, runId, (r) => r.status === "failed");
    expect(run.error).toContain(crash.error);
    expect(ade.stopped).toContain(formalAgent);
    await settle();
    expect(ade.of("formal/critic")).toEqual([]);
    expect(ade.of("cross_check/critic")).toEqual([]);
  }, 20_000);
});

describe("staged plan debate: unresolved problems", () => {
  it("shows what the Synthesizer could not settle at the gate, also after a restart", async () => {
    const ws = await makeWorkspace();
    const concern = "The CLI exit code is undefined";
    const first = await boot(ws, {
      "tasks/critic": [objection(concern)],
      "tasks/synthesizer": [tasksPart(ws.wsDir, "api v1", "cli settled")],
    });
    const runId = await startRun(first, ws.wsDir, { maxDebateRounds: 1 });
    const gated = await waitForRun(first.store, runId, atPlanGate());

    expect(first.turns.filter((t) => t.key.endsWith("synthesizer")).map((t) => t.key)).toEqual(["tasks/synthesizer"]);
    expect(piece(gated, "tasks")).toMatchObject({ status: "locked", lockedBy: "synthesizer" });
    expect(piece(gated, "formal")).toMatchObject({ status: "locked", lockedBy: "consensus" });
    expect(planned(gated, CLI)?.description).toBe("cli settled");
    expect(gated.consensusReached).toBe(false);
    const expectShown = (run: AdeRun) => {
      const [, section = ""] = (run.pendingGate?.summary ?? "").split(UNRESOLVED);
      expect(section).toContain(concern);
    };
    expectShown(gated);
    await first.stop();

    const second = await boot(ws);
    await second.engine.start();
    await settle();
    expectShown(await waitForRun(second.store, runId, atPlanGate()));
    expect(second.turns).toEqual([]);
  });

  it("reopens a requirement once on its own and leaves the second request to the person", async () => {
    const ws = await makeWorkspace();
    const second = "REQ-2 still contradicts the constraints";
    const ade = await boot(
      ws,
      {
        "requirements/proposer": [requirementsPart(), changeReq2],
        "tasks/proposer": [tasksPart(ws.wsDir), replaceTask(ws.wsDir, CLI, "cli v2")],
        "tasks/critic": [
          `${AGREED}\n${reopen(["REQ-2"], "REQ-2 names no output format")}`,
          `${AGREED}\n${reopen(["REQ-2"], second)}`,
        ],
      },
      { verificationMode: "off" },
    );
    const run = await waitForRun(ade.store, await startRun(ade, ws.wsDir), atPlanGate());

    expect(ade.of("requirements/proposer")).toHaveLength(2);
    expect(ade.of("requirements/proposer")[1]!.prompt).toContain("REQ-2 names no output format");
    expect([planned(run, API)?.description, planned(run, CLI)?.description]).toEqual(["api v1", "cli v2"]);
    expect(run.planStages?.autoReopens).toBe(1);
    expect(run.consensusReached).toBe(false);
    const [, section = ""] = (run.pendingGate?.summary ?? "").split(UNRESOLVED);
    expect(section).toContain(second);
  });
});

describe("staged plan debate: when parts or the whole flow are off", () => {
  it("skips the properties when formal verification is off", async () => {
    const ws = await makeWorkspace();
    const ade = await boot(ws, {}, { verificationMode: "off" });
    const run = await waitForRun(ade.store, await startRun(ade, ws.wsDir), atPlanGate());
    expect(ade.turns.map((t) => t.key)).toEqual([
      "requirements/proposer",
      "requirements/critic",
      "tasks/proposer",
      "tasks/critic",
      "cross_check/critic",
    ]);
    expect(piece(run, "formal")).toBeUndefined();
    expect(run.formal ?? null).toBeNull();
    expect(run.tasksPlan.map((t) => t.id)).toEqual([API, CLI]);
  });

  const expectClassic = (ade: Booted, run: AdeRun) => {
    expect(ade.turns.map((t) => t.key)).toEqual(["proposer", "critic"]);
    expect(run.planStages).toBeUndefined();
    expect(run.debateMessages).toHaveLength(2);
    expect(run.debateMessages.filter((m) => "piece" in m)).toEqual([]);
    expect(run.tasksPlan.map((t) => t.id)).toEqual([FORMAL_TASK_ID, API, CLI]);
  };

  it("uses the classic flow and logs why when there is no spec", async () => {
    const ws = await makeWorkspace();
    const ade = await boot(ws);
    const run = await waitForRun(ade.store, await startRun(ade, ws.wsDir, { specMode: "off" }), atPlanGate());
    expectClassic(ade, run);
    const reasons = run.logs.filter((l) => VIETNAMESE.test(l.message) && /spec|đặc tả/i.test(l.message));
    expect(reasons.map((l) => l.message).join("\n")).toMatch(/classic|staged|planFlow|từng phần/i);
  });

  it.each([undefined, "classic"])("behaves as before when planFlow is %s", async (planFlow) => {
    const ws = await makeWorkspace();
    const ade = await boot(ws);
    expectClassic(ade, await waitForRun(ade.store, await startRun(ade, ws.wsDir, { planFlow }), atPlanGate()));
  });
});

describe("staged plan debate: people, quota and execution", () => {
  it("delivers a human reply to one Proposer and to the Critic of the same part", async () => {
    const ws = await makeWorkspace();
    const body = "Please keep the exit codes stable";
    const { ade, runId, tasks, formal } = await startInParallelPhase(ws, {
      "tasks/critic": [objection("Task needs a test")],
      "formal/critic": [objection("Property is vacuous")],
    });
    ade.engine.postHumanReply({ runId, threadId: DEBATE_THREAD_ID, body });
    tasks.release();
    formal.release();
    const run = await waitForRun(ade.store, runId, atPlanGate());

    expect(ade.of("tasks/proposer")).toHaveLength(2);
    expect(ade.of("formal/proposer")).toHaveLength(2);
    const told = ade.turns.filter((t) => t.prompt.includes(body)).map((t) => t.key.split("/"));
    expect(told.map(([, role]) => role)).toEqual(["proposer", "critic"]);
    expect(told[0]![0]).toBe(told[1]![0]);
    expect(run.forum.posts.find((p) => p.authorRole === "human")?.consumedAt).toBeTypeOf("string");
  });

  it("switches model in the part that ran out of quota and leaves the other part's agent alone", async () => {
    const ws = await makeWorkspace();
    const { ade, runId, tasks, formal } = await startInParallelPhase(ws, {
      "formal/proposer": ["Individual quota reached. Resets in 2h."],
      "tasks/critic": [objection("Task needs a test")],
    });
    formal.release();
    await vi.waitFor(() => expect(ade.of("formal/critic")).toHaveLength(1));
    tasks.release();
    const run = await waitForRun(ade.store, runId, atPlanGate());

    const [exhausted, takeover, ...more] = ade.of("formal/proposer");
    expect(more).toEqual([]);
    expect(exhausted!.provider).toBe("claude/opus");
    expect(takeover!.provider).toBe("google/gemini-3-pro");
    expect(takeover!.prompt).toContain("Model Fallback Handoff");
    const tasksTurns = ade.of("tasks/proposer");
    expect(tasksTurns.map((t) => t.provider)).toEqual(["claude/opus", "claude/opus"]);
    expect(new Set(tasksTurns.map((t) => t.agentId)).size).toBe(1);
    expect(ade.stopped).not.toContain(tasksTurns[0]!.agentId);
    // Nor may a restart move the other part to the new model.
    expect(run.roleOverrides?.proposer).toBeUndefined();
    expect(run.consensusReached).toBe(true);
  });

  it("executes an approved staged plan to completion", async () => {
    const ws = await makeWorkspace();
    const ade = await boot(ws, {}, { verificationMode: "off" });
    const runId = await startRun(ade, ws.wsDir);
    await waitForRun(ade.store, runId, atPlanGate());
    ade.engine.resolveApproval({ runId, decision: "approve" });
    const run = await waitForRun(ade.store, runId, (r) => r.status === "completed");

    expect(run.executions.map((e) => [e.taskId, e.status])).toEqual([
      [API, "completed"],
      [CLI, "completed"],
    ]);
    for (const id of [API, CLI]) expect(ade.of("executor").some((t) => t.title.includes(id)), id).toBe(true);
    expect(run.error).toBeUndefined();
  });
});
