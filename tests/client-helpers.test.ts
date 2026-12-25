import { describe, expect, it } from "vitest";
import {
  buildMergedMemoryConfig,
  buildSpecSubmission,
  graphifyPathMappingsToText,
  isTerminalRunStatus,
  matchesWorkspaceFilter,
  parseGraphifyPathMappingsText,
  planFlowHint,
  reconcileTargetsAndPrimary,
  resolveSourceRunLink,
  speedModeHint,
  validateAllDocLimits,
  validateDocLimitField,
  type WorkspaceCardSnapshot,
} from "../client/lib/ade-helpers";
import { fastReviewSummary } from "../client/lib/fast-review-helpers";
import { type PipelineRunInput, pipelineStagesForRun } from "../client/lib/run-board-helpers";
import { projectBankSlugForPath } from "../shared/project-config";
import type { AdeRun, FastReviewState, SpecDocument, WorkspaceTargetInput } from "../shared/contracts";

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

import {
  canEditTodo,
  canEditTodoRun,
  graphifyStatusMeta,
  groupRunsByKanbanColumn,
  HINDSIGHT_BANK_CHECK_META,
  hindsightBankCheckMeta,
  isCircuitBreakerPause,
  KANBAN_LOOP_STATE_META,
  kanbanBoardColumns,
  kanbanDropAction,
  loopState,
  PRIORITY_OPTIONS,
  priorityBadgeLabel,
  priorityBadgeTone,
  priorityTier,
  priorityTierLabel,
  runMatchesProject,
  runProjectLabel,
  sortKanbanRuns,
  summarizeMemoryStatus,
  summarizeProjectPrefs,
  todoDropPlan,
  todoQueueBadges,
} from "../client/lib/kanban-helpers";
import type {
  LoopPingResult,
  ProjectMemoryStatus,
  ProjectPrefs,
  QueueState,
  UnstartedQueuedRunProbe,
} from "../shared/contracts";

describe("kanban board helpers", () => {
  const summary = (id: string, status: AdeRunSummary["status"], extra: Partial<AdeRunSummary> = {}): AdeRunSummary => ({
    id,
    title: id,
    goal: id,
    status,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    targetCount: 1,
    targetNames: ["Demo/ws"],
    currentRound: 0,
    maxRounds: 3,
    consensusReached: false,
    taskCount: 0,
    completedTaskCount: 0,
    hasPendingGate: false,
    ...extra,
  });

  const queue = (overrides: Partial<QueueState> = {}): QueueState => ({
    paused: false,
    consecutiveFailures: 0,
    maxActiveRuns: 2,
    activeRunIds: [],
    waitingRunIds: [],
    waitingOnDependencyRunIds: [],
    gateRunIds: [],
    engineReady: true,
    ...overrides,
  });

  const ping = (overrides: Partial<LoopPingResult> = {}): LoopPingResult => ({
    engineStarted: true,
    paused: false,
    failureStreak: 0,
    pauseQueueAfterFailures: 3,
    activeCount: 0,
    limit: 2,
    waitingCount: 0,
    ...overrides,
  });

  it("groups every status into its column and sorts TODO by priority then queue time", () => {
    const runs = [
      summary("low", "queued", { priority: 2, queuedAt: "2026-12-20T00:00:01.000Z" }),
      summary("hi", "queued", { priority: 9, queuedAt: "2026-12-20T00:00:02.000Z" }),
      summary("docs", "reading_docs", { startedAt: "2026-12-20T00:02:00.000Z" }),
      summary("plan", "awaiting_plan_approval", { hasPendingGate: true }),
      summary("exec", "executing"),
      summary("done", "completed"),
      summary("cxl", "canceled"),
    ];
    const grouped = groupRunsByKanbanColumn(runs);
    expect(grouped.todo.map((r) => r.id)).toEqual(["hi", "low"]);
    expect(grouped.reading_docs.map((r) => r.id)).toEqual(["docs"]);
    expect(grouped.awaiting_approval.map((r) => r.id)).toEqual(["plan"]);
    expect(grouped.executing.map((r) => r.id)).toEqual(["exec"]);
    expect(grouped.done.map((r) => r.id)).toEqual(["done"]);
    expect(grouped.failed.map((r) => r.id)).toEqual(["cxl"]);
    expect(grouped.debating).toEqual([]);
  });

  it("honors the scheduler waiting order over priority in the TODO column", () => {
    const runs = [
      summary("a", "queued", { priority: 9, queuedAt: "2026-12-20T00:00:02.000Z" }),
      summary("b", "queued", { priority: 1, queuedAt: "2026-12-20T00:00:01.000Z" }),
      summary("c", "queued", { priority: 5, queuedAt: "2026-12-20T00:00:03.000Z" }),
    ];
    const grouped = groupRunsByKanbanColumn(runs, { waitingOrder: ["b", "a", "c"] });
    expect(grouped.todo.map((r) => r.id)).toEqual(["b", "a", "c"]);
    // Without the queue order, priority wins.
    expect(groupRunsByKanbanColumn(runs).todo.map((r) => r.id)).toEqual(["a", "c", "b"]);
  });

  it("sorts working columns oldest-first and done/failed newest-first", () => {
    const runs = [
      summary("new", "executing", { startedAt: "2026-12-20T00:05:00.000Z" }),
      summary("old", "executing", { startedAt: "2026-12-20T00:01:00.000Z" }),
      summary("d1", "completed", { updatedAt: "2026-12-20T00:10:00.000Z" }),
      summary("d2", "completed", { updatedAt: "2026-12-20T00:20:00.000Z" }),
    ];
    const grouped = groupRunsByKanbanColumn(runs);
    expect(grouped.executing.map((r) => r.id)).toEqual(["old", "new"]);
    expect(grouped.done.map((r) => r.id)).toEqual(["d2", "d1"]);
  });

  it("kanbanBoardColumns toggles the failed column and filters by project", () => {
    const runs = [
      summary("a", "queued", { targetNames: ["Alpha/api"] }),
      summary("b", "failed", { targetNames: ["Beta/web"] }),
      summary("c", "completed", { targetNames: ["Alpha/batch"] }),
    ];
    const all = kanbanBoardColumns(runs);
    expect(all.map((c) => c.id)).toEqual([
      "todo",
      "reading_docs",
      "debating",
      "awaiting_approval",
      "executing",
      "done",
      "failed",
    ]);
    expect(all.find((c) => c.id === "failed")?.runs.map((r) => r.id)).toEqual(["b"]);

    const noFailed = kanbanBoardColumns(runs, { includeFailed: false });
    expect(noFailed.some((c) => c.id === "failed")).toBe(false);

    const alpha = kanbanBoardColumns(runs, { projectName: "Alpha" });
    expect(alpha.flatMap((c) => c.runs.map((r) => r.id)).sort()).toEqual(["a", "c"]);
  });

  it("sortKanbanRuns is a pure copy (does not mutate input)", () => {
    const runs = [summary("b", "queued", { priority: 1 }), summary("a", "queued", { priority: 9 })];
    const out = sortKanbanRuns("todo", runs);
    expect(out.map((r) => r.id)).toEqual(["a", "b"]);
    expect(runs.map((r) => r.id)).toEqual(["b", "a"]);
  });

  it("derives project labels and matches runs to a project filter", () => {
    expect(runProjectLabel(summary("x", "queued", { targetNames: ["My App/web"] }))).toBe("My App");
    expect(runProjectLabel(summary("x", "queued", { targetNames: [] }))).toBe("");
    expect(runMatchesProject(summary("x", "queued", { targetNames: ["Alpha/api"] }), "Alpha")).toBe(true);
    expect(runMatchesProject(summary("x", "queued", { targetNames: ["Alpha/api"] }), "Beta")).toBe(false);
    expect(runMatchesProject(summary("x", "queued"), null)).toBe(true);
    expect(runMatchesProject(summary("x", "queued"), "  ")).toBe(true);
  });
});

describe("priority badges", () => {
  it("maps priorities 0–9 to Vietnamese tiers", () => {
    expect(priorityTier(9)).toBe("critical");
    expect(priorityTier(8)).toBe("high");
    expect(priorityTier(7)).toBe("high");
    expect(priorityTier(5)).toBe("normal");
    expect(priorityTier(4)).toBe("normal");
    expect(priorityTier(3)).toBe("low");
    expect(priorityTier(0)).toBe("minimal");
    expect(priorityTierLabel(9)).toBe("Khẩn cấp");
    expect(priorityBadgeLabel(7)).toBe("P7 · Cao");
    expect(priorityBadgeLabel(undefined)).toBe("P5 · Bình thường");
    expect(priorityBadgeTone(9)).toBe("danger");
    expect(priorityBadgeTone(5)).toBe("accent");
    expect(priorityBadgeTone(1)).toBe("neutral");
    expect(PRIORITY_OPTIONS).toHaveLength(10);
    expect(PRIORITY_OPTIONS[9]).toEqual({ value: 9, label: "9 — Khẩn cấp" });
    expect(PRIORITY_OPTIONS[0]).toEqual({ value: 0, label: "0 — Rất thấp" });
  });
});

describe("24/7 loop status & TODO markers", () => {
  const queue = (overrides: Partial<QueueState> = {}): QueueState => ({
    paused: false,
    consecutiveFailures: 0,
    maxActiveRuns: 2,
    activeRunIds: [],
    waitingRunIds: [],
    waitingOnDependencyRunIds: [],
    gateRunIds: [],
    engineReady: true,
    ...overrides,
  });
  const ping = (overrides: Partial<LoopPingResult> = {}): LoopPingResult => ({
    engineStarted: true,
    paused: false,
    failureStreak: 0,
    pauseQueueAfterFailures: 3,
    activeCount: 0,
    limit: 2,
    waitingCount: 0,
    ...overrides,
  });

  it("reports waiting until the engine is ready", () => {
    expect(loopState(null)).toBe("waiting");
    expect(loopState(queue({ engineReady: false }))).toBe("waiting");
    expect(KANBAN_LOOP_STATE_META.waiting.label).toBe("Chờ kích hoạt đầu tiên");
  });

  it("reports active / paused / breaker states", () => {
    expect(loopState(queue())).toBe("active");
    expect(KANBAN_LOOP_STATE_META.active.label).toBe("Đang hoạt động 24/7");

    expect(loopState(queue({ paused: true, pausedReason: "Paused by user." }))).toBe("paused");
    expect(todoQueueBadges(queue({ paused: true, pausedReason: "Paused by user." }))).toEqual([
      { label: "Tạm dừng", tone: "warning" },
    ]);

    const breakerReason = "3 runs failed in a row; queue paused automatically. Check provider status.";
    expect(loopState(queue({ paused: true, pausedReason: breakerReason }))).toBe("breaker");
    expect(todoQueueBadges(queue({ paused: true, pausedReason: breakerReason }))).toEqual([
      { label: "Ngắt mạch lỗi", tone: "danger" },
    ]);
    expect(isCircuitBreakerPause(queue({ paused: true, pausedReason: breakerReason }))).toBe(true);

    // Ping fallback: failure streak at the threshold marks a breaker pause
    // even without the auto-pause reason text.
    const manualPause = queue({ paused: true, pausedReason: "maintenance" });
    expect(loopState(manualPause, ping({ failureStreak: 3, pauseQueueAfterFailures: 3 }))).toBe("breaker");
    expect(loopState(manualPause, ping({ failureStreak: 1, pauseQueueAfterFailures: 3 }))).toBe("paused");
    expect(loopState(manualPause)).toBe("paused");
    expect(isCircuitBreakerPause(queue({ paused: false }), ping({ failureStreak: 9 }))).toBe(false);

    // No badges while running.
    expect(todoQueueBadges(queue())).toEqual([]);
    expect(todoQueueBadges(null)).toEqual([]);
  });
});

describe("canEditTodo", () => {
  const fresh: UnstartedQueuedRunProbe & { id: string } = {
    id: "ade-1",
    status: "queued",
    startedAt: undefined,
    interruptedAt: undefined,
    decidedGate: undefined,
    activeRevision: undefined,
    currentRound: 0,
    debateMessages: [],
    forum: { threads: [], posts: [] },
    spec: null,
    executions: [],
    pendingGate: null,
    gateHistory: [],
  };
  const queue = (activeRunIds: string[] = []): QueueState => ({
    paused: false,
    consecutiveFailures: 0,
    maxActiveRuns: 2,
    activeRunIds,
    waitingRunIds: [],
    waitingOnDependencyRunIds: [],
    gateRunIds: [],
    engineReady: true,
  });

  it("allows editing only fresh unstarted queued runs without a slot", () => {
    expect(canEditTodo(fresh, false)).toBe(true);
    expect(canEditTodo(fresh, true)).toBe(false);
    expect(canEditTodo(null, false)).toBe(false);
    expect(canEditTodo(undefined, false)).toBe(false);
    expect(canEditTodo({ ...fresh, startedAt: "2026-01-01T00:00:00Z" }, false)).toBe(false);
    expect(canEditTodo({ ...fresh, status: "executing" }, false)).toBe(false);
    expect(canEditTodo({ ...fresh, status: "debating" }, false)).toBe(false);
  });

  it("canEditTodoRun resolves scheduler activity from the queue", () => {
    expect(canEditTodoRun(fresh, queue())).toBe(true);
    expect(canEditTodoRun(fresh, queue(["ade-1"]))).toBe(false);
    expect(canEditTodoRun(fresh, null)).toBe(true);
    expect(canEditTodoRun(null, queue())).toBe(false);
  });
});

describe("project config summaries", () => {
  const pref = (overrides: Partial<ProjectPrefs> = {}): ProjectPrefs => ({
    projectId: "prj_1",
    projectName: "Demo",
    rootPath: "/tmp/demo",
    knowledgePaths: [],
    referenceUrls: [],
    updatedAt: "2026-12-20T00:00:00.000Z",
    ...overrides,
  });

  it("returns no lines for missing or empty prefs", () => {
    expect(summarizeProjectPrefs(null)).toEqual([]);
    expect(summarizeProjectPrefs(undefined)).toEqual([]);
    expect(summarizeProjectPrefs(pref())).toEqual([]);
  });

  it("summarizes the plan flow only when the project sets it", () => {
    expect(summarizeProjectPrefs(pref({ execution: { planFlow: "staged" } }))).toEqual([
      "Tranh luận: kế hoạch theo chặng",
    ]);
    expect(summarizeProjectPrefs(pref({ execution: { planFlow: "classic" } }))).toEqual([
      "Tranh luận: kế hoạch một khối",
    ]);
  });

  it("summarizes the speed mode only when the project sets it", () => {
    expect(summarizeProjectPrefs(pref({ execution: { speedMode: "fast", maxReviewCycles: 1 } }))).toEqual([
      "Thực thi & cổng: chạy nhanh, 1 vòng duyệt",
    ]);
    expect(summarizeProjectPrefs(pref({ execution: { speedMode: "standard" } }))).toEqual([
      "Thực thi & cổng: chạy chuẩn",
    ]);
  });

  it("names the choices fast mode ignores, only when they apply", () => {
    const plain = speedModeHint("fast", "classic", "off");
    expect(plain).toContain("15 phút");
    expect(plain).not.toContain("bỏ qua");
    expect(speedModeHint("standard", "staged", "antt")).toBe(plain);
    expect(speedModeHint("fast", "staged", "off")).toMatch(/bỏ qua: .*"Theo chặng"\.$/);
    expect(speedModeHint("fast", "classic", "antt")).toMatch(/bỏ qua: Kiểm chứng AnTT\.$/);
    expect(speedModeHint("fast", "staged", "antt")).toMatch(/"Theo chặng"; Kiểm chứng AnTT\.$/);
  });

  it("warns that the staged flow needs the spec", () => {
    expect(planFlowHint("staged", "off")).toContain('sẽ chạy như "Một khối"');
    expect(planFlowHint("staged", "embedded")).not.toContain("Một khối");
    expect(planFlowHint("classic", "off")).not.toContain("Một khối");
  });

  it("summarizes every configured group in Vietnamese", () => {
    const lines = summarizeProjectPrefs(
      pref({
        knowledgePaths: ["/docs"],
        referenceUrls: ["https://example.com/spec"],
        debate: { maxDebateRounds: 4, specMode: "embedded" },
        execution: {
          gatePolicy: "review_plan",
          maxReviewCycles: 2,
          scalingMode: "auto",
          maxAutoConcurrency: 6,
          autoCreateWorktree: true,
          deliveryMode: "commit",
          agentPermissionMode: "autonomous",
        },
        docScan: { docMaxFiles: 40, docMaxCharsPerFile: 12000, docTotalMaxChars: 60000 },
        memory: {
          enabled: true,
          hindsightEnabled: true,
          hindsightBankMode: "per_project",
          hindsightAllowBankInit: false,
          graphifyEnabled: false,
          scope: "debate_only",
        },
        models: {
          proposer: { providerId: "p1", provider: "prov", model: "m1" },
          critic: "auto",
          executor: "legacy/model",
        },
      }),
    );
    expect(lines).toEqual([
      "Tài liệu: 1 đường dẫn, 1 URL",
      "Tranh luận: tối đa 4 vòng tranh luận, có đặc tả",
      "Thực thi & cổng: chính sách Duyệt kế hoạch; 2 vòng duyệt, song song tự động ≤6, tạo worktree, commit cục bộ, quyền autonomous",
      "Quét tài liệu: ≤40 file, ≤12000 ký tự/file, tổng ≤60000 ký tự",
      "Bộ nhớ: bật, Hindsight ngân hàng theo dự án (demo), Graphify tắt, phạm vi debate_only",
      "Mô hình riêng: 2/5 vai trò",
    ]);
  });

  it("only emits lines for groups that have saved values", () => {
    const lines = summarizeProjectPrefs(
      pref({
        memory: { enabled: false, hindsightAllowBankInit: false },
        models: { reviewer: "auto" },
      }),
    );
    expect(lines).toEqual(["Bộ nhớ: tắt"]);
  });

  it("flags the opt-in bank init and dedicated bank URL", () => {
    const lines = summarizeProjectPrefs(
      pref({
        memory: {
          enabled: true,
          hindsightEnabled: true,
          hindsightBankUrl: "http://bank:8888/mcp",
          hindsightAllowBankInit: true,
          graphifyEnabled: true,
        },
      }),
    );
    expect(lines[0]).toContain("Hindsight ngân hàng riêng");
    expect(lines[0]).toContain("cho phép khởi tạo ngân hàng trống");
    expect(lines[0]).toContain("Graphify bật");
  });

  it("labels the shared bank mode with the project tag note", () => {
    const lines = summarizeProjectPrefs(
      pref({
        rootPath: "/home/u/projects/TCI_CLM",
        memory: {
          enabled: true,
          hindsightEnabled: true,
          hindsightBankMode: "shared",
          hindsightAllowBankInit: false,
          graphifyEnabled: true,
        },
      }),
    );
    expect(lines[0]).toContain("Hindsight ngân hàng chung (gắn thẻ project)");
    expect(lines[0]).not.toContain("theo dự án");
  });

  it("derives the per-project bank slug from the project root, not a worktree", () => {
    const lines = summarizeProjectPrefs(
      pref({
        rootPath: "/home/u/projects/TCI_CLM/",
        memory: {
          enabled: true,
          hindsightEnabled: true,
          hindsightBankMode: "per_project",
          hindsightAllowBankInit: false,
          graphifyEnabled: true,
        },
      }),
    );
    expect(lines[0]).toContain("Hindsight ngân hàng theo dự án (tci-clm)");
  });

  it("labels an unset bank mode as inherited from the global settings", () => {
    const lines = summarizeProjectPrefs(
      pref({
        rootPath: "/home/u/projects/TCI_CLM",
        memory: { enabled: true, hindsightEnabled: true, hindsightAllowBankInit: false, graphifyEnabled: true },
      }),
    );
    expect(lines[0]).toContain("Hindsight ngân hàng theo cài đặt chung");
    expect(lines[0]).not.toContain("theo dự án");
    expect(lines[0]).not.toContain("ngân hàng chung");
  });
});

describe("memory status presentation", () => {
  it("maps graphify statuses to Vietnamese badges", () => {
    expect(graphifyStatusMeta("ready")).toEqual({ label: "Sẵn sàng", tone: "success" });
    expect(graphifyStatusMeta("missing")).toEqual({ label: "Chưa có", tone: "neutral" });
    expect(graphifyStatusMeta("unavailable")).toEqual({ label: "Không khả dụng", tone: "warning" });
    expect(graphifyStatusMeta(undefined)).toEqual({ label: "Chưa kiểm tra", tone: "neutral" });
  });

  it("maps hindsight bank checks and summarizes stored status", () => {
    expect(hindsightBankCheckMeta("okEmpty")).toEqual({ label: "Ngân hàng trống", tone: "warning" });
    expect(hindsightBankCheckMeta(undefined)).toBeNull();
    expect(HINDSIGHT_BANK_CHECK_META.error.tone).toBe("danger");

    const status: ProjectMemoryStatus = {
      projectId: "prj_1",
      hindsight: { bankCheck: "okWithMission", sharedBank: true },
      graphify: { status: "ready" },
      updatedAt: "2026-12-20T00:00:00.000Z",
    };
    expect(summarizeMemoryStatus(status)).toBe("Hindsight: ngân hàng sẵn sàng · Graphify: sẵn sàng");
    expect(summarizeMemoryStatus(null)).toBeNull();
  });
});

import {
  configLinesToList,
  emptyProjectConfigForm,
  parseConfigInt,
  pickerValueToRoleSelection,
  projectConfigFormFromPrefs,
  projectConfigFormIssues,
  projectConfigFormToSaveInput,
  roleSelectionPickerValue,
} from "../client/lib/project-config-form";

describe("project config form helpers", () => {
  const pref = (overrides: Partial<ProjectPrefs> = {}): ProjectPrefs => ({
    projectId: "prj_1",
    projectName: "Demo",
    rootPath: "/tmp/demo",
    knowledgePaths: [],
    referenceUrls: [],
    updatedAt: "2026-12-20T00:00:00.000Z",
    ...overrides,
  });
  const ids = { projectId: "prj_1", projectName: "Demo", rootPath: "/tmp/demo" };

  it("empty form defaults booleans to global defaults and clears optionals with null", () => {
    const input = projectConfigFormToSaveInput(emptyProjectConfigForm(), ids);
    expect(input.projectId).toBe("prj_1");
    expect(input.knowledgePaths).toEqual([]);
    // Global defaults (shared/settings.ts): safety features stay ON.
    expect(input.execution?.autoCreateWorktree).toBe(true);
    expect(input.execution?.autoApprovePermissions).toBe(true);
    expect(input.execution?.autoGuardPermissions).toBe(true);
    expect(input.memory?.enabled).toBe(true);
    expect(input.memory?.hindsightEnabled).toBe(true);
    expect(input.memory?.graphifyEnabled).toBe(true);
    expect(input.memory?.hindsightAllowBankInit).toBe(false);
    // Empty optional fields → null = clear any saved override.
    expect(input.debate).toEqual({ maxDebateRounds: null, specMode: null });
    expect(input.execution?.gatePolicy).toBeNull();
    expect(input.execution?.planFlow).toBeNull();
    expect(input.execution?.speedMode).toBeNull();
    expect(input.docScan?.docMaxFiles).toBeNull();
    expect(input.memory?.hindsightUrl).toBeNull();
    expect(input.memory?.hindsightBankMode).toBeNull();
    expect(input.memory?.hindsightBankUrl).toBeNull();
    expect(input.memory?.graphifyUrl).toBeNull();
    expect(input.memory?.scope).toBeNull();
    expect(input.models).toBeUndefined();
  });

  it("round-trips a fully populated prefs record through the form", () => {
    const stored = pref({
      knowledgePaths: ["/docs", "/more"],
      referenceUrls: ["https://ex.com"],
      debate: { maxDebateRounds: 4, specMode: "off" },
      execution: {
        gatePolicy: "full_auto",
        maxReviewCycles: 1,
        scalingMode: "auto",
        planFlow: "staged",
        speedMode: "fast",
        maxAutoConcurrency: 8,
        autoCreateWorktree: true,
        agentPermissionMode: "guarded",
        autoApprovePermissions: true,
        autoGuardPermissions: false,
        deliveryMode: "branch",
      },
      docScan: { docMaxFiles: 30, docMaxCharsPerFile: 8000, docTotalMaxChars: 40000 },
      memory: {
        enabled: true,
        hindsightEnabled: true,
        hindsightUrl: "http://hs:8888/mcp",
        hindsightBankMode: "shared",
        hindsightAllowBankInit: true,
        hindsightBankUrl: "http://bank:9999/mcp",
        graphifyEnabled: false,
        graphifyUrl: "http://g:9000/sse",
        scope: "execution_only",
      },
      models: {
        proposer: { providerId: "prov/m1", provider: "prov", model: "m1" },
        critic: "auto",
        executor: "legacy/model",
      },
    });

    const form = projectConfigFormFromPrefs(stored);
    expect(form.maxDebateRounds).toBe("4");
    expect(form.specMode).toBe("off");
    expect(form.gatePolicy).toBe("full_auto");
    expect(form.scalingMode).toBe("auto");
    expect(form.planFlow).toBe("staged");
    expect(form.speedMode).toBe("fast");
    expect(form.autoCreateWorktree).toBe(true);
    expect(form.agentPermissionMode).toBe("guarded");
    expect(form.deliveryMode).toBe("branch");
    expect(form.docMaxFiles).toBe("30");
    expect(form.hindsightBankMode).toBe("shared");
    expect(form.hindsightAllowBankInit).toBe(true);
    expect(form.hindsightBankUrl).toBe("http://bank:9999/mcp");
    expect(form.graphifyEnabled).toBe(false);
    expect(form.memoryScope).toBe("execution_only");
    expect(form.models.proposer).toEqual({ providerId: "prov/m1", provider: "prov", model: "m1" });
    expect(form.models.critic).toBe("auto");
    expect(form.models.executor).toBe("legacy/model");
    expect(form.models.reviewer).toBeUndefined();

    const input = projectConfigFormToSaveInput(form, ids);
    expect(input.knowledgePaths).toEqual(["/docs", "/more"]);
    expect(input.referenceUrls).toEqual(["https://ex.com"]);
    expect(input.debate).toEqual({ maxDebateRounds: 4, specMode: "off" });
    expect(input.execution).toMatchObject({
      gatePolicy: "full_auto",
      maxReviewCycles: 1,
      scalingMode: "auto",
      planFlow: "staged",
      speedMode: "fast",
      maxAutoConcurrency: 8,
      autoCreateWorktree: true,
      autoApprovePermissions: true,
      autoGuardPermissions: false,
      deliveryMode: "branch",
    });
    expect(input.docScan).toEqual({ docMaxFiles: 30, docMaxCharsPerFile: 8000, docTotalMaxChars: 40000 });
    expect(input.memory).toMatchObject({
      enabled: true,
      hindsightBankMode: "shared",
      hindsightAllowBankInit: true,
      hindsightBankUrl: "http://bank:9999/mcp",
      graphifyEnabled: false,
      scope: "execution_only",
    });
    expect(input.models?.proposer).toEqual({ providerId: "prov/m1", provider: "prov", model: "m1" });
    expect(input.models?.critic).toBe("auto");
    expect(input.models?.executor).toBe("legacy/model");
    expect(input.models?.reviewer).toBeUndefined();
  });

  it("clears emptied fields with null and rejects malformed numbers", () => {
    const form = emptyProjectConfigForm();
    form.maxDebateRounds = "  ";
    form.docMaxFiles = "abc"; // unparseable → null on save + reported as an issue
    form.hindsightUrl = "   ";
    const input = projectConfigFormToSaveInput(form, ids);
    expect(input.debate?.maxDebateRounds).toBeNull();
    expect(input.docScan?.docMaxFiles).toBeNull();
    expect(input.memory?.hindsightUrl).toBeNull();
    expect(projectConfigFormIssues(form)).toEqual(['Số file tối đa ("abc")']);
    expect(parseConfigInt("12.9")).toBeUndefined(); // decimals rejected, not truncated
    expect(parseConfigInt("12 files")).toBeUndefined();
    expect(parseConfigInt("-3")).toBeUndefined();
    expect(parseConfigInt("007")).toBe(7);
    expect(parseConfigInt("")).toBeUndefined();
    // Lists split on newlines only — commas inside paths/URLs are preserved.
    expect(configLinesToList(" /a \n/b, /c \n\n")).toEqual(["/a", "/b, /c"]);
  });

  it("maps role selections to picker values and back", () => {
    const providers = [
      { id: "prov/m1", provider: "prov", model: "m1", label: "M1", isDefault: false },
      { id: "prov/m2", provider: "prov", model: "m2", label: "M2", isDefault: true },
    ];
    expect(roleSelectionPickerValue(undefined)).toBe("auto");
    expect(roleSelectionPickerValue("auto")).toBe("auto");
    expect(roleSelectionPickerValue("prov/m1")).toBe("prov/m1");
    expect(roleSelectionPickerValue({ providerId: "prov/m2", provider: "prov", model: "m2" })).toBe("prov/m2");

    expect(pickerValueToRoleSelection("auto", providers)).toBe("auto");
    expect(pickerValueToRoleSelection("prov/m1", providers)).toEqual({
      providerId: "prov/m1",
      provider: "prov",
      model: "m1",
    });
    // Unknown id stays a legacy string so nothing is lost.
    expect(pickerValueToRoleSelection("other/x", providers)).toBe("other/x");
  });
});

describe("kanban drag-and-drop drop plans", () => {
  const ids = ["a", "b", "c", "d"];

  it("plans before/after drops onto another TODO card", () => {
    expect(todoDropPlan(ids, "a", "c", "before")).toEqual({
      kind: "reorder",
      targetRunId: "c",
      position: "before",
    });
    expect(todoDropPlan(ids, "d", "b", "after")).toEqual({
      kind: "reorder",
      targetRunId: "b",
      position: "after",
    });
  });

  it("treats drops on empty column space as append-at-end", () => {
    expect(todoDropPlan(ids, "a", null, null)).toEqual({
      kind: "reorder",
      targetRunId: "d",
      position: "after",
    });
    expect(todoDropPlan(["a"], "a", null, null)).toBeNull();
  });

  it("returns null for same-slot no-ops and self-hovers", () => {
    expect(todoDropPlan(ids, "a", "a", "before")).toBeNull();
    // a already sits before b: dropping "before b" changes nothing.
    expect(todoDropPlan(ids, "a", "b", "before")).toBeNull();
    // d already sits after c: dropping "after c" changes nothing.
    expect(todoDropPlan(ids, "d", "c", "after")).toBeNull();
    // but moving a after b is a real change.
    expect(todoDropPlan(ids, "a", "b", "after")?.kind).toBe("reorder");
  });

  it("rejects hovers outside the fresh TODO set", () => {
    expect(todoDropPlan(["a", "b"], "a", "zzz", "before")).toEqual({
      kind: "reject",
      reason: "Thẻ đích không còn trong cột TODO",
    });
  });

  it("kanbanDropAction only allows intra-TODO moves", () => {
    const base = { dragRunId: "a", orderedTodoIds: ids };
    expect(
      kanbanDropAction({ ...base, fromColumn: "todo", toColumn: "executing" }),
    ).toEqual({ kind: "reject", reason: expect.stringContaining("chỉ đổi cột") });
    expect(
      kanbanDropAction({ ...base, fromColumn: "done", toColumn: "todo" }),
    ).toEqual({ kind: "reject", reason: expect.stringContaining("TODO") });
    expect(
      kanbanDropAction({
        ...base,
        fromColumn: "todo",
        toColumn: "todo",
        hoverRunId: "c",
        position: "before",
      }),
    ).toEqual({ kind: "reorder", targetRunId: "c", position: "before" });
  });
});

describe("graphify path mappings text helpers", () => {
  it("round-trips mappings through the settings text format", () => {
    const mappings = [
      { hostPath: "~/projects", serverPath: "/workspace" },
      { hostPath: "/data/repos", serverPath: "/repos" },
    ];
    const text = graphifyPathMappingsToText(mappings);
    expect(text).toBe("~/projects=/workspace, /data/repos=/repos");
    expect(parseGraphifyPathMappingsText(text)).toEqual({ mappings, invalid: [] });
  });

  it("parses comma- and newline-separated pairs and reports malformed entries", () => {
    const res = parseGraphifyPathMappingsText(
      "~/projects=/workspace\n/bad-entry, /x=/y=", // first-'=' split: serverPath keeps the rest
    );
    expect(res.mappings).toEqual([
      { hostPath: "~/projects", serverPath: "/workspace" },
      { hostPath: "/x", serverPath: "/y=" },
    ]);
    expect(res.invalid).toEqual(["/bad-entry"]);
  });

  it("handles empty input", () => {
    expect(parseGraphifyPathMappingsText("")).toEqual({ mappings: [], invalid: [] });
    expect(parseGraphifyPathMappingsText("  , ,")).toEqual({ mappings: [], invalid: [] });
  });
});

describe("projectBankSlugForPath", () => {
  it("slugs the last path segment like init-ai-project.sh", () => {
    expect(projectBankSlugForPath("/home/u/projects/TCI_CLM")).toBe("tci-clm");
    expect(projectBankSlugForPath("/home/u/projects/TCI_CLM/")).toBe("tci-clm");
    expect(projectBankSlugForPath("C:\\work\\My Project.v2")).toBe("my-project-v2");
    expect(projectBankSlugForPath("")).toBe("");
    expect(projectBankSlugForPath("/")).toBe("");
  });
});

describe("fast mode review", () => {
  const review = (status: FastReviewState["status"], issues: string[] = []): FastReviewState => ({
    status,
    issues,
    updatedAt: "2026-12-25T00:00:00.000Z",
  });
  const text = (status: FastReviewState["status"], issues?: string[], runStatus: AdeRun["status"] = "executing") =>
    fastReviewSummary({ status: runStatus, fastReview: review(status, issues) })?.text;

  it("describes every state in one line", () => {
    expect(fastReviewSummary({ status: "executing" })).toBeNull();
    expect(text("reviewing")).toBe("Review chung: đang review");
    expect(text("fixing", ["a", "b"])).toBe("Review chung: đang sửa 2 vấn đề");
    expect(text("fixing")).toBe("Review chung: đang sửa theo góp ý");
    expect(text("confirming", ["a"])).toBe("Review chung: đang xác nhận");
    expect(text("approved", [], "completed")).toBe("Review chung: đã duyệt");
    expect(text("changes_requested", ["a"], "awaiting_final_approval")).toBe("Review chung: còn 1 vấn đề");
    expect(text("changes_requested")).toBe("Review chung: chưa được duyệt");
  });

  it("does not claim work goes on after the run stopped", () => {
    expect(text("reviewing", [], "canceled")).toBe("Review chung: dừng khi chưa xong");
    expect(text("changes_requested", ["a"], "failed")).toBe("Review chung: còn 1 vấn đề");
  });

  it("lists the issues only when they are what is left", () => {
    const at = (status: FastReviewState["status"]) =>
      fastReviewSummary({ status: "executing", fastReview: review(status, ["a"]) })?.issues;
    expect(at("fixing")).toEqual([]);
    expect(at("changes_requested")).toEqual(["a"]);
  });

  const stages = (status: AdeRun["status"], fastReview?: FastReviewState, speedMode: "fast" | "standard" = "fast") => {
    const run = {
      status,
      config: { requirePlanApproval: true, requireFinalApproval: true, speedMode },
      pendingGate: null,
      gateHistory: [{ kind: "plan", decision: "approved" }],
      executions: [{ status: "completed" }],
      tasksPlan: [{}],
      debateMessages: [],
      docs: [],
      fastReview,
    } as unknown as PipelineRunInput;
    return Object.fromEntries(pipelineStagesForRun(run).map((s) => [s.id, s]));
  };

  it("keeps the run in the execution stage while the review runs", () => {
    const live = stages("executing", review("reviewing"));
    expect(live.execute).toMatchObject({ status: "active", meta: "review chung" });
    expect(live.final_gate?.status).toBe("pending");
    expect(stages("executing").execute).not.toHaveProperty("meta");
  });

  it("places a stop during the review in the execution stage, not at the final gate", () => {
    for (const unsettled of [undefined, review("reviewing"), review("confirming")]) {
      expect(stages("failed", unsettled).execute?.status).toBe("failed");
      expect(stages("canceled", unsettled).final_gate?.status).toBe("pending");
    }
    expect(stages("canceled", review("changes_requested")).final_gate?.status).toBe("canceled");
    expect(stages("failed", undefined, "standard").final_gate?.status).toBe("failed");
  });
});
