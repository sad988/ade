/** The final tests of a job. Red cases do not stop them: their causes are found and corrected meanwhile. See docs/final-tests.md. */
import { type FlowCheckStep, type FlowFinalStep, MAX_RED_IN_A_ROW } from "../../../shared/flows";
import { flowPayoffNow } from "../../payoff";
import { commandText, run, runnerFlows } from "../checks";
import { boardOf, type FlowContext } from "../context";
import type { CommandResult } from "../workspace/command";
import { brokenCommand, parseCaseLine, sampleSteps } from "../workspace/final-commands";
import { excerpt } from "../workspace/judge";
import { oldFailures } from "./before-job";
import { type CaseRun, carryOver, caseLog, caseProblem, doneIds, hasNewCases, nextRun, startCases, takeResults, withoutCases } from "./cases";
import { runnerAtRest, startTriage, type Triage } from "./triage";

/** The progress of a command is saved at most this often. */
const SAVE_EVERY_MS = 2_000;

/** Lines of the command itself that go to the agent with its red cases. */
const LOG_LINES = 80;

interface StepRun {
  root: string;
  step: FlowCheckStep;
  /** Its place among the final commands. */
  index: number;
  /** The command single cases run with: the step itself, for a sample its full command. */
  select: FlowCheckStep | undefined;
  triage: Triage;
}

interface StepResult {
  ok: boolean;
  output: string;
  durationMs: number;
  /** Not just red cases: the command broke off or failed as a whole. */
  broken: boolean;
  /** So many red cases came in a row that the system itself is taken to be broken. */
  stopped: boolean;
}

/** Ids that need no run, for a command that lists its cases itself; one that ignores this runs them again. */
const DONE_CASES = "ADE_DONE_CASES";

/** Runs one command and saves the results of its cases while it runs. Red cases make it red whatever its exit code says. */
async function runCases(ctx: FlowContext, { root, step, index, select, triage }: StepRun, { argv, ids, kind }: CaseRun): Promise<StepResult> {
  const whole = ({ ok, output, durationMs }: CommandResult): StepResult => ({ ok, output, durationMs, broken: !ok, stopped: false });
  // The unit tests of a runner print such lines too, and those are no cases of the job.
  if (step.kind !== "e2e" && !select) return whole(await run(ctx, root, step, argv));
  const state = boardOf(ctx).final!.steps[index]!;
  const start = select ? (state.cases ?? []) : [];
  const done = ids ? [] : doneIds(start);
  const log = caseLog(start);
  let listed = state.listed === true;
  const now = () => Date.parse(ctx.deps.now());
  const started = now();
  let saved = started;
  const save = (at: number, more: Partial<FlowFinalStep> = {}) => {
    saved = at;
    ctx.deps.mutate((run) => {
      Object.assign(run.flows!.final!.steps[index]!, { cases: log.all(), leftMs: log.leftMs(at - started), ...(listed ? { listed } : {}) }, more);
    });
  };
  let inARow = 0;
  let stopped = false;
  const recent: string[] = [];
  const onLine = (line: string) => {
    const entry = parseCaseLine(line);
    if (!entry) {
      recent.push(line);
      if (recent.length > LOG_LINES) recent.shift();
      return undefined;
    }
    // The case that ran when the command was told to stop may fail only because of that; it stays open.
    if ((stopped || ctx.signal.aborted) && entry.status === "failed") return undefined;
    listed ||= entry.status === "planned" && !ids;
    log.add(entry);
    const at = now();
    if (at - saved >= SAVE_EVERY_MS) save(at);
    if (entry.status === "planned") return undefined;
    inARow = entry.status === "failed" ? inARow + 1 : 0;
    if (entry.status === "failed" && select) triage.add(step, [entry], recent.join("\n"));
    // What was red before may well be red again, one after the other.
    stopped ||= kind !== "red" && select !== undefined && inARow >= MAX_RED_IN_A_ROW;
    return stopped ? `stopped after ${inARow} red cases in a row` : undefined;
  };
  const result = await run(ctx, root, step, argv, { onLine, ...(done.length > 0 ? { env: { [DONE_CASES]: done.join(",") } } : {}) });
  if (log.all().length === 0) return whole(result);
  // A command that ran to its end named all its cases, also when it does not list them first.
  listed ||= !ids && !stopped;
  save(now(), { leftMs: undefined });
  const asked = ids && new Set(ids);
  const cases = log.all().filter(({ id }) => !asked || asked.has(id));
  const red = cases.some(({ status }) => status === "failed");
  const open = cases.some(({ status }) => status === "planned");
  const problem = caseProblem(cases);
  return {
    ok: result.ok && !problem,
    output: problem ? `${result.output}\nerror: ${problem}` : result.output,
    durationMs: result.durationMs,
    // Without a command to select single cases with, the red ones are explained by the output as a whole.
    broken: !stopped && (open || (red ? !select : !result.ok)),
    stopped,
  };
}

const RUN_NOTES = { red: "chạy phần đỏ lần trước", rest: "chạy các case chưa có kết quả", all: "phần đỏ lần trước đã xanh, chạy đủ một lần" } as const;

/** What was red comes first, then the rest, whether that is red again or not. Cases that passed never run again. */
async function runFinalStep(ctx: FlowContext, input: StepRun): Promise<StepResult> {
  const { step, index, select } = input;
  const stateOf = () => boardOf(ctx).final!.steps[index]!;
  if (!select) ctx.deps.mutate((run) => void delete run.flows!.final!.steps[index]!.cases);
  const done = new Set<CaseRun["kind"]>();
  const total: StepResult = { ok: true, output: "", durationMs: 0, broken: false, stopped: false };
  for (let next = nextRun(step, select, stateOf(), done); next; next = nextRun(step, select, stateOf(), done)) {
    const { kind, ids } = next;
    const kept = doneIds(stateOf().cases ?? []).length;
    if (kind !== "all" || done.size > 0) ctx.deps.log("info", `${step.name}: ${RUN_NOTES[kind]}${ids ? ` (${ids.length} case, giữ ${kept} case đã có kết quả)` : ""}.`);
    ctx.deps.mutate((run) => {
      const state = run.flows!.final!.steps[index]!;
      if (kind === "red" && !ids) state.redOnly = true;
      else delete state.redOnly;
    });
    done.add(kind);
    const { ok, output, durationMs, broken, stopped } = await runCases(ctx, input, next);
    total.ok &&= ok;
    total.output = output;
    total.durationMs += durationMs;
    if (broken || stopped) return { ...total, broken, stopped };
  }
  const red = (stateOf().cases ?? []).some(({ status }) => status === "failed");
  return { ...total, ok: total.ok && !red };
}

/** The order of the commands: what is quick to tell comes before the full end-to-end runs that have a sample. */
function runOrder(steps: readonly FlowCheckStep[], samples: ReadonlyMap<FlowCheckStep, FlowCheckStep>): number[] {
  const waits = (step: FlowCheckStep) => samples.size > 0 && step.kind === "e2e" && !samples.has(step);
  const indexes = steps.map((_, index) => index);
  return [...indexes.filter((index) => !waits(steps[index]!)), ...indexes.filter((index) => waits(steps[index]!))];
}

/** What the agent reads about a red command. Failures that are old are named once, so that no flow goes back for them. */
function failureText(step: FlowCheckStep, output: string, { old, fresh }: { old: readonly string[]; fresh: readonly string[] }): string {
  const head = [`### ${step.name}`, `$ ${commandText(step)}`];
  if (old.length === 0) return [...head, excerpt(output, 12_000)].join("\n");
  const known = `ADE ran the command on the code before the job as well. ${old.length} failures are there too; leave them out, also where the log below shows them. New since the job:`;
  return [...head, known, ...fresh, "", excerpt(output, 12_000)].join("\n");
}

/** Runs the final commands. The flow that caused a failure goes back at once, but its product code is only written once this ends. */
export async function finalTests(ctx: FlowContext, addFlow: (question: string, details: string) => string): Promise<void> {
  const { checks, final: earlier, flows } = boardOf(ctx);
  const root = await ctx.deps.directory(flows[0]!.id);
  const samples = sampleSteps(checks.final);
  const selectOf = (step: FlowCheckStep): FlowCheckStep | undefined => [step, samples.get(step)].find((command) => command?.caseArgs);
  // Cut off without any change to the code: every result stays, not only passed cases.
  const goesOn = earlier?.status === "running" && !earlier.changed;
  const steps = checks.final.map((step): FlowFinalStep => {
    const before = earlier?.steps.find(({ name }) => name === step.name);
    return before ? carryOver(before, { sameCode: goesOn, selectable: selectOf(step) !== undefined }) : { name: step.name, status: "pending" };
  });
  ctx.deps.mutate((r) => {
    r.flows!.final = { status: "running", round: (earlier?.round ?? 0) + (goesOn ? 0 : 1), steps, open: [] };
  });
  const names = steps.filter(({ status }) => status === "pending").map(({ name }) => name);
  ctx.deps.log("info", `${goesOn ? "Chạy tiếp" : "Mọi luồng đã đạt. Bắt đầu"} test cuối: ${names.join(", ") || "chỉ còn tìm luồng gây lỗi"}.`);
  const stateOf = (index: number) => boardOf(ctx).final!.steps[index]!;
  const setStep = (index: number, change: Partial<FlowFinalStep>) =>
    ctx.deps.mutate((r) => {
      Object.assign(r.flows!.final!.steps[index]!, change);
    });

  const triage = startTriage(ctx, addFlow);
  // What was red when a restart cut the run off has no place yet.
  for (const [index, step] of checks.final.entries()) {
    const red = (stateOf(index).cases ?? []).filter(({ status }) => status === "failed");
    if (red.length > 0) triage.add(step, red);
  }
  /** Failures no red case explains. */
  const failures: string[] = [];
  let halted = false;

  const runStep = async (index: number): Promise<void> => {
    const step = checks.final[index]!;
    const select = selectOf(step);
    const family = checks.final.flatMap((other, at) => (select && other !== step && selectOf(other) === select ? [at] : []));
    if (step.kind === "e2e") await runnerAtRest(ctx);
    const cases = select ? startCases(stateOf(index), family.flatMap((at) => stateOf(at).cases ?? []), select !== step) : [];
    setStep(index, { status: "running", ...(cases.length > 0 ? { cases } : {}) });
    const { ok, output, durationMs, broken, stopped } = await runFinalStep(ctx, { root, step, index, select, triage });
    setStep(index, { status: ok ? "passed" : "failed", durationMs });
    ctx.deps.mutate((r) => {
      for (const at of family) takeResults(r.flows!.final!.steps[at]!, stateOf(index).cases ?? []);
    });
    const runner = broken && (stateOf(index).cases ?? []).length === 0 ? runnerFlows(ctx, root, step)[0] : undefined;
    const refused = runner && (await brokenCommand(step, (own, argv, options) => run(ctx, root, own, argv, options)));
    if (runner && refused) await triage.returnRunner(runner, refused);
    else if (broken) {
      // An end-to-end command needs its whole system, which only stands for the code of the job.
      const compared = select || step.kind === "e2e" ? null : await oldFailures(ctx, root, step, output);
      const { old = [], fresh = [] } = compared ?? {};
      if (old.length > 0) setStep(index, { old, ...(fresh.length === 0 ? { status: "passed" } : {}) });
      if (compared && fresh.length === 0) return void ctx.deps.log("info", `${step.name}: ${old.length} lỗi đều có từ trước job, bỏ qua.`);
      failures.push(failureText(step, select ? withoutCases(output) : output, { old, fresh }));
    }
    if (!stopped) return;
    halted = true;
    ctx.deps.log("warn", `${step.name}: ${MAX_RED_IN_A_ROW} case đỏ liên tiếp, có thể cả hệ thống đang hỏng. Dừng test để tìm nguyên nhân.`);
  };

  const isOpen = (index: number) => stateOf(index).status === "pending";
  /** The full command runs these cases as well, and brings only the red ones back. */
  const isCovered = (step: FlowCheckStep, index: number) => selectOf(step) !== undefined && selectOf(step) !== step && !hasNewCases(stateOf(index));
  for (const index of runOrder(checks.final, samples)) {
    const step = checks.final[index]!;
    const full = step.kind === "e2e" && !samples.has(step);
    if (!isOpen(index) || isCovered(step, index)) continue;
    // A command that failed as a whole says that the rest would run on broken code or on a broken system.
    if (halted || (full && samples.size > 0 && failures.length > 0)) continue;
    const brings = hasNewCases(stateOf(index));
    await runStep(index);
    if (!full || !selectOf(step)) continue;
    await triage.settled();
    // The product may only change between two full commands. One that only repeated red cases is no reason to keep the next one waiting.
    if (brings && triage.returned.size > 0) break;
  }
  await triage.settled();
  const isQuiet = () => !halted && failures.length === 0 && triage.returned.size === 0;
  for (const index of checks.final.keys()) if (isQuiet() && isOpen(index)) await runStep(index);
  await triage.settled();
  const held = checks.final.filter((_step, index) => isOpen(index)).map(({ name }) => name);
  if (held.length > 0) ctx.deps.log("info", `Chưa chạy, để lượt sau: ${held.join(", ")}.`);
  if (triage.returned.size === 0) failures.push(...(await ctx.deps.qualityGates(ctx.signal)));
  if (ctx.signal.aborted) throw new Error("Run canceled.");
  if (failures.length > 0) await triage.place(failures.join("\n\n"));

  const { returned, open } = triage;
  const green = returned.size === 0 && failures.length === 0 && boardOf(ctx).final!.steps.every(({ status }) => status === "passed");
  ctx.deps.mutate((r) => {
    const final = r.flows!.final!;
    final.status = green ? "passed" : returned.size > 0 ? "fixing" : "failed";
    final.open = [...open];
    if (!green) return void r.flows!.finalRounds.push({ round: final.round, at: ctx.deps.now(), returned: [...returned] });
    const at = ctx.deps.now();
    for (const flow of r.flows!.flows) flow.score = flowPayoffNow(flow, r.flows, at);
  });
  if (green) ctx.deps.log("info", "Test cuối đạt hết.");
}
