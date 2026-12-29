/** Runs the flows of a job, until the final tests are through. */
import { type Directive, EARLY_UNIT_FLOWS, type FlowBoard, type FlowCheckStep, type FlowDifficulty, type FlowPhase, type FlowState } from "../../shared/flows";
import { assign, checkTests, cutBatch, joinGroup, runNamed, setUp, testBatch } from "./checks";
import { reopenFinal } from "./whole-job/cases";
import { finalTests } from "./whole-job/final-tests";
import { ownsOnlyRunner } from "./whole-job/triage";
import { code, takeFiles } from "./code";
import { answer, askPerson, boardOf, type FlowContext, type FlowDeps, flowOf, plansOf, putAside, release, sendBack, sendBackRecalled, update } from "./context";
import { brokenStepQuestion } from "./questions";
import { draft, prove, review } from "./debate";
import { dependencies, flowsToCode, flowsToRelease, isCoded, mayCheck, mayReview, nextBatch, ownerOf } from "./schedule";
import { earlyPlan, newlyPassed } from "./workspace/early-plan";
import { abandonEarly, cutEarly, goStraight, openEarly, runEarlyTests } from "./whole-job/early-tests";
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
function limiter(limit: number, jobSignal: AbortSignal): FlowContext["slots"] {
  let running = 0;
  const waiting: (() => void)[] = [];
  /** False when the wait was cut off; the place in the line is given up then. */
  const enter = (signal: AbortSignal) =>
    new Promise<boolean>((resolve) => {
      const come = () => {
        signal.removeEventListener("abort", leave);
        resolve(true);
      };
      const leave = () => {
        waiting.splice(waiting.indexOf(come), 1);
        resolve(false);
      };
      waiting.push(come);
      signal.addEventListener("abort", leave, { once: true });
    });
  return async (job, signal = jobSignal) => {
    if (signal.aborted) throw new Error("Run canceled.");
    if (running < limit) running += 1;
    else if (!(await enter(signal))) throw new Error("Run canceled.");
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
  pastReturns: 0,
  version: 0,
  concerns: [],
  answers: [],
  remarks: [],
  bugs: [],
  cases: [],
  softened: [],
  models: [],
  holdsFiles: false,
  patches: [],
  strayFiles: [],
  consensusStrikes: 0,
  testEdits: [],
  weakenedTests: [],
  testFixes: 0,
  testFaults: 0,
  weakTests: [],
  weakSeen: [],
  weakCaught: 0,
  falseClaims: [],
  sendBacks: [],
  blockingFindings: 0,
  productiveFindings: 0,
  reopenChecks: [],
  reopenHits: 0,
  reopenMisses: 0,
  blockedBy: [],
  commits: [],
  history: [],
});

/** Steps cut off by a restart start over; finished ones stay. */
function recover(ctx: FlowContext): void {
  // An early run a restart cut short is forgotten: its unit tests run again.
  ctx.deps.mutate((run) => {
    if (run.flows) run.flows.earlyTests = run.flows.earlyTests.filter(({ status }) => status !== "running");
  });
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
  if (extra) addFlow(ctx, extra, personsWords(note));
}

const personsWords = (note: string): string => `The person's words: ${note}`;

/** Work no flow covers; `details` says where it comes from. Returns the id of the new flow. */
function addFlow(ctx: FlowContext, extra: string, details: string): string {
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
      description: `${extra}\n\n${details}`,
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

/** What a direction may do to the steps at work. */
interface Steps {
  /** Stops a step without waiting for its end. */
  cut: (key: string) => void;
  /** Stops a step and waits until nothing of it runs any more. */
  halt: (key: string) => Promise<void>;
  isRunning: (key: string) => boolean;
  /** Runs final commands by name, now. */
  runNow: (ctx: FlowContext, names: readonly string[]) => Promise<{ summary: string; report: string }>;
}

/** Sends one flow back with a direction. Whatever it is doing stops. */
function direct(ctx: FlowContext, id: string, text: string, { cut }: Steps): void {
  const { phase } = flowOf(ctx, id);
  if (phase === "asking") return answer(ctx, id, text);
  if (phase === "drafting") {
    // The next draft reads every direction.
    update(ctx, id, () => {}, "Bạn chỉ đạo: soạn contract theo hướng mới.");
    return cut(id);
  }
  update(
    ctx,
    id,
    (f) => {
      f.recall = [f.directed ? f.recall : "", `The person directs: ${text}`].filter(Boolean).join("\n\n");
      f.directed = true;
    },
    "Bạn chỉ đạo: dừng bước đang làm, làm lại theo hướng mới.",
  );
  cut(phase === "testing" ? "batch" : id);
}

/** Finds out what a direction for the whole job means, does it, and says what came of it. */
async function directJob(ctx: FlowContext, { id: task, text }: Directive, steps: Steps): Promise<string> {
  let found = await assign(ctx, "directive", text, task);
  const said: string[] = [];
  if (found.run.length > 0) {
    const { summary, report } = await steps.runNow(ctx, found.run);
    said.push(summary);
    const wanted = found;
    const reported = await assign(ctx, "directive", `${text}\n\nADE has just run what they asked for. Leave \`run\` empty now and report.\n\n${report}`, task);
    found = {
      ...reported,
      flows: [...wanted.flows, ...reported.flows.filter(({ id }) => !wanted.flows.some((flow) => flow.id === id))],
      newFlow: reported.newFlow || wanted.newFlow,
    };
  }
  const { flows, open, newFlow: extra } = found;
  // The final tests would run on code that changes under them.
  if (flows.length > 0 || extra) await steps.halt("final");
  for (const { id, reason } of flows) direct(ctx, id, `${text}\n\nWhat goes against it: ${reason}`, steps);
  if (flows.length > 0) said.push(`${[...new Set(flows.map(({ id }) => id))].join(", ")} làm lại.`);
  if (extra) said.push(`Thêm luồng ${addFlow(ctx, extra, personsWords(text))}.`);
  return [...said, ...open].join(" ");
}

async function applyDirective(ctx: FlowContext, directive: Directive, steps: Steps): Promise<void> {
  const { text, flowId } = directive;
  let outcome: string;
  if (flowId && boardOf(ctx).flows.some(({ id }) => id === flowId)) {
    await steps.halt("final");
    direct(ctx, flowId, text, steps);
    outcome = `${flowId} làm lại theo chỉ đạo.`;
  } else {
    try {
      outcome = await directJob(ctx, directive, steps);
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      outcome = `Chưa làm được hết chỉ đạo (${reason}). Các bước sau vẫn theo chỉ đạo này.`;
    }
  }
  const now = ctx.deps.now();
  ctx.deps.mutate((run) => {
    const stored = run.directives?.find(({ id }) => id === directive.id);
    if (stored) Object.assign(stored, { appliedAt: now, outcome });
    // Flows that go back make the last result void. While flows are being fixed the count of the final tests goes on.
    if (run.flows?.final && run.flows.final.status !== "fixing" && !steps.isRunning("final") && run.flows.flows.some(({ phase, recall }) => phase !== "passed" || recall)) reopenFinal(run.flows, { decided: true });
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
const RECALLABLE: readonly FlowPhase[] = ["reviewing", "proving", "ready", "queued", "checking", "passed"];

const finished = (board: FlowBoard): boolean =>
  (board.final?.status === "passed" || board.final?.status === "failed") && board.flows.every((flow) => flow.phase === "passed");

export async function runFlows(ctx: FlowContext, input: Pick<FlowRunInput, "revisionNote" | "answerPollMs">): Promise<void> {
  const { deps, signal } = ctx;
  recover(ctx);
  if (input.revisionNote) {
    await applyNote(ctx, input.revisionNote);
    deps.mutate((run) => {
      delete run.activeRevision;
      reopenFinal(run.flows!, { decided: true });
    });
  } else if (boardOf(ctx).final?.status === "running" && boardOf(ctx).flows.some(({ phase, recall }) => phase !== "passed" || recall)) {
    // With every flow still passed the code is the same, so the final tests go on where the restart cut them off.
    deps.mutate((run) => reopenFinal(run.flows!, { decided: false }));
  }

  /** Steps at work: one per flow and per direction, plus "setup", "batch", "early" and "final". */
  const working = new Map<string, { done: Promise<void>; cut: () => void }>();
  let fatal: unknown;
  /** `onCut` leaves the board as if a step that was cut off had not begun. */
  const begin = (key: string, step: (ctx: FlowContext) => Promise<void>, onError: (error: unknown) => void, onCut: () => void = () => {}) => {
    const controller = new AbortController();
    const end = () => controller.abort();
    signal.addEventListener("abort", end, { once: true });
    const own = controller.signal;
    const done = step({ ...ctx, signal: own, slots: (job) => ctx.slots(job, own) })
      .catch((error: unknown) => {
        if (signal.aborted) return;
        if (own.aborted) onCut();
        else onError(error);
      })
      .finally(() => {
        signal.removeEventListener("abort", end);
        working.delete(key);
      });
    working.set(key, { done, cut: end });
  };
  const stop = (error: unknown) => {
    fatal ??= error;
    cut("early");
  };
  /** A step that broke down stops its own flow only. */
  const beginFlow = (id: string, step: (ctx: FlowContext) => Promise<void>) =>
    begin(
      id,
      step,
      (error) => {
        const message = error instanceof Error ? error.message : String(error);
        deps.log("warn", `${id}: ${message}`);
        askPerson(ctx, id, brokenStepQuestion(message));
      },
      () => {
        // It still holds its files, so what it wrote is put aside when it goes back.
        if (flowOf(ctx, id).phase === "coding") update(ctx, id, (flow) => (flow.phase = "ready"));
      },
    );

  const cut = (key: string) => working.get(key)?.cut();
  const halt = async (key: string) => {
    const step = working.get(key);
    step?.cut();
    await step?.done;
  };
  /** Commands of directions run one after the other, and no other test runs beside them. */
  let commands: Promise<unknown> = Promise.resolve();
  let commandsAsked = 0;
  const steps: Steps = {
    cut,
    halt,
    isRunning: (key) => working.has(key),
    runNow: async (own, names) => {
      commandsAsked += 1;
      const result = commands.then(async () => {
        await Promise.all([halt("final"), halt("batch"), halt("early")]);
        return runNamed(own, names);
      });
      commands = result.catch(() => {});
      return result.finally(() => (commandsAsked -= 1));
    },
  };

  function schedule(): void {
    const board = boardOf(ctx);
    if (!board.setupDone && !working.has("setup")) begin("setup", setUp, stop);
    for (const directive of newDirectives(ctx)) {
      const key = `direct:${directive.id}`;
      // The person does not wait for a free agent either.
      if (!working.has(key)) begin(key, (own) => applyDirective({ ...own, slots: (job) => job() }, directive, steps), stop);
    }
    for (const flow of board.flows) {
      if (working.has(flow.id)) continue;
      const { id, phase, recall, directed } = flow;
      if (directed && recall && phase === "asking") answer(ctx, id, recall);
      else if (recall && RECALLABLE.includes(phase)) beginFlow(id, (own) => sendBackRecalled(own, id));
      else if (phase === "drafting") beginFlow(id, (own) => draft(own, id));
      else if (phase === "reviewing" && mayReview(flow, board, plansOf(ctx))) beginFlow(id, (own) => review(own, id));
      else if (phase === "proving") beginFlow(id, (own) => prove(own, id));
      else if (phase === "checking" && mayCheck(flow, board, plansOf(ctx))) beginFlow(id, (own) => checkTests(own, id));
    }
    const idle = (flow: FlowState) => !working.has(flow.id);
    // Beside the final tests only their runner may change: see `ownsOnlyRunner`.
    const mayChange = (flow: FlowState) => idle(flow) && (!working.has("final") || ownsOnlyRunner(ctx, flow));
    for (const { id } of flowsToCode(boardOf(ctx), plansOf(ctx)).filter(mayChange)) {
      const start = takeFiles(ctx, id);
      beginFlow(id, (own) => code(own, id, start));
    }
    const waitsInVain = flowsToRelease(boardOf(ctx), plansOf(ctx));
    const mayTest = !working.has("batch") && commandsAsked === 0;
    if (mayTest) for (const { id } of waitsInVain.filter(mayChange)) beginFlow(id, (own) => release(own, id));
    if (mayTest && waitsInVain.length === 0) {
      const batch = nextBatch(boardOf(ctx), plansOf(ctx)).filter(mayChange).map(({ id }) => id);
      if (batch.length > 0) startBatch(batch);
    }
    const latest = boardOf(ctx);
    const allPassed = latest.flows.every(({ phase }) => phase === "passed");
    // Every flow passed: the early run is cut, and the final tests wait until it has cleaned up.
    if (allPassed) cut("early");
    const plan = working.has("early") || working.has("final") || commandsAsked > 0 ? null : earlyPlan(latest);
    if (plan) startEarly(plan);
    if (working.size === 0 && !finished(boardOf(ctx)) && allPassed) {
      if (latest.checkpoints && latest.flows.length >= EARLY_UNIT_FLOWS && newlyPassed(latest).length > 0) goStraight(ctx, latest.flows.map(({ id }) => id));
      begin("final", (own) => finalTests(own, (question, details) => addFlow(own, question, details)), stop, () =>
        deps.mutate((run) => {
          for (const step of run.flows!.final?.steps ?? []) if (step.status === "running") step.status = "pending";
        }),
      );
    }
  }

  function startEarly(plan: { steps: FlowCheckStep[]; flowIds: string[] }): void {
    const id = openEarly(ctx, plan);
    begin("early", (own) => runEarlyTests(own, id, plan.steps), (error) => abandonEarly(ctx, id, error), () => cutEarly(ctx, id));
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
    begin("batch", (own) => testBatch(own, batchId, ids), stop, () => cutBatch(ctx, batchId, ids));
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
    // The early run waits for nothing and holds no agent: it counts as work only once every flow passed.
    const allPassedNow = boardOf(ctx).flows.every(({ phase }) => phase === "passed");
    const atWork = [...working].filter(([key]) => key !== "early" || allPassedNow).map(([, step]) => step.done);
    const early = working.get("early");
    if (atWork.length > 0) {
      // Answers and directions of the person come in between.
      await Promise.race([...atWork, poll()]);
    } else if (asking && early) {
      // Only the early run is left beside a question: the run is awaited, and answers come in between.
      await Promise.race([early.done, poll()]);
    } else if (asking) {
      deps.log("info", "Mọi việc còn lại đang đợi bạn trả lời.");
      await deps.whileIdle(async () => {
        while (!signal.aborted && !takeAnswers() && newDirectives(ctx).length === 0) await poll();
      });
    } else {
      const { code: toCode, review: toReview } = await unblock(ctx);
      if (toReview) beginFlow(toReview, (own) => review(own, toReview));
      if (toCode) {
        const start = takeFiles(ctx, toCode);
        beginFlow(toCode, (own) => code(own, toCode, start));
      }
    }
  }
  // Agents and commands get the abort signal; wait until none of them writes any more.
  await Promise.all([...working.values()].map(({ done }) => done));
  if (signal.aborted) throw new Error("Run canceled.");
  throw fatal;
}

