import { describe, expect, it } from "vitest";
import { closedBugs, isFirstDraft, linesNaming, noteBug, noteFirstBug } from "../server/flows/workspace/judge";
import { parseContract } from "../server/flows/replies";
import { newFlow } from "../server/flows/runner";
import { bugLine, contractKey, findingKey, FlowBoardSchema, FlowBugSchema, FlowContractSchema, FlowStateSchema } from "../shared/flows";

const AT = "2026-01-01T00:00:00Z";
const contract = (extra: Record<string, unknown> = {}) => ({
  answer: "a",
  rules: [{ id: "R1", text: "rule" }],
  files: ["src/a.ts"],
  tests: [{ selector: "tests/a.test.ts", covers: ["R1"] }],
  ...extra,
});
const parse = (value: unknown, options: { bugs?: readonly string[] | "first"; last?: boolean }) =>
  parseContract(`<ade_contract>${JSON.stringify(value)}</ade_contract>`, "/repo", { formal: false, formalFiles: "", ...options });

describe("the bugs of a flow", () => {
  it("refuses a contract without a test for a bug, but does not stop the flow over it", () => {
    expect(parse(contract(), { bugs: ["BUG-1"] })).toMatchObject({ ok: false, problem: expect.stringContaining("No regression test for BUG-1") });
    expect(parse(contract(), { bugs: ["BUG-1"], last: true }).ok).toBe(true);
    expect(parse(contract({ tests: [{ selector: "tests/a.test.ts", covers: ["R1", "bug-1"] }] }), { bugs: ["BUG-1"] }).ok).toBe(true);
  });

  it("accepts a reason instead of a test, but not an empty one", () => {
    expect(parse(contract({ untestedBugs: [{ id: "BUG-1", reason: "only the port was taken" }] }), { bugs: ["BUG-1"] }).ok).toBe(true);
    expect(parse(contract({ untestedBugs: [{ id: "BUG-1", reason: " " }] }), { bugs: ["BUG-1"] }).ok).toBe(false);
  });

  it("wants a test for the bug a flow was made to fix", () => {
    expect(parse(contract({ cause: "checks the title only" }), { bugs: "first" }).ok).toBe(false);
    expect(parse(contract(), { bugs: "first" }).ok).toBe(true);
    const flow = newFlow("L1", AT);
    expect(isFirstDraft(flow)).toBe(true);
    noteFirstBug(flow, "checks the title only", AT);
    noteFirstBug(flow, "checks the title only", AT);
    expect(flow.bugs).toMatchObject([{ id: "BUG-1", text: "checks the title only" }]);
    noteFirstBug(flow, undefined, AT);
    expect(flow.bugs).toEqual([]);
  });

  it("opens a bug again when the same failure returns, and closes it with its tests", () => {
    const flow = newFlow("L1", AT);
    noteBug(flow, { text: "wrong unit", key: "k1", at: AT });
    noteBug(flow, { text: "port", key: "k2", at: AT });
    flow.contract = FlowContractSchema.parse(
      contract({ tests: [{ selector: "tests/a.test.ts", covers: ["R1", "BUG-1"] }], untestedBugs: [{ id: "BUG-2", reason: "machine" }] }),
    );
    flow.bugs = closedBugs(flow, AT);
    expect(flow.bugs).toMatchObject([
      { id: "BUG-1", fixedAt: AT, tests: ["tests/a.test.ts"] },
      { id: "BUG-2", fixedAt: AT, tests: [], noTestReason: "machine" },
    ]);
    expect(flow.bugs.map(bugLine)).toEqual(["BUG-1: wrong unit (test giữ lại: tests/a.test.ts)", "BUG-2: port (chưa có test riêng: machine)"]);
    noteBug(flow, { text: "wrong unit", key: "k1", at: AT });
    expect(flow.bugs).toHaveLength(2);
    expect(flow.bugs[0]!.fixedAt).toBeUndefined();
  });

  it("reads flows stored before there were bugs", () => {
    const { bugs: _bugs, ...old } = newFlow("L1", AT);
    expect(FlowStateSchema.parse({ ...old, contract: contract() })).toMatchObject({ bugs: [], contract: { untestedBugs: [] } });
  });

  it("gives flows and boards stored before the check of the tests their defaults", () => {
    const { testFixes: _fixes, weakTests: _weak, weakCaught: _caught, falseClaims: _claims, sendBacks: _sent, ...old } = newFlow("L1", AT);
    expect(FlowStateSchema.parse(old)).toMatchObject({ testFixes: 0, weakTests: [], weakCaught: 0, falseClaims: [], sendBacks: [] });
    expect(newFlow("L1", AT)).toMatchObject({ testFixes: 0, weakTests: [], weakCaught: 0, falseClaims: [], sendBacks: [] });
    expect(FlowBoardSchema.parse({ checks: {}, setupDone: true, flows: [] })).toMatchObject({ finalRounds: [], earlyTests: [] });
  });

  it("finds the lines that name a test", () => {
    expect(linesNaming(["FAIL tests/a.test.ts > x", "FAIL tests/b.test.ts > y"], ["tests/a.test.ts"])).toEqual(["FAIL tests/a.test.ts > x"]);
  });
});

describe("the old-code runs, cases and model records of a flow", () => {
  const bug = { id: "BUG-1", at: AT, text: "wrong unit", key: "k1" };

  it("reads flows, bugs and contracts stored before these fields with empty lists and no numbers", () => {
    const { cases: _cases, softened: _softened, models: _models, ...old } = newFlow("L1", AT);
    const parsed = FlowStateSchema.parse(old);
    expect(parsed).toMatchObject({ cases: [], softened: [], models: [] });
    expect(parsed.measure).toBeUndefined();
    expect(FlowContractSchema.parse(contract()).declinedCases).toBeUndefined();
    const oldBug = FlowBugSchema.parse(bug);
    expect(oldBug.oldCode).toBeUndefined();
    expect(oldBug.redLog).toBeUndefined();
    expect(oldBug.oldRun).toBeUndefined();
  });

  it("starts a new flow with empty cases, softened objections and models, and no measure", () => {
    expect(newFlow("L1", AT)).toMatchObject({ cases: [], softened: [], models: [] });
    expect(newFlow("L1", AT).measure).toBeUndefined();
  });

  it("keeps every new field when the flow is saved and read again", () => {
    const flow = newFlow("L1", AT);
    flow.cases = [{ id: "CASE-1", at: AT, input: "empty title", wrong: "saves", right: "refuses" }];
    flow.softened = ["the title is checked twice"];
    flow.models = (["proposer", "critic", "executor", "reviewer", "prover"] as const).map((role) => ({
      role,
      providerModel: `provider/model-${role}`,
      at: AT,
    }));
    flow.measure = { at: AT, codeLines: 12, testLines: 40 };
    flow.bugs = [
      {
        ...bug,
        fixedAt: AT,
        tests: ["tests/a.test.ts"],
        oldCode: { commit: "abc123", patches: [".artifacts/p1.patch"] },
        redLog: { tests: ["tests/a.test.ts"], text: "FAIL tests/a.test.ts", at: AT },
        oldRun: { result: "red", from: "run", key: "k1|tests", at: AT },
      },
    ];
    flow.contract = FlowContractSchema.parse(contract({ declinedCases: [{ id: "CASE-2", reason: "not a bug" }] }));
    const parsed = FlowStateSchema.parse(JSON.parse(JSON.stringify(flow)));
    expect(parsed).toEqual(flow);
    expect(parsed.contract?.declinedCases).toEqual([{ id: "CASE-2", reason: "not a bug" }]);
    expect(parsed.models.map(({ role }) => role)).toEqual(["proposer", "critic", "executor", "reviewer", "prover"]);
  });

  it("records only the roles that agents play and a measure that is not negative", () => {
    const saved = JSON.parse(JSON.stringify(newFlow("L1", AT)));
    expect(FlowStateSchema.safeParse({ ...saved, models: [{ role: "judge", providerModel: "m", at: AT }] }).success).toBe(false);
    expect(FlowStateSchema.safeParse({ ...saved, measure: { at: AT, codeLines: -1, testLines: 0 } }).success).toBe(false);
  });

  // FP-1: oldRun is accepted exactly when it is red or green, or unknown with a reason.
  it.each<[string, unknown, boolean]>([
    ["red from a run", { result: "red", from: "run", key: "k", at: AT }, true],
    ["green from the log", { result: "green", from: "log", key: "k", at: AT }, true],
    ["unknown with a reason", { result: "unknown", reason: "no compiler", key: "k", at: AT }, true],
    ["unknown without a reason", { result: "unknown", key: "k", at: AT }, false],
    ["unknown with a blank reason", { result: "unknown", reason: "  ", key: "k", at: AT }, false],
    ["unknown with an empty reason", { result: "unknown", reason: "", key: "k", at: AT }, false],
    ["an unknown result", { result: "maybe", reason: "x", key: "k", at: AT }, false],
    ["red from nowhere", { result: "red", from: "elsewhere", key: "k", at: AT }, false],
    ["red without a key", { result: "red", from: "run", at: AT }, false],
  ])("accepts an old run that is %s only when the model does", (_name, oldRun, accepted) => {
    const parsed = FlowBugSchema.safeParse({ ...bug, oldRun });
    expect(parsed.success).toBe(accepted);
    if (parsed.success) expect(parsed.data.oldRun).toEqual(oldRun);
  });

  // FP-1: a missing old run never reads as red.
  it("never reads a bug without an old run as red", () => {
    const parsed = FlowBugSchema.parse(bug);
    expect(parsed.oldRun).toBeUndefined();
    expect(parsed.oldRun?.result === "red").toBe(false);
  });

  it.each<[string, boolean]>([
    [" ", false],
    ["", false],
    [" not a bug ", true],
  ])("accepts a declined case with the reason %j only when it is not blank", (reason, accepted) => {
    expect(FlowContractSchema.safeParse(contract({ declinedCases: [{ id: "CASE-2", reason }] })).success).toBe(accepted);
  });

  it("does not count declined cases as a change of the contract", () => {
    const plain = FlowContractSchema.parse(contract());
    const declined = FlowContractSchema.parse(contract({ declinedCases: [{ id: "CASE-2", reason: "not a bug" }] }));
    expect(contractKey(declined)).toBe(contractKey(plain));
    expect(findingKey(declined)).toBe(findingKey(plain));
  });

  it.each<[string, unknown, string]>([
    ["a red run", { result: "red", from: "run", key: "k", at: AT }, "· code cũ: đỏ"],
    ["a red log", { result: "red", from: "log", key: "k", at: AT }, "· code cũ: đỏ, theo log đã có"],
    ["a green run", { result: "green", from: "run", key: "k", at: AT }, "· code cũ: vẫn xanh, test chưa bắt được lỗi"],
    ["an unknown run", { result: "unknown", reason: "no compiler\nsecond line", key: "k", at: AT }, "· code cũ: không kết luận được: no compiler"],
    ["an unknown run with a long reason", { result: "unknown", reason: "x".repeat(200), key: "k", at: AT }, `· code cũ: không kết luận được: ${"x".repeat(159)}…`],
  ])("writes the old code next to the bug for %s", (_name, oldRun, suffix) => {
    expect(bugLine(FlowBugSchema.parse({ ...bug, oldRun }))).toBe(`BUG-1: wrong unit (đang sửa) ${suffix}`);
  });

  it("keeps the bug line unchanged when there is no old run", () => {
    expect(bugLine(FlowBugSchema.parse(bug))).toBe("BUG-1: wrong unit (đang sửa)");
  });

  // FP-1: the bug line says red exactly when the old run is red.
  it("shows red on a bug line exactly when its old run is red", () => {
    const oldRuns = [
      undefined,
      ...(["red", "green"] as const).flatMap((result) => (["run", "log"] as const).map((from) => ({ result, from, key: "k", at: AT }))),
      { result: "unknown", reason: "no compiler", key: "k", at: AT },
    ];
    for (const oldRun of oldRuns) {
      for (const fixedAt of [undefined, AT]) {
        const line = bugLine(FlowBugSchema.parse({ ...bug, fixedAt, oldRun }));
        expect(line.includes("đỏ"), line).toBe(oldRun?.result === "red");
      }
    }
  });
});
