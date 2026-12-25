import { describe, expect, it } from "vitest";
import { parseProposalOutput } from "../server/debate-parser";
import {
  diffProposals,
  type ProposalDoc,
  type ProposalOptions,
  readProposalDoc,
  resolveProposalTurn,
  serializeProposal,
} from "../server/debate-patch";
import type { WorkspaceTargetInput } from "../shared/contracts";

const OPTIONS: ProposalOptions = { specMode: "embedded", formal: true };

const SCOPE = "## Scope\n- keep  double spaces \n```md\n## Not a heading\n```\n\n";
const MARKDOWN = `Intro line\n\n## Goal\nShip it.\n\n${SCOPE}## Requirement IDs\n- REQ-1: first\n- REQ-2: second`;

const BASE: ProposalDoc = {
  summary: "Base plan",
  spec: { title: "Base spec", markdown: MARKDOWN },
  tasks: [
    { id: "task-1", title: "One", description: "Do one", targetCwd: "/repo", custom: { keep: [1, null] } },
    { id: "task-2", title: "Two", description: "Do two (REQ-2)", dependsOn: ["task-1"] },
  ],
  formalProperties: [
    { id: "FP-1", statement: "Lag is bounded", theorem: "lag-bound", requirementIds: ["REQ-1"] },
    { id: "FP-2", statement: "Never negative", theorem: "non-negative" },
  ],
};
const BASE_TEXT = serializeProposal(BASE);

const patchText = (patch: unknown) => `<ade_patch>${JSON.stringify(patch)}</ade_patch>`;
const fullText = (value: unknown) => `<ade_proposal>${JSON.stringify(value)}</ade_proposal>`;

function resolve(raw: string, base = BASE_TEXT, options = OPTIONS) {
  const turn = resolveProposalTurn(raw, base, options);
  if (turn.kind === "invalid") throw new Error(turn.errors.join("\n"));
  return turn;
}

function errorsOf(raw: string, base = BASE_TEXT, options = OPTIONS): string {
  const turn = resolveProposalTurn(raw, base, options);
  expect(turn.kind).toBe("invalid");
  return turn.kind === "invalid" ? turn.errors.join("\n") : "";
}

describe("patch operations", () => {
  it("rejects a replacement that silently drops a field, but allows clearing it", () => {
    const swap = (task: unknown) => patchText({ tasks: [{ op: "replace", id: "task-2", task }] });
    expect(errorsOf(swap({ title: "Two", description: "new" }))).toMatch(/leaves out "dependsOn"/);
    expect(errorsOf(swap({ title: "Two", description: "new", dependsOn: [], "...": "rest" }))).toMatch(/placeholder/);
    expect(resolve(swap({ title: "Two", description: "new", dependsOn: null })).doc.tasks[1]).toMatchObject({ dependsOn: null });
    const property = { op: "replace", id: "FP-1", property: { statement: "Lag", theorem: "lag-bound" } };
    expect(errorsOf(patchText({ formalProperties: [property] }))).toMatch(/leaves out "requirementIds"/);
  });

  it("adds, replaces and removes spec sections and keeps the others byte-identical", () => {
    const turn = resolve(
      patchText({
        spec: {
          title: "New title",
          sections: [
            { op: "replace", heading: "Goal", markdown: "## Goal\nShip it safely." },
            { op: "remove", heading: "Requirement IDs" },
            { op: "add", heading: "Acceptance Criteria", markdown: "- REQ-1 works" },
          ],
        },
      }),
    );
    expect(turn.kind).toBe("patch");
    expect(turn.doc.spec).toEqual({
      title: "New title",
      markdown: `Intro line\n\n## Goal\nShip it safely.\n\n${SCOPE}## Acceptance Criteria\n- REQ-1 works\n`,
    });
    expect(turn.doc.tasks).toEqual(BASE.tasks);
    expect(turn.doc.formalProperties).toEqual(BASE.formalProperties);
    expect(turn.changes).toEqual({
      added: ["spec:Acceptance Criteria"],
      changed: ["spec:(title)", "spec:Goal"],
      removed: ["spec:Requirement IDs"],
      removedRequirementIds: ["REQ-2"],
    });
  });

  it("separates an added section from a spec without a trailing newline", () => {
    const turn = resolve(patchText({ spec: { sections: [{ op: "add", heading: "Notes", markdown: "Text" }] } }));
    expect(turn.doc.spec?.markdown).toBe(`${MARKDOWN}\n\n## Notes\nText\n`);
    expect(turn.changes).toEqual({ added: ["spec:Notes"], changed: [], removed: [], removedRequirementIds: [] });
  });

  it("adds, replaces and removes tasks, keeping order and the addressed id", () => {
    const turn = resolve(
      patchText({
        summary: "Second plan",
        tasks: [
          { op: "add", task: { id: "task 9", title: "Nine", dependsOn: ["task-1"] } },
          { op: "add", task: { title: "Generated" } },
          { op: "replace", id: "task-1", task: { id: "other", title: "One again", description: null, targetCwd: null, custom: null } },
          { op: "remove", id: "task-2" },
        ],
      }),
    );
    expect(turn.doc.summary).toBe("Second plan");
    expect(turn.doc.tasks).toEqual([
      { id: "task-1", title: "One again", description: null, targetCwd: null, custom: null },
      { id: "task-9", title: "Nine", dependsOn: ["task-1"] },
      { id: "task-3", title: "Generated" },
    ]);
    expect(turn.doc.spec).toEqual(BASE.spec);
    expect(turn.changes).toMatchObject({ added: ["task:task-9", "task:task-3"], changed: ["task:task-1"], removed: ["task:task-2"] });
  });

  it("adds, replaces and removes formal properties", () => {
    const turn = resolve(
      patchText({
        formalProperties: [
          { op: "add", property: { id: "FP-3", statement: "Third", theorem: "third" } },
          { op: "replace", id: "FP-1", property: { statement: "Lag is tightly bounded", theorem: "lag-bound", requirementIds: [] } },
          { op: "remove", id: "FP-2" },
        ],
      }),
    );
    expect(turn.doc.formalProperties).toEqual([
      { id: "FP-1", statement: "Lag is tightly bounded", theorem: "lag-bound", requirementIds: [] },
      { id: "FP-3", statement: "Third", theorem: "third" },
    ]);
    expect(turn.changes).toMatchObject({ added: ["property:FP-3"], changed: ["property:FP-1"], removed: ["property:FP-2"] });
  });

  it("accepts an empty patch and changes nothing", () => {
    const turn = resolve("Nothing to change. <ade_patch>{}</ade_patch>");
    expect(turn.kind).toBe("patch");
    expect(turn.text).toBe(BASE_TEXT);
    expect(turn.changes).toEqual({ added: [], changed: [], removed: [], removedRequirementIds: [] });
  });
});

describe("rejected patches", () => {
  const section = (op: string, heading: string, markdown?: string) => ({ spec: { sections: [{ op, heading, markdown }] } });
  it.each<[string, unknown, RegExp]>([
    ["unknown section", section("replace", "Nope", "x"), /"Nope" does not exist/],
    ["removing an unknown section", section("remove", "Nope"), /"Nope" does not exist/],
    ["a heading that only exists in fenced code", section("remove", "Not a heading"), /does not exist/],
    ["adding an existing section", section("add", "Goal", "x"), /already exists/],
    ["a body with another heading", section("replace", "Goal", "x\n## Scope\ny"), /another `## ` heading/],
    ["an unclosed code fence", section("replace", "Goal", "```\ncode"), /unclosed code fence/],
    ["an empty body", section("replace", "Goal", " "), /non-empty text/],
    ["unknown task", { tasks: [{ op: "replace", id: "task-8", task: { title: "x" } }] }, /"task-8" does not exist/],
    ["removing an unknown task", { tasks: [{ op: "remove", id: "task-8" }] }, /"task-8" does not exist/],
    ["adding an existing task", { tasks: [{ op: "add", task: { id: "task-1", title: "x" } }] }, /already exists/],
    ["unknown property", { formalProperties: [{ op: "remove", id: "FP-9" }] }, /"FP-9" does not exist/],
    ["two operations on one task", { tasks: [{ op: "remove", id: "task-2" }, { op: "remove", id: "task-2" }] }, /more than one/],
    ["an unknown op", { tasks: [{ op: "merge", id: "task-2" }] }, /\.op must be/],
    ["a missing payload", { tasks: [{ op: "replace", id: "task-2" }] }, /must be an object/],
    ["an unknown patch key", { task: [] }, /unexpected key "task"/],
    ["an unknown op key", { tasks: [{ op: "remove", id: "task-2", why: "x" }] }, /unexpected key "why"/],
    ["ops that are not a list", { tasks: { op: "remove", id: "task-2" } }, /must be an array/],
    ["a dangling dependency", { tasks: [{ op: "remove", id: "task-1" }] }, /depends on "task-1"/],
    ["removing every task", { tasks: [{ op: "remove", id: "task-1" }, { op: "remove", id: "task-2" }] }, /at least one task/],
    ["an oversized spec", section("replace", "Goal", "x".repeat(24_001)), /limit is 24000/],
    [
      "a theorem name that is already used",
      { formalProperties: [{ op: "add", property: { id: "FP-3", statement: "x", theorem: "lag-bound" } }] },
      /already used/,
    ],
  ])("rejects %s", (_name, patch, message) => {
    expect(errorsOf(patchText(patch))).toMatch(message);
  });

  it("rejects the whole patch when one of several operations is wrong", () => {
    const patch = { summary: "New", tasks: [{ op: "remove", id: "task-2" }, { op: "remove", id: "task-7" }] };
    expect(errorsOf(patchText(patch))).toMatch(/task-7/);
  });

  it("rejects malformed and truncated patches, even with an empty block inside a cut-off string", () => {
    expect(errorsOf('<ade_patch>{"summary": "x",}</ade_patch>')).toMatch(/not valid JSON/);
    expect(errorsOf('<ade_patch>{"summary": "x", "tasks": [')).toMatch(/cut off/);
    expect(errorsOf('<ade_patch>{"summary": "say <ade_patch>{}</ade_patch> and')).toMatch(/cut off/);
    expect(errorsOf(`${patchText({ summary: "draft" })} final: <ade_patch>{"summary": "fin`)).toMatch(/cut off/);
    expect(errorsOf("No block at all")).toMatch(/no readable/);
  });

  it("rejects a patch without a base proposal", () => {
    expect(errorsOf(patchText({}), "")).toMatch(/no readable previous proposal/i);
    expect(errorsOf(patchText({}), "free text")).toMatch(/no readable previous proposal/i);
  });
});

describe("reading replies", () => {
  it("ignores tags in prose and inside JSON strings, and uses the last valid block", () => {
    const summary = 'Explain <ade_patch>{}</ade_patch> and </ade_patch> with } and "quotes"';
    const raw = [
      "I send an `<ade_patch>` block instead of <ade_proposal>{...}</ade_proposal>.",
      patchText({ summary: "first" }),
      `<ade_patch>\n\`\`\`json\n${JSON.stringify({ summary })}\n\`\`\`\n</ade_patch>`,
      "The <ade_patch> above is final.",
    ].join("\n");
    const turn = resolve(raw);
    expect(turn.kind).toBe("patch");
    expect(turn.doc.summary).toBe(summary);
  });

  it("prefers a full proposal and accepts <ade_plan> and fenced JSON", () => {
    expect(resolve(`${patchText({ summary: "p" })}${fullText({ ...BASE, summary: "f" })}`)).toMatchObject({
      kind: "full",
      doc: { summary: "f" },
    });
    expect(readProposalDoc(`<ade_plan>${JSON.stringify(BASE)}</ade_plan>`)).toEqual(BASE);
    expect(readProposalDoc(`Plan:\n\`\`\`json\n${JSON.stringify(BASE)}\n\`\`\``)).toEqual(BASE);
    expect(readProposalDoc("free text")).toBeNull();
  });

  it("does not read patch operations as a full proposal", () => {
    const ops = { tasks: [{ op: "remove", id: "task-2" }] };
    expect(errorsOf(fullText(ops))).toMatch(/patch operation/);
    expect(errorsOf(`\`\`\`json\n${JSON.stringify(ops)}\n\`\`\``)).toMatch(/patch operation/);
  });

  it("gives tasks without an id a stable unique id that dependsOn can use", () => {
    const tasks = [{ title: "a" }, { title: "b", dependsOn: ["task 1"] }, { id: "task-1", title: "c" }];
    const doc = readProposalDoc(fullText({ summary: "s", tasks }));
    expect(doc?.tasks.map((t) => t.id)).toEqual(["task-4", "task-2", "task-1"]);
    expect(doc?.tasks[1]?.dependsOn).toEqual(["task-1"]);
  });
});

describe("full revisions", () => {
  it("has no changes without a base", () => {
    expect(resolve(BASE_TEXT, "")).toMatchObject({ kind: "full", text: BASE_TEXT, changes: null });
  });

  it("lists every dropped unit and requirement", () => {
    const turn = resolve(
      fullText({
        summary: "Smaller",
        spec: { title: "Base spec", markdown: "## Goal\nShip it.\n\n## Requirement IDs\n- REQ-1: first" },
        tasks: [BASE.tasks[0]],
      }),
    );
    expect(turn.changes).toEqual({
      added: [],
      changed: ["spec:Requirement IDs"],
      removed: ["spec:(preamble)", "spec:Scope", "task:task-2", "property:FP-1", "property:FP-2"],
      removedRequirementIds: ["REQ-2"],
    });
  });

  it("reports a requirement that left the spec although a task still mentions it", () => {
    const after = { ...BASE, spec: { title: "Base spec", markdown: MARKDOWN.replace("- REQ-2: second", "") } };
    expect(diffProposals(BASE, after).removedRequirementIds).toEqual(["REQ-2"]);
  });

  it("rejects duplicate ids, missing specs, bad dependencies and lossy properties", () => {
    expect(errorsOf(fullText({ ...BASE, tasks: [BASE.tasks[0], BASE.tasks[0]] }))).toMatch(/Duplicate task id "task-1"/);
    expect(errorsOf(fullText({ ...BASE, spec: undefined }))).toMatch(/needs a `spec`/);
    expect(errorsOf(fullText({ ...BASE, tasks: [] }))).toMatch(/at least one task/);
    expect(errorsOf(fullText({ ...BASE, formalProperties: [{ id: "FP-1" }] }))).toMatch(/needs a `statement`/);
    const many = Array.from({ length: 17 }, (_, i) => ({ id: `FP-${i + 1}`, statement: "s", theorem: `t${i}` }));
    expect(errorsOf(fullText({ ...BASE, formalProperties: many }))).toMatch(/16 of 17/);
  });

  it("follows specMode and formal options", () => {
    const tasks = [{ id: "task-1", title: "One", dependsOn: ["formal-model"] }];
    const raw = fullText({ summary: "s", tasks });
    expect(resolve(raw, "", { specMode: "off", formal: true }).doc.spec).toBeNull();
    expect(errorsOf(raw, "", { specMode: "off", formal: false })).toMatch(/formal-model/);
  });
});

describe("serializeProposal", () => {
  const targets: WorkspaceTargetInput[] = [
    { workspaceId: "w1", projectName: "Repo", name: "main", cwd: "/repo", isGit: true, targetRole: "full" },
  ];

  it("is read back losslessly even with nested tags and fences in the text", () => {
    const markdown = "## Goal\nEmit </ade_proposal> and <ade_proposal>{}</ade_proposal>.\n```json\n{ \"tasks\": [] }\n```\n- REQ-1: x";
    const doc: ProposalDoc = { ...BASE, spec: { title: "T <b>", markdown } };
    const text = serializeProposal(doc);
    expect(readProposalDoc(text)).toEqual(doc);

    const parsed = parseProposalOutput(text, targets, true, "slug", { specMode: "embedded", formal: true });
    expect(parsed.summary).toBe("Base plan");
    expect(parsed.spec).toEqual({ title: "T <b>", markdown });
    expect(parsed.tasks.map((t) => [t.id, t.title, t.dependsOn])).toEqual([
      ["task-1", "One", []],
      ["task-2", "Two", ["task-1"]],
    ]);
    expect(parsed.formalProperties.map((p) => [p.id, p.theorem])).toEqual([
      ["FP-1", "lag-bound"],
      ["FP-2", "non-negative"],
    ]);
  });
});
