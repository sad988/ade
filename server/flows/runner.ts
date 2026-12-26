/** Runs the flows of a job, until the final tests are through. */
import type { Directive, FlowBoard, FlowDifficulty, FlowPhase, FlowState } from "../../shared/flows";
import { assign, finalTests, joinGroup, setUp, testBatch } from "./checks";
import { code, takeFiles } from "./code";
import { answer, askPerson, boardOf, type FlowContext, type FlowDeps, flowOf, plansOf, putAside, release, sendBack, sendBackRecalled, update } from "./context";
import { brokenStepQuestion } from "./questions";
import { draft, prove, review } from "./debate";
import { dependencies, flowsToCode, flowsToRelease, isCoded, mayReview, nextBatch, ownerOf } from "./schedule";
import { tasksConflict } from "./workspace/files";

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
  bugs: [],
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
      bug: reason,
      counts: false,
    });
  }
  for (const remark of open) ctx.deps.log("info", `Không cần sửa code: ${remark}`);
  if (extra) addFlow(ctx, extra, note);
}

/** Work no flow covers. Returns the id of the new flow. */
function addFlow(ctx: FlowContext, extra: string, note: string): string {
  const now = ctx.deps.now();
  let added = "";
  ctx.deps.mutate((run) => {
    const taken = new Set(run.tasksPlan.map(({ id }) => id));
    let number = run.tasksPlan.length + 1;
    while (taken.has(`L${number}`)) number += 1;
    const id = `L${number}`;
    added = id;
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
  return added;
}

// ---------------------------------------------------------------------------
// Directions of the person
// ---------------------------------------------------------------------------

const newDirectives = (ctx: FlowContext): Directive[] => ctx.deps.getRun().directives?.filter(({ appliedAt }) => !appliedAt) ?? [];

/** Sends one flow back with a direction, as soon as its current step ends. */
function direct(ctx: FlowContext, id: string, text: string, atWork: boolean): void {
  const flow = flowOf(ctx, id);
  if (flow.phase === "asking") return answer(ctx, id, text);
  // Its next draft reads every direction anyway.
  if (flow.phase === "drafting" && !atWork) return;
  update(
    ctx,
    id,
    (f) => {
      f.recall = [f.directed ? f.recall : "", `The person directs: ${text}`].filter(Boolean).join("\n\n");
      f.directed = true;
    },
    "Bạn chỉ đạo: làm lại theo hướng mới khi bước hiện tại xong.",
  );
}

async function applyDirective(ctx: FlowContext, directive: Directive, isAtWork: (id: string) => boolean): Promise<void> {
  const { text, flowId } = directive;
  const changed: string[] = [];
  let outcome = "";
  if (flowId && boardOf(ctx).flows.some(({ id }) => id === flowId)) {
    direct(ctx, flowId, text, isAtWork(flowId));
    changed.push(flowId);
  } else {
    try {
      const { flows, open, newFlow: extra } = await assign(ctx, "directive", text);
      for (const { id, reason } of flows) {
        direct(ctx, id, `${text}\n\nWhat goes against it: ${reason}`, isAtWork(id));
        changed.push(id);
      }
      const added = extra ? addFlow(ctx, extra, text) : "";
      outcome = [changed.length > 0 ? `${changed.join(", ")} làm lại.` : "", added ? `Thêm luồng ${added}.` : "", ...open].filter(Boolean).join(" ");
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      outcome = `Chưa rà được luồng đã làm (${reason}). Các bước sau vẫn theo chỉ đạo này.`;
    }
  }
  const now = ctx.deps.now();
  ctx.deps.mutate((run) => {
    const stored = run.directives?.find(({ id }) => id === directive.id);
    if (stored) Object.assign(stored, { appliedAt: now, outcome: outcome || `${changed.join(", ")} làm lại theo chỉ đạo.` });
    // Flows that go back make the last result void. While flows are being fixed the count of the final tests goes on.
    if (run.flows?.final && run.flows.final.status !== "fixing" && run.flows.flows.some(({ phase, recall }) => phase !== "passed" || recall)) delete run.flows.final;
  });
  ctx.deps.log("info", `Đã nhận chỉ đạo${flowId ? ` cho ${flowId}` : ""}. ${outcome}`.trim());
}

// ---------------------------------------------------------------------------
// Flows that all wait
// ---------------------------------------------------------------------------

/** After so many times a person looks at it: something keeps bringing the flows into the same place. */
const MAX_UNBLOCKED = 5;

/** Nobody is at work and nobody asks, so one flow has to go on although it waits for another. */
async function unblock(ctx: FlowContext): Promise<{ code?: string; review?: string }> {
  const { flows, unblocked } = boardOf(ctx);
  const waiting = flows.filter(({ phase }) => phase !== "passed");
  const states = waiting.map(({ id, phase }) => `${id}: ${phase}`).join(", ");
  const first = (phase: FlowPhase) => waiting.find((flow) => flow.phase === phase);
  const plans = plansOf(ctx);
  // Best is a flow whose base has its code, then a contract others wait for.
  const free = waiting.find((flow) => flow.phase === "ready" && dependencies(flow, boardOf(ctx), plans).every(isCoded));
  const stuck = free ?? first("reviewing") ?? first("ready") ?? first("queued");
  if (!stuck || unblocked >= MAX_UNBLOCKED) {
    const { id } = stuck ?? waiting[0] ?? flows[0]!;
    askPerson(ctx, id, {
      text: "Các luồng chờ nhau và ADE chưa tự gỡ được. Làm lại luồng này từ đầu không?",
      options: [
        { answer: "Làm lại luồng này từ đầu", effect: "các luồng khác giữ nguyên" },
        { answer: "Bỏ phần đang vướng, làm phần còn lại", effect: "luồng này thu hẹp contract" },
      ],
      recommended: "Làm lại luồng này từ đầu",
      reason: "các luồng khác đang chờ file hoặc contract của nó",
      details: states,
    });
    return {};
  }
  ctx.deps.mutate((run) => {
    run.flows!.unblocked += 1;
  });
  ctx.deps.log("warn", `Các luồng chờ nhau (${states}). ADE cho ${stuck.id} đi trước.`);
  if (stuck.phase === "reviewing") return { review: stuck.id };
  if (stuck.phase === "ready") {
    // Nobody is coding, so the files are only held by flows that wait themselves.
    for (const other of waiting) {
      if (other.id === stuck.id || !other.holdsFiles || !tasksConflict(ownerOf(stuck, plans), ownerOf(other, plans))) continue;
      await (other.phase === "queued" ? release(ctx, other.id) : putAside(ctx, other.id));
    }
    return { code: stuck.id };
  }
  update(ctx, stuck.id, (flow) => {
    flow.phase = "ready";
    flow.blockedBy = [];
  }, "Các luồng chờ nhau: làm tiếp từ bước code.");
  return { code: stuck.id };
}

/** Phases in which nothing runs that would send a recalled flow back itself. */
const RECALLABLE: readonly FlowPhase[] = ["reviewing", "proving", "ready", "queued", "passed"];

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
      askPerson(ctx, id, brokenStepQuestion(message));
    });

  function schedule(): void {
    const board = boardOf(ctx);
    if (!board.setupDone && !working.has("setup")) begin("setup", () => setUp(ctx), stop);
    // The final tests would run on code that changes under them; what is said meanwhile counts right after them.
    const directive = working.has("final") || working.has("direct") ? undefined : newDirectives(ctx)[0];
    if (directive) begin("direct", () => applyDirective(ctx, directive, (id) => working.has(id)), stop);
    for (const flow of board.flows) {
      if (working.has(flow.id)) continue;
      const { id, phase, recall, directed } = flow;
      if (directed && recall && phase === "asking") answer(ctx, id, recall);
      else if (recall && RECALLABLE.includes(phase)) beginFlow(id, () => sendBackRecalled(ctx, id));
      else if (phase === "drafting") beginFlow(id, () => draft(ctx, id));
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

  const wait = () =>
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

  let pending: Promise<void> | undefined;
  /** One timer at a time, however often the loop comes by. */
  const poll = () => (pending ??= wait().finally(() => (pending = undefined)));

  while (!signal.aborted && fatal === undefined) {
    takeAnswers();
    schedule();
    if (finished(boardOf(ctx)) && working.size === 0 && newDirectives(ctx).length === 0) return;
    const asking = boardOf(ctx).flows.some(({ phase }) => phase === "asking");
    if (working.size > 0) {
      // Answers and directions of the person come in between.
      await Promise.race([...working.values(), poll()]);
    } else if (asking) {
      deps.log("info", "Mọi việc còn lại đang đợi bạn trả lời.");
      await deps.whileIdle(async () => {
        while (!signal.aborted && !takeAnswers() && newDirectives(ctx).length === 0) await poll();
      });
    } else {
      const { code: toCode, review: toReview } = await unblock(ctx);
      if (toReview) beginFlow(toReview, () => review(ctx, toReview));
      if (toCode) {
        const start = takeFiles(ctx, toCode);
        beginFlow(toCode, () => code(ctx, toCode, start));
      }
    }
  }
  // Agents and commands get the abort signal; wait until none of them writes any more.
  await Promise.all(working.values());
  if (signal.aborted) throw new Error("Run canceled.");
  throw fatal;
}

