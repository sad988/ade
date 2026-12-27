/** Commits the code of a flow that passed and puts aside the code of one that failed. Never pushes. */
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { changedPathsFromStatusZ, type ExecFn, isSecretPath, stagedRemovalsFromStatusZ } from "../../continuous-extras";
import { isByProduct, newFilesFromStatusZ } from "../../by-products";
import { type FileOwner, ownsFile, patternDirectory } from "./files";
import { isTestFile } from "./test-kinds";

export interface Checkpoints {
  /** One commit per repository the flow changed. Secrets and by-products stay out. */
  commit: (owner: FileOwner, message: string) => Promise<{ cwd: string; sha: string }[]>;
  /** Saves the uncommitted changes of a flow as patches named after `name` and undoes them. */
  putAside: (owner: FileOwner, name: string) => Promise<string[]>;
  /** Applies saved patches; returns those that no longer fit. */
  bringBack: (patches: readonly string[]) => Promise<string[]>;
  /** Digest of the changed code files of a flow, test files left out; a deleted file counts too. */
  codeKey: (owner: FileOwner) => Promise<string>;
}

const GIT_TIMEOUT = 60_000;

async function inBatches(files: readonly string[], run: (batch: string[]) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < files.length; i += 100) await run(files.slice(i, i + 100));
}

/** `cwd` must be a worktree made for this job: changes there are undone without asking. */
export function gitCheckpoints(input: { cwd: string; patchDir: string; formalDir: string; exec: ExecFn }): Checkpoints {
  const { cwd, patchDir, formalDir, exec } = input;
  const git = async (dir: string, ...args: string[]) => (await exec("git", args, { cwd: dir, timeoutMs: GIT_TIMEOUT })).stdout;

  /** The repositories inside `cwd` that hold the flow's files (submodules have their own). */
  async function repositories(owner: FileOwner): Promise<string[]> {
    const root = await realpath(cwd);
    const roots = new Set<string>();
    for (const entry of owner.files ?? []) {
      let dir = path.join(cwd, patternDirectory(entry));
      const isDirectory = async (candidate: string) => stat(candidate).then((s) => s.isDirectory(), () => false);
      while (!(await isDirectory(dir)) && dir !== cwd && dir.startsWith(cwd)) dir = path.dirname(dir);
      const top = await realpath((await git(dir, "rev-parse", "--show-toplevel")).trim());
      // A link out of the worktree leads to somebody else's checkout.
      const worktreeTop = await realpath((await git(root, "rev-parse", "--show-toplevel")).trim());
      if (top !== worktreeTop && !top.startsWith(`${worktreeTop}${path.sep}`)) {
        throw new Error(`${entry} nằm ngoài worktree của job (${top})`);
      }
      roots.add(top);
    }
    return [...roots];
  }

  async function changes(repo: string, owner: FileOwner): Promise<{ status: string; files: string[] }> {
    const status = await git(repo, "status", "--porcelain", "-z", "--untracked-files=all");
    const root = await realpath(cwd);
    const files = [...new Set(changedPathsFromStatusZ(status))].filter(
      (file) => !file.endsWith("/") && ownsFile(owner, root, path.join(repo, file)),
    );
    return { status, files };
  }

  /** Puts exactly these files into the index. */
  async function stage(repo: string, status: string, files: readonly string[]): Promise<void> {
    const removed = stagedRemovalsFromStatusZ(status);
    await inBatches(files.filter((file) => !removed.has(file)), (batch) => git(repo, "add", "-A", "--", ...batch));
  }

  /** Git commits no single paths during a merge, and HEAD lacks the merged code. Conflicts are left for somebody to solve. */
  async function concludeMerge(repo: string): Promise<void> {
    const merging = await git(repo, "rev-parse", "--quiet", "--verify", "MERGE_HEAD").then(() => true, () => false);
    if (!merging || (await git(repo, "ls-files", "--unmerged")).trim()) return;
    await git(repo, "commit", "--no-edit");
  }

  /** Two flows never use the index of a repository at the same time. */
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(job: () => Promise<T>): Promise<T> => {
    const result = last.then(job);
    last = result.catch(() => undefined);
    return result;
  };

  const work: Checkpoints = {
    async commit(owner, message) {
      const commits: { cwd: string; sha: string }[] = [];
      for (const repo of await repositories(owner)) {
        await concludeMerge(repo);
        const { status, files } = await changes(repo, owner);
        const added = newFilesFromStatusZ(status);
        const safe = files.filter((file) => !isSecretPath(file) && !isByProduct(file, added.has(file), formalDir));
        if (safe.length === 0) continue;
        await stage(repo, status, safe);
        // Only these paths, whatever else is in the index.
        await git(repo, "commit", "-m", message, "--", ...safe);
        commits.push({ cwd: repo, sha: (await git(repo, "rev-parse", "HEAD")).trim() });
      }
      return commits;
    },

    async putAside(owner, name) {
      const patches: string[] = [];
      for (const [index, repo] of (await repositories(owner)).entries()) {
        await concludeMerge(repo);
        const { status, files } = await changes(repo, owner);
        if (files.length === 0) continue;
        await stage(repo, status, files);
        const diff = await git(repo, "diff", "--cached", "--binary", "--no-color", "--no-ext-diff", "HEAD", "--", ...files);
        await mkdir(patchDir, { recursive: true });
        const patch = path.join(patchDir, `${name}-${index + 1}.patch`);
        // The first line tells `bringBack` where it belongs; git skips text before the first diff.
        await writeFile(patch, `ade-repository: ${repo}\n${diff}`, { encoding: "utf8", mode: 0o600 });
        const known = new Set((await git(repo, "ls-tree", "-r", "-z", "--name-only", "HEAD", "--", ...files)).split("\0"));
        const old = files.filter((file) => known.has(file));
        const added = files.filter((file) => !known.has(file));
        await inBatches(old, (batch) => git(repo, "restore", "--source=HEAD", "--staged", "--worktree", "--", ...batch));
        await inBatches(added, (batch) => git(repo, "rm", "--cached", "--quiet", "--ignore-unmatch", "--", ...batch));
        for (const file of added) await rm(path.join(repo, file), { force: true });
        patches.push(patch);
      }
      return patches;
    },

    async bringBack(patches) {
      const misfits: string[] = [];
      for (const patch of patches) {
        const repo = /^ade-repository: (.+)$/m.exec(await readFile(patch, "utf8").catch(() => ""))?.[1];
        const applied = repo && (await git(repo, "apply", "--whitespace=nowarn", patch).then(() => true, () => false));
        if (!applied) misfits.push(patch);
      }
      return misfits;
    },

    async codeKey(owner) {
      const root = await realpath(cwd);
      const digest = createHash("sha256");
      for (const repo of await repositories(owner)) {
        const { files } = await changes(repo, owner);
        for (const file of files.filter((candidate) => !isTestFile(candidate)).sort()) {
          const content = await readFile(path.join(repo, file)).catch(() => null);
          digest.update(`${JSON.stringify(path.relative(root, path.join(repo, file)))}:${content === null ? "deleted" : content.length}\n`);
          if (content !== null) digest.update(content);
        }
      }
      return digest.digest("hex");
    },
  };
  return {
    commit: (owner, message) => inTurn(() => work.commit(owner, message)),
    putAside: (owner, name) => inTurn(() => work.putAside(owner, name)),
    bringBack: (patches) => inTurn(() => work.bringBack(patches)),
    codeKey: (owner) => inTurn(() => work.codeKey(owner)),
  };
}
