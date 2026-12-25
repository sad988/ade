import { describe, expect, it } from "vitest";
import {
  buildCriticPrompt,
  buildFullProposalRetryPrompt,
  buildProposerRevisionPrompt,
  parseCritiqueOutput,
} from "../server/debate-parser";

const critic = (body: unknown) => `Review done.\n<ade_critic>${JSON.stringify(body)}</ade_critic>`;

describe("parseCritiqueOutput severity", () => {
  it("splits blocking and minor concerns and normalizes their ids", () => {
    const parsed = parseCritiqueOutput(
      critic({
        verdict: "CONCERNS",
        summary: "s",
        concerns: [
          { text: "No auth", severity: "blocking", taskIds: ["task-1"] },
          { text: " Rename helper ", severity: " Minor ", taskIds: ["task 2", 3], requirementIds: ["req-1"] },
        ],
        suggestions: ["Add auth", 4],
      }),
    );
    expect(parsed).toEqual({
      verdict: "CONCERNS",
      summary: "s",
      concerns: ["No auth"],
      minorConcerns: [{ text: "Rename helper", taskIds: ["task-2"], requirementIds: ["REQ-1"] }],
      suggestions: ["Add auth"],
    });
  });

  it.each([
    ["CONCERNS", [{ text: "nit", severity: "minor" }], "CONSENSUS"],
    ["CONSENSUS", [{ text: "nit", severity: "minor" }], "CONSENSUS"],
    ["CONSENSUS", [{ text: "bad", severity: "blocking" }], "CONCERNS"],
    ["CONSENSUS", ["legacy text"], "CONCERNS"],
    ["CONSENSUS", [{ text: "no severity" }], "CONCERNS"],
    ["CONSENSUS", [{ text: "odd", severity: "major" }], "CONCERNS"],
    ["CONCERNS", [], "CONCERNS"],
    ["CONCERNS", undefined, "CONCERNS"],
    ["CONSENSUS", [], "CONSENSUS"],
    ["APPROVED", undefined, "CONSENSUS"],
  ])("verdict %s with %j becomes %s", (verdict, concerns, expected) => {
    expect(parseCritiqueOutput(critic({ verdict, concerns })).verdict).toBe(expected);
  });

  it("keeps malformed entries as blocking instead of dropping them", () => {
    const parsed = parseCritiqueOutput(
      critic({
        verdict: "CONSENSUS",
        concerns: [{ issue: "wrong key", severity: "minor" }, { text: { a: 1 }, severity: "minor" }, 7, " ", null],
      }),
    );
    expect(parsed.verdict).toBe("CONCERNS");
    expect(parsed.concerns).toEqual([
      '{"issue":"wrong key","severity":"minor"}',
      '{"text":{"a":1},"severity":"minor"}',
      "7",
    ]);
    expect(parsed.minorConcerns).toEqual([]);
    expect(parseCritiqueOutput(critic({ verdict: "CONSENSUS", concerns: { text: "alone" } })).concerns).toEqual(["alone"]);
  });

  it("survives concern texts and prose that quote the critic tags", () => {
    const text = "Parser stops at </ade_critic> and </ade_critic> even inside <ade_critic>";
    const block = critic({ verdict: "CONSENSUS", concerns: [{ text, severity: "blocking" }] });
    expect(parseCritiqueOutput(block).concerns).toEqual([text]);
    expect(parseCritiqueOutput(`I end with \`<ade_critic>...</ade_critic>\`.\n${block}`).concerns).toEqual([text]);
  });

  it("keeps the free-text fallback", () => {
    expect(parseCritiqueOutput("CONSENSUS reached")).toMatchObject({ verdict: "CONSENSUS", concerns: [], minorConcerns: [] });
    expect(parseCritiqueOutput("I have CONCERNS")).toMatchObject({ verdict: "CONCERNS", concerns: [], minorConcerns: [] });
  });
});

describe("debate prompts", () => {
  const criticInput = { round: 2, maxRounds: 3, goal: "g", proposalText: "FULL MERGED PROPOSAL" };

  it("defines severities and shows the object shape to the Critic", () => {
    const prompt = buildCriticPrompt(criticInput);
    expect(prompt).toContain("`blocking`: it would make execution wrong, miss a requirement, be unsafe");
    expect(prompt).toContain("Never downgrade a concern");
    expect(prompt).toContain('"severity": "minor"');
    expect(prompt).not.toContain("## Changes In This Revision");
    const example = /```json\n([\s\S]*?)```/.exec(prompt)?.[1] ?? "";
    expect(JSON.parse(example).concerns).toHaveLength(2);
    expect(buildCriticPrompt({ ...criticInput, specMode: "off" })).not.toContain("REQ-1");
  });

  it("lists changed units next to the full proposal", () => {
    const prompt = buildCriticPrompt({
      ...criticInput,
      changes: { added: ["task:task-3"], changed: ["spec:Scope"], removed: [], removedRequirementIds: ["REQ-4"] },
    });
    expect(prompt).toContain("FULL MERGED PROPOSAL");
    expect(prompt).toContain("- Added: `task:task-3`");
    expect(prompt).toContain("- Changed: `spec:Scope`");
    expect(prompt).toContain("- Removed: (none)");
    expect(prompt).toContain("- Requirement IDs no longer present: `REQ-4`");
    expect(prompt).toContain("still check the whole merged proposal");
  });

  it("asks for a patch only when allowed and leaves the legacy prompt untouched", () => {
    const input = { round: 2, criticFeedback: "fb", userNote: "note", formal: true };
    expect(buildProposerRevisionPrompt(input)).toBe(
      [
        "## Debate Round 2 — Address Critique & Revise Proposal",
        "### Human Guidance\nnote\n",
        "### Critic Feedback",
        "fb",
        "Respond directly to each concern: accept valid points, refute with evidence if needed, and output an updated `<ade_proposal>{...}</ade_proposal>` JSON block including the revised `spec` (Goal, Scope, Non-Goals, Constraints, Architecture Notes, Requirement IDs, Acceptance Criteria) and traceable `tasks`.",
        "Keep `formalProperties` in the JSON (revise them as the critique requires).",
      ].join("\n"),
    );
    expect(buildProposerRevisionPrompt({ ...input, allowPatch: false })).toBe(buildProposerRevisionPrompt(input));

    const patch = buildProposerRevisionPrompt({ ...input, allowPatch: true });
    for (const part of ["fb", "note", "keeps every unit you do not mention", "<ade_proposal>", "minor ones only when"]) {
      expect(patch).toContain(part);
    }
    const example = /<ade_patch>\n([\s\S]*?)<\/ade_patch>\n/.exec(patch)?.[1] ?? "";
    expect(Object.keys(JSON.parse(example))).toEqual(["summary", "spec", "tasks", "formalProperties"]);
  });

  it("limits the patch format to the enabled parts", () => {
    const patch = buildProposerRevisionPrompt({ round: 2, criticFeedback: "fb", allowPatch: true, specMode: "off" });
    const example = /<ade_patch>\n([\s\S]*?)<\/ade_patch>\n/.exec(patch)?.[1] ?? "";
    expect(Object.keys(JSON.parse(example))).toEqual(["summary", "tasks"]);
    expect(patch).not.toContain("heading");
    expect(patch).not.toContain("formalProperties");
  });

  it("retries with the errors and the untruncated current proposal", () => {
    const currentProposalText = `<ade_proposal>${"x".repeat(60_000)}END</ade_proposal>`;
    const input = { round: 2, errors: ["unknown task task-9", "bad JSON"], currentProposalText };
    const full = buildFullProposalRetryPrompt({ ...input, formal: true });
    expect(full).toContain("- unknown task task-9\n- bad JSON");
    expect(full).toContain(currentProposalText);
    expect(full).toContain("Do NOT send an `<ade_patch>`");
    expect(full).toContain("`spec`");
    expect(full).toContain("`formalProperties`");
    const off = buildFullProposalRetryPrompt({ ...input, specMode: "off" });
    expect(off).not.toContain("`spec`");
    expect(off).not.toContain("formalProperties");
  });
});
