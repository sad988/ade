/** Blames a failed early unit run on the passed flows (C4, C5): only an error line the commit before the job did not have sends a flow back. */
import type { FlowBoard, FlowCheckStep } from "../../../shared/flows";
import { blame, commandText, returnBlamed, run } from "../checks";
import { boardOf, type FlowContext, repoOf } from "../context";
import type { Assignment } from "../replies";
import { newlyPassed } from "./early-plan";
import { baselineOf, errorLines, excerpt, newErrors } from "../workspace/judge";

const GIT_TIMEOUT_MS = 60_000;
const PROBLEM_CHARS = 12_000;
const NOTE_CHARS = 600;
const UNIT_OPENING = "The early unit tests of the job failed because of this flow:";
const UNIT_WHY = "Unit test sớm lỗi";

export interface EarlyFailure {
  /** The failed step; its folder is relative to `repo`. */
  step: FlowCheckStep;
  /** Output of the failed step, in the folder of the early run. */
  output: string;
  /** The folder of the early run, taken out of the output so that the same error in two folders reads the same. */
  dir: string;
  /** The repository whose tree the step ran in. */
  repo: string;
  /** The commit each repository of that tree is at, by repository: the tree's own and the submodules of it that hold a commit of a flow. */
  tested: Readonly<Record<string, string>>;
}

type EarlyRun = FlowBoard["earlyTests"][number];
type AtRoot = { ok: boolean; output: string; dir: string } | { problem: string };
/** A repository and its last commit before the job. */
interface Start {
  repo: string;
  commit: string;
}
/** What one flow sends back: its own entries of the assignment, the commit it was tested at, and the output that failed there. */
interface Sent {
  assignment: Assignment;
  commit: string;
  output: string;
}

/** The commit before the job's first flow commit: the parent of the octopus merge base of the commits on the board. Null when git cannot tell. */
export async function rootOf(ctx: FlowContext, cwd: string, commits: readonly string[]): Promise<string | null> {
  if (commits.length === 0) return null;
  const git = (args: string[]) => ctx.deps.command(["git", ...args], { cwd, timeoutMs: GIT_TIMEOUT_MS, signal: ctx.signal });
  const base = await git(["merge-base", "--octopus", ...commits]);
  if (!base.ok || base.output.trim() === "") return null;
  const parent = await git(["rev-parse", "--verify", "--quiet", `${base.output.trim()}^`]);
  return parent.ok && parent.output.trim() !== "" ? parent.output.trim() : null;
}

/** The job's commits that lie in `repo`, each with the flow that made it. */
async function placedIn(ctx: FlowContext, repo: string): Promise<{ id: string; sha: string }[]> {
  const repos = new Map<string, string | null>();
  const found: { id: string; sha: string }[] = [];
  for (const flow of boardOf(ctx).flows) {
    for (const { cwd, sha } of flow.commits) {
      if (!repos.has(cwd)) repos.set(cwd, await repoOf(ctx, cwd));
      if (repos.get(cwd) === repo) found.push({ id: flow.id, sha });
    }
  }
  return found;
}

/**
 * The repository a command runs in, and its last commit before the job. Without a commit of the job the repository is as it was.
 * Null when git does not say which repository the folder is in.
 */
export async function startOf(ctx: FlowContext, cwd: string): Promise<Start | null> {
  const repo = await repoOf(ctx, cwd);
  if (!repo) return null;
  const own = (await placedIn(ctx, repo)).map(({ sha }) => sha);
  const commit =
    own.length > 0
      ? await rootOf(ctx, repo, own)
      : await ctx.deps.command(["git", "rev-parse", "HEAD"], { cwd: repo, timeoutMs: GIT_TIMEOUT_MS, signal: ctx.signal }).then(({ ok, output }) => (ok && output.trim() ? output.trim() : null));
  return commit ? { repo, commit } : null;
}

/** The failed step at the root commit of its repository, in a tree of its own that is removed afterwards. */
async function atRoot(ctx: FlowContext, start: Start, step: FlowCheckStep): Promise<AtRoot> {
  const made = await ctx.deps.oldTree([step], ctx.signal, start.commit, start.repo);
  if ("reason" in made) return { problem: `không tạo được worktree của commit gốc (${made.reason})` };
  const tree = made.tree;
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

/** The tested commit of the last commit of a flow that lies in a repository the tree tested; null when none does. */
async function testedCommitOf(ctx: FlowContext, flowId: string, tested: Readonly<Record<string, string>>): Promise<string | null> {
  const flow = boardOf(ctx).flows.find((other) => other.id === flowId);
  for (const { cwd } of [...(flow?.commits ?? [])].reverse()) {
    const key = await repoOf(ctx, cwd);
    const sha = key ? tested[key] : undefined;
    if (sha !== undefined) return sha;
  }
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
 * Blames the failed steps of one tree, which all ran in the same repository: each runs again alone at the commit before the job of that
 * repository. A flow may go back only if one of its commits lies in a repository that tree tested, and only once across the trees of this run.
 */
async function blameTree(ctx: FlowContext, id: string, failures: readonly EarlyFailure[], notes: string[], taken: Set<string>): Promise<Sent[]> {
  const board = boardOf(ctx);
  const index = board.earlyTests.findIndex((other) => other.id === id);
  const current = board.earlyTests[index];
  const first = failures[0];
  if (!current || !first) return [];
  const { repo, tested } = first;
  const start = await startOf(ctx, repo);
  if (ctx.signal.aborted) throw new Error("Run canceled.");
  if (!start) {
    notes.push(`Không tìm được commit gốc của ${repo}, nên không quy lỗi các lệnh chạy ở đó.`);
    return [];
  }

  const failed: { step: FlowCheckStep; fresh: string[]; body: string[] }[] = [];
  for (const { step, output, dir } of failures) {
    const original = await atRoot(ctx, start, step);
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
  if (failed.length === 0) return [];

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
    notes.push(`Chưa quy lỗi được (${reason}), không luồng nào bị trả về. Dòng lỗi mới: ${lines}`);
    return [];
  }
  if (ctx.signal.aborted) throw new Error("Run canceled.");

  const after = boardOf(ctx);
  const shaOf = new Map<string, string>();
  for (const flowId of new Set(assignment.flows.map(({ id: flowId }) => flowId))) {
    const sha = await testedCommitOf(ctx, flowId, tested);
    if (sha !== null) shaOf.set(flowId, sha);
  }
  const refusal = (flowId: string): string | null => {
    if (taken.has(flowId)) return "đã bị trả về vì repo khác";
    if (!shaOf.has(flowId)) return "không có commit trong cây đã test";
    return ineligible(after, current, flowId);
  };
  const kept = assignment.flows.filter((entry) => {
    const why = refusal(entry.id);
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
  for (const flowId of returned) taken.add(flowId);
  const output = failures.map((failure) => failure.output).join("\n");
  return returned.map((flowId) => ({
    assignment: { ...assignment, flows: kept.filter(({ id: entryId }) => entryId === flowId), spared: spared.filter(({ root }) => root === flowId) },
    commit: shaOf.get(flowId)!,
    output,
  }));
}

/**
 * Blames a failed early run, one tree at a time. Each flow that goes back is sent back at the commit its last commit in a tested
 * repository of that tree had when the tree was tested.
 */
export async function handleFailures(ctx: FlowContext, id: string, failures: readonly EarlyFailure[]): Promise<void> {
  const board = boardOf(ctx);
  const index = board.earlyTests.findIndex((other) => other.id === id);
  if (!board.earlyTests[index]) return;
  const notes: string[] = [];
  const taken = new Set<string>();
  const sent: Sent[] = [];
  for (const repo of new Set(failures.map((failure) => failure.repo))) {
    sent.push(...(await blameTree(ctx, id, failures.filter((failure) => failure.repo === repo), notes, taken)));
  }
  record(ctx, id, [...taken], notes);
  for (const { assignment, commit, output } of sent) {
    await returnBlamed(ctx, assignment, { opening: UNIT_OPENING, why: UNIT_WHY, old: { commit, output } });
  }
}
