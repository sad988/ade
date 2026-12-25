/** What the steps of a flow share: the board, the outside world and the ways a flow moves on. */
import type { AdeRun, WorkspaceTaskPlan } from "../../shared/contracts";
import { FLOW_LIMITS, type FlowBoard, type FlowPhase, type FlowState } from "../../shared/flows";
import type { FormalProperty, FormalState } from "../../shared/formal";
import type { Checkpoints } from "./workspace/checkpoints";
import type { CommandResult } from "./workspace/command";
import type { Parsed } from "./replies";
import { retryPrompt } from "./prompts";
import { dependents, ownerOf, type Plans } from "./schedule";

export type FlowRole = "proposer" | "critic" | "executor" | "reviewer";

export interface FlowTurn {
  role: FlowRole;
  /** Null for work on the whole job. */
  flowId: string | null;
  /** What the turn does, shown to people: "L3 · Vòng 1". */
  label: string;
  /** `fresh`: this agent knows nothing yet (first turn, or ADE was restarted). */
  prompt: (fresh: boolean) => string;
}

/** The outside world; faked in tests. */
export interface FlowDeps {
  getRun: () => AdeRun;
  mutate: (fn: (run: AdeRun) => void) => void;
  log: (level: "info" | "warn", message: string) => void;
  now: () => string;
  /** One agent turn. The same role and flow always reach the same agent. */
  turn: (turn: FlowTurn, signal: AbortSignal) => Promise<string>;
  /** Directory the flow is coded in; creates the job's worktree the first time. */
  directory: (flowId: string) => Promise<string>;
  command: (argv: readonly string[], options: { cwd: string; timeoutMs: number; signal: AbortSignal }) => Promise<CommandResult>;
  programExists: (program: string, cwd: string) => Promise<boolean>;
  /** Null when the code is written in the person's own checkout: nothing is committed or undone there. */
  checkpoints: (cwd: string) => Promise<Checkpoints | null>;
  /** A new proof state for the properties of a contract; the model lives in `root`. */
  formalState: (root: string, properties: readonly FormalProperty[]) => Promise<FormalState>;
  /** Proves the properties; resolves with what is still wrong. */
  prove: (flowId: string, signal: AbortSignal) => Promise<string[]>;
  /** The configured quality gates on the finished job. */
  qualityGates: (signal: AbortSignal) => Promise<string[]>;
  /** Puts a question to the person. */
  ask: (flowId: string, question: string) => void;
  /** New answers of the person to a flow, or "". Each is returned once. */
  takeAnswers: (flowId: string) => string;
  /** Runs `wait` while nothing but answers can move the job on, so other jobs may use the slot. */
  whileIdle: (wait: () => Promise<void>) => Promise<void>;
  commitMessage: (flowId: string) => string;
}

export interface FlowContext {
  deps: FlowDeps;
  signal: AbortSignal;
  /** Limits the agents at work at the same time. */
  slots: <T>(job: () => Promise<T>) => Promise<T>;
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

/** Asks an agent and reads the reply; an unreadable one is sent back once. */
export async function askAgent<T>(ctx: FlowContext, turn: FlowTurn, read: (raw: string) => Parsed<T>): Promise<T> {
  const first = read(await ctx.slots(() => ctx.deps.turn(turn, ctx.signal)));
  if (first.ok) return first.value;
  ctx.deps.log("warn", `${turn.label}: câu trả lời chưa dùng được, yêu cầu gửi lại. ${first.problem}`);
  // An agent that took over has not seen the question, so it gets that as well.
  const again = (fresh: boolean) => (fresh ? `${turn.prompt(true)}\n\n` : "") + retryPrompt(first.problem);
  const second = read(await ctx.slots(() => ctx.deps.turn({ ...turn, prompt: again }, ctx.signal)));
  if (second.ok) return second.value;
  throw new Error(`${turn.label}: câu trả lời của agent không dùng được sau 2 lần. ${second.problem}`);
}

export function askPerson(ctx: FlowContext, id: string, question: string): void {
  update(
    ctx,
    id,
    (flow) => {
      flow.phase = "asking";
      flow.question = { text: question, askedAt: ctx.deps.now() };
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
      flow.phase = "drafting";
      flow.round = 1;
      flow.returns = 0;
    },
    "Đã nhận câu trả lời, quay lại tranh luận.",
  );
}

/** Takes the uncommitted code of a flow out of the way, so others can use its files. */
export async function putAside(ctx: FlowContext, id: string): Promise<void> {
  const flow = flowOf(ctx, id);
  if (!flow.holdsFiles || !boardOf(ctx).checkpoints) return;
  const cwd = await ctx.deps.directory(id);
  const checkpoints = await ctx.deps.checkpoints(cwd);
  if (!checkpoints) return withoutCheckpoints(ctx);
  try {
    const { targetCwd, files = [] } = ownerOf(flow, plansOf(ctx));
    // The model is nobody else's file, and a proof that still holds is kept.
    const code = files.filter((file) => !file.startsWith(`${ctx.formalDir}/`));
    const patches = await checkpoints.putAside({ targetCwd, files: code }, `${id}-${flow.history.length}`);
    update(ctx, id, (f) => {
      f.patches = patches;
      f.holdsFiles = false;
    });
  } catch (error) {
    stopCheckpoints(ctx, error);
  }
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

/** Sends a flow back into its own debate with the evidence; asks the person after too many returns. */
export async function sendBack(ctx: FlowContext, id: string, evidence: string, options: { why: string; counts?: boolean }): Promise<void> {
  await putAside(ctx, id);
  const counts = options.counts ?? true;
  const limit = FLOW_LIMITS[flowOf(ctx, id).difficulty].returns;
  const returns = flowOf(ctx, id).returns + (counts ? 1 : 0);
  const change = (flow: FlowState) => {
    flow.evidence = evidence;
    flow.concerns = [];
    flow.round = 1;
    flow.blockedBy = [];
    delete flow.recall;
  };
  if (returns > limit) {
    update(ctx, id, change);
    askPerson(
      ctx,
      id,
      `Luồng này đã quay về tranh luận ${limit} lần mà vẫn chưa đạt (${options.why}). Bạn muốn xử lý thế nào?\n\nBằng chứng lần cuối:\n${evidence.slice(0, 3000)}`,
    );
    return;
  }
  update(
    ctx,
    id,
    (flow) => {
      change(flow);
      flow.returns = returns;
      flow.phase = "drafting";
    },
    `${options.why}: quay về tranh luận${counts ? ` (lần ${returns}/${limit})` : ""}.`,
  );
}

/** Locks the contract. Flows that passed with another version of it are tested again. */
export function lockContract(ctx: FlowContext, id: string): void {
  const { contract, lockedKey, formal } = flowOf(ctx, id);
  const { inputs, outputs, errors, rules } = contract!;
  const key = JSON.stringify({ inputs, outputs, errors, rules });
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
  if (lockedKey === undefined || lockedKey === key) return;
  for (const other of dependents(id, boardOf(ctx), plansOf(ctx))) {
    if (other.phase !== "passed") continue;
    update(ctx, other.id, (flow) => (flow.phase = "queued"), `Contract của ${id} đã đổi nên phải test lại.`);
  }
}
