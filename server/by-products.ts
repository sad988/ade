/**
 * Files a job makes to check itself: the AnTT models of its flows and new files in `.artifacts`. They are not part of the
 * result, so they never get into a commit; ADE moves them into a folder of the job when it hands the result over.
 */
import { copyFile, lstat, mkdir, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import type { ExecFn } from "./process-runner";

export interface ByProductPlace {
  /** Folder of the job the files are moved to. */
  dir: string;
  /** Directory of the models, relative to the worktree. */
  formalDir: string;
}

const GIT_TIMEOUT = 60_000;

/** Files git does not know from before, of a `git status --porcelain -z` output. */
export function newFilesFromStatusZ(out: string): Set<string> {
  const files = new Set<string>();
  const fields = out.split("\0");
  for (let i = 0; i < fields.length; i++) {
    const record = fields[i]!;
    if (/^(\?\?|A.|.A) /.test(record)) files.add(record.slice(3));
    // A rename or copy is followed by its source path.
    if (/^([RC].|.[RC]) /.test(record)) i++;
  }
  return files;
}

/** A model is one even when an earlier job committed it; other `.artifacts` that are in git already are the project's own. */
export function isByProduct(file: string, isNew: boolean, formalDir: string): boolean {
  const inside = (dir: string) => `/${file}`.includes(`/${dir}/`);
  return inside(`${formalDir}/flows`) || (isNew && inside(".artifacts"));
}

/** Submodules that are checked out below `cwd`, as absolute paths. */
export async function submodulesOf(cwd: string, exec: ExecFn): Promise<string[]> {
  const { stdout } = await exec("git", ["submodule", "status", "--recursive"], { cwd, timeoutMs: GIT_TIMEOUT }).catch(() => ({ stdout: "" }));
  return stdout.split("\n").flatMap((line) => {
    // `-` in front: not checked out.
    const name = /^[ +U]?[0-9a-f]{40,} (.+?)(?: \([^()]*\))?$/.exec(line)?.[1];
    return name ? [path.join(cwd, name)] : [];
  });
}

async function removeEmptyFolders(from: string, root: string): Promise<void> {
  for (let dir = from; dir.startsWith(`${root}${path.sep}`); dir = path.dirname(dir)) {
    if (!(await rmdir(dir).then(() => true, () => false))) return;
  }
}

/** Moves these files of one repository to `to`. Resolves with those that are there now; the others stay where they are. */
export async function moveByProducts(repo: string, files: readonly string[], to: string, exec: ExecFn): Promise<string[]> {
  const git = async (...args: string[]) => (await exec("git", args, { cwd: repo, timeoutMs: GIT_TIMEOUT })).stdout;
  const moved: string[] = [];
  for (const file of files) {
    const from = path.join(repo, file);
    try {
      if (!(await lstat(from)).isFile()) continue;
      await mkdir(path.dirname(path.join(to, file)), { recursive: true });
      await copyFile(from, path.join(to, file));
      if ((await git("ls-tree", "--name-only", "HEAD", "--", file)).trim()) {
        await git("checkout", "--quiet", "HEAD", "--", file);
      } else {
        await git("rm", "--cached", "--quiet", "--ignore-unmatch", "--", file);
        await rm(from);
        await removeEmptyFolders(path.dirname(from), repo);
      }
      moved.push(file);
    } catch {
      // Left where it is; the caller reports it.
    }
  }
  return moved;
}
