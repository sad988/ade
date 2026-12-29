import { describe, expect, it } from "vitest";
import { codePrompt, type CodePromptInput, draftPrompt, type FlowPromptInput, redraftPrompt, reviewPrompt, scoreSection, testFixPrompt } from "../server/flows/prompts";
import { newFlow } from "../server/flows/runner";
import { PAYOFF } from "../server/payoff";
import type { AdeRun, WorkspaceTaskPlan } from "../shared/contracts";
import { FlowBoardSchema } from "../shared/flows";

const NOW = "2026-01-01T00:00:00Z";
const HEADING = "## How this flow is scored";
const ROLES = ["proposer", "critic", "coder"] as const;
const FORMAL = [true, false];
type Rule = keyof typeof PAYOFF;
/** The cap limits guardedBug; it is not a rule of its own. */
const RULES = (Object.keys(PAYOFF) as Rule[]).filter((key) => key !== "guardedBugCap");
const PROPERTY = { id: "FP-1", statement: "every rule is told" };

/** The rules a role is told when the flow is not formal; formalTested is added for proposer and coder when it is. */
const EXPECTED: Record<(typeof ROLES)[number], readonly Rule[]> = {
  proposer: ["contractPass", "perReturn", "guardedBug", "unguardedBug", "finalPass"],
  critic: ["perReturn"],
  coder: ["contractPass", "perReturn", "strayFile", "weakenedTest", "finalPass"],
};

const signed = (points: number): string => `${points > 0 ? "+" : ""}${points}`;
/** The signed points a section shows, such as "+40" or "-10". */
const shown = (role: (typeof ROLES)[number], formal: boolean): Set<string> => new Set(scoreSection(role, formal).match(/[+-]\d+/g) ?? []);
const pointsOf = (keys: readonly Rule[]): Set<string> => new Set(keys.map((key) => signed(PAYOFF[key])));

function promptInput(): FlowPromptInput {
  const flow = newFlow("L1", NOW);
  const board = FlowBoardSchema.parse({ checks: { groups: [], final: [] }, flows: [flow] });
  const plan: WorkspaceTaskPlan = { id: "L1", title: "Question", description: "", targetCwd: "/repo", acceptanceCriteria: [], dependsOn: [] };
  return { run: { goal: "goal", config: {}, targets: [] } as never as AdeRun, board, plans: new Map([["L1", plan]]), flow: board.flows[0]!, cwd: "/repo" };
}

function codeInput(properties: readonly (typeof PROPERTY)[] = []): CodePromptInput {
  return { ...promptInput(), properties: properties as CodePromptInput["properties"], minorConcerns: [], misfits: [], hasEarlierCode: false };
}

describe("score section per role", () => {
  it("names each role's PAYOFF rules with their points, and formalTested only when the flow is formal (R1, R3)", () => {
    for (const formal of FORMAL) {
      for (const role of ROLES) {
        const keys: readonly Rule[] = formal && role !== "critic" ? [...EXPECTED[role], "formalTested"] : EXPECTED[role];
        expect(shown(role, formal)).toEqual(pointsOf(keys));
      }
    }
  });

  it("gives the unit and the cap of guarded bugs (R1)", () => {
    expect(scoreSection("proposer", false)).toContain(`at most ${PAYOFF.guardedBugCap} in all`);
    expect(scoreSection("coder", false)).toContain("Each changed file that no flow owns");
    expect(scoreSection("coder", false)).toContain("Each existing test you weaken");
  });

  it("shows every PAYOFF rule to at least one role when the flow is formal (FP-1)", () => {
    const told = new Set(ROLES.flatMap((role) => [...shown(role, true)]));
    for (const key of RULES) expect(told.has(signed(PAYOFF[key]))).toBe(true);
  });

  it("shows the stray-file and weakened-test penalties to the coder only, formal or not (FP-2)", () => {
    for (const formal of FORMAL) {
      for (const key of ["strayFile", "weakenedTest"] as const) {
        expect(shown("coder", formal).has(signed(PAYOFF[key]))).toBe(true);
        for (const role of ["proposer", "critic"] as const) {
          expect(shown(role, formal).has(signed(PAYOFF[key]))).toBe(false);
        }
      }
    }
  });

  it("says that ADE computes the score from its record and that the score decides nothing (R2, R4)", () => {
    for (const formal of FORMAL) {
      for (const role of ROLES) {
        const text = scoreSection(role, formal);
        expect(text).toContain("ADE works out this score from what it records");
        expect(text).toContain("does not decide pass or fail");
      }
    }
    expect(scoreSection("critic", false)).toMatch(/without naming evidence[\s\S]*changed the contract[\s\S]*reopen was right/);
    expect(scoreSection("critic", false)).toContain("Still block a contract that is wrong");
    expect(scoreSection("coder", false)).toMatch(/contract problem or needFiles/);
    expect(scoreSection("coder", false)).toContain("ask the person even when the tests pass");
  });
});

describe("where the score section goes", () => {
  it("is in the first prompt of the proposer, the critic and the coder, and in no redraft or follow-up (R5)", () => {
    const base = promptInput();
    expect(draftPrompt({ ...base, formal: true })).toContain(scoreSection("proposer", true));
    expect(reviewPrompt({ ...base, formal: false, fresh: true })).toContain(scoreSection("critic", false));
    expect(codePrompt(codeInput())).toContain(scoreSection("coder", false));
    expect(codePrompt(codeInput([PROPERTY]))).toContain(scoreSection("coder", true));
    expect(redraftPrompt(base)).not.toContain(HEADING);
    expect(reviewPrompt({ ...base, formal: false, fresh: false })).not.toContain(HEADING);
    expect(codePrompt({ ...codeInput(), moreFiles: ["src/extra.ts"] })).not.toContain(HEADING);
  });
});

describe("what keeps a flow from going round in circles", () => {
  it("tells the coder to make every rule turn a test red, and the Proposer and the Critic to check the contract against the code", () => {
    const base = promptInput();
    expect(codePrompt(codeInput())).toContain("needs a test that fails when the code breaks that rule");
    for (const prompt of [draftPrompt({ ...base, formal: false }), reviewPrompt({ ...base, formal: false, fresh: true })]) {
      expect(prompt).toContain("names only what a unit test can turn red");
      expect(prompt).toContain("open every file you name");
      expect(prompt).toContain("Ask nothing of the coder that it may not do");
    }
  });

  it("says that the last fix was not enough from the second fix on, and never for tests the final tests returned", () => {
    const fix = (testFixes: number, testFault = false) => {
      const base = promptInput();
      return testFixPrompt({ ...base, flow: { ...base.flow, testFixes }, weakTests: [{ id: "R1", advice: "a" }], testFault });
    };
    expect(fix(1)).not.toContain("Do not repeat it");
    expect(fix(2)).toContain("This is fix 2");
    expect(fix(2, true)).not.toContain("Do not repeat it");
  });
});
