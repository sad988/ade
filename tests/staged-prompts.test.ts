import { describe, expect, it } from "vitest";
import { parseCritiqueOutput } from "../server/debate-parser";
import type { DraftPieceId } from "../server/engine/plan-pieces";
import {
  buildCrossCheckPrompt,
  buildPieceCriticPrompt,
  buildPieceDraftPrompt,
  buildPieceRetryPrompt,
  buildPieceRevisionPrompt,
  buildPieceSynthesizerPrompt,
  parseCrossCheckReply,
  parseReopenRequest,
} from "../server/engine/staged-prompts";

const DRAFT = `<ade_proposal>\n{"summary":"${"long ".repeat(10_000)}END","tasks":[]}\n</ade_proposal>`;
const PIECES: DraftPieceId[] = ["requirements", "formal", "tasks"];
const FIELD: Record<DraftPieceId, string> = {
  requirements: '  "spec": {',
  formal: '  "formalProperties": [',
  tasks: '  "tasks": [',
};

const base = (piece: DraftPieceId) => ({ piece, goal: "GOAL-TEXT", draftText: DRAFT, formal: true });

const builders = {
  draft: (piece: DraftPieceId, extra = {}) =>
    buildPieceDraftPrompt({ ...base(piece), autoCreateWorktree: true, ...extra }),
  revision: (piece: DraftPieceId, extra = {}) =>
    buildPieceRevisionPrompt({ ...base(piece), round: 2, feedback: "FEEDBACK-TEXT", ...extra }),
  retry: (piece: DraftPieceId, extra = {}) =>
    buildPieceRetryPrompt({ ...base(piece), errors: ["ERROR-TEXT"], ...extra }),
  critic: (piece: DraftPieceId, extra = {}) =>
    buildPieceCriticPrompt({ ...base(piece), round: 1, maxRounds: 3, ...extra }),
  synthesizer: (piece: DraftPieceId, extra = {}) =>
    buildPieceSynthesizerPrompt({ ...base(piece), openConcerns: ["OPEN-TEXT"], ...extra }),
};

const count = (text: string, part: string) => text.split(part).length - 1;

describe("staged prompts", () => {
  const cases = Object.entries(builders).flatMap(([name, build]) =>
    PIECES.map((piece) => ({ name, piece, build })),
  );

  it.each(cases)("$name/$piece holds the whole draft once and the goal only with a brief", ({ piece, build }) => {
    const bare = build(piece);
    expect(count(bare, DRAFT)).toBe(1);
    expect(bare).not.toContain("GOAL-TEXT");
    const briefed = build(piece, { contextBrief: "BRIEF-TEXT" });
    expect(count(briefed, DRAFT)).toBe(1);
    expect(count(briefed, "GOAL-TEXT")).toBe(1);
    expect(count(briefed, "BRIEF-TEXT")).toBe(1);
  });

  it.each(cases)("$name/$piece explains reopening to later parts only", ({ name, piece, build }) => {
    const explains = build(piece).includes('<ade_reopen>{"requirementIds":["REQ-2"],"reason":"..."}</ade_reopen>');
    expect(explains).toBe(piece !== "requirements" && name !== "synthesizer");
  });

  it.each(PIECES)("asks only for the fields of %s", (piece) => {
    for (const build of [builders.draft, builders.revision, builders.retry, builders.synthesizer]) {
      const prompt = build(piece);
      for (const other of PIECES) expect(prompt.includes(FIELD[other])).toBe(other === piece);
    }
  });

  it("uses a patch for revisions and a complete part elsewhere", () => {
    expect(builders.revision("tasks")).toContain("<ade_patch>\n{");
    for (const build of [builders.draft, builders.retry, builders.synthesizer]) {
      expect(build("tasks")).not.toContain("<ade_patch>\n{");
      expect(build("tasks")).toContain("`<ade_proposal>...</ade_proposal>`");
    }
  });

  it("states the rules of each part", () => {
    const requirements = builders.draft("requirements");
    for (const section of ["Goal", "Scope", "Non-Goals", "Constraints", "Architecture Notes", "Requirement IDs", "Acceptance Criteria"]) {
      expect(requirements).toContain(`**${section}**`);
    }
    expect(requirements).toContain("Do NOT list tasks");
    expect(builders.draft("formal")).toContain('"formalProperties": []');
    expect(builders.draft("tasks")).toContain("cover EVERY requirement");
    expect(builders.draft("tasks")).toContain("give the reason in the `description`");
  });

  it("does not mention formal properties when formal is off", () => {
    for (const build of Object.values(builders)) {
      expect(build("tasks", { formal: false })).not.toMatch(/formal/i);
      expect(build("requirements", { formal: false })).not.toMatch(/formal/i);
    }
    expect(buildCrossCheckPrompt({ goal: "g", draftText: DRAFT, formal: false })).not.toMatch(/formal|propertyIds/i);
  });

  it("carries the seed, guidance, feedback, errors and open concerns", () => {
    const extra = { specSeed: { title: "Seed", markdown: "SEED-TEXT" }, userNote: "NOTE-TEXT" };
    expect(builders.draft("requirements", extra)).toContain("SEED-TEXT");
    expect(builders.draft("requirements", extra)).toContain("NOTE-TEXT");
    expect(builders.draft("tasks", extra)).not.toContain("SEED-TEXT");
    expect(builders.revision("tasks", extra)).toContain("NOTE-TEXT");
    expect(builders.revision("tasks")).toContain("FEEDBACK-TEXT");
    expect(builders.retry("tasks")).toContain("- ERROR-TEXT");
    expect(builders.synthesizer("tasks")).toContain("- OPEN-TEXT");
  });

  it("limits a reopened part to its reopened ids", () => {
    for (const build of [builders.revision, builders.retry, builders.synthesizer]) {
      expect(build("tasks")).not.toContain("Partly Reopened");
      expect(build("tasks", { reopenedIds: ["task-2", "task-5"] })).toContain("`task-2`, `task-5`");
      expect(build("tasks", { reopenedIds: [] })).toContain("No existing task may be changed");
    }
  });

  it("gives the critic severities, changes, known issues and open minor concerns", () => {
    const prompt = builders.critic("tasks", {
      changes: { added: ["task:task-3"], changed: [], removed: [], removedRequirementIds: [] },
      knownIssues: ["KNOWN-TEXT"],
      openMinorConcerns: [{ text: "nit", taskIds: ["task-1"] }],
    });
    expect(prompt).toContain("`blocking`: it would make execution wrong");
    expect(prompt).toContain("`minor`: a real improvement");
    expect(prompt).toContain("Never downgrade a concern");
    expect(prompt).toContain("- Added: `task:task-3`");
    expect(prompt).toContain("- KNOWN-TEXT");
    expect(prompt).toContain('- {"text":"nit","taskIds":["task-1"],"severity":"minor"}');
  });

  it.each(PIECES)("shows a critic format for %s that the critique parser accepts", (piece) => {
    const json = /```json\n([\s\S]*?)\n```/.exec(builders.critic(piece))![1]!;
    const parsed = parseCritiqueOutput(`<ade_critic>${json}</ade_critic>`);
    expect(parsed.concerns).toEqual(["Specific concern 1"]);
    expect(parsed.minorConcerns).toEqual([{ text: "Specific concern 2", requirementIds: ["REQ-2"] }]);
  });

  it("shows a cross-check format that its own parser accepts", () => {
    const prompt = buildCrossCheckPrompt({ goal: "GOAL-TEXT", contextBrief: "BRIEF", draftText: DRAFT, formal: true });
    expect(count(prompt, DRAFT)).toBe(1);
    expect(count(prompt, "GOAL-TEXT")).toBe(1);
    const json = /```json\n([\s\S]*?)\n```/.exec(prompt)![1]!;
    expect(parseCrossCheckReply(`<ade_critic>${json}</ade_critic>`).issues.map((i) => i.piece)).toEqual(["formal", "tasks"]);
  });
});

describe("parseReopenRequest", () => {
  const tag = (body: string) => `Text\n<ade_reopen>${body}</ade_reopen>\nmore`;

  it("reads ids and reason", () => {
    expect(parseReopenRequest(tag('{"requirementIds":["req-2","REQ-2","REQ-3"],"reason":" Conflict "}'), "tasks")).toEqual({
      by: "tasks",
      requirementIds: ["REQ-2", "REQ-3"],
      reason: "Conflict",
    });
    expect(parseReopenRequest(tag('\n```json\n{"requirementIds":"REQ-2","reason":"r"}\n```\n'), "formal")?.requirementIds).toEqual(["REQ-2"]);
  });

  it.each([
    "No tag",
    "I do not need `<ade_reopen>` here.",
    "The form is <ade_reopen>{...}</ade_reopen>.",
    tag('{"requirementIds":["REQ-2"],"reason":"..."}'),
    tag("{}"),
    tag('{"requirementIds":["REQ-2",}'),
    `<ade_critic>${JSON.stringify({ text: tag('{"requirementIds":["REQ-2"],"reason":"quoted"}') })}</ade_critic>`,
  ])("ignores %s", (raw) => {
    expect(parseReopenRequest(raw, "tasks")).toBeNull();
  });

  it.each([
    [tag('{"requirementIds":["REQ-2",],"reason":"Limits clash"}'), "Limits clash"],
    [tag('{"requirementIds":["REQ-2"],"reason":"The "max" clashes"}'), 'The "max" clashes'],
    ['<ade_reopen>{"requirementIds":["REQ-2"],"reason":"Limits cla', "Limits cla"],
    [tag('{"reason":"Limits clash"}'), "Limits clash"],
  ])("is broad when the ids cannot be trusted: %s", (raw, reason) => {
    expect(parseReopenRequest(raw, "tasks")).toEqual({ by: "tasks", requirementIds: [], reason });
  });

  it("survives a closing tag quoted in the reason and merges several requests", () => {
    const first = tag('{"requirementIds":["REQ-1"],"reason":"See </ade_reopen> here"}');
    const second = tag('{"requirementIds":["REQ-4"],"reason":"Other"}');
    expect(parseReopenRequest(first + second, "formal")).toEqual({
      by: "formal",
      requirementIds: ["REQ-1", "REQ-4"],
      reason: "See </ade_reopen> here\nOther",
    });
  });

  it("keeps ids sent without a reason", () => {
    expect(parseReopenRequest(tag('{"requirementIds":["REQ-2"]}'), "tasks")).toMatchObject({ requirementIds: ["REQ-2"] });
  });
});

describe("parseCrossCheckReply", () => {
  const reply = (body: unknown) => `Checked.\n<ade_critic>${JSON.stringify(body)}</ade_critic>`;
  const noIds = { requirementIds: [], taskIds: [], propertyIds: [] };

  it("splits findings by severity and normalizes ids", () => {
    const parsed = parseCrossCheckReply(
      reply({
        verdict: "CONSENSUS",
        summary: "s",
        concerns: [
          { text: "Old limit", severity: "blocking", piece: "Formal", requirementIds: ["req-1"], taskIds: ["task 2"], propertyIds: ["fp 1"] },
          { text: "nit", severity: "minor", piece: "tasks", taskIds: ["task-1"], propertyIds: ["FP-1"] },
        ],
      }),
    );
    expect(parsed).toEqual({
      summary: "s",
      issues: [{ piece: "formal", text: "Old limit", requirementIds: ["REQ-1"], taskIds: ["task-2"], propertyIds: ["FP-1"] }],
      minorConcerns: [{ text: "nit", taskIds: ["task-1"] }],
    });
  });

  it.each([
    [{ piece: "plan", taskIds: ["task-1"], requirementIds: ["REQ-1"] }, "tasks"],
    [{ piece: "plan", propertyIds: ["FP-1"], requirementIds: ["REQ-1"] }, "formal"],
    [{ requirementIds: ["REQ-1"] }, "requirements"],
    [{ piece: 7 }, "tasks"],
    [{ piece: "task", requirementIds: ["REQ-1"] }, "tasks"],
  ])("maps %j to %s", (fields, piece) => {
    const parsed = parseCrossCheckReply(reply({ verdict: "CONCERNS", concerns: [{ text: "x", ...fields }] }));
    expect(parsed.issues.map((i) => i.piece)).toEqual([piece]);
  });

  it("treats strings and malformed entries as blocking", () => {
    const parsed = parseCrossCheckReply(reply({ verdict: "CONSENSUS", concerns: ["plain", { issue: "k", severity: "minor" }, null] }));
    expect(parsed.issues).toEqual([
      { piece: "tasks", text: "plain", ...noIds },
      { piece: "tasks", text: '{"issue":"k","severity":"minor"}', ...noIds },
    ]);
  });

  it("follows the verdict when there is no concern", () => {
    expect(parseCrossCheckReply(reply({ verdict: "CONSENSUS", summary: "ok", concerns: [] })).issues).toEqual([]);
    expect(parseCrossCheckReply(reply({ verdict: "CONCERNS", summary: "Bad", concerns: [] })).issues).toEqual([
      { piece: "tasks", text: "Bad", ...noIds },
    ]);
    const onlyMinor = reply({ verdict: "CONCERNS", concerns: [{ text: "nit", severity: "minor" }] });
    expect(parseCrossCheckReply(onlyMinor).issues).toEqual([]);
  });

  it.each(["", "All good, CONSENSUS.", "<ade_critic>{broken</ade_critic>", '```json\n{"tasks":[]}\n```'])(
    "never passes an unreadable reply: %j",
    (raw) => {
      const { issues } = parseCrossCheckReply(raw);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({ piece: "tasks", ...noIds });
    },
  );

  it("reads a block whose strings quote the tags", () => {
    const text = "Stops at </ade_critic> even inside <ade_critic>";
    const raw = `I end with \`<ade_critic>...</ade_critic>\`.\n${reply({ verdict: "CONCERNS", concerns: [{ text, piece: "tasks" }] })}`;
    expect(parseCrossCheckReply(raw).issues.map((i) => i.text)).toEqual([text]);
  });
});
