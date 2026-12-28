import { describe, expect, it } from "vitest";
import {
  canEditWaiting,
  dropIndex,
  elapsedText,
  flowStrip,
  groupWork,
  outcomeText,
  pauseText,
  progressText,
  reorderPlan,
  sortFlows,
  stepMarks,
  waitText,
} from "../client/lib/work-helpers";
import type { QueueState } from "../shared/contracts";
import { summary } from "./support/run-summary";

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

describe("groupWork", () => {
  const runs = [
    summary("old", "completed", { updatedAt: "2026-12-20T01:00:00.000Z", projects: ["Alpha"] }),
    summary("new", "failed", { updatedAt: "2026-12-20T02:00:00.000Z", projects: ["Beta"] }),
    summary("asks", "executing", { askingCount: 2, projects: ["Alpha"] }),
    summary("works", "executing", { projects: ["Beta"] }),
    summary("result", "awaiting_final_approval", { hasPendingGate: true, projects: ["Alpha"] }),
    summary("waits", "queued", { projects: ["Alpha", "Beta"] }),
  ];
  const ids = (project: string | null) => Object.fromEntries(Object.entries(groupWork(runs, null, project)).map(([name, list]) => [name, list.map(({ id }: { id: string }) => id)]));

  it("lists a job with a question under the questions, and under the running ones while its other flows go on", () => {
    expect(ids(null)).toEqual({ asking: ["result", "asks"], running: ["asks", "works"], waiting: ["waits"], finished: ["new", "old"], archived: [] });
  });

  it("keeps the jobs of one project, also those that have no workspace yet", () => {
    expect(ids("Beta")).toEqual({ asking: [], running: ["works"], waiting: ["waits"], finished: ["new"], archived: [] });
  });

  it("takes jobs that were put away off the finished ones, but never one that runs again", () => {
    const archivedAt = "2026-12-21T00:00:00.000Z";
    const groups = groupWork([summary("away", "completed", { archivedAt }), summary("here", "completed"), summary("again", "executing", { archivedAt })], null, null);
    expect(groups.archived.map(({ id }) => id)).toEqual(["away"]);
    expect(groups.finished.map(({ id }) => id)).toEqual(["here"]);
    expect(groups.running.map(({ id }) => id)).toEqual(["again"]);
  });
});

describe("flow marks", () => {
  it("puts what is done first and shows nothing at work in a job that stopped", () => {
    const flowPhases = ["ready", "coding", "passed", "asking"] as const;
    expect(flowStrip({ status: "executing", flowPhases: [...flowPhases] })).toEqual(["passed", "working", "asking", "waiting"]);
    expect(flowStrip({ status: "failed", flowPhases: [...flowPhases] })).toEqual(["passed", "waiting", "waiting", "waiting"]);
    expect(flowStrip({ status: "queued" })).toEqual([]);
  });

  it("marks the four steps up to where a flow stands", () => {
    expect(stepMarks({ phase: "drafting" })).toEqual(["working", undefined, undefined, undefined]);
    expect(stepMarks({ phase: "asking" })).toEqual(["asking", undefined, undefined, undefined]);
    expect(stepMarks({ phase: "ready" })).toEqual(["passed", "passed", "waiting", undefined]);
    expect(stepMarks({ phase: "testing" })).toEqual(["passed", "passed", "passed", "working"]);
    expect(stepMarks({ phase: "passed" })).toEqual(Array(4).fill("passed"));
    expect(stepMarks({ phase: "coding" }, true)).toEqual(["passed", "passed", "waiting", undefined]);
  });

  it("sorts the flows that need the person first and the done ones last", () => {
    const flows = (["passed", "ready", "coding", "asking"] as const).map((phase) => ({ phase }));
    expect(sortFlows(flows).map(({ phase }) => phase)).toEqual(["asking", "coding", "ready", "passed"]);
  });
});

describe("texts of the list", () => {
  it("tells how far a running job is", () => {
    expect(progressText({ status: "reading_docs" })).toBe("Đang đọc tài liệu");
    expect(progressText({ status: "debating" })).toBe("Đang chia luồng");
    expect(progressText({ status: "executing", flowPhases: ["passed", "coding"] })).toBe("1/2 luồng đạt");
    expect(progressText({ status: "executing", flowPhases: ["passed", "passed"] })).toBe("Đang chạy test cuối");
  });

  it("tells what came of a finished job", () => {
    expect(outcomeText({ status: "completed", branches: ["app/fix/login"] })).toBe("Đã commit vào app/fix/login");
    expect(outcomeText({ status: "completed" })).toBe("Hoàn thành");
    expect(outcomeText({ status: "failed", error: "Hết dung lượng\nstack" })).toBe("Dừng vì lỗi: Hết dung lượng");
    expect(outcomeText({ status: "canceled" })).toBe("Đã hủy");
  });

  it("names the jobs another one waits for", () => {
    const state = queue({ waitingOnDependencyRunIds: [{ runId: "b", waitingOnRunIds: ["a", "gone"] }] });
    const titleOf = (id: string) => (id === "a" ? "Việc A" : undefined);
    expect(waitText(summary("b", "queued"), state, titleOf)).toBe("Chờ Việc A, gone");
    expect(waitText(summary("c", "queued"), state, titleOf)).toBeNull();
  });

  it("tells a pause by the person from one by ADE", () => {
    expect(pauseText(queue())).toBeNull();
    expect(pauseText(queue({ paused: true, pausedReason: "Paused by user." }))).toBe("hàng đợi đang tạm dừng");
    const pausedReason = "3 runs failed in a row; queue paused automatically.";
    expect(pauseText(queue({ paused: true, pausedReason, consecutiveFailures: 3 }))).toBe("ADE tự tạm dừng sau 3 việc lỗi liên tiếp");
  });

  it("formats how long a job has run", () => {
    const from = "2026-12-20T00:00:00.000Z";
    const after = (minutes: number) => elapsedText(from, Date.parse(from) + minutes * 60_000);
    expect([0, 5, 60, 64, 47 * 60, 72 * 60].map(after)).toEqual(["vừa bắt đầu", "5 phút", "1 giờ", "1 giờ 4 phút", "47 giờ", "3 ngày"]);
    expect(elapsedText("nope", 0)).toBe("");
  });
});

describe("canEditWaiting", () => {
  const fresh = {
    id: "ade-1",
    status: "queued" as const,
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

  it("allows a change only while nothing has touched the job", () => {
    expect(canEditWaiting(fresh, queue())).toBe(true);
    expect(canEditWaiting(fresh, queue({ activeRunIds: ["ade-1"] }))).toBe(false);
    expect(canEditWaiting({ ...fresh, startedAt: "2026-01-01T00:00:00Z" }, queue())).toBe(false);
    expect(canEditWaiting({ ...fresh, status: "executing" }, queue())).toBe(false);
    expect(canEditWaiting(null, queue())).toBe(false);
  });
});

describe("changing the order", () => {
  const ids = ["a", "b", "c", "d"];

  it("asks for the place next to the job that stands there", () => {
    expect(reorderPlan(ids, "c", 0)).toEqual({ targetRunId: "a", position: "before" });
    expect(reorderPlan(ids, "a", 1)).toEqual({ targetRunId: "c", position: "before" });
    expect(reorderPlan(ids, "a", 99)).toEqual({ targetRunId: "d", position: "after" });
  });

  it("asks for nothing when the job is there already or is not in the list", () => {
    expect(reorderPlan(ids, "b", 1)).toBeNull();
    expect(reorderPlan(ids, "a", -1)).toBeNull();
    expect(reorderPlan(ids, "zzz", 0)).toBeNull();
    expect(reorderPlan(["a"], "a", 3)).toBeNull();
  });

  it("finds where a dragged row lands from rows of different heights", () => {
    const frames = new Map([
      ["a", { y: 0, height: 50 }],
      ["b", { y: 50, height: 80 }],
      ["c", { y: 130, height: 50 }],
      ["d", { y: 180, height: 50 }],
    ]);
    expect(dropIndex(ids, "a", 0, frames)).toBe(0);
    expect(dropIndex(ids, "a", 70, frames)).toBe(1);
    expect(dropIndex(ids, "d", -500, frames)).toBe(0);
    expect(dropIndex(ids, "a", 500, frames)).toBe(3);
    expect(dropIndex(ids, "a", 70, new Map())).toBe(0);
  });
});
