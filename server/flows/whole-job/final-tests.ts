/** The final tests of a job: samples first, then the full commands; after a failure what was red comes first. See docs/final-tests.md. */
import { type FlowCheckStep, type FlowFinalStep, MAX_RED_CASES } from "../../../shared/flows";
import { flowPayoffNow } from "../../payoff";
import { blame, commandText, returnBlamed, run } from "../checks";
import { boardOf, type FlowContext } from "../context";
import type { Assignment } from "../replies";
import { type CaseRun, carryOver, caseLog, caseProblem, failedCaseLines, nextRun, parseCaseLine, settledIds, staysRed, startCases, withoutCases } from "./cases";
import type { CommandResult } from "../workspace/command";
import { excerpt } from "../workspace/judge";

/** The progress of a command is saved at most this often. */
const SAVE_EVERY_MS = 2_000;

/** The end-to-end commands that try a few cases of a longer one, each with that one: the longer command plus arguments that select them. */
function sampleSteps(steps: readonly FlowCheckStep[]): Map<FlowCheckStep, FlowCheckStep> {
  const e2e = steps.filter(({ kind }) => kind === "e2e");
  const longer = (sample: FlowCheckStep, full: FlowCheckStep) =>
    full.cwd === sample.cwd && full.argv.length < sample.argv.length && full.argv.every((arg, index) => arg === sample.argv[index]);
  return new Map(
    e2e.flatMap((step) => {
      const full = e2e.find((other) => longer(step, other));
      return full ? [[step, full] as const] : [];
    }),
  );
}

interface StepRun {
  root: string;
  step: FlowCheckStep;
  /** Its place among the final commands. */
  index: number;
  /** A full end-to-end command: enough red cases end it. */
  full: boolean;
  /** The command single cases run with: the step itself, for a sample its full command. */
  select: FlowCheckStep | undefined;
}

/** Ids that need no run, for a command that lists its cases itself; one that ignores this runs them again. */
const DONE_CASES = "ADE_DONE_CASES";

/** Runs one command and saves the results of its cases while it runs. Red cases make it red whatever its exit code says. */
async function runCases(ctx: FlowContext, { root, step, index, full, select }: StepRun, { argv, ids, kind }: CaseRun): Promise<CommandResult> {
  // The unit tests of a runner print such lines too, and those are no cases of the job.
  if (step.kind !== "e2e" && !select) return run(ctx, root, step, argv);
  const state = boardOf(ctx).final!.steps[index]!;
  const start = select ? (state.cases ?? []) : [];
  const done = ids ? [] : settledIds(start);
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
  let stopped = false;
  const onLine = (line: string) => {
    const entry = parseCaseLine(line);
    // The case that ran when the command was told to stop may fail only because of that; it stays open.
    if (!entry || (stopped && entry.status === "failed")) return undefined;
    listed ||= entry.status === "planned" && !ids;
    log.add(entry);
    const at = now();
    if (at - saved >= SAVE_EVERY_MS) save(at);
    const red = log.count("failed");
    stopped ||= full && kind !== "red" && select !== undefined && red >= MAX_RED_CASES;
    return stopped ? `stopped after ${red} red cases` : undefined;
  };
  const result = await run(ctx, root, step, argv, { onLine, ...(done.length > 0 ? { env: { [DONE_CASES]: done.join(",") } } : {}) });
  if (log.all().length === 0) return result;
  // A command that ran to its end named all its cases, also when it does not list them first.
  listed ||= !ids && !stopped;
  save(now(), { leftMs: undefined });
  const asked = ids && new Set(ids);
  const problem = result.ok ? caseProblem(log.all().filter(({ id }) => !asked || asked.has(id))) : "";
  return problem ? { ...result, ok: false, output: `${result.output}\nerror: ${problem}` } : result;
}

const RUN_NOTES = { red: "chạy phần đỏ lần trước", rest: "chạy các case chưa đạt", all: "phần đỏ lần trước đã xanh, chạy đủ một lần" } as const;

/** What was red comes first; only when that is green is the rest worth its time. Cases that passed never run again. */
async function runFinalStep(ctx: FlowContext, input: StepRun): Promise<CommandResult> {
  const { step, index, select } = input;
  const stateOf = () => boardOf(ctx).final!.steps[index]!;
  if (!select) ctx.deps.mutate((run) => void delete run.flows!.final!.steps[index]!.cases);
  const done = new Set<CaseRun["kind"]>();
  let durationMs = 0;
  let last: CommandResult = { ok: true, output: "", durationMs: 0, unavailable: false };
  for (let next = nextRun(step, select, stateOf(), done); next; next = nextRun(step, select, stateOf(), done)) {
    const { kind, ids } = next;
    const kept = settledIds(stateOf().cases ?? []).length;
    if (kind !== "all" || done.size > 0) ctx.deps.log("info", `${step.name}: ${RUN_NOTES[kind]}${ids ? ` (${ids.length} case, giữ ${kept} case đã có kết quả)` : ""}.`);
    ctx.deps.mutate((run) => {
      const state = run.flows!.final!.steps[index]!;
      if (kind === "red" && !ids) state.redOnly = true;
      else delete state.redOnly;
    });
    done.add(kind);
    last = await runCases(ctx, input, next);
    durationMs += last.durationMs;
    if (!last.ok) break;
  }
  return { ...last, durationMs };
}

/** The order of the commands: what is quick to tell comes before the full end-to-end runs that have a sample. */
function runOrder(steps: readonly FlowCheckStep[], samples: ReadonlyMap<FlowCheckStep, FlowCheckStep>): number[] {
  const waits = (step: FlowCheckStep) => samples.size > 0 && step.kind === "e2e" && !samples.has(step);
  const indexes = steps.map((_, index) => index);
  return [...indexes.filter((index) => !waits(steps[index]!)), ...indexes.filter((index) => waits(steps[index]!))];
}

/** Runs the final commands, then sends each failure to the flow that caused it. */
export async function finalTests(ctx: FlowContext, addFlow: (question: string, details: string) => string): Promise<void> {
  const { checks, final: earlier, flows } = boardOf(ctx);
  const root = await ctx.deps.directory(flows[0]!.id);
  const samples = sampleSteps(checks.final);
  const selectOf = (step: FlowCheckStep): FlowCheckStep | undefined => [step, samples.get(step)].find((command) => command?.caseArgs);
  // Cut off without any change to the code: other commands that passed stay as well, not only passed cases.
  const goesOn = earlier?.status === "running";
  const steps = checks.final.map((step): FlowFinalStep => {
    const { name } = step;
    const before = earlier?.steps.find((step) => step.name === name);
    if (!before) return { name, status: "pending" };
    return goesOn && staysRed(before) ? before : carryOver(before, { sameCode: goesOn, selectable: selectOf(step) !== undefined });
  });
  const passed = new Set(steps.filter(({ status }) => status === "passed").map(({ name }) => name));
  const known = new Set(steps.filter(staysRed).map(({ name }) => name));
  ctx.deps.mutate((r) => {
    r.flows!.final = { status: "running", round: (earlier?.round ?? 0) + (goesOn ? 0 : 1), steps, open: [] };
  });
  const names = checks.final.map(({ name }) => name).filter((name) => !passed.has(name) && !known.has(name));
  ctx.deps.log("info", `${goesOn ? "Chạy tiếp" : "Mọi luồng đã đạt. Bắt đầu"} test cuối: ${names.join(", ") || "chỉ còn tìm luồng gây lỗi"}.`);
  const setStep = (index: number, change: Partial<FlowFinalStep>) =>
    ctx.deps.mutate((r) => {
      Object.assign(r.flows!.final!.steps[index]!, change);
    });

  const failures: string[] = [];
  const broken: string[] = [];
  const held: string[] = [];
  for (const index of runOrder(checks.final, samples)) {
    const step = checks.final[index]!;
    if (passed.has(step.name)) continue;
    if (known.has(step.name)) {
      failures.push(`### ${step.name}\n$ ${commandText(step)}\n${failedCaseLines(steps[index]!.cases ?? [])}`);
      broken.push(failedCaseLines(steps[index]!.cases ?? []));
      continue;
    }
    const full = step.kind === "e2e" && !samples.has(step);
    // The code changes after a failure and everything runs again, so hours of end-to-end tests would be thrown away.
    // The samples still run: one round of fixing should see as many problems as it can get cheaply.
    if (failures.length > 0 && samples.size > 0 && full) {
      held.push(step.name);
      continue;
    }
    const select = selectOf(step);
    const others = checks.final.flatMap((other, at) => (select && other !== step && selectOf(other) === select ? (boardOf(ctx).final!.steps[at]!.cases ?? []) : []));
    const cases = select ? startCases(boardOf(ctx).final!.steps[index]!, others, select !== step) : [];
    setStep(index, { status: "running", ...(cases.length > 0 ? { cases } : {}) });
    const result = await runFinalStep(ctx, { root, step, index, full, select });
    setStep(index, { status: result.ok ? "passed" : "failed", durationMs: result.durationMs });
    if (!result.ok) {
      const red = failedCaseLines(boardOf(ctx).final!.steps[index]!.cases ?? []);
      failures.push([`### ${step.name}`, `$ ${commandText(step)}`, red, excerpt(red ? withoutCases(result.output) : result.output, 12_000)].filter(Boolean).join("\n"));
      broken.push(result.output);
    }
  }
  if (held.length > 0) ctx.deps.log("info", `Có bước đỏ nên chưa chạy bộ E2E đủ: ${held.join(", ")}.`);
  failures.push(...(await ctx.deps.qualityGates(ctx.signal)));
  if (ctx.signal.aborted) throw new Error("Run canceled.");
  if (failures.length === 0) {
    ctx.deps.mutate((r) => {
      r.flows!.final!.status = "passed";
      const at = ctx.deps.now();
      for (const flow of r.flows!.flows) flow.score = flowPayoffNow(flow, r.flows, at);
    });
    ctx.deps.log("info", "Test cuối đạt hết.");
    return;
  }

  const assignment = await blame(ctx, failures.join("\n\n"), { mayAdd: true }).catch((error: unknown): Assignment => {
    if (ctx.signal.aborted) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    return { flows: [], open: [`Chưa xác định được luồng gây lỗi (${reason}).\n${failures.join("\n").slice(0, 2000)}`], newFlow: "", run: [] };
  });
  const returned = [...new Set(assignment.flows.map(({ id }) => id))];
  const ids = (assignment.added ?? []).map(({ question, reason, evidence }) =>
    addFlow(question, `The final tests of the whole job found this bug of the product:\n${reason}\n\nLog: ${evidence}`),
  );
  if (ids.length > 0) ctx.deps.log("info", `Test cuối tìm ra lỗi sản phẩm chưa có luồng nào giữ: thêm ${ids.join(", ")}.`);
  ctx.deps.mutate((r) => {
    r.flows!.final!.status = returned.length + ids.length > 0 ? "fixing" : "failed";
    r.flows!.final!.open = assignment.open;
    r.flows!.finalRounds.push({ round: r.flows!.final!.round, at: ctx.deps.now(), returned: [...returned, ...ids] });
  });
  await returnBlamed(ctx, assignment, {
    opening: "The final tests of the whole job failed because of this flow:",
    why: "Test cuối lỗi",
    old: { output: broken.join("\n") },
  });
}
