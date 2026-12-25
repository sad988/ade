import { describe, expect, it } from "vitest";
import { type ProposalDoc, type ProposalTurn, readProposalDoc, serializeProposal } from "../server/debate-patch";
import {
  createPlanStages,
  crossCheckPlan,
  type DraftPieceId,
  humanReopenFromNote,
  invalidatedBy,
  lockPiece,
  planRequirementIds,
  resolvePieceTurn,
} from "../server/engine/plan-pieces";
import type { PlanReopen, WorkspaceTargetInput } from "../shared/contracts";

const MARKDOWN = [
  "## Goal",
  "Ship it, see REQ-9 of the other job.",
  "",
  "## Requirement IDs",
  "- REQ-1: login",
  "  with a password",
  "- REQ-2: export",
  "- REQ-3: audit log",
  "",
  "## Acceptance Criteria",
  "- AC-1: REQ-2 gives a CSV",
].join("\n");

const PLAN: ProposalDoc = {
  summary: "Plan",
  spec: { title: "Spec", markdown: MARKDOWN },
  tasks: [
    { id: "task-1", title: "Login", requirementIds: ["REQ-1"], targetCwd: "/repo" },
    { id: "task-2", title: "Export", description: "Do REQ-2", dependsOn: ["task-1"], targetCwd: "/repo" },
    { id: "task-3", title: "Audit", acceptanceCriteria: ["REQ-3 holds"], dependsOn: ["task-2"], targetCwd: "/repo" },
  ],
  formalProperties: [
    { id: "FP-1", statement: "Login is safe", theorem: "login-safe", requirementIds: ["REQ-1"] },
    { id: "FP-2", statement: "REQ-2 never loses rows", theorem: "no-loss" },
  ],
};
const PLAN_TEXT = serializeProposal(PLAN);
const SPEC_ONLY = serializeProposal({ ...PLAN, tasks: [], formalProperties: [] });

const full = (value: unknown) => `<ade_proposal>${JSON.stringify(value)}</ade_proposal>`;
const patch = (value: unknown) => `<ade_patch>${JSON.stringify(value)}</ade_patch>`;

function valid(turn: ProposalTurn) {
  if (turn.kind === "invalid") throw new Error(turn.errors.join("\n"));
  expect(readProposalDoc(turn.text)).toEqual(turn.doc);
  return turn;
}

const resolve = (piece: DraftPieceId, raw: string, draft = PLAN_TEXT, reopenedIds?: string[]) =>
  valid(resolvePieceTurn(piece, raw, draft, { formal: true, ...(reopenedIds ? { reopenedIds } : {}) }));

function errorsOf(piece: DraftPieceId, raw: string, draft = PLAN_TEXT, reopenedIds?: string[], formal = true): string {
  const turn = resolvePieceTurn(piece, raw, draft, { formal, ...(reopenedIds ? { reopenedIds } : {}) });
  return turn.kind === "invalid" ? turn.errors.join("\n") : "";
}

describe("part state", () => {
  it("creates pending parts and leaves formal out when it is off", () => {
    expect(createPlanStages({ formal: true }).pieces.map((p) => p.id)).toEqual(["requirements", "formal", "tasks", "cross_check"]);
    const stages = createPlanStages({ formal: false });
    expect(stages.pieces.map((p) => p.id)).toEqual(["requirements", "tasks", "cross_check"]);
    expect(stages.pieces.every((p) => p.status === "pending" && p.round === 0 && p.version === 0)).toBe(true);
    expect(() => lockPiece(stages, "formal", "consensus")).toThrow(/formal/);
  });

  it("locks one part and clears what was open", () => {
    const stages = createPlanStages({ formal: true });
    const tasks = stages.pieces.find((p) => p.id === "tasks")!;
    Object.assign(tasks, { status: "revising", round: 2, openConcerns: ["x"], reopenedIds: ["task-1"] });
    lockPiece(stages, "tasks", "synthesizer");
    expect(tasks).toEqual({ id: "tasks", status: "locked", round: 2, version: 1, lockedBy: "synthesizer", openConcerns: [], minorConcerns: [] });
    lockPiece(stages, "tasks", "consensus");
    expect(tasks).toMatchObject({ version: 2, lockedBy: "consensus" });
    expect(stages.pieces.filter((p) => p.status === "locked")).toHaveLength(1);
  });
});

describe("resolvePieceTurn", () => {
  it("builds the plan part by part from an empty draft", () => {
    const spec = resolve("requirements", full({ summary: "Plan", spec: PLAN.spec }), "");
    expect(spec).toMatchObject({ kind: "full", changes: null, doc: { summary: "Plan", tasks: [], formalProperties: [] } });
    const formal = resolve("formal", full({ formalProperties: PLAN.formalProperties }), spec.text);
    const tasks = resolve("tasks", full({ summary: "ignored", tasks: PLAN.tasks }), formal.text);
    expect(tasks.doc).toEqual(PLAN);
    expect(tasks.changes).toBeNull();
  });

  it("reads a fenced part without tags", () => {
    const raw = `\`\`\`json\n${JSON.stringify({ formalProperties: PLAN.formalProperties })}\n\`\`\``;
    expect(resolve("formal", raw, SPEC_ONLY).doc.formalProperties).toEqual(PLAN.formalProperties);
  });

  it("changes only its own part", () => {
    const markdown = MARKDOWN.replace("audit log", "audit trail");
    const turn = resolve("requirements", full({ summary: "New", spec: { title: "Spec", markdown } }));
    expect(turn.doc).toEqual({ ...PLAN, summary: "New", spec: { title: "Spec", markdown } });
    expect(turn.changes?.changed).toEqual(["spec:Requirement IDs"]);
    expect(resolve("tasks", patch({ summary: "New", tasks: [{ op: "remove", id: "task-3" }] })).doc.summary).toBe("Plan");
  });

  it("accepts a repeated locked part but names one that changed", () => {
    expect(resolve("tasks", full(PLAN)).doc).toEqual(PLAN);
    expect(errorsOf("tasks", full({ ...PLAN, spec: { title: "Spec", markdown: "REQ-1: x" } }))).toMatch(/`requirements` part is locked/);
    expect(errorsOf("tasks", full({ tasks: PLAN.tasks, formalProperties: [] }))).toMatch(/`formal` part is locked/);
    expect(errorsOf("requirements", patch({ tasks: [{ op: "remove", id: "task-3" }] }))).toMatch(/`tasks` part is locked/);
    expect(errorsOf("formal", patch({ spec: { title: "Other" } }))).toMatch(/`requirements` part is locked/);
  });

  it("lets only reopened units change in a patch", () => {
    const replace = (id: string) => patch({ tasks: [{ op: "replace", id, task: { ...PLAN.tasks.find((t) => t.id === id), title: "New" } }] });
    expect(resolve("tasks", replace("task-2"), PLAN_TEXT, ["task-2"]).doc.tasks[1]).toMatchObject({ title: "New" });
    expect(errorsOf("tasks", replace("task-1"), PLAN_TEXT, ["task-2"])).toMatch(/"task-1" is locked/);
    expect(errorsOf("tasks", patch({ tasks: [{ op: "remove", id: "task-3" }] }), PLAN_TEXT, ["task-2"])).toMatch(/"task-3" is locked/);
    const add = patch({ tasks: [{ op: "add", task: { title: "Extra" } }] });
    expect(resolve("tasks", add, PLAN_TEXT, []).doc.tasks).toHaveLength(4);
  });

  it("keeps absent locked units and their order in a full reopened list", () => {
    const changed = { ...PLAN.tasks[1], title: "New" };
    const extra = { id: "task-9", title: "Extra" };
    const turn = resolve("tasks", full({ tasks: [extra, changed] }), PLAN_TEXT, ["task-2"]);
    expect(turn.doc.tasks).toEqual([PLAN.tasks[0], changed, PLAN.tasks[2], extra]);
    expect(errorsOf("tasks", full({ tasks: [{ ...PLAN.tasks[0], title: "x" }, changed] }), PLAN_TEXT, ["task-2"])).toMatch(/"task-1" is locked/);
    expect(resolve("formal", full({ formalProperties: [] }), PLAN_TEXT, ["FP-2"]).doc.formalProperties).toEqual([PLAN.formalProperties[0]]);
  });

  it("validates requirements", () => {
    const spec = (markdown: string) => full({ spec: { markdown } });
    expect(errorsOf("requirements", spec("## Goal\nNothing"))).toMatch(/at least one requirement id/);
    expect(errorsOf("requirements", spec(`- REQ-1: ${"x".repeat(24_001)}`))).toMatch(/limit is 24000/);
    expect(errorsOf("requirements", full({ tasks: PLAN.tasks }))).toMatch(/no `spec` object/);
  });

  it("validates tasks", () => {
    expect(errorsOf("tasks", full({ tasks: [] }))).toMatch(/at least one task/);
    const chain = (a: string[], b: string[]) => full({ tasks: [{ id: "a", title: "A", dependsOn: a }, { id: "b", title: "B", dependsOn: b }] });
    expect(errorsOf("tasks", chain(["b"], ["a"]))).toMatch(/cycle: a -> b -> a/);
    expect(errorsOf("tasks", chain(["nope"], []))).toMatch(/"nope", which does not exist/);
    expect(errorsOf("tasks", chain(["formal-model"], []))).toBe("");
    expect(errorsOf("tasks", chain(["formal-model"], []), SPEC_ONLY, undefined, false)).toMatch(/formal-model/);
  });

  it("validates properties and wants an explicit empty list", () => {
    expect(resolve("formal", full({ formalProperties: [] })).doc.formalProperties).toEqual([]);
    expect(errorsOf("formal", full({ summary: "none" }))).toMatch(/no `formalProperties` array/);
    expect(errorsOf("formal", patch({ formalProperties: ["FP-1", "FP-2"].map((id) => ({ op: "remove", id })) }))).toMatch(/explicit `\[\]`/);
    const twins = ["FP-1", "FP-2"].map((id) => ({ id, statement: "s", theorem: "same" }));
    expect(errorsOf("formal", full({ formalProperties: twins }))).toMatch(/already used/);
  });

  it("keeps the patch protections", () => {
    const dropped = patch({ tasks: [{ op: "replace", id: "task-2", task: { title: "Export" } }] });
    expect(errorsOf("tasks", dropped)).toMatch(/leaves out "dependsOn"/);
    expect(errorsOf("tasks", full({ tasks: [{ id: "a", title: "A", "...": "" }] }))).toMatch(/placeholder/);
    expect(errorsOf("tasks", full({ tasks: [{ id: "a" }, { id: "a" }] }))).toMatch(/Duplicate task id/);
    expect(errorsOf("tasks", `<ade_proposal>{"tasks": [{"id": "a"`)).toMatch(/cut off/);
    expect(errorsOf("tasks", "no block")).toMatch(/no readable/);
    expect(errorsOf("requirements", patch({ summary: "x" }), "")).toMatch(/no previous draft/);
  });
});

describe("planRequirementIds", () => {
  const ids = (markdown: string) => planRequirementIds({ ...PLAN, spec: { markdown } });

  it("counts only ids the requirements section defines", () => {
    expect(planRequirementIds(PLAN)).toEqual(["REQ-1", "REQ-2", "REQ-3"]);
    expect(ids("## Yêu cầu\n- **REQ-1**: như REQ-9 của job khác\n  REQ-8 cũng vậy\n- Bảo mật (REQ-2): x\n\n## Khác\n- REQ-7: y")).toEqual(["REQ-1", "REQ-2"]);
  });

  it("reads headings, tables, ranges and specs without a section", () => {
    expect(ids("## Requirements\n### REQ-1: A\ntext\n### REQ-2: B")).toEqual(["REQ-1", "REQ-2"]);
    expect(ids("### REQ-1: Yêu cầu đăng nhập\n### REQ-2: Xuất")).toEqual(["REQ-1", "REQ-2"]);
    expect(ids("## Requirements\n| ID | Text |\n|---|---|\n| REQ-4 | x |")).toEqual(["REQ-4"]);
    expect(ids("## Requirements\n- REQ-1..REQ-3: x").sort()).toEqual(["REQ-1", "REQ-2", "REQ-3"]);
    expect(ids("Must satisfy REQ-5.")).toEqual(["REQ-5"]);
    expect(planRequirementIds({ ...PLAN, spec: null })).toEqual([]);
  });
});

describe("invalidatedBy", () => {
  const reopen = (...requirementIds: string[]): PlanReopen => ({ by: "tasks", requirementIds, reason: "r" });
  const edit = (from: string, to: string): ProposalDoc => {
    expect(MARKDOWN).toContain(from);
    return { ...PLAN, spec: { title: "Spec", markdown: MARKDOWN.replace(from, to) } };
  };
  const broad = { broad: true, taskIds: ["task-1", "task-2", "task-3"], propertyIds: ["FP-1", "FP-2"] };

  it("redoes only what is linked to the reopened requirement", () => {
    const only2 = { broad: false, requirementIds: ["REQ-2"], taskIds: ["task-2"], propertyIds: ["FP-2"] };
    expect(invalidatedBy(PLAN, edit("export", "export as CSV"), reopen("REQ-2"))).toEqual(only2);
    expect(invalidatedBy(PLAN, PLAN, reopen("req-2"))).toEqual(only2);
    expect(invalidatedBy(PLAN, edit("gives a CSV", "gives a TSV"), reopen("REQ-2"))).toEqual(only2);
  });

  it("opens everything when one of the ids is unknown", () => {
    expect(invalidatedBy(PLAN, PLAN, reopen("REQ-2", "REQ-77"))).toMatchObject(broad);
    expect(invalidatedBy(PLAN, PLAN, humanReopenFromNote("Sửa REQ-1 và REQ-77"))).toMatchObject(broad);
  });

  it("reads id ranges in a person's note", () => {
    expect(humanReopenFromNote("Viết lại REQ-1 đến REQ-3").requirementIds.sort()).toEqual(["REQ-1", "REQ-2", "REQ-3"]);
    expect(humanReopenFromNote("Làm lại").requirementIds).toEqual([]);
  });

  it("adds requirements whose text changed, continuation lines included", () => {
    const result = invalidatedBy(PLAN, edit("with a password", "with a passkey"), reopen("REQ-2"));
    expect(result).toMatchObject({ broad: false, requirementIds: ["REQ-1", "REQ-2"], taskIds: ["task-1", "task-2"] });
  });

  it("ignores whitespace, wrapping of an item and the title", () => {
    const after = edit("- REQ-1: login\n  with a password", "* REQ-1:  login with\n  a password\n");
    after.spec!.title = "Other";
    expect(invalidatedBy(PLAN, after, reopen("REQ-3")).requirementIds).toEqual(["REQ-3"]);
  });

  it("goes broad when the cause is unknown", () => {
    expect(invalidatedBy(PLAN, PLAN, reopen())).toMatchObject(broad);
    expect(invalidatedBy(PLAN, PLAN, reopen("REQ-77"))).toMatchObject(broad);
    expect(invalidatedBy(PLAN, edit("Ship it", "Ship all of it"), reopen("REQ-2"))).toMatchObject(broad);
    expect(invalidatedBy(PLAN, edit("## Goal", "## Goal\n- new constraint"), reopen("REQ-2"))).toMatchObject(broad);
  });

  it("always redoes units linked to nothing", () => {
    const plan: ProposalDoc = {
      ...PLAN,
      tasks: [...PLAN.tasks, { id: "task-4", title: "Chores", requirementIds: ["REQ-77"] }],
      formalProperties: [...PLAN.formalProperties, { id: "FP-3", statement: "x" }],
    };
    expect(invalidatedBy(plan, plan, reopen("REQ-1"))).toMatchObject({ taskIds: ["task-1", "task-4"], propertyIds: ["FP-1", "FP-3"] });
  });

  it("follows a removed requirement to the tasks that depend on its task", () => {
    const after = edit("- REQ-2: export\n", "");
    after.spec!.markdown = after.spec!.markdown.replace("REQ-2 gives a CSV", "REQ-3 is kept");
    expect(invalidatedBy(PLAN, after, reopen("REQ-2")).taskIds).toEqual(["task-2", "task-3"]);
    const requirements = edit("- REQ-2: export\n", "");
    expect(invalidatedBy(PLAN, requirements, reopen("REQ-2"))).toMatchObject({ requirementIds: ["REQ-2"], taskIds: ["task-2", "task-3"] });
  });

  it("reports a new requirement even when nothing is linked to it yet", () => {
    const after = edit("- REQ-3: audit log", "- REQ-3: audit log\n- REQ-4: alerts");
    expect(invalidatedBy(PLAN, after, reopen("REQ-3"))).toMatchObject({ broad: false, requirementIds: ["REQ-3", "REQ-4"], taskIds: ["task-3"] });
  });
});

describe("crossCheckPlan", () => {
  const target = (name: string, targetRole: "full" | "docs_only"): WorkspaceTargetInput => ({
    projectName: `project-${name}`, workspaceId: `ws-${name}`, name, cwd: `/${name}`, isGit: true, targetRole,
  });
  const TARGETS = [target("docs", "docs_only"), target("repo", "full")];
  const check = (change: Partial<ProposalDoc>, formal = true, targets = TARGETS) => crossCheckPlan({ ...PLAN, ...change }, targets, { formal });
  const withTask = (extra: Record<string, unknown>) => check({ tasks: [{ ...PLAN.tasks[0], ...extra }, ...PLAN.tasks.slice(1)] });

  it("passes a consistent plan", () => {
    expect(check({})).toEqual([]);
    expect(withTask({ targetCwd: undefined, dependsOn: ["formal-model"] })).toEqual([]);
    expect(withTask({ targetCwd: "project-repo", requirementIds: ["REQ-1", "AC-1"] })).toEqual([]);
  });

  it("finds a requirement without a task", () => {
    const issues = check({ tasks: PLAN.tasks.slice(0, 2) });
    expect(issues).toEqual([{ piece: "tasks", text: "Yêu cầu REQ-3 chưa có task nào thực hiện.", requirementIds: ["REQ-3"], taskIds: [], propertyIds: [] }]);
  });

  it("finds unknown requirement ids", () => {
    expect(withTask({ requirementIds: ["REQ-1", "REQ-9"] })).toMatchObject([{ piece: "tasks", requirementIds: ["REQ-9"], taskIds: ["task-1"] }]);
    const formalProperties = [{ id: "FP-1", statement: "x", requirementIds: ["REQ-9"] }, { id: "FP-2", statement: "y" }];
    expect(check({ formalProperties })).toMatchObject([
      { piece: "formal", requirementIds: ["REQ-9"], propertyIds: ["FP-1"] },
      { piece: "formal", requirementIds: [], propertyIds: ["FP-2"], text: expect.stringContaining("chưa gắn với yêu cầu nào") },
    ]);
    expect(check({ formalProperties }, false)).toEqual([]);
  });

  it("finds bad targets", () => {
    expect(withTask({ targetCwd: "/docs" })).toMatchObject([{ piece: "tasks", taskIds: ["task-1"], text: expect.stringContaining("docs_only") }]);
    expect(withTask({ targetCwd: "/nowhere" })).toMatchObject([{ text: expect.stringContaining("không thuộc workspace nào") }]);
    expect(check({}, true, [TARGETS[0]!])).toHaveLength(3);
  });

  it("finds missing dependencies and cycles", () => {
    expect(withTask({ dependsOn: ["ghost"] })).toMatchObject([{ taskIds: ["task-1"], text: expect.stringContaining("không tồn tại: ghost") }]);
    expect(withTask({ dependsOn: ["task-3"] })).toMatchObject([
      { piece: "tasks", taskIds: ["task-1", "task-3", "task-2"], text: "Các task phụ thuộc vòng: task-1 → task-3 → task-2 → task-1." },
    ]);
    expect(crossCheckPlan({ ...PLAN, tasks: [{ ...PLAN.tasks[0], dependsOn: ["formal-model"] }, ...PLAN.tasks.slice(1)] }, TARGETS, { formal: false })).toHaveLength(1);
  });
});
