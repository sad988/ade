import { describe, expect, it } from "vitest";
import { EARLY_UNIT_FLOWS, type FlowBoard, FlowBoardSchema } from "../shared/flows";
import { earlyPlan, newlyPassed } from "../server/flows/whole-job/early-plan";
import { slowTest } from "../server/flows/workspace/test-kinds";

const BEFORE = "2026-12-27T09:00:00.000Z";
const SINCE = "2026-12-27T10:00:00.000Z";
const AFTER = "2026-12-27T11:00:00.000Z";
const UNIT = { name: "unit", kind: "unit", argv: ["npx", "vitest", "run", "{tests}"] };

const flow = (id: string, extra: Record<string, unknown> = {}) => ({ id, phase: "passed", since: BEFORE, ...extra });
const passedFlows = (count: number) => Array.from({ length: count }, (_, index) => flow(`F${index + 1}`));
/** A flow still in its debate: a plan needs one, since a job where every flow passed has no early run. */
const OPEN = flow("OPEN", { phase: "coding" });
const earlyRun = (id: string, flowIds: string[], startedAt = BEFORE, status = "passed") => ({ id, flowIds, startedAt, status, returned: [] });

function board({ flows = [], earlyTests = [], final = [UNIT], checkpoints = true }: {
  flows?: unknown[];
  earlyTests?: unknown[];
  final?: unknown[];
  checkpoints?: boolean;
}): FlowBoard {
  return FlowBoardSchema.parse({ checks: { final }, flows, earlyTests, checkpoints });
}

describe("earlyPlan", () => {
  it.each([
    ["a step without a kind", { name: "vitest", argv: ["npx", "vitest", "run"] }],
    ["a unit step that runs Maven verify", { name: "verify", kind: "unit", argv: ["mvn", "verify"] }],
    ["a unit step that runs the end-to-end tests", { name: "e2e", kind: "unit", argv: ["npm", "run", "test:e2e"] }],
    ["a lint step", { name: "lint", kind: "other", argv: ["npm", "run", "lint"] }],
    ["a build step", { name: "build", kind: "other", argv: ["npm", "run", "build"] }],
    ["an integration step", { name: "it", kind: "integration", argv: ["npx", "vitest", "run"] }],
  ])("drops %s", (_, candidate) => {
    const plan = earlyPlan(board({ flows: [...passedFlows(5), OPEN], final: [candidate, { name: "keep", kind: "unit", argv: ["npx", "vitest", "run"] }] }));
    expect(plan?.steps.map(({ name }) => name)).toEqual(["keep"]);
  });

  it("keeps the unit steps in their order and drops the rest", () => {
    const plan = earlyPlan(board({
      flows: [...passedFlows(5), OPEN],
      final: [
        { name: "a", kind: "unit", argv: ["npx", "vitest", "run"] },
        { name: "lint", kind: "other", argv: ["npm", "run", "lint"] },
        { name: "b", kind: "unit", argv: ["npx", "vitest", "run", "{tests}"] },
        { name: "verify", kind: "unit", argv: ["mvn", "verify"] },
        { name: "c", kind: "unit", argv: ["npm", "run", "test:unit"] },
      ],
    }));
    expect(plan?.steps.map(({ name }) => name)).toEqual(["a", "b", "c"]);
  });

  it("returns null when no unit step remains", () => {
    expect(earlyPlan(board({ flows: [...passedFlows(5), OPEN], final: [{ name: "e2e", kind: "unit", argv: ["npm", "run", "test:e2e"] }] }))).toBeNull();
  });

  it("plans the passed flows it covers", () => {
    const plan = earlyPlan(board({ flows: [...passedFlows(5), flow("F6", { phase: "coding" })] }));
    expect(plan?.flowIds).toEqual(["F1", "F2", "F3", "F4", "F5"]);
  });

  it("waits for five new flows", () => {
    expect(earlyPlan(board({ flows: [...passedFlows(4), flow("F5", { phase: "coding" })] }))).toBeNull();
    expect(earlyPlan(board({ flows: [...passedFlows(EARLY_UNIT_FLOWS), OPEN] }))).not.toBeNull();
  });

  it("does not count flows that an earlier run has seen", () => {
    const earlier = [earlyRun("R1", ["F1"], AFTER)];
    expect(earlyPlan(board({ flows: [...passedFlows(5), OPEN], earlyTests: earlier }))).toBeNull();
    expect(earlyPlan(board({ flows: [...passedFlows(6), OPEN], earlyTests: earlier }))).not.toBeNull();
  });

  it("waits while a run is running and plans again once it has ended", () => {
    const flows = [...passedFlows(5), OPEN];
    expect(earlyPlan(board({ flows, earlyTests: [earlyRun("R1", [], AFTER, "running")] }))).toBeNull();
    expect(earlyPlan(board({ flows, earlyTests: [earlyRun("R1", [], AFTER, "passed")] }))).not.toBeNull();
  });

  it("returns null when checkpoints are off", () => {
    expect(earlyPlan(board({ flows: [...passedFlows(5), OPEN], checkpoints: false }))).toBeNull();
  });

  it("returns null when every flow has passed", () => {
    expect(earlyPlan(board({ flows: passedFlows(5) }))).toBeNull();
  });

  it("returns null for a job without flows", () => {
    expect(earlyPlan(board({ flows: [] }))).toBeNull();
  });
});

describe("newlyPassed", () => {
  it("counts a passed flow that no run lists", () => {
    expect(newlyPassed(board({ flows: [flow("A")] }))).toEqual(["A"]);
  });

  it("treats a run that started at the flow's since as having seen it", () => {
    const b = board({ flows: [flow("A", { since: SINCE })], earlyTests: [earlyRun("R1", ["A"], SINCE)] });
    expect(newlyPassed(b)).toEqual([]);
  });

  it("treats a flow in an older run as new once it passed again after that run", () => {
    const b = board({ flows: [flow("A", { since: SINCE })], earlyTests: [earlyRun("R1", ["A"], BEFORE)] });
    expect(newlyPassed(b)).toEqual(["A"]);
  });

  it("counts a skipped run as having seen the flow", () => {
    const b = board({ flows: [flow("A", { since: SINCE })], earlyTests: [earlyRun("R1", ["A"], AFTER, "skipped")] });
    expect(newlyPassed(b)).toEqual([]);
  });

  it("does not count a run that lists other flows only", () => {
    const b = board({ flows: [flow("A")], earlyTests: [earlyRun("R1", ["B"], AFTER)] });
    expect(newlyPassed(b)).toEqual(["A"]);
  });

  it("ignores flows that have not passed or are recalled", () => {
    const b = board({ flows: [flow("A", { phase: "coding" }), flow("B", { recall: "again" }), flow("C")] });
    expect(newlyPassed(b)).toEqual(["C"]);
  });
});

describe("early plan properties", () => {
  it("never plans without five new flows, with a run going, or with nothing left to pass (FP-1)", () => {
    let state = 20261227;
    const rand = () => {
      state = (state * 16807) % 2147483647;
      return state / 2147483647;
    };
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
    const times = [BEFORE, SINCE, AFTER];
    const steps = [UNIT, { name: "lint", kind: "other", argv: ["npm", "run", "lint"] }, { name: "e2e", kind: "unit", argv: ["npm", "run", "test:e2e"] }, { name: "verify", kind: "unit", argv: ["mvn", "verify"] }];
    let planned = 0;
    let idle = 0;
    for (let round = 0; round < 2000; round++) {
      const ids = Array.from({ length: Math.floor(rand() * 9) }, (_, index) => `F${index + 1}`);
      const flows = ids.map((id) => flow(id, { phase: pick(["passed", "passed", "coding"]), since: pick(times), ...(rand() < 0.2 ? { recall: "again" } : {}) }));
      const earlyTests = Array.from({ length: Math.floor(rand() * 4) }, (_, index) => earlyRun(`R${index + 1}`, ids.filter(() => rand() < 0.5), pick(times), pick(["passed", "failed", "skipped", "running"])));
      const b = board({ flows, earlyTests, final: steps.filter(() => rand() < 0.6), checkpoints: rand() < 0.9 });
      const plan = earlyPlan(b);
      if (!plan) {
        idle++;
        continue;
      }
      planned++;
      expect(newlyPassed(b).length).toBeGreaterThanOrEqual(EARLY_UNIT_FLOWS);
      expect(b.earlyTests.some(({ status }) => status === "running")).toBe(false);
      expect(b.flows.some(({ phase, recall }) => phase !== "passed" || recall !== undefined)).toBe(true);
      expect(plan.flowIds).toEqual(b.flows.filter(({ phase, recall }) => phase === "passed" && recall === undefined).map(({ id }) => id));
      expect(plan.steps.every((step) => step.kind === "unit" && slowTest(step.argv) === null)).toBe(true);
    }
    expect(planned).toBeGreaterThan(0);
    expect(idle).toBeGreaterThan(0);
  });
});
