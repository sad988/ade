/** Temporary worktrees for the early unit tests (C2, C6, C7): the commit the passed flows are on, apart from the job's worktree. */
import { randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import { appendFile, cp, lstat, mkdir, readdir, readFile, realpath, rm, symlink } from "node:fs/promises";
import path from "node:path";
import type { FlowCheckStep } from "../../../shared/flows";
import type { ExecFn } from "../../continuous-extras";

const GIT_TIMEOUT = 60_000;
const EARLY_DIR = "early";
const NAME_PREFIX = "wt-";
/** The mode git gives a submodule in a tree. */
const SUBMODULE = "160000";

export interface EarlyWorktree {
  /** Folder the steps run in: the tree at the same place under the repository as the job's folder. */
  dir: string;
  /** Root of the tree: patches of the repository are applied here, never in `dir`. */
  repoRoot: string;
  /** The commit the tree is at, fixed when the tree was made. */
  commit: string;
  remove: () => Promise<void>;
}

export type EarlyWorktreeResult = { tree: EarlyWorktree } | { reason: string };

export interface EarlyWorktreeInput {
  /** The job's worktree; `commit` (HEAD by default) is what gets tested. */
  root: string;
  /** Patches of the job: the temporary worktrees go into `<patchDir>/early`. */
  patchDir: string;
  steps: readonly FlowCheckStep[];
  commit?: string;
  /** Repositories the flows committed in. One nested inside the job's worktree means its commits are not in the tree. */
  commitRepos: readonly string[];
  /**
   * The packages become hard links instead of one link to the folder of the job, and what a framework generated is copied. Tools that
   * refuse files outside of their project (Nuxt, Vite) need it.
   */
  ownPackages?: boolean;
  signal: AbortSignal;
  exec: ExecFn;
  programExists: (program: string, cwd: string) => Promise<boolean>;
  log: (level: "info" | "warn", message: string) => void;
}

/** A repository that goes into the tree: the job's own, or a submodule of one, with the folder it gets there. */
interface RepoPlan {
  /** The repository in the job's worktree, or in a submodule of it. */
  top: string;
  /** Where its tree goes: `<wt>/tree`, or the folder of the submodule in the tree of its parent. */
  tree: string;
  commit: string;
  /** Folders of the package.json files of the repository, relative to `top`. */
  packages: string[];
}

interface TreeEntry {
  mode: string;
  sha: string;
  path: string;
}

type Git = (cwd: string, ...args: string[]) => Promise<string>;

const exists = (file: string): Promise<boolean> => lstat(file).then(() => true, () => false);

/** Folders a framework generates beside its package.json and a config of the project reads; git ignores them. */
const GENERATED = [".nuxt", ".svelte-kit"];

/** Hard links take a second for 100,000 files. The caches in there are left out: a tool would write into the files of the job. */
async function linkPackages(from: string, to: string, exec: ExecFn): Promise<void> {
  await exec("cp", ["-al", from, to], { cwd: path.dirname(to), timeoutMs: GIT_TIMEOUT });
  const entries = await readdir(to);
  await Promise.all(entries.filter((name) => name.startsWith(".") && name !== ".bin" && name !== ".pnpm").map((name) => rm(path.join(to, name), { recursive: true, force: true })));
}

/** Symlinks that sit directly in `modules` or in one of its scope folders. */
async function linkedPackages(modules: string): Promise<string[]> {
  const entries = await readdir(modules, { withFileTypes: true }).catch((): Dirent[] => []);
  const links: string[] = [];
  for (const entry of entries) {
    const full = path.join(modules, entry.name);
    if (entry.name.startsWith("@") && entry.isDirectory()) {
      const scoped = await readdir(full, { withFileTypes: true }).catch((): Dirent[] => []);
      links.push(...scoped.filter((item) => item.isSymbolicLink()).map((item) => path.join(full, item.name)));
    } else if (entry.isSymbolicLink()) {
      links.push(full);
    }
  }
  return links;
}

/** The records of `ls-tree -r -z`: `<mode> <type> <sha>TAB<path>`, each ended by NUL. */
function treeEntries(output: string): TreeEntry[] {
  return output
    .split("\0")
    .filter((record) => record !== "")
    .map((record) => {
      const tab = record.indexOf("\t");
      const [mode = "", , sha = ""] = record.slice(0, tab).split(" ");
      return { mode, sha, path: record.slice(tab + 1) };
    });
}

/**
 * Plans the tree of a repository and, below it, of each submodule that has a checkout. Only reads: a refusal comes before anything is
 * added. A submodule is at the commit of the gitlink, or at its own HEAD when no commit is given.
 */
async function planRepo(input: EarlyWorktreeInput, git: Git, repos: RepoPlan[], top: string, tree: string, commit: string): Promise<void> {
  const entries = treeEntries(await git(top, "ls-tree", "-r", "-z", "--full-tree", commit));
  const packages = entries
    .filter((entry) => entry.mode !== SUBMODULE && path.posix.basename(entry.path) === "package.json")
    .map((entry) => path.posix.dirname(entry.path));
  for (const pkg of packages) {
    const modules = path.join(top, pkg, "node_modules");
    for (const linked of await linkedPackages(modules)) {
      const target = await realpath(linked).catch(() => null);
      if (target === null) continue;
      const relative = path.relative(top, target);
      const inside = relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative);
      if (inside && !relative.split(path.sep).includes("node_modules")) {
        throw new Error(`gói ${path.relative(modules, linked)} trỏ vào worktree của job ngoài node_modules`);
      }
    }
  }
  repos.push({ top, tree, commit, packages });
  for (const entry of entries.filter((item) => item.mode === SUBMODULE)) {
    const subTop = path.join(top, entry.path);
    if (!(await exists(path.join(subTop, ".git")))) continue;
    const sha = input.commit === undefined ? await git(subTop, "rev-parse", "--verify", "HEAD^{commit}") : entry.sha;
    if ((await git(subTop, "cat-file", "-t", sha).catch(() => "")) !== "commit") throw new Error(`submodule ${entry.path} thiếu commit ${sha}`);
    await planRepo(input, git, repos, await realpath(subTop), path.join(tree, entry.path), sha);
  }
}

/** Adds the tree of one repository, then links or copies the packages' folders of the job into it. */
async function addTree(input: EarlyWorktreeInput, git: Git, repo: RepoPlan, repoFile: string): Promise<void> {
  // The record comes first, so that a tree which fails halfway is still found and removed.
  await appendFile(repoFile, `${await git(repo.top, "rev-parse", "--path-format=absolute", "--git-common-dir")}\n`);
  await git(repo.top, "-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", repo.tree, repo.commit);
  for (const pkg of repo.packages) {
    const from = path.join(repo.top, pkg, "node_modules");
    const to = path.join(repo.tree, pkg, "node_modules");
    if ((await exists(from)) && !(await exists(to))) await (input.ownPackages ? linkPackages(from, to, input.exec) : symlink(from, to, "dir"));
    for (const name of input.ownPackages ? GENERATED : []) {
      const generated = path.join(repo.top, pkg, name);
      const copy = path.join(repo.tree, pkg, name);
      if ((await exists(generated)) && !(await exists(copy))) await cp(generated, copy, { recursive: true });
    }
  }
}

/**
 * Removes one temporary worktree: each repository it was added to forgets its trees, then the folder goes. Symlinks are removed, never
 * followed. A repository git cannot clean keeps its record and the error is thrown, so that a later cleanup tries again.
 */
export async function removeEarlyWorktree(wt: string, exec: ExecFn): Promise<void> {
  const name = path.basename(wt);
  const tree = path.join(wt, "tree");
  const commons: string[] = await readFile(path.join(wt, "repo"), "utf8").then(
    (text) => text.split("\n").map((line) => line.trim()).filter((line) => line !== ""),
    () => [],
  );
  await rm(tree, { recursive: true, force: true });
  for (const common of commons) {
    if (!(await exists(common))) continue;
    const listed = await exec("git", ["--git-dir", common, "worktree", "list", "--porcelain"], { cwd: wt, timeoutMs: GIT_TIMEOUT });
    const trees = listed.stdout
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length))
      .filter((item) => item.includes(`/${name}/tree`));
    for (const item of trees) await exec("git", ["--git-dir", common, "worktree", "remove", "-f", "-f", item], { cwd: wt, timeoutMs: GIT_TIMEOUT });
  }
  await rm(wt, { recursive: true, force: true });
}

/**
 * Makes the temporary worktree at the commit, or says why it cannot be made. The submodules of the commit are made too, at the commit
 * of the job or at their own HEAD. Throws "Run canceled." when the run is stopped, after its folder is removed.
 */
export async function makeEarlyWorktree(input: EarlyWorktreeInput): Promise<EarlyWorktreeResult> {
  const { root, signal, exec, log } = input;
  const git: Git = async (cwd, ...args) => (await exec("git", args, { cwd, timeoutMs: GIT_TIMEOUT })).stdout.trim();
  const wt = path.join(input.patchDir, EARLY_DIR, `${NAME_PREFIX}${randomBytes(6).toString("hex")}`);
  const tree = path.join(wt, "tree");
  try {
    if (signal.aborted) throw new Error("Run canceled.");
    await mkdir(wt, { recursive: true });
    const top = await realpath(await git(root, "rev-parse", "--show-toplevel"));
    const commit = await git(root, "rev-parse", "--verify", `${input.commit ?? "HEAD"}^{commit}`);
    const prefix = await git(root, "rev-parse", "--show-prefix");
    const repos: RepoPlan[] = [];
    await planRepo(input, git, repos, top, tree, commit);
    const tops = repos.map((repo) => repo.top);
    // A flow's own repository may be a submodule of the job; one nested inside a repository of the tree is not in it.
    for (const repo of input.commitRepos) {
      const real = await realpath(repo);
      if (!tops.includes(real) && tops.some((item) => real.startsWith(`${item}${path.sep}`))) throw new Error(`luồng có commit ở repo lồng trong worktree của job (${repo})`);
    }
    const repoFile = path.join(wt, "repo");
    for (const repo of repos) await addTree(input, git, repo, repoFile);
    const dir = path.resolve(tree, prefix);
    for (const step of input.steps) {
      const program = step.argv[0]!;
      if (!(await input.programExists(program, path.join(dir, step.cwd)))) {
        throw new Error(`không có chương trình ${program} cho lệnh "${step.name}"`);
      }
    }
    if (signal.aborted) throw new Error("Run canceled.");
    return { tree: { dir, repoRoot: tree, commit, remove: () => removeEarlyWorktree(wt, exec) } };
  } catch (error) {
    await removeEarlyWorktree(wt, exec).catch((cleanError) => log("warn", `Không dọn được worktree tạm: ${String(cleanError)}`));
    if (signal.aborted) throw new Error("Run canceled.");
    return { reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Makes the temporary worktree for the early unit tests. Null, with a warning, when it cannot be made: the code is then not tested
 * early and no flow is blamed. Throws "Run canceled." when the run is stopped.
 */
export async function earlyWorktree(input: EarlyWorktreeInput): Promise<EarlyWorktree | null> {
  const made = await makeEarlyWorktree(input);
  if ("tree" in made) return made.tree;
  input.log("warn", `Không chạy được lượt test sớm, bỏ qua lượt này: ${made.reason}. Không luồng nào bị quy lỗi vì việc này.`);
  return null;
}

/**
 * Removes the temporary worktrees of one run, whatever state they are in. Only `early/wt-*` folders are touched.
 * Failures are reported, never thrown, so that one run's cleanup cannot stop another.
 */
export async function removeEarlyWorktrees(patchDir: string, exec: ExecFn, report: (message: string) => void): Promise<void> {
  const early = path.join(patchDir, EARLY_DIR);
  const entries = await readdir(early, { withFileTypes: true }).catch((): Dirent[] => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(NAME_PREFIX)) continue;
    await removeEarlyWorktree(path.join(early, entry.name), exec).catch((error) => {
      report(`Không dọn được worktree tạm ${entry.name}: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
}
