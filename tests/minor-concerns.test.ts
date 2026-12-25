import { describe, expect, it } from "vitest";
import {
  minorConcernsForTask,
  minorConcernsGateSection,
  minorConcernsPromptSection,
} from "../server/engine/minor-concerns";
import type { MinorConcern, WorkspaceTaskPlan } from "../shared/contracts";

function task(id: string, extra: Partial<WorkspaceTaskPlan> = {}): WorkspaceTaskPlan {
  return {
    id,
    title: id,
    description: "",
    targetCwd: "/repo",
    useWorktree: false,
    acceptanceCriteria: [],
    dependsOn: [],
    ...extra,
  };
}

const TASKS = [
  task("task-1", { requirementIds: ["REQ-1"] }),
  task("task-2", { requirementIds: ["REQ-2"] }),
  task("task-10", { requirementIds: ["REQ-10"] }),
  task("formal-model", { kind: "formal", requirementIds: ["REQ-1", "REQ-9"] }),
];
const ALL_CODE = ["task-1", "task-2", "task-10"];

const receivers = (concern: MinorConcern): string[] =>
  TASKS.filter((t) => minorConcernsForTask([concern], t, TASKS).length > 0).map((t) => t.id);

describe("minorConcernsForTask", () => {
  it("prefers explicit task ids over requirement ids and text", () => {
    expect(receivers({ text: "See task-10", taskIds: ["task-2", "ghost"], requirementIds: ["REQ-1"] })).toEqual([
      "task-2",
    ]);
  });

  it("uses requirement ids next, then ids mentioned in the text", () => {
    expect(receivers({ text: "See task-10", requirementIds: ["REQ-1"] })).toEqual(["task-1"]);
    expect(receivers({ text: "Rename the helper in task-10." })).toEqual(["task-10"]);
    expect(receivers({ text: "req-2: clearer log; also task-1" })).toEqual(["task-1", "task-2"]);
  });

  it("matches whole ids only", () => {
    expect(receivers({ text: "REQ-1 needs a clearer name" })).toEqual(["task-1"]);
    expect(receivers({ text: "REQ-10 needs a clearer name" })).toEqual(["task-10"]);
  });

  it("falls through unknown ids and ends at every code task", () => {
    expect(receivers({ text: "x", taskIds: ["ghost"], requirementIds: ["REQ-2"] })).toEqual(["task-2"]);
    expect(receivers({ text: "x", taskIds: ["ghost"], requirementIds: ["REQ-77"] })).toEqual(ALL_CODE);
    expect(receivers({ text: "Shorter log lines" })).toEqual(ALL_CODE);
  });

  it("never gives a concern to a formal task and never loses one aimed only at it", () => {
    expect(receivers({ text: "x", taskIds: ["formal-model"] })).toEqual(ALL_CODE);
    expect(receivers({ text: "x", requirementIds: ["REQ-9"] })).toEqual(ALL_CODE);
  });

  it("drops duplicate texts per task but keeps the same text for different tasks", () => {
    const concerns: MinorConcern[] = [
      { text: "Add a comment", taskIds: ["task-1"] },
      { text: " add a  comment ", taskIds: ["task-1"] },
      { text: "Add a comment", taskIds: ["task-2"] },
    ];
    expect(minorConcernsForTask(concerns, TASKS[0], TASKS)).toEqual([concerns[0]]);
    expect(minorConcernsForTask(concerns, TASKS[1], TASKS)).toEqual([concerns[2]]);
  });
});

describe("sections", () => {
  it("renders the prompt section, or nothing", () => {
    const section = minorConcernsPromptSection([{ text: "Tên biến\nrõ hơn" }], TASKS[0], TASKS);
    expect(section.startsWith("## Minor Concerns From Plan Review (non-blocking)\n")).toBe(true);
    expect(section).toContain("never block approval");
    expect(section).toContain("- Tên biến rõ hơn");
    expect(minorConcernsPromptSection(undefined, TASKS[0], TASKS)).toBe("");
    expect(minorConcernsPromptSection([{ text: "x" }], TASKS[3], TASKS)).toBe("");
  });

  it("renders the gate section, or nothing", () => {
    expect(
      minorConcernsGateSection([{ text: "Log gọn hơn", taskIds: ["task-1"] }, { text: "Log gọn hơn" }, { text: "Khác" }]),
    ).toBe("## Góp ý nhỏ còn lại (không chặn)\n- Log gọn hơn (task-1)\n- Khác");
    expect(minorConcernsGateSection(undefined)).toBe("");
    expect(minorConcernsGateSection([{ text: "  " }])).toBe("");
  });
});
