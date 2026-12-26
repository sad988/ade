import { describe, expect, it } from "vitest";
import { withAlpha } from "../client/lib/ui-tokens";
import {
  countRunsByLane,
  filterRuns,
  progressRatio,
  runLaneOf,
} from "../client/lib/run-board-helpers";
import type { RunStatus } from "../shared/contracts";

describe("withAlpha", () => {
  it("expands #rgb and #rrggbb into rgba()", () => {
    expect(withAlpha("#f00", 0.5)).toBe("rgba(255, 0, 0, 0.5)");
    expect(withAlpha("#ff0000", 0.25)).toBe("rgba(255, 0, 0, 0.25)");
    expect(withAlpha("#0F0", 1)).toBe("rgba(0, 255, 0, 1)");
  });

  it("re-alphas rgb() and rgba() input", () => {
    expect(withAlpha("rgb(10, 20, 30)", 0.5)).toBe("rgba(10, 20, 30, 0.5)");
    expect(withAlpha("rgba(10, 20, 30, 0.9)", 0.3)).toBe("rgba(10, 20, 30, 0.3)");
  });

  it("clamps alpha into [0, 1]", () => {
    expect(withAlpha("#000000", 2)).toBe("rgba(0, 0, 0, 1)");
    expect(withAlpha("#000000", -1)).toBe("rgba(0, 0, 0, 0)");
  });

  it("returns unrecognized colors unchanged", () => {
    expect(withAlpha("red", 0.5)).toBe("red");
    expect(withAlpha("var(--x)", 0.5)).toBe("var(--x)");
    expect(withAlpha("", 0.5)).toBe("");
  });
});

describe("run lanes", () => {
  it("maps every run status to exactly one lane", () => {
    expect(runLaneOf({ status: "awaiting_final_approval" })).toBe("needs_action");
    expect(runLaneOf({ status: "queued" })).toBe("active");
    expect(runLaneOf({ status: "reading_docs" })).toBe("active");
    expect(runLaneOf({ status: "debating" })).toBe("active");
    expect(runLaneOf({ status: "executing" })).toBe("active");
    expect(runLaneOf({ status: "completed" })).toBe("done");
    expect(runLaneOf({ status: "failed" })).toBe("stopped");
    expect(runLaneOf({ status: "canceled" })).toBe("stopped");
  });

  it("puts a run with a question for the person among those that need action", () => {
    expect(runLaneOf({ status: "executing", askingCount: 1 })).toBe("needs_action");
  });

  it("counts runs per lane", () => {
    const runs: { status: RunStatus }[] = [
      { status: "awaiting_final_approval" },
      { status: "executing" },
      { status: "queued" },
      { status: "completed" },
      { status: "failed" },
    ];
    expect(countRunsByLane(runs)).toEqual({ needs_action: 1, active: 2, done: 1, stopped: 1 });
    expect(countRunsByLane([])).toEqual({ needs_action: 0, active: 0, done: 0, stopped: 0 });
  });

  it("filters by lane and search text", () => {
    const runs = [
      { id: "r1", title: "Fix login", goal: "sửa lỗi đăng nhập", status: "executing" as RunStatus },
      { id: "r2", title: "Docs polish", goal: "cập nhật tài liệu", status: "completed" as RunStatus },
      { id: "r3", title: "Login tests", goal: "thêm test", status: "awaiting_final_approval" as RunStatus },
    ];
    expect(filterRuns(runs, { lane: "active" }).map((r) => r.id)).toEqual(["r1"]);
    expect(filterRuns(runs, { lane: "all" })).toHaveLength(3);
    expect(filterRuns(runs, { search: "LOGIN" }).map((r) => r.id)).toEqual(["r1", "r3"]);
    expect(filterRuns(runs, { lane: "done", search: "docs" }).map((r) => r.id)).toEqual(["r2"]);
    expect(filterRuns(runs, {})).toHaveLength(3);
  });
});

describe("progressRatio", () => {
  it("returns the clamped fraction", () => {
    expect(progressRatio(1, 4)).toBe(0.25);
    expect(progressRatio(4, 4)).toBe(1);
    expect(progressRatio(5, 4)).toBe(1);
    expect(progressRatio(-1, 4)).toBe(0);
    expect(progressRatio(1, 0)).toBe(0);
    expect(progressRatio(1, -3)).toBe(0);
  });
});
