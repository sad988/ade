import { describe, expect, it } from "vitest";
import { withAlpha } from "../client/lib/ui-tokens";
import {
  countRunsByLane,
  filterRuns,
  pipelineStagesForRun,
  progressRatio,
  runLaneOf,
  type PipelineRunInput,
  type PipelineStageId,
} from "../client/lib/run-board-helpers";
import type {
  AdeRun,
  ApprovalGate,
  DebateMessage,
  GatePolicy,
  RunConfig,
  RunStatus,
  WorkspaceTaskExecution,
  WorkspaceTaskPlan,
} from "../shared/contracts";
import { storedFlows } from "./support/fake-job";

function makeConfig(overrides: Partial<RunConfig> = {}): RunConfig {
  return {
    maxDebateRounds: 3,
    requirePlanApproval: true,
    requireFinalApproval: true,
    approvalTimeoutMinutes: 0,
    onPlanTimeout: "auto_approve",
    onFinalTimeout: "auto_approve",
    autoCreateWorktree: true,
    proposerProvider: "p",
    criticProvider: "p",
    executorProvider: "p",
    reviewerProvider: "p",
    ...overrides,
  };
}

function makeRun(overrides: Partial<PipelineRunInput> = {}): PipelineRunInput {
  return {
    status: "queued",
    config: makeConfig(),
    intake: undefined,
    pendingGate: null,
    gateHistory: [],
    executions: [],
    tasksPlan: [],
    debateMessages: [],
    docs: [],
    ...overrides,
  };
}

function makeIntake(gatePolicy?: GatePolicy) {
  return {
    source: "ui" as const,
    priority: 5,
    queuedAt: "2026-12-22T00:00:00.000Z",
    ...(gatePolicy ? { gatePolicy } : {}),
  };
}

function makeTask(id: string): WorkspaceTaskPlan {
  return {
    id,
    title: `Task ${id}`,
    description: "",
    targetCwd: "/tmp/x",
    acceptanceCriteria: [],
    dependsOn: [],
  };
}

function makeExec(taskId: string, status: WorkspaceTaskExecution["status"]): WorkspaceTaskExecution {
  return {
    taskId,
    title: `Task ${taskId}`,
    description: "",
    targetCwd: "/tmp/x",
    isWorktree: false,
    status,
    reviewCycles: 0,
    updatedAt: "2026-12-22T00:00:00.000Z",
  };
}

function makeDebateMessage(verdict?: DebateMessage["verdict"]): DebateMessage {
  return {
    id: "m1",
    round: 1,
    role: "proposer",
    agentId: null,
    provider: "p",
    title: "t",
    status: "completed",
    ...(verdict ? { verdict } : {}),
    summary: "",
    fullText: "",
    createdAt: "2026-12-22T00:00:00.000Z",
  };
}

function makeGate(kind: ApprovalGate["kind"], decision?: ApprovalGate["decision"]): ApprovalGate {
  return {
    kind,
    requestedAt: "2026-12-22T00:00:00.000Z",
    summary: "",
    ...(decision ? { decision } : {}),
  };
}

function stage(run: PipelineRunInput, id: PipelineStageId) {
  const s = pipelineStagesForRun(run).find((x) => x.id === id);
  if (!s) throw new Error(`missing stage ${id}`);
  return s.status;
}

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
    expect(runLaneOf({ status: "awaiting_plan_approval" })).toBe("needs_action");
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
      { status: "awaiting_plan_approval" },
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
      { id: "r3", title: "Login tests", goal: "thêm test", status: "awaiting_plan_approval" as RunStatus },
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

describe("pipelineStagesForRun", () => {
  it("marks every stage pending for a queued run with manual gates", () => {
    const run = makeRun({ status: "queued", intake: makeIntake("manual") });
    const stages = pipelineStagesForRun(run);
    expect(stages.map((s) => s.id)).toEqual(["docs", "debate", "plan_gate", "execute", "final_tests", "final_gate"]);
    expect(stages.every((s) => s.status === "pending")).toBe(true);
  });

  it("skips both gates for full_auto and shows them skipped while executing", () => {
    const run = makeRun({ status: "executing", intake: makeIntake("full_auto") });
    expect(stage(run, "plan_gate")).toBe("skipped");
    expect(stage(run, "final_gate")).toBe("skipped");
    expect(stage(run, "docs")).toBe("done");
    expect(stage(run, "debate")).toBe("done");
    expect(stage(run, "execute")).toBe("active");
  });

  it("skips only the plan gate for auto_if_green", () => {
    const run = makeRun({ status: "awaiting_final_approval", intake: makeIntake("auto_if_green") });
    expect(stage(run, "plan_gate")).toBe("skipped");
    expect(stage(run, "final_gate")).toBe("active");
    expect(stage(run, "execute")).toBe("done");
  });

  it("keeps both gates for review_plan with auto final approval", () => {
    const run = makeRun({ status: "awaiting_plan_approval", intake: makeIntake("review_plan") });
    expect(stage(run, "plan_gate")).toBe("active");
    expect(stage(run, "final_gate")).toBe("pending");
    const finalStage = pipelineStagesForRun(run).find((s) => s.id === "final_gate");
    expect(finalStage?.meta).toBe("tự động nếu đạt");
  });

  it("falls back to config flags when intake is missing", () => {
    const noPlan = makeRun({
      status: "executing",
      config: makeConfig({ requirePlanApproval: false, requireFinalApproval: true }),
    });
    expect(stage(noPlan, "plan_gate")).toBe("skipped");
    expect(stage(noPlan, "execute")).toBe("active");
    expect(stage(noPlan, "final_gate")).toBe("pending");

    const noGates = makeRun({
      status: "executing",
      config: makeConfig({ requirePlanApproval: false, requireFinalApproval: false }),
    });
    expect(stage(noGates, "plan_gate")).toBe("skipped");
    expect(stage(noGates, "final_gate")).toBe("skipped");
  });

  it("lets intake.gatePolicy override config flags", () => {
    const run = makeRun({
      status: "executing",
      intake: makeIntake("full_auto"),
      config: makeConfig({ requirePlanApproval: true, requireFinalApproval: true }),
    });
    expect(stage(run, "plan_gate")).toBe("skipped");
    expect(stage(run, "final_gate")).toBe("skipped");
  });

  it("marks all required stages done for a completed run", () => {
    const run = makeRun({ status: "completed", intake: makeIntake("review_plan") });
    const stages = pipelineStagesForRun(run);
    expect(stages.filter((s) => s.status === "done")).toHaveLength(6);
  });

  it("infers a mid-execution failure from executions", () => {
    const run = makeRun({
      status: "failed",
      intake: makeIntake("review_plan"),
      tasksPlan: [makeTask("task-1")],
      executions: [makeExec("task-1", "failed")],
      gateHistory: [makeGate("plan", "approved")],
    });
    expect(stage(run, "docs")).toBe("done");
    expect(stage(run, "debate")).toBe("done");
    expect(stage(run, "plan_gate")).toBe("done");
    expect(stage(run, "execute")).toBe("failed");
    expect(stage(run, "final_gate")).toBe("pending");
  });

  it("infers a failure during the debate when no plan exists yet", () => {
    const run = makeRun({
      status: "failed",
      intake: makeIntake("manual"),
      debateMessages: [makeDebateMessage("CONCERNS")],
    });
    expect(stage(run, "docs")).toBe("done");
    expect(stage(run, "debate")).toBe("failed");
    expect(stage(run, "plan_gate")).toBe("pending");
  });

  it("marks the docs stage failed when nothing progressed", () => {
    const run = makeRun({ status: "failed", intake: makeIntake("manual") });
    expect(stage(run, "docs")).toBe("failed");
  });

  it("marks the waiting gate canceled for a run canceled at a gate", () => {
    const run = makeRun({
      status: "canceled",
      intake: makeIntake("manual"),
      tasksPlan: [makeTask("task-1")],
      pendingGate: makeGate("plan"),
    });
    expect(stage(run, "plan_gate")).toBe("canceled");
    expect(stage(run, "execute")).toBe("pending");
  });

  it("follows the final tests, and goes back to the flows when they find a failure", () => {
    const at = (phase: "passed" | "drafting", final: "running" | "passed" | "fixing", status: RunStatus) =>
      makeRun({
        status,
        intake: makeIntake("manual"),
        executions: [makeExec("L1", phase === "passed" ? "completed" : "executing")],
        gateHistory: [makeGate("plan", "approved")],
        ...storedFlows([makeTask("L1")], phase, { final: { status: final, round: 1, steps: [], open: [] } }),
      });
    expect(stage(at("passed", "running", "executing"), "final_tests")).toBe("active");
    expect(stage(at("drafting", "fixing", "executing"), "execute")).toBe("active");
    expect(stage(at("drafting", "fixing", "executing"), "final_tests")).toBe("pending");
    expect(stage(at("passed", "running", "canceled"), "final_tests")).toBe("canceled");
    expect(stage(at("passed", "passed", "canceled"), "final_gate")).toBe("canceled");
    const flows = pipelineStagesForRun(at("drafting", "fixing", "executing")).find(({ id }) => id === "execute");
    expect(flows?.meta).toBe("0/1 đạt · 1 tranh luận");
  });
});
