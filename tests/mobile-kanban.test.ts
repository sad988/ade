import { describe, expect, it } from "vitest";
import {
  buildSubmitJobInput,
  buildUpdateRunInput,
  canSubmitJobForm,
  columnIndexForOffset,
  compactPriorityLabel,
  eligibleDependencies,
  emptyColumnText,
  loopCountsText,
  mobileCardMeta,
  mobileLoopStatus,
  moreOptionsSummary,
  moveTodoPlan,
  moveToTopPlan,
  pendingApprovalStrip,
  PRIORITY_PRESETS,
  prioritySegmentValue,
  reorderPlanForIndex,
  resolveActiveColumn,
  resolvePriority,
  sortInsertIndex,
  tabScrollTarget,
  type MobileJobFormState,
} from "../client/lib/mobile-kanban-helpers";
import { dropTargetForInsertIndex, todoDropPlan } from "../client/lib/kanban-helpers";
import type {
  AdeRunSummary,
  LoopPingResult,
  QueueState,
} from "../shared/contracts";

const summary = (
  id: string,
  status: AdeRunSummary["status"],
  extra: Partial<AdeRunSummary> = {},
): AdeRunSummary => ({
  id,
  title: `title-${id}`,
  goal: `goal-${id}`,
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
  maxActiveRuns: 6,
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
  limit: 6,
  waitingCount: 0,
  ...overrides,
});

const form = (overrides: Partial<MobileJobFormState> = {}): MobileJobFormState => ({
  goal: "  Làm việc X  ",
  projectId: "proj-1",
  priority: 5,
  priorityTouched: false,
  priorityChoice: null,
  gatePolicy: null,
  templateId: null,
  commitType: null,
  dependsOn: [],
  ...overrides,
});

describe("mobileLoopStatus", () => {
  it("labels every loop state, and 'Đang chạy 24/7' only when active", () => {
    expect(mobileLoopStatus(queue(), ping())).toMatchObject({
      state: "active",
      label: "Đang chạy 24/7",
      tone: "success",
    });
    expect(mobileLoopStatus(queue({ paused: true }), ping())).toMatchObject({
      state: "paused",
      label: "Đã tạm dừng",
      tone: "warning",
    });
    expect(
      mobileLoopStatus(queue({ paused: true, pausedReason: "3 jobs failed in a row" }), ping()),
    ).toMatchObject({ state: "breaker", label: "Ngắt mạch lỗi", tone: "danger" });
    expect(mobileLoopStatus(null, ping())).toMatchObject({
      state: "waiting",
      label: "Chờ kích hoạt đầu tiên",
      tone: "muted",
    });
    for (const state of ["paused", "breaker", "waiting"] as const) {
      const q =
        state === "paused"
          ? queue({ paused: true })
          : state === "breaker"
            ? queue({ paused: true, pausedReason: "2 jobs failed in a row" })
            : null;
      expect(mobileLoopStatus(q, ping()).label).not.toBe("Đang chạy 24/7");
    }
  });
});

describe("loopCountsText", () => {
  it("formats counts and the loading state", () => {
    expect(loopCountsText(null)).toBe("Đang tải…");
    expect(
      loopCountsText(queue({ activeRunIds: ["a", "b"], maxActiveRuns: 6, waitingRunIds: ["c"] })),
    ).toBe("2/6 chạy, 1 chờ");
  });
});

describe("pendingApprovalStrip", () => {
  it("counts only runs with a pending gate in an awaiting status", () => {
    const runs = [
      summary("plan", "awaiting_plan_approval", { hasPendingGate: true }),
      summary("final", "awaiting_final_approval", { hasPendingGate: true }),
      summary("stale", "awaiting_plan_approval", { hasPendingGate: false }),
      summary("exec", "executing", { hasPendingGate: true }),
      summary("todo", "queued"),
    ];
    const strip = pendingApprovalStrip(runs);
    expect(strip.count).toBe(2);
    expect(strip.planOnly).toBe(false);
    expect(strip.runs.map((r) => r.id)).toEqual(["plan", "final"]);
  });

  it("is plan-only when every pending gate is a plan gate", () => {
    const strip = pendingApprovalStrip([
      summary("a", "awaiting_plan_approval", { hasPendingGate: true }),
      summary("b", "awaiting_plan_approval", { hasPendingGate: true }),
    ]);
    expect(strip.count).toBe(2);
    expect(strip.planOnly).toBe(true);
  });

  it("is empty at zero", () => {
    expect(pendingApprovalStrip([summary("x", "queued")])).toMatchObject({
      count: 0,
      planOnly: true,
      runs: [],
    });
  });
});

describe("pager/tab math", () => {
  it("columnIndexForOffset clamps and round-trips page starts", () => {
    expect(columnIndexForOffset(0, 390, 7)).toBe(0);
    expect(columnIndexForOffset(390, 390, 7)).toBe(1);
    expect(columnIndexForOffset(390 * 6 + 10, 390, 7)).toBe(6);
    expect(columnIndexForOffset(99999, 390, 7)).toBe(6);
    expect(columnIndexForOffset(-50, 390, 7)).toBe(0);
    expect(columnIndexForOffset(100, 0, 7)).toBe(0);
    expect(columnIndexForOffset(100, 390, 0)).toBe(0);
    for (let i = 0; i < 7; i++) {
      expect(columnIndexForOffset(i * 390, 390, 7)).toBe(i);
    }
  });

  it("resolveActiveColumn keeps a visible id and falls back safely", () => {
    const ids = ["todo", "reading_docs", "debating", "awaiting_approval", "executing", "done"] as const;
    expect(resolveActiveColumn(ids, "done", "todo")).toBe("done");
    // failed column hidden while it was active → preferred fallback
    expect(resolveActiveColumn(ids, "failed" as never, "todo")).toBe("todo");
    // todo itself hidden (defensive) → first column
    expect(resolveActiveColumn(["done", "failed"], "todo" as never, "todo" as never)).toBe("done");
    // unknown current → preferred
    expect(resolveActiveColumn(ids, "nope" as never, "todo")).toBe("todo");
    // zero columns
    expect(resolveActiveColumn([], "todo", "todo")).toBeNull();
  });

  it("tabScrollTarget centers and clamps", () => {
    // content narrower than strip → no scroll
    expect(tabScrollTarget(0, 80, 300, 200)).toBe(0);
    // centered on second tab
    const target = tabScrollTarget(120, 80, 300, 800);
    expect(target).toBe(120 + 40 - 150);
    // clamped at both ends
    expect(tabScrollTarget(0, 80, 300, 800)).toBe(0);
    expect(tabScrollTarget(790, 80, 300, 800)).toBe(500);
  });
});

describe("priority labels, presets and resolvePriority", () => {
  it("compactPriorityLabel uses prototype tiers", () => {
    expect(compactPriorityLabel(9)).toBe("P9 Cao");
    expect(compactPriorityLabel(7)).toBe("P7 Cao");
    expect(compactPriorityLabel(4)).toBe("P4 Thường");
    expect(compactPriorityLabel(2)).toBe("P2 Thấp");
    expect(compactPriorityLabel(0)).toBe("P0 Thấp");
    expect(compactPriorityLabel(undefined)).toBe("P5 Thường");
  });

  it("PRIORITY_PRESETS are 2/5/8 and prioritySegmentValue only matches them", () => {
    expect(PRIORITY_PRESETS.map((p) => p.priority)).toEqual([2, 5, 8]);
    expect(prioritySegmentValue(2)).toBe("low");
    expect(prioritySegmentValue(5)).toBe("medium");
    expect(prioritySegmentValue(8)).toBe("high");
    for (const p of [0, 1, 3, 4, 6, 7, 9]) {
      expect(prioritySegmentValue(p)).toBeNull();
    }
    expect(prioritySegmentValue(undefined)).toBe("medium");
  });

  it("resolvePriority keeps untouched custom values and honors a touched choice", () => {
    expect(resolvePriority(7, false, null)).toBe(7);
    expect(resolvePriority(7, false, 8)).toBe(7);
    expect(resolvePriority(7, true, 8)).toBe(8);
    expect(resolvePriority(5, true, null)).toBe(5);
    for (let p = 0; p <= 9; p++) {
      expect(resolvePriority(p, false, null)).toBe(p);
    }
  });
});

describe("mobileCardMeta", () => {
  const titleOf = (id: string) => (id === "dep-1" ? "Việc phụ thuộc" : id === "dep-2" ? "Việc hai" : undefined);

  it("builds the compact meta from real fields only", () => {
    const run = summary("r1", "executing", {
      priority: 7,
      taskCount: 4,
      completedTaskCount: 1,
      formalProved: 2,
      formalTotal: 5,
      targetNames: ["Alpha/api"],
      updatedAt: "2026-12-20T00:00:00.000Z",
    });
    const meta = mobileCardMeta(run, {
      column: "executing",
      nowMs: Date.parse("2026-12-20T01:00:00.000Z"),
    });
    expect(meta.title).toBe("title-r1");
    expect(meta.progress).toEqual({ done: 1, total: 4 });
    expect(meta.project).toBe("Alpha");
    expect(meta.priorityLabel).toBeNull();
    expect(meta.formalLabel).toBe("∀ 2/5");
    expect(meta.time).toBe("1 giờ trước");
    expect(meta.waitingOn).toBeNull();
  });

  it("guards progress: only executing with taskCount > 0", () => {
    expect(
      mobileCardMeta(summary("a", "executing", { taskCount: 0 }), { column: "executing" }).progress,
    ).toBeNull();
    expect(
      mobileCardMeta(summary("b", "queued", { taskCount: 3, completedTaskCount: 1 }), {
        column: "todo",
      }).progress,
    ).toBeNull();
    expect(
      mobileCardMeta(summary("c", "executing", { taskCount: 3, completedTaskCount: 3 }), {
        column: "executing",
      }).progress,
    ).toEqual({ done: 3, total: 3 });
  });

  it("shows priority, waiting position and dependency text on TODO only", () => {
    const run = summary("t1", "queued", { priority: 8 });
    const meta = mobileCardMeta(run, {
      column: "todo",
      waitingPosition: 2,
      waitingIds: ["dep-1", "dep-2"],
      titleOf,
    });
    expect(meta.priorityLabel).toBe("P8 Cao");
    expect(meta.waitingPosition).toBe(2);
    expect(meta.waitingOn).toBe("Chờ Việc phụ thuộc, Việc hai xong");

    const unknown = mobileCardMeta(run, {
      column: "todo",
      waitingIds: ["dep-1", "gone"],
      titleOf,
    });
    expect(unknown.waitingOn).toBe("Chờ 2 việc khác xong");

    const nonTodo = mobileCardMeta(run, {
      column: "done",
      waitingPosition: 9,
      waitingIds: ["dep-1"],
      titleOf,
    });
    expect(nonTodo.priorityLabel).toBeNull();
    expect(nonTodo.waitingPosition).toBe(9); // position is caller-controlled, meta passes it through
    expect(nonTodo.waitingOn).toBeNull();
  });
});

describe("reorder plans", () => {
  const ids = ["a", "b", "c", "d"];

  it("moveTodoPlan moves one slot and is null at the boundaries", () => {
    expect(moveTodoPlan(ids, "b", -1)).toEqual({
      kind: "reorder",
      targetRunId: "a",
      position: "before",
    });
    expect(moveTodoPlan(ids, "b", 1)).toEqual({
      kind: "reorder",
      targetRunId: "c",
      position: "after",
    });
    expect(moveTodoPlan(ids, "a", -1)).toBeNull();
    expect(moveTodoPlan(ids, "d", 1)).toBeNull();
    expect(moveTodoPlan(ids, "zzz", -1)).toBeNull();
  });

  it("moveToTopPlan moves to index 0 and is null when already first", () => {
    const plan = moveToTopPlan(ids, "c");
    expect(plan?.kind).toBe("reorder");
    expect(moveToTopPlan(ids, "a")).toBeNull();
    expect(moveToTopPlan(ids, "zzz")).toBeNull();
    expect(moveToTopPlan(["only"], "only")).toBeNull();
  });

  it("reorderPlanForIndex lands the run at the target index", () => {
    const applyPlan = (order: string[], runId: string, plan: ReturnType<typeof reorderPlanForIndex>) => {
      expect(plan?.kind).toBe("reorder");
      if (plan?.kind !== "reorder") return order;
      const rest = order.filter((id) => id !== runId);
      const ti = rest.indexOf(plan.targetRunId);
      const out = [...rest];
      out.splice(plan.position === "before" ? ti : ti + 1, 0, runId);
      return out;
    };
    for (const [runId, t] of [
      ["a", 3],
      ["d", 0],
      ["b", 3],
      ["c", 0],
      ["b", 2],
    ] as const) {
      const plan = reorderPlanForIndex(ids, runId, t);
      const result = applyPlan(ids, runId, plan);
      expect(result[t]).toBe(runId);
      expect([...result].sort()).toEqual([...ids].sort());
    }
    expect(reorderPlanForIndex(ids, "b", 1)).toBeNull(); // same slot
    expect(reorderPlanForIndex(ids, "b", 99)).not.toBeNull(); // clamps to end
    expect(reorderPlanForIndex(ids, "zzz", 0)).toBeNull();
    expect(reorderPlanForIndex(["solo"], "solo", 0)).toBeNull();
  });

  it("sortInsertIndex follows the drag in row pitches", () => {
    expect(sortInsertIndex(0, 1, 5, 64)).toBe(1);
    expect(sortInsertIndex(70, 1, 5, 64)).toBe(2);
    expect(sortInsertIndex(-70, 1, 5, 64)).toBe(0);
    expect(sortInsertIndex(9999, 1, 5, 64)).toBe(4);
    expect(sortInsertIndex(-9999, 1, 5, 64)).toBe(0);
    expect(sortInsertIndex(10, 0, 0, 64)).toBe(0);
  });
});

describe("dropTargetForInsertIndex equivalence", () => {
  it("matches the inline logic the desktop applyDrop used", () => {
    const others = ["x", "y", "z"];
    const legacy = (insertIndex: number) => {
      let hoverRunId: string | null = null;
      let position: "before" | "after" | null = null;
      if (insertIndex < others.length) {
        hoverRunId = others[insertIndex]!;
        position = "before";
      } else if (others.length > 0) {
        hoverRunId = others[others.length - 1]!;
        position = "after";
      }
      return { hoverRunId, position };
    };
    // insertIndex only ever comes from the drag path: 0..others.length.
    for (let i = 0; i <= others.length + 2; i++) {
      expect(dropTargetForInsertIndex(others, i)).toEqual(legacy(i));
    }
    expect(dropTargetForInsertIndex([], 0)).toEqual({ hoverRunId: null, position: null });
    expect(dropTargetForInsertIndex([], 3)).toEqual({ hoverRunId: null, position: null });
  });

  it("todoDropPlan still resolves the extracted target", () => {
    const order = ["a", "b", "c"];
    const { hoverRunId, position } = dropTargetForInsertIndex(["a", "b"], 0);
    expect(todoDropPlan(order, "c", hoverRunId, position)).toEqual({
      kind: "reorder",
      targetRunId: "a",
      position: "before",
    });
  });
});

describe("eligibleDependencies", () => {
  it("excludes itself and finished/failed runs, ordered active → queued → rest", () => {
    const runs = [
      summary("self", "queued"),
      summary("done", "completed"),
      summary("bad", "failed"),
      summary("cxl", "canceled"),
      summary("q1", "queued"),
      summary("w1", "executing"),
      summary("g1", "awaiting_plan_approval"),
      summary("d1", "debating"),
      summary("q2", "queued"),
    ];
    const out = eligibleDependencies(runs, "self").map((r) => r.id);
    expect(out).toEqual(["w1", "d1", "q1", "q2", "g1"]);
    // self excluded even without selfId filtering of others
    expect(eligibleDependencies(runs).map((r) => r.id)).toContain("self");
    expect(eligibleDependencies(runs, "self")).not.toContainEqual(
      expect.objectContaining({ id: "self" }),
    );
  });
});

describe("job form payloads", () => {
  it("canSubmitJobForm requires goal and project", () => {
    expect(canSubmitJobForm(form())).toBe(true);
    expect(canSubmitJobForm(form({ goal: "   " }))).toBe(false);
    expect(canSubmitJobForm(form({ projectId: null }))).toBe(false);
  });

  it("buildSubmitJobInput omits optional fields when unset", () => {
    const payload = buildSubmitJobInput(form({ goal: "  Mục tiêu nhiều\n dòng  " }));
    expect(payload).toEqual({
      goal: "Mục tiêu nhiều\n dòng",
      title: "Mục tiêu nhiều",
      projectId: "proj-1",
      priority: 5,
      knowledgePaths: [],
      referenceUrls: [],
      source: "ui",
    });
    expect(payload).not.toHaveProperty("gatePolicy");
    expect(payload).not.toHaveProperty("template");
    expect(payload).not.toHaveProperty("commitType");
    expect(payload).not.toHaveProperty("dependsOn");
  });

  it("buildSubmitJobInput includes fields only when set", () => {
    const payload = buildSubmitJobInput(
      form({
        gatePolicy: "full_auto",
        templateId: "tpl-1",
        commitType: "fix",
        dependsOn: ["r1", "r2"],
        priority: 8,
        priorityTouched: true,
        priorityChoice: 8,
      }),
    );
    expect(payload.gatePolicy).toBe("full_auto");
    expect(payload.template).toBe("tpl-1");
    expect(payload.commitType).toBe("fix");
    expect(payload.dependsOn).toEqual(["r1", "r2"]);
    expect(payload.priority).toBe(8);
  });

  it("template priority 7 survives unless the user picks a preset", () => {
    // Template applied a custom priority: baseline 7, untouched.
    const untouched = buildSubmitJobInput(
      form({ priority: 7, priorityTouched: false, priorityChoice: null, templateId: "tpl" }),
    );
    expect(untouched.priority).toBe(7);
    // User then picks the "Cao" preset (8).
    const touched = buildSubmitJobInput(
      form({ priority: 7, priorityTouched: true, priorityChoice: 8, templateId: "tpl" }),
    );
    expect(touched.priority).toBe(8);
  });

  it("buildUpdateRunInput preserves an untouched priority for every value 0..9", () => {
    const run = summary("run-1", "queued", { priority: 4 });
    for (let p = 0; p <= 9; p++) {
      const r = { ...run, priority: p };
      const out = buildUpdateRunInput(r, form({ priority: p, priorityTouched: false }));
      expect(out).toEqual({
        runId: "run-1",
        goal: "Làm việc X",
        title: "Làm việc X",
        priority: p,
      });
    }
    // Touched → preset choice wins.
    expect(
      buildUpdateRunInput(run, form({ priority: 4, priorityTouched: true, priorityChoice: 2 }))
        .priority,
    ).toBe(2);
  });

  it("moreOptionsSummary summarizes the collapsed accordion", () => {
    expect(moreOptionsSummary(form())).toBe("Theo dự án, commit tự động, mẫu không");
    expect(
      moreOptionsSummary(
        form({ gatePolicy: "manual", commitType: "docs", templateId: "t1", dependsOn: ["a", "b"] }),
        "Mẫu X",
      ),
    ).toBe("Thủ công, commit docs, mẫu Mẫu X, chờ 2 việc");
  });
});

describe("emptyColumnText", () => {
  it("uses the column label", () => {
    expect(emptyColumnText("TODO")).toBe("Không có việc nào ở cột TODO.");
  });
});
