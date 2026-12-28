/** The code before a fix: a bug's test runs on it; green on that code keeps the flow from passing (REQ-1, L3). */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { FlowBug, FlowContract } from "../shared/flows";
import { checkTests } from "../server/flows/checks";
import { sendBack } from "../server/flows/context";
import { createContext } from "../server/flows/runner";
import { redLogOf } from "../server/flows/old-code";
import { baselineOf } from "../server/flows/workspace/judge";
import { testDigestOf, testFilesOf } from "../server/flows/workspace/old-tree";
import { testReviewReply } from "./support/fake-job";
import { bad, OK, world } from "./support/flow-world";

const HEAD = "a1b2c3d4e5f6";
const TEST = "tests/L1.test.ts";
const BODY = "test body v1";
const AT = "2026-01-01T00:00:00Z";
const FILES = ["src/L1.ts", TEST];
const OUTPUT = {
  red: "FAIL tests/L1.test.ts > rule\nAssertionError: expected 1 to be 2",
  green: "Tests 1 passed",
  unknown: "SyntaxError: unexpected token",
};
const RUN = { red: { ...OK, ok: false, output: OUTPUT.red }, green: OK, unknown: { ...OK, ok: false, output: OUTPUT.unknown } };

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const contractOf = (tests: FlowContract["tests"], files: string[] = FILES): FlowContract => ({
  answer: "answer",
  inputs: [],
  outputs: [],
  errors: [],
  rules: [{ id: "R1", text: "rule" }],
  files,
  reuse: [],
  tests,
  untestedBugs: [],
});

const bugOf = (id: string, extra: Partial<FlowBug> = {}): FlowBug => ({
  id,
  at: AT,
  text: "wrong comparison",
  key: `key-${id}`,
  tests: [],
  oldCode: { commit: HEAD, patches: [] },
  ...extra,
});

const gitHead = (argv: readonly string[]) => (argv[0] === "git" && argv[1] === "rev-parse" ? { ...OK, output: `${HEAD}\n` } : undefined);

/** The digest that the job's test files have now, as the flow's bugs see them. */
const digestOfJob = async (job: string) => testDigestOf(job, await testFilesOf(job, FILES));

/**
 * A checking flow on a job whose test file says `BODY`. The old code is the tree `repo`, and the tests run in `runDir`,
 * a folder inside it, as the early runs do when the repository is not the folder of the flow.
 */
async function setup(options: { bugs?: FlowBug[]; contract?: FlowContract; commits?: boolean } = {}) {
  const job = await mkdtemp(path.join(os.tmpdir(), "old-job-"));
  const repo = await mkdtemp(path.join(os.tmpdir(), "old-repo-"));
  dirs.push(job, repo);
  const runDir = path.join(repo, "run");
  await mkdir(path.join(job, "tests"), { recursive: true });
  await writeFile(path.join(job, TEST), BODY);
  const w = world([{ id: "L1" }]);
  const flow = w.flow("L1");
  flow.contract = options.contract ?? contractOf([{ selector: TEST, covers: ["R1", "BUG-1"] }]);
  flow.phase = "checking";
  flow.holdsFiles = true;
  flow.bugs = options.bugs ?? [bugOf("BUG-1")];
  if (options.commits) flow.commits = [{ cwd: job, sha: "f00ba4" }];
  const removed: string[] = [];
  w.deps.directory = async () => job;
  w.deps.oldTree = async (_steps, _signal, commit) => ({
    tree: { dir: runDir, repoRoot: repo, commit, remove: async () => void removed.push(commit) },
  });
  w.command.run = (argv) => gitHead(argv) ?? OK;
  const ctx = createContext(w.deps, { signal: new AbortController().signal, formal: false, formalDir: "formal", maxAgents: 4 });
  return { w, ctx, flow, job, repo, runDir, removed };
}

/** Every test run answers `outcome`; the Critic accepts the tests, or names BUG-1 as weak. `probe` runs at each test run. */
function answer(w: ReturnType<typeof world>, outcome: keyof typeof RUN, criticNamesBug: boolean, probe: () => void = () => {}) {
  w.command.run = (argv) => {
    if (argv[0] === "vitest") {
      probe();
      return RUN[outcome];
    }
    return gitHead(argv) ?? OK;
  };
  w.reply["test-review"] = (_turn, prompt) => testReviewReply(prompt, criticNamesBug ? ["BUG-1"] : []);
}

const runs = (w: ReturnType<typeof world>) => w.events.filter((event) => event.startsWith("vitest")).length;

describe("the code before a fix", () => {
  test("a bug seen again takes the code of this time and drops the red log and the reading of the old one", async () => {
    const { w, ctx, flow } = await setup({ bugs: [] });
    await sendBack(ctx, "L1", "the test fails", { why: "Test contract lỗi", bug: "wrong comparison", failure: ["f"] });
    expect(flow.bugs).toHaveLength(1);
    expect(flow.bugs[0]!.oldCode).toEqual({ commit: HEAD, patches: [expect.stringContaining("/patches/")] });
    const firstPatch = flow.bugs[0]!.oldCode!.patches[0];
    flow.bugs[0]!.oldRun = { result: "green", from: "run", key: "old", at: AT };
    flow.bugs[0]!.redLog = { tests: ["old"], text: "old log", at: AT };
    const red = { tests: [`${TEST} x`], text: "new log", at: AT };
    const NEW_HEAD = "9f8e7d6c5b4a";
    w.command.run = (argv) => (argv[0] === "git" && argv[1] === "rev-parse" ? { ...OK, output: `${NEW_HEAD}\n` } : OK);
    flow.holdsFiles = true;
    await sendBack(ctx, "L1", "the test fails", { why: "Test contract lỗi", bug: "wrong comparison", failure: ["f"], red });
    expect(flow.bugs).toHaveLength(1);
    expect(flow.bugs[0]!.oldRun).toBeUndefined();
    expect(flow.bugs[0]!.redLog).toEqual(red);
    expect(flow.bugs[0]!.oldCode!.commit).toBe(NEW_HEAD);
    expect(flow.bugs[0]!.oldCode!.patches).toHaveLength(1);
    expect(flow.bugs[0]!.oldCode!.patches[0]).not.toBe(firstPatch);
  });

  test.each(["red", "green", "unknown"] as const)(
    "a test that is %s on the old code: only green keeps the flow from passing, and no bug is added",
    async (outcome) => {
      for (const criticNamesBug of [false, true]) {
        const { w, ctx, flow } = await setup();
        answer(w, outcome, criticNamesBug);
        await checkTests(ctx, "L1");
        const blocked = outcome === "green" || criticNamesBug;
        expect(flow.bugs[0]!.oldRun?.result).toBe(outcome);
        expect(flow.bugs).toHaveLength(1);
        // One bug, one entry, however many times the Critic and the run name it.
        expect(flow.weakTests.filter(({ id }) => id === "BUG-1")).toHaveLength(outcome === "green" || criticNamesBug ? 1 : 0);
        expect(flow.phase === "passed").toBe(!blocked);
        expect(w.events.some((event) => event.startsWith("commit"))).toBe(!blocked);
      }
    },
  );

  test("a red log of the same test on the same code is used, and the tests do not run again", async () => {
    const { w, ctx, flow, job } = await setup();
    flow.bugs[0]!.redLog = { tests: [`${TEST} ${await digestOfJob(job)}`], text: "log", at: AT };
    await checkTests(ctx, "L1");
    expect(flow.bugs[0]!.oldRun).toMatchObject({ result: "red", from: "log" });
    expect(runs(w)).toBe(0);
  });

  test("a red log of a test file that has changed since is not used", async () => {
    const { w, ctx, flow, job } = await setup();
    flow.bugs[0]!.redLog = { tests: [`${TEST} ${await digestOfJob(job)}`], text: "log", at: AT };
    await writeFile(path.join(job, TEST), "test body v2");
    answer(w, "red", false);
    await checkTests(ctx, "L1");
    expect(flow.bugs[0]!.oldRun).toMatchObject({ result: "red", from: "run" });
    expect(runs(w)).toBe(1);
  });

  test("a green test with a dotted selector runs again only when its test file changes", async () => {
    const { w, ctx, flow, job } = await setup({ contract: contractOf([{ selector: "com.acme.FooTest#bar", covers: ["R1", "BUG-1"] }]) });
    answer(w, "green", false);
    await checkTests(ctx, "L1");
    expect(flow.bugs[0]!.oldRun).toMatchObject({ result: "green", from: "run" });
    expect(runs(w)).toBe(1);

    flow.phase = "checking";
    await checkTests(ctx, "L1");
    expect(runs(w)).toBe(1);

    flow.phase = "checking";
    await writeFile(path.join(job, TEST), "test body v2");
    await checkTests(ctx, "L1");
    expect(runs(w)).toBe(2);
    expect(flow.bugs[0]!.oldRun).toMatchObject({ result: "green", from: "run" });
  });

  test("a cause gets HEAD while its flow has no commit yet, and gets no code once the flow has one", async () => {
    const { w, ctx, flow } = await setup({ bugs: [bugOf("BUG-1", { key: "cause", oldCode: undefined })] });
    answer(w, "unknown", false);
    await checkTests(ctx, "L1");
    expect(flow.bugs[0]!.oldCode).toEqual({ commit: HEAD, patches: [] });

    const committed = await setup({ bugs: [bugOf("BUG-1", { key: "cause", oldCode: undefined })], commits: true });
    answer(committed.w, "red", false);
    await checkTests(committed.ctx, "L1");
    expect(committed.flow.bugs[0]!.oldCode).toBeUndefined();
    expect(committed.flow.bugs[0]!.oldRun).toMatchObject({ result: "unknown", reason: expect.stringContaining("không có bản code cũ") });
  });

  test("a cause keeps the code it was given when HEAD has moved since", async () => {
    const { w, ctx, flow, removed } = await setup({ bugs: [bugOf("BUG-1", { key: "cause", oldCode: { commit: "0a1b2c3", patches: [] } })] });
    answer(w, "red", false);
    await checkTests(ctx, "L1");
    expect(flow.bugs[0]!.oldCode).toEqual({ commit: "0a1b2c3", patches: [] });
    expect(removed).toEqual(["0a1b2c3"]);
  });

  test("the test files go into the folder the tests run in, not the repository, and only the contract's files are touched", async () => {
    const { w, ctx, job, repo, runDir, removed } = await setup({
      contract: contractOf([{ selector: TEST, covers: ["R1", "BUG-1"] }], [...FILES, "tests/gone.test.ts"]),
    });
    await mkdir(path.join(runDir, "tests"), { recursive: true });
    await writeFile(path.join(runDir, "tests/gone.test.ts"), "stale");
    await writeFile(path.join(runDir, "tests/other.test.ts"), "keep");
    await mkdir(path.join(job, "src"), { recursive: true });
    await writeFile(path.join(job, "src/L1.ts"), "fixed");
    await mkdir(path.join(runDir, "src"), { recursive: true });
    await writeFile(path.join(runDir, "src/L1.ts"), "old");
    const seen: { gone: boolean; test: string; other: string; atRepo: boolean; code: string }[] = [];
    answer(w, "red", false, () =>
      seen.push({
        gone: existsSync(path.join(runDir, "tests/gone.test.ts")),
        test: readFileSync(path.join(runDir, TEST), "utf8"),
        other: readFileSync(path.join(runDir, "tests/other.test.ts"), "utf8"),
        atRepo: existsSync(path.join(repo, TEST)),
        code: readFileSync(path.join(runDir, "src/L1.ts"), "utf8"),
      }),
    );
    await checkTests(ctx, "L1");
    expect(seen).toEqual([{ gone: false, test: BODY, other: "keep", atRepo: false, code: "old" }]);
    expect(readFileSync(path.join(job, TEST), "utf8")).toBe(BODY);
    expect(removed).toEqual([HEAD]);
  });

  test("the test files of a pattern skip node_modules and never follow a link", async () => {
    const { w, ctx, job, runDir } = await setup({ contract: contractOf([{ selector: TEST, covers: ["R1", "BUG-1"] }], ["src/L1.ts", "tests/**"]) });
    await mkdir(path.join(job, "tests/node_modules"), { recursive: true });
    await writeFile(path.join(job, "tests/node_modules/pkg.test.ts"), "pkg");
    await symlink(path.join(job, TEST), path.join(job, "tests/link.test.ts"));
    const seen: boolean[][] = [];
    answer(w, "red", false, () =>
      seen.push([
        existsSync(path.join(runDir, "tests/node_modules/pkg.test.ts")),
        existsSync(path.join(runDir, "tests/link.test.ts")),
        existsSync(path.join(runDir, TEST)),
      ]),
    );
    await checkTests(ctx, "L1");
    expect(seen).toEqual([[false, false, true]]);
  });

  test("a bug without a test of its own is not run, and no run goes with empty selectors", async () => {
    const contract = contractOf([{ selector: TEST, covers: ["R1"] }]);
    contract.untestedBugs = [{ id: "BUG-1", reason: "no unit test can see it" }];
    const { w, ctx, flow } = await setup({ contract });
    answer(w, "red", false);
    await checkTests(ctx, "L1");
    expect(flow.bugs[0]!.oldRun).toBeUndefined();
    expect(runs(w)).toBe(0);
  });

  test("a tree that cannot be made says why, and a build that fails on the old code is unknown, not red", async () => {
    const noTree = await setup();
    noTree.w.deps.oldTree = async () => ({ reason: "commit có submodule" });
    answer(noTree.w, "red", false);
    await checkTests(noTree.ctx, "L1");
    expect(noTree.flow.bugs[0]!.oldRun).toMatchObject({ result: "unknown", reason: expect.stringContaining("commit có submodule") });
    expect(noTree.flow.bugs[0]!.oldRun).not.toMatchObject({ reason: expect.stringContaining("lượt test sớm") });

    const build = await setup();
    answer(build.w, "red", false);
    const run = build.w.command.run;
    build.w.command.run = (argv) => (argv[0] === "tsc" ? bad("error TS2305: no such export") : run(argv));
    await checkTests(build.ctx, "L1");
    expect(build.flow.bugs[0]!.oldRun).toMatchObject({ result: "unknown", reason: expect.stringContaining("build lỗi trên code cũ") });
    expect(runs(build.w)).toBe(0);
    expect(build.removed).toEqual([HEAD]);
  });

  test("two bugs sent back in turn keep the patches of their own code, even with a full history", async () => {
    const { ctx, flow } = await setup({ bugs: [] });
    flow.history = Array.from({ length: 40 }, (_, index) => ({ at: AT, text: `event ${index}` }));
    await sendBack(ctx, "L1", "the test fails", { why: "Test contract lỗi", bug: "first wrong", failure: ["f"] });
    flow.holdsFiles = true;
    await sendBack(ctx, "L1", "the test fails", { why: "Test contract lỗi", bug: "second wrong", failure: ["g"] });
    expect(flow.bugs).toHaveLength(2);
    const [first, second] = flow.bugs;
    expect(first!.oldCode!.patches).toHaveLength(1);
    expect(second!.oldCode!.patches).toHaveLength(1);
    expect(second!.oldCode!.patches[0]).not.toBe(first!.oldCode!.patches[0]);
  });

  test("a bug whose code cannot be put aside keeps no code before the fix", async () => {
    const { w, ctx, flow, job } = await setup({ bugs: [] });
    await sendBack(ctx, "L1", "the test fails", { why: "Test contract lỗi", bug: "wrong comparison", failure: ["f"] });
    expect(flow.bugs[0]!.oldCode).toBeDefined();
    const checkpoints = await w.deps.checkpoints(job);
    w.deps.checkpoints = async () => ({
      ...checkpoints!,
      putAside: async () => {
        throw new Error("disk full");
      },
    });
    flow.holdsFiles = true;
    await sendBack(ctx, "L1", "the test fails", { why: "Test contract lỗi", bug: "wrong comparison", failure: ["f"] });
    expect(flow.bugs).toHaveLength(1);
    expect(flow.bugs[0]!.oldCode).toBeUndefined();
  });

  test("the red log keeps only the selectors its run shows red, with the digest of the test files, and a run reuses it", async () => {
    const contract = contractOf([
      { selector: `${TEST}#reds`, covers: ["R1", "BUG-1"] },
      { selector: `${TEST}#greens`, covers: ["R1", "BUG-2"] },
    ]);
    const { w, ctx, flow, job } = await setup({ contract, bugs: [bugOf("BUG-1"), bugOf("BUG-2")] });
    const log = await redLogOf(ctx, job, flow, { output: `FAIL ${TEST} > reds\nAssertionError: expected 1 to be 2` });
    expect(log?.tests).toEqual([`${TEST}#reds ${await digestOfJob(job)}`]);

    flow.bugs[0]!.redLog = log;
    answer(w, "green", false);
    await checkTests(ctx, "L1");
    expect(flow.bugs[0]!.oldRun).toMatchObject({ result: "red", from: "log" });
    expect(w.events.filter((event) => event.startsWith("vitest"))).toEqual([`vitest ${TEST}#greens`]);
  });

  test("a flow without a test file keeps no red log and no reading, so its bug is unknown", async () => {
    const contract = contractOf([{ selector: TEST, covers: ["R1", "BUG-1"] }], ["src/L1.ts"]);
    const { w, ctx, flow, job } = await setup({
      contract,
      bugs: [bugOf("BUG-1", { redLog: { tests: [`${TEST} x`], text: "log", at: AT }, oldRun: { result: "green", from: "run", key: "k", at: AT } })],
    });
    await mkdir(path.join(job, "src"), { recursive: true });
    await writeFile(path.join(job, "src/L1.ts"), "fixed");
    answer(w, "red", false);
    await checkTests(ctx, "L1");
    expect(flow.bugs[0]!.oldRun).toMatchObject({ result: "unknown" });
    expect(runs(w)).toBe(0);
  });

  test("the patches of the old code are applied at the root of the old tree before the tests run", async () => {
    const { w, ctx, flow, repo } = await setup({ bugs: [bugOf("BUG-1", { oldCode: { commit: HEAD, patches: ["/patches/p1.patch"] } })] });
    const calls: string[] = [];
    const command = w.deps.command;
    w.deps.command = (argv, options) => {
      calls.push(`${options.cwd} ${argv.join(" ")}`);
      return command(argv, options);
    };
    answer(w, "red", false);
    await checkTests(ctx, "L1");
    const apply = calls.indexOf(`${repo} git apply --whitespace=nowarn /patches/p1.patch`);
    const vitest = calls.findIndex((call) => call.includes(" vitest "));
    expect(apply).toBeGreaterThanOrEqual(0);
    expect(apply).toBeLessThan(vitest);
    expect(flow.bugs[0]!.oldRun).toMatchObject({ result: "red", from: "run" });
  });

  test("a patch that does not apply makes the bug unknown, and the old tree is still removed", async () => {
    const { w, ctx, flow, removed } = await setup({ bugs: [bugOf("BUG-1", { oldCode: { commit: HEAD, patches: ["/patches/p1.patch"] } })] });
    answer(w, "red", false);
    const base = w.command.run;
    w.command.run = (argv) => (argv[0] === "git" && argv[1] === "apply" ? bad("patch does not apply") : base(argv));
    await checkTests(ctx, "L1");
    expect(flow.bugs[0]!.oldRun).toMatchObject({ result: "unknown", reason: expect.stringContaining("không áp được") });
    expect(runs(w)).toBe(0);
    expect(removed).toEqual([HEAD]);
  });

  test("a test run that fails to start makes the bug unknown, and the old tree is still removed", async () => {
    const { w, ctx, flow, removed } = await setup();
    answer(w, "red", false);
    const base = w.command.run;
    w.command.run = (argv) => {
      if (argv[0] === "vitest") throw new Error("spawn failed");
      return base(argv);
    };
    await checkTests(ctx, "L1");
    expect(flow.bugs[0]!.oldRun).toMatchObject({ result: "unknown", reason: expect.stringContaining("spawn failed") });
    expect(removed).toEqual([HEAD]);
  });

  test("each bug runs its own selector alone, and a red bug and a green bug are told apart", async () => {
    const contract = contractOf([
      { selector: `${TEST}#reds`, covers: ["R1", "BUG-1"] },
      { selector: `${TEST}#greens`, covers: ["R1", "BUG-2"] },
    ]);
    const { w, ctx, flow } = await setup({ contract, bugs: [bugOf("BUG-1"), bugOf("BUG-2")] });
    const base = w.command.run;
    w.command.run = (argv) => {
      if (argv[0] === "vitest" && argv[1] === `${TEST}#reds`) return { ...OK, ok: false, output: `FAIL ${TEST} > reds\nAssertionError: expected 1 to be 2` };
      return argv[0] === "vitest" ? OK : base(argv);
    };
    await checkTests(ctx, "L1");
    expect(w.events.filter((event) => event.startsWith("vitest"))).toEqual([`vitest ${TEST}#reds`, `vitest ${TEST}#greens`]);
    expect(flow.bugs[0]!.oldRun).toMatchObject({ result: "red", from: "run" });
    expect(flow.bugs[1]!.oldRun).toMatchObject({ result: "green", from: "run" });
  });

  test("an unknown reading runs again next time, and a green one runs again once its old code changes", async () => {
    const { w, ctx, flow } = await setup();
    answer(w, "unknown", false);
    await checkTests(ctx, "L1");
    flow.phase = "checking";
    await checkTests(ctx, "L1");
    expect(runs(w)).toBe(2);

    answer(w, "green", false);
    flow.phase = "checking";
    await checkTests(ctx, "L1");
    expect(runs(w)).toBe(3);

    flow.phase = "checking";
    flow.bugs[0]!.oldCode = { commit: "0a1b2c3", patches: [] };
    await checkTests(ctx, "L1");
    expect(runs(w)).toBe(4);
    expect(flow.bugs[0]!.oldRun).toMatchObject({ result: "green", from: "run" });
  });

  test("a build error the job already had is not new, so the tests still run on the old code", async () => {
    const { w, ctx, flow } = await setup();
    answer(w, "red", false);
    const output = "error TS2305: no such export";
    w.board.baseline["unit/0"] = baselineOf(output);
    const base = w.command.run;
    w.command.run = (argv) => (argv[0] === "tsc" ? bad(output) : base(argv));
    await checkTests(ctx, "L1");
    expect(runs(w)).toBe(1);
    expect(flow.bugs[0]!.oldRun).toMatchObject({ result: "red", from: "run" });
  });

  test("a green bug joins the Critic's weak tests in one round of fixing, and is not added as a new bug", async () => {
    const { w, ctx, flow } = await setup();
    answer(w, "green", false);
    w.reply["test-review"] = (_turn, prompt) => testReviewReply(prompt, ["R1"]);
    await checkTests(ctx, "L1");
    expect(flow.weakTests.map(({ id }) => id)).toEqual(["R1", "BUG-1"]);
    expect(flow.testFixes).toBe(1);
    expect(flow.phase).toBe("ready");
    expect(flow.bugs).toHaveLength(1);
  });

  test("a test helper in tests/support is copied into the folder the tests run in, not the repository, and a change to it runs the tests again", async () => {
    const { w, ctx, flow, job, repo, runDir } = await setup({
      contract: contractOf([{ selector: TEST, covers: ["R1", "BUG-1"] }], [...FILES, "tests/support/"]),
    });
    await mkdir(path.join(job, "tests/support"), { recursive: true });
    await writeFile(path.join(job, "tests/support/helper.ts"), "helper v1");
    const seen: boolean[] = [];
    answer(w, "red", false, () => seen.push(existsSync(path.join(runDir, "tests/support/helper.ts")) && !existsSync(path.join(repo, "tests/support/helper.ts"))));
    await checkTests(ctx, "L1");
    expect(seen).toEqual([true]);

    flow.phase = "checking";
    await writeFile(path.join(job, "tests/support/helper.ts"), "helper v2");
    await checkTests(ctx, "L1");
    expect(seen).toEqual([true, true]);
    expect(runs(w)).toBe(2);
  });
});

describe("R7: old-code.ts does not import checks.ts or whole-job/", () => {
  test("every import path of server/flows/old-code.ts is read, and none is ./checks or ./whole-job", () => {
    const source = readFileSync(new URL("../server/flows/old-code.ts", import.meta.url), "utf8");
    const paths = [
      ...source.matchAll(/\bfrom\s+["']([^"']+)["']/g),
      ...source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g),
      ...source.matchAll(/^\s*import\s+["']([^"']+)["']/gm),
    ].map((match) => match[1]!);
    // Guard: the file was really read, so an empty list cannot pass.
    expect(paths).toContain("./context");
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((item) => item === "./checks" || item.startsWith("./whole-job"))).toEqual([]);
  });
});
