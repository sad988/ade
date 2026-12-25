import { describe, expect, it } from "vitest";
import { normalizeTaskList } from "../server/debate-parser";
import {
  applyFastMode,
  fastExecutorSection,
  fastPlanSection,
  fastPlanWarnings,
  normalizeTaskFiles,
  ownedDiff,
  tasksConflict,
  unownedFiles,
} from "../server/fast-plan";
import type { RunConfig, WorkspaceTaskPlan, WorkspaceTargetInput } from "../shared/contracts";

const CONFIG: RunConfig = {
  maxDebateRounds: 4,
  maxReviewCycles: 3,
  requirePlanApproval: true,
  requireFinalApproval: true,
  approvalTimeoutMinutes: 5,
  onPlanTimeout: "cancel",
  onFinalTimeout: "keep_waiting",
  autoCreateWorktree: true,
  proposerProvider: "a",
  criticProvider: "b",
  synthesizerProvider: "c",
  executorProvider: "d",
  reviewerProvider: "e",
  specMode: "embedded",
  planFlow: "staged",
  scalingMode: "fixed",
};

function task(id: string, files?: string[], extra: Partial<WorkspaceTaskPlan> = {}): WorkspaceTaskPlan {
  return {
    id,
    title: `Title ${id}`,
    description: "",
    targetCwd: "/repo",
    useWorktree: true,
    acceptanceCriteria: [],
    dependsOn: [],
    ...(files ? { files } : {}),
    ...extra,
  };
}

describe("applyFastMode", () => {
  it("leaves other modes alone", () => {
    expect(applyFastMode(CONFIG)).toBe(CONFIG);
    const standard: RunConfig = { ...CONFIG, speedMode: "standard" };
    expect(applyFastMode(standard)).toBe(standard);
  });

  it("fixes only its own settings", () => {
    const fast: RunConfig = { ...CONFIG, speedMode: "fast", verification: { mode: "antt", maxProofAttempts: 2 } };
    expect(applyFastMode(fast)).toEqual({
      ...fast,
      maxDebateRounds: 1,
      planFlow: "classic",
      maxReviewCycles: 1,
      scalingMode: "auto",
      maxAutoConcurrency: 6,
      verification: { mode: "off", maxProofAttempts: 2 },
    });
    expect(fast.maxDebateRounds).toBe(4);
  });

  it.each([
    [undefined, 6],
    [3, 3],
    [16, 6],
  ])("caps concurrency %s at %s", (configured, expected) => {
    const auto = { ...CONFIG, speedMode: "fast", scalingMode: "auto", maxAutoConcurrency: configured } as const;
    expect(applyFastMode(auto).maxAutoConcurrency).toBe(expected);
    // A fixed pool is a limit too, and the auto cap says nothing about it.
    const fixed = { ...CONFIG, speedMode: "fast", maxConcurrentTasks: configured, maxAutoConcurrency: 1 } as const;
    expect(applyFastMode(fixed).maxAutoConcurrency).toBe(expected);
  });

  it("keeps reviews off when they are off", () => {
    expect(applyFastMode({ ...CONFIG, speedMode: "fast", maxReviewCycles: 0 }).maxReviewCycles).toBe(0);
  });
});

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

describe("fastPlanWarnings", () => {
  it("is silent for a good plan", () => {
    const plan = [
      task("contract", ["src/types.ts", "src/a.ts"]),
      task("a", ["src/a.ts"], { dependsOn: ["contract"] }),
      task("b", ["src/b/"], { dependsOn: ["contract"] }),
    ];
    expect(fastPlanWarnings(plan)).toEqual([]);
  });

  it("names tasks without files and independent tasks that collide", () => {
    const warnings = fastPlanWarnings([task("a", ["src/x/", "p.json"]), task("b", ["src/x/y.ts", "p.json"]), task("c")]);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/dùng được nên phải chạy một mình: c\.$/);
    expect(warnings[1]).toContain("Task a và b cùng sửa src/x/ ↔ src/x/y.ts, p.json");
  });

  it("accepts a transitive dependency between tasks that share a file but reports the depth", () => {
    const warnings = fastPlanWarnings([
      task("a", ["x.ts"]),
      task("b", ["y.ts"], { dependsOn: ["a"] }),
      task("c", ["x.ts"], { dependsOn: ["b"] }),
    ]);
    expect(warnings).toEqual([expect.stringContaining("3 bậc (nên tối đa 2): a → b → c")]);
  });

  it("counts code tasks only", () => {
    const six = Array.from({ length: 6 }, (_, i) => task(`t${i}`, [`f${i}.ts`]));
    const formal = task("formal", undefined, { kind: "formal", dependsOn: ["t0"] });
    expect(fastPlanWarnings([...six, formal])).toEqual([]);
    expect(fastPlanWarnings([...six, task("t6", ["f6.ts"])])).toEqual([expect.stringContaining("7 task")]);
  });

  it("terminates on cycles and unknown dependencies", () => {
    const plan = [
      task("a", ["a.ts"], { dependsOn: ["b", "nope"] }),
      task("b", ["b.ts"], { dependsOn: ["a"] }),
      task("c", ["c.ts"], { dependsOn: ["c"] }),
    ];
    expect(fastPlanWarnings(plan)).toEqual([]);
  });
});

describe("prompts", () => {
  it("shows the files field and the override to every role", () => {
    for (const role of ["proposer", "critic", "synthesizer"] as const) {
      const text = fastPlanSection(role);
      expect(text).toContain('"files": ["src/a.ts", "src/feature/", "tests/a*.test.ts"]');
      expect(text).toContain("OVERRIDE");
    }
    expect(fastPlanSection("critic")).toContain("only critique round");
  });

  it("tells an executor its files and who else is editing", () => {
    const own = task("a", ["src/a.ts"]);
    const text = fastExecutorSection(own, [own, task("b", ["src/b/"]), task("c", ["x.ts"], { targetCwd: "/repo/pkg" })]);
    expect(text).toContain("`src/a.ts`");
    expect(text).toContain('b "Title b": `src/b/`');
    expect(text).toContain('c "Title c" (in /repo/pkg): `x.ts`');
    expect(text).not.toContain("Title a");
  });

  it("tells a task without files that it runs alone", () => {
    const text = fastExecutorSection(task("a"), [task("b", ["src/b/"])]);
    expect(text).toContain("runs alone");
    expect(text).not.toContain("Title b");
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

describe("normalizeTaskList", () => {
  const targets: WorkspaceTargetInput[] = [
    { workspaceId: "w1", projectName: "Repo", name: "main", cwd: "/repo", isGit: true, targetRole: "full" },
  ];
  const parse = (entry: object) => normalizeTaskList([entry], targets, true, "run")[0];

  it("puts usable files on the task and adds no key otherwise", () => {
    expect(parse({ id: "a", files: ["./src/a.ts", "/repo/src/b/"] }).files).toEqual(["src/a.ts", "src/b/"]);
    expect(parse({ id: "a" })).not.toHaveProperty("files");
    expect(parse({ id: "a", files: ["**"] })).toEqual(parse({ id: "a" }));
  });
});
