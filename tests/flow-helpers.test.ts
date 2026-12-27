import { describe, expect, it } from "vitest";
import { askingFlows, flowCounts, flowWaitsFor, formatMinutes } from "../client/lib/flow-helpers";
import { sortFlows, stepMarks } from "../client/lib/work-helpers";
import type { WorkspaceTaskPlan } from "../shared/contracts";
import { FLOW_PHASE_LABELS, type FlowPhase, type FlowState } from "../shared/flows";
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

  it("writes durations", () => {
    expect([4_400, 125_000].map(formatMinutes)).toEqual(["4 giây", "2 phút 5 giây"]);
  });
});
