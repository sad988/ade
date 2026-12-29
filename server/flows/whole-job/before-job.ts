/** Tells the failures of a final command that were there before the job from the ones the job brought. See docs/final-tests.md. */
import type { FlowCheckStep } from "../../../shared/flows";
import { commandText, run } from "../checks";
import { boardOf, type FlowContext } from "../context";
import { ANSI, errorLines } from "../workspace/judge";
import { rootOf } from "./early-blame";

const GIT_TIMEOUT_MS = 60_000;

export interface Failure {
  /** What makes it the same failure in two runs: durations and positions are left out, other numbers are not (row 63 is not row 64). */
  key: string;
  /** The line of the output that names it. */
  line: string;
}

/** The command broke off or failed beside its tests; no name of a test tells that. */
const BREAKS = /unhandled (error|rejection)|exited unexpectedly|out of memory|compilation error|segmentation fault/i;
/** Lines on which a runner names one failed test, best first. Only the first one that is found counts: the others repeat it with less. */
const FAILED_TEST = [/^FAIL(ED)?\s+\S/, /<<< (FAILURE|ERROR)!/, /^not ok\b/, /^[×✕✗✘✖●]\s+\S/];
/** `src/a.ts(3,1): error TS2304: ...` and the like. */
const FAILED_PLACE = /^\S+?[:(]\d+[:,]\d+\)?:?\s.*\berror\b/i;
/** ESLint names the file once, above the lines of its problems. */
const PLACE_ONLY = /^\d+:\d+\s+error\b/;
const FILE_ONLY = /^\S+\.\w+$/;

/** Only what changes from run to run goes; a number in the name of a test stays. */
const keyOf = (line: string): string =>
  line
    .replace(/(\s--)?\s+Time elapsed:.*$/, "")
    .replace(/\s+\d+(\.\d+)?\s?m?s$/, "")
    .replace(/(\.\w+):\d+(:\d+)?/g, "$1:#")
    .replace(/\(\d+,\d+\)/g, "(#)")
    .replace(/(^|\s)\d+:\d+(?=\s+error\b)/, "$1#")
    .replace(/\s+/g, " ")
    .trim();

/** The failures an output names. An output in no known form gives all its error lines. */
export function failuresIn(output: string): Failure[] {
  const lines = output
    .replace(ANSI, "")
    .split("\n")
    .map((line) => line.trim());
  // Sums name no test, and their numbers change with every new test.
  const single = lines.filter((line) => !/\bTests run:|^✖ \d+ problems?\b/.test(line));
  const form = FAILED_TEST.find((pattern) => single.some((line) => pattern.test(line)));
  const found: Failure[] = form ? single.filter((line) => form.test(line)).map((line) => ({ key: keyOf(line), line })) : [];
  let file = "";
  for (const line of lines) {
    if (FILE_ONLY.test(line)) file = line;
    else if (PLACE_ONLY.test(line)) found.push({ key: keyOf(`${file} ${line}`), line: `${file}:${line}` });
    else if (FAILED_PLACE.test(line)) found.push({ key: keyOf(line), line });
    else if (BREAKS.test(line)) found.push({ key: keyOf(line).replace(/\d+/g, "#"), line });
  }
  return found.length > 0 ? found : errorLines(output).map((line) => ({ key: keyOf(line), line }));
}

/** Splits failures by what the code before the job shows as well. One more of the same kind than before is new. */
export function splitOld(now: readonly Failure[], before: readonly string[]): { old: Failure[]; fresh: Failure[] } {
  const left = new Map<string, number>();
  for (const key of before) left.set(key, (left.get(key) ?? 0) + 1);
  const old: Failure[] = [];
  const fresh: Failure[] = [];
  for (const failure of now) {
    const times = left.get(failure.key) ?? 0;
    left.set(failure.key, times - 1);
    (times > 0 ? old : fresh).push(failure);
  }
  return { old, fresh };
}

const without = (output: string, dir: string): string => output.split(`${dir}/`).join("").split(dir).join("");

/** The repository the command runs in, which can be nested in the worktree of the job, and its last commit before the job. */
async function startOf(ctx: FlowContext, cwd: string): Promise<{ repo: string; commit: string } | null> {
  const git = async (dir: string, ...args: string[]): Promise<string | null> => {
    const { ok, output } = await ctx.deps.command(["git", ...args], { cwd: dir, timeoutMs: GIT_TIMEOUT_MS, signal: ctx.signal });
    return ok && output.trim() ? output.trim() : null;
  };
  const topOf = (dir: string) => git(dir, "rev-parse", "--show-toplevel");
  const repo = await topOf(cwd);
  if (!repo) return null;
  const commits = boardOf(ctx).flows.flatMap((flow) => flow.commits);
  const own: string[] = [];
  for (const dir of new Set(commits.map((entry) => entry.cwd))) {
    if ((await topOf(dir)) === repo) own.push(...commits.filter((entry) => entry.cwd === dir).map(({ sha }) => sha));
  }
  // Without a commit of the job the repository is as it was.
  const commit = own.length > 0 ? await rootOf(ctx, repo, own) : await git(repo, "rev-parse", "HEAD");
  return commit ? { repo, commit } : null;
}

/** The failures of the command on the code before the job. They do not change, so the command runs there once per job. */
async function failuresBefore(ctx: FlowContext, step: FlowCheckStep, { repo, commit }: { repo: string; commit: string }, cwd: string): Promise<string[] | { problem: string }> {
  const name = `final:${commandText(step)}@${commit}`;
  const known = boardOf(ctx).baseline[name];
  if (known) return known;
  const there = { ...step, cwd: cwd === repo ? "" : cwd.slice(repo.length + 1) };
  const made = await ctx.deps.oldTree([there], ctx.signal, commit, repo);
  if ("reason" in made) return { problem: made.reason };
  try {
    ctx.deps.log("info", `"${step.name}" đỏ: chạy lại trên code trước khi có job để tách lỗi có từ trước.`);
    const result = await run(ctx, made.tree.dir, there);
    if (result.stalled) return { problem: "lệnh bị treo trên code cũ" };
    const keys = result.ok ? [] : failuresIn(without(result.output, made.tree.repoRoot)).map(({ key }) => key);
    if (!result.ok && keys.length === 0) return { problem: "lệnh hỏng trên code cũ mà không in lỗi nào" };
    ctx.deps.mutate((job) => void (job.flows!.baseline[name] = keys));
    return keys;
  } finally {
    await made.tree.remove().catch((error: unknown) => ctx.deps.log("warn", `Không dọn được cây code cũ: ${String(error)}`));
  }
}

/**
 * Which failures of a red final command the code before the job has as well. Null when the two cannot be compared: then every failure
 * counts, as nothing shows that it is old.
 */
export async function oldFailures(ctx: FlowContext, root: string, step: FlowCheckStep, output: string): Promise<{ old: string[]; fresh: string[] } | null> {
  const unknown = (problem: string): null => {
    ctx.deps.log("warn", `Không so được lỗi của "${step.name}" với code trước khi có job: ${problem}. Mọi lỗi đều được tính.`);
    return null;
  };
  try {
    const cwd = step.cwd ? `${root}/${step.cwd}`.replace(/(\/\.)?\/*$/, "") : root;
    const start = await startOf(ctx, cwd);
    if (!start) return unknown("không tìm được commit trước job");
    const now = failuresIn(without(output, start.repo));
    if (now.length === 0) return unknown("lệnh không in lỗi nào");
    const before = await failuresBefore(ctx, step, start, cwd);
    if (!Array.isArray(before)) return unknown(before.problem);
    const { old, fresh } = splitOld(now, before);
    const lines = (failures: readonly Failure[]) => [...new Set(failures.map(({ line }) => line))];
    return { old: lines(old), fresh: lines(fresh) };
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    return unknown(error instanceof Error ? error.message : String(error));
  }
}
