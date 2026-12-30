import { existsSync, mkdirSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultExec } from "../server/continuous-extras";
import { jobPatchDir } from "../server/flows/job";
import { programExists } from "../server/flows/workspace/command";
import { earlyWorktree, type EarlyWorktreeInput, makeEarlyWorktree, removeEarlyWorktrees } from "../server/flows/workspace/early-worktree";
import type { FlowCheckStep } from "../shared/flows";
import { jobEngine, waitUntil } from "./support/job-engine";

const exec = defaultExec;
const made: string[] = [];

afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ade-early-"));
  made.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): Promise<string> {
  return exec("git", args, { cwd, timeoutMs: 60_000 }).then(({ stdout }) => stdout.trim());
}

async function commitFiles(dir: string, files: Record<string, string>): Promise<string> {
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), text);
  }
  await git(dir, "add", "-A");
  await git(dir, "-c", "user.name=ADE", "-c", "user.email=ade@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "change");
  return git(dir, "rev-parse", "HEAD");
}

async function repo(files: Record<string, string>): Promise<string> {
  const dir = await tempDir();
  await git(dir, "init", "-q", "-b", "main");
  await commitFiles(dir, files);
  return dir;
}

const step: FlowCheckStep = { name: "unit", argv: ["vitest"], cwd: "", timeoutMinutes: 15 };

function make(root: string, patchDir: string, extra: Partial<EarlyWorktreeInput> = {}) {
  const logs: string[] = [];
  const options: EarlyWorktreeInput = {
    root,
    patchDir,
    steps: [step],
    commitRepos: [],
    signal: new AbortController().signal,
    exec,
    programExists: async () => true,
    log: (_level, message) => {
      logs.push(message);
    },
    ...extra,
  };
  return { options, logs };
}

async function entries(dir: string): Promise<string[]> {
  return (await readdir(dir).catch(() => [])).sort();
}

/** A job with one submodule `lib` at its first commit, which the job's commit pins. */
async function withSubmodule(): Promise<{ root: string; lib: string }> {
  const source = await repo({ "lib.txt": "lib-one", "package.json": "{}" });
  const root = await repo({ "a.txt": "a" });
  await git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "lib");
  await commitFiles(root, {});
  return { root, lib: path.join(root, "lib") };
}

/** A job whose submodules nest `depth` levels, each checked out: `sub`, then `sub/sub`, and so on. */
async function jobWithSubmodules(depth: number): Promise<string> {
  const dir = await repo({ "a.txt": "a" });
  if (depth === 0) return dir;
  const source = await jobWithSubmodules(depth - 1);
  await git(dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "sub");
  await git(dir, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive");
  await commitFiles(dir, {});
  return dir;
}

/** The commit and the state of a folder: what the job must keep. */
async function stateOf(dir: string): Promise<string> {
  return [await git(dir, "rev-parse", "HEAD"), await git(dir, "ls-files", "-s"), await git(dir, "status", "--porcelain")].join("\n");
}

describe("early worktree", () => {
  // R1
  it("tests the pinned commit and leaves the job's uncommitted code alone", async () => {
    const root = await repo({ "a.txt": "one" });
    const pinned = await git(root, "rev-parse", "HEAD");
    await commitFiles(root, { "a.txt": "two" });
    await writeFile(path.join(root, "a.txt"), "three");
    const patchDir = await tempDir();

    const pinnedTree = await earlyWorktree(make(root, patchDir, { commit: pinned }).options);
    const headTree = await earlyWorktree(make(root, patchDir).options);

    expect(pinnedTree?.commit).toBe(pinned);
    expect(await readFile(path.join(pinnedTree!.dir, "a.txt"), "utf8")).toBe("one");
    expect(headTree?.commit).not.toBe(pinned);
    expect(await readFile(path.join(headTree!.dir, "a.txt"), "utf8")).toBe("two");
    expect(await readFile(path.join(root, "a.txt"), "utf8")).toBe("three");
    await pinnedTree!.remove();
    await headTree!.remove();
  });

  // R1
  it("keeps the job folder's place under the repository (--show-prefix)", async () => {
    const root = await repo({ "sub/x.txt": "inside" });
    const patchDir = await tempDir();

    const tree = await earlyWorktree(make(path.join(root, "sub"), patchDir).options);

    expect(tree?.dir.endsWith(path.join("tree", "sub"))).toBe(true);
    expect(await readFile(path.join(tree!.dir, "x.txt"), "utf8")).toBe("inside");
    await tree!.remove();
  });

  // BUG-1 and R2: a commit with a submodule gets the submodule at the commit the job pins, or at its own HEAD without a commit
  it("makes the tree of a commit that holds a submodule, with the submodule at the pinned commit or at its own HEAD", async () => {
    const { root, lib } = await withSubmodule();
    const pinned = await git(root, "rev-parse", "HEAD");
    // The commit really holds a submodule entry (mode 160000) for `lib`: the case that must not be refused.
    const listing = await git(root, "ls-tree", "-r", "--full-tree", pinned);
    expect(listing).toMatch(/^160000 commit [0-9a-f]{40}\tlib$/m);
    const pinnedLibCommit = listing.match(/^160000 commit ([0-9a-f]{40})\tlib$/m)![1];
    const libHead = await commitFiles(lib, { "lib.txt": "lib-two" });
    const patchDir = await tempDir();

    const pinnedTree = await earlyWorktree(make(root, patchDir, { commit: pinned }).options);
    const headTree = await earlyWorktree(make(root, patchDir).options);

    expect(pinnedTree).not.toBeNull();
    expect(headTree).not.toBeNull();
    // A real worktree of the submodule, not an empty folder of the parent tree or a copy of its files: the folder is its own top
    // level, git lists it as a worktree of the submodule, and its HEAD is the commit the job pins, or the submodule's own HEAD.
    const pinnedLib = path.join(pinnedTree!.dir, "lib");
    const headLib = path.join(headTree!.dir, "lib");
    expect(await git(pinnedLib, "rev-parse", "--show-toplevel")).toBe(await realpath(pinnedLib));
    expect(await git(headLib, "rev-parse", "--show-toplevel")).toBe(await realpath(headLib));
    expect(await git(lib, "worktree", "list", "--porcelain")).toContain(`worktree ${await realpath(pinnedLib)}`);
    expect(await git(lib, "worktree", "list", "--porcelain")).toContain(`worktree ${await realpath(headLib)}`);
    expect(await git(pinnedLib, "rev-parse", "HEAD")).toBe(pinnedLibCommit);
    expect(await git(headLib, "rev-parse", "HEAD")).toBe(libHead);
    expect(await readFile(path.join(pinnedTree!.dir, "lib", "lib.txt"), "utf8")).toBe("lib-one");
    expect(await readFile(path.join(headTree!.dir, "lib", "lib.txt"), "utf8")).toBe("lib-two");
    await pinnedTree!.remove();
    await headTree!.remove();
  });

  // R1: a submodule folder as the job's folder
  it("makes the tree of a submodule folder at one of its commits and leaves the job and the submodule as they were", async () => {
    const { root, lib } = await withSubmodule();
    const first = await git(lib, "rev-parse", "HEAD");
    await commitFiles(lib, { "lib.txt": "lib-two" });
    const before = [await stateOf(root), await stateOf(lib)];

    const tree = await earlyWorktree(make(lib, await tempDir(), { commit: first }).options);

    expect(tree?.commit).toBe(first);
    expect(await readFile(path.join(tree!.dir, "lib.txt"), "utf8")).toBe("lib-one");
    expect([await stateOf(root), await stateOf(lib)]).toEqual(before);
    expect(await readFile(path.join(lib, "lib.txt"), "utf8")).toBe("lib-two");
    await tree!.remove();
  });

  // R2: a pinned commit the submodule does not have is named in the reason
  it("gives the reason when a submodule lacks the commit the job pins", async () => {
    const { root } = await withSubmodule();
    const missing = "1".repeat(40);
    await git(root, "update-index", "--cacheinfo", `160000,${missing},lib`);
    await git(root, "-c", "user.name=ADE", "-c", "user.email=ade@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "pin");
    const pinned = await git(root, "rev-parse", "HEAD");
    const patchDir = await tempDir();

    expect(await makeEarlyWorktree(make(root, patchDir, { commit: pinned }).options)).toEqual({ reason: `submodule lib thiếu commit ${missing}` });
    expect(await entries(path.join(patchDir, "early"))).toEqual([]);
  });

  // R2: a submodule without a checkout
  it("leaves the folder of a submodule without a checkout empty", async () => {
    const { root, lib } = await withSubmodule();
    await rm(lib, { recursive: true, force: true });
    await mkdir(lib);

    const tree = await earlyWorktree(make(root, await tempDir()).options);

    expect(tree).not.toBeNull();
    expect(await readdir(path.join(tree!.dir, "lib"))).toEqual([]);
    await tree!.remove();
  });

  // R3: node_modules of a submodule
  it("links a submodule's node_modules into its tree, as it does for the job's own packages", async () => {
    const { root, lib } = await withSubmodule();
    await mkdir(path.join(lib, "node_modules", "left"), { recursive: true });

    const tree = await earlyWorktree(make(root, await tempDir()).options);

    expect(tree).not.toBeNull();
    expect(await readlink(path.join(tree!.dir, "lib", "node_modules"))).toBe(path.join(await realpath(lib), "node_modules"));
    await tree!.remove();
  });

  // R3: a package of a submodule that points into the submodule
  it("refuses a package in a submodule's node_modules that points into the submodule outside node_modules", async () => {
    const { root, lib } = await withSubmodule();
    await mkdir(path.join(lib, "packages", "x"), { recursive: true });
    await mkdir(path.join(lib, "node_modules", "@scope"), { recursive: true });
    await symlink(path.join(lib, "packages", "x"), path.join(lib, "node_modules", "@scope", "x"));
    const patchDir = await tempDir();
    const { options, logs } = make(root, patchDir);

    expect(await earlyWorktree(options)).toBeNull();
    expect(logs.join("\n")).toContain("gói @scope/x trỏ vào worktree của job ngoài node_modules");
    expect(await entries(path.join(patchDir, "early"))).toEqual([]);
  });

  // R4: a commit repository inside a submodule is refused, one that is the submodule itself is not
  it("refuses a flow committed in a repository nested inside a submodule, and accepts one committed in the submodule itself", async () => {
    const { root, lib } = await withSubmodule();
    const nested = path.join(lib, "nested");
    await mkdir(nested, { recursive: true });
    await git(nested, "init", "-q", "-b", "main");
    await commitFiles(nested, { "n.txt": "n" });
    const refused = make(root, await tempDir(), { commitRepos: [nested] });

    expect(await earlyWorktree(refused.options)).toBeNull();
    expect(refused.logs.join("\n")).toContain(`repo lồng trong worktree của job (${nested})`);

    const own = await earlyWorktree(make(root, await tempDir(), { commitRepos: [lib] }).options);
    expect(own).not.toBeNull();
    await own!.remove();
  });

  // R5: a repository git cannot clean keeps its record and the error is reported
  it("keeps the record of a tree git cannot remove, reports it, and removes it on the next cleanup", async () => {
    const root = await repo({ "a.txt": "a" });
    const patchDir = await tempDir();
    const tree = await earlyWorktree(make(root, patchDir).options);
    expect(tree).not.toBeNull();
    const name = path.basename(path.dirname(tree!.repoRoot));
    const refusing: typeof exec = (program, args, options) => (args.includes("remove") ? Promise.reject(new Error("git refused")) : exec(program, args, options));
    const reports: string[] = [];

    await removeEarlyWorktrees(patchDir, refusing, (message) => reports.push(message));

    expect(reports).toEqual([`Không dọn được worktree tạm ${name}: git refused`]);
    expect(await entries(path.join(patchDir, "early"))).toEqual([name]);
    await removeEarlyWorktrees(patchDir, exec, () => {});
    expect(await entries(path.join(patchDir, "early"))).toEqual([]);
    expect(await git(root, "worktree", "list", "--porcelain")).not.toContain(await realpath(patchDir));
  });

  // R5: a tree that cannot be made leaves no tree behind, in the job or in its submodules
  it("removes the trees it added to the job and to its submodule when a step's program is missing", async () => {
    const { root, lib } = await withSubmodule();
    const patchDir = await tempDir();

    const made = await makeEarlyWorktree(make(root, patchDir, { programExists: async () => false }).options);

    expect(made).toEqual({ reason: 'không có chương trình vitest cho lệnh "unit"' });
    expect(await entries(path.join(patchDir, "early"))).toEqual([]);
    expect(await git(root, "worktree", "list", "--porcelain")).not.toContain(await realpath(patchDir));
    expect(await git(lib, "worktree", "list", "--porcelain")).not.toContain(await realpath(patchDir));
  });

  // R2: nested repository
  it("refuses when a flow committed in a repository nested inside the job's own", async () => {
    const root = await repo({ "a.txt": "a" });
    const nested = path.join(root, "nested");
    await mkdir(nested, { recursive: true });
    await git(nested, "init", "-q", "-b", "main");
    await commitFiles(nested, { "n.txt": "n" });
    const patchDir = await tempDir();
    const { options, logs } = make(root, patchDir, { commitRepos: [nested] });

    expect(await earlyWorktree(options)).toBeNull();
    expect(logs.join("\n")).toContain("repo lồng");
  });

  // R2: a repository outside the job's root
  it("makes the worktree when a flow committed in another repository outside the job's root", async () => {
    const root = await repo({ "a.txt": "a" });
    const elsewhere = await repo({ "e.txt": "e" });
    const patchDir = await tempDir();

    const tree = await earlyWorktree(make(root, patchDir, { commitRepos: [elsewhere] }).options);

    expect(tree).not.toBeNull();
    await tree!.remove();
  });

  // R2: program missing in the tree
  it("refuses when a step's program cannot be started from its folder in the tree", async () => {
    const root = await repo({ "a.txt": "a" });
    const patchDir = await tempDir();
    const seen: string[] = [];
    const { options, logs } = make(root, patchDir, {
      programExists: async (_program, cwd) => {
        seen.push(cwd);
        return false;
      },
    });

    expect(await earlyWorktree(options)).toBeNull();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.includes(`${path.sep}tree`)).toBe(true);
    expect(logs.join("\n")).toContain("không có chương trình vitest");
  });

  // R3: node_modules links
  it("links the job's node_modules beside each package.json and keeps a folder that is already there", async () => {
    const root = await repo({ "package.json": "{}", "pkg/package.json": "{}", "pkg/node_modules/keep.txt": "kept" });
    await mkdir(path.join(root, "node_modules", "left"), { recursive: true });
    await mkdir(path.join(root, "pkg", "node_modules"), { recursive: true });
    const patchDir = await tempDir();

    const tree = await earlyWorktree(make(root, patchDir).options);

    expect(tree).not.toBeNull();
    expect(await readlink(path.join(tree!.dir, "node_modules"))).toBe(path.join(await realpath(root), "node_modules"));
    expect((await lstat(path.join(tree!.dir, "pkg", "node_modules"))).isSymbolicLink()).toBe(false);
    expect(await readFile(path.join(tree!.dir, "pkg", "node_modules", "keep.txt"), "utf8")).toBe("kept");
    await tree!.remove();
  });

  // R3: a program in the linked node_modules is found only when it is really there
  it("finds a program in the linked node_modules and refuses one that is not there", async () => {
    const root = await repo({ "package.json": "{}" });
    const bin = path.join(root, "node_modules", ".bin", "tool");
    await mkdir(path.dirname(bin), { recursive: true });
    await writeFile(bin, "#!/bin/sh\n");
    await chmod(bin, 0o755);
    const found = await earlyWorktree(make(root, await tempDir(), { programExists, steps: [{ ...step, argv: ["node_modules/.bin/tool"] }] }).options);
    const missing = make(root, await tempDir(), { programExists, steps: [{ ...step, argv: ["node_modules/.bin/absent"] }] });

    expect(found).not.toBeNull();
    expect(await earlyWorktree(missing.options)).toBeNull();
    expect(missing.logs.join("\n")).toContain("không có chương trình node_modules/.bin/absent");
    await found!.remove();
  });

  // R3: a package that is the job's own
  it("refuses a package in node_modules (scoped or not) that points into the job outside node_modules", async () => {
    const root = await repo({ "package.json": "{}", "packages/lib/package.json": "{}" });
    await mkdir(path.join(root, "node_modules", "@scope"), { recursive: true });
    await symlink(path.join(root, "packages", "lib"), path.join(root, "node_modules", "@scope", "lib"));
    const patchDir = await tempDir();
    const { options, logs } = make(root, patchDir);

    expect(await earlyWorktree(options)).toBeNull();
    expect(logs.join("\n")).toContain("ngoài node_modules");
  });

  // R3: a link out of the job is fine
  it("accepts a node_modules link that leads outside the job", async () => {
    const root = await repo({ "package.json": "{}" });
    const outside = await tempDir();
    await mkdir(path.join(root, "node_modules"), { recursive: true });
    await symlink(outside, path.join(root, "node_modules", "outside"));
    const patchDir = await tempDir();

    const tree = await earlyWorktree(make(root, patchDir).options);

    expect(tree).not.toBeNull();
    await tree!.remove();
  });

  // C6: a commit that is not there
  it("logs a warning and skips the run when the commit cannot be resolved", async () => {
    const root = await repo({ "a.txt": "a" });
    const patchDir = await tempDir();
    const { options, logs } = make(root, patchDir, { commit: "0".repeat(40) });

    expect(await earlyWorktree(options)).toBeNull();
    expect(logs.join("\n")).toContain("bỏ qua lượt này");
    expect(await entries(path.join(patchDir, "early"))).toEqual([]);
  });

  // Cancel
  it("removes its folder and throws 'Run canceled.' when the run is already stopped", async () => {
    const root = await repo({ "a.txt": "a" });
    const patchDir = await tempDir();
    const controller = new AbortController();
    controller.abort();

    await expect(earlyWorktree(make(root, patchDir, { signal: controller.signal }).options)).rejects.toThrow("Run canceled.");
    expect(await entries(path.join(patchDir, "early"))).toEqual([]);
  });

  // R4: a folder git never registered
  it("removes a temporary folder that has only the repo file, without reporting it", async () => {
    const root = await repo({ "a.txt": "a" });
    const patchDir = await tempDir();
    const wt = path.join(patchDir, "early", "wt-unregistered");
    await mkdir(wt, { recursive: true });
    await writeFile(path.join(wt, "repo"), await git(root, "rev-parse", "--path-format=absolute", "--git-common-dir"));
    const reports: string[] = [];

    await removeEarlyWorktrees(patchDir, exec, (message) => reports.push(message));

    expect(await entries(path.join(patchDir, "early"))).toEqual([]);
    expect(reports).toEqual([]);
  });

  // R4: the folder is gone but git still has the worktree registered
  it("drops a registered worktree from git even when its folder is already gone", async () => {
    const root = await repo({ "a.txt": "a" });
    const patchDir = await tempDir();
    const tree = await earlyWorktree(make(root, patchDir).options);
    expect(tree).not.toBeNull();
    await rm(tree!.dir, { recursive: true, force: true });

    await tree!.remove();

    expect(await git(root, "worktree", "list", "--porcelain")).not.toContain(await realpath(patchDir));
    expect(await entries(path.join(patchDir, "early"))).toEqual([]);
  });

  // R4: calling again
  it("can be called again without a failure, and drops a made worktree from git", async () => {
    const root = await repo({ "a.txt": "a" });
    const patchDir = await tempDir();
    const tree = await earlyWorktree(make(root, patchDir).options);
    expect(tree).not.toBeNull();
    const reports: string[] = [];

    await removeEarlyWorktrees(patchDir, exec, (message) => reports.push(message));
    await removeEarlyWorktrees(patchDir, exec, (message) => reports.push(message));

    expect(reports).toEqual([]);
    expect(await entries(path.join(patchDir, "early"))).toEqual([]);
    expect(await git(root, "worktree", "list", "--porcelain")).not.toContain(await realpath(patchDir));
  });

  // FP-1: each run's cleanup removes its own folders and no other
  it("removes every own temporary folder of a run and no other folder (FP-1)", async () => {
    const names = ["wt-a", "wt-b", "notes", "tree-x"];
    for (let mask = 0; mask < 1 << names.length; mask += 1) {
      const patchDir = await tempDir();
      const sibling = await tempDir();
      const present = names.filter((_, index) => (mask & (1 << index)) !== 0);
      for (const name of present) await mkdir(path.join(patchDir, "early", name), { recursive: true });
      await mkdir(path.join(sibling, "early", "wt-other"), { recursive: true });

      await removeEarlyWorktrees(patchDir, exec, () => {});

      expect(await entries(path.join(patchDir, "early"))).toEqual(present.filter((name) => !name.startsWith("wt-")).sort());
      expect(await entries(path.join(sibling, "early"))).toEqual(["wt-other"]);
    }
  });

  // FP-1 on real worktrees: the job's and the person's worktrees stay
  it("leaves the job's worktree and the person's worktree alone when cleaning (FP-1)", async () => {
    const root = await repo({ "a.txt": "a" });
    const personal = path.join(await tempDir(), "personal");
    await git(root, "worktree", "add", "-q", "--detach", personal, "HEAD");
    const patchDir = await tempDir();
    const tree = await earlyWorktree(make(root, patchDir).options);
    expect(tree).not.toBeNull();

    await removeEarlyWorktrees(patchDir, exec, () => {});

    const listed = await git(root, "worktree", "list", "--porcelain");
    expect(listed).toContain(await realpath(personal));
    expect(listed).toContain(await realpath(root));
    expect(listed).not.toContain(await realpath(patchDir));
    expect(await readFile(path.join(personal, "a.txt"), "utf8")).toBe("a");
    expect(await readFile(path.join(root, "a.txt"), "utf8")).toBe("a");
  });

  // FP-1: after a clean removal no repository of the job keeps a tree of the run, at any depth of submodules
  it("leaves no repository with a tree of the run after a clean removal, at each depth of submodules (FP-1)", async () => {
    for (const depth of [0, 1, 2]) {
      const top = await jobWithSubmodules(depth);
      const repos = Array.from({ length: depth + 1 }, (_, level) => path.join(top, ...Array<string>(level).fill("sub")));
      const tree = await earlyWorktree(make(top, await tempDir()).options);
      expect(tree).not.toBeNull();
      const marker = `/${path.basename(path.dirname(tree!.repoRoot))}/tree`;
      for (const repoDir of repos) expect(await git(repoDir, "worktree", "list", "--porcelain")).toContain(marker);

      await tree!.remove();

      for (const repoDir of repos) expect(await git(repoDir, "worktree", "list", "--porcelain")).not.toContain(marker);
    }
  });
});

describe("temporary worktrees of a job in the engine (C7)", () => {
  const cases = [
    { label: "when the lifecycle of the run ends", when: "finish" },
    { label: "when a run is canceled outside its lifecycle", when: "cancel" },
    { label: "when the engine starts again", when: "start" },
  ] as const;

  it.each(cases)("removes the run's temporary worktrees $label", async ({ when }) => {
    const planted = (runId: string) => path.join(jobPatchDir(path.join(job.dir, "flow-cache"), runId), "early", "wt-planted");
    const job = await jobEngine({
      flows: [
        { id: "L1", title: "Question 1" },
        { id: "L2", title: "Question 2" },
      ],
      onCommand: ([program]) => {
        if (program !== "final-tests") return undefined;
        // The run fails here: its patches stay, so only the early cleanup can remove the planted folder.
        mkdirSync(planted(job.store.listRuns()[0]!.id), { recursive: true });
        throw new Error("no such program");
      },
    });
    try {
      const id = await job.start();
      expect((await job.settled(id)).status).toBe("failed");
      const folder = planted(id);
      // The lifecycle's own cleanup removes the folder; once it has, the lifecycle is over.
      await waitUntil(() => (existsSync(folder) ? null : true), "the lifecycle to remove the worktree");
      if (when === "finish") return;

      mkdirSync(folder, { recursive: true });
      if (when === "cancel") {
        job.engine.cancelRun(id);
        await waitUntil(() => (existsSync(folder) ? null : true), "the cancel to remove the worktree");
        return;
      }
      await job.engine.start();
      expect(existsSync(folder)).toBe(false);
    } finally {
      await job.close();
    }
  });
});
