/** Runs the flows of a job, until the final tests are through. */
import type { FlowBoard, FlowDifficulty, FlowState } from "../../shared/flows";
import { assign, finalTests, joinGroup, setUp, testBatch } from "./checks";
import { code, takeFiles } from "./code";
import { answer, askPerson, boardOf, type FlowContext, type FlowDeps, plansOf, release, sendBack, update } from "./context";
import { draft, prove, review } from "./debate";
import { flowsToCode, flowsToRelease, mayReview, nextBatch } from "./schedule";

const ANSWER_POLL_MS = 2_000;

export interface FlowRunInput {
  signal: AbortSignal;
  formal: boolean;
  formalDir: string;
  /** Agents at work at the same time. */
  maxAgents: number;
  /** What the person wrote when sending the finished job back. */
  revisionNote?: string | undefined;
  answerPollMs?: number;
}

export function createContext(deps: FlowDeps, input: Omit<FlowRunInput, "revisionNote" | "answerPollMs">): FlowContext {
  return { deps, ...input, slots: limiter(Math.max(1, input.maxAgents), input.signal) };
}

/** Runs at most `limit` jobs at once, in the order they came. */
function limiter(limit: number, signal: AbortSignal): FlowContext["slots"] {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (job) => {
    if (running >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    else running += 1;
    try {
      if (signal.aborted) throw new Error("Run canceled.");
      return await job();
    } finally {
      const next = waiting.shift();
      // The slot goes straight to the next one, so nobody can take it in between.
      if (next) next();
      else running -= 1;
    }
  };
}

export const newFlow = (id: string, now: string, difficulty: FlowDifficulty = "normal"): FlowState => ({
  id,
  difficulty,
  phase: "drafting",
  since: now,
  round: 1,
  returns: 0,
  version: 0,
  concerns: [],
  answers: [],
  remarks: [],
  holdsFiles: false,
  patches: [],
  blockedBy: [],
  commits: [],
  history: [],
});

/** Steps cut off by a restart start over; finished ones stay. */
function recover(ctx: FlowContext): void {
  for (const flow of boardOf(ctx).flows) {
    if (flow.phase === "coding") update(ctx, flow.id, (f) => (f.phase = "ready"), "ADE khởi động lại, code tiếp từ phần đang dở.");
    if (flow.phase === "testing") update(ctx, flow.id, (f) => (f.phase = "queued"), "ADE khởi động lại, test lại.");
  }
}

/** A person's note goes to the flows it is about, or becomes a flow of its own. */
async function applyNote(ctx: FlowContext, note: string): Promise<void> {
  const { flows, open, newFlow: extra } = await assign(ctx, "note", note);
  for (const { id, reason } of flows) {
    await sendBack(ctx, id, `The person looked at the result and asks for a change:\n${reason}\n\nTheir words: ${note}`, {
      why: "Bạn yêu cầu sửa",
      counts: false,
    });
  }
  for (const remark of open) ctx.deps.log("info", `Không cần sửa code: ${remark}`);
  if (!extra) return;
  const now = ctx.deps.now();
  ctx.deps.mutate((run) => {
    const taken = new Set(run.tasksPlan.map(({ id }) => id));
    let number = run.tasksPlan.length + 1;
    while (taken.has(`L${number}`)) number += 1;
    const id = `L${number}`;
    const { targetCwd, targetWorkspaceId } = run.tasksPlan[0]!;
    const title = extra.split("\n")[0]!.slice(0, 80);
    run.tasksPlan.push({
      id,
      title,
      description: `${extra}\n\nThe person's words: ${note}`,
      targetCwd,
      ...(targetWorkspaceId ? { targetWorkspaceId } : {}),
      acceptanceCriteria: [title],
      dependsOn: [],
    });
    run.flows!.flows.push(newFlow(id, now));
    const { taskId: _id, title: _title, description: _text, ...place } = run.executions[0]!;
    run.executions.push({
      taskId: id,
      title,
      description: extra,
      targetCwd: place.targetCwd,
      sourceWorkspaceId: place.sourceWorkspaceId,
      executionWorkspaceId: place.executionWorkspaceId,
      executionCwd: place.executionCwd,
      branchName: place.branchName,
      isWorktree: place.isWorktree,
      status: "pending",
      reviewCycles: 0,
      updatedAt: now,
    });
  });
}

const finished = (board: FlowBoard): boolean =>
  (board.final?.status === "passed" || board.final?.status === "failed") && board.flows.every((flow) => flow.phase === "passed");

export async function runFlows(ctx: FlowContext, input: Pick<FlowRunInput, "revisionNote" | "answerPollMs">): Promise<void> {
  const { deps, signal } = ctx;
  recover(ctx);
  if (input.revisionNote) {
    await applyNote(ctx, input.revisionNote);
    deps.mutate((run) => {
      delete run.activeRevision;
      // The next final tests start a new count.
      delete run.flows!.final;
    });
  } else if (boardOf(ctx).final?.status === "running") {
    deps.mutate((run) => {
      delete run.flows!.final;
    });
  }

  /** Steps at work: one per flow, plus "setup", "batch" and "final". */
  const working = new Map<string, Promise<void>>();
  let fatal: unknown;
  const begin = (key: string, step: () => Promise<void>, onError: (error: unknown) => void) => {
    const promise = step()
      .catch((error: unknown) => {
        if (signal.aborted) return;
        onError(error);
      })
      .finally(() => working.delete(key));
    working.set(key, promise);
  };
  const stop = (error: unknown) => {
    fatal ??= error;
  };
  /** A step that broke down stops its own flow only. */
  const beginFlow = (id: string, step: () => Promise<void>) =>
    begin(id, step, (error) => {
      const message = error instanceof Error ? error.message : String(error);
      deps.log("warn", `${id}: ${message}`);
      askPerson(ctx, id, `Bước này bị lỗi: ${message}\n\nTrả lời để thử lại, kèm hướng dẫn nếu cần.`);
    });

  function schedule(): void {
    const board = boardOf(ctx);
    if (!board.setupDone && !working.has("setup")) begin("setup", () => setUp(ctx), stop);
    for (const flow of board.flows) {
      if (working.has(flow.id)) continue;
      const { id, phase, recall } = flow;
      if (recall && ["ready", "queued", "passed"].includes(phase)) {
        beginFlow(id, () => sendBack(ctx, id, recall, { why: "Contract trái với luồng khác" }));
      } else if (phase === "drafting") beginFlow(id, () => draft(ctx, id));
      else if (phase === "reviewing" && mayReview(flow, board, plansOf(ctx))) beginFlow(id, () => review(ctx, id));
      else if (phase === "proving") beginFlow(id, () => prove(ctx, id));
    }
    const idle = (flow: FlowState) => !working.has(flow.id);
    for (const { id } of flowsToCode(boardOf(ctx), plansOf(ctx)).filter(idle)) {
      const start = takeFiles(ctx, id);
      beginFlow(id, () => code(ctx, id, start));
    }
    const waitsInVain = flowsToRelease(boardOf(ctx), plansOf(ctx));
    if (!working.has("batch")) for (const { id } of waitsInVain.filter(idle)) beginFlow(id, () => release(ctx, id));
    if (!working.has("batch") && waitsInVain.length === 0) {
      const batch = nextBatch(boardOf(ctx), plansOf(ctx)).filter(idle).map(({ id }) => id);
      if (batch.length > 0) startBatch(batch);
    }
    if (working.size === 0 && !finished(boardOf(ctx)) && boardOf(ctx).flows.every(({ phase }) => phase === "passed")) {
      begin("final", () => finalTests(ctx), stop);
    }
  }

  function startBatch(ids: string[]): void {
    const batchId = `test-${boardOf(ctx).batches.length + 1}`;
    for (const id of ids) {
      joinGroup(ctx, id);
      update(ctx, id, (flow) => (flow.phase = "testing"));
    }
    deps.mutate((run) => {
      run.flows!.batches.push({ id: batchId, flowIds: ids, startedAt: deps.now(), failedIds: [] });
    });
    deps.log("info", ids.length > 1 ? `Gom ${ids.join(" + ")} test contract trong một lượt.` : `Không còn luồng nào đang code, test riêng ${ids[0]}.`);
    begin("batch", () => testBatch(ctx, batchId, ids), stop);
  }

  /** True when a person answered something. */
  function takeAnswers(): boolean {
    let any = false;
    for (const { id, phase } of boardOf(ctx).flows) {
      if (phase !== "asking" || working.has(id)) continue;
      const reply = deps.takeAnswers(id);
      if (!reply) continue;
      any = true;
      answer(ctx, id, reply);
    }
    return any;
  }

  const poll = () =>
    new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, input.answerPollMs ?? ANSWER_POLL_MS);
      signal.addEventListener("abort", done, { once: true });
      if (signal.aborted) done();
    });

  while (!signal.aborted && fatal === undefined) {
    takeAnswers();
    schedule();
    if (finished(boardOf(ctx)) && working.size === 0) return;
    const asking = boardOf(ctx).flows.some(({ phase }) => phase === "asking");
    if (working.size > 0) {
      await Promise.race([...working.values(), ...(asking ? [poll()] : [])]);
    } else if (asking) {
      deps.log("info", "Mọi việc còn lại đang đợi bạn trả lời.");
      await deps.whileIdle(async () => {
        while (!signal.aborted && !takeAnswers()) await poll();
      });
    } else {
      const states = boardOf(ctx).flows.map((flow) => `${flow.id}: ${flow.phase}`).join(", ");
      throw new Error(`Các luồng đang chờ nhau nên không đi tiếp được (${states}).`);
    }
  }
  // Agents and commands get the abort signal; wait until none of them writes any more.
  await Promise.all(working.values());
  if (signal.aborted) throw new Error("Run canceled.");
  throw fatal;
}

