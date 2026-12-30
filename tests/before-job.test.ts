import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultExec } from "../server/continuous-extras";
import { finalGateSummary } from "../server/flows/job";
import { failuresIn, splitOld } from "../server/flows/whole-job/before-job";
import { makeEarlyWorktree } from "../server/flows/workspace/early-worktree";
import type { FlowCheckStep } from "../shared/flows";
import { block } from "./support/fake-job";
import { bad, OK, world } from "./support/flow-world";

const keys = (output: string): string[] => failuresIn(output).map(({ key }) => key);
const split = (now: string, before: string) => {
  const { old, fresh } = splitOld(failuresIn(now), keys(before));
  return { old: old.map(({ line }) => line), fresh: fresh.map(({ line }) => line) };
};

describe("the failures an output names", () => {
  it("takes the failed tests of Vitest, not the noise of tests that pass", () => {
    const output = [
      "DOMException: Failed to fetch, Error in a test that passes",
      "   × dialog > sends the template 201ms",
      " FAIL  tests/dialog.spec.ts > dialog > sends the template",
      "AssertionError: expected 1 to be 2",
      " Test Files  1 failed | 181 passed (182)",
    ].join("\n");
    expect(keys(output)).toEqual(["FAIL tests/dialog.spec.ts > dialog > sends the template"]);
  });

  it("takes the failed tests of Surefire without their durations and sums", () => {
    const run = (time: string, count: number) =>
      [`[ERROR] Tests run: ${count}, Failures: 1, Errors: 0 <<< FAILURE! -- in a.FooTest`, `[ERROR] a.FooTest.row(int)[2] -- Time elapsed: ${time} s <<< FAILURE!`].join("\n");
    expect(split(run("0.012", 9), run("1.4", 7)).fresh).toEqual([]);
  });

  it("keeps numbers in the name of a test apart", () => {
    expect(split("FAIL a.spec.ts > row 64", "FAIL a.spec.ts > row 63").fresh).toEqual(["FAIL a.spec.ts > row 64"]);
    expect(split("FAIL a.spec.ts > waits 5s (64)", "FAIL a.spec.ts > waits 9s (63)").old).toEqual([]);
  });

  it("knows the file of a problem ESLint reports, and counts the same problem twice", () => {
    const before = "/src/a.vue\n  3:1  error  Unexpected any  no-any\n\n✖ 1 problem (1 error, 0 warnings)";
    expect(split("/src/a.vue\n  9:1  error  Unexpected any  no-any\n\n✖ 1 problem (1 error, 0 warnings)", before).fresh).toEqual([]);
    expect(split("/src/b.vue\n  3:1  error  Unexpected any  no-any", before).fresh).toEqual(["/src/b.vue:3:1  error  Unexpected any  no-any"]);
    expect(split("/src/a.vue\n  3:1  error  Unexpected any  no-any\n  8:1  error  Unexpected any  no-any", before).fresh).toHaveLength(1);
  });

  it("does not hide a command that broke off behind an old red test", () => {
    const old = "FAIL a.spec.ts > one";
    expect(split(`${old}\nError: Worker exited unexpectedly`, old).fresh).toEqual(["Error: Worker exited unexpectedly"]);
    expect(split(`${old}\nsrc/a.ts(3,1): error TS2304: x`, `${old}\nsrc/a.ts(9,4): error TS2304: x`).fresh).toEqual([]);
  });
});

describe("the final tests of a job on code that was red before", () => {
  const OLD = "FAIL old.test.ts > was red";
  const NEW = "FAIL new.test.ts > broke";

  /** `unit` prints `now()` on the code of the job and `before` on the code before it. */
  function scene(now: () => string, before: string | null, repoTop: string | null = "/work") {
    const w = world([{ id: "L1" }]);
    const command = w.deps.command;
    const trees: { commit: string; repo: string | undefined }[] = [];
    const logs: string[] = [];
    w.deps.log = (_level, message) => void logs.push(message);
    w.deps.command = async (argv, options) => {
      if (argv[0] === "git") {
        if (argv.includes("--show-toplevel")) return repoTop === null ? bad("fatal: not a git repository") : { ...OK, output: repoTop };
        return { ...OK, output: argv[1] === "merge-base" ? "first" : "start" };
      }
      if (options.cwd === "/old") return before ? bad(before) : OK;
      return command(argv, options);
    };
    w.deps.oldTree = async (_steps, _signal, commit, repo) => {
      trees.push({ commit, repo });
      return { tree: { dir: "/old", repoRoot: "/old", commit, remove: async () => {} } };
    };
    w.command.run = (argv) => {
      const output = argv[0] === "unit" ? now() : "";
      return output ? bad(output) : OK;
    };
    return { w, trees, logs };
  }

  it("passes when every failure was there before, without asking an agent", async () => {
    const { w, trees } = scene(() => OLD, OLD);
    await w.start();
    expect(w.count("reviewer:job")).toBe(0);
    expect(w.count("proposer:L1")).toBe(1);
    expect(trees).toEqual([{ commit: "start", repo: "/work" }]);
    expect(w.board.final).toMatchObject({ status: "passed", round: 1, open: [], steps: [{ name: "unit", status: "passed", old: [OLD] }, { name: "e2e", status: "passed" }] });
    expect(finalGateSummary(w.run)).toContain(`## Lỗi có từ trước job, đã bỏ qua\n- unit: ${OLD}`);
  });

  it("sends a flow back for the new failure only, and runs the old code once", async () => {
    let fixed = false;
    const { w, trees } = scene(() => (fixed ? OLD : `${OLD}\n${NEW}`), OLD);
    const prompts: string[] = [];
    w.reply.reviewer = (_turn, prompt) => {
      prompts.push(prompt);
      fixed = true;
      return block("ade_assign", { flows: [{ id: "L1", reason: "breaks", evidence: NEW, root: true }], open: [] });
    };
    await w.start();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(`leave them out, also where the log below shows them. New since the job:\n${NEW}`);
    expect(trees).toHaveLength(1);
    expect(w.count("proposer:L1")).toBe(2);
    expect(w.board.final).toMatchObject({ status: "passed", round: 2 });
  });

  it("counts a failure the code before the job does not have", async () => {
    const { w } = scene(() => NEW, null);
    await w.start();
    expect(w.count("reviewer:job")).toBe(1);
    expect(w.board.final).toMatchObject({ status: "failed", open: ["nobody"] });
  });

  it("counts every failure when the old code cannot run", async () => {
    const { w, logs } = scene(() => OLD, OLD);
    w.deps.oldTree = async () => ({ reason: "commit có submodule" });
    await w.start();
    expect(w.count("reviewer:job")).toBe(1);
    expect(w.board.final).toMatchObject({ status: "failed" });
    expect(logs.some((line) => line.includes("commit có submodule") && line.includes("Mọi lỗi đều được tính"))).toBe(true);
  });

  it.each([null, ""])("counts every failure when git gives no repository for the folder (%s)", async (repoTop) => {
    const { w, trees, logs } = scene(() => OLD, OLD, repoTop);
    await w.start();
    expect(trees).toEqual([]);
    expect(logs.some((line) => line.includes("không tìm được commit trước job") && line.includes("Mọi lỗi đều được tính"))).toBe(true);
    expect(w.count("reviewer:job")).toBe(1);
    expect(w.board.final).toMatchObject({ status: "failed" });
  });

  it("judges the old code in the repository of the folder, which is a submodule of the job here", async () => {
    const { w, trees } = scene(() => OLD, OLD, "/work/lib");
    await w.start();
    expect(trees).toEqual([{ commit: "start", repo: "/work/lib" }]);
    expect(w.board.final).toMatchObject({ status: "passed", steps: [{ name: "unit", status: "passed", old: [OLD] }, { name: "e2e", status: "passed" }] });
  });
});

describe("the tree of the code before the job", () => {
  const made: string[] = [];
  afterEach(async () => {
    await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("has packages of its own as hard links, without their caches, and what the framework generated", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "ade-before-"));
    made.push(base);
    const root = path.join(base, "repo");
    const put = async (file: string, text: string) => {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), text);
    };
    const git = (...args: string[]) => defaultExec("git", args, { cwd: root, timeoutMs: 60_000 });
    await put("package.json", "{}");
    await put(".gitignore", "node_modules\n.nuxt\n");
    await git("init", "-q");
    await git("add", "-A");
    await git("-c", "user.name=ADE", "-c", "user.email=ade@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "start");
    await put("node_modules/tool/index.js", "tool");
    await put("node_modules/.cache/x", "cache");
    await put(".nuxt/tsconfig.json", "{}");
    await mkdir(path.join(root, "node_modules/.bin"));
    await symlink("../tool/index.js", path.join(root, "node_modules/.bin/tool"));
    const step: FlowCheckStep = { name: "unit", argv: ["vitest"], cwd: "", timeoutMinutes: 15 };
    const result = await makeEarlyWorktree({
      root, patchDir: path.join(base, "patches"), steps: [step], commitRepos: [], ownPackages: true,
      signal: new AbortController().signal, exec: defaultExec, programExists: async () => true, log: () => {},
    });
    if (!("tree" in result)) throw new Error(result.reason);
    const { dir, remove } = result.tree;
    expect((await readdir(path.join(dir, "node_modules"))).sort()).toEqual([".bin", "tool"]);
    expect((await stat(path.join(dir, "node_modules/tool/index.js"))).ino).toBe((await stat(path.join(root, "node_modules/tool/index.js"))).ino);
    await writeFile(path.join(dir, ".nuxt/tsconfig.json"), "changed");
    expect(await readFile(path.join(root, ".nuxt/tsconfig.json"), "utf8")).toBe("{}");
    await remove();
    expect(await readFile(path.join(root, "node_modules/tool/index.js"), "utf8")).toBe("tool");
    expect(await readFile(path.join(root, "node_modules/.cache/x"), "utf8")).toBe("cache");
  });
});
