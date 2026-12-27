import { describe, expect, it } from "vitest";
import type { ExecFn } from "../server/continuous-extras";
import { FlowJob, type JobHost } from "../server/flows/job";
import { newFlow } from "../server/flows/runner";
import { modifiedSelectors, normalizeTaskFiles, ownedDiff, tasksConflict, unownedFiles, weakeningLoss } from "../server/flows/workspace/files";
import type { AdeRun, WorkspaceTaskPlan } from "../shared/contracts";
import { FlowBoardSchema, type FlowState } from "../shared/flows";

function task(id: string, files?: string[], extra: Partial<WorkspaceTaskPlan> = {}): WorkspaceTaskPlan {
  return {
    id,
    title: `Title ${id}`,
    description: "",
    targetCwd: "/repo",
    acceptanceCriteria: [],
    dependsOn: [],
    ...(files ? { files } : {}),
    ...extra,
  };
}

describe("normalizeTaskFiles", () => {
  it("cleans entries", () => {
    const raw = [" ./src/a.ts ", "src\\b\\", "/repo/tests/a*.test.ts", "src/a.ts", "", "src/x/../c.ts", "app/[id]/page.tsx"];
    expect(normalizeTaskFiles(raw, "/repo/")).toEqual(["src/a.ts", "src/b/", "tests/a*.test.ts", "src/c.ts", "app/[id]/page.tsx"]);
  });

  it("expands braces, which would otherwise hide a conflict", () => {
    expect(normalizeTaskFiles(["src/{a, b}.{ts,tsx}"], "/repo")).toEqual(["src/a.ts", "src/a.tsx", "src/b.ts", "src/b.tsx"]);
  });

  it("handles Windows paths", () => {
    expect(normalizeTaskFiles(["C:\\repo\\src\\a.ts"], "C:\\repo")).toEqual(["src/a.ts"]);
    expect(normalizeTaskFiles(["C:\\other\\a.ts"], "C:\\repo")).toBeUndefined();
  });

  it.each([
    "..", "../x.ts", "src/../../x.ts", "src/*/../../../x", "/other/x.ts", "/repo-two/x.ts", "~/x.ts", "!src/a.ts",
    "src/a.ts (new)", "src/a.ts, src/b.ts", "src/a.ts:12", "`src/a.ts`", "src/[a-m]*.ts", "src/@(a|b).ts", "src/{1..3}.ts",
    ".", "./", "/repo", "/repo/", "*", "**", "**/*", "./**", "src/..", "{src/a.ts,**}",
  ])("rejects the whole list for %s", (entry) => {
    expect(normalizeTaskFiles(["src/ok.ts", entry], "/repo")).toBeUndefined();
  });

  it.each([[undefined], [null], ["src/a.ts"], [[]], [["", "  "]], [["src/a.ts", 3]]])("is undefined for %j", (raw) => {
    expect(normalizeTaskFiles(raw, "/repo")).toBeUndefined();
  });
});

describe("tasksConflict", () => {
  it.each<[string, string, boolean]>([
    ["src/a.ts", "src/a.ts", true],
    ["src/a.ts", "src/b.ts", false],
    ["src/a/", "src/a/x/y.ts", true],
    ["src/a", "src/a/x.ts", true],
    ["src/a", "src/a/", true],
    ["src/a", "src/ab.ts", false],
    ["src/a/", "src/ab/", false],
    ["src/", "src/a/", true],
    ["src/*.ts", "src/a.ts", true],
    ["src/*.ts", "src/x/a.ts", false],
    ["src/*.ts", "src/x/", false],
    ["src/*.ts", "src", true],
    ["src/**/*.ts", "src/a.ts", true],
    ["src/**/*.ts", "src/x/y/a.ts", true],
    ["src/**/*.ts", "src/x/a.css", false],
    ["src/**/*.ts", "src/x/", true],
    ["src/**/*.ts", "src/x", true],
    ["src/v1.x", "src/v1.x/a.ts", true],
    ["src/*", "src/a/b.ts", false],
    ["**/*.ts", ".github", true],
    ["**/*.ts", "README.md", false],
    ["src/**", "src/x/y.ts", true],
    ["src/**", "lib/x.ts", false],
    ["**/*.test.ts", "tests/", true],
    ["tests/a*.test.ts", "tests/b*.test.ts", false],
    ["tests/a*.test.ts", "tests/*b.test.ts", true],
    ["tests/a*.test.ts", "tests/ab*.test.ts", true],
    ["src/**/*.ts", "src/**/*.tsx", false],
    ["src/**/a.ts", "**/x/*.ts", true],
    ["src/*/a.ts", "src/x/*.ts", true],
    ["src/?.ts", "src/a.ts", true],
    ["src/?.ts", "src/ab.ts", false],
    ["app/[id]/a.ts", "app/i/a.ts", false],
    ["src/a+b.ts", "src/aab.ts", false],
  ])("%s and %s: %s", (a, b, expected) => {
    expect(tasksConflict(task("a", [a]), task("b", [b]))).toBe(expected);
    expect(tasksConflict(task("b", [b]), task("a", [a]))).toBe(expected);
  });

  it("treats names that differ in case only as one file", () => {
    expect(tasksConflict(task("a", ["src/App.ts"]), task("b", ["src/app.ts"]))).toBe(true);
  });

  it("compares nested target directories by absolute path", () => {
    const at = (targetCwd: string, files?: string[]) => task(targetCwd, files, { targetCwd });
    expect(tasksConflict(at("/repo", ["packages/a/src/x.ts"]), at("/repo/packages/a", ["src/x.ts"]))).toBe(true);
    expect(tasksConflict(at("/repo", ["src/x.ts"]), at("/repo/packages/a", ["src/x.ts"]))).toBe(false);
    expect(tasksConflict(at("/repo", ["**/*.ts"]), at("/repo/packages/a/", ["src/x.ts"]))).toBe(true);
    expect(tasksConflict(at("/repo", ["src/"]), at("/repo-two", ["src/"]))).toBe(false);
  });

  it("a task without files conflicts with the same and nested directories only", () => {
    const at = (targetCwd: string, files?: string[]) => task(targetCwd, files, { targetCwd });
    expect(tasksConflict(at("/repo"), at("/repo", ["src/a.ts"]))).toBe(true);
    expect(tasksConflict(at("/repo"), at("/repo/packages/a", ["x.ts"]))).toBe(true);
    expect(tasksConflict(at("/repo/packages/a"), at("/repo", ["src/a.ts"]))).toBe(true);
    expect(tasksConflict(at("/repo"), at("/repo-two"))).toBe(false);
    expect(tasksConflict(at("/repo", []), at("/repo", ["src/a.ts"]))).toBe(true);
  });
});

describe("ownedDiff and unownedFiles", () => {
  const status = ["M src/a.ts", "MM src/b.ts", "?? tests/x/", "R  src/old.ts -> lib/new.ts", '?? "src/m\\341\\273\\233i t\\".ts"'];
  const diff = {
    diffStat: [
      "src/a.ts | 2 +-",
      " src/b.ts | 10 ++++",
      " 2 files changed, 11 insertions(+), 1 deletion(-)",
      "",
      `Changed/untracked:\n${status.join("\n")}`,
    ].join("\n"),
    diffFiles: status,
  };

  it("keeps only the lines of the task and drops the total", () => {
    expect(ownedDiff(diff, task("a", ["src/b.ts", "tests/x/y.test.ts"]))).toEqual({
      diffStat: "src/b.ts | 10 ++++\n\nChanged/untracked:\nMM src/b.ts\n?? tests/x/",
      diffFiles: ["MM src/b.ts", "?? tests/x/"],
    });
    expect(ownedDiff(diff, task("a", ["docs/"]))).toEqual({ diffStat: "", diffFiles: [] });
  });

  it("matches both sides of a rename and quoted names", () => {
    expect(ownedDiff(diff, task("a", ["src/old.ts"])).diffFiles).toEqual([status[3]]);
    expect(ownedDiff(diff, task("a", ["lib/"])).diffFiles).toEqual([status[3]]);
    expect(ownedDiff(diff, task("a", ['src/mới t".ts'])).diffFiles).toEqual([status[4]]);
  });

  it("returns the whole diff for a task without files", () => {
    expect(ownedDiff(diff, task("a"))).toBe(diff);
  });

  it("matches paths from the repository root for a nested target", () => {
    const nested = task("a", ["src/x.ts"], { targetCwd: "/repo/packages/a" });
    const files = ["M packages/a/src/x.ts", "M packages/b/src/x.ts", "?? packages/", "M ../a/src/x.ts"];
    expect(ownedDiff({ diffStat: "", diffFiles: files }, nested).diffFiles).toEqual([files[0], files[2], files[3]]);
  });

  it("finds a long path that git shortened in the stat", () => {
    const long = {
      diffStat: ".../components/deep/File.tsx | 2 +-\n .../components/deep/Other.tsx | 2 +-\n 2 files changed",
      diffFiles: ["M client/a/components/deep/File.tsx", "M client/a/components/deep/Other.tsx"],
    };
    expect(ownedDiff(long, task("a", ["client/**/File.tsx"])).diffStat).toBe(
      ".../components/deep/File.tsx | 2 +-\n\nChanged/untracked:\nM client/a/components/deep/File.tsx",
    );
  });

  it("lists changed files without owner", () => {
    const tasks = [task("a", ["src/a.ts", "src/old.ts"]), task("b", ["tests/x/y.test.ts"])];
    expect(unownedFiles(status, tasks)).toEqual(["src/b.ts", "lib/new.ts", 'src/mới t".ts']);
    expect(unownedFiles(status, [...tasks, task("c")])).toEqual([]);
  });
});

describe("modifiedSelectors", () => {
  const lines = ["M tests/old.test.ts", " M src/a.ts", "?? tests/new.test.ts", "A  tests/staged.test.ts", "R  tests/old2.test.ts -> tests/new2.test.ts"];
  /** Each selector with the path a status line shows for it, in the form the status lines use. */
  const CASES: [selector: string, path: string][] = [
    ["tests/a.test.ts", "tests/a.test.ts"],
    ["tests/b/c.spec.ts", "packages/x/tests/b/c.spec.ts"],
    ["com.acme.FooTest#bar", "src/test/java/com/acme/FooTest.java"],
  ];
  const NEW_CODES = ["??", "A ", "AM", "AD"];
  const TRACKED_CODES = [" M", "M ", "MM", " D", "D ", "R ", " T", "T "];
  const others = [" M src/a.ts", "?? tests/other.test.ts"];

  it("finds tracked test files the flow changed, not new ones", () => {
    const selectors = ["tests/old.test.ts", "tests/new.test.ts", "tests/staged.test.ts", "tests/old2.test.ts", "src/a.test.ts"];
    expect(modifiedSelectors(lines, selectors)).toEqual([
      { selector: "tests/old.test.ts", files: ["tests/old.test.ts"] },
      { selector: "tests/old2.test.ts", files: ["tests/old2.test.ts", "tests/new2.test.ts"] },
    ]);
  });

  it("reports a rename under its new name, with both paths", () => {
    expect(modifiedSelectors(lines, ["tests/new2.test.ts"])).toEqual([
      { selector: "tests/new2.test.ts", files: ["tests/old2.test.ts", "tests/new2.test.ts"] },
    ]);
  });

  it("matches a selector below the repository root", () => {
    expect(modifiedSelectors(["M packages/app/tests/x.test.ts"], ["tests/x.test.ts"])).toEqual([
      { selector: "tests/x.test.ts", files: ["packages/app/tests/x.test.ts"] },
    ]);
    expect(modifiedSelectors(["M tests/x.test.ts"], ["other/x.test.ts"])).toEqual([]);
  });

  it("keeps a path selector literal, without wildcards", () => {
    expect(modifiedSelectors(["M tests/a.test.ts"], ["tests/*.test.ts"])).toEqual([]);
  });

  it("reports a Java, Kotlin, Scala or C# test named by its class, with a method, line or inner class suffix", () => {
    const changed = ["M src/test/java/com/acme/FooTest.java", "D src/test/kotlin/com/acme/BarTest.kt"];
    expect(modifiedSelectors(changed, ["com.acme.FooTest#bar", "com.acme.FooTest$Inner", "com.acme.FooTest:12", "com.acme.BarTest"])).toEqual([
      { selector: "com.acme.FooTest#bar", files: ["src/test/java/com/acme/FooTest.java"] },
      { selector: "com.acme.FooTest$Inner", files: ["src/test/java/com/acme/FooTest.java"] },
      { selector: "com.acme.FooTest:12", files: ["src/test/java/com/acme/FooTest.java"] },
      { selector: "com.acme.BarTest", files: ["src/test/kotlin/com/acme/BarTest.kt"] },
    ]);
  });

  it("matches a class only on whole path segments", () => {
    expect(modifiedSelectors(["M src/test/java/xcom/acme/FooTest.java", "M src/test/java/com/acme/FooTests.java"], ["com.acme.FooTest"])).toEqual([]);
  });

  it("never reports a new file, wherever it stands among the status lines", () => {
    for (const [selector, path] of CASES) {
      for (const code of NEW_CODES) {
        for (let at = 0; at <= others.length; at++) {
          const withNew = [...others.slice(0, at), `${code} ${path}`, ...others.slice(at)];
          expect(modifiedSelectors(withNew, [selector])).toEqual(modifiedSelectors(others, [selector]));
        }
      }
    }
  });

  it("always reports a tracked file that matches the selector, wherever it stands among the status lines", () => {
    for (const [selector, path] of CASES) {
      for (const code of TRACKED_CODES) {
        for (let at = 0; at <= others.length; at++) {
          const withTracked = [...others.slice(0, at), `${code} ${path}`, ...others.slice(at)];
          expect(modifiedSelectors(withTracked, [selector])).toEqual([{ selector, files: [path] }]);
        }
      }
    }
  });
});

describe("a flow's edits to a test it already had", () => {
  const JAVA_TEST = "src/test/java/com/acme/FooTest.java";
  const JAVA_SELECTOR = "com.acme.FooTest#bar";

  /** Records the edit of one flow to the Java test, with a diff that drops an assertion. */
  async function recordJavaEdit(statusLines: string[]): Promise<{ flow: FlowState; calls: string[][] }> {
    const flow = newFlow("A", "2026-12-27T00:00:00.000Z");
    flow.contract = { tests: [{ selector: JAVA_SELECTOR }] } as FlowState["contract"];
    const board = { ...FlowBoardSchema.parse({ checks: {} }), flows: [flow] };
    const run = { flows: board, tasksPlan: [task("A", [JAVA_TEST])], executions: [], forum: { threads: [] } } as never as AdeRun;
    const calls: string[][] = [];
    const exec: ExecFn = async (_command, args) => {
      calls.push(args);
      return { stdout: "-  assertEquals(1, value);\n", stderr: "" };
    };
    const store = {
      get: () => run,
      mutate: (_runId: string, fn: (changed: AdeRun) => void) => {
        fn(run);
        return run;
      },
      appendLog: () => run,
    };
    const host = { store, stopping: () => false, exec, collectDiff: async () => ({ diffStat: "", diffFiles: statusLines }) } as never as JobHost;
    await new FlowJob(host, "run-1", "/tmp/patches")["recordChanges"]("A", "/repo", "report");
    return { flow, calls };
  }

  it("reads the diff of a Java test named by its class, along its own path, and records the selector as weakened", async () => {
    const { flow, calls } = await recordJavaEdit(["M src/test/java/com/acme/FooTest.java", "M other/src/test/java/com/acme/FooTest.java"]);
    expect(calls).toEqual([["diff", "HEAD", "--", JAVA_TEST]]);
    expect(flow.testEdits).toEqual([JAVA_SELECTOR]);
    expect(flow.weakenedTests).toEqual([JAVA_SELECTOR]);
  });
});

describe("weakeningLoss", () => {
  it("counts assertions and cases removed beyond what was added", () => {
    const diff = [
      "--- a/tests/x.test.ts",
      "+++ b/tests/x.test.ts",
      "@@ -1,6 +1,3 @@",
      " it(\"works\", () => {",
      "-  expect(a).toBe(1);",
      "-  expect(b).toEqual([2]);",
      "   expect(c).toBeTruthy();",
      "-  it(\"edge\", () => { expect(d).toThrow(); });",
      "+  expect(c).toBeTruthy();",
    ].join("\n");
    expect(weakeningLoss(diff)).toEqual({ assertions: 2, cases: 1 });
  });

  it("nets out a rewrite that keeps or adds checks", () => {
    const diff = [
      "@@ -1,3 +1,4 @@",
      "-  expect(old).toBe(1);",
      "+  expect(old).toBe(2);",
      "+  expect(extra).toHaveLength(3);",
      "   expect(keep).toBeTruthy();",
    ].join("\n");
    expect(weakeningLoss(diff)).toEqual({ assertions: 0, cases: 0 });
  });

  it("ignores file headers and context lines", () => {
    const diff = ["--- a/x", "+++ b/x", " expect(stays).toBe(1);", "-removed line without check", "+added line without check"].join("\n");
    expect(weakeningLoss(diff)).toEqual({ assertions: 0, cases: 0 });
  });

  it("counts a test turned into a skip as lost even when a new case is added", () => {
    const diff = ['-it("a")', '+it.skip("a")', '+it("b")'].join("\n");
    expect(weakeningLoss(diff)).toEqual({ assertions: 0, cases: 1 });
  });

  it.each([
    "it.skip(\"a\", () => {});",
    "test.skipIf(ci)(\"a\", () => {});",
    "describe.only(\"suite\", () => {});",
    "it.concurrent.skip(\"a\", () => {});",
    "t.todo(\"a\");",
    "ctx.skip();",
    "this.skip();",
    "xit(\"a\", () => {});",
    "xtest(\"a\", () => {});",
    "xdescribe(\"suite\", () => {});",
    "it(\"a\", { skip: true }, () => {});",
    "@pytest.mark.skip(reason=\"later\")",
    "@unittest.skip(\"later\")",
    "@Disabled",
    "@Ignore(\"later\")",
    "self.skipTest(\"later\")",
  ])("counts a skip written as %s", (line) => {
    expect(weakeningLoss(`+  ${line}`)).toEqual({ assertions: 0, cases: 1 });
  });

  it.each<[string, string[]]>([
    ["un-skipping a test", ['-it.skip("a", () => {});', '+it("a", () => {});']],
    ["editing a skipped test", ['-it.skip("a", () => {});', '+it.skip("a", () => { done(); });']],
    ["removing a skip line", ['-it.skip("a", () => {});']],
    ["removing a skip option", ['-it("a", { skip: true }, () => {});', '+it("a", () => {});']],
    ["a skip word in a string", ['+const hint = "use it.skip for slow tests";']],
    ["a commented-out skip", ['+// it.skip("a", () => {});']],
    ["a skip call on another object", ['+const first = stream.skip(1);']],
    ["a new case named with skip: true", ['+it("skip: true is ignored", () => {});']],
    ["a new case named in Vietnamese with skip: true", ['+it("từ chối skip: true", () => {});']],
  ])("does not count %s", (_label, diff) => {
    expect(weakeningLoss(diff.join("\n"))).toEqual({ assertions: 0, cases: 0 });
  });

  it("loses when more skips are added than removed, whatever the number of added cases", () => {
    for (let added = 0; added <= 4; added++) {
      for (let removedSkips = 0; removedSkips <= 3; removedSkips++) {
        for (let addedSkips = removedSkips + 1; addedSkips <= removedSkips + 3; addedSkips++) {
          const diff = [
            ...Array.from({ length: removedSkips }, (_, i) => `-it.skip("old ${i}", () => {});`),
            ...Array.from({ length: addedSkips }, (_, i) => `+it.skip("new ${i}", () => {});`),
            ...Array.from({ length: added }, (_, i) => `+it("case ${i}", () => {});`),
          ].join("\n");
          expect(weakeningLoss(diff).cases).toBeGreaterThan(0);
        }
      }
    }
  });

  it("keeps cases at zero when net removed cases and net added skips are not positive", () => {
    for (let removedCases = 0; removedCases <= 3; removedCases++) {
      for (let extraCases = 0; extraCases <= 3; extraCases++) {
        for (let removedSkips = 0; removedSkips <= 3; removedSkips++) {
          for (let addedSkips = 0; addedSkips <= removedSkips; addedSkips++) {
            const diff = [
              ...Array.from({ length: removedCases }, (_, i) => `-it("old ${i}", () => {});`),
              ...Array.from({ length: removedCases + extraCases }, (_, i) => `+it("new ${i}", () => {});`),
              ...Array.from({ length: removedSkips }, (_, i) => `-it.skip("old skip ${i}", () => {});`),
              ...Array.from({ length: addedSkips }, (_, i) => `+it.skip("new skip ${i}", () => {});`),
            ].join("\n");
            expect(weakeningLoss(diff).cases).toBe(0);
          }
        }
      }
    }
  });

  it("does not let an added assertion pay for an added skip", () => {
    const diff = ['+it.skip("a", () => {', "+  expect(x).toBe(1);", "+});"].join("\n");
    expect(weakeningLoss(diff)).toEqual({ assertions: 0, cases: 1 });
  });
});
