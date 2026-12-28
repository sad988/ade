/** The branch a finished job leaves behind, and the command that pushes it. ADE itself never pushes. */
import path from "node:path";
import type { ExecFn } from "../process-runner";
import { runShortId, sanitizeBranchSlug } from "./run-ids";

const GIT_TIMEOUT = 15_000;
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

const quoted = (word: string): string => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);

/** The command for the person to run from any folder; null when the repository has no remote. */
export async function pushCommand(cwd: string, branch: string, exec: ExecFn): Promise<string | null> {
  const lines = async (...args: string[]) => (await exec("git", args, { cwd, timeoutMs: GIT_TIMEOUT })).stdout.split("\n").filter(Boolean);
  const remotes = await lines("remote");
  const remote = remotes.includes("origin") ? "origin" : remotes[0];
  if (!remote) return null;
  // The main checkout outlives the job's worktree. For a submodule git names its folder inside `.git` instead.
  const main = (await lines("worktree", "list", "--porcelain"))[0]?.replace(/^worktree /, "");
  const place = main && !main.split(path.sep).includes(".git") ? main : cwd;
  return `git -C ${quoted(place)} push -u ${quoted(remote)} ${quoted(branch)}`;
}
