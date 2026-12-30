/** Leaves the result of a finished job as a local commit on a branch of its own, in every repository it changed. */
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { AdeRun } from "../../shared/contracts";
import { type ByProductPlace, isByProduct, moveByProducts, newFilesFromStatusZ, submodulesOf } from "../by-products";
import {
  changedPathsFromStatusZ,
  commitMessage,
  commitTypeForRun,
  defaultExec,
  type ExecFn,
  isSecretPath,
  MAX_COMMIT_FILE_BYTES,
  splitCommitPrefix,
  stagedRemovalsFromStatusZ,
} from "../continuous-extras";
import { checkedOutBranch, copyBranchToProject, mainCheckout, openResultBranch, pushCommand, resultBranchNames } from "./result-branch";
import { jobBranchPrefix } from "./run-ids";

export type DeliveryEntry = NonNullable<AdeRun["delivery"]>[number];

/**
 * ADE-created worktrees of a run (never the user's own checkout) that hold a completed task's
 * work. Worktrees of failed or skipped tasks are not committed.
 *
 * An ADE-created target counts even when the task ran in its own task worktree: agents can
 * edit the target by absolute path (run ade-mxyhkt7x-mnegy did, because its task worktree
 * started from an older base), and the formal model is written to the primary target. A target
 * with nothing to commit is reported as skipped.
 */
export function deliveryCwds(run: AdeRun): string[] {
  const cwds = new Set<string>();
  const done = run.executions.filter((ex) => ex.status === "completed");
  const created = new Set(run.createdWorkspaceIds ?? []);
  for (const t of run.targets) {
    if (!created.has(t.workspaceId) || !t.isGit) continue;
    if (done.some((ex) => ex.executionCwd === t.cwd || ex.targetCwd === t.cwd)) cwds.add(t.cwd);
  }
  for (const ex of done) {
    if (ex.isWorktree && ex.executionCwd) cwds.add(ex.executionCwd);
  }
  return Array.from(cwds);
}

/** Split changed files into those ADE commits and those it leaves out (secrets, too large). */
async function selectCommitPaths(cwd: string, files: string[]): Promise<{ include: string[]; excluded: string[] }> {
  const include: string[] = [];
  const excluded: string[] = [];
  for (const file of files) {
    if (isSecretPath(file)) {
      excluded.push(file);
      continue;
    }
    const st = await stat(path.join(cwd, file)).catch(() => null);
    if (st?.isFile() && st.size > MAX_COMMIT_FILE_BYTES) excluded.push(file);
    else include.push(file);
  }
  return { include, excluded };
}

/** Takes the by-products out of a worktree and its submodules. */
async function clearWorktree(cwd: string, submodules: readonly string[], place: ByProductPlace, exec: ExecFn): Promise<string[]> {
  const kept: string[] = [];
  for (const repo of [cwd, ...submodules]) {
    const inRepo = (file: string) => path.join(path.relative(cwd, repo), file);
    const status = (await exec("git", ["status", "--porcelain", "-z", "--untracked-files=all"], { cwd: repo, timeoutMs: 15_000 })).stdout;
    const added = newFilesFromStatusZ(status);
    const files = [...new Set(changedPathsFromStatusZ(status))];
    const surplus = files.filter((file) => !isSecretPath(file) && isByProduct(file, added.has(file), place.formalDir));
    const moved = await moveByProducts(repo, surplus, path.join(place.dir, path.basename(cwd), path.relative(cwd, repo)), exec);
    kept.push(...moved.map(inRepo));
  }
  return kept;
}

interface ResultCommit {
  message: string;
  formalDir: string | undefined;
  /** Puts HEAD on the branch of the result; called only when there is something to commit. */
  openBranch: () => Promise<void>;
}

/** Commits what one repository still has uncommitted, except secrets, files that are too large and by-products. */
async function commitRest(cwd: string, { message, formalDir, openBranch }: ResultCommit, exec: ExecFn): Promise<{ committed: boolean; excluded: string[] }> {
  // A submodule counts when it has new commits; what is uncommitted in it cannot be committed here.
  const statusArgs = ["status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=dirty"];
  const status = (await exec("git", statusArgs, { cwd, timeoutMs: 15_000 })).stdout;
  const added = newFilesFromStatusZ(status);
  const changed = changedPathsFromStatusZ(status);
  // A by-product that could not be moved is still none of the result.
  const stuck = formalDir === undefined ? [] : changed.filter((file) => isByProduct(file, added.has(file), formalDir));
  const { include, excluded: refused } = await selectCommitPaths(cwd, changed.filter((file) => !stuck.includes(file)));
  const excluded = [...refused, ...stuck];
  if (include.length === 0) return { committed: false, excluded };
  await openBranch();
  // Stage only the chosen paths (never `git add -A` of everything): secrets stay out.
  // Removals that are already staged need no `git add` (and would make it fail).
  const removed = stagedRemovalsFromStatusZ(status);
  const toStage = include.filter((file) => !removed.has(file));
  for (let i = 0; i < toStage.length; i += 100) {
    await exec("git", ["add", "-A", "--", ...toStage.slice(i, i + 100)], { cwd, timeoutMs: 60_000 });
  }
  // Only these paths, whatever else is in the index.
  await exec("git", ["commit", "-m", message, ...(stuck.length > 0 ? ["--", ...include] : [])], { cwd, timeoutMs: 60_000 });
  return { committed: true, excluded };
}

const failureText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 500);

const headCommit = async (cwd: string, exec: ExecFn, ...args: string[]): Promise<string> =>
  (await exec("git", ["rev-parse", ...args, "HEAD"], { cwd, timeoutMs: 15_000 })).stdout.trim();

/** Whether HEAD has commits that `known` (rev-list arguments) does not reach. */
const hasCommitsBeyond = (cwd: string, known: readonly string[], exec: ExecFn): Promise<boolean> =>
  exec("git", ["rev-list", "--count", "HEAD", "--not", ...known], { cwd, timeoutMs: 15_000 })
    .then((r) => Number.parseInt(r.stdout.trim(), 10) > 0)
    .catch(() => false);

/** Submodules checked out inside the worktree, inner ones first; a link leads to somebody else's checkout. */
async function ownSubmodules(cwd: string, exec: ExecFn): Promise<string[]> {
  const all = await submodulesOf(cwd, exec);
  if (all.length === 0) return [];
  const root = await realpath(cwd);
  const inside = await Promise.all(all.map(async (repo) => (await realpath(repo).catch(() => "")) === path.join(root, path.relative(cwd, repo))));
  return all.filter((_, index) => inside[index]).reverse();
}

/**
 * The part of the result in a submodule. Its commits must be on a branch of the project and pushed as well: the commit of
 * the worktree only points at them.
 */
async function deliverSubmodule(
  repo: string,
  input: { path: string; project: string | null; names: readonly string[]; message: string; formalDir: string | undefined },
  exec: ExecFn,
): Promise<{ excluded: string[]; part?: NonNullable<DeliveryEntry["submodules"]>[number]; push?: string }> {
  let branch: string | null = null;
  try {
    branch = await checkedOutBranch(repo, exec);
    const openBranch = async () => {
      branch ??= await openResultBranch(repo, input.names, null, exec);
    };
    const { committed, excluded } = await commitRest(repo, { message: input.message, formalDir: input.formalDir, openBranch }, exec);
    const hasRemote = (await exec("git", ["remote"], { cwd: repo, timeoutMs: 15_000 })).stdout.trim() !== "";
    if (!committed && !(await hasCommitsBeyond(repo, [hasRemote ? "--remotes" : "--branches"], exec))) return { excluded };
    await openBranch();
    const part = { path: input.path, branch: branch!, commit: await headCommit(repo, exec, "--short") };
    const home = input.project && path.join(input.project, input.path);
    let place = repo;
    let error: string | undefined;
    if (home) {
      try {
        part.branch = await copyBranchToProject(repo, part.branch, home, input.names, exec);
        place = home;
      } catch (reason) {
        error = failureText(reason);
      }
    }
    const push = await pushCommand(place, part.branch, exec);
    return { excluded, part: { ...part, ...(error ? { error } : {}) }, ...(push ? { push } : {}) };
  } catch (error) {
    return { excluded: [], part: { path: input.path, ...(branch ? { branch } : {}), error: failureText(error) } };
  }
}

/** Whether the worktree at `cwd` was made for this run, whatever branch an agent left it on. */
function isJobWorktree(run: AdeRun, cwd: string, branch: string | null, names: readonly string[]): boolean {
  if (branch && (branch.startsWith(jobBranchPrefix(run.id)) || names.includes(branch))) return true;
  // Flows work in a target itself only when it is the job's own worktree, never in the person's checkout.
  return run.executions.some((ex) => ex.status === "completed" && ex.executionCwd === cwd);
}

/**
 * Leave the result of each ADE worktree of a completed run as a commit on a branch named
 * `{project}/{type}/{task-name}`, with the command that pushes it. The branch is in the project itself, also for
 * submodules, so nothing is lost with the worktree. ADE never pushes: pushing and merging stay with the user.
 */
export async function deliverRun(run: AdeRun, exec: ExecFn = defaultExec, byProducts?: ByProductPlace): Promise<DeliveryEntry[]> {
  const entries: DeliveryEntry[] = [];
  const message = commitMessage(run);
  for (const cwd of deliveryCwds(run)) {
    const entry: DeliveryEntry = { cwd };
    entries.push(entry);
    const targetCwd = run.executions.find((ex) => ex.executionCwd === cwd)?.targetCwd ?? cwd;
    const names = resultBranchNames({
      runId: run.id,
      project: run.targets.find((target) => target.cwd === targetCwd)?.projectName ?? path.basename(cwd),
      type: commitTypeForRun(run),
      title: splitCommitPrefix(run.title).rest,
    });
    try {
      const current = await checkedOutBranch(cwd, exec);
      if (current) entry.branch = current;
      if (!isJobWorktree(run, cwd, current, names)) {
        entry.skipped = `not an ADE branch (${current ?? "detached HEAD"})`;
        continue;
      }
      const project = await mainCheckout(cwd, exec);
      if (project) entry.repository = project;
      const submodules = await ownSubmodules(cwd, exec);
      const kept = byProducts ? await clearWorktree(cwd, submodules, byProducts, exec) : [];
      if (byProducts && kept.length > 0) entry.kept = { dir: path.join(byProducts.dir, path.basename(cwd)), files: kept };

      const formalDir = byProducts?.formalDir;
      const excluded: string[] = [];
      const push: string[] = [];
      for (const repo of submodules) {
        const inside = path.relative(cwd, repo);
        const result = await deliverSubmodule(repo, { path: inside, project, names, message, formalDir }, exec);
        excluded.push(...result.excluded.map((file) => path.join(inside, file)));
        if (result.part) entry.submodules = [...(entry.submodules ?? []), result.part];
        if (result.push) push.push(result.push);
      }

      const openBranch = async () => {
        if (current && names.includes(current)) return;
        const working = current?.startsWith(jobBranchPrefix(run.id)) ? current : null;
        entry.branch = await openResultBranch(cwd, names, working, exec);
      };
      const rest = await commitRest(cwd, { message, formalDir, openBranch }, exec);
      excluded.unshift(...rest.excluded);
      if (excluded.length > 0) entry.excluded = excluded;
      // Nothing left to commit: commits of its own (each flow is committed when it passes) still count as the result.
      const others = [...(current ? [`--exclude=${current}`] : []), "--branches", "--remotes"];
      if (rest.committed) entry.message = message.split("\n")[0]!;
      else if (await hasCommitsBeyond(cwd, others, exec)) await openBranch();
      else {
        entry.skipped = excluded.length > 0 ? "only excluded files changed" : "nothing to commit";
        if (push.length > 0) entry.push = push;
        continue;
      }
      entry.commit = await headCommit(cwd, exec, "--short");
      // Full sha of the delivered HEAD (the ADE commit or the agent's own), for audits and dependents.
      entry.commitSha = await headCommit(cwd, exec).then((sha) => sha || undefined, () => undefined);
      const own = await pushCommand(cwd, entry.branch!, exec);
      entry.push = own ? [...push, own] : push;
    } catch (error) {
      entry.error = failureText(error);
    }
  }
  return entries;
}
