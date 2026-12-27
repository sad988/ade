import { describe, expect, it } from "vitest";
import { askingFlows, flowCounts, flowWaitsFor, formatMinutes, modelStatText } from "../client/lib/flow-helpers";
import { sortFlows, stepMarks } from "../client/lib/work-helpers";
import type { ModelStatRow, WorkspaceTaskPlan } from "../shared/contracts";
import { FLOW_PHASE_LABELS, type FlowPhase, type FlowState, MIN_MODEL_FLOWS } from "../shared/flows";
import { storedFlows } from "./support/fake-job";

const task = (id: string, extra: Partial<WorkspaceTaskPlan> = {}): WorkspaceTaskPlan => ({
  id,
  title: id,
  description: "",
  targetCwd: "/app",
  acceptanceCriteria: [],
  dependsOn: [],
  ...extra,
});

describe("flow helpers", () => {
  it("counts flows by what they are doing", () => {
    const flows = (["passed", "asking", "drafting", "proving", "coding", "queued"] as const).map((phase) => ({ phase }));
    expect(flowCounts(flows)).toBe("1/6 đạt · 1 hỏi bạn · 2 tranh luận · 1 code · 1 chờ test");
    expect(flowCounts([])).toBe("0/0 đạt");
  });

  describe("what a flow waits for", () => {
    const run = storedFlows([task("L1", { files: ["src/a.ts"] }), task("L2", { files: ["src/a.ts"], dependsOn: ["L1"] })], "ready");
    const waits = (phase: FlowPhase, first: Partial<FlowState>, board = {}) => {
      const [one, two] = run.flows!.flows as [FlowState, FlowState];
      const flow = { ...two, phase, blockedBy: phase === "queued" ? ["L1"] : [] };
      return flowWaitsFor(flow, { tasksPlan: run.tasksPlan, flows: { ...run.flows!, ...board, flows: [{ ...one, ...first }, flow] } });
    };
    it.each([
      ["the contract it builds on", waits("reviewing", { phase: "asking" }), "Chờ contract của L1"],
      ["nothing once that is locked", waits("reviewing", { phase: "coding" }), null],
      ["a file somebody edits", waits("ready", { phase: "coding", holdsFiles: true }), "Chờ L1 vì cùng sửa file"],
      ["nothing once the file is free", waits("ready", { phase: "passed" }), null],
      ["the setup", waits("ready", {}, { setupDone: false }), "Chờ chuẩn bị môi trường"],
      ["code that does not compile", waits("queued", { phase: "coding" }), "Chờ L1 sửa xong lỗi biên dịch"],
      ["nothing while it works", waits("coding", {}), null],
    ])("%s", (_case, text, expected) => {
      expect(text).toBe(expected);
    });
  });

  it("offers questions only while the job runs", () => {
    const { flows } = storedFlows([task("L1")], "asking");
    expect(askingFlows({ status: "executing", flows }).map(({ id }) => id)).toEqual(["L1"]);
    expect(askingFlows({ status: "canceled", flows })).toEqual([]);
  });

  it("names the check of the tests and puts it right after the questions", () => {
    expect(FLOW_PHASE_LABELS.checking).toBe("Critic soi test");
    expect(flowCounts([{ phase: "asking" }, { phase: "checking" }])).toBe("0/2 đạt · 1 hỏi bạn · 1 soi test");
    expect(sortFlows([{ phase: "passed" }, { phase: "testing" }, { phase: "checking" }, { phase: "asking" }]).map(({ phase }) => phase)).toEqual([
      "asking",
      "checking",
      "testing",
      "passed",
    ]);
  });

  it("shows the check of the tests as the test step", () => {
    expect(stepMarks({ phase: "checking" })).toEqual(["passed", "passed", "passed", "working"]);
    expect(stepMarks({ phase: "checking" }, true)).toEqual(["passed", "passed", "passed", "waiting"]);
  });

  it("tells one row of the model statistics in a line", () => {
    const row: ModelStatRow = {
      role: "critic",
      model: "a/x",
      difficulty: "hard",
      flows: 12,
      score: null,
      returns: 1.25,
      weakTests: 0,
      flags: 2,
      codeLines: null,
      testLines: null,
    };
    expect(modelStatText(row)).toBe(
      "Phản biện · a/x · Khó: 12 luồng · chưa có điểm · trung bình 1.3 lần trả về · 0 test yếu · 2 cờ · dòng code chưa đo được dòng · dòng test chưa đo được dòng",
    );
  });

  it("says a row has too few flows only below ten flows, and gives the numbers it has", () => {
    expect(MIN_MODEL_FLOWS).toBe(10);
    const row: ModelStatRow = {
      role: "proposer",
      model: "b/y",
      difficulty: "normal",
      flows: 9,
      score: 71.46,
      returns: 0,
      weakTests: 0,
      flags: 0,
      codeLines: 12.4,
      testLines: 3.6,
    };
    expect(modelStatText(row)).toBe(
      "Đề xuất · b/y · Thường: 9 luồng · chưa đủ dữ liệu · điểm 71.5 · trung bình 0 lần trả về · 0 test yếu · 0 cờ · dòng code 12 · dòng test 4",
    );
    expect(modelStatText({ ...row, flows: 10 })).toBe(
      "Đề xuất · b/y · Thường: 10 luồng · điểm 71.5 · trung bình 0 lần trả về · 0 test yếu · 0 cờ · dòng code 12 · dòng test 4",
    );
  });

  it("writes durations", () => {
    expect([4_400, 125_000].map(formatMinutes)).toEqual(["4 giây", "2 phút 5 giây"]);
  });
});
