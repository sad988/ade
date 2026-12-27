/** The early unit tests of the passed flows (C1, C5, C6): they run in a temporary worktree beside the coding and never end the job. */
import type { FlowBoard, FlowCheckStep } from "../../../shared/flows";
import { run } from "../checks";
import { boardOf, type FlowContext } from "../context";
import type { CommandResult } from "./command";

/** The note of a run that is not needed: the final tests go straight on. */
const GO_STRAIGHT = "Đi thẳng tới test cuối";

export interface EarlyFailure {
  step: FlowCheckStep;
  output: string;
}

type EarlyRun = FlowBoard["earlyTests"][number];

function nextEarlyId(ctx: FlowContext): string {
  const taken = new Set(boardOf(ctx).earlyTests.map(({ id }) => id));
  let number = 1;
  while (taken.has(`early-${number}`)) number += 1;
  return `early-${number}`;
}

/** Writes a run as running. It is written before its first command runs. */
export function openEarly(ctx: FlowContext, plan: { steps: readonly FlowCheckStep[]; flowIds: readonly string[] }): string {
  const id = nextEarlyId(ctx);
  const startedAt = ctx.deps.now();
  ctx.deps.mutate((current) => {
    current.flows!.earlyTests.push({ id, flowIds: [...plan.flowIds], startedAt, status: "running", returned: [] });
  });
  ctx.deps.log("info", `Có luồng đạt mới. Chạy sớm test đơn vị ${plan.steps.map(({ name }) => name).join(", ")} cho ${plan.flowIds.length} luồng đã đạt.`);
  return id;
}

/** Passed flows that no early run has seen go straight to the final tests. The skipped run counts them as seen. */
export function goStraight(ctx: FlowContext, flowIds: readonly string[]): void {
  const id = nextEarlyId(ctx);
  const at = ctx.deps.now();
  ctx.deps.mutate((current) => {
    current.flows!.earlyTests.push({ id, flowIds: [...flowIds], startedAt: at, finishedAt: at, status: "skipped", note: GO_STRAIGHT, returned: [] });
  });
}

/** Ends a run that still runs; a run already settled (failed, then cut) keeps its result. */
function endEarly(ctx: FlowContext, id: string, status: EarlyRun["status"], note: string): void {
  if (boardOf(ctx).earlyTests.find((other) => other.id === id)?.status !== "running") return;
  const finishedAt = ctx.deps.now();
  ctx.deps.mutate((current) => {
    const entry = current.flows?.earlyTests.find((other) => other.id === id);
    if (entry) Object.assign(entry, { status, note, finishedAt });
  });
  ctx.deps.log(status === "passed" ? "info" : "warn", `Test đơn vị sớm (${id}): ${note}`);
}

/** A run that broke down by itself is skipped, so the job goes on. */
export function abandonEarly(ctx: FlowContext, id: string, error: unknown): void {
  endEarly(ctx, id, "skipped", `Lượt bị lỗi: ${error instanceof Error ? error.message : String(error)}`);
}

/** A run that was cut: when every flow passed it is skipped and the final tests go on; otherwise it is forgotten and runs again later. */
export function cutEarly(ctx: FlowContext, id: string): void {
  const board = boardOf(ctx);
  if (board.earlyTests.find((other) => other.id === id)?.status !== "running") return;
  const allPassed = board.flows.every(({ phase }) => phase === "passed");
  const at = ctx.deps.now();
  ctx.deps.mutate((current) => {
    const flows = current.flows!;
    const entry = flows.earlyTests.find((other) => other.id === id);
    if (!entry) return;
    if (allPassed) Object.assign(entry, { status: "skipped", note: GO_STRAIGHT, finishedAt: at });
    else flows.earlyTests = flows.earlyTests.filter((other) => other !== entry);
  });
  ctx.deps.log("info", allPassed ? `Test đơn vị sớm (${id}) bị dừng vì mọi luồng đã đạt; test cuối chạy ngay.` : `Test đơn vị sớm (${id}) bị dừng trước khi xong; lượt này sẽ chạy lại sau.`);
}

/** Until an early failure can be blamed on a flow, it is only reported. */
export function handleFailures(ctx: FlowContext, id: string, failures: readonly EarlyFailure[]): void {
  for (const { step } of failures) ctx.deps.log("warn", `Test đơn vị sớm (${id}): "${step.name}" lỗi. Chưa quy lỗi cho luồng nào.`);
}

/**
 * Runs the unit steps in a temporary worktree at the commit the passed flows are on. Every step runs, also after a failure,
 * a hang or a missing command. A failure makes the run failed; otherwise a hang or a missing command skips it.
 */
export async function runEarlyTests(ctx: FlowContext, id: string, steps: readonly FlowCheckStep[]): Promise<void> {
  const early = await ctx.deps.earlyWorktree(steps, ctx.signal);
  if (!early) {
    endEarly(ctx, id, "skipped", "Không tạo được worktree tạm nên không chạy test đơn vị sớm.");
    return;
  }
  const failures: EarlyFailure[] = [];
  const problems: string[] = [];
  try {
    for (const step of steps) {
      let result: CommandResult;
      try {
        result = await run(ctx, early.dir, step);
      } catch (error) {
        if (ctx.signal.aborted) throw error;
        problems.push(`"${step.name}" không chạy được: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      if (result.stalled) {
        problems.push(`"${step.name}" treo, đã dừng.`);
        continue;
      }
      if (!result.ok) failures.push({ step, output: result.output });
    }
  } finally {
    await early.remove().catch((error: unknown) => ctx.deps.log("warn", `Không dọn được worktree tạm của ${id}: ${String(error)}`));
  }
  if (failures.length > 0) {
    endEarly(ctx, id, "failed", [`Lỗi ở ${failures.map(({ step }) => `"${step.name}"`).join(", ")}.`, ...problems].join(" "));
    handleFailures(ctx, id, failures);
  } else if (problems.length > 0) {
    endEarly(ctx, id, "skipped", problems.join(" "));
  } else {
    endEarly(ctx, id, "passed", `Đạt: ${steps.map(({ name }) => name).join(", ")}.`);
  }
}
