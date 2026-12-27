import { describe, expect, it } from "vitest";
import { closedBugs, isFirstDraft, linesNaming, noteBug, noteFirstBug } from "../server/flows/workspace/judge";
import { parseContract } from "../server/flows/replies";
import { newFlow } from "../server/flows/runner";
import { bugLine, FlowBoardSchema, FlowContractSchema, FlowStateSchema } from "../shared/flows";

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
    const { testFixes: _fixes, weakTests: _weak, weakCaught: _caught, sendBacks: _sent, ...old } = newFlow("L1", AT);
    expect(FlowStateSchema.parse(old)).toMatchObject({ testFixes: 0, weakTests: [], weakCaught: 0, sendBacks: [] });
    expect(newFlow("L1", AT)).toMatchObject({ testFixes: 0, weakTests: [], weakCaught: 0, sendBacks: [] });
    expect(FlowBoardSchema.parse({ checks: {}, setupDone: true, flows: [] })).toMatchObject({ finalRounds: [], earlyTests: [] });
  });

  it("finds the lines that name a test", () => {
    expect(linesNaming(["FAIL tests/a.test.ts > x", "FAIL tests/b.test.ts > y"], ["tests/a.test.ts"])).toEqual(["FAIL tests/a.test.ts > x"]);
  });
});
