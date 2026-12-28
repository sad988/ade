/** The final tests of a job: samples first, then the full commands; after a failure what was red comes first. See docs/final-tests.md. */
import { type FlowCase, type FlowCheckStep, type FlowFinalStep, MAX_RED_CASES } from "../../../shared/flows";
import { flowPayoffNow } from "../../payoff";
import { blame, commandText, returnBlamed, run } from "../checks";
import { boardOf, type FlowContext } from "../context";
import type { Assignment } from "../replies";
import { carryOver, caseLog, caseProblem, failedCaseLines, parseCaseLine, staysRed, stepRuns, withoutCases } from "./cases";
import type { CommandResult } from "../workspace/command";
import { excerpt } from "../workspace/judge";

/** The progress of a command is saved at most this often. */
const SAVE_EVERY_MS = 2_000;

/** The end-to-end commands that try a few cases of a longer one: the longer command plus arguments that select them. */
function sampleSteps(steps: readonly FlowCheckStep[]): Set<FlowCheckStep> {
  const e2e = steps.filter(({ kind }) => kind === "e2e");
  const longer = (sample: FlowCheckStep, full: FlowCheckStep) =>
    full.cwd === sample.cwd && full.argv.length < sample.argv.length && full.argv.every((arg, index) => arg === sample.argv[index]);
  return new Set(e2e.filter((step) => e2e.some((full) => longer(step, full))));
}

interface StepRun {
  root: string;
  step: FlowCheckStep;
  /** Its place among the final commands. */
  index: number;
  /** A full end-to-end command: enough red cases end it. */
  full: boolean;
}

/** Runs one command and saves the results of its cases while it runs. Red cases make it red whatever its exit code says. */
async function runCases(ctx: FlowContext, { root, step, index, full }: StepRun, argv: readonly string[], start: readonly FlowCase[]): Promise<CommandResult> {
  // The unit tests of a runner print such lines too, and those are no cases of the job.
  if (step.kind !== "e2e" && !step.caseArgs) return run(ctx, root, step, argv);
  const log = caseLog(start);
  const now = () => Date.parse(ctx.deps.now());
  const started = now();
  let saved = started;
  const save = (at: number, more: Partial<FlowFinalStep> = {}) => {
    saved = at;
    ctx.deps.mutate((run) => {
      Object.assign(run.flows!.final!.steps[index]!, { cases: log.all(), leftMs: log.leftMs(at - started) }, more);
    });
  };
  let stopped = false;
  const result = await run(ctx, root, step, argv, (line) => {
    const entry = parseCaseLine(line);
    // The case that ran when the command was told to stop may fail only because of that; it stays open.
    if (!entry || (stopped && entry.status === "failed")) return undefined;
    log.add(entry);
    const at = now();
    if (at - saved >= SAVE_EVERY_MS) save(at);
    const red = log.count("failed");
    stopped ||= full && step.caseArgs !== undefined && red >= MAX_RED_CASES;
    return stopped ? `stopped after ${red} red cases` : undefined;
  });
  if (log.all().length === 0) return result;
  save(now(), { leftMs: undefined });
  const problem = result.ok ? caseProblem(log.all()) : "";
  return problem ? { ...result, ok: false, output: `${result.output}\nerror: ${problem}` } : result;
}

const RUN_NOTES = { red: "chạy phần đỏ lần trước", rest: "code không đổi, chạy tiếp các case chưa đạt", all: "phần đỏ lần trước đã xanh, chạy đủ một lần" } as const;

/** What was red comes first; only when that is green is the whole command worth its time. A command that was cut off goes on where it was. */
async function runFinalStep(ctx: FlowContext, input: StepRun): Promise<CommandResult> {
  const { step, index } = input;
  const runs = stepRuns(step, boardOf(ctx).final!.steps[index]!);
  let durationMs = 0;
  let result: CommandResult | undefined;
  for (const { kind, argv, start } of runs) {
    if (kind !== "all" || result) ctx.deps.log("info", `${step.name}: ${RUN_NOTES[kind]}.`);
    ctx.deps.mutate((run) => {
      const state = run.flows!.final!.steps[index]!;
      if (kind === "red") state.redOnly = true;
      else delete state.redOnly;
      if (start.length > 0) state.cases = start;
      else delete state.cases;
    });
    result = await runCases(ctx, { ...input, full: input.full && kind !== "red" }, argv, start);
    durationMs += result.durationMs;
    if (!result.ok) break;
  }
  return { ...result!, durationMs };
}

/** The order of the commands: what is quick to tell comes before the full end-to-end runs that have a sample. */
function runOrder(steps: readonly FlowCheckStep[], samples: ReadonlySet<FlowCheckStep>): number[] {
  const waits = (step: FlowCheckStep) => samples.size > 0 && step.kind === "e2e" && !samples.has(step);
  const indexes = steps.map((_, index) => index);
  return [...indexes.filter((index) => !waits(steps[index]!)), ...indexes.filter((index) => waits(steps[index]!))];
}

/** Runs the final commands, then sends each failure to the flow that caused it. */
export async function finalTests(ctx: FlowContext, addFlow: (question: string, details: string) => string): Promise<void> {
  const { checks, final: earlier, flows } = boardOf(ctx);
  const root = await ctx.deps.directory(flows[0]!.id);
  // Cut off without any change to the code: what passed stays, only the rest runs again.
  const goesOn = earlier?.status === "running";
  const steps = checks.final.map(({ name }): FlowFinalStep => {
    const before = earlier?.steps.find((step) => step.name === name);
    if (!before) return { name, status: "pending" };
    return goesOn && staysRed(before) ? before : carryOver(before, goesOn);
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
  const samples = sampleSteps(checks.final);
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
    setStep(index, { status: "running" });
    // A sample is short and selects its cases itself, so it always runs whole.
    const result = await runFinalStep(ctx, { root, step: samples.has(step) ? { ...step, caseArgs: undefined } : step, index, full });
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
