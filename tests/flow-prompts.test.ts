import { describe, expect, it } from "vitest";
import { testArguments } from "../server/flows/checks";
import { codePrompt, type CodePromptInput, draftPrompt, type FlowPromptInput, redraftPrompt, reviewPrompt, scoreSection, testFixPrompt } from "../server/flows/prompts";
import { newFlow } from "../server/flows/runner";
import { PAYOFF } from "../server/payoff";
import type { AdeRun, WorkspaceTaskPlan } from "../shared/contracts";
import { FlowBoardSchema, FlowChecksSchema } from "../shared/flows";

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

const COMMANDS_HEAD = "## Build and test commands";
const COMMANDS_INTRO =
  "ADE runs these commands itself, without a shell. Each cwd is relative to the root of the worktree. Write test selectors for that cwd, with no shell flags.";
const NO_GROUP = "This flow is in no group yet; ADE picks one by its files when its tests run";

/** The section of the commands, from its heading up to the next section. */
function commandsOf(prompt: string): string {
  const start = prompt.indexOf(COMMANDS_HEAD);
  if (start < 0) return "";
  const rest = prompt.slice(start);
  const end = rest.indexOf("\n\n## ", COMMANDS_HEAD.length);
  return end < 0 ? rest : rest.slice(0, end);
}

/** The flow L1 on a board with these checks. */
function withChecks(checks: unknown): FlowPromptInput {
  const base = promptInput();
  return { ...base, board: { ...base.board, checks: FlowChecksSchema.parse(checks) } };
}

const commandsWith = (checks: unknown): string => commandsOf(draftPrompt({ ...withChecks(checks), formal: false }));

describe("build and test commands in the prompts of a flow", () => {
  it("gives the build and the test command of the group the flow is in, as ADE runs them (R1)", () => {
    const checks = {
      groups: [
        {
          id: "web",
          flows: ["L1"],
          build: [{ name: "check", argv: ["npx", "vue-tsc", "--noEmit"], cwd: "src/web" }],
          test: { name: "contract", argv: ["npx", "vitest", "run", "src/a.test.ts"], cwd: "src/web" },
        },
      ],
    };
    expect(commandsWith(checks)).toBe(
      [COMMANDS_HEAD, COMMANDS_INTRO, '- build in `src/web`: ["npx","vue-tsc","--noEmit"]', '- test in `src/web`: ["npx","vitest","run","src/a.test.ts"]'].join("\n"),
    );
  });

  it("writes the working directory as a dot when it is empty (R1)", () => {
    const checks = { groups: [{ id: "api", flows: ["L1"], test: { name: "contract", argv: ["run", "{tests}"] } }] };
    expect(commandsWith(checks)).toBe(
      [COMMANDS_HEAD, COMMANDS_INTRO, '- test in `.`: ["run","{tests}"]; "{tests}" is replaced by one argument per test'].join("\n"),
    );
  });

  it("names testJoin when the group has one, even an empty one, and how each argument with {tests} is replaced (R1, R2)", () => {
    const joined = { groups: [{ id: "api", flows: ["L1"], test: { name: "contract", argv: ["mvn", "-o", "-Dtest={tests}"], cwd: "src/api" }, testJoin: "," }] };
    expect(commandsWith(joined)).toBe(
      [COMMANDS_HEAD, COMMANDS_INTRO, '- test in `src/api`: ["mvn","-o","-Dtest={tests}"], testJoin ","; "-Dtest={tests}" is joined into one argument with ","'].join("\n"),
    );
    const empty = { groups: [{ id: "api", flows: ["L1"], test: { name: "contract", argv: ["run", "{tests}"] }, testJoin: "" }] };
    expect(commandsWith(empty)).toBe(
      [COMMANDS_HEAD, COMMANDS_INTRO, '- test in `.`: ["run","{tests}"], testJoin ""; "{tests}" is joined into one argument with ""'].join("\n"),
    );
  });

  it("joins with a space when there is no testJoin and the argument is not exactly {tests} (R2)", () => {
    const checks = { groups: [{ id: "api", flows: ["L1"], test: { name: "contract", argv: ["mvn", "-Dtest={tests}"] } }] };
    expect(commandsWith(checks)).toBe(
      [COMMANDS_HEAD, COMMANDS_INTRO, '- test in `.`: ["mvn","-Dtest={tests}"]; "-Dtest={tests}" is joined into one argument with " "'].join("\n"),
    );
  });

  it("says that the flow is in no group yet and lists every group with its id (R4)", () => {
    const checks = {
      groups: [
        { id: "api", flows: ["L3"], test: { name: "contract", argv: ["mvn", "{tests}"], cwd: "src/api" } },
        {
          id: "web",
          flows: ["L2"],
          build: [{ name: "check", argv: ["npx", "vue-tsc"], cwd: "src/web" }],
          test: { name: "contract", argv: ["npx", "vitest", "run", "{tests}"], cwd: "src/web" },
        },
      ],
    };
    expect(commandsWith(checks)).toBe(
      [
        COMMANDS_HEAD,
        COMMANDS_INTRO,
        NO_GROUP,
        "Group `api`:",
        '- test in `src/api`: ["mvn","{tests}"]; "{tests}" is replaced by one argument per test',
        "Group `web`:",
        '- build in `src/web`: ["npx","vue-tsc"]',
        '- test in `src/web`: ["npx","vitest","run","{tests}"]; "{tests}" is replaced by one argument per test',
      ].join("\n"),
    );
  });

  it("lists the final unit commands, and says that one runs every test file only when its arguments name no selector (R3)", () => {
    const checks = {
      groups: [
        { id: "api", flows: ["L1"], test: { name: "contract", argv: ["mvn", "-o", "pl", "{tests}"], cwd: "src/api" } },
        { id: "web", flows: ["L2"], test: { name: "contract", argv: ["npx", "zzz-only", "{tests}"], cwd: "src/web" } },
      ],
      final: [
        { name: "unit", kind: "unit", argv: ["mvn", "-o", "test"], cwd: "src/api" },
        { name: "unit with selector", kind: "unit", argv: ["mvn", "-o", "test", "-Dtest=Foo"], cwd: "src/api" },
        { name: "unit of web", kind: "unit", argv: ["npx", "zzz-only"], cwd: "src/web" },
        { name: "unit path", kind: "unit", argv: ["npx", "vitest", "run", "src/a.test.ts"], cwd: "src/web" },
        { name: "e2e", kind: "e2e", argv: ["npm", "run", "test:e2e"], cwd: "src/web" },
      ],
    };
    expect(commandsWith(checks)).toBe(
      [
        COMMANDS_HEAD,
        COMMANDS_INTRO,
        '- test in `src/api`: ["mvn","-o","pl","{tests}"]; "{tests}" is replaced by one argument per test',
        "Final unit tests, run once after every flow has passed:",
        '- unit in `src/api`: ["mvn","-o","test"]; runs every test file',
        '- unit in `src/api`: ["mvn","-o","test","-Dtest=Foo"]',
        '- unit in `src/web`: ["npx","zzz-only"]',
        '- unit in `src/web`: ["npx","vitest","run","src/a.test.ts"]',
      ].join("\n"),
    );
  });

  it("compares the final unit command with the fixed arguments of every group while the flow has none (R3, R4)", () => {
    const checks = {
      groups: [{ id: "web", flows: ["L2"], test: { name: "contract", argv: ["npx", "zzz-only", "{tests}"], cwd: "src/web" } }],
      final: [{ name: "unit", kind: "unit", argv: ["npx", "zzz-only"], cwd: "src/web" }],
    };
    expect(commandsWith(checks)).toBe(
      [
        COMMANDS_HEAD,
        COMMANDS_INTRO,
        NO_GROUP,
        "Group `web`:",
        '- test in `src/web`: ["npx","zzz-only","{tests}"]; "{tests}" is replaced by one argument per test',
        "Final unit tests, run once after every flow has passed:",
        '- unit in `src/web`: ["npx","zzz-only"]; runs every test file',
      ].join("\n"),
    );
  });

  it("does not count a final unit command as running every test file when one argument names a selector or a file (R3)", () => {
    const checks = {
      groups: [{ id: "web", flows: ["L2"], test: { name: "contract", argv: ["npx", "zzz-only", "{tests}"], cwd: "src/web" } }],
      final: [
        { name: "unit", kind: "unit", argv: ["npx", "other-thing"], cwd: "src/web" },
        { name: "unit mixed", kind: "unit", argv: ["npx", "zzz-only", "src/b.test.ts"], cwd: "src/web" },
      ],
    };
    expect(commandsWith(checks)).toBe(
      [
        COMMANDS_HEAD,
        COMMANDS_INTRO,
        NO_GROUP,
        "Group `web`:",
        '- test in `src/web`: ["npx","zzz-only","{tests}"]; "{tests}" is replaced by one argument per test',
        "Final unit tests, run once after every flow has passed:",
        '- unit in `src/web`: ["npx","other-thing"]',
        '- unit in `src/web`: ["npx","zzz-only","src/b.test.ts"]',
      ].join("\n"),
    );
  });

  it("counts a final unit command whose arguments are all flags or words of a run as running every test file (R3)", () => {
    expect(commandsWith({ final: [{ name: "unit", kind: "unit", argv: ["mvn"] }] })).toBe(
      [COMMANDS_HEAD, COMMANDS_INTRO, "Final unit tests, run once after every flow has passed:", '- unit in `.`: ["mvn"]; runs every test file'].join("\n"),
    );
    expect(commandsWith({ final: [{ name: "unit", kind: "unit", argv: ["mvn", "tests", "check", "test:unit"] }] })).toContain(
      '- unit in `.`: ["mvn","tests","check","test:unit"]; runs every test file',
    );
  });

  it("names no section without a group and without a final unit command (R4)", () => {
    expect(commandsWith({ groups: [], final: [] })).toBe("");
    expect(commandsWith({ groups: [], final: [{ name: "e2e", kind: "e2e", argv: ["npm", "run", "test:e2e"] }] })).toBe("");
  });

  it("gives the final unit commands without the group sentence when no group exists yet (R4)", () => {
    expect(commandsWith({ final: [{ name: "unit", kind: "unit", argv: ["mvn", "-DskipUTs", "x"], cwd: "src/api" }] })).toBe(
      [COMMANDS_HEAD, COMMANDS_INTRO, "Final unit tests, run once after every flow has passed:", '- unit in `src/api`: ["mvn","-DskipUTs","x"]'].join("\n"),
    );
  });

  it("says one argument per test exactly when testArguments gives one argument per test for each argument with {tests} (FP-1)", () => {
    for (const testJoin of [undefined, ",", "", " "]) {
      for (const arg of ["{tests}", "-Dtest={tests}", "{tests}-x", "x{tests}"]) {
        const checks = FlowChecksSchema.parse({ groups: [{ id: "g", flows: ["L1"], testJoin, test: { name: "contract", argv: ["run", arg] } }] });
        const picked = testArguments(checks.groups[0]!, ["A", "B"]);
        const perTest = picked.includes("A") && picked.includes("B");
        const prompt = draftPrompt({ ...withChecks(checks), formal: false });
        expect(prompt.includes("one argument per test")).toBe(perTest);
        expect(perTest).toBe(testJoin === undefined && arg === "{tests}");
      }
    }
  });

  it("is in the first prompt of the proposer, the critic, the coder and the test fix, and in no redraft (R2)", () => {
    const scenario = withChecks({
      groups: [{ id: "web", flows: ["L1"], test: { name: "contract", argv: ["npx", "vitest", "run", "{tests}"], cwd: "src/web" } }],
    });
    const expected = [COMMANDS_HEAD, COMMANDS_INTRO, '- test in `src/web`: ["npx","vitest","run","{tests}"]; "{tests}" is replaced by one argument per test'].join("\n");
    const prompts = [
      draftPrompt({ ...scenario, formal: false }),
      reviewPrompt({ ...scenario, formal: false, fresh: true }),
      codePrompt({ ...scenario, properties: [], minorConcerns: [], misfits: [], hasEarlierCode: false }),
      testFixPrompt({ ...scenario, weakTests: [{ id: "R1", advice: "a" }], testFault: false }),
    ];
    for (const prompt of prompts) expect(commandsOf(prompt)).toBe(expected);
    expect(commandsOf(redraftPrompt(scenario))).toBe("");
  });
});
