import { describe, expect, it } from "vitest";
import { canContinue, canDirect, choicesOf, clock, directionHint, directionState } from "../client/lib/direction-helpers";
import type { AdeRun, WorkspaceTaskPlan } from "../shared/contracts";
import type { Directive, FlowPhase } from "../shared/flows";
import { storedFlows } from "./support/fake-job";

const task: WorkspaceTaskPlan = { id: "L1", title: "L1", description: "", targetCwd: "/app", acceptanceCriteria: [], dependsOn: [] };
const at = (phase: FlowPhase, status: AdeRun["status"] = "executing", final?: "running" | "fixing") => {
  const { flows } = storedFlows([task], phase, final ? { final: { status: final, round: 1, steps: [], open: [] } } : {});
  return { run: { status, flows }, flow: flows!.flows[0]! };
};

describe("directing a job", () => {
  it("is possible from the first step to the open result", () => {
    const all = ["queued", "reading_docs", "debating", "executing", "awaiting_final_approval", "completed", "failed", "canceled"] as const;
    expect(all.filter((status) => canDirect({ status }))).toEqual(["reading_docs", "debating", "executing", "awaiting_final_approval"]);
  });

  it("lets a failed job go on while its worktree is there", () => {
    expect(canContinue({ status: "failed" })).toBe(true);
    expect(canContinue({ status: "failed", worktreesArchivedAt: "2026-12-26T00:00:00Z" })).toBe(false);
    expect(canContinue({ status: "canceled" })).toBe(false);
  });

  it("says beforehand what a direction does", () => {
    const hint = ({ run, flow }: ReturnType<typeof at>, one = true) => directionHint(run, one ? flow : undefined);
    expect(hint(at("coding"), false)).toBe("Làm ngay, ADE tự tìm luồng phải làm lại");
    expect(hint(at("coding"))).toBe("L1 dừng bước đang làm và làm lại ngay");
    expect(hint(at("asking"))).toBe("Dùng làm câu trả lời cho L1");
    expect(hint(at("passed"))).toBe("L1 đã đạt, sẽ mở lại");
    expect(hint(at("passed", "executing", "running"))).toBe("L1 đã đạt, sẽ mở lại");
    expect(hint(at("passed", "awaiting_final_approval"))).toBe("Thành yêu cầu sửa kết quả");
    expect(directionHint({ status: "debating" }, undefined)).toBe("Cắt luồng lại theo chỉ đạo");
  });

  it("says what came of it", () => {
    const said: Directive = { id: "d", at: "2026-12-26T00:00:00Z", text: "x" };
    expect(directionState(at("coding").run, said)).toEqual({ text: "Đang làm theo chỉ đạo…", open: true });
    expect(directionState(at("coding").run, { ...said, flowId: "L1" })).toEqual({ text: "Đang chuyển…", open: true });
    expect(directionState(at("passed", "executing", "running").run, said)).toEqual({ text: "Đang làm theo chỉ đạo…", open: true });
    expect(directionState(at("passed", "canceled").run, said)).toEqual({ text: "Chưa áp dụng.", open: false });
    expect(directionState(at("coding").run, { ...said, appliedAt: said.at, outcome: "L1 làm lại." })).toEqual({ text: "L1 làm lại.", open: false });
  });
});

describe("a question to the person", () => {
  it("offers the advised answer first, with the reason", () => {
    const options = [{ answer: "Có", effect: "thêm dữ liệu" }, { answer: "Không", effect: "" }];
    expect(choicesOf({ text: "?", options, recommended: "Không", reason: "vì yêu cầu" })).toEqual([
      { answer: "Không", note: "vì yêu cầu", recommended: true },
      { answer: "Có", note: "thêm dữ liệu", recommended: false },
    ]);
    expect(choicesOf({ text: "?", options: [] })).toEqual([]);
  });

  it("shows the local time", () => {
    expect(clock(new Date(2026, 11, 26, 8, 5).toISOString())).toBe("08:05");
    expect(clock("nonsense")).toBe("");
  });
});
