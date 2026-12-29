/** Temporary worktrees for the early unit tests (C2, C6, C7): the commit the passed flows are on, apart from the job's worktree. */
import { randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import { cp, lstat, mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { FlowCheckStep } from "../../../shared/flows";
import type { ExecFn } from "../../continuous-extras";

const GIT_TIMEOUT = 60_000;
const EARLY_DIR = "early";
const NAME_PREFIX = "wt-";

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

/**
 * Removes one temporary worktree: its folder goes, then git forgets it, even when the folder is already gone.
 * Symlinks are removed, never followed.
 */
export async function removeEarlyWorktree(wt: string, exec: ExecFn): Promise<void> {
  const tree = path.join(wt, "tree");
  const common = await readFile(path.join(wt, "repo"), "utf8").then((text) => text.trim(), () => "");
  await rm(tree, { recursive: true, force: true });
  if (common) {
    await exec("git", ["--git-dir", common, "worktree", "remove", "-f", "-f", tree], { cwd: wt, timeoutMs: GIT_TIMEOUT }).catch(() => {});
  }
  await rm(wt, { recursive: true, force: true });
}

/**
 * Makes the temporary worktree at the commit, or says why it cannot be made. Throws "Run canceled." when the run is stopped,
 * after its folder is removed.
 */
export async function makeEarlyWorktree(input: EarlyWorktreeInput): Promise<EarlyWorktreeResult> {
  const { root, signal, exec, log } = input;
  const git = async (cwd: string, ...args: string[]): Promise<string> => (await exec("git", args, { cwd, timeoutMs: GIT_TIMEOUT })).stdout.trim();
  const wt = path.join(input.patchDir, EARLY_DIR, `${NAME_PREFIX}${randomBytes(6).toString("hex")}`);
  const tree = path.join(wt, "tree");
  try {
    if (signal.aborted) throw new Error("Run canceled.");
    await mkdir(wt, { recursive: true });
    const top = await realpath(await git(root, "rev-parse", "--show-toplevel"));
    const commit = await git(root, "rev-parse", "--verify", `${input.commit ?? "HEAD"}^{commit}`);
    const prefix = await git(root, "rev-parse", "--show-prefix");
    for (const repo of input.commitRepos) {
      const real = await realpath(repo);
      if (real !== top && real.startsWith(`${top}${path.sep}`)) throw new Error(`luồng có commit ở repo lồng trong worktree của job (${repo})`);
    }
    const listing = (await git(root, "ls-tree", "-r", "--full-tree", commit)).split("\n");
    if (listing.some((line) => line.startsWith("160000 "))) throw new Error("commit có submodule");
    const packages = listing
      .map((line) => line.slice(line.indexOf("\t") + 1))
      .filter((file) => path.posix.basename(file) === "package.json")
      .map((file) => path.posix.dirname(file));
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
    await writeFile(path.join(wt, "repo"), await git(root, "rev-parse", "--path-format=absolute", "--git-common-dir"));
    await git(root, "-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", tree, commit);
    for (const pkg of packages) {
      const from = path.join(top, pkg, "node_modules");
      const to = path.join(tree, pkg, "node_modules");
      if ((await exists(from)) && !(await exists(to))) await (input.ownPackages ? linkPackages(from, to, exec) : symlink(from, to, "dir"));
      for (const name of input.ownPackages ? GENERATED : []) {
        const generated = path.join(top, pkg, name);
        const copy = path.join(tree, pkg, name);
        if ((await exists(generated)) && !(await exists(copy))) await cp(generated, copy, { recursive: true });
      }
    }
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
