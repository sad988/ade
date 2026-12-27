import { describe, expect, it } from "vitest";
import { boardPayoff, flowPayoff, flowPayoffNow, PAYOFF } from "../server/payoff";
import { newFlow } from "../server/flows/runner";
import { answer, type FlowContext } from "../server/flows/context";
import { type FlowBoard, FlowBoardSchema, type FlowState } from "../shared/flows";
import type { FormalState } from "../shared/formal";

const NOW = "2026-01-01T00:00:00Z";

function flow(changes: Partial<FlowState> = {}): FlowState {
  return { ...newFlow("L1", NOW), phase: "passed", ...changes };
}

function board(flows: FlowState[], final?: FlowBoard["final"]): FlowBoard {
  return FlowBoardSchema.parse({
    checks: { groups: [], final: [] },
    flows,
    ...(final ? { final } : {}),
  });
}

describe("flowPayoff", () => {
  it("gives a clean first pass the contract bonus only", () => {
    const payoff = flowPayoff(flow());
    expect(payoff.value).toBe(PAYOFF.contractPass);
    expect(payoff.parts.map(({ id }) => id)).toEqual(["contract-pass"]);
  });

  it("penalizes every send-back into the debate", () => {
    const payoff = flowPayoff(flow({ returns: 2 }));
    expect(payoff.value).toBe(PAYOFF.contractPass + 2 * PAYOFF.perReturn);
    expect(payoff.parts.find(({ id }) => id === "returns")?.points).toBe(2 * PAYOFF.perReturn);
  });

  it("rewards bugs kept by tests and punishes unguarded ones", () => {
    const bugs: FlowState["bugs"] = [
      { id: "BUG-1", at: NOW, text: "a", key: "a", fixedAt: NOW, tests: ["t1"] },
      { id: "BUG-2", at: NOW, text: "b", key: "b", fixedAt: NOW, tests: ["t2"] },
      { id: "BUG-3", at: NOW, text: "c", key: "c", fixedAt: NOW, tests: [] },
      { id: "BUG-4", at: NOW, text: "d", key: "d", tests: ["t3"] },
    ];
    const payoff = flowPayoff(flow({ bugs }));
    expect(payoff.parts.find(({ id }) => id === "guarded-bugs")?.points).toBe(2 * PAYOFF.guardedBug);
    expect(payoff.parts.find(({ id }) => id === "unguarded-bugs")?.points).toBe(PAYOFF.unguardedBug);
  });

  it("caps the guarded-bug bonus", () => {
    const bugs: FlowState["bugs"] = Array.from({ length: 10 }, (_, index) => ({
      id: `BUG-${index}`,
      at: NOW,
      text: "x",
      key: `k${index}`,
      fixedAt: NOW,
      tests: ["t"],
    }));
    expect(flowPayoff(flow({ bugs })).parts.find(({ id }) => id === "guarded-bugs")?.points).toBe(PAYOFF.guardedBugCap);
  });

  it("punishes files changed outside every contract", () => {
    const payoff = flowPayoff(flow({ strayFiles: ["src/other.ts", "lib/x.ts"] }));
    expect(payoff.parts.find(({ id }) => id === "stray-files")).toMatchObject({ points: 2 * PAYOFF.strayFile });
    expect(payoff.value).toBe(Math.max(0, PAYOFF.contractPass + 2 * PAYOFF.strayFile));
  });

  it("punishes a pre-existing test whose diff lost assertions", () => {
    const payoff = flowPayoff(flow({ weakenedTests: ["tests/old.test.ts"] }));
    expect(payoff.parts.find(({ id }) => id === "weakened-tests")).toMatchObject({ points: PAYOFF.weakenedTest });
    expect(payoff.value).toBe(Math.max(0, PAYOFF.contractPass + PAYOFF.weakenedTest));
  });

  it("adds the formal bonus only when every property is tested against the code", () => {
    const formal = (conformances: FormalState["properties"][number]["conformance"][]): FormalState => ({
      root: "/m",
      libraryName: "lib",
      allowedAxioms: [],
      nativeExtensions: [],
      proofAttempts: 1,
      checks: [],
      properties: conformances.map((conformance, index) => ({
        id: `FP-${index + 1}`,
        statement: "s",
        theorem: "t",
        qualifiedName: "lib.t",
        requirementIds: [],
        codeRefs: [],
        status: "proved",
        kernelRecheck: "passed",
        conformance,
        conformanceEvidence: [],
      })),
    });
    expect(flowPayoff(flow({ formal: formal(["property_tested", "differential_tested"]) })).parts.some(({ id }) => id === "formal")).toBe(true);
    expect(flowPayoff(flow({ formal: formal(["property_tested", "none"]) })).parts.some(({ id }) => id === "formal")).toBe(false);
    expect(flowPayoff(flow({ formal: null })).parts.some(({ id }) => id === "formal")).toBe(false);
  });

  it("adds the final bonus only when asked", () => {
    expect(flowPayoff(flow()).parts.some(({ id }) => id === "final")).toBe(false);
    const payoff = flowPayoff(flow(), { finalGreen: true });
    expect(payoff.parts.find(({ id }) => id === "final")?.points).toBe(PAYOFF.finalPass);
  });

  it("never goes below zero", () => {
    expect(flowPayoff(flow({ returns: 20 })).value).toBe(0);
  });

  it("keeps the contract bonus for a flow that was sent back after passing", () => {
    const sent = flow({ returns: 1 });
    const earlier = flowPayoff(sent);
    const again = flowPayoff({ ...sent, phase: "queued", score: { value: earlier.value, parts: earlier.parts, at: NOW } });
    expect(again.value).toBe(PAYOFF.contractPass + PAYOFF.perReturn);
  });
});

describe("flowPayoffNow", () => {
  it("includes the final bonus while the board's final tests stay green", () => {
    const green = board([flow()], { status: "passed", round: 1, steps: [], open: [] });
    const stored = flowPayoffNow(flow(), green, NOW);
    expect(stored.parts.some(({ id }) => id === "final")).toBe(true);
    const notGreen = board([flow()], { status: "fixing", round: 1, steps: [], open: [] });
    expect(flowPayoffNow(flow(), notGreen, NOW).parts.some(({ id }) => id === "final")).toBe(false);
  });
});

describe("boardPayoff", () => {
  it("is undefined until a flow has a score, then the mean of them", () => {
    expect(boardPayoff(board([newFlow("L1", NOW)]))).toBeUndefined();
    const scored = flow({ score: { value: 50, parts: [], at: NOW } });
    const clean = flow({ id: "L2", score: { value: 70, parts: [], at: NOW } });
    expect(boardPayoff(board([scored, clean, newFlow("L3", NOW)]))).toBe(60);
  });
});

describe("finalGateSummary payoff table", () => {
  it("lists each scored flow with what pulled its score down", async () => {
    const { finalGateSummary } = await import("../server/flows/job");
    const { newFlow: make } = await import("../server/flows/runner");
    const weak = {
      ...make("L1", NOW),
      phase: "passed" as const,
      returns: 2,
      strayFiles: ["src/x.ts"],
      consensusStrikes: 1,
      score: {
        value: 0,
        parts: [
          { id: "returns", text: "Quay lại tranh luận 2 lần", points: -20 },
          { id: "stray-files", text: "Sửa 1 file ngoài mọi contract", points: -30 },
        ],
        at: NOW,
      },
    };
    const clean = { ...make("L2", NOW), phase: "passed" as const, score: { value: 60, parts: [{ id: "contract-pass", text: "Test contract đạt", points: 40 }], at: NOW } };
    const run = {
      config: {},
      flows: {
        flows: [weak, clean],
        checks: { groups: [], final: [] },
        final: { status: "passed", round: 1, steps: [{ name: "unit", status: "passed" }], open: [] },
      },
    } as never;
    const summary = finalGateSummary(run);
    expect(summary).toContain("## Điểm luồng");
    expect(summary).toContain("- L1: 0/100 (Quay lại tranh luận 2 lần, Sửa 1 file ngoài mọi contract, phản biện không bằng chứng ×1)");
    expect(summary).toContain("- L2: 60/100");
  });
});

describe("finalGateSummary shared models", () => {
  it("names the flows whose proposer and critic share a model, else a provider, and says nothing without both models", async () => {
    const { finalGateSummary } = await import("../server/flows/job");
    const { newFlow: make } = await import("../server/flows/runner");
    const flow = (id: string, models: [string, string][]) => ({
      ...make(id, NOW),
      models: models.map(([role, providerModel]) => ({ role, providerModel, at: NOW })),
    });
    const run = {
      config: {},
      flows: {
        flows: [
          flow("L1", [["proposer", "claude/opus"], ["critic", "claude/opus"]]),
          flow("L2", [["proposer", "claude/opus"], ["critic", "claude/sonnet"]]),
          flow("L3", [
            ["proposer", "claude/haiku"],
            ["proposer", "claude/opus"],
            ["proposer", "openai/gpt"],
            ["critic", "claude/opus"],
            ["critic", "google/gemini"],
          ]),
          flow("L4", [["proposer", "google/gemini"], ["critic", "openai/gpt"]]),
          flow("L5", []),
        ],
        checks: { groups: [], final: [] },
        final: { status: "passed", round: 1, steps: [{ name: "unit", status: "passed" }], open: [] },
      },
    } as never;
    const lines = finalGateSummary(run)
      .split("\n")
      .filter((line) => line.startsWith("⚠ Đề xuất và Phản biện"));
    expect(lines).toEqual(["⚠ Đề xuất và Phản biện: L1, L3 cùng model claude/opus; L2 cùng nhà cung cấp claude."]);
  });
});

describe("finalGateSummary softened objections", () => {
  const finalOf = (flows: FlowState[]) =>
    ({
      config: {},
      flows: {
        flows,
        checks: { groups: [], final: [] },
        final: { status: "passed", round: 1, steps: [{ name: "unit", status: "passed" }], open: [] },
      },
    }) as never;

  it("lists the flows whose objections were lowered, with their number, and leaves the section out when there are none", async () => {
    const { finalGateSummary } = await import("../server/flows/job");
    const summary = finalGateSummary(
      finalOf([{ ...newFlow("L1", NOW), softened: ["a", "b"] }, { ...newFlow("L2", NOW), softened: [] }, newFlow("L3", NOW)]),
    );
    expect(summary).toContain("## Phản biện thiếu ca\n- L1: 2 mục đã hạ thành góp ý");
    expect(summary).not.toContain("- L2:");
    expect(summary).not.toContain("- L3:");
    expect(finalGateSummary(finalOf([newFlow("L1", NOW)]))).not.toContain("## Phản biện thiếu ca");
  });
});

/** A board with one flow and its execution, and a context that has only what answer() reads. */
function workspace(state: FlowState) {
  const run = {
    flows: board([state]),
    executions: [{ taskId: "L1", status: "completed", reviewCycles: state.returns, updatedAt: NOW }],
  };
  const ctx = {
    deps: {
      mutate: (fn: (target: unknown) => void) => fn(run),
      now: () => NOW,
      log: () => undefined,
    },
  } as unknown as FlowContext;
  return { ctx, run };
}

const returnsPart = (state: FlowState) => flowPayoff(state).parts.find(({ id }) => id === "returns");

describe("answer and the send-back penalty", () => {
  it("moves returns into pastReturns and adds up over several answers", () => {
    const { ctx, run } = workspace(flow({ returns: 2 }));
    answer(ctx, "L1", "Làm tiếp");
    expect(run.flows.flows[0]).toMatchObject({ pastReturns: 2, returns: 0 });
    run.flows.flows[0]!.returns = 1;
    answer(ctx, "L1", "Làm tiếp");
    expect(run.flows.flows[0]).toMatchObject({ pastReturns: 3, returns: 0 });
  });

  it("leaves the returns part of the payoff unchanged when the person answers", () => {
    const { ctx, run } = workspace(flow({ returns: 2 }));
    const before = returnsPart(run.flows.flows[0]!);
    answer(ctx, "L1", "Làm tiếp");
    expect(returnsPart(run.flows.flows[0]!)).toEqual(before);
  });

  it("reopens the send-back limit after an answer and keeps the past returns", () => {
    const { ctx, run } = workspace(flow({ pastReturns: 5, returns: 3 }));
    answer(ctx, "L1", "Làm tiếp");
    expect(run.flows.flows[0]).toMatchObject({ returns: 0, pastReturns: 8 });
    expect(run.executions[0]).toMatchObject({ reviewCycles: 0 });
  });

  it("keeps pastReturns plus returns and clears returns for every state", () => {
    for (let pastReturns = 0; pastReturns <= 10; pastReturns += 1) {
      for (let returns = 0; returns <= 10; returns += 1) {
        const { ctx, run } = workspace(flow({ pastReturns, returns }));
        answer(ctx, "L1", "Làm tiếp");
        const after = run.flows.flows[0]!;
        expect(after.pastReturns + after.returns).toBe(pastReturns + returns);
        expect(after.returns).toBe(0);
      }
    }
  });

  it("does not forgive the send-backs before an answer in the payoff", () => {
    const { ctx, run } = workspace(flow({ returns: 2 }));
    answer(ctx, "L1", "Làm tiếp");
    expect(returnsPart(run.flows.flows[0]!)?.points).toBe(2 * PAYOFF.perReturn);
    run.flows.flows[0]!.returns = 1;
    answer(ctx, "L1", "Làm tiếp");
    expect(returnsPart(run.flows.flows[0]!)?.points).toBe(3 * PAYOFF.perReturn);
  });
});
