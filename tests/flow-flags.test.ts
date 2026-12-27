import { describe, expect, it } from "vitest";
import type { ExecFn } from "../server/continuous-extras";
import { clearedFlags, dropFlags, FlowJob, type JobHost } from "../server/flows/job";
import { newFlow } from "../server/flows/runner";
import type { AdeRun, WorkspaceTaskPlan } from "../shared/contracts";
import type { FlowState } from "../shared/flows";

const AT = "2026-12-27T00:00:00.000Z";
const LATER = "2026-12-27T01:00:00.000Z";
/** Does not exist, so realpath falls back to it. */
const CWD = "/ade-flags/repo";
const SHA = "c0ffee";
const STRAY = "src/extra.ts";
const JAVA_TEST = "src/test/java/com/acme/FooTest.java";
const OTHER_TEST = `other/${JAVA_TEST}`;
const JAVA_SELECTOR = "com.acme.FooTest#bar";

const taskOf = (id: string, files: string[] | undefined): WorkspaceTaskPlan => ({
  id,
  title: id,
  description: "",
  targetCwd: "/repo",
  acceptanceCriteria: [],
  dependsOn: [],
  ...(files ? { files } : {}),
});

interface Scene {
  /** What the flow owns; undefined makes a flow that lists no files. */
  files: string[] | undefined;
  tests: string[];
  weakenedTests: string[];
  strays: string[];
  /** Whether the flow has a commit in CWD. */
  committed: boolean;
  unplaced: string[];
  /** Changed files another worktree still shows. */
  elsewhere: string[];
}

const DEFAULT_SCENE: Scene = {
  files: [JAVA_TEST],
  tests: [JAVA_SELECTOR],
  weakenedTests: [],
  strays: [],
  committed: true,
  unplaced: [],
  elsewhere: [],
};

function sceneOf(options: Partial<Scene> = {}): { run: AdeRun; flow: FlowState } {
  const { files, tests, weakenedTests, strays, committed, unplaced, elsewhere } = { ...DEFAULT_SCENE, ...options };
  const flow = newFlow("A", AT);
  flow.contract = { files, tests: tests.map((selector) => ({ selector })) } as never as FlowState["contract"];
  flow.weakenedTests = weakenedTests;
  flow.strayFiles = strays;
  flow.commits = committed ? [{ cwd: CWD, sha: SHA }] : [];
  const run = {
    tasksPlan: [taskOf("A", files)],
    executions: [{ taskId: "A", executionCwd: CWD }],
    flows: {
      flows: [flow],
      unplacedStrays: unplaced,
      strayWatch: elsewhere.length > 0 ? { "/other/repo": { files: Object.fromEntries(elsewhere.map((file) => [file, "1:1"])), coders: [] } } : {},
    },
    forum: { threads: [] },
  } as never as AdeRun;
  return { run, flow };
}

interface GitAnswers {
  /** `git status --short -uall`; undefined makes the read fail. */
  status?: string;
  /** `git diff --name-status` from a base; undefined makes the read fail. */
  names?: string;
  /** Diff per path, given as pathspec to `git diff <base> --`; undefined makes those reads fail. */
  diffs?: Record<string, string>;
}

/** Answers git reads the way git would for the paths given. */
function fakeGit(answers: GitAnswers): { exec: ExecFn; calls: string[][] } {
  const calls: string[][] = [];
  const answer = (text: string | undefined) => {
    if (text === undefined) throw new Error("git: fatal");
    return { stdout: text, stderr: "" };
  };
  const exec: ExecFn = async (_command, args) => {
    calls.push(args);
    if (args[0] === "status") return answer(answers.status);
    if (args.includes("--name-status")) return answer(answers.names);
    const paths = args.slice(args.indexOf("--") + 1);
    return answer(answers.diffs && paths.map((path) => answers.diffs?.[path] ?? "").join(""));
  };
  return { exec, calls };
}

/** Diff of a Java test: assertions and cases taken out, assertions put in. */
function editDiff({ removed = 0, cases = 0, added = 0 }: { removed?: number; cases?: number; added?: number }): string {
  const lines = [
    ...Array.from({ length: removed }, (_, i) => `-  assertEquals(${i}, value);`),
    ...Array.from({ length: cases }, (_, i) => `-  it('case ${i}', () => {});`),
    ...Array.from({ length: added }, (_, i) => `+  assertEquals(${i}, value);`),
  ];
  return lines.map((line) => `${line}\n`).join("");
}

const clear = (run: AdeRun, exec: ExecFn, extra: { diffFiles?: string[]; unowned?: string[]; weakened?: string[] } = {}) =>
  clearedFlags({ run, flowId: "A", cwd: CWD, diffFiles: extra.diffFiles ?? [], unowned: extra.unowned ?? [], weakened: extra.weakened ?? [], exec });

describe("clearedFlags: stray files", () => {
  it("drops a stray flag once the worktree is clean and no flow claims the file", async () => {
    const { run } = sceneOf({ tests: [], strays: [STRAY] });
    const git = fakeGit({ status: "" });
    expect(await clear(run, git.exec)).toEqual({ strays: [STRAY], unplaced: [], tests: [] });
    expect(git.calls).toEqual([["status", "--short", "-uall"]]);
  });

  it("keeps a stray flag while the file is still an unowned change, without reading git", async () => {
    const { run } = sceneOf({ tests: [], strays: [STRAY] });
    const git = fakeGit({});
    expect(await clear(run, git.exec, { diffFiles: [`?? ${STRAY}`], unowned: [STRAY] })).toEqual({ strays: [], unplaced: [], tests: [] });
    expect(git.calls).toEqual([]);
  });

  it("drops a stray flag from a non-empty diff that no longer lists it, without reading git", async () => {
    const { run } = sceneOf({ tests: [], strays: [STRAY] });
    const git = fakeGit({});
    expect((await clear(run, git.exec, { diffFiles: ["M src/own.ts"] })).strays).toEqual([STRAY]);
    expect(git.calls).toEqual([]);
  });

  it("keeps stray flags when git cannot read the worktree or it is not clean", async () => {
    const { run } = sceneOf({ tests: [], strays: [STRAY], unplaced: [STRAY] });
    expect(await clear(run, fakeGit({ status: undefined }).exec)).toEqual({ strays: [], unplaced: [], tests: [] });
    expect(await clear(run, fakeGit({ status: `?? ${STRAY}\n` }).exec)).toEqual({ strays: [], unplaced: [], tests: [] });
  });

  it("keeps stray flags when a flow lists no files, since an empty unowned list then proves nothing", async () => {
    const { run } = sceneOf({ files: undefined, tests: [], strays: [STRAY], unplaced: [STRAY] });
    expect(await clear(run, fakeGit({ status: "" }).exec)).toEqual({ strays: [], unplaced: [], tests: [] });
  });

  it("clears only the flags of flows coded in this worktree", async () => {
    const { run } = sceneOf({ tests: [], strays: [STRAY] });
    const other = newFlow("B", AT);
    other.strayFiles = ["src/b.ts"];
    other.contract = { files: ["src/b.ts"], tests: [] } as never as FlowState["contract"];
    run.tasksPlan.push(taskOf("B", ["src/b.ts"]));
    run.executions.push({ taskId: "B", executionCwd: "/other/repo" } as never);
    run.flows!.flows.push(other);
    expect((await clear(run, fakeGit({ status: "" }).exec)).strays).toEqual([STRAY]);
  });

  it("keeps an unplaced flag that another worktree still shows", async () => {
    const git = fakeGit({ status: "" });
    expect((await clear(sceneOf({ tests: [], unplaced: [STRAY], elsewhere: [STRAY] }).run, git.exec)).unplaced).toEqual([]);
    expect((await clear(sceneOf({ tests: [], unplaced: [STRAY] }).run, git.exec)).unplaced).toEqual([STRAY]);
  });

  it("drops a stray flag only when git reads and the file is owned or gone, for every combination", async () => {
    for (const changed of [false, true]) {
      for (const owned of [false, true]) {
        for (const gitOk of [false, true]) {
          const { run } = sceneOf({ tests: [], strays: [STRAY] });
          const git = fakeGit({ status: gitOk ? "" : undefined });
          const cleared = await clear(run, git.exec, {
            diffFiles: changed ? [`?? ${STRAY}`] : [],
            unowned: changed && !owned ? [STRAY] : [],
          });
          expect(cleared.strays.includes(STRAY), `changed=${changed} owned=${owned} gitOk=${gitOk}`).toBe(changed ? owned : gitOk);
        }
      }
    }
  });
});

describe("clearedFlags: weakened tests", () => {
  it("keeps a weakened test while nothing of the flow is committed, since its base is HEAD", async () => {
    const { run } = sceneOf({ weakenedTests: [JAVA_SELECTOR], committed: false });
    const git = fakeGit({ names: "", diffs: {} });
    expect((await clear(run, git.exec)).tests).toEqual([]);
    expect(git.calls).toEqual([]);
  });

  it("clears a weakened test once its diff from the base shows no loss", async () => {
    const { run } = sceneOf({ weakenedTests: [JAVA_SELECTOR] });
    const git = fakeGit({ names: `M\t${JAVA_TEST}\n`, diffs: { [JAVA_TEST]: editDiff({ added: 2 }) } });
    expect((await clear(run, git.exec)).tests).toEqual([JAVA_SELECTOR]);
    expect(git.calls).toEqual([
      ["diff", "--name-status", "--no-renames", "--relative", `${SHA}^`],
      ["diff", `${SHA}^`, "--", JAVA_TEST],
    ]);
  });

  it("clears a weakened test that the diff from the base no longer names", async () => {
    const { run } = sceneOf({ weakenedTests: [JAVA_SELECTOR] });
    expect((await clear(run, fakeGit({ names: "", diffs: {} }).exec)).tests).toEqual([JAVA_SELECTOR]);
  });

  it("keeps a weakened test when git cannot read the names or the diff", async () => {
    const { run } = sceneOf({ weakenedTests: [JAVA_SELECTOR] });
    expect((await clear(run, fakeGit({ names: undefined }).exec)).tests).toEqual([]);
    expect((await clear(run, fakeGit({ names: `M\t${JAVA_TEST}\n`, diffs: undefined }).exec)).tests).toEqual([]);
  });

  it("keeps the flag of a weakened Java test after it is committed, for every loss", async () => {
    for (let removed = 0; removed <= 2; removed++) {
      for (let cases = 0; cases <= 2; cases++) {
        if (removed === 0 && cases === 0) continue;
        const { run } = sceneOf({ weakenedTests: [JAVA_SELECTOR] });
        const git = fakeGit({ names: `M\t${JAVA_TEST}\n`, diffs: { [JAVA_TEST]: editDiff({ removed, cases }) } });
        expect((await clear(run, git.exec)).tests, `removed=${removed} cases=${cases}`).toEqual([]);
      }
    }
  });

  it("keeps the flag of a weakened test while a same-named test of another flow gains assertions", async () => {
    const { run } = sceneOf({ weakenedTests: [JAVA_SELECTOR] });
    for (let added = 0; added <= 3; added++) {
      const git = fakeGit({
        names: `M\t${JAVA_TEST}\nM\t${OTHER_TEST}\n`,
        diffs: { [JAVA_TEST]: editDiff({ removed: 1 }), [OTHER_TEST]: editDiff({ added }) },
      });
      expect((await clear(run, git.exec)).tests, `added=${added}`).toEqual([]);
    }
  });

  it("keeps a weakened Java test that the contract no longer lists while the unfiltered diff still names it", async () => {
    const { run } = sceneOf({ files: ["src/main/java/com/acme/Foo.java"], weakenedTests: [JAVA_SELECTOR] });
    expect((await clear(run, fakeGit({ names: `M\t${JAVA_TEST}\n`, diffs: { [JAVA_TEST]: "" } }).exec)).tests).toEqual([]);
    expect((await clear(run, fakeGit({ names: "M\tsrc/main/java/com/acme/Foo.java\n", diffs: {} }).exec)).tests).toEqual([JAVA_SELECTOR]);
  });

  it("leaves out the selectors weakened this turn", async () => {
    const { run } = sceneOf({ weakenedTests: [JAVA_SELECTOR] });
    expect((await clear(run, fakeGit({ names: "", diffs: {} }).exec, { weakened: [JAVA_SELECTOR] })).tests).toEqual([]);
  });
});

describe("dropFlags", () => {
  it("removes the named flags, keeps testEdits, and scores the flow again", () => {
    const { run, flow } = sceneOf({ weakenedTests: [JAVA_SELECTOR], strays: [STRAY] });
    flow.testEdits = [JAVA_SELECTOR];
    flow.score = { value: 0, parts: [{ id: "weakened-tests", text: "Làm yếu 1 test đã có", points: -30 }], at: AT };
    dropFlags(run, "A", CWD, { strays: [STRAY], unplaced: [], tests: [JAVA_SELECTOR] }, LATER);
    expect(flow.weakenedTests).toEqual([]);
    expect(flow.strayFiles).toEqual([]);
    expect(flow.testEdits).toEqual([JAVA_SELECTOR]);
    expect(flow.score?.at).toBe(LATER);
    expect(flow.score?.parts.map(({ id }) => id)).not.toContain("weakened-tests");
  });
});

describe("recording the changes of a flow", () => {
  it("drops a weakened-test flag once the test is back to what its commit holds", async () => {
    const { run, flow } = sceneOf({ weakenedTests: [JAVA_SELECTOR] });
    const store = {
      get: () => run,
      mutate: (_runId: string, fn: (changed: AdeRun) => void) => {
        fn(run);
        return run;
      },
      appendLog: () => run,
    };
    const host = {
      store,
      stopping: () => false,
      exec: fakeGit({ names: "", diffs: {} }).exec,
      collectDiff: async () => ({ diffStat: "", diffFiles: [] }),
    } as never as JobHost;
    await new FlowJob(host, "run-1", "/tmp/patches")["recordChanges"]("A", CWD, "report");
    expect(flow.weakenedTests).toEqual([]);
  });
});
