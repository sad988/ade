import { describe, expect, it } from "vitest";
import { modifiedSelectors, normalizeTaskFiles, ownedDiff, tasksConflict, unownedFiles, weakeningLoss } from "../server/flows/workspace/files";
import type { WorkspaceTaskPlan } from "../shared/contracts";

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

  it("finds tracked test files the flow changed, not new ones", () => {
    const selectors = ["tests/old.test.ts", "tests/new.test.ts", "tests/staged.test.ts", "tests/old2.test.ts", "src/a.test.ts"];
    expect(modifiedSelectors(lines, selectors)).toEqual(["tests/old.test.ts", "tests/old2.test.ts"]);
  });

  it("matches a selector below the repository root", () => {
    expect(modifiedSelectors(["M packages/app/tests/x.test.ts"], ["tests/x.test.ts"])).toEqual(["tests/x.test.ts"]);
    expect(modifiedSelectors(["M tests/x.test.ts"], ["other/x.test.ts"])).toEqual([]);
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
});
