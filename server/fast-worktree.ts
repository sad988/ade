/** Git side of fast mode: the worktree all tasks of one target share, and which directories belong together. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PaseoApi, PaseoWorkspaceHandle } from "@getpaseo/client";

const execFileAsync = promisify(execFile);
const MAX_NAME_ATTEMPTS = 3;

export interface SharedWorktree {
  workspace: PaseoWorkspaceHandle;
  cwd: string;
  branchName: string;
}

async function gitLine(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", args, { cwd, timeout: 8000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** True for a worktree ADE made for this run; false for the user's checkout, whatever its workspace says. */
export async function isRunWorktree(cwd: string, branchPrefix: string): Promise<boolean> {
  const branch = await gitLine(cwd, ["symbolic-ref", "--short", "HEAD"]);
  return branch !== null && branch.startsWith(branchPrefix);
}

/** Root of the git tree `cwd` is in, or `cwd` itself outside git. */
export async function treeRoot(cwd: string): Promise<string> {
  return (await gitLine(cwd, ["rev-parse", "--show-toplevel"])) ?? cwd;
}

/** True when one directory is or contains the other. */
export function sameTree(a: string, b: string): boolean {
  const [x, y] = [a, b].map((dir) => `${dir.replace(/[\\/]+$/, "").replace(/\\/g, "/")}/`);
  return x!.startsWith(y!) || y!.startsWith(x!);
}

/**
 * Creates the shared worktree. A restart during an earlier attempt may have left the branch behind,
 * so a failed name is followed by `-2` and `-3`. Throws when none works: many agents at once must
 * not end up in the user's checkout.
 */
export async function createSharedWorktree(
  paseo: PaseoApi,
  input: { title: string; targetCwd: string; branchName: string; onRetry: (message: string) => void },
): Promise<SharedWorktree> {
  for (let attempt = 1; ; attempt += 1) {
    const branchName = attempt === 1 ? input.branchName : `${input.branchName}-${attempt}`;
    try {
      const workspace = await paseo.workspaces.create({
        title: input.title,
        source: { kind: "worktree", cwd: input.targetCwd, action: "branch-off", branchName },
      });
      if (!workspace.directory) throw new Error("Paseo không trả về thư mục của worktree");
      return { workspace, cwd: workspace.directory, branchName };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attempt >= MAX_NAME_ATTEMPTS) {
        throw new Error(`Không tạo được worktree chung cho ${input.targetCwd}: ${message}`);
      }
      input.onRetry(`Không tạo được worktree "${branchName}" (${message}), thử tên khác.`);
    }
  }
}
