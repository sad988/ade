import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdeDebateEngine, isRunGreen } from "../server/debate-engine";
import { AdeRunStore } from "../server/store";
import type { AdeRun, ProjectTargetInput, WorkspaceTargetInput } from "../shared/contracts";
import { FORMAL_TASK_ID } from "../shared/formal";
import { type AdeSettings, adeSettingsSchema } from "../shared/settings";

const run$ = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
  (await run$("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd })).stdout.trim();

type Role = "proposer" | "critic" | "synthesizer" | "executor" | "reviewer";
interface Turn {
  role: Role;
  /** The task id for an executor, otherwise the role. */
  key: string;
  agentId: string;
  workspaceId: string;
  cwd: string;
  prompt: string;
  /** Other agents at work when this turn started. */
  beside: string[];
  /** Positions in one common order of all starts and ends. */
  start: number;
  end: number | null;
}
/** Replies per turn key, used in order; afterwards the default reply. */
type Script = Record<string, string[]>;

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
  for (let i = 0; i < 100; i++) await new Promise((r) => setImmediate(r));
}

// ---------------------------------------------------------------------------
// Plan and review fixtures
// ---------------------------------------------------------------------------

interface TaskSpec {
  id: string;
  files?: string[];
  dependsOn?: string[];
  useWorktree?: boolean;
  targetCwd?: string;
}
const API: TaskSpec = { id: "api", files: ["src/api.ts"] };
const CLI: TaskSpec = { id: "cli", files: ["src/cli.ts"] };
const WEB: TaskSpec = { id: "web", files: ["src/web.ts"] };
const THREE = [API, CLI, WEB];
const IDS = THREE.map((t) => t.id);

const proposal = (cwd: string, tasks: readonly TaskSpec[]) =>
  `<ade_proposal>${JSON.stringify({
    summary: "Status plan",
    spec: { title: "Status", markdown: "## Goal\nExpose status.\n## Requirement IDs\n- REQ-1: status" },
    tasks: tasks.map((t) => ({
      title: `Build ${t.id}`,
      description: `Write the ${t.id} code`,
      targetCwd: cwd,
      useWorktree: false,
      requirementIds: ["REQ-1"],
      acceptanceCriteria: [`${t.id} works`],
      dependsOn: [],
      ...t,
    })),
  })}</ade_proposal>`;

const critic = (verdict: "CONSENSUS" | "CONCERNS", concerns: object[] = []) =>
  `<ade_critic>${JSON.stringify({ verdict, summary: verdict, concerns, suggestions: [] })}</ade_critic>`;
const review = (verdict: "APPROVED" | "CHANGES_REQUESTED", issues: ({ taskId: string; text: string } | string)[] = []) =>
  `<ade_review>${JSON.stringify({ verdict, summary: `Verdict ${verdict}`, issues })}</ade_review>`;
const APPROVED = review("APPROVED");
const BUG = "The exit code is always 0";
/** The review names the task that owns the problem. */
const cliBug = () => review("CHANGES_REQUESTED", [{ taskId: "cli", text: BUG }]);
const report = (id: string) => `Report of ${id}: done.`;

// ---------------------------------------------------------------------------
// Fake Paseo: what the daemon keeps while ADE restarts lives in the World
// ---------------------------------------------------------------------------

interface World {
  /** The user's checkout. */
  repo: string;
  dir: string;
  storeFile: string;
  tasks: readonly TaskSpec[];
  workspaces: Map<string, string>;
  /** Directories of the created worktrees. */
  worktrees: string[];
  agents: Map<string, { title: string; provider: string; workspaceId: string }>;
  /** Agents in the middle of a turn. They stay at work when ADE restarts. */
  working: Set<string>;
  /** `reload` fails, so an agent can only be stopped by archiving it. */
  noReload?: boolean;
  /** So many of the next worktrees cannot be created. */
  failWorktrees: number;
}

async function makeWorld(tasks: readonly TaskSpec[], options: { git?: boolean } = {}): Promise<World> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ade-fast-engine-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "repo");
  await mkdir(path.join(repo, "src"), { recursive: true });
  await writeFile(path.join(repo, "README.md"), "# Demo", "utf8");
  for (const file of tasks.flatMap((t) => t.files ?? []).filter((f) => !f.endsWith("/"))) {
    await writeFile(path.join(repo, file), "// old\n", "utf8");
  }
  if (options.git) {
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-q", "-m", "init");
  }
  return {
    repo,
    dir,
    storeFile: path.join(dir, "runs.json"),
    tasks,
    workspaces: new Map([["wks_user", repo]]),
    worktrees: [],
    agents: new Map(),
    working: new Set(),
    failWorktrees: 0,
  };
}

function makeFakePaseo(world: World, script: Script, failCreate: ReadonlySet<string>) {
  const turns: Turn[] = [];
  const stopped = new Set<string>();
  const holds = new Map<string, { started: ReturnType<typeof deferred>; released: ReturnType<typeof deferred> }>();
  let clock = 0;
  /** Keeps the next turn with this key open until `release`. */
  const hold = (key: string) => {
    const gate = { started: deferred(), released: deferred() };
    holds.set(key, gate);
    cleanups.push(gate.released.resolve);
    return { started: gate.started.promise, release: gate.released.resolve };
  };

  const identify = (title: string, provider: string): Pick<Turn, "role" | "key"> => {
    const planner = (["proposer", "critic", "synthesizer"] as const).find((r) => title.toLowerCase().includes(r));
    if (planner) return { role: planner, key: planner };
    // Only the reviewer runs on this provider.
    if (provider.startsWith("google/")) return { role: "reviewer", key: "reviewer" };
    return { role: "executor", key: world.tasks.find((t) => title.includes(`Build ${t.id}`))?.id ?? "executor" };
  };

  const agentRef = (id: string) => {
    const known = world.agents.get(id);
    if (!known) throw new Error(`Unknown agent ${id}`);
    const cwd = world.workspaces.get(known.workspaceId)!;
    const who = identify(known.title, known.provider);
    const stop = deferred();
    const stopAgent = async () => {
      stopped.add(id);
      world.working.delete(id);
      stop.resolve();
      return { archivedAt: "2026-12-25T00:00:00.000Z" };
    };
    const defaultReply = async () => {
      if (who.role === "reviewer") return APPROVED;
      if (who.role === "critic") return critic("CONSENSUS");
      if (who.role !== "executor") return proposal(world.repo, world.tasks);
      const file = world.tasks.find((t) => t.id === who.key)?.files?.[0];
      if (file && !file.endsWith("/")) await writeFile(path.join(cwd, file), `// new ${who.key}\n`, "utf8");
      return report(who.key);
    };
    return {
      id,
      async run(prompt: string) {
        const turn: Turn = { ...who, agentId: id, workspaceId: known.workspaceId, cwd, prompt, beside: [...world.working], start: ++clock, end: null };
        turns.push(turn);
        world.working.add(id);
        const reply = script[who.key]?.shift();
        const gate = holds.get(who.key);
        if (gate) {
          holds.delete(who.key);
          gate.started.resolve();
          await Promise.race([gate.released.promise, stop.promise]);
        }
        const lastMessage = stopped.has(id) ? null : (reply ?? (await defaultReply()));
        turn.end = ++clock;
        world.working.delete(id);
        return lastMessage === null
          ? { status: "error" as const, final: null, error: "Agent was archived.", lastMessage }
          : { status: "idle" as const, final: null, error: null, lastMessage };
      },
      waitForFinish: async () => ({ status: "idle" as const, final: null, error: null, lastMessage: "" }),
      archive: stopAgent,
      cancel: stopAgent,
      interrupt: stopAgent,
      stop: stopAgent,
      subscribe: () => () => {},
      refresh: async () => ({ agent: { status: world.working.has(id) ? "running" : "idle", pendingPermissions: [] } }),
      reload: async () => {
        if (world.noReload) throw new Error("reload is not supported");
        world.working.delete(id);
        return { agent: { status: "idle", pendingPermissions: [] } };
      },
      timeline: { refetch: async () => ({ entries: [] }) },
    };
  };

  const workspace = (id: string) => {
    const directory = world.workspaces.get(id);
    if (!directory) throw new Error(`Unknown workspace ${id}`);
    return {
      id,
      name: id,
      directory,
      agents: {
        create: async (o: { title?: string; config?: { provider?: string } }) => {
          const title = o.title ?? "agent";
          const provider = o.config?.provider ?? "unknown/unknown";
          const { key } = identify(title, provider);
          // Fails the task at once; a failing turn would be retried with real delays.
          if (failCreate.has(key)) throw new Error(`Cannot start an agent for ${key}`);
          const agentId = `agt_${world.agents.size + 1}`;
          world.agents.set(agentId, { title, provider, workspaceId: id });
          return agentRef(agentId);
        },
      },
      archive: async () => ({ archivedAt: "2026-12-25T00:00:00.000Z" }),
    };
  };
  const createWorkspace = async (o: { source: { kind: string; cwd?: string; path?: string; branchName?: string } }) => {
    const id = `wks_created_${world.workspaces.size}`;
    if (o.source.kind !== "worktree") {
      world.workspaces.set(id, o.source.path ?? o.source.cwd ?? world.repo);
      return workspace(id);
    }
    if (world.failWorktrees > 0) {
      world.failWorktrees -= 1;
      throw new Error("Disk is full");
    }
    const directory = path.join(world.dir, `worktree-${world.worktrees.length + 1}`);
    await git(o.source.cwd!, "worktree", "add", "-q", "-b", o.source.branchName ?? id, directory);
    world.worktrees.push(directory);
    world.workspaces.set(id, directory);
    const gate = holds.get("worktree");
    if (gate) {
      holds.delete("worktree");
      gate.started.resolve();
      await gate.released.promise;
    }
    return workspace(id);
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
  const paseo = {
    providers: {
      waitForReady: async () => ({ entries }),
      snapshot: async () => ({ entries }),
      listModels: async () => ({ models: [] }),
    },
    workspaces: {
      ref: workspace,
      create: createWorkspace,
      open: async (cwd: string) => workspace([...world.workspaces].find(([, dir]) => dir === cwd)?.[0] ?? "wks_user"),
    },
    agents: { ref: agentRef, list: async () => ({ entries: [] }) },
    projects: { list: async () => ({ requestId: "r1", projects: [] }) },
  };
  return { paseo, turns, stopped, hold };
}

interface BootOptions {
  script?: Script;
  failCreate?: string[];
  settings?: Partial<AdeSettings>;
}

async function boot(world: World, options: BootOptions = {}) {
  const store = new AdeRunStore(world.storeFile);
  await store.init();
  const { paseo, ...fake } = makeFakePaseo(world, options.script ?? {}, new Set(options.failCreate));
  const values = adeSettingsSchema.parse({
    memoryEnabled: false,
    hindsightEnabled: false,
    graphifyEnabled: false,
    inboxFolderEnabled: false,
    deliveryMode: "branch",
    ...options.settings,
  });
  /** Deadlines the engine asked for, in minutes. */
  const deadlines: number[] = [];
  const engine = new AdeDebateEngine({
    paseo: paseo as never,
    store,
    settings: {
      read: async () => ({ status: "ready" as const, revision: "1", values }),
      subscribe: () => () => {},
    } as never,
    notifications: { send: async () => ({ status: "sent" as const }) } as never,
    // A gate that wrongly has a deadline decides by itself at once.
    resolveTimeoutMs: (minutes) => {
      deadlines.push(minutes);
      return 1;
    },
  });
  const stop = async () => {
    engine.dispose();
    await settle();
    await store.flush();
  };
  cleanups.push(stop);
  const of = (role: Role) => fake.turns.filter((t) => t.role === role);
  /** Keys of the turns that execute or review, in start order. */
  const work = () => fake.turns.filter((t) => t.role === "executor" || t.role === "reviewer").map((t) => t.key);
  const running = () => of("executor").filter((t) => t.end === null).map((t) => t.key);
  return { ...fake, store, engine, stop, of, work, running, deadlines };
}
type Booted = Awaited<ReturnType<typeof boot>>;

interface StartOptions {
  config?: Record<string, unknown>;
  isGit?: boolean;
  /** ADE makes the workspace itself instead of getting the user's checkout. */
  viaProject?: boolean;
  moreTargets?: WorkspaceTargetInput[];
}

async function startRun(ade: Booted, world: World, options: StartOptions = {}): Promise<string> {
  const isGit = options.isGit ?? false;
  const target: WorkspaceTargetInput = {
    workspaceId: "wks_user",
    cwd: world.repo,
    name: "app",
    projectName: "app",
    isGit,
    targetRole: "full",
  };
  const project: ProjectTargetInput = {
    projectId: "prj_app",
    projectName: "app",
    rootPath: world.repo,
    isGit,
    targetRole: "full",
  };
  const run = await ade.engine.startRun({
    title: "Status run",
    goal: "Expose service status",
    targets: options.viaProject ? [] : [target, ...(options.moreTargets ?? [])],
    ...(options.viaProject ? { projectTargets: [project] } : {}),
    knowledgePaths: [],
    referenceUrls: [],
    configOverrides: {
      speedMode: "fast",
      maxReviewCycles: 2,
      autoCreateWorktree: true,
      requirePlanApproval: false,
      requireFinalApproval: true,
      finalAutoApproveIfGreen: true,
      approvalTimeoutMinutes: 0,
      specMode: "embedded",
      proposerProvider: "claude/opus",
      criticProvider: "openai/gpt-5.2",
      synthesizerProvider: "claude/opus",
      executorProvider: "claude/opus",
      reviewerProvider: "google/gemini-3-pro",
      ...options.config,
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

const completed = (run: AdeRun) => run.status === "completed";
/** The run waits at its n-th final gate. */
const atFinalGate = (n = 1) => (run: AdeRun) =>
  run.status === "awaiting_final_approval" &&
  run.pendingGate?.kind === "final" &&
  run.gateHistory.filter((g) => g.kind === "final").length === n - 1;
const execution = (run: AdeRun, id: string) => run.executions.find((e) => e.taskId === id);
const statuses = (run: AdeRun) => Object.fromEntries(run.executions.map((e) => [e.taskId, e.status]));
const verdicts = (run: AdeRun) => run.executions.map((e) => e.lastReviewVerdict);

/** Every task was approved by the review of the whole job and nothing is left to decide. */
function expectAllApproved(run: AdeRun, ids: readonly string[] = IDS) {
  expect(statuses(run)).toEqual(Object.fromEntries(ids.map((id) => [id, "completed"])));
  expect(verdicts(run)).toEqual(ids.map(() => "APPROVED"));
  expect(run.fastReview).toMatchObject({ status: "approved", issues: [] });
  expect(isRunGreen(run)).toBe(true);
}

/** Starts a run and stops it with the three independent tasks working. */
async function startWithTasksRunning(world: World, options: StartOptions = {}, bootOptions: BootOptions = {}) {
  const ade = await boot(world, bootOptions);
  const held = Object.fromEntries(IDS.map((id) => [id, ade.hold(id)]));
  const runId = await startRun(ade, world, options);
  await Promise.all(Object.values(held).map((h) => h.started));
  return { ade, runId, held, releaseAll: () => Object.values(held).forEach((h) => h.release()) };
}

describe("fast mode: parallel tasks in one worktree", () => {
  it.each([
    { source: "the user's own checkout", viaProject: false },
    { source: "a project ADE makes the worktree for", viaProject: true },
  ])("runs independent tasks together and reviews once, starting from $source", async ({ viaProject }) => {
    const plan = [{ ...API, useWorktree: true }, CLI, WEB];
    const world = await makeWorld(plan, { git: true });
    const { ade, runId, releaseAll } = await startWithTasksRunning(world, { isGit: true, viaProject });
    // All three started and none has finished.
    expect(ade.running().sort()).toEqual(IDS);
    expect(ade.of("reviewer")).toEqual([]);
    releaseAll();
    const run = await waitForRun(ade.store, runId, completed);

    expect(world.worktrees).toHaveLength(1);
    const worktree = world.worktrees[0]!;
    expect([...ade.of("executor"), ...ade.of("reviewer")].map((t) => t.cwd)).toEqual([...IDS, "review"].map(() => worktree));
    expect(new Set(ade.of("executor").map((t) => t.agentId)).size).toBe(3);
    expect(run.executions.map((e) => e.executionCwd)).toEqual(IDS.map(() => worktree));
    // The user's own checkout stays as it was.
    expect(await git(world.repo, "status", "--porcelain")).toBe("");

    expect(ade.work()).toHaveLength(4);
    expect(ade.of("reviewer")).toHaveLength(1);
    const [reviewer] = ade.of("reviewer");
    for (const turn of ade.of("executor")) expect(turn.end).toBeLessThan(reviewer!.start);
    for (const id of IDS) expect(reviewer!.prompt).toContain(id);
    expectAllApproved(run);
    expect(run.gateHistory.at(-1)).toMatchObject({ kind: "final", decision: "auto_approved" });
    for (const id of IDS) {
      const changed = (execution(run, id)?.diffFiles ?? []).join("\n");
      expect(changed).toContain(`src/${id}.ts`);
      for (const other of IDS.filter((o) => o !== id)) expect(changed).not.toContain(`src/${other}.ts`);
    }
  });

  it("stops at the final gate when a person has to approve", async () => {
    const world = await makeWorld(THREE);
    const ade = await boot(world);
    const runId = await startRun(ade, world, { config: { finalAutoApproveIfGreen: false } });
    const run = await waitForRun(ade.store, runId, atFinalGate());
    expectAllApproved(run);
    ade.engine.resolveApproval({ runId, decision: "approve" });
    await waitForRun(ade.store, runId, completed);
    expect(ade.work()).toHaveLength(4);
  });

  it("completes a green run that has no final gate", async () => {
    const world = await makeWorld(THREE);
    const ade = await boot(world);
    const runId = await startRun(ade, world, { config: { requireFinalApproval: false } });
    expectAllApproved(await waitForRun(ade.store, runId, completed));
  });

  it("runs the contract task first and its dependents together afterwards", async () => {
    const types: TaskSpec = { id: "types", files: ["src/types.ts"] };
    const plan = [types, { ...API, dependsOn: ["types"] }, { ...CLI, dependsOn: ["types"] }];
    const world = await makeWorld(plan, { git: true });
    const ade = await boot(world);
    const [contract, api, cli] = [ade.hold("types"), ade.hold("api"), ade.hold("cli")];
    const runId = await startRun(ade, world, { isGit: true });
    await contract.started;
    await settle();
    expect(ade.running()).toEqual(["types"]);
    contract.release();
    await Promise.all([api.started, cli.started]);
    expect(ade.running().sort()).toEqual(["api", "cli"]);
    for (const turn of ade.of("executor").slice(1)) expect(turn.prompt).toContain(report("types"));
    api.release();
    cli.release();
    const run = await waitForRun(ade.store, runId, completed);

    expect(world.worktrees).toHaveLength(1);
    expect(new Set(ade.of("executor").map((t) => t.cwd))).toEqual(new Set(world.worktrees));
    expect(ade.of("reviewer")).toHaveLength(1);
    expectAllApproved(run, ["types", "api", "cli"]);
  });
});

describe("fast mode: the shared worktree", () => {
  const branches = (run: AdeRun) => new Set(run.executions.map((e) => e.branchName));

  it("never works in the user's checkout although ADE made a plain workspace for it", async () => {
    const world = await makeWorld(THREE, { git: true });
    world.failWorktrees = 1;
    const ade = await boot(world);
    const run = await waitForRun(ade.store, await startRun(ade, world, { isGit: true, viaProject: true }), completed);
    expect(run.targets[0]!.cwd).toBe(world.repo);
    expect(world.worktrees).toHaveLength(1);
    expect(new Set(ade.of("executor").map((t) => t.cwd))).toEqual(new Set(world.worktrees));
    expect(await git(world.repo, "status", "--porcelain")).toBe("");
    expect([...branches(run)]).toEqual([await git(world.worktrees[0]!, "branch", "--show-current")]);
  });

  it("fails instead of using the user's checkout when no worktree can be made", async () => {
    const world = await makeWorld(THREE, { git: true });
    world.failWorktrees = 99;
    const ade = await boot(world);
    const runId = await startRun(ade, world, { isGit: true, config: { requireFinalApproval: false } });
    const run = await waitForRun(ade.store, runId, (r) => r.status === "failed");
    expect(statuses(run)).toEqual({ api: "failed", cli: "failed", web: "failed" });
    expect(execution(run, "api")?.error).toContain("Disk is full");
    expect(ade.work()).toEqual([]);
  });

  it("makes another one when a restart interrupted the first", async () => {
    const world = await makeWorld(THREE, { git: true });
    const first = await boot(world);
    const creating = first.hold("worktree");
    const runId = await startRun(first, world, { isGit: true });
    await creating.started;
    await first.stop();

    const second = await boot(world);
    await second.engine.start();
    const run = await waitForRun(second.store, runId, completed);
    expect(world.worktrees).toHaveLength(2);
    expect(new Set(second.of("executor").map((t) => t.cwd))).toEqual(new Set([world.worktrees[1]]));
    expect([...branches(run)]).toEqual([expect.stringMatching(/-fast-1-2$/)]);
    expect(await git(world.repo, "status", "--porcelain")).toBe("");
    expectAllApproved(run);
  });

  it("lists files without owner on the last task, as they are after the review", async () => {
    const world = await makeWorld(THREE, { git: true });
    const ade = await boot(world);
    const reviewing = ade.hold("reviewer");
    const runId = await startRun(ade, world, { isGit: true });
    await reviewing.started;
    await writeFile(path.join(world.worktrees[0]!, "src", "late.ts"), "// late\n", "utf8");
    reviewing.release();
    const run = await waitForRun(ade.store, runId, completed);
    expect(run.executions.map((e) => e.diffFiles?.some((line) => line.includes("src/late.ts")))).toEqual([false, false, true]);
  });

  it("reviews a repository and its subdirectory one after the other", async () => {
    const world = await makeWorld([API]);
    const inner = path.join(world.repo, "src");
    world.tasks = [API, { id: "cli", files: ["cli.ts"], targetCwd: inner }];
    world.workspaces.set("wks_inner", inner);
    const ade = await boot(world);
    const reviewing = ade.hold("reviewer");
    const runId = await startRun(ade, world, {
      moreTargets: [{ workspaceId: "wks_inner", cwd: inner, name: "inner", projectName: "inner", isGit: false, targetRole: "full" }],
    });
    await reviewing.started;
    await settle();
    expect(ade.of("reviewer")).toHaveLength(1);
    reviewing.release();
    const run = await waitForRun(ade.store, runId, completed);
    const [one, two] = ade.of("reviewer");
    expect([one!.cwd, two!.cwd]).toEqual([world.repo, inner]);
    expect(one!.end).toBeLessThan(two!.start);
    expectAllApproved(run, ["api", "cli"]);
  });
});

describe("fast mode: file ownership", () => {
  it("never runs tasks with overlapping files at the same time", async () => {
    const world = await makeWorld([API, { id: "routes", files: ["src/"] }, { id: "docs", files: ["README.md"] }]);
    const ade = await boot(world);
    const [api, docs] = [ade.hold("api"), ade.hold("docs")];
    const runId = await startRun(ade, world);
    await Promise.all([api.started, docs.started]);
    await settle();
    expect(ade.running().sort()).toEqual(["api", "docs"]);

    // A free slot is not enough: the conflicting task is still running.
    docs.release();
    await waitForRun(ade.store, runId, (r) => execution(r, "docs")?.status === "completed");
    await settle();
    expect(ade.of("executor").map((t) => t.key).sort()).toEqual(["api", "docs"]);
    api.release();
    expectAllApproved(await waitForRun(ade.store, runId, completed), ["api", "routes", "docs"]);

    const turn = (key: string) => ade.of("executor").find((t) => t.key === key)!;
    expect(turn("api").end).toBeLessThan(turn("routes").start);
  });

  it.each([
    { position: "first", plan: [{ id: "any" }, API, CLI] },
    { position: "last", plan: [API, CLI, { id: "any" }] },
  ])("runs a task without files alone when it is planned $position", async ({ plan }) => {
    const world = await makeWorld(plan);
    const ade = await boot(world);
    const held = new Map(plan.map((t) => [t.id, ade.hold(t.id)]));
    const runId = await startRun(ade, world);
    const seen: string[][] = [];
    while (held.size > 0) {
      await vi.waitFor(() => expect(ade.running()).not.toEqual([]));
      await settle();
      const now = ade.running().sort();
      seen.push(now);
      for (const id of now) {
        held.get(id)?.release();
        held.delete(id);
      }
      await vi.waitFor(() => expect(ade.running().some((id) => now.includes(id))).toBe(false));
    }
    expect(seen).toHaveLength(2);
    expect(seen).toEqual(expect.arrayContaining([["any"], ["api", "cli"]]));
    expectAllApproved(await waitForRun(ade.store, runId, completed), plan.map((t) => t.id));
  });
});

describe("fast mode: the review of the whole job", () => {
  it("sends an issue to its owner only and confirms once", async () => {
    const world = await makeWorld(THREE);
    const ade = await boot(world, { script: { reviewer: [cliBug()] } });
    const run = await waitForRun(ade.store, await startRun(ade, world), completed);

    expect(ade.work().slice(3)).toEqual(["reviewer", "cli", "reviewer"]);
    const [first, confirm] = ade.of("reviewer");
    const [built, fix] = ade.of("executor").filter((t) => t.key === "cli");
    expect(fix!.agentId).toBe(built!.agentId);
    expect(fix!.prompt).toContain(BUG);
    expect(confirm!.agentId).toBe(first!.agentId);
    expect(confirm!.prompt).toContain(BUG);
    expect(first!.end).toBeLessThan(fix!.start);
    expect(fix!.end).toBeLessThan(confirm!.start);
    expectAllApproved(run);
  });

  it("gives an issue without an owner to one executor", async () => {
    const world = await makeWorld(THREE);
    const ade = await boot(world, { script: { reviewer: [review("CHANGES_REQUESTED", [BUG])] } });
    const run = await waitForRun(ade.store, await startRun(ade, world), completed);
    expect(ade.turns.slice(-3).map((t) => t.role)).toEqual(["reviewer", "executor", "reviewer"]);
    expect(ade.of("executor")).toHaveLength(4);
    expect(ade.of("executor")[3]!.prompt).toContain(BUG);
    expectAllApproved(run);
  });

  it("waits for a person without a deadline when the issue is still there", async () => {
    const world = await makeWorld(THREE);
    const first = await boot(world, { script: { reviewer: [cliBug(), cliBug()] } });
    const runId = await startRun(first, world, {
      config: { approvalTimeoutMinutes: 5, onFinalTimeout: "auto_approve" },
    });
    const run = await waitForRun(first.store, runId, atFinalGate());

    expect(first.work().slice(3)).toEqual(["reviewer", "cli", "reviewer"]);
    expect(verdicts(run)).toContain("CHANGES_REQUESTED");
    expect(execution(run, "cli")?.lastReviewVerdict).toBe("CHANGES_REQUESTED");
    expect(run.fastReview?.status).toBe("changes_requested");
    expect(run.fastReview?.issues.join("\n")).toContain(BUG);
    expect(isRunGreen(run)).toBe(false);
    const expectNoDeadline = (r: AdeRun) => {
      expect(r.pendingGate?.expiresAt).toBeUndefined();
      expect(r.pendingGate?.timeoutAction ?? "keep_waiting").toBe("keep_waiting");
    };
    expectNoDeadline(run);
    await settle();
    expect(first.deadlines).toEqual([]);
    expect(atFinalGate()(first.store.get(runId)!)).toBe(true);

    await first.stop();
    const second = await boot(world);
    await second.engine.start();
    await settle();
    expectNoDeadline(await waitForRun(second.store, runId, atFinalGate()));
    expect(second.turns).toEqual([]);
    second.engine.resolveApproval({ runId, decision: "approve" });
    await waitForRun(second.store, runId, completed);
  });

  it("fails and says why when nobody is there to accept open issues", async () => {
    const world = await makeWorld(THREE);
    const ade = await boot(world, { script: { reviewer: [cliBug(), cliBug()] } });
    const runId = await startRun(ade, world, { config: { requireFinalApproval: false } });
    const run = await waitForRun(ade.store, runId, (r) => r.status === "failed");
    expect(run.error).toMatch(/review/i);
    expect(ade.work().slice(3)).toEqual(["reviewer", "cli", "reviewer"]);
  });

  it("still reviews the rest when a task failed, and the run is not green", async () => {
    const world = await makeWorld([API, { ...CLI, dependsOn: ["api"] }, WEB]);
    const ade = await boot(world, { failCreate: ["api"] });
    const run = await waitForRun(ade.store, await startRun(ade, world), atFinalGate());
    expect(statuses(run)).toEqual({ api: "failed", cli: "skipped", web: "completed" });
    expect(ade.work()).toEqual(["web", "reviewer"]);
    expect(execution(run, "web")?.lastReviewVerdict).toBe("APPROVED");
    expect(isRunGreen(run)).toBe(false);
  });
});

describe("fast mode: restart and cancel", () => {
  it("runs only the unfinished tasks again after a restart in the code phase", async () => {
    const world = await makeWorld(THREE, { git: true });
    const { ade: first, runId, held } = await startWithTasksRunning(world, { isGit: true });
    held.api!.release();
    await waitForRun(first.store, runId, (r) => execution(r, "api")?.status === "completed");
    await first.stop();
    expect(first.of("reviewer")).toEqual([]);

    const second = await boot(world);
    await second.engine.start();
    const run = await waitForRun(second.store, runId, completed);
    expect(second.of("executor").map((t) => t.key).sort()).toEqual(["cli", "web"]);
    expect(second.of("reviewer")).toHaveLength(1);
    expect(second.work().at(-1)).toBe("reviewer");
    expect(world.worktrees).toHaveLength(1);
    expect(new Set(second.turns.map((t) => t.cwd))).toEqual(new Set(world.worktrees));
    expectAllApproved(run);
  });

  it("starts the review over after a restart, without running a task again", async () => {
    const world = await makeWorld(THREE);
    const first = await boot(world);
    const reviewing = first.hold("reviewer");
    const runId = await startRun(first, world);
    await reviewing.started;
    await first.stop();

    const second = await boot(world);
    await second.engine.start();
    const run = await waitForRun(second.store, runId, completed);
    expect(second.work()).toEqual(["reviewer"]);
    for (const id of IDS) expect(second.of("reviewer")[0]!.prompt).toContain(id);
    expectAllApproved(run);
  });

  it.each([
    { how: "is interrupted and goes on", noReload: false },
    { how: "is replaced when it cannot be interrupted", noReload: true },
  ])("an agent that was fixing when ADE restarted $how", async ({ noReload }) => {
    const world = await makeWorld(THREE);
    world.noReload = noReload;
    const first = await boot(world, { script: { reviewer: [cliBug()] } });
    const reviewing = first.hold("reviewer");
    const runId = await startRun(first, world);
    await reviewing.started;
    const fixing = first.hold("cli");
    reviewing.release();
    await fixing.started;
    await first.stop();
    const old = first.of("executor").at(-1)!;
    expect([...world.working]).toEqual([old.agentId]);

    const second = await boot(world, { script: { reviewer: [cliBug()] } });
    await second.engine.start();
    expectAllApproved(await waitForRun(second.store, runId, completed));
    expect(second.work()).toEqual(["reviewer", "cli", "reviewer"]);
    // Nobody edits while the reviewer reads.
    expect(second.turns.map((t) => t.beside)).toEqual([[], [], []]);
    const fix = second.of("executor")[0]!;
    if (noReload) {
      expect(second.stopped).toContain(old.agentId);
      expect(fix.agentId).not.toBe(old.agentId);
      for (const part of ["You take over task cli", "Write the cli code", report("cli"), BUG]) expect(fix.prompt).toContain(part);
    } else {
      expect(second.stopped.size).toBe(0);
      expect(fix.agentId).toBe(old.agentId);
      expect(fix.prompt).not.toContain("You take over");
    }
  });

  it("stops without a review when canceled while tasks run", async () => {
    const world = await makeWorld(THREE);
    const { ade, runId, releaseAll } = await startWithTasksRunning(world);
    ade.engine.cancelRun(runId);
    releaseAll();
    await waitForRun(ade.store, runId, (r) => r.status === "canceled");
    await settle();
    expect(ade.store.get(runId)?.status).toBe("canceled");
    expect(ade.work().sort()).toEqual(IDS);
  });
});

describe("fast mode: revision at the final gate", () => {
  const NOTE = "Rename the status command to health";
  const gated = { config: { finalAutoApproveIfGreen: false } };

  it("gives the note to one executor and reviews everything again", async () => {
    const world = await makeWorld(THREE);
    const ade = await boot(world);
    const runId = await startRun(ade, world, gated);
    await waitForRun(ade.store, runId, atFinalGate());
    const before = ade.turns.length;
    ade.engine.resolveApproval({ runId, decision: "revise", note: NOTE });
    const run = await waitForRun(ade.store, runId, atFinalGate(2));

    const after = ade.turns.slice(before);
    expect(after.map((t) => t.role)).toEqual(["executor", "reviewer"]);
    expect(after[0]!.prompt).toContain(NOTE);
    expect(after[0]!.cwd).toBe(world.repo);
    expect(after[0]!.end).toBeLessThan(after[1]!.start);
    expectAllApproved(run);

    // A second request must not undo the first.
    ade.engine.resolveApproval({ runId, decision: "revise", note: "Print the version too" });
    await waitForRun(ade.store, runId, atFinalGate(3));
    for (const turn of ade.turns.slice(-2)) {
      expect(turn.prompt).toContain(`1. ${NOTE}`);
      expect(turn.prompt).toContain("2. Print the version too");
    }
  });

  it("does not lose the note when ADE restarts during the revision", async () => {
    const world = await makeWorld(THREE);
    const first = await boot(world);
    const runId = await startRun(first, world, gated);
    await waitForRun(first.store, runId, atFinalGate());
    const before = first.turns.length;
    const revising = [...IDS, "executor"].map((key) => first.hold(key).started);
    first.engine.resolveApproval({ runId, decision: "revise", note: NOTE });
    await Promise.race(revising);
    expect(first.turns).toHaveLength(before + 1);
    await first.stop();

    const second = await boot(world);
    await second.engine.start();
    expectAllApproved(await waitForRun(second.store, runId, atFinalGate(2)));
    expect(second.turns.map((t) => t.role)).toEqual(["executor", "reviewer"]);
    expect(second.turns[0]!.prompt).toContain(NOTE);
  });
});

describe("fast mode: fixed settings", () => {
  it("debates one round, whatever is configured, and warns when AnTT has nothing to prove", async () => {
    const world = await makeWorld(THREE);
    const ade = await boot(world, {
      script: { critic: [critic("CONCERNS", [{ text: "The exit code is undefined", severity: "blocking" }])] },
      settings: { verificationMode: "antt", anttBinaryPath: path.join(world.dir, "no-such-antt") },
    });
    const runId = await startRun(ade, world, {
      config: {
        requirePlanApproval: true,
        maxDebateRounds: 3,
        planFlow: "staged",
        maxReviewCycles: 3,
        scalingMode: "fixed",
        maxConcurrentTasks: 4,
        maxAutoConcurrency: 12,
        verification: { mode: "antt", maxProofAttempts: 2, conformanceMode: "differential" },
      },
    });
    const gated = await waitForRun(ade.store, runId, (r) => r.pendingGate?.kind === "plan");
    expect(gated.pendingGate?.summary).toContain("AnTT đang bật nhưng kế hoạch không có tính chất nào");
    ade.engine.resolveApproval({ runId, decision: "approve" });
    const run = await waitForRun(ade.store, runId, completed);

    expect(ade.turns.slice(0, 3).map((t) => t.role)).toEqual(["proposer", "critic", "synthesizer"]);
    for (const role of ["proposer", "critic", "synthesizer"] as const) expect(ade.of(role), role).toHaveLength(1);
    expect(run.tasksPlan.map((t) => t.id)).toEqual(IDS);
    expect(run.executions.map((e) => e.taskId)).not.toContain(FORMAL_TASK_ID);
    expect(run.config).toMatchObject({
      speedMode: "fast",
      maxDebateRounds: 1,
      planFlow: "classic",
      maxReviewCycles: 1,
      scalingMode: "auto",
      // The fixed pool of the user stays a limit.
      maxAutoConcurrency: 4,
      // Not touched by the mode.
      verification: { mode: "antt", maxProofAttempts: 2, conformanceMode: "differential" },
      finalAutoApproveIfGreen: true,
      autoCreateWorktree: true,
    });
    // What a rerun in standard mode starts from.
    expect(run.configBeforeFast).toMatchObject({ maxDebateRounds: 3, planFlow: "staged", maxReviewCycles: 3, scalingMode: "fixed" });
    expectAllApproved(run);
  });
});

describe("standard mode with a plan that lists files", () => {
  it.each([{ speedMode: "standard" }, { speedMode: undefined }])("reviews per task as before ($speedMode)", async (mode) => {
    // Even overlapping files do not hold a task back here.
    const world = await makeWorld([API, { ...CLI, files: API.files! }, WEB]);
    const { ade, runId, releaseAll } = await startWithTasksRunning(world, { config: mode });
    expect(ade.running().sort()).toEqual(IDS);
    releaseAll();
    const run = await waitForRun(ade.store, runId, completed);
    expect(ade.of("executor")).toHaveLength(3);
    expect(ade.of("reviewer")).toHaveLength(3);
    expect(new Set(ade.of("reviewer").map((t) => t.agentId)).size).toBe(3);
    expect(run.executions.map((e) => e.reviewCycles)).toEqual([1, 1, 1]);
    expect(verdicts(run)).toEqual(IDS.map(() => "APPROVED"));
    expect(run.fastReview).toBeUndefined();
    expect(run.config.maxReviewCycles).toBe(2);
  });
});

describe("fast mode: the e2e gate", () => {
  /** A real command that counts its runs and fails while the listed run numbers are not over. */
  async function withGate(world: World, failingRuns = 0) {
    const counter = path.join(world.dir, "e2e-runs.txt");
    await mkdir(path.join(world.repo, "scripts"), { recursive: true });
    await writeFile(
      path.join(world.repo, "scripts", "e2e.mjs"),
      `import { appendFileSync, readFileSync } from "node:fs";
const counter = ${JSON.stringify(counter)};
appendFileSync(counter, "x");
if (readFileSync(counter, "utf8").length <= ${failingRuns}) {
  console.log("health check broken");
  process.exit(1);
}
`,
      "utf8",
    );
    return {
      runs: async () => (await readFile(counter, "utf8").catch(() => "")).length,
      settings: {
        qualityGates: { e2e: { enabled: true, command: ["node", "scripts/e2e.mjs"], commandSource: "settings", timeoutSeconds: 30 } },
      } as Partial<AdeSettings>,
    };
  }

  it("runs once for a job that is approved at once", async () => {
    const world = await makeWorld(THREE);
    const gate = await withGate(world);
    const ade = await boot(world, { settings: gate.settings });
    const run = await waitForRun(ade.store, await startRun(ade, world), completed);
    expect(await gate.runs()).toBe(1);
    expect(run.gates?.map((g) => [g.gate, g.status])).toEqual([["e2e", "passed"]]);
    expectAllApproved(run);
  });

  it("runs once more with the confirmation", async () => {
    const world = await makeWorld(THREE);
    const gate = await withGate(world);
    const ade = await boot(world, { settings: gate.settings, script: { reviewer: [cliBug()] } });
    expectAllApproved(await waitForRun(ade.store, await startRun(ade, world), completed));
    expect(await gate.runs()).toBe(2);
  });

  it("has a failure fixed by one executor even when the reviewer approved", async () => {
    const world = await makeWorld(THREE);
    const gate = await withGate(world, 1);
    const ade = await boot(world, { settings: gate.settings });
    const run = await waitForRun(ade.store, await startRun(ade, world), completed);
    expect(ade.turns.slice(-3).map((t) => t.role)).toEqual(["reviewer", "executor", "reviewer"]);
    expect(ade.of("executor")).toHaveLength(4);
    expect(ade.of("executor")[3]!.prompt).toContain("health check broken");
    expect(await gate.runs()).toBe(2);
    expectAllApproved(run);
  });

  it.each([true, false])("is never accepted by itself with reviews off when it fails (final gate: %s)", async (requireFinalApproval) => {
    const world = await makeWorld(THREE);
    const gate = await withGate(world, 99);
    const ade = await boot(world, { settings: gate.settings });
    const config = { maxReviewCycles: 0, requireFinalApproval, approvalTimeoutMinutes: 5, onFinalTimeout: "auto_approve" };
    const runId = await startRun(ade, world, { config });
    const run = await waitForRun(ade.store, runId, requireFinalApproval ? atFinalGate() : (r) => r.status === "failed");
    expect(ade.of("reviewer")).toEqual([]);
    expect(run.fastReview?.issues).toHaveLength(1);
    if (requireFinalApproval) expect(run.pendingGate?.expiresAt).toBeUndefined();
  });

  it("keeps the run from being green when it still fails after the fix", async () => {
    const world = await makeWorld(THREE);
    const gate = await withGate(world, 99);
    const ade = await boot(world, { settings: gate.settings });
    const run = await waitForRun(ade.store, await startRun(ade, world), atFinalGate());
    expect(ade.of("executor")).toHaveLength(4);
    expect(await gate.runs()).toBe(2);
    expect(run.fastReview?.status).toBe("changes_requested");
    expect(isRunGreen(run)).toBe(false);
  });
});
