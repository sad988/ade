/**
 * TypeScript side of the AnTT model in `proofs/`: each test exercises, on the real code, a theorem
 * of the model (named in the test title) or a counterexample the model found in an earlier
 * version. Runs without AnTT; `proofs.antt.test.ts` checks the model itself.
 */
import { describe, expect, it } from "vitest";
import {
  mergeProjectTemplateJobConfig,
  resolveEffectiveGatePolicy,
  resolveRequestedGatePolicy,
} from "../server/config-resolver";
import { commitSubject, splitCommitPrefix } from "../server/continuous-extras";
import { isRunGreen } from "../server/debate-engine";
import { deliveryAllowed, gatesOk } from "../server/gates/quality-gates";
import { mergeTemplateConfig } from "../server/jobs/job-templates";
import { AGING_PASSES, capGatePolicy, gatePolicyConfig, type GatePolicyName, RESUME_BOOST, RunScheduler, withoutGateFields } from "../server/scheduler";
import { CommitTypeSchema, normalizeCommitType, type GateResult, type RunConfig } from "../shared/contracts";

const req = (kind: "fresh" | "resume", priority: number, q: number, bypassPause = false) => ({
  kind,
  priority,
  queuedAt: new Date(Date.UTC(2026, 0, 1) + q * 1000).toISOString(),
  ...(bypassPause ? { bypassPause } : {}),
});

/** Bound of L3 for a waiter with base score `base`, before the waiters still ahead of it. */
const agedAfter = (base: number) => AGING_PASSES * (2 * RESUME_BOOST - base);

/** Runs `step` until run `w` holds a slot; returns how many runs started meanwhile (w included). */
function startsUntil(s: RunScheduler, w: string, step: (i: number) => void, max = 10_000): number {
  let starts = 0;
  for (let i = 0; i < max; i++) {
    const before = new Set(s.snapshot().activeRunIds);
    step(i);
    starts += s.snapshot().activeRunIds.filter((x) => !before.has(x)).length;
    if (s.isActive(w)) return starts;
  }
  return -1;
}

describe("scheduler (proofs/src/Scheduler.antt)", () => {
  it("S1d (by design): lowering the limit drains, it evicts nobody", () => {
    const s = new RunScheduler({ limit: 2 });
    void s.acquire("1", req("fresh", 5, 0));
    void s.acquire("2", req("fresh", 5, 1));
    s.setLimit(1);
    expect(s.snapshot()).toMatchObject({ limit: 1, activeRunIds: ["1", "2"] });
  });

  it("S2: a paused queue starts only bypassPause and resume waiters", () => {
    for (const [r, expected] of [
      [req("fresh", 5, 0, true), true],
      [req("resume", 5, 0), true],
      [req("fresh", 9, 0), false],
    ] as const) {
      const s = new RunScheduler({ limit: 1, paused: true });
      void s.acquire("x", r).catch(() => {});
      expect(s.isActive("x")).toBe(expected);
    }
  });

  it("I1/I2: a second acquire of a waiting run adds no waiter (round 1 counterexample S4b)", () => {
    const s = new RunScheduler({ limit: 1 });
    void s.acquire("1", req("fresh", 5, 0));
    const p1 = s.acquire("2", req("fresh", 5, 1));
    expect(s.acquire("2", req("resume", 9, 1))).toBe(p1);
    expect(s.snapshot().waitingRunIds).toEqual(["2"]);
    s.release("1");
    expect(s.isActive("2")).toBe(true);
    s.release("2"); // waits at a gate
    expect(s.isActive("2")).toBe(false);
    expect(s.snapshot().waitingRunIds).toEqual([]);
  });

  it("L4: a fresh priority-9 job is no longer starved by two resumed runs cycling through gates (round 1 S6)", () => {
    const s = new RunScheduler({ limit: 1 });
    void s.acquire("1", req("resume", 0, 5));
    void s.acquire("0", req("fresh", 9, 0));
    void s.acquire("2", req("resume", 0, 5));
    let k = 0;
    const n = startsUntil(s, "0", () => {
      const r = k++ % 2 === 0 ? "1" : "2";
      s.release(r);
      if (!s.isActive("0")) void s.acquire(r, req("resume", 0, 5));
    });
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThanOrEqual(agedAfter(9) + 2);
  });

  it("L4: a priority-4 job overtakes a stream of priority-5 newcomers (round 1 S6')", () => {
    const s = new RunScheduler({ limit: 1 });
    void s.acquire("h0", req("fresh", 5, 0));
    void s.acquire("low", req("fresh", 4, 0));
    const n = startsUntil(s, "low", (i) => {
      void s.acquire(`h${i + 1}`, req("fresh", 5, i + 1));
      s.release(`h${i}`);
    });
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThanOrEqual(agedAfter(4) + 2);
  });

  it("L3 is tight: fresh priority 0 against a stream of earlier-queued resumed priority-9 runs", () => {
    const s = new RunScheduler({ limit: 1 });
    void s.acquire("h0", req("resume", 9, 0));
    void s.acquire("w", req("fresh", 0, 1));
    const n = startsUntil(s, "w", (i) => {
      void s.acquire(`h${i + 1}`, req("resume", 9, 0));
      s.release(`h${i}`);
    });
    // base 0: aged after 40 passes; one other waiter is left then, so the bound is 40 + 2 − 1.
    expect(n).toBeGreaterThanOrEqual(agedAfter(0));
    expect(n).toBeLessThanOrEqual(agedAfter(0) + 1);
  });
});

describe("gate policy (proofs/src/Gate.antt)", () => {
  const P: GatePolicyName[] = ["manual", "review_plan", "auto_if_green", "full_auto"];

  it("G10b: capGatePolicy never raises a policy and keeps one within the cap", () => {
    for (const p of P) {
      for (const c of P) {
        expect(capGatePolicy(p, c)).toBe(P.indexOf(p) <= P.indexOf(c) ? p : c);
      }
    }
  });

  it("G6: the gate fields of a job always equal its policy's, whatever template and job override", () => {
    const evil = {
      requirePlanApproval: false,
      requireFinalApproval: false,
      approvalTimeoutMinutes: 5,
      onPlanTimeout: "auto_approve",
      onFinalTimeout: "auto_approve",
      finalAutoApproveIfGreen: true,
      maxDebateRounds: 1,
    };
    for (const p of P) {
      // the expression prepareJob uses (server/engine/job-intake.ts)
      const cfg = { ...withoutGateFields(mergeTemplateConfig(evil as never, { requireFinalApproval: true } as never)), ...gatePolicyConfig(p) };
      expect(cfg).toEqual({ maxDebateRounds: 1, ...gatePolicyConfig(p) });
    }
  });

  it("G7/G8: green needs every flow passed, the final tests passed and every property proved", () => {
    const board = (phases: string[], final?: string) => ({ flows: { flows: phases.map((phase) => ({ phase })), ...(final ? { final: { status: final } } : {}) } });
    expect(isRunGreen(board(["passed", "passed"], "passed") as never)).toBe(true);
    expect(isRunGreen({ ...board(["passed"], "passed"), formal: { properties: [{ status: "proved" }] } } as never)).toBe(true);
    expect(isRunGreen({ ...board(["passed"], "passed"), formal: { properties: [{ status: "pending" }] } } as never)).toBe(false);
    for (const final of [undefined, "running", "fixing", "failed"]) expect(isRunGreen(board(["passed"], final) as never)).toBe(false);
    expect(isRunGreen(board(["passed", "asking"], "passed") as never)).toBe(false);
    expect(isRunGreen(board([], "passed") as never)).toBe(false);
    expect(isRunGreen({ executions: [{ status: "completed", lastReviewVerdict: "APPROVED" }] } as never)).toBe(false);
  });

  it("G12: the project layer cannot touch gate fields; non-gate keeps job > template > project > base", () => {
    const evilGate = {
      requirePlanApproval: false,
      requireFinalApproval: false,
      approvalTimeoutMinutes: 9,
      onPlanTimeout: "auto_approve",
      onFinalTimeout: "keep_waiting",
      finalAutoApproveIfGreen: true,
    } as const;
    const project = { ...evilGate, maxDebateRounds: 2, maxConcurrentTasks: 1 } as Partial<RunConfig>;
    const template = { ...evilGate, maxDebateRounds: 4, specMode: "off" } as Partial<RunConfig>;
    const job = { ...evilGate, maxConcurrentTasks: 3 } as Partial<RunConfig>;
    for (const p of P) {
      // the expression prepareJob now uses (server/engine/job-intake.ts via config-resolver)
      const overrides = {
        ...mergeProjectTemplateJobConfig({ job, template, project }),
        ...gatePolicyConfig(p),
      };
      // gate fields come only from the policy; timeout actions are not set by it
      expect(overrides).not.toHaveProperty("onPlanTimeout");
      expect(overrides).not.toHaveProperty("onFinalTimeout");
      expect(overrides).toMatchObject(gatePolicyConfig(p));
      expect(overrides.maxDebateRounds).toBe(4); // template beats project (job unset)
      expect(overrides.maxConcurrentTasks).toBe(3); // job beats project and template
      expect(overrides.specMode).toBe("off");
    }
    // job beats template beats project for a field only the project and job set
    const merged = mergeProjectTemplateJobConfig({
      project: { docMaxFiles: 10 },
      template: { docMaxFiles: 20 },
      job: { docMaxFiles: 30 },
    });
    expect(merged.docMaxFiles).toBe(30);
    expect(mergeProjectTemplateJobConfig({ project: { docMaxFiles: 10 }, template: { docMaxFiles: 20 } }).docMaxFiles).toBe(20);
    expect(mergeProjectTemplateJobConfig({ project: { docMaxFiles: 10 } }).docMaxFiles).toBe(10);
  });

  it("G13/G14: request order job > template > project > default; non-UI capped even when project asks full_auto", () => {
    expect(resolveRequestedGatePolicy({})).toBe("review_plan");
    expect(resolveRequestedGatePolicy({ project: "full_auto", globalDefault: "manual" })).toBe("full_auto");
    expect(resolveRequestedGatePolicy({ template: "auto_if_green", project: "full_auto" })).toBe("auto_if_green");
    expect(resolveRequestedGatePolicy({ job: "manual", template: "full_auto", project: "auto_if_green" })).toBe("manual");
    for (const source of ["agent_tool", "inbox_folder", "file_import", "rpc"] as const) {
      const { requested, effective } = resolveEffectiveGatePolicy({
        source,
        project: "full_auto",
        globalDefault: "review_plan",
        cap: "review_plan",
      });
      expect(requested).toBe("full_auto");
      expect(P.indexOf(effective)).toBeLessThanOrEqual(P.indexOf("review_plan"));
    }
    // UI jobs are not capped
    expect(resolveEffectiveGatePolicy({ source: "ui", project: "full_auto", cap: "manual" }).effective).toBe("full_auto");
  });

  it("G15: gates off is v8 parity; a failed gate makes a green run not green", () => {
    const greenRun = {
      flows: { flows: [{ phase: "passed" }], final: { status: "passed" } },
      formal: null,
      config: {},
    };
    const gate = (status: GateResult["status"], finished = true): GateResult => ({
      gate: "deslop",
      taskId: "t1",
      cwd: "/w",
      status,
      attempts: 1,
      counted: [],
      inherited: [],
      exitCode: status === "passed" ? 0 : 1,
      outputTail: "",
      at: "2026-01-01T00:00:00.000Z",
      finished,
    });
    // No gates at all (settings v8 shape): unchanged behaviour.
    expect(isRunGreen(greenRun as never)).toBe(true);
    // Every effective result passed or skipped: still green.
    for (const status of ["passed", "skipped"] as const) {
      expect(isRunGreen({ ...greenRun, gates: [gate(status)] } as never)).toBe(true);
    }
    // A failed or unfinished gate turns green off — and a later pass turns it back on
    // (latest result per gate+task+cwd decides).
    for (const status of ["failed", "error"] as const) {
      expect(isRunGreen({ ...greenRun, gates: [gate(status)] } as never)).toBe(false);
    }
    expect(isRunGreen({ ...greenRun, gates: [gate("failed"), gate("passed")] } as never)).toBe(true);
    expect(isRunGreen({ ...greenRun, gates: [gate("passed", false)] } as never)).toBe(false);
    expect(gatesOk([])).toBe(true);
  });

  it("G16: deliveryAllowed — a commit needs green gates or a person's final approval", () => {
    const failed = {
      gate: "e2e" as const,
      taskId: "t1",
      cwd: "/w",
      status: "failed" as const,
      attempts: 1,
      counted: [],
      inherited: [],
      at: "2026-01-01T00:00:00.000Z",
      finished: true,
    };
    const passed = { ...failed, status: "passed" as const };
    // No gates, no approval: deliverable (gates-off parity).
    expect(deliveryAllowed({ gateHistory: [] })).toBe(true);
    // Green gates: deliverable.
    expect(deliveryAllowed({ gates: [passed], gateHistory: [] })).toBe(true);
    // Failed gate, nobody approved: NOT deliverable.
    expect(deliveryAllowed({ gates: [failed], gateHistory: [] })).toBe(false);
    // Auto-approval does not count as a person's approval.
    expect(deliveryAllowed({ gates: [failed], gateHistory: [{ kind: "final", decision: "auto_approved" }] })).toBe(false);
    // A person's approval of the final gate does.
    expect(deliveryAllowed({ gates: [failed], gateHistory: [{ kind: "final", decision: "approved" }] })).toBe(true);
    // A plan-gate approval is not a final-gate approval.
    expect(deliveryAllowed({ gates: [failed], gateHistory: [{ kind: "plan", decision: "approved" }] })).toBe(false);
    // The LAST final-gate entry decides.
    expect(
      deliveryAllowed({
        gates: [failed],
        gateHistory: [
          { kind: "final", decision: "approved" },
          { kind: "final", decision: "changes_requested" },
        ],
      }),
    ).toBe(false);
    expect(
      deliveryAllowed({
        gates: [failed],
        gateHistory: [
          { kind: "final", decision: "changes_requested" },
          { kind: "final", decision: "approved" },
        ],
      }),
    ).toBe(true);
  });
});

describe("commit types (proofs/src/CommitType.antt)", () => {
  it("C4: every alias is stripped as a title prefix and normalizes (round 1 counterexample)", () => {
    const run = (title: string) => ({ id: "ade-x-abcde", title, goal: title, intake: undefined }) as never;
    const aliases: Record<string, string> = { bug: "fix", bugs: "fix", bugfix: "fix", hotfix: "fix", feature: "feat", features: "feat", doc: "docs", tests: "test" };
    for (const [alias, type] of Object.entries(aliases)) {
      expect(normalizeCommitType(alias)).toBe(type);
      expect(CommitTypeSchema.parse(alias)).toBe(type);
      for (const title of [`${alias}: do it`, `${alias.toUpperCase()}(core)!: do it`]) {
        expect(splitCommitPrefix(title)).toEqual({ type, rest: "do it" });
        expect(commitSubject(run(title))).toBe(`${type}: do it`);
      }
    }
    expect(splitCommitPrefix("fixture: x").type).toBeNull(); // a type word followed by letters is no prefix
  });
});
