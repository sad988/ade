import { describe, expect, it } from "vitest";
import { ownsFile, patternDirectory } from "../server/flows/workspace/files";
import { baselineOf, errorLines, judge, newErrors, type Suspect } from "../server/flows/workspace/judge";
import { dependencyCycle, flowsToCode, flowsToRelease, mayReview, nextBatch } from "../server/flows/schedule";
import type { WorkspaceTaskPlan } from "../shared/contracts";
import { type FlowBoard, FlowBoardSchema, type FlowPhase } from "../shared/flows";

interface Spec {
  id: string;
  phase: FlowPhase;
  files?: string[];
  dependsOn?: string[];
  holdsFiles?: boolean;
  blockedBy?: string[];
  patches?: string[];
  since?: string;
}

function world(specs: Spec[], setupDone = true): [FlowBoard, Map<string, WorkspaceTaskPlan>] {
  const board = FlowBoardSchema.parse({
    checks: {},
    setupDone,
    flows: specs.map((s, i) => ({ since: `2026-01-01T00:00:0${i}Z`, ...s })),
  });
  const plans = specs.map((s): [string, WorkspaceTaskPlan] => [
    s.id,
    {
      id: s.id,
      title: s.id,
      description: "",
      targetCwd: "/repo",
      acceptanceCriteria: [],
      dependsOn: s.dependsOn ?? [],
      files: s.files ?? [`src/${s.id}.ts`],
    },
  ]);
  return [board, new Map(plans)];
}
const ids = (flows: { id: string }[]) => flows.map((f) => f.id);

describe("coding", () => {
  it("starts flows with their own files together and the rest one after another", () => {
    const shared = ["src/flags.ts"];
    const specs: Spec[] = [
      { id: "L2", phase: "ready", files: shared },
      { id: "L3", phase: "ready", files: shared },
      { id: "L4", phase: "ready" },
    ];
    expect(ids(flowsToCode(...world(specs)))).toEqual(["L2", "L4"]);
  });

  it("keeps the files locked until the code passed its tests", () => {
    const files = ["src/flags.ts"];
    const after = (phase: FlowPhase, holdsFiles: boolean) =>
      ids(flowsToCode(...world([{ id: "L2", phase, files, holdsFiles }, { id: "L3", phase: "ready", files }])));
    expect(after("queued", true)).toEqual([]);
    expect(after("testing", true)).toEqual([]);
    expect(after("passed", false)).toEqual(["L3"]);
    // Failed code was put aside, so the flow no longer holds the file.
    expect(after("drafting", false)).toEqual(["L3"]);
  });

  it("prefers the flow most others wait for, and waits for the setup", () => {
    const files = ["src/a.ts"];
    const specs: Spec[] = [
      { id: "L1", phase: "ready", files },
      { id: "L2", phase: "ready", files },
      { id: "L3", phase: "drafting", dependsOn: ["L2"] },
    ];
    expect(ids(flowsToCode(...world(specs)))).toEqual(["L2"]);
    expect(flowsToCode(...world(specs, false))).toEqual([]);
  });
});

describe("a flow and the code it builds on", () => {
  const files = ["src/flags.ts"];
  const base: Spec = { id: "L3", phase: "ready", files };

  it("waits for that code when both change a file or its own code was put aside", () => {
    const coded = (more: Partial<Spec>) => ids(flowsToCode(...world([{ ...base, phase: "drafting" }, { id: "L10", phase: "ready", dependsOn: ["L3"], ...more }])));
    expect(coded({ files })).toEqual([]);
    expect(coded({ patches: ["L10.patch"] })).toEqual([]);
    expect(coded({})).toEqual(["L10"]);
  });

  it("gives its files back when it cannot be tested before the flow that needs them", () => {
    const specs: Spec[] = [
      base,
      { id: "L10", phase: "queued", files, dependsOn: ["L3"], holdsFiles: true },
      { id: "L1", phase: "queued", holdsFiles: true, blockedBy: ["L10"] },
    ];
    expect(ids(flowsToRelease(...world(specs)))).toEqual(["L10"]);
    // Testing L1 again would only fail in the same way.
    expect(nextBatch(...world(specs))).toEqual([]);
    expect(flowsToRelease(...world([{ ...base, phase: "passed" }, ...specs.slice(1)]))).toEqual([]);
  });
});

it("lets a flow go on while another one that holds the same file is back in its debate", () => {
  const files = ["do-it.json"];
  for (const phase of ["drafting", "reviewing", "proving", "asking"] as const) {
    const specs: Spec[] = [{ id: "L4", phase, files, holdsFiles: true }, { id: "L10", phase: "ready", files, holdsFiles: true }];
    expect(ids(flowsToCode(...world(specs)))).toEqual(["L10"]);
  }
});

it("lets one of two flows go on that hold the same file", () => {
  const files = ["do-it.json"];
  const other = (phase: FlowPhase) =>
    ids(flowsToCode(...world([{ id: "L4", phase: "ready", files, holdsFiles: true }, { id: "L10", phase, files, holdsFiles: true }])));
  expect(other("ready")).toEqual(["L4"]);
  for (const phase of ["coding", "queued", "testing"] as const) expect(other(phase)).toEqual([]);
  // A flow that holds nothing yet still waits.
  expect(flowsToCode(...world([{ id: "L4", phase: "drafting", files, holdsFiles: true }, { id: "L10", phase: "ready", files }]))).toEqual([]);
});

it("breaks a circle of two flows that hold each other's base back", () => {
  const specs: Spec[] = [
    { id: "L0", phase: "ready", files: ["src/s1.ts"] },
    { id: "L1", phase: "ready", files: ["src/s2.ts"] },
    { id: "L3", phase: "queued", files: ["src/s1.ts"], dependsOn: ["L1"], holdsFiles: true },
    { id: "L5", phase: "queued", files: ["src/s2.ts"], dependsOn: ["L0"], holdsFiles: true },
  ];
  expect(ids(flowsToRelease(...world(specs)))).toEqual(["L3", "L5"]);
});

describe("test runs", () => {
  const queued = (id: string, more: Partial<Spec> = {}): Spec => ({ id, phase: "queued", ...more });

  it("starts with two flows and takes at most three", () => {
    const coding: Spec = { id: "L9", phase: "coding" };
    expect(nextBatch(...world([queued("L1"), coding]))).toEqual([]);
    expect(ids(nextBatch(...world([queued("L1"), queued("L2"), coding])))).toEqual(["L1", "L2"]);
    expect(ids(nextBatch(...world(["L1", "L2", "L3", "L4"].map((id) => queued(id)))))).toEqual(["L1", "L2", "L3"]);
  });

  it("tests a single flow when nobody is coding or about to", () => {
    expect(ids(nextBatch(...world([queued("L1"), { id: "L2", phase: "drafting" }])))).toEqual(["L1"]);
    expect(nextBatch(...world([queued("L1"), { id: "L2", phase: "ready" }]))).toEqual([]);
    // L2 needs a file that L1 holds, so only testing L1 can bring it forward.
    const files = ["src/flags.ts"];
    const specs = [queued("L1", { files, holdsFiles: true }), { id: "L2", phase: "ready" as const, files }];
    expect(ids(nextBatch(...world(specs)))).toEqual(["L1"]);
  });

  it("runs one at a time and waits for code a flow builds on", () => {
    expect(nextBatch(...world([queued("L1"), queued("L2"), { id: "L3", phase: "testing" }]))).toEqual([]);
    expect(nextBatch(...world([queued("L2", { dependsOn: ["L1"] }), { id: "L1", phase: "drafting" }]))).toEqual([]);
    expect(ids(nextBatch(...world([queued("L2", { dependsOn: ["L1"] }), queued("L1")])))).toEqual(["L2", "L1"]);
    const blocked = queued("L2", { blockedBy: ["L1"] });
    expect(nextBatch(...world([blocked, { id: "L1", phase: "drafting", holdsFiles: true }]))).toEqual([]);
    // What broke the run was put aside.
    expect(ids(nextBatch(...world([blocked, { id: "L1", phase: "drafting" }])))).toEqual(["L2"]);
    expect(ids(nextBatch(...world([blocked, queued("L1", { holdsFiles: true })])))).toEqual(["L2", "L1"]);
  });
});

it("reviews a draft once the contracts it builds on are locked", () => {
  const review = (phase: FlowPhase) => {
    const [board, plans] = world([{ id: "L2", phase: "reviewing", dependsOn: ["L1"] }, { id: "L1", phase }]);
    return mayReview(board.flows[0]!, board, plans);
  };
  expect(review("proving")).toBe(false);
  expect(review("ready")).toBe(true);
  expect(review("asking")).toBe(false);
});

it("finds circular dependencies", () => {
  const task = (id: string, ...dependsOn: string[]) => ({ id, dependsOn });
  expect(dependencyCycle([task("a"), task("b", "a"), task("c", "b", "gone")])).toEqual([]);
  expect(dependencyCycle([task("a"), task("b", "c"), task("c", "b")])).toEqual(["b", "c"]);
});

describe("files", () => {
  it("matches owned files exactly", () => {
    const owner = { targetCwd: "/repo", files: ["src/a.ts", "tests/flags/", "web/*.vue"] };
    const owns = (file: string) => ownsFile(owner, "/work", `/work/${file}`);
    expect(["src/a.ts", "tests/flags/x/y.ts", "web/a.vue"].map(owns)).toEqual([true, true, true]);
    expect(["src/a.tsx", "other/src/a.ts", "web/sub/a.vue", "../src/a.ts"].map(owns)).toEqual([false, false, false, false]);
  });
  it("knows the fixed directory of a pattern", () => {
    expect(["src/a.ts", "src/**/x.ts", "*.md"].map(patternDirectory)).toEqual(["src/a.ts", "src", ""]);
  });
});

describe("reading a failed command", () => {
  const suspect = (id: string, file: string, ...tests: string[]): Suspect => ({ id, tests, owns: (f) => f.endsWith(file) });
  const gate = suspect("L6", "SubmitGate.java", "SubmitGateFormalTest");
  const flags = suspect("L2", "Flags.java", "FlagsFormalTest");

  it("names the flow whose test failed, not the ones that passed", () => {
    const maven = [
      "[INFO] Tests run: 7, Failures: 0, Errors: 0, Skipped: 0, Time elapsed: 2.8 s -- in vn.acme.FlagsFormalTest",
      "[ERROR] Tests run: 34, Failures: 6, Errors: 4, Skipped: 0 <<< FAILURE! -- in vn.acme.SubmitGateFormalTest",
      "[INFO] BUILD FAILURE",
    ].join("\n");
    expect(judge(errorLines(maven), [gate, flags], [])).toEqual({ failed: ["L6"], outside: [] });
    const vitest = " ✓ test/flags.test.ts (7 tests)\n \u001b[31mFAIL\u001b[39m  test/load.test.ts > opens\nAssertionError: expected 1";
    const web = [suspect("W1", "flags.ts", "test/flags.test.ts"), suspect("W2", "load.ts", "test/load.test.ts")];
    expect(judge(errorLines(vitest), web, []).failed).toEqual(["W2"]);
  });

  it("names the owner of a file that does not compile, also outside the test run", () => {
    const lines = errorLines("[ERROR] /w/src/Flags.java:[12,3] cannot find symbol");
    expect(judge(lines, [gate], [flags])).toEqual({ failed: [], outside: ["L2"] });
    expect(judge(errorLines("error: something went wrong"), [gate], [flags])).toEqual({ failed: [], outside: [] });
  });

  it("ignores errors that were there before the job", () => {
    const before = "src/old.ts(12,3): error TS2322: Type 'a'\nFound 1 error";
    const after = "src/old.ts(14,3): error TS2322: Type 'a'\nsrc/new.ts(1,1): error TS2304: x\nFound 2 errors";
    expect(newErrors(after.split("\n")[0]!, baselineOf(before))).toEqual([]);
    expect(newErrors(after, baselineOf(before))).toEqual(["src/new.ts(1,1): error TS2304: x", "Found 2 errors"]);
  });
});

describe("a flow whose tests are checked", () => {
  it("keeps its files from every other flow, wherever it sits on the board", () => {
    for (const file of ["src/a.ts", "src/nested/b.ts", "src/c.ts"]) {
      const checking: Spec = { id: "L1", phase: "checking", files: [file], holdsFiles: true };
      const sharing: Spec = { id: "L2", phase: "ready", files: [file] };
      const other: Spec = { id: "L3", phase: "ready", files: ["src/other.ts"] };
      for (const specs of [
        [checking, sharing, other],
        [sharing, other, checking],
        [other, sharing, checking],
      ]) {
        expect(ids(flowsToCode(...world(specs)))).toEqual(["L3"]);
      }
    }
  });

  it("counts its code as complete, so a flow that builds on it may start", () => {
    const files = ["src/a.ts"];
    const specs: Spec[] = [
      { id: "L1", phase: "checking", files },
      { id: "L2", phase: "ready", files, dependsOn: ["L1"] },
    ];
    expect(ids(flowsToCode(...world(specs)))).toEqual(["L2"]);
  });

  it("counts as a locked contract for the flows that build on it", () => {
    const [checked, checkedPlans] = world([{ id: "L1", phase: "checking" }, { id: "L2", phase: "reviewing", dependsOn: ["L1"] }]);
    expect(mayReview(checked.flows[1]!, checked, checkedPlans)).toBe(true);
    const [asking, askingPlans] = world([{ id: "L1", phase: "asking" }, { id: "L2", phase: "reviewing", dependsOn: ["L1"] }]);
    expect(mayReview(asking.flows[1]!, asking, askingPlans)).toBe(false);
  });

  it("does not hold back the test run of other flows", () => {
    const batch = nextBatch(
      ...world([
        { id: "L1", phase: "checking", files: ["src/a.ts"], holdsFiles: true },
        { id: "L2", phase: "queued", files: ["src/b.ts"], holdsFiles: true },
        { id: "L3", phase: "queued", files: ["src/c.ts"], holdsFiles: true },
      ]),
    );
    expect(ids(batch)).toEqual(["L2", "L3"]);
  });
});
