/** Blames a failed early unit run on the passed flows (C4, C5): only an error line the commit before the job did not have sends a flow back. */
import type { FlowBoard, FlowCheckStep } from "../../../shared/flows";
import { blame, commandText, returnBlamed, run } from "../checks";
import { boardOf, type FlowContext } from "../context";
import type { Assignment } from "../replies";
import { newlyPassed } from "../workspace/early-plan";
import { baselineOf, errorLines, excerpt, newErrors } from "../workspace/judge";

const GIT_TIMEOUT_MS = 60_000;
const PROBLEM_CHARS = 12_000;
const NOTE_CHARS = 600;
const UNIT_OPENING = "The early unit tests of the job failed because of this flow:";
const UNIT_WHY = "Unit test sớm lỗi";

export interface EarlyFailure {
  step: FlowCheckStep;
  /** Output of the failed step, in the folder of the early run. */
  output: string;
  /** The folder of the early run, taken out of the output so that the same error in two folders reads the same. */
  dir: string;
}

type EarlyRun = FlowBoard["earlyTests"][number];
type AtRoot = { ok: boolean; output: string; dir: string } | { problem: string };

/** The commit before the job's first flow commit: the parent of the octopus merge base of the commits on the board. Null when git cannot tell. */
async function rootOf(ctx: FlowContext, cwd: string, commits: readonly string[]): Promise<string | null> {
  if (commits.length === 0) return null;
  const git = (args: string[]) => ctx.deps.command(["git", ...args], { cwd, timeoutMs: GIT_TIMEOUT_MS, signal: ctx.signal });
  const base = await git(["merge-base", "--octopus", ...commits]);
  if (!base.ok || base.output.trim() === "") return null;
  const parent = await git(["rev-parse", "--verify", "--quiet", `${base.output.trim()}^`]);
  return parent.ok && parent.output.trim() !== "" ? parent.output.trim() : null;
}

/** The failed step at the root commit, in a tree of its own that is removed afterwards. */
async function atRoot(ctx: FlowContext, commit: string, step: FlowCheckStep): Promise<AtRoot> {
  const tree = await ctx.deps.earlyWorktree([step], ctx.signal, commit);
  if (!tree) return { problem: "không tạo được worktree của commit gốc" };
  try {
    const result = await run(ctx, tree.dir, step);
    if (result.stalled) return { problem: "treo" };
    return { ok: result.ok, output: result.output, dir: tree.dir };
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    return { problem: `không chạy được (${error instanceof Error ? error.message : String(error)})` };
  } finally {
    await tree.remove().catch((error: unknown) => ctx.deps.log("warn", `Không dọn được worktree của commit gốc: ${String(error)}`));
  }
}

const withoutDir = (output: string, dir: string): string => output.split(dir).join("");

/** Why a flow may not go back, or null when it may. */
function ineligible(board: FlowBoard, entry: EarlyRun, id: string): string | null {
  const flow = board.flows.find((other) => other.id === id);
  if (!entry.flowIds.includes(id) || !flow) return "không thuộc lượt này";
  if (flow.phase !== "passed" || flow.recall) return "không còn đạt";
  if (Date.parse(flow.since) > Date.parse(entry.startedAt)) return "đã đổi sau khi lượt này bắt đầu";
  return null;
}

/** Writes what the run returned and what was said about it; the note is added to the earlier one. */
function record(ctx: FlowContext, id: string, returned: readonly string[], notes: readonly string[]): void {
  const all = returned.length > 0 ? [...notes, `Trả về: ${returned.join(", ")}.`] : [...notes];
  ctx.deps.mutate((board) => {
    const entry = board.flows?.earlyTests.find((other) => other.id === id);
    if (!entry) return;
    entry.returned = [...returned];
    if (all.length > 0) entry.note = [entry.note, ...all].filter(Boolean).join(" ");
  });
  for (const note of all) ctx.deps.log("warn", `Test đơn vị sớm (${id}): ${note}`);
}

/**
 * Blames a failed early run. Each failed step runs again alone at the commit before the job; an error line that commit already had is old.
 * Only a failure that is new makes the reviewer name flows, and only a passed flow that has not changed since the run began goes back.
 * `tested` is the commit the run failed on: the code before the fix of a blamed flow.
 */
export async function handleFailures(ctx: FlowContext, id: string, failures: readonly EarlyFailure[], tested: string): Promise<void> {
  const board = boardOf(ctx);
  const index = board.earlyTests.findIndex((other) => other.id === id);
  const current = board.earlyTests[index];
  if (!current) return;
  const notes: string[] = [];
  const cwd = await ctx.deps.directory(board.flows[0]!.id);
  const commits = board.flows.flatMap((flow) => flow.commits.map(({ sha }) => sha));
  const commit = await rootOf(ctx, cwd, commits);
  if (ctx.signal.aborted) throw new Error("Run canceled.");
  if (!commit) {
    record(ctx, id, [], ["Không tìm được commit gốc của các luồng đã đạt, nên không quy lỗi lượt này."]);
    return;
  }

  const failed: { step: FlowCheckStep; fresh: string[]; body: string[] }[] = [];
  for (const { step, output, dir } of failures) {
    const original = await atRoot(ctx, commit, step);
    if (ctx.signal.aborted) throw new Error("Run canceled.");
    if ("problem" in original) {
      notes.push(`"${step.name}" không so được với commit gốc: ${original.problem}.`);
      continue;
    }
    const baseline = original.ok ? [] : baselineOf(withoutDir(original.output, original.dir));
    if (!original.ok && baseline.length === 0) {
      notes.push(`"${step.name}" lỗi cả ở commit gốc nhưng không in dòng lỗi nào, không so được.`);
      continue;
    }
    ctx.deps.mutate((live) => {
      if (live.flows) live.flows.baseline[`early:${step.name}`] = baseline;
    });
    const clean = withoutDir(output, dir);
    // The commit before the job passed: the whole output is new, so the reviewer reads it.
    if (original.ok) {
      failed.push({ step, fresh: errorLines(clean), body: [excerpt(clean, PROBLEM_CHARS)] });
      continue;
    }
    if (errorLines(clean).length === 0) {
      notes.push(`"${step.name}" lỗi nhưng không in dòng lỗi nào, không so được.`);
      continue;
    }
    const fresh = newErrors(clean, baseline);
    if (fresh.length === 0) {
      notes.push(`"${step.name}": mọi dòng lỗi đã có ở commit gốc, không luồng nào bị quy.`);
      continue;
    }
    failed.push({ step, fresh, body: fresh });
  }
  if (failed.length === 0) {
    record(ctx, id, [], notes);
    return;
  }

  const previous = board.earlyTests.slice(0, index).filter(({ status }) => status !== "skipped");
  const inRun = (flowId: string) => current.flowIds.includes(flowId);
  const suspects = newlyPassed(boardOf(ctx), previous).filter(inRun);
  const problems = failed.map(({ step, body }) => [`### ${step.name}`, `$ ${commandText(step)}`, ...body].join("\n")).join("\n\n");
  let assignment: Assignment;
  try {
    assignment = await blame(ctx, problems, { suspects });
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    const lines = failed.flatMap(({ fresh }) => fresh).join(" / ").slice(0, NOTE_CHARS);
    record(ctx, id, [], [...notes, `Chưa quy lỗi được (${reason}), không luồng nào bị trả về. Dòng lỗi mới: ${lines}`]);
    return;
  }
  if (ctx.signal.aborted) throw new Error("Run canceled.");

  const after = boardOf(ctx);
  const kept = assignment.flows.filter((entry) => {
    const why = ineligible(after, current, entry.id);
    if (why) notes.push(`${entry.id} không bị trả về: ${why}.`);
    return why === null;
  });
  const returned = [...new Set(kept.map(({ id: flowId }) => flowId))];
  const spared = (assignment.spared ?? []).filter(({ id: flowId, root }) => {
    if (returned.includes(root)) return true;
    notes.push(`${flowId} giữ đạt vì ${root} không bị trả về.`);
    return false;
  });
  notes.push(...assignment.open.map((text) => `Chưa quy được: ${text}`));
  record(ctx, id, returned, notes);
  await returnBlamed(
    ctx,
    { ...assignment, flows: kept, spared },
    { opening: UNIT_OPENING, why: UNIT_WHY, old: { commit: tested, output: failures.map(({ output }) => output).join("\n") } },
  );
}
