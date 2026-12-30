/** One job in the outside world: worktrees, agents, proofs and commits for the steps of its flows. */
import { realpath } from "node:fs/promises";
import path from "node:path";
import type { PaseoWorkspaceHandle } from "@getpaseo/client";
import {
  type AdeRun,
  firstExecutionTarget,
  isExecutionTarget,
  type WorkspaceTargetInput,
  type WorkspaceTaskPlan,
} from "../../shared/contracts";
import {
  bugLine,
  caseProgress,
  DEFAULT_PARALLEL,
  type Directive,
  finalCases,
  FlowBoardSchema,
  type FlowBoard,
  type FlowCheckStep,
  type FlowState,
  type PersonQuestion,
} from "../../shared/flows";
import { DEBATE_THREAD_ID, forumThreadIdForTask } from "../../shared/forum";
import { providerOfModelId, sharedPair } from "../../shared/project-config";
import { commitTypeForRun, type ExecFn, isSecretPath } from "../continuous-extras";
import { isByProduct, submodulesOf } from "../by-products";
import type { AnttConfig } from "../formal";
import type { GatePlace } from "../gates/quality-gates";
import { markDebate } from "../engine/run-timings";
import { jobBranchPrefix, makeId } from "../engine/run-ids";
import { flowPayoffNow } from "../payoff";
import type { AdeRunStore } from "../store";
import { type AgentHost, JobAgents } from "./agents";
import { type Checkpoints, gitCheckpoints } from "./workspace/checkpoints";
import { guardedCommand } from "./workspace/guarded-command";
import { programExists, runCommand } from "./workspace/command";
import type { FlowContext, FlowDeps, FlowTurn } from "./context";
import { splitJob } from "./debate";
import { type FileOwner, modifiedSelectors, ownedDiff, ownsFile, unownedFiles, weakeningLoss } from "./workspace/files";
import { mergedFormal, newFormalState, type ProofHost, prove, recheckProofs } from "./proofs";
import { joinedQuestion, questionLine, questionText } from "./questions";
import type { FlowPlan } from "./replies";
import { createContext, newFlow, runFlows } from "./runner";
import { ownerOf } from "./schedule";
import { type EarlyWorktree, type EarlyWorktreeResult, makeEarlyWorktree } from "./workspace/early-worktree";
import { isIntegrationStep } from "./workspace/test-kinds";
import { createSharedWorktree, isRunWorktree } from "./workspace/worktree";
import { StrayTracker } from "./workspace/stray";

export interface JobHost extends AgentHost {
  exec: ExecFn;
  notify: (message: { title: string; body: string; key: string }) => void;
  antt: (formal: Parameters<ProofHost["config"]>[0]) => Promise<{ cfg: AnttConfig; formalDir: string; finalKernelRecheck: boolean }>;
  /** Issues of the configured quality gates in these directories. */
  qualityGates: (places: readonly GatePlace[], signal: AbortSignal) => Promise<string[]>;
  /** Notes the state before anybody codes, which the quality gates compare with. */
  prepareGates: (places: readonly GatePlace[], signal: AbortSignal) => Promise<void>;
  /** Deslop findings the flow is charged with, as `lint key: files` lines; see `FlowDeps.flowDeslop`. */
  flowDeslop: (places: readonly GatePlace[], scope: { isMine: (file: string) => boolean; isPending: (file: string) => boolean }, signal: AbortSignal) => Promise<string[]>;
  releaseSlot: () => void;
  acquireSlot: (signal: AbortSignal) => Promise<void>;
  collectDiff: (cwd: string) => Promise<{ diffStat: string; diffFiles: string[] }>;
  command?: FlowDeps["command"];
  programExists?: FlowDeps["programExists"];
}

const DIRECTION_POLL_MS = 1_000;

interface Place {
  cwd: string;
  workspace: PaseoWorkspaceHandle;
  /** Made for this job, so ADE may commit and undo there. */
  own: boolean;
}

/** A thread is open while somebody may still write in it: the split until it is agreed, a flow until it passed. */
function closeDoneThreads(run: AdeRun): void {
  const passed = new Set(run.flows?.flows.filter(({ phase }) => phase === "passed").map(({ id }) => forumThreadIdForTask(id)));
  for (const thread of run.forum.threads) {
    if (thread.id === DEBATE_THREAD_ID) thread.status = run.status === "debating" ? "open" : "resolved";
    else if (thread.kind === "task") thread.status = passed.has(thread.id) ? "resolved" : "open";
  }
}

/** Flags of one flow that the worktree no longer backs; `dropFlags` removes them. */
export interface ClearedFlags {
  strays: string[];
  unplaced: string[];
  tests: string[];
}

interface ClearedInput {
  run: AdeRun;
  flowId: string;
  cwd: string;
  /** Changed files of the worktree now, as `collectDiff` lists them. */
  diffFiles: readonly string[];
  /** Changed files no flow owns, without secrets and by-products. */
  unowned: readonly string[];
  /** Selectors this turn weakened: their flags stay. */
  weakened: readonly string[];
  exec: ExecFn;
}

const plansOf = (run: Pick<AdeRun, "tasksPlan">): Map<string, WorkspaceTaskPlan> => new Map(run.tasksPlan.map((plan) => [plan.id, plan]));

function flowOwners(run: Pick<AdeRun, "tasksPlan" | "flows">): FileOwner[] {
  const plans = plansOf(run);
  return (run.flows?.flows ?? []).map((flow) => ownerOf(flow, plans));
}

/** Flows coded in `cwd`. */
const codedIn = (run: AdeRun, cwd: string): Set<string> =>
  new Set(run.executions.filter(({ executionCwd }) => executionCwd === cwd).map(({ taskId }) => taskId));

const watchedElsewhere = (board: FlowBoard, cwd: string, file: string): boolean =>
  Object.entries(board.strayWatch).some(([dir, watch]) => dir !== cwd && Object.keys(watch.files).includes(file));

/** A failed read is not clean. */
async function isClean(cwd: string, exec: ExecFn): Promise<boolean> {
  try {
    const { stdout } = await exec("git", ["status", "--short", "-uall"], { cwd, timeoutMs: 10_000 });
    return stdout.trim() === "";
  } catch {
    return false;
  }
}

/** Before the flow's first commit in `real`, else HEAD. */
function baseOf(flow: FlowState, real: string): string {
  const commit = flow.commits.find(({ cwd }) => real === cwd || real.startsWith(`${cwd}/`));
  return commit ? `${commit.sha}^` : "HEAD";
}

/** The selectors whose tests lose no assertion and no case against their base. */
async function clearedTests(flow: FlowState, owner: FileOwner, cwd: string, selectors: readonly string[], exec: ExecFn): Promise<string[]> {
  if (selectors.length === 0) return [];
  const base = baseOf(flow, await realpath(cwd).catch(() => cwd));
  if (base === "HEAD") return [];
  let lines: string[];
  try {
    const { stdout } = await exec("git", ["diff", "--name-status", "--no-renames", "--relative", base], { cwd, timeoutMs: 10_000 });
    lines = stdout.split("\n").filter((line) => line.trim() !== "");
  } catch {
    return [];
  }
  const owned = ownedDiff({ diffStat: "", diffFiles: lines }, owner).diffFiles;
  const cleared: string[] = [];
  for (const selector of selectors) {
    const [match] = modifiedSelectors(owned, [selector]);
    if (!match) {
      // The contract no longer names the file, but the unfiltered diff still does: the test is in play.
      if (modifiedSelectors(lines, [selector]).length === 0) cleared.push(selector);
      continue;
    }
    try {
      const { stdout } = await exec("git", ["diff", base, "--", ...match.files], { cwd, timeoutMs: 10_000 });
      const loss = weakeningLoss(stdout);
      if (loss.assertions === 0 && loss.cases === 0) cleared.push(selector);
    } catch {
      // No diff, no verdict: the flag stays.
    }
  }
  return cleared;
}

/**
 * The flags of a flow that the worktree no longer backs. A failed git read keeps them. Strays are judged only when
 * every flow lists its files: with one that lists none, an empty `unowned` proves nothing.
 */
export async function clearedFlags({ run, flowId, cwd, diffFiles, unowned, weakened, exec }: ClearedInput): Promise<ClearedFlags> {
  const cleared: ClearedFlags = { strays: [], unplaced: [], tests: [] };
  const board = run.flows;
  const flow = board?.flows.find(({ id }) => id === flowId);
  if (!board || !flow) return cleared;
  if (flowOwners(run).every((owner) => owner.files?.length)) {
    const coded = codedIn(run, cwd);
    const strays = board.flows.filter(({ id }) => coded.has(id)).flatMap(({ strayFiles }) => strayFiles);
    if ((strays.length > 0 || board.unplacedStrays.length > 0) && (diffFiles.length > 0 || (await isClean(cwd, exec)))) {
      const gone = (file: string) => !unowned.includes(file);
      cleared.strays = strays.filter(gone);
      cleared.unplaced = board.unplacedStrays.filter((file) => gone(file) && !watchedElsewhere(board, cwd, file));
    }
  }
  const pending = flow.weakenedTests.filter((selector) => !weakened.includes(selector));
  cleared.tests = await clearedTests(flow, ownerOf(flow, plansOf(run)), cwd, pending, exec);
  return cleared;
}

/** Removes the cleared flags; a flow whose flags changed and has a score is scored again. */
export function dropFlags(run: AdeRun, flowId: string, cwd: string, cleared: ClearedFlags, at: string): void {
  const board = run.flows;
  if (!board) return;
  const coded = codedIn(run, cwd);
  board.unplacedStrays = board.unplacedStrays.filter((file) => !cleared.unplaced.includes(file));
  for (const flow of board.flows) {
    const strays = coded.has(flow.id) ? flow.strayFiles.filter((file) => !cleared.strays.includes(file)) : flow.strayFiles;
    const tests = flow.id === flowId ? flow.weakenedTests.filter((selector) => !cleared.tests.includes(selector)) : flow.weakenedTests;
    if (strays.length === flow.strayFiles.length && tests.length === flow.weakenedTests.length) continue;
    flow.strayFiles = strays;
    flow.weakenedTests = tests;
    if (flow.score) flow.score = flowPayoffNow(flow, board, at);
  }
}

export class FlowJob {
  private readonly agents: JobAgents;
  private readonly places = new Map<string, Promise<Place>>();
  private readonly checkpoints = new Map<string, Checkpoints>();
  private readonly strays: StrayTracker;
  /** Directory of the AnTT models, relative to the worktree; set by `context`. */
  private modelDir = "formal";

  constructor(
    private readonly host: JobHost,
    private readonly runId: string,
    /** Directory for code that is put aside. */
    private readonly patchDir: string,
  ) {
    this.agents = new JobAgents(host, runId);
    this.strays = new StrayTracker({
      exec: host.exec,
      mutate: (fn) => this.mutate(fn),
      owners: flowOwners,
      modelDir: () => this.modelDir,
      log: this.log,
    });
  }

  private get store(): AdeRunStore {
    return this.host.store;
  }

  private run(): AdeRun {
    const run = this.store.get(this.runId);
    if (!run) throw new Error("Run was deleted.");
    return run;
  }

  private mutate(fn: (run: AdeRun) => void): void {
    // A stopped engine must not write late: the next instance owns the stored run.
    if (this.host.stopping()) return;
    this.store.mutate(this.runId, (run) => {
      fn(run);
      if (run.flows) run.formal = mergedFormal(run);
      closeDoneThreads(run);
    });
  }

  private readonly log = (level: "info" | "warn", message: string): void => {
    if (!this.host.stopping()) this.store.appendLog(this.runId, level, message);
  };

  // -------------------------------------------------------------------------
  // The list of flows
  // -------------------------------------------------------------------------

  /** Analyses the job and cuts it into flows. */
  async plan(signal: AbortSignal): Promise<void> {
    this.mutate((run) => {
      run.status = "debating";
      run.currentRound = 1;
      markDebate(run, "started", new Date().toISOString());
    });
    this.store.appendLog(this.runId, "info", "Đang so tài liệu với code và cắt công việc thành luồng nhỏ...");
    try {
      this.savePlan(await this.split(signal));
    } finally {
      this.mutate((run) => markDebate(run, "finished", new Date().toISOString()));
    }
  }

  private newDirections(): Directive[] {
    return this.store.get(this.runId)?.directives?.filter(({ appliedAt }) => !appliedAt) ?? [];
  }

  /** Runs `work`, but stops it as soon as the person directs the job; null then. */
  private async untilDirected<T>(signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T | null> {
    const attempt = new AbortController();
    const end = () => attempt.abort();
    signal.addEventListener("abort", end, { once: true });
    if (signal.aborted) end();
    const watch = setInterval(() => this.newDirections().length > 0 && end(), DIRECTION_POLL_MS);
    try {
      return await work(attempt.signal);
    } catch (error) {
      if (signal.aborted || !attempt.signal.aborted) throw error;
      return null;
    } finally {
      clearInterval(watch);
      signal.removeEventListener("abort", end);
    }
  }

  /** Starts over when the person directs the job meanwhile: every flow would come from the old wish. */
  private async split(signal: AbortSignal): Promise<Awaited<ReturnType<typeof splitJob>>> {
    for (;;) {
      if (this.newDirections().length > 0) {
        this.mutate((run) => {
          for (const directive of run.directives ?? []) {
            directive.appliedAt ??= new Date().toISOString();
            directive.outcome ??= "Đã cắt luồng theo chỉ đạo này.";
          }
        });
      }
      const plan = await this.untilDirected(signal, async (own) => splitJob(await this.context(own)));
      if (plan) return plan;
      this.log("info", "Có chỉ đạo mới: dừng và cắt lại luồng.");
    }
  }

  private savePlan(plan: FlowPlan & { remarks: string[] }): void {
    const now = new Date().toISOString();
    const questions = new Map<string, PersonQuestion>();
    for (const flow of new Set(plan.questions.map((entry) => entry.flow))) {
      questions.set(flow, joinedQuestion(plan.questions.filter((entry) => entry.flow === flow).map(({ question }) => question)));
    }
    this.mutate((run) => {
      run.consensusReached = true;
      run.agreedPlanSummary = planText(plan);
      run.tasksPlan = plan.tasks;
      run.flows = FlowBoardSchema.parse({
        checks: plan.checks,
        setup: plan.setup,
        parallel: plan.parallel,
        flows: plan.tasks.map(({ id }): FlowState => {
          const flow = newFlow(id, now, plan.difficulty.get(id));
          const question = questions.get(id);
          return question ? { ...flow, phase: "asking", question: { ...question, askedAt: now } } : flow;
        }),
      });
      run.executions = [];
      if (plan.spec) {
        run.spec = {
          id: run.spec?.id ?? makeId("spec"),
          title: plan.spec.title || run.spec?.title || run.title,
          markdown: plan.spec.markdown,
          status: "ready",
          version: (run.spec?.version ?? 0) + 1,
          updatedAt: now,
          source: run.spec ? "revised" : "generated",
        };
      }
    });
    const hard = [...plan.difficulty.values()].filter((difficulty) => difficulty !== "normal").length;
    this.store.appendLog(
      this.runId,
      "info",
      `Đã cắt thành ${plan.tasks.length} luồng${hard > 0 ? ` (${hard} luồng khó, được thêm lượt)` : ""}, tối đa ${plan.parallel} agent làm cùng lúc${questions.size > 0 ? `; ${questions.size} luồng đợi bạn trả lời` : ""}.`,
    );
    for (const [flowId, question] of questions) this.ask(flowId, question);
  }

  // -------------------------------------------------------------------------
  // The flows
  // -------------------------------------------------------------------------

  /** Runs the flows until the final tests are through. */
  async execute(options: { resumed: boolean; revisionNote: string | undefined }, signal: AbortSignal): Promise<void> {
    if (options.resumed) await this.agents.stopLeftovers();
    const now = new Date().toISOString();
    this.mutate((run) => {
      run.status = "executing";
      const known = new Set(run.executions.map(({ taskId }) => taskId));
      for (const task of run.tasksPlan) {
        if (known.has(task.id)) continue;
        run.executions.push({
          taskId: task.id,
          title: task.title,
          description: task.description,
          targetCwd: this.target(run, task).cwd,
          sourceWorkspaceId: task.targetWorkspaceId,
          isWorktree: false,
          status: "pending",
          reviewCycles: 0,
          updatedAt: now,
        });
      }
    });
    // Before that the worktree has no submodules and packages yet; then the setup does it.
    if (this.run().flows?.setupDone) await this.host.prepareGates(await this.repositories(), signal);
    await runFlows(await this.context(signal), { revisionNote: options.revisionNote });
  }

  /** Checks the proofs again; returns the section for the final gate. A new direction ends it, the flows go on then. */
  async recheck(signal: AbortSignal): Promise<string> {
    return (await this.untilDirected(signal, (own) => recheckProofs(this.proofs(), own))) ?? "";
  }

  private onePlanPerTarget(): WorkspaceTaskPlan[] {
    const run = this.run();
    const seen = new Set<string>();
    return run.tasksPlan.filter((task) => {
      const { cwd } = this.target(run, task);
      return !seen.has(cwd) && seen.add(cwd);
    });
  }

  /** The worktrees of the job and the submodules in them. */
  private async repositories(): Promise<GatePlace[]> {
    const places = await Promise.all(
      this.onePlanPerTarget().map(async (plan) => {
        const { cwd } = await this.place(plan.id);
        const submodules = await submodulesOf(cwd, this.host.exec);
        return [{ plan, cwd, submodule: false }, ...submodules.map((dir) => ({ plan, cwd: dir, submodule: true }))];
      }),
    );
    return places.flat();
  }

  private target(run: AdeRun, task: WorkspaceTaskPlan): WorkspaceTargetInput {
    const targets = run.targets.filter(isExecutionTarget);
    const target =
      targets.find(({ cwd }) => cwd === task.targetCwd) ??
      targets.find(({ workspaceId }) => workspaceId === task.targetWorkspaceId) ??
      firstExecutionTarget(run.targets);
    if (!target) throw new Error(`Không có thư mục nào để code luồng ${task.id}.`);
    return target;
  }

  /** Deslop findings of a flow in every repository of the job; its files are the ones its contract owns, not unfinished code of others. */
  private async flowDeslop(flowId: string, signal: AbortSignal): Promise<string[]> {
    const run = this.run();
    const flow = run.flows?.flows.find(({ id }) => id === flowId);
    if (!flow) return [];
    const plans = plansOf(run);
    const { cwd } = await this.place(flowId);
    const owner = ownerOf(flow, plans);
    const holding = (run.flows?.flows ?? []).filter((other) => other.id !== flowId && other.holdsFiles);
    return this.host.flowDeslop(
      await this.repositories(),
      {
        isMine: (file) => ownsFile(owner, cwd, file),
        isPending: (file) => holding.some((other) => ownsFile(ownerOf(other, plans), cwd, file)),
      },
      signal,
    );
  }

  /** The one place all flows of a target are coded in. */
  private place(flowId: string): Promise<Place> {
    const run = this.run();
    const task = run.tasksPlan.find(({ id }) => id === flowId);
    if (!task) throw new Error(`Không có luồng ${flowId}.`);
    const target = this.target(run, task);
    let place = this.places.get(target.cwd);
    if (!place) {
      place = this.openPlace(run, target);
      this.places.set(target.cwd, place);
      place.catch(() => this.places.delete(target.cwd));
    }
    return place;
  }

  private async openPlace(run: AdeRun, target: WorkspaceTargetInput): Promise<Place> {
    const { paseo } = this.host;
    const branchPrefix = jobBranchPrefix(run.id);
    const known = run.executions.find((execution) => execution.targetCwd === target.cwd && execution.isWorktree && execution.executionWorkspaceId);
    if (known?.executionCwd) return { cwd: known.executionCwd, workspace: paseo.workspaces.ref(known.executionWorkspaceId!), own: true };

    const here = { cwd: target.cwd, workspace: paseo.workspaces.ref(target.workspaceId) };
    // A queued job usually got a worktree of its own, but falls back to the person's checkout.
    if (run.createdWorkspaceIds?.includes(target.workspaceId) && (await isRunWorktree(target.cwd, branchPrefix))) {
      this.usePlace(target, { ...here, own: true }, undefined);
      return { ...here, own: true };
    }
    if (!target.isGit) {
      this.usePlace(target, { ...here, own: false }, undefined);
      return { ...here, own: false };
    }
    const position = run.targets.findIndex(({ cwd }) => cwd === target.cwd) + 1;
    const { workspace, cwd, branchName } = await createSharedWorktree(paseo, {
      title: `[ADE] ${run.title.slice(0, 40)}`,
      targetCwd: target.cwd,
      branchName: `${branchPrefix}flows-${position}`,
      onRetry: (message) => this.log("warn", message),
    });
    this.usePlace(target, { cwd, workspace, own: true }, branchName);
    this.log("info", `Các luồng làm chung trong worktree "${branchName}" tại ${cwd}.`);
    return { cwd, workspace, own: true };
  }

  /** Saved for every flow at once, so a restart finds the worktree again. */
  private usePlace(target: WorkspaceTargetInput, place: Place, branchName: string | undefined): void {
    this.mutate((run) => {
      for (const execution of run.executions) {
        if (execution.targetCwd !== target.cwd) continue;
        execution.executionWorkspaceId = place.workspace.id;
        execution.executionCwd = place.cwd;
        execution.isWorktree = branchName !== undefined;
        if (branchName) execution.branchName = branchName;
      }
    });
  }

  /** A temporary worktree at `commit` (HEAD) of the job's own worktree, or the reason it cannot be made. */
  private async treeAt(steps: readonly FlowCheckStep[], signal: AbortSignal, commit?: string, repo?: string): Promise<EarlyWorktreeResult> {
    const board = this.run().flows;
    const first = board?.flows[0];
    if (!board || !first) return { reason: "job chưa có luồng" };
    const place = await this.place(first.id);
    if (!place.own) return { reason: "code nằm trong thư mục của bạn, không phải worktree của job" };
    return makeEarlyWorktree({
      root: repo ?? place.cwd,
      ownPackages: repo !== undefined,
      patchDir: this.patchDir,
      steps,
      commit,
      signal,
      commitRepos: board.flows.flatMap(({ commits }) => commits.map(({ cwd }) => cwd)),
      exec: this.host.exec,
      programExists: this.host.programExists ?? programExists,
      log: this.log,
    });
  }

  /** C2, C6: the temporary worktree for the early unit tests; null, with the reason logged, when the code is not in one. */
  private async earlyWorktree(steps: readonly FlowCheckStep[], signal: AbortSignal, commit?: string, repo?: string): Promise<EarlyWorktree | null> {
    const made = await this.treeAt(steps, signal, commit, repo);
    if ("tree" in made) return made.tree;
    this.log("warn", `Không chạy được lượt test sớm, bỏ qua lượt này: ${made.reason}. Không luồng nào bị quy lỗi vì việc này.`);
    return null;
  }

  private async checkpointsFor(cwd: string): Promise<Checkpoints | null> {
    const places = await Promise.all(this.places.values());
    if (!places.some((place) => place.cwd === cwd && place.own)) return null;
    let checkpoints = this.checkpoints.get(cwd);
    if (!checkpoints) {
      const { formalDir } = await this.host.antt(null);
      checkpoints = gitCheckpoints({ cwd, patchDir: this.patchDir, formalDir: modelDirectory(formalDir), exec: this.host.exec });
      this.checkpoints.set(cwd, checkpoints);
    }
    return checkpoints;
  }

  // -------------------------------------------------------------------------
  // The outside world of the steps
  // -------------------------------------------------------------------------

  private async context(signal: AbortSignal): Promise<FlowContext> {
    const run = this.run();
    const { formalDir } = await this.host.antt(null);
    this.modelDir = modelDirectory(formalDir);
    return createContext(this.deps(signal), {
      signal,
      formal: run.config.verification?.mode === "antt",
      formalDir: this.modelDir,
      maxAgents: run.flows?.parallel ?? DEFAULT_PARALLEL,
    });
  }

  private deps(jobSignal: AbortSignal): FlowDeps {
    const { host, runId } = this;
    const proofs = this.proofs();
    return {
      getRun: () => this.run(),
      mutate: (fn) => this.mutate(fn),
      log: this.log,
      now: () => new Date().toISOString(),
      turn: (turn, signal) => this.turn(turn, signal),
      directory: async (flowId) => (await this.place(flowId)).cwd,
      command: guardedCommand(host.command ?? runCommand, host.guard, this.log),
      programExists: host.programExists ?? programExists,
      checkpoints: (cwd) => this.checkpointsFor(cwd),
      earlyWorktree: (steps, signal, commit, repo) => this.earlyWorktree(steps, signal, commit, repo),
      oldTree: (steps, signal, commit, repo) => this.treeAt(steps, signal, commit, repo),
      formalState: (root, properties) => newFormalState(proofs, root, properties),
      prove: (flowId, signal) => prove(proofs, flowId, signal),
      prepareGates: async (signal) => host.prepareGates(await this.repositories(), signal),
      flowDeslop: (flowId, signal) => this.flowDeslop(flowId, signal),
      qualityGates: async (signal) => host.qualityGates(await this.repositories(), signal),
      ask: (flowId, question) => this.ask(flowId, question),
      takeAnswers: (flowId) =>
        this.store
          .takeUnconsumedHumanPosts(runId, forumThreadIdForTask(flowId))
          .map(({ body }) => body)
          .join("\n\n"),
      whileIdle: async (wait) => {
        host.releaseSlot();
        await wait();
        if (!jobSignal.aborted) await host.acquireSlot(jobSignal);
      },
      commitMessage: (flowId) => {
        const run = this.run();
        const title = run.tasksPlan.find(({ id }) => id === flowId)?.title ?? flowId;
        const subject = `${commitTypeForRun(run)}: ${title.replace(/[.\s]+$/, "")}`;
        return `${subject.length <= 72 ? subject : `${subject.slice(0, 71).trimEnd()}…`}\n\nADE run: ${run.id}, flow ${flowId}`;
      },
    };
  }

  private proofs(): ProofHost {
    return {
      getRun: () => this.run(),
      mutate: (fn) => this.mutate(fn),
      log: this.log,
      config: async (formal) => {
        const { cfg, finalKernelRecheck } = await this.host.antt(formal);
        return { cfg, useCoreKernel: finalKernelRecheck };
      },
      prover: async (flowId, label, prompt, signal) => {
        const { workspace } = await this.place(flowId);
        return this.agents.turn({ role: "prover", flowId, label, prompt, workspace }, signal);
      },
    };
  }

  private async turn(turn: FlowTurn, signal: AbortSignal): Promise<string> {
    const run = this.run();
    const { role, flowId } = turn;
    const first = run.executions[0]?.taskId;
    const planning = run.executions.length === 0;
    const place = planning ? null : await this.place(flowId ?? first!);
    const debateWorkspace = run.debateWorkspaceId ?? run.primaryWorkspaceId ?? firstExecutionTarget(run.targets)?.workspaceId;
    const workspace = place?.workspace ?? this.host.paseo.workspaces.ref(debateWorkspace ?? run.targets[0]!.workspaceId);
    const work = () => this.agents.turn({ ...turn, workspace }, signal);
    if (role !== "executor" || !flowId || !place) return work();
    const text = await this.strays.turn(place.cwd, flowId, work);
    await this.recordChanges(flowId, place.cwd, text);
    return text;
  }

  /** What the flow changed, taken before its code is committed. */
  private async recordChanges(flowId: string, cwd: string, report: string): Promise<void> {
    const run = this.run();
    const flow = run.flows?.flows.find(({ id }) => id === flowId);
    if (!flow) return;
    const owner: FileOwner = ownerOf(flow, plansOf(run));
    const diff = await this.host.collectDiff(cwd);
    const { diffStat, diffFiles } = ownedDiff(diff, owner);
    const edits = modifiedSelectors(diffFiles, flow.contract?.tests.map(({ selector }) => selector) ?? []);
    // A tracked test that lost assertions is not an edit, it is the referee being bought.
    const weakened: string[] = [];
    for (const { selector, files } of edits) {
      try {
        const { stdout } = await this.host.exec("git", ["diff", "HEAD", "--", ...files], { cwd, timeoutMs: 10_000 });
        const loss = weakeningLoss(stdout);
        if (loss.assertions > 0 || loss.cases > 0) weakened.push(selector);
      } catch {
        // No diff, no verdict: the edit is still recorded as a testEdits flag.
      }
    }
    const latest = this.run();
    const unowned = unownedFiles(diff.diffFiles, flowOwners(latest)).filter((file) => !isSecretPath(file) && !isByProduct(file, true, this.modelDir));
    const cleared = await clearedFlags({ run: latest, flowId, cwd, diffFiles: diff.diffFiles, unowned, weakened, exec: this.host.exec });
    this.mutate((r) => {
      const at = new Date().toISOString();
      const execution = r.executions.find(({ taskId }) => taskId === flowId);
      const current = r.flows?.flows.find(({ id }) => id === flowId);
      if (current && edits.length > 0) {
        const fresh = edits.map(({ selector }) => selector).filter((selector) => !current.testEdits.includes(selector));
        if (fresh.length > 0) {
          current.testEdits = [...current.testEdits, ...fresh];
          this.log("warn", `${flowId}: sửa ${fresh.length} test đã có trong git: ${fresh.join(", ")}`);
        }
      }
      if (current && weakened.length > 0) {
        const fresh = weakened.filter((selector) => !current.weakenedTests.includes(selector));
        if (fresh.length > 0) {
          current.weakenedTests = [...current.weakenedTests, ...fresh];
          if (current.score) current.score = flowPayoffNow(current, r.flows, at);
          this.log("warn", `${flowId}: làm yếu ${fresh.length} test đã có: ${fresh.join(", ")}`);
        }
      }
      dropFlags(r, flowId, cwd, cleared, at);
      if (!execution) return;
      execution.lastExecutorOutput = report;
      execution.diffStat = diffStat || execution.diffStat;
      execution.diffFiles = [...new Set([...(execution.diffFiles ?? []), ...diffFiles])];
    });
  }

  private ask(flowId: string, question: PersonQuestion): void {
    const run = this.run();
    const title = run.tasksPlan.find(({ id }) => id === flowId)?.title ?? flowId;
    const threadId = forumThreadIdForTask(flowId);
    this.store.ensureForumThread(this.runId, { id: threadId, kind: "task", taskId: flowId, title: `${flowId} · ${title}` });
    this.store.addForumPost(this.runId, {
      threadId,
      authorRole: "system",
      agentId: null,
      kind: "status",
      summary: `${flowId} cần bạn trả lời`,
      body: questionText(question),
    });
    this.host.notify({
      title: `ADE cần bạn trả lời: ${flowId} · ${title}`,
      body: `${run.title}: ${questionLine(question).slice(0, 240)}`,
      key: `ade-ask-${this.runId}-${flowId}`,
    });
  }
}

function planText({ summary, questions, alreadyDone, remarks, checks, setup }: FlowPlan & { remarks: string[] }): string {
  const list = (title: string, items: readonly string[]) => (items.length > 0 ? `## ${title}\n${items.map((item) => `- ${item}`).join("\n")}` : "");
  const command = ({ name, argv, cwd }: FlowCheckStep) => `${name}: \`${argv.join(" ")}\`${cwd ? ` (trong ${cwd})` : ""}`;
  return [
    summary,
    list("Câu hỏi cho bạn", questions.map(({ flow, question }) => `${flow}: ${questionLine(question)}`)),
    list("Đã đúng sẵn, không làm lại", alreadyDone),
    list("Lưu ý khi kiểm tra cách cắt", remarks),
    list("Test contract, 2 đến 3 luồng một lượt", checks.groups.map((group) => `${group.flows.join(", ")}: ${[...group.build, group.test].map(command).join("; ")}`)),
    list("Test cuối, một lần khi mọi luồng đã đạt", checks.final.map(command)),
    setup ? `## Chuẩn bị môi trường\n${setup}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Says so when the final tests had no integration tests, so a green result does not promise more than was checked. */
function integrationNote(run: AdeRun): string {
  if (run.flows?.checks.final.some(isIntegrationStep)) return "";
  return run.config.integrationTests
    ? "⚠ Job chọn chạy test IT nhưng danh sách test cuối không có lệnh IT nào."
    : "Test IT không chạy vì job không chọn.";
}

/** One line of the payoff table: the score and what pulled it down. */
function payoffLine(flow: FlowState): string {
  const { score } = flow;
  if (!score) return `- ${flow.id}: chưa chấm`;
  const flags = [
    ...score.parts.filter(({ points }) => points < 0).map(({ text }) => text),
    ...(flow.consensusStrikes > 0 ? [`phản biện không bằng chứng ×${flow.consensusStrikes}`] : []),
    ...(flow.testEdits.length > 0 ? [`sửa ${flow.testEdits.length} test có sẵn` + (flow.weakenedTests.length > 0 ? `, làm yếu ${flow.weakenedTests.length}` : "")] : []),
    ...(flow.blockingFindings > 0 ? [`phản biện ${flow.productiveFindings}/${flow.blockingFindings} đổi contract`] : []),
    ...(flow.reopenHits + flow.reopenMisses > 0 ? [`reopen ${flow.reopenHits}✓/${flow.reopenMisses}✗`] : []),
  ];
  return `- ${flow.id}: ${score.value}/100${flags.length > 0 ? ` (${flags.join(", ")})` : ""}`;
}

/**
 * One line naming the flows whose proposer and critic share a model (or only a provider), grouped by
 * what they share. Flows that recorded no model of both roles are left out; no data means no line.
 */
function sharedPairLine(run: AdeRun): string {
  const groups = new Map<string, string[]>();
  for (const flow of run.flows?.flows ?? []) {
    const proposed = flow.models.filter(({ role }) => role === "proposer").map(({ providerModel }) => providerModel);
    const critiqued = flow.models.filter(({ role }) => role === "critic").map(({ providerModel }) => providerModel);
    const pairs = proposed.flatMap((p) => critiqued.map((c) => ({ p, kind: sharedPair(p, c) }))).filter(({ kind }) => kind !== null);
    const best = pairs.find(({ kind }) => kind === "same-model") ?? pairs[0];
    if (!best) continue;
    const label = best.kind === "same-model" ? `cùng model ${best.p}` : `cùng nhà cung cấp ${providerOfModelId(best.p)}`;
    groups.set(label, [...(groups.get(label) ?? []), flow.id]);
  }
  const parts = [...groups].map(([label, ids]) => `${ids.join(", ")} ${label}`);
  return parts.length > 0 ? `⚠ Đề xuất và Phản biện: ${parts.join("; ")}.` : "";
}

const MAX_GATE_CASES = 30;

/** The text of the final gate about the flows. */
export function finalGateSummary(run: AdeRun): string {
  const final = run.flows?.final;
  if (!final) return "";
  const bugs = run.flows!.flows.flatMap((flow) => flow.bugs.map((bug) => `- ${flow.id} ${bugLine(bug)}`));
  const softened = run.flows!.flows
    .filter((flow) => flow.softened.length > 0)
    .map((flow) => `- ${flow.id}: ${flow.softened.length} mục đã hạ thành góp ý`);
  const scored = run.flows!.flows.filter((flow) => flow.score);
  const cases = (title: string, status: "failed" | "undecided") => {
    const found = finalCases(final, status);
    const more = found.length > MAX_GATE_CASES ? [`- và ${found.length - MAX_GATE_CASES} case nữa`] : [];
    return found.length > 0 ? `## ${title}\n${[...found.slice(0, MAX_GATE_CASES).map((entry) => `- ${entry.id}${entry.why ? `: ${entry.why}` : ""}`), ...more].join("\n")}` : "";
  };
  const old = final.steps.flatMap(({ name, old: lines = [] }) => [
    ...lines.slice(0, MAX_GATE_CASES).map((line) => `- ${name}: ${line}`),
    ...(lines.length > MAX_GATE_CASES ? [`- ${name}: và ${lines.length - MAX_GATE_CASES} lỗi nữa`] : []),
  ]);
  const icon = { passed: "✓", failed: "✗", running: "…", pending: "–" } as const;
  return [
    "## Test cuối",
    final.steps.map((step) => `- ${[`${icon[step.status]} ${step.name}`, caseProgress(step)].filter(Boolean).join(": ")}`).join("\n"),
    cases("Case đỏ", "failed"),
    cases("Case chờ bạn chốt", "undecided"),
    scored.length > 0
      ? `## Điểm luồng\n${scored.map(payoffLine).join("\n")}`
      : "",
    integrationNote(run),
    sharedPairLine(run),
    old.length > 0 ? `## Lỗi có từ trước job, đã bỏ qua\n${old.join("\n")}` : "",
    final.open.length > 0 ? `⚠ Lỗi không thuộc luồng nào, cần bạn quyết định:\n${final.open.map((item) => `- ${item}`).join("\n")}` : "",
    softened.length > 0 ? `## Phản biện thiếu ca\n${softened.join("\n")}` : "",
    bugs.length > 0 ? `## Bug đã sửa\n${bugs.join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The models are part of the code, so a setting that points outside of it does not count. */
export function modelDirectory(setting: string): string {
  const relative = path.normalize(setting).replace(/\/+$/, "");
  return path.isAbsolute(relative) || relative === "." || relative.split("/")[0] === ".." ? "formal" : relative;
}

export const jobPatchDir = (root: string, runId: string): string => path.join(root, runId.replace(/[^\w-]/g, "-"));
