import { describe, expect, it } from "vitest";
import { detectJobFormat, parseCsvRows, parseJobFile, parseJobsCsv, parseJobsJson, parseJobsMarkdown } from "../server/jobs/job-import";
import { inboxJobsFromText } from "../server/jobs/inbox";
import { normalizeCommitType } from "../shared/contracts";
import { adeSettings, adeSettingsSchema } from "../shared/settings";

describe("commit types", () => {
  it("normalizes types and aliases", () => {
    expect(normalizeCommitType("Bug")).toBe("fix");
    expect(normalizeCommitType("bugs")).toBe("fix");
    expect(normalizeCommitType("feature")).toBe("feat");
    expect(normalizeCommitType("CHORE")).toBe("chore");
    expect(normalizeCommitType("doc")).toBe("docs");
    expect(normalizeCommitType("chrome")).toBeNull();
  });
});

describe("JSON job lists", () => {
  it("reads arrays, {jobs: [...]}, single objects and plain strings with field aliases", () => {
    const list = parseJobsJson(
      JSON.stringify([
        { Title: "fix(auth): Login crash", Description: "Crash on empty password", Priority: "P8", Gate: "manual", id: "T-1" },
        { name: "Speed up", body: "Faster page", labels: ["perf", "p7"], urls: ["https://a.example/x", "nope"] },
        "Just a goal",
      ]),
    );
    expect(list.errors).toEqual([]);
    expect(list.jobs).toEqual([
      expect.objectContaining({ row: 1, title: "Login crash", goal: "Crash on empty password", commitType: "fix", priority: 8, gatePolicy: "manual", id: "T-1" }),
      expect.objectContaining({ row: 2, title: "Speed up", commitType: "perf", priority: 7, referenceUrls: ["https://a.example/x"] }),
      expect.objectContaining({ row: 3, goal: "Just a goal" }),
    ]);
    expect(parseJobsJson(JSON.stringify({ jobs: [{ title: "A" }] })).jobs[0]).toMatchObject({ title: "A", goal: "A" });
    expect(parseJobsJson(JSON.stringify({ title: "Solo", goal: "g" })).jobs).toHaveLength(1);
  });

  it("reports every bad row and invalid JSON", () => {
    const bad = parseJobsJson(JSON.stringify([{ title: "ok" }, { priority: 3 }, { title: "x", type: "chrome" }, { title: "y", priority: "high" }]));
    expect(bad.errors).toEqual([
      "row 2: no goal (or title) text.",
      expect.stringMatching(/^row 3: type must be a commit type/),
    ]);
    expect(bad.jobs.find((j) => j.row === 4)?.priority).toBe(8);
    expect(parseJobsJson("{nope").errors[0]).toMatch(/invalid JSON/);
    expect(parseJobsJson("[]").errors).toEqual(["the file contains no jobs."]);
  });
});

describe("CSV job lists", () => {
  it("parses quotes, escaped quotes, newlines in fields, CRLF, BOM and ; or tab delimiters", () => {
    expect(parseCsvRows('﻿a,b\r\n"x, y","he said ""hi"""\r\n"multi\nline",z\n')).toEqual([
      ["a", "b"],
      ["x, y", 'he said "hi"'],
      ["multi\nline", "z"],
    ]);
    expect(parseCsvRows("a;b\n1;2")).toEqual([["a", "b"], ["1", "2"]]);
    expect(parseCsvRows("a\tb\n1\t2")).toEqual([["a", "b"], ["1", "2"]]);
  });

  it("maps header names, numbers rows like a spreadsheet, and needs a title or goal column", () => {
    const res = parseJobsCsv("Summary,Type,Priority,Description\nLogin crash,Bug,urgent,Crashes\n,,,\nDark mode,feature,2,Add toggle\n");
    expect(res.errors).toEqual([]);
    expect(res.jobs.map((j) => [j.row, j.title, j.commitType, j.priority, j.goal])).toEqual([
      [2, "Login crash", "fix", 9, "Crashes"],
      [3, "Dark mode", "feat", 2, "Add toggle"],
    ]);
    expect(parseJobsCsv("foo,bar\n1,2").errors[0]).toMatch(/needs a "title" or "goal"/);
    expect(parseJobsCsv("title,priority\nA,10").errors[0]).toMatch(/^row 2: priority must be/);
  });
});

describe("Markdown job lists", () => {
  it("frontmatter = one job (the body may contain ## headings)", () => {
    const res = parseJobsMarkdown("---\ntitle: One job\ntype: docs\n---\nIntro\n\n## Steps\n- a\n");
    expect(res.jobs).toEqual([expect.objectContaining({ title: "One job", commitType: "docs", goal: "Intro\n\n## Steps\n- a" })]);
  });

  it("without frontmatter: one job per ## section, key: value lines under the heading are fields", () => {
    const res = parseJobsMarkdown(
      "# Backlog\nignored intro\n\n## fix: Broken link\npriority: 6\n- gate: manual\n\nThe footer link 404s.\n\n```\n## not a heading\n```\n\n## Add FAQ\ntype: docs\nWrite an FAQ.\n",
    );
    expect(res.errors).toEqual([]);
    expect(res.jobs.map((j) => [j.row, j.title, j.commitType, j.priority, j.gatePolicy, j.goal])).toEqual([
      [1, "Broken link", "fix", 6, "manual", "The footer link 404s.\n\n```\n## not a heading\n```"],
      [2, "Add FAQ", "docs", undefined, undefined, "Write an FAQ."],
    ]);
  });

  it("plain text is one job; a leading # heading becomes the title", () => {
    expect(parseJobsMarkdown("# Improve search\nMake it fuzzy").jobs[0]).toMatchObject({ title: "Improve search", goal: "# Improve search\nMake it fuzzy" });
    expect(parseJobsMarkdown("").errors).toEqual(["the file contains no jobs."]);
  });
});

describe("dependsOn field", () => {
  it("parses dependsOn and its aliases in JSON, as arrays or delimited strings", () => {
    const res = parseJobsJson(
      JSON.stringify([
        { title: "A", id: "T-1" },
        { title: "B", dependsOn: ["T-1", "run_abc"] },
        { title: "C", after: "T-1, run_xyz" },
        { title: "D", blockedBy: ["T-2"] },
        { title: "E", requires: "T-3" },
      ]),
    );
    expect(res.errors).toEqual([]);
    expect(res.jobs.map((j) => j.dependsOn)).toEqual([
      undefined,
      ["T-1", "run_abc"],
      ["T-1", "run_xyz"],
      ["T-2"],
      ["T-3"],
    ]);
  });

  it("reads a dependsOn CSV column and a Markdown field line", () => {
    const csv = parseJobsCsv("title,dependsOn,goal\nB,T-1,Do B\n");
    expect(csv.jobs[0]).toMatchObject({ dependsOn: ["T-1"] });
    const md = parseJobsMarkdown("## Job B\ndependsOn: T-1, T-2\nDo B.\n");
    expect(md.jobs[0]).toMatchObject({ dependsOn: ["T-1", "T-2"] });
    // "depends" alias works as a Markdown field too.
    const md2 = parseJobsMarkdown("## Job C\ndepends: T-9\nDo C.\n");
    expect(md2.jobs[0]).toMatchObject({ dependsOn: ["T-9"] });
  });

  it("rejects a dependsOn list over 50 entries instead of truncating it", () => {
    const res = parseJobsJson(
      JSON.stringify([{ title: "B", dependsOn: Array.from({ length: 51 }, (_, i) => `T-${i}`) }]),
    );
    expect(res.jobs).toEqual([]);
    expect(res.errors[0]).toMatch(/dependsOn lists at most 50/);
  });
});

describe("format detection and inbox rows", () => {
  it("detects the format from the extension, else from the content", () => {
    expect(detectJobFormat("a.CSV", "")).toBe("csv");
    expect(detectJobFormat("a.json", "")).toBe("json");
    expect(detectJobFormat(undefined, ' [{"title":"x"}]')).toBe("json");
    expect(detectJobFormat(undefined, "title,goal\nA,B")).toBe("csv");
    expect(detectJobFormat(undefined, "## Job\nDo it")).toBe("md");
    expect(detectJobFormat(undefined, "Fix the login, please")).toBe("md");
    expect(parseJobFile("title,goal\nA,B", "csv").jobs).toHaveLength(1);
  });

  it("inbox rows resolve projects inside the root and get per-row dedupe keys", () => {
    const jobs = inboxJobsFromText('[{"title":"A","project":"pkg/web"},{"title":"B","id":"X-1"}]', "/r/.ade/inbox/a.json", "/r", 1000);
    expect(jobs.map((j) => [j.projectPath, j.dedupeKey, j.ref])).toEqual([
      ["/r/pkg/web", "inbox:/r/.ade/inbox/a.json:1000:1", undefined],
      ["/r", "job:/r:X-1", "X-1"],
    ]);
    expect(() => inboxJobsFromText('[{"title":"A","project":"../out"},{"priority":1}]', "/r/.ade/inbox/a.json", "/r", 1)).toThrow(
      /row 2: no goal.*row 1: project must be inside/,
    );
  });
});

describe("settings v8", () => {
  it("drops GitHub/Linear fields and moves delivery to local commits", async () => {
    const migrated = (await adeSettings.migrate!(
      { deliveryMode: "pull_request", githubIssueLabel: "ade", linearApiKey: "k", maxActiveRuns: 3 },
      7,
    )) as Record<string, unknown>;
    expect(migrated.deliveryMode).toBe("commit");
    expect(migrated.maxActiveRuns).toBe(3);
    expect(migrated).not.toHaveProperty("githubIssueLabel");
    expect(migrated).not.toHaveProperty("linearApiKey");
    expect(((await adeSettings.migrate!({ deliveryMode: "branch" }, 7)) as Record<string, unknown>).deliveryMode).toBe("commit");
    expect(((await adeSettings.migrate!({ deliveryMode: "branch" }, 8)) as Record<string, unknown>).deliveryMode).toBe("branch");
    expect(adeSettingsSchema.parse({}).deliveryMode).toBe("commit");
  });
});

describe("speed mode of a job row", () => {
  it("reads it from every format and rejects anything unknown", () => {
    expect(parseJobFile('[{"title":"A","speed":"Fast"}]', "json").jobs[0]).toMatchObject({ speedMode: "fast" });
    expect(parseJobFile("title,speedMode\nA,fast\n", "csv").jobs[0]).toMatchObject({ speedMode: "fast" });
    expect(parseJobFile("## A\nspeed: standard\n\nDo it\n", "md").jobs[0]).toMatchObject({ speedMode: "standard" });
    expect(parseJobFile('[{"title":"A"}]', "json").jobs[0]).not.toHaveProperty("speedMode");
    expect(parseJobFile('[{"title":"A","speed":"turbo"}]', "json").errors[0]).toContain("speed must be one of");
  });
});
