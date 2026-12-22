import { describe, expect, it } from "vitest";
import {
  buildMergedMemoryConfig,
  buildSpecSubmission,
  isTerminalRunStatus,
  matchesWorkspaceFilter,
  reconcileTargetsAndPrimary,
  resolveSourceRunLink,
  validateAllDocLimits,
  validateDocLimitField,
  type WorkspaceCardSnapshot,
} from "../client/lib/ade-helpers";
import type { SpecDocument, WorkspaceTargetInput } from "../shared/contracts";

describe("ADE client helpers", () => {
  it("validates documentation scan limit fields against schema bounds", () => {
    expect(validateDocLimitField("docMaxFiles", "5")).toEqual({ valid: true, value: 5 });
    expect(validateDocLimitField("docMaxFiles", "100")).toEqual({ valid: true, value: 100 });
    expect(validateDocLimitField("docMaxFiles", "4").valid).toBe(false);
    expect(validateDocLimitField("docMaxFiles", "101").valid).toBe(false);
    expect(validateDocLimitField("docMaxFiles", "12.5").valid).toBe(false);
    expect(validateDocLimitField("docMaxFiles", "").valid).toBe(false);

    expect(validateDocLimitField("docMaxCharsPerFile", "1000")).toEqual({
      valid: true,
      value: 1000,
    });
    expect(validateDocLimitField("docMaxCharsPerFile", "40000")).toEqual({
      valid: true,
      value: 40000,
    });
    expect(validateDocLimitField("docMaxCharsPerFile", "999").valid).toBe(false);

    expect(validateDocLimitField("docTotalMaxChars", "5000")).toEqual({
      valid: true,
      value: 5000,
    });
    expect(validateDocLimitField("docTotalMaxChars", "150000")).toEqual({
      valid: true,
      value: 150000,
    });
    expect(validateDocLimitField("docTotalMaxChars", "150001").valid).toBe(false);

    const allOk = validateAllDocLimits({
      docMaxFiles: "25",
      docMaxCharsPerFile: "12000",
      docTotalMaxChars: "60000",
    });
    expect(allOk).toEqual({
      valid: true,
      values: { docMaxFiles: 25, docMaxCharsPerFile: 12000, docTotalMaxChars: 60000 },
      errors: {},
    });

    const allBad = validateAllDocLimits({
      docMaxFiles: "abc",
      docMaxCharsPerFile: "500",
      docTotalMaxChars: "200000",
    });
    expect(allBad.valid).toBe(false);
    expect(allBad.errors.docMaxFiles).toBeTruthy();
    expect(allBad.errors.docMaxCharsPerFile).toBeTruthy();
    expect(allBad.errors.docTotalMaxChars).toBeTruthy();
  });

  it("auto-reassigns primaryWorkspaceId when primary is deselected or demoted to docs_only", () => {
    const t1: WorkspaceTargetInput = {
      workspaceId: "wks_1",
      cwd: "/tmp/a",
      name: "a",
      projectName: "proj",
      isGit: true,
      targetRole: "full",
    };
    const t2: WorkspaceTargetInput = {
      workspaceId: "wks_2",
      cwd: "/tmp/b",
      name: "b",
      projectName: "proj",
      isGit: false,
      targetRole: "docs_only",
    };
    const t3: WorkspaceTargetInput = {
      workspaceId: "wks_3",
      cwd: "/tmp/c",
      name: "c",
      projectName: "proj",
      isGit: true,
      targetRole: "full",
    };

    // Keeps current full primary
    expect(reconcileTargetsAndPrimary([t1, t2, t3], "wks_3").primaryWorkspaceId).toBe("wks_3");

    // Demoting wks_1 to docs_only skips docs_only wks_2 and assigns wks_3
    const demoted = reconcileTargetsAndPrimary(
      [{ ...t1, targetRole: "docs_only" }, t2, t3],
      "wks_1",
    );
    expect(demoted.primaryWorkspaceId).toBe("wks_3");

    // Deselecting primary wks_1 skips docs_only wks_2 and assigns wks_3
    const deselected = reconcileTargetsAndPrimary([t2, t3], "wks_1");
    expect(deselected.primaryWorkspaceId).toBe("wks_3");

    // When only docs_only targets remain, primaryWorkspaceId becomes undefined
    expect(reconcileTargetsAndPrimary([t2], "wks_2").primaryWorkspaceId).toBeUndefined();
    expect(reconcileTargetsAndPrimary([], "wks_1").primaryWorkspaceId).toBeUndefined();
  });

  it("preserves templateRun.config.memory subfields when merging memoryOverride", () => {
    expect(buildMergedMemoryConfig(undefined, null)).toBeUndefined();
    expect(buildMergedMemoryConfig(undefined, true)).toEqual({ enabled: true });

    const templateMem = {
      enabled: true,
      hindsightEnabled: true,
      hindsightUrl: "http://custom-hindsight:8888/mcp",
      graphifyEnabled: false,
      graphifyUrl: "http://custom-graphify:8889/sse",
      scope: "debate_only" as const,
    };

    expect(buildMergedMemoryConfig(templateMem, null)).toEqual(templateMem);
    expect(buildMergedMemoryConfig(templateMem, false)).toEqual({
      ...templateMem,
      enabled: false,
    });
  });

  it("treats empty spec markdown as null spec and omitted specSeed", () => {
    const emptyRes = buildSpecSubmission({
      runTitle: "My Run",
      specTitle: "Ignored",
      specMarkdown: "   \n  ",
    });
    expect(emptyRes.specSeed).toBeUndefined();
    expect(emptyRes.spec).toBeNull();

    const existingSpec: SpecDocument = {
      id: "spec-1",
      title: "Initial Spec",
      markdown: "# Old",
      status: "ready",
      version: 2,
      updatedAt: "2026-12-18T00:00:00.000Z",
      source: "generated",
    };

    const updatedRes = buildSpecSubmission({
      runTitle: "My Run",
      specTitle: "Updated Spec",
      specMarkdown: "# Updated",
      existingSpec,
      now: "2026-12-18T01:00:00.000Z",
    });
    expect(updatedRes.specSeed).toEqual({
      title: "Updated Spec",
      markdown: "# Updated",
    });
    expect(updatedRes.spec).toEqual({
      id: "spec-1",
      title: "Updated Spec",
      markdown: "# Updated",
      status: "ready",
      version: 3,
      updatedAt: "2026-12-18T01:00:00.000Z",
      source: "user",
    });
  });

  it("filters workspace snapshots by search, repo kind, pinned state, and status", () => {
    const baseSnap: WorkspaceCardSnapshot = {
      workspaceId: "wks_wt",
      cwd: "/tmp/repo-wt",
      name: "feature-auth",
      projectName: "backend-api",
      isGit: true,
      branch: "feat/oauth",
      kind: "worktree",
      projectKind: "git",
      status: "running",
      indicator: "running",
      directory: "/tmp/repo-wt",
      labels: ["priority", "auth"],
      pinnedAt: "2026-12-18T00:00:00.000Z",
    };

    expect(
      matchesWorkspaceFilter(baseSnap, {
        search: "oauth",
        repo: "worktree",
        pinnedOnly: true,
        status: "running",
      }),
    ).toBe(true);

    expect(
      matchesWorkspaceFilter(baseSnap, {
        search: "#auth".slice(1),
        repo: "git",
        pinnedOnly: true,
        status: "all",
      }),
    ).toBe(true);

    expect(
      matchesWorkspaceFilter(baseSnap, {
        search: "",
        repo: "non_git",
        pinnedOnly: false,
        status: "all",
      }),
    ).toBe(false);

    expect(
      matchesWorkspaceFilter(
        { ...baseSnap, pinnedAt: null },
        {
          search: "",
          repo: "all",
          pinnedOnly: true,
          status: "all",
        },
      ),
    ).toBe(false);

    expect(
      matchesWorkspaceFilter(baseSnap, {
        search: "",
        repo: "all",
        pinnedOnly: false,
        status: "failed",
      }),
    ).toBe(false);
  });

  it("identifies terminal run statuses eligible for edit and rerun", () => {
    expect(isTerminalRunStatus("completed")).toBe(true);
    expect(isTerminalRunStatus("failed")).toBe(true);
    expect(isTerminalRunStatus("canceled")).toBe(true);
    expect(isTerminalRunStatus("queued")).toBe(false);
    expect(isTerminalRunStatus("reading_docs")).toBe(false);
    expect(isTerminalRunStatus("debating")).toBe(false);
    expect(isTerminalRunStatus("awaiting_plan_approval")).toBe(false);
    expect(isTerminalRunStatus("executing")).toBe(false);
    expect(isTerminalRunStatus("awaiting_final_approval")).toBe(false);
  });

  it("resolves sourceRunId lineage and degrades gracefully when source run is missing", () => {
    expect(resolveSourceRunLink(undefined, [])).toEqual({ kind: "none" });
    expect(resolveSourceRunLink("  ", [])).toEqual({ kind: "none" });
    expect(resolveSourceRunLink("ade-1", undefined)).toEqual({
      kind: "loading",
      runId: "ade-1",
    });
    expect(
      resolveSourceRunLink("ade-1", [
        { id: "ade-1", title: "Original Run" },
        { id: "ade-2", title: "Rerun" },
      ]),
    ).toEqual({
      kind: "available",
      runId: "ade-1",
      title: "Original Run",
    });
    expect(
      resolveSourceRunLink("ade-evicted", [{ id: "ade-2", title: "Rerun" }]),
    ).toEqual({
      kind: "missing",
      runId: "ade-evicted",
    });
  });
});

import { COMMIT_TYPE_OPTIONS, dependencyWaitTitles, GATE_POLICY_OPTIONS, importRequestFromText, parseDependsOnInput, queueSections, relativeTime } from "../client/lib/queue-helpers";
import type { AdeRunSummary } from "../shared/contracts";

describe("queue helpers (Continuous Mode)", () => {
  const summary = (id: string, status: AdeRunSummary["status"], extra: Partial<AdeRunSummary> = {}): AdeRunSummary => ({
    id,
    title: id,
    goal: id,
    status,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    targetCount: 1,
    targetNames: ["p/w"],
    currentRound: 0,
    maxRounds: 3,
    consensusReached: false,
    taskCount: 0,
    completedTaskCount: 0,
    hasPendingGate: false,
    ...extra,
  });

  it("splits runs into working / waiting / gates and follows the scheduler order", () => {
    const runs = [
      summary("a", "queued", { priority: 2, queuedAt: "2026-12-20T00:00:01.000Z" }),
      summary("b", "queued", { priority: 9, queuedAt: "2026-12-20T00:00:02.000Z" }),
      summary("c", "executing", { startedAt: "2026-12-20T00:01:00.000Z" }),
      summary("d", "awaiting_plan_approval", { hasPendingGate: true }),
      summary("e", "completed"),
      // Approved at the gate, now waiting for a slot.
      summary("f", "awaiting_final_approval", { hasPendingGate: false, priority: 1 }),
    ];
    const fallback = queueSections(runs, null);
    expect(fallback.waiting.map((r) => r.id)).toEqual(["b", "a", "f"]);
    expect(fallback.working.map((r) => r.id)).toEqual(["c"]);
    expect(fallback.gates.map((r) => r.id)).toEqual(["d"]);

    const ordered = queueSections(runs, {
      paused: false,
      consecutiveFailures: 0,
      maxActiveRuns: 1,
      activeRunIds: ["c"],
      waitingRunIds: ["f", "a", "b"],
      waitingOnDependencyRunIds: [],
      gateRunIds: ["d"],
      engineReady: true,
    });
    expect(ordered.waiting.map((r) => r.id)).toEqual(["f", "a", "b"]);
  });

  it("formats relative times and lists every gate policy", () => {
    const now = Date.parse("2026-12-20T12:00:00.000Z");
    expect(relativeTime("2026-12-20T11:59:50.000Z", now)).toBe("vừa xong");
    expect(relativeTime("2026-12-20T11:55:00.000Z", now)).toBe("5 phút trước");
    expect(relativeTime("2026-12-20T09:00:00.000Z", now)).toBe("3 giờ trước");
    expect(relativeTime("2026-12-17T12:00:00.000Z", now)).toBe("3 ngày trước");
    expect(relativeTime("nope", now)).toBe("");
    expect(GATE_POLICY_OPTIONS.map((o) => o.value)).toEqual(["manual", "review_plan", "auto_if_green", "full_auto"]);
  });

  it("resolves dependency wait titles for queue rows, falling back to the run id", () => {
    const run = summary("b", "queued");
    const queue = {
      paused: false,
      consecutiveFailures: 0,
      maxActiveRuns: 6,
      activeRunIds: ["a"],
      waitingRunIds: [],
      waitingOnDependencyRunIds: [
        { runId: "b", waitingOnRunIds: ["a", "archived_pred"] },
        { runId: "other", waitingOnRunIds: ["a"] },
      ],
      gateRunIds: [],
      engineReady: true,
    };
    const titles = new Map([["a", "First job"]]);
    expect(dependencyWaitTitles(run, queue, (id) => titles.get(id))).toEqual(["First job", "archived_pred"]);
    expect(dependencyWaitTitles(summary("other", "queued"), queue, (id) => titles.get(id))).toEqual(["First job"]);
    expect(dependencyWaitTitles(summary("c", "queued"), queue, (id) => titles.get(id))).toEqual([]);
    expect(dependencyWaitTitles(run, null, (id) => titles.get(id))).toEqual([]);
  });

  it("parses the Quick-add dependsOn field into a deduped id list", () => {
    expect(parseDependsOnInput("")).toEqual([]);
    expect(parseDependsOnInput("   \n ,  ")).toEqual([]);
    expect(parseDependsOnInput("run_abc")).toEqual(["run_abc"]);
    expect(parseDependsOnInput("run_a, run_b\nrun_c;run_a")).toEqual(["run_a", "run_b", "run_c"]);
    expect(parseDependsOnInput("job-1 job-2  job-1")).toEqual(["job-1", "job-2"]);
  });
});

describe("import box", () => {
  it("treats a single path-like line as a host file, anything else as content", () => {
    expect(importRequestFromText("  ", null)).toBeNull();
    expect(importRequestFromText("/home/me/backlog.csv", null)).toEqual({ path: "/home/me/backlog.csv" });
    expect(importRequestFromText("~/jobs.json", "json")).toEqual({ path: "~/jobs.json", format: "json" });
    expect(importRequestFromText("./todo.md", null)).toEqual({ path: "./todo.md" });
    expect(importRequestFromText("title,goal\nA,B", "csv")).toEqual({ content: "title,goal\nA,B", format: "csv" });
    expect(importRequestFromText("/not-a-job-file.txt", null)).toEqual({ content: "/not-a-job-file.txt" });
    expect(COMMIT_TYPE_OPTIONS[0]).toEqual({ value: null, label: "Tự động" });
  });
});
