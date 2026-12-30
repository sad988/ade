/** The early unit tests of the passed flows (C1, C5, C6): they run in a temporary worktree beside the coding and never end the job. */
import { realpath } from "node:fs/promises";
import path from "node:path";
import type { FlowBoard, FlowCheckStep } from "../../../shared/flows";
import { run } from "../checks";
import { boardOf, type FlowContext, repoOf } from "../context";
import { type EarlyFailure, handleFailures } from "./early-blame";
import type { CommandResult } from "../workspace/command";
import type { EarlyWorktree } from "../workspace/early-worktree";

const GIT_TIMEOUT_MS = 60_000;
/** The note of a run that is not needed: the final tests go straight on. */
const GO_STRAIGHT = "Đi thẳng tới test cuối";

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

/**
 * The repository each step runs in, and the folder of the step inside it. A step whose folder no repository holds is named in `lost`.
 */
async function placeSteps(ctx: FlowContext, steps: readonly FlowCheckStep[]): Promise<{ groups: Map<string, FlowCheckStep[]>; lost: string[] }> {
  const root = await ctx.deps.directory(boardOf(ctx).flows[0]!.id);
  const groups = new Map<string, FlowCheckStep[]>();
  const lost: string[] = [];
  for (const step of steps) {
    const dir = step.cwd ? path.join(root, step.cwd) : root;
    const repo = await repoOf(ctx, dir);
    if (!repo) {
      lost.push(`"${step.name}" không tìm được repo của thư mục chạy nên bỏ qua.`);
      continue;
    }
    const real = await realpath(dir).catch(() => dir);
    groups.set(repo, [...(groups.get(repo) ?? []), { ...step, cwd: path.relative(repo, real).split(path.sep).join("/") }]);
  }
  return { groups, lost };
}

/**
 * The commit each repository of a tree is at, by repository: the tree's own, and each submodule of it that holds a commit of a flow.
 * A submodule whose HEAD git does not give is left out, so the flows committed in it cannot be blamed on this tree.
 */
async function testedOf(ctx: FlowContext, repo: string, early: EarlyWorktree): Promise<Record<string, string>> {
  const tested: Record<string, string> = { [repo]: early.commit };
  const submodules = new Set<string>();
  for (const flow of boardOf(ctx).flows) {
    for (const { cwd } of flow.commits) {
      const key = await repoOf(ctx, cwd);
      if (key && key !== repo && key.startsWith(`${repo}${path.sep}`)) submodules.add(key);
    }
  }
  for (const key of submodules) {
    const head = await ctx.deps.command(["git", "rev-parse", "HEAD"], { cwd: path.join(early.dir, path.relative(repo, key)), timeoutMs: GIT_TIMEOUT_MS, signal: ctx.signal });
    if (head.ok && head.output.trim() !== "") tested[key] = head.output.trim();
  }
  return tested;
}

/**
 * Runs the unit steps, each in a temporary tree of the repository its folder is in, at the commit that repository's flows are on. Every
 * step runs, also after a failure, a hang or a missing command. A repository whose tree cannot be made skips its own steps only.
 * A failure makes the run failed; otherwise a hang or a missing command skips it.
 */
export async function runEarlyTests(ctx: FlowContext, id: string, steps: readonly FlowCheckStep[]): Promise<void> {
  const { groups, lost } = await placeSteps(ctx, steps);
  const problems: string[] = [...lost];
  const trees: { repo: string; early: EarlyWorktree; steps: FlowCheckStep[]; tested: Record<string, string> }[] = [];
  const failures: EarlyFailure[] = [];
  try {
    for (const [repo, repoSteps] of groups) {
      const early = await ctx.deps.earlyWorktree([], ctx.signal, undefined, repo);
      if (!early) {
        problems.push(`Không tạo được worktree tạm của repo nên bỏ qua ${repoSteps.map(({ name }) => `"${name}"`).join(", ")}.`);
        continue;
      }
      trees.push({ repo, early, steps: repoSteps, tested: await testedOf(ctx, repo, early) });
    }
    for (const { repo, early, steps: repoSteps, tested } of trees) {
      for (const step of repoSteps) {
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
        if (!result.ok) failures.push({ step, output: result.output, dir: early.dir, repo, tested });
      }
    }
  } finally {
    for (const { early } of trees) {
      await early.remove().catch((error: unknown) => ctx.deps.log("warn", `Không dọn được worktree tạm của ${id}: ${String(error)}`));
    }
  }
  if (failures.length > 0) {
    endEarly(ctx, id, "failed", [`Lỗi ở ${failures.map(({ step }) => `"${step.name}"`).join(", ")}.`, ...problems].join(" "));
    await handleFailures(ctx, id, failures);
  } else if (problems.length > 0) {
    endEarly(ctx, id, "skipped", problems.join(" "));
  } else {
    endEarly(ctx, id, "passed", `Đạt: ${steps.map(({ name }) => name).join(", ")}.`);
  }
}
