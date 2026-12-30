/** What the steps of a flow share: the board, the outside world and the ways a flow moves on. */
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { AdeRun, WorkspaceTaskPlan } from "../../shared/contracts";
import {
  type FlowBoard,
  type FlowBug,
  type FlowCheckStep,
  type FlowPhase,
  type FlowState,
  contractKey,
  MAX_RETURNS,
  MAX_SAME_FAILURES,
  MAX_SAME_WEAK,
  type PersonQuestion,
} from "../../shared/flows";
import type { FormalProperty, FormalState } from "../../shared/formal";
import type { Checkpoints } from "./workspace/checkpoints";
import type { EarlyWorktree, EarlyWorktreeResult } from "./workspace/early-worktree";
import type { CommandOptions, CommandResult } from "./workspace/command";
import type { Parsed } from "./replies";
import { patternDirectory } from "./workspace/files";
import { failedIdsKey, failureKey, noteBug } from "./workspace/judge";
import { retryPrompt } from "./prompts";
import { stuckQuestion } from "./questions";
import { dependents, ownerOf, type Plans } from "./schedule";

export type FlowRole = "proposer" | "critic" | "executor" | "reviewer";

export interface FlowTurn {
  role: FlowRole;
  /** Null for work on the whole job. */
  flowId: string | null;
  /** What the turn does, shown to people: "L3 · Vòng 1". */
  label: string;
  /** Work that goes on beside other work of this role, or must not mix with it: it gets an agent of its own. */
  task?: string;
  /** Starts with a new agent, so that nothing it saw or said before is left. */
  anew?: boolean;
  /** `fresh`: this agent knows nothing yet (first turn, or ADE was restarted). */
  prompt: (fresh: boolean) => string;
}

/** The outside world; faked in tests. */
export interface FlowDeps {
  getRun: () => AdeRun;
  mutate: (fn: (run: AdeRun) => void) => void;
  log: (level: "info" | "warn", message: string) => void;
  now: () => string;
  /** One agent turn. The same role, flow and task reach the same agent, unless the turn starts anew. */
  turn: (turn: FlowTurn, signal: AbortSignal) => Promise<string>;
  /** Directory the flow is coded in; creates the job's worktree the first time. */
  directory: (flowId: string) => Promise<string>;
  command: (argv: readonly string[], options: CommandOptions) => Promise<CommandResult>;
  programExists: (program: string, cwd: string) => Promise<boolean>;
  /** Null when the code is written in the person's own checkout: nothing is committed or undone there. */
  checkpoints: (cwd: string) => Promise<Checkpoints | null>;
  /**
   * A temporary worktree at `commit` (HEAD) for the early unit tests. Null when it cannot be made; the reason is logged. With `repo`, a
   * repository in the worktree of the job, it is a tree of that one.
   */
  earlyWorktree: (steps: readonly FlowCheckStep[], signal: AbortSignal, commit?: string, repo?: string) => Promise<EarlyWorktree | null>;
  /**
   * A temporary worktree at `commit` for the old code of a bug; when it cannot be made, the reason says why. With `repo`, a repository
   * in the worktree of the job, it is a tree of that one, with packages of its own.
   */
  oldTree: (steps: readonly FlowCheckStep[], signal: AbortSignal, commit: string, repo?: string) => Promise<EarlyWorktreeResult>;
  /** A new proof state for the properties of a contract; the model lives in `root`. */
  formalState: (root: string, properties: readonly FormalProperty[]) => Promise<FormalState>;
  /** Proves the properties; resolves with what is still wrong. */
  prove: (flowId: string, signal: AbortSignal) => Promise<string[]>;
  /**
   * Deslop findings new in the files of a flow and charged to it, as `lint key: files` lines; empty when there are none or the check
   * cannot run. Runs before the flow passes, and only when the deslop gate is on.
   */
  flowDeslop: (flowId: string, signal: AbortSignal) => Promise<string[]>;
  /** Notes for the quality gates what is wrong before anybody codes. */
  prepareGates: (signal: AbortSignal) => Promise<void>;
  /** The configured quality gates on the finished job. */
  qualityGates: (signal: AbortSignal) => Promise<string[]>;
  /** Puts a question to the person. */
  ask: (flowId: string, question: PersonQuestion) => void;
  /** New answers of the person to a flow, or "". Each is returned once. */
  takeAnswers: (flowId: string) => string;
  /** Runs `wait` while nothing but answers can move the job on, so other jobs may use the slot. */
  whileIdle: (wait: () => Promise<void>) => Promise<void>;
  commitMessage: (flowId: string) => string;
}

export interface FlowContext {
  deps: FlowDeps;
  signal: AbortSignal;
  /** Limits the agents at work at the same time. `signal` ends the wait for a free place. */
  slots: <T>(job: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
  formal: boolean;
  /** Folder of the AnTT models, relative to the worktree. */
  formalDir: string;
}

export function boardOf(ctx: FlowContext): FlowBoard {
  const board = ctx.deps.getRun().flows;
  if (!board) throw new Error("Job này chưa có danh sách luồng.");
  return board;
}

export const plansOf = (ctx: FlowContext): Plans => new Map(ctx.deps.getRun().tasksPlan.map((plan) => [plan.id, plan]));

export function flowOf(ctx: FlowContext, id: string): FlowState {
  const flow = boardOf(ctx).flows.find((candidate) => candidate.id === id);
  if (!flow) throw new Error(`Không có luồng ${id}.`);
  return flow;
}

export const planOf = (ctx: FlowContext, id: string): WorkspaceTaskPlan => plansOf(ctx).get(id)!;

const EXECUTION_STATUS: Record<FlowPhase, AdeRun["executions"][number]["status"]> = {
  drafting: "pending",
  reviewing: "pending",
  proving: "pending",
  ready: "pending",
  coding: "executing",
  queued: "reviewing",
  testing: "reviewing",
  checking: "reviewing",
  passed: "completed",
  asking: "pending",
};

/** The only way a flow changes. Keeps its entry in `run.executions` in step. */
export function update(ctx: FlowContext, id: string, change: (flow: FlowState, run: AdeRun) => void, event?: string): void {
  const now = ctx.deps.now();
  ctx.deps.mutate((run) => {
    const flow = run.flows?.flows.find((candidate) => candidate.id === id);
    if (!flow) return;
    const before = flow.phase;
    change(flow, run);
    if (flow.phase !== before) flow.since = now;
    if (event) flow.history = [...flow.history, { at: now, text: event }].slice(-40);
    const execution = run.executions.find((candidate) => candidate.taskId === id);
    if (!execution) return;
    execution.status = EXECUTION_STATUS[flow.phase];
    execution.reviewCycles = flow.returns;
    if (flow.phase === "passed") execution.lastReviewVerdict = "APPROVED";
    else delete execution.lastReviewVerdict;
    execution.updatedAt = now;
  });
  if (event) ctx.deps.log("info", `${id}: ${event}`);
}

/** Asks an agent and reads the reply; an unreadable one is sent back once. `last` takes what is usable of the second one. */
export async function askAgent<T>(ctx: FlowContext, turn: FlowTurn, read: (raw: string, last: boolean) => Parsed<T>): Promise<T> {
  const first = read(await ctx.slots(() => ctx.deps.turn(turn, ctx.signal)), false);
  if (first.ok) return first.value;
  ctx.deps.log("warn", `${turn.label}: câu trả lời chưa dùng được, yêu cầu gửi lại. ${first.problem}`);
  // An agent that took over has not seen the question, so it gets that as well.
  const again = (fresh: boolean) => (fresh ? `${turn.prompt(true)}\n\n` : "") + retryPrompt(first.problem);
  const second = read(await ctx.slots(() => ctx.deps.turn({ ...turn, anew: false, prompt: again }, ctx.signal)), true);
  if (second.ok) return second.value;
  throw new Error(`${turn.label}: câu trả lời của agent không dùng được sau 2 lần. ${second.problem}`);
}

export function askPerson(ctx: FlowContext, id: string, question: PersonQuestion): void {
  update(
    ctx,
    id,
    (flow) => {
      flow.phase = "asking";
      flow.question = { ...question, askedAt: ctx.deps.now() };
    },
    "Cần bạn trả lời để đi tiếp.",
  );
  ctx.deps.ask(id, question);
}

export function answer(ctx: FlowContext, id: string, text: string): void {
  update(
    ctx,
    id,
    (flow) => {
      flow.answers.push(`${flow.question?.text ? `(${flow.question.text.split("\n")[0]}) ` : ""}${text}`);
      delete flow.question;
      delete flow.recall;
      delete flow.directed;
      delete flow.failure;
      delete flow.deslop;
      flow.testFixes = 0;
      flow.weakTests = [];
      flow.phase = "drafting";
      flow.round = 1;
      flow.pastReturns += flow.returns;
      flow.returns = 0;
    },
    "Đã nhận câu trả lời, quay lại tranh luận.",
  );
}

/**
 * Takes the uncommitted code of a flow out of the way, so others can use its files. Returns the patches that hold its code now;
 * null when the code could not be put aside.
 */
export async function putAside(ctx: FlowContext, id: string): Promise<string[] | null> {
  const flow = flowOf(ctx, id);
  if (!flow.holdsFiles) return flow.patches;
  if (!boardOf(ctx).checkpoints) return null;
  const cwd = await ctx.deps.directory(id);
  const checkpoints = await ctx.deps.checkpoints(cwd);
  if (!checkpoints) {
    withoutCheckpoints(ctx);
    return null;
  }
  try {
    const { targetCwd, files = [] } = ownerOf(flow, plansOf(ctx));
    // The model is nobody else's file, and a proof that still holds is kept.
    const code = files.filter((file) => !file.startsWith(`${ctx.formalDir}/`));
    const patches = await checkpoints.putAside({ targetCwd, files: code }, `${id}-${flow.sendBacks.length}-${flow.history.length}`);
    update(ctx, id, (f) => {
      f.patches = patches;
      f.holdsFiles = false;
    });
    return patches;
  } catch (error) {
    stopCheckpoints(ctx, error);
    return null;
  }
}

const GIT_TIMEOUT = 60_000;

/** The top of the repository the folder is in (a submodule has its own), or null when git does not say. */
export async function repoOf(ctx: FlowContext, dir: string): Promise<string | null> {
  const result = await ctx.deps.command(["git", "rev-parse", "--show-toplevel"], { cwd: dir, timeoutMs: GIT_TIMEOUT, signal: ctx.signal }).catch(() => null);
  const top = result?.ok ? result.output.trim() : "";
  return top === "" ? null : top;
}

/** The repository the code of a flow is in, relative to the flow's folder: none for the outer one, or why it is not known. */
type CodeRepo = { repo?: string } | { reason: string };

/** The folder a file of the flow is looked up from: its own, or the one above when the file is not there yet. */
async function folderOf(root: string, file: string): Promise<string> {
  const dir = path.join(root, patternDirectory(file));
  if (dir === root) return dir;
  const stats = await stat(dir).catch(() => null);
  return stats?.isDirectory() ? dir : path.dirname(dir);
}

/**
 * The repository the code of a flow is in (R1): the top of the repository each file is in, all of them the outer repository or all of
 * them one submodule below it. Any other mix is a reason.
 */
export async function codeRepoOf(ctx: FlowContext, id: string): Promise<CodeRepo> {
  const root = await ctx.deps.directory(id);
  const { files = [] } = ownerOf(flowOf(ctx, id), plansOf(ctx));
  const outer = await repoOf(ctx, root);
  const tops = await Promise.all(
    files.filter((file) => !file.startsWith(`${ctx.formalDir}/`)).map(async (file) => repoOf(ctx, await folderOf(root, file))),
  );
  if (tops.every((top) => top === outer)) return {};
  const [top] = tops;
  if (top && tops.every((other) => other === top) && outer && top.startsWith(`${outer}${path.sep}`)) {
    return { repo: path.relative(await realpath(root).catch(() => root), top) };
  }
  return { reason: "các file của luồng nằm ở nhiều repo, nên không biết code cũ nằm ở repo nào" };
}

/**
 * The commit of the code of a flow in its repository (R2): HEAD, or `commit` when that repository has it. The code's repository is the
 * outer one when codeRepoOf gives no repository. Undefined when git does not say.
 */
export async function codeCommitOf(ctx: FlowContext, id: string, commit?: string): Promise<{ commit: string; repo?: string } | undefined> {
  const found = await codeRepoOf(ctx, id);
  const repo = "reason" in found ? undefined : found.repo;
  const root = await ctx.deps.directory(id);
  const dir = repo === undefined ? root : path.resolve(root, repo);
  const owner = repo === undefined ? {} : { repo };
  if (commit !== undefined) {
    const known = await gitIn(ctx, dir, ["rev-parse", "--verify", `${commit}^{commit}`]);
    return known?.ok ? { commit, ...owner } : undefined;
  }
  const result = await gitIn(ctx, dir, ["rev-parse", "--verify", "HEAD"]);
  const sha = result?.ok ? result.output.trim() : "";
  return /^[0-9a-f]{7,64}$/.test(sha) ? { commit: sha, ...owner } : undefined;
}

/** Runs git in `dir`; null when the command itself fails. */
function gitIn(ctx: FlowContext, dir: string, args: readonly string[]): Promise<CommandResult | null> {
  return ctx.deps.command(["git", ...args], { cwd: dir, timeoutMs: GIT_TIMEOUT, signal: ctx.signal }).catch(() => null);
}

/** Puts coded work aside until the code it builds on exists. */
export async function release(ctx: FlowContext, id: string): Promise<void> {
  await putAside(ctx, id);
  if (flowOf(ctx, id).holdsFiles) return;
  update(
    ctx,
    id,
    (flow) => {
      flow.phase = "ready";
      flow.blockedBy = [];
    },
    "Cất code, đợi luồng nó dựa vào code xong rồi làm tiếp.",
  );
}

/** Code in this folder is neither committed nor put aside. */
export function withoutCheckpoints(ctx: FlowContext): void {
  ctx.deps.mutate((run) => {
    if (run.flows) run.flows.checkpoints = false;
  });
}

/** From here on the code of a failed flow stays where it is and keeps its files locked. */
export function stopCheckpoints(ctx: FlowContext, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  withoutCheckpoints(ctx);
  ctx.deps.log("warn", `Không commit hoặc cất code theo từng luồng được: ${message}. Từ đây luồng lỗi giữ khoá file cho đến khi sửa xong.`);
}

/** The code before the fix: the commit (HEAD unless given) with the patches that hold the code that shows the bug. Undefined when it is not known. */
async function codeBeforeFix(ctx: FlowContext, id: string, patches: string[] | null, commit?: string): Promise<NonNullable<FlowBug["oldCode"]> | undefined> {
  if (patches === null) return undefined;
  const code = await codeCommitOf(ctx, id, commit);
  return code && { ...code, patches };
}

/**
 * Sends a flow back into its own debate with the evidence. It goes on by itself as long as the failures change; a person is asked
 * when the same one keeps coming or after very many returns.
 */
export async function sendBack(
  ctx: FlowContext,
  id: string,
  evidence: string,
  options: {
    why: string;
    /** False when the flow is not to blame: a hung command, a wish of the person. */
    counts?: boolean;
    /** What failed, to recognise the same failure; false when nothing failed. */
    failure?: readonly string[] | false;
    /** The rules and bugs whose tests are weak. They tell the same failure in place of `failure`: the Critic words it anew each time. */
    weakIds?: readonly string[];
    /** The bug in the code this shows, when it is one. The next contract must have a test for it. */
    bug?: string | undefined;
    /** The commit of the code that shows the bug when it is not HEAD: the commit an early run tested. */
    commit?: string;
    /** The red log of the bug's tests on that code, when the run that failed named them. */
    red?: NonNullable<FlowBug["redLog"]>;
  },
): Promise<void> {
  const saved = await putAside(ctx, id);
  const { why, counts = true, failure = [evidence], weakIds, bug, commit, red } = options;
  const oldCode = bug ? await codeBeforeFix(ctx, id, saved, commit) : undefined;
  const before = flowOf(ctx, id);
  const returns = before.returns + (counts ? 1 : 0);
  const key = weakIds ? failedIdsKey(why, weakIds) : failure ? failureKey(why, failure) : undefined;
  const times = key !== undefined && before.failure?.key === key ? before.failure.times + 1 : 1;
  const at = ctx.deps.now();
  const change = (flow: FlowState) => {
    flow.evidence = evidence;
    flow.concerns = [];
    flow.round = 1;
    flow.returns = returns;
    flow.blockedBy = [];
    flow.testFixes = 0;
    flow.testFaults = 0;
    flow.weakTests = [];
    delete flow.testFault;
    flow.sendBacks = [...flow.sendBacks, { at, why, counts }];
    delete flow.recall;
    delete flow.directed;
    delete flow.deslop;
    if (key === undefined) delete flow.failure;
    else flow.failure = { key, times };
    if (!bug) return;
    const bugKey = key ?? failureKey(why, [bug]);
    noteBug(flow, { text: bug, key: bugKey, at });
    // A bug seen again gets the code and the log of this time: what was kept before is not about this code.
    const entry = flow.bugs.find((other) => other.key === bugKey);
    if (!entry) return;
    delete entry.oldRun;
    delete entry.redLog;
    if (oldCode) entry.oldCode = oldCode;
    else delete entry.oldCode;
    if (red) entry.redLog = red;
  };
  const same = times >= (weakIds ? MAX_SAME_WEAK : MAX_SAME_FAILURES);
  if (same || returns > MAX_RETURNS) {
    update(ctx, id, change);
    askPerson(ctx, id, stuckQuestion({ why, times: same ? times : MAX_RETURNS, same, evidence }));
    return;
  }
  update(
    ctx,
    id,
    (flow) => {
      change(flow);
      flow.phase = "drafting";
    },
    `${why}: quay về tranh luận${counts ? ` (lần ${returns})` : ""}.`,
  );
}

/** Sends a recalled flow back: another contract contradicts it, or the person directs it. */
export function sendBackRecalled(ctx: FlowContext, id: string): Promise<void> {
  const { recall = "", directed, evidence } = flowOf(ctx, id);
  if (!directed) return sendBack(ctx, id, recall, { why: "Contract trái với luồng khác" });
  return sendBack(ctx, id, evidence ? `${recall}\n\nBefore that:\n${evidence}` : recall, { why: "Bạn chỉ đạo", counts: false, failure: false });
}

/** Locks the contract. Flows that passed with another version of it are tested again. */
export function lockContract(ctx: FlowContext, id: string): void {
  const { contract, lockedKey, formal } = flowOf(ctx, id);
  const key = contractKey(contract!);
  update(
    ctx,
    id,
    (flow) => {
      flow.version += 1;
      flow.lockedKey = key;
      flow.phase = "ready";
    },
    `Đã khoá contract${formal?.properties.length ? `, AnTT chứng minh ${formal.properties.length} tính chất` : ""}.`,
  );
  // Reopen claims waiting on this contract are judged by whether it changed.
  ctx.deps.mutate((run) => {
    for (const flow of run.flows?.flows ?? []) {
      const mine = flow.reopenChecks.filter((check) => check.target === id);
      if (mine.length === 0) continue;
      flow.reopenChecks = flow.reopenChecks.filter((check) => check.target !== id);
      flow.reopenHits += mine.filter((check) => check.key !== key).length;
      flow.reopenMisses += mine.filter((check) => check.key === key).length;
    }
  });
  if (lockedKey === undefined || lockedKey === key) return;
  for (const other of dependents(id, boardOf(ctx), plansOf(ctx))) {
    if (other.phase !== "passed" && other.phase !== "checking") continue;
    update(ctx, other.id, (flow) => (flow.phase = "queued"), `Contract của ${id} đã đổi nên phải test lại.`);
  }
}
