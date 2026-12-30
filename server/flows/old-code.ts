/** Runs the tests of each bug on the code before its fix: red when the test catches the bug, green when it does not (REQ-1, L3). */
import path from "node:path";
import type { FlowBug, FlowCheckGroup, FlowCheckStep, FlowState } from "../../shared/flows";
import { codeCommitOf, codeRepoOf, flowOf, type FlowContext } from "./context";
import type { CommandResult } from "./workspace/command";
import type { EarlyWorktree } from "./workspace/early-worktree";
import { excerpt, newErrors, testsOf } from "./workspace/judge";
import { fileDigest, keyOf, syncTests, type TestFiles, testDigestOf, testFilesOf } from "./workspace/old-tree";
import { readRed } from "./workspace/red";

export type OldRun = NonNullable<FlowBug["oldRun"]>;
export type RedLog = NonNullable<FlowBug["redLog"]>;

/** What checks.ts lends this module, so that it does not import checks.ts back. */
export interface OldCheck {
  /** Runs a step in `root` with `argv`, as the checks do. */
  run: (root: string, step: FlowCheckStep, argv: readonly string[]) => Promise<CommandResult>;
  /** The arguments of the group's test run for these selectors. */
  argvFor: (group: FlowCheckGroup, selectors: readonly string[]) => string[];
  /** The build errors the job already had before any code was written. */
  baseline: (group: FlowCheckGroup, index: number) => string[];
}

const GIT_TIMEOUT = 60_000;
const MAX_LOG = 6000;
const CAUSE = "cause";

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const repoName = (repo: string | undefined): string => (repo === undefined ? "repo gốc" : `repo ${repo}`);
const unknown = (key: string, at: string, reason: string): OldRun => ({ result: "unknown", reason, key, at });

/** The code of a flow's cause before its first commit is HEAD of its repository: nothing of the flow is in it yet (R3). */
async function codeOfCause(ctx: FlowContext, id: string): Promise<void> {
  const flow = flowOf(ctx, id);
  const cause = flow.bugs.find((bug) => bug.key === CAUSE && !bug.oldCode);
  if (!cause || flow.commits.length > 0) return;
  const code = await codeCommitOf(ctx, id);
  if (code === undefined) return;
  ctx.deps.mutate((run) => {
    const bug = run.flows?.flows.find((other) => other.id === id)?.bugs.find((other) => other.id === cause.id);
    if (bug && !bug.oldCode) bug.oldCode = { ...code, patches: [] };
  });
}

/** The group's commands with their folders counted from `repo`, the repository of the code; null when one of them runs outside it (R3, R4). */
function inRepo(group: FlowCheckGroup, root: string, repo: string): FlowCheckGroup | null {
  const folderOf = (step: FlowCheckStep): string => path.relative(repo, path.resolve(root, step.cwd));
  const escapes = (folder: string): boolean => folder === ".." || folder.startsWith(`..${path.sep}`);
  if ([group.test, ...group.build].some((step) => escapes(folderOf(step)))) return null;
  return { ...group, test: { ...group.test, cwd: folderOf(group.test) }, build: group.build.map((step) => ({ ...step, cwd: folderOf(step) })) };
}

/** Builds and runs the bug's tests on the old code in a tree of its own, which is removed afterwards. `base` is the repository of the code. */
async function runOnOld(
  ctx: FlowContext,
  tree: EarlyWorktree,
  input: { root: string; base: string; files: TestFiles; group: FlowCheckGroup; selectors: string[]; patches: readonly string[]; check: OldCheck },
  verdict: { key: string; at: string },
): Promise<OldRun> {
  const { root, base, files, group, selectors, patches, check } = input;
  // The patches are made from the top of the repository, so they go in there; the tests run in `dir`.
  for (const patch of patches) {
    const applied = await ctx.deps.command(["git", "apply", "--whitespace=nowarn", patch], { cwd: tree.repoRoot, timeoutMs: GIT_TIMEOUT, signal: ctx.signal });
    if (!applied.ok) return unknown(verdict.key, verdict.at, `patch ${path.basename(patch)} không áp được vào code cũ`);
  }
  // The test files are named from the repository of the code, as the tree is.
  const fromBase = (entries: readonly string[]): string[] =>
    entries.map((entry) => path.relative(base, path.resolve(root, entry))).filter((entry) => entry !== ".." && !entry.startsWith(`..${path.sep}`));
  await syncTests(base, tree.dir, { present: fromBase(files.present), missing: fromBase(files.missing) });
  for (const [index, step] of group.build.entries()) {
    const built = await check.run(tree.dir, step, step.argv);
    if (built.ok) continue;
    const baseline = check.baseline(group, index);
    if (newErrors(built.output, baseline).length > 0 || baseline.length === 0) {
      return unknown(verdict.key, verdict.at, `build lỗi trên code cũ ("${step.name}"), nên không kết luận được`);
    }
  }
  const reading = readRed(await check.run(tree.dir, group.test, check.argvFor(group, selectors)), selectors);
  if (reading.result === "unknown") return unknown(verdict.key, verdict.at, reading.reason);
  return { result: reading.result, from: "run", key: verdict.key, at: verdict.at };
}

/** The verdict of one bug: a stored result with the same key is kept, a red log of the same tests is used, otherwise the tests run. */
async function judgeBug(ctx: FlowContext, flow: FlowState, bug: FlowBug, group: FlowCheckGroup | undefined, check: OldCheck, root: string): Promise<OldRun> {
  const at = ctx.deps.now();
  const contract = flow.contract!;
  const selectors = testsOf(contract, bug.id);
  const files = await testFilesOf(root, contract.files);
  // Without a test file nothing can be told apart: no stored result and no log is reused.
  if (files.present.length === 0) return unknown(keyOf(["no-tests", ...selectors]), at, "không có file test nào của luồng, nên không chạy được test trên code cũ");
  const testDigest = await testDigestOf(root, files);
  const testKeys = selectors.map((selector) => `${selector} ${testDigest}`);
  const oldCode = bug.oldCode;
  if (!oldCode) return unknown(keyOf(["none", ...testKeys]), at, "không có bản code cũ: checkpoint tắt, không đọc được HEAD hoặc không cất được code");
  const key = keyOf([oldCode.commit, ...(await Promise.all(oldCode.patches.map(fileDigest))), ...testKeys]);
  const known = bug.oldRun;
  if (known && known.key === key && known.result !== "unknown") return known;
  if (bug.redLog && testKeys.every((entry) => bug.redLog!.tests.includes(entry))) return { result: "red", from: "log", key, at };
  if (!group) return unknown(key, at, "luồng không thuộc nhóm test nào, nên không chạy được test trên code cũ");
  // The old code, the code of the flow and every command must be in one repository (R4).
  const found = await codeRepoOf(ctx, flow.id);
  if ("reason" in found) return unknown(key, at, found.reason);
  if (oldCode.repo !== found.repo) return unknown(key, at, `bản code cũ ở ${repoName(oldCode.repo)}, còn code của luồng ở ${repoName(found.repo)}`);
  const repo = found.repo === undefined ? undefined : path.resolve(root, found.repo);
  const local = repo === undefined ? group : inRepo(group, root, repo);
  if (local === null) return unknown(key, at, "lệnh build hoặc test chạy ngoài repo của code, nên không chạy được test trên code cũ");
  const made = await ctx.deps.oldTree([local.test, ...local.build], ctx.signal, oldCode.commit, repo);
  if ("reason" in made) return unknown(key, at, `không tạo được cây code cũ: ${made.reason}`);
  try {
    return await runOnOld(ctx, made.tree, { root, base: repo ?? root, files, group: local, selectors, patches: oldCode.patches, check }, { key, at });
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    return unknown(key, at, `không chạy được test trên code cũ: ${reasonOf(error)}`);
  } finally {
    await made.tree.remove().catch((error: unknown) => ctx.deps.log("warn", `Không dọn được cây code cũ: ${String(error)}`));
  }
}

/**
 * Judges every bug of the flow that has a test of its own, before the Critic reads the tests. Writes the verdicts; returns the bugs
 * whose test stays green on the old code. A bug without a test is skipped (R5).
 */
export async function judgeOldCode(ctx: FlowContext, id: string, group: FlowCheckGroup | undefined, check: OldCheck): Promise<string[]> {
  await codeOfCause(ctx, id);
  const flow = flowOf(ctx, id);
  const contract = flow.contract;
  if (!contract) return [];
  const bugs = flow.bugs.filter((bug) => testsOf(contract, bug.id).length > 0);
  if (bugs.length === 0) return [];
  const root = await ctx.deps.directory(id);
  const judged: { id: string; oldRun: OldRun }[] = [];
  for (const bug of bugs) judged.push({ id: bug.id, oldRun: await judgeBug(ctx, flow, bug, group, check, root) });
  ctx.deps.mutate((run) => {
    const live = run.flows?.flows.find((other) => other.id === id);
    for (const { id: bugId, oldRun } of judged) {
      const bug = live?.bugs.find((other) => other.id === bugId);
      if (bug) bug.oldRun = oldRun;
    }
  });
  return judged.filter(({ oldRun }) => oldRun.result === "green").map(({ id: bugId }) => bugId);
}

/**
 * The red log of a failed run for the flow's tests: the selectors the run shows red, with the digest of its test files. Null when none
 * is red or the flow has no test file. It is kept for the bug the run shows, so the same red test is not run again on the same code.
 */
export async function redLogOf(ctx: FlowContext, root: string, flow: FlowState, run: { output: string; stalled?: boolean }): Promise<RedLog | undefined> {
  const contract = flow.contract;
  if (!contract) return undefined;
  const files = await testFilesOf(root, contract.files);
  if (files.present.length === 0) return undefined;
  const selectors = [...new Set(contract.tests.map(({ selector }) => selector))];
  const red = selectors.filter((selector) => readRed({ ok: false, ...run }, [selector]).result === "red");
  if (red.length === 0) return undefined;
  const testDigest = await testDigestOf(root, files);
  return { tests: red.map((selector) => `${selector} ${testDigest}`), text: excerpt(run.output, MAX_LOG), at: ctx.deps.now() };
}
