/** The branch a finished job leaves behind, and the command that pushes it. ADE itself never pushes. */
import { realpath } from "node:fs/promises";
import path from "node:path";
import type { ExecFn } from "../process-runner";
import { runShortId, sanitizeBranchSlug } from "./run-ids";

const GIT_TIMEOUT = 15_000;
const COPY_TIMEOUT = 5 * 60_000;
const MAX_TASK_NAME = 50;

/** `{project}/{type}/{task-name}`; the second name is for when the first one is taken. */
export function resultBranchNames(job: { runId: string; project: string; type: string; title: string }): string[] {
  const name = `${sanitizeBranchSlug(job.project)}/${job.type}/${sanitizeBranchSlug(job.title, MAX_TASK_NAME)}`;
  return [name, `${name}-${runShortId(job.runId).toLowerCase()}`];
}

/** The checked-out branch; null when HEAD is on none. */
export async function checkedOutBranch(cwd: string, exec: ExecFn): Promise<string | null> {
  const name = (await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeoutMs: GIT_TIMEOUT })).stdout.trim();
  return name && name !== "HEAD" ? name : null;
}

/**
 * Puts HEAD of `cwd` on the first of `names` that is free here and on the known remotes. `rename` is the job's working
 * branch, which then gets that name; without it a new branch starts at HEAD. Uncommitted changes stay as they are.
 */
export async function openResultBranch(cwd: string, names: readonly string[], rename: string | null, exec: ExecFn): Promise<string> {
  const git = async (...args: string[]) => (await exec("git", args, { cwd, timeoutMs: GIT_TIMEOUT })).stdout.trim();
  let failure: unknown;
  for (const name of names) {
    if (await git("for-each-ref", "--format=%(refname)", `refs/heads/${name}`, `refs/remotes/*/${name}`)) continue;
    try {
      await (rename ? git("branch", "-m", rename, name) : git("switch", "-c", name));
      return name;
    } catch (error) {
      failure = error;
    }
  }
  // The working branch is a branch too: better an odd name than no result.
  if (rename) return rename;
  throw failure ?? new Error(`không còn tên nhánh trống: ${names.join(", ")}`);
}

/** The project's own checkout of the repository `cwd` is a worktree of; null for a submodule, which git lists by its folder inside `.git`. */
export async function mainCheckout(cwd: string, exec: ExecFn): Promise<string | null> {
  const { stdout } = await exec("git", ["worktree", "list", "--porcelain"], { cwd, timeoutMs: GIT_TIMEOUT });
  const main = stdout.split("\n")[0]?.replace(/^worktree /, "");
  return main && !main.split(path.sep).includes(".git") ? main : null;
}

/**
 * Copies the checked-out `branch` of a submodule in a job's worktree to the same submodule in the project. Git keeps the
 * submodules of a worktree in that worktree's own folder, so their commits are gone when the worktree is. Branches the
 * project has stay as they are, and nothing is checked out there. Resolves with the name the branch got.
 */
export async function copyBranchToProject(from: string, branch: string, to: string, names: readonly string[], exec: ExecFn): Promise<string> {
  const git = async (cwd: string, ...args: string[]) => (await exec("git", args, { cwd, timeoutMs: COPY_TIMEOUT })).stdout.trim();
  const place = await realpath(to).catch(() => null);
  // In the empty folder of a submodule that is not checked out, git would answer for the repository around it.
  if (!place || (await git(place, "rev-parse", "--show-toplevel")) !== place) throw new Error("dự án chưa tải submodule này về");
  const commit = await git(from, "rev-parse", `refs/heads/${branch}`);
  let failure: unknown;
  for (const name of new Set([branch, ...names])) {
    const existing = await git(place, "for-each-ref", "--format=%(objectname)", `refs/heads/${name}`);
    if (existing === commit) return name;
    if (existing || (name !== branch && (await git(place, "for-each-ref", `refs/remotes/*/${name}`)))) continue;
    try {
      await git(place, "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", from, `refs/heads/${branch}:refs/heads/${name}`);
      return name;
    } catch (error) {
      failure = error;
    }
  }
  throw failure ?? new Error(`không còn tên nhánh trống: ${names.join(", ")}`);
}

const quoted = (word: string): string => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);

/** The command for the person to run from any folder; null when the repository has no remote. */
export async function pushCommand(cwd: string, branch: string, exec: ExecFn): Promise<string | null> {
  const lines = async (...args: string[]) => (await exec("git", args, { cwd, timeoutMs: GIT_TIMEOUT })).stdout.split("\n").filter(Boolean);
  const remotes = await lines("remote");
  const remote = remotes.includes("origin") ? "origin" : remotes[0];
  if (!remote) return null;
  // The main checkout outlives the job's worktree.
  const place = (await mainCheckout(cwd, exec)) ?? cwd;
  return `git -C ${quoted(place)} push -u ${quoted(remote)} ${quoted(branch)}`;
}
