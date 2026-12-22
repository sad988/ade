/**
 * Run scheduler for Continuous Mode (formally checked in AnTT: slot bound, order, idempotent
 * acquire, and a wait bound of 2·(20 − base score) + queue length starts; see docs/continuous-mode.md).
 *
 * Every run's lifecycle asks for a slot before it does work (docs, debate, execution) and gives
 * the slot back while it waits at an approval gate or when it ends. At most `limit` runs hold a
 * slot at once; the rest wait in order of a score, highest first:
 *   score = priority + RESUME_BOOST for "resume" waiters (runs already started: returning from a
 *           gate, or resumed after a restart) + 1 for every AGING_PASSES times the waiter was
 *           passed over (another run started while it could have started);
 * then earlier queue time, then arrival order. RESUME_BOOST is larger than the priority range, so
 * resumed runs go first and priority decides among equals, until ageing lifts a long-waiting run:
 * no stream of resumed or higher-priority runs keeps a job waiting forever while slots free.
 * While the queue is paused, fresh runs do not start; runs that already started keep going.
 * Lowering the limit evicts nobody: active runs drain and no run starts until active < limit.
 */

/** A waiter gains one score point each time it is passed over this many times. */
export const AGING_PASSES = 2;
/** Score bonus of "resume" waiters; larger than the whole priority range (0–9). */
export const RESUME_BOOST = 10;

export type SlotKind = "fresh" | "resume";

export interface SlotRequest {
  kind: SlotKind;
  priority: number;
  queuedAt: string;
  /** Start even while the queue is paused (runs the user started directly). */
  bypassPause?: boolean;
  /** Manual drag-and-drop ordering among equal-score waiters (0 = unset, 1..k = compact rank). */
  manualOrder?: number;
}

interface Waiter extends SlotRequest {
  runId: string;
  seq: number;
  /** Times another run started while this one could have started. */
  passed: number;
  /** Manual drag-and-drop ordering among equal-score waiters (0 = unset, 1..k = compact rank). */
  manualOrder: number;
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

export interface SchedulerSnapshot {
  limit: number;
  paused: boolean;
  activeRunIds: string[];
  waitingRunIds: string[];
}

export class RunScheduler {
  private limit: number;
  private paused: boolean;
  private readonly active = new Set<string>();
  private waiters: Waiter[] = [];
  private seq = 0;
  private readonly onChange: () => void;

  constructor(opts: { limit: number; paused?: boolean; onChange?: () => void }) {
    this.limit = Math.max(1, Math.floor(opts.limit));
    this.paused = opts.paused ?? false;
    this.onChange = opts.onChange ?? (() => {});
  }

  setLimit(limit: number): void {
    const next = Math.max(1, Math.floor(limit));
    if (next === this.limit) return;
    this.limit = next;
    this.pump();
    this.onChange();
  }

  setPaused(paused: boolean): void {
    if (paused === this.paused) return;
    this.paused = paused;
    this.pump();
    this.onChange();
  }

  isActive(runId: string): boolean {
    return this.active.has(runId);
  }

  isWaiting(runId: string): boolean {
    return this.waiters.some((w) => w.runId === runId);
  }

  /** Change the priority of a waiting run (no effect once it holds a slot). */
  reprioritize(runId: string, priority: number): void {
    let changed = false;
    for (const w of this.waiters) {
      if (w.runId === runId && w.priority !== priority) {
        w.priority = priority;
        w.manualOrder = 0; // Clear manual order when priority changes explicitly
        changed = true;
      }
    }
    if (changed) this.onChange();
  }

  /**
   * Reposition a fresh waiter relative to another fresh waiter.
   * Moves only the dragged run x; preserves relative order of all non-x waiters.
   * Aligns priority to target tier when crossing tiers (clamped 0..9).
   * Assigns compact manualOrder = 1..k across all current fresh waiters in the resulting order.
   * Returns the actual waitingRunIds (may differ from request due to aging).
   */
  repositionWaiter(
    runId: string,
    targetRunId: string,
    position: "before" | "after",
    nextPriority: number,
  ): { waitingRunIds: string[]; freshOrder: string[] } {
    const unchanged = () => ({
      waitingRunIds: this.ordered().map((w) => w.runId),
      freshOrder: this.waiters.filter((w) => w.kind === "fresh").map((w) => w.runId),
    });
    const xIndex = this.waiters.findIndex((w) => w.runId === runId);
    const tIndex = this.waiters.findIndex((w) => w.runId === targetRunId);
    if (xIndex === -1 || tIndex === -1) return unchanged();

    const x = this.waiters[xIndex];
    const t = this.waiters[tIndex];

    // Only fresh waiters can be reordered
    if (x.kind !== "fresh" || t.kind !== "fresh") return unchanged();

    // Update priority (clamped to 0..9)
    const clampedPriority = Math.max(0, Math.min(9, nextPriority));
    x.priority = clampedPriority;

    // Build new order: remove x, then insert before/after t
    const withoutX = this.waiters.filter((w) => w.runId !== runId);
    const newTIndex = withoutX.findIndex((w) => w.runId === targetRunId);
    if (newTIndex === -1) return unchanged();

    const insertIndex = position === "before" ? newTIndex : newTIndex + 1;
    const reordered = [
      ...withoutX.slice(0, insertIndex),
      x,
      ...withoutX.slice(insertIndex),
    ];

    // Assign compact manualOrder = 1..k to all fresh waiters in the resulting order
    let manualIdx = 1;
    for (const w of reordered) {
      if (w.kind === "fresh") {
        w.manualOrder = manualIdx++;
      }
    }

    this.waiters = reordered;
    this.onChange();
    return {
      waitingRunIds: this.ordered().map((w) => w.runId),
      freshOrder: reordered.filter((w) => w.kind === "fresh").map((w) => w.runId),
    };
  }

  /**
   * Resolve once the run holds a slot. Idempotent: a run that already holds one resolves at once,
   * and a run that is already waiting gets its pending promise back (one waiter per run; the first
   * call's request and signal stay in force).
   * Rejects with "Run canceled." when the signal aborts while waiting.
   */
  acquire(runId: string, request: SlotRequest, signal?: AbortSignal): Promise<void> {
    if (this.active.has(runId)) return Promise.resolve();
    const pending = this.waiters.find((w) => w.runId === runId);
    if (pending) return pending.promise;
    if (signal?.aborted) return Promise.reject(new Error("Run canceled."));
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const onAbort = () => {
      this.waiters = this.waiters.filter((w) => w !== waiter);
      waiter.cleanup();
      this.onChange();
      reject(new Error("Run canceled."));
    };
    const waiter: Waiter = {
      ...request,
      runId,
      seq: this.seq++,
      passed: 0,
      manualOrder: request.manualOrder && request.manualOrder > 0 ? request.manualOrder : 0,
      promise,
      resolve,
      reject,
      cleanup: () => signal?.removeEventListener("abort", onAbort),
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    this.waiters.push(waiter);
    this.pump();
    this.onChange();
    return promise;
  }

  /** Give the run's slot back (no-op when it holds none). */
  release(runId: string): void {
    if (!this.active.delete(runId)) return;
    this.pump();
    this.onChange();
  }

  /** Drop a run entirely (slot and any waiter) without resolving its waiter. */
  forget(runId: string): void {
    const hadSlot = this.active.delete(runId);
    const before = this.waiters.length;
    const dropped = this.waiters.filter((w) => w.runId === runId);
    this.waiters = this.waiters.filter((w) => w.runId !== runId);
    for (const w of dropped) {
      w.cleanup();
      w.reject(new Error("Run canceled."));
    }
    if (hadSlot || before !== this.waiters.length) {
      this.pump();
      this.onChange();
    }
  }

  snapshot(): SchedulerSnapshot {
    return {
      limit: this.limit,
      paused: this.paused,
      activeRunIds: Array.from(this.active),
      waitingRunIds: this.ordered().map((w) => w.runId),
    };
  }

  private ordered(): Waiter[] {
    return [...this.waiters].sort((a, b) => {
      const sa = waiterScore(a);
      const sb = waiterScore(b);
      if (sa !== sb) return sb - sa;
      // manualOrder: waiters with manual order (1..k) sort before unset (0) at equal score
      const aHasManual = a.manualOrder > 0 ? 1 : 0;
      const bHasManual = b.manualOrder > 0 ? 1 : 0;
      if (aHasManual !== bHasManual) return bHasManual - aHasManual;
      if (a.manualOrder !== b.manualOrder) return a.manualOrder - b.manualOrder;
      // ISO timestamps of one format sort by time as plain strings (no locale rules).
      if (a.queuedAt !== b.queuedAt) return a.queuedAt < b.queuedAt ? -1 : 1;
      return a.seq - b.seq;
    });
  }

  private canStart(w: Waiter): boolean {
    return w.kind === "resume" || w.bypassPause === true || !this.paused;
  }

  private pump(): void {
    while (this.active.size < this.limit) {
      const next = this.ordered().find((w) => this.canStart(w));
      if (!next) return;
      this.waiters = this.waiters.filter((w) => w !== next);
      for (const w of this.waiters) {
        if (this.canStart(w)) w.passed++;
      }
      next.cleanup();
      this.active.add(next.runId);
      next.resolve();
    }
  }
}

function waiterScore(w: Waiter): number {
  return w.priority + (w.kind === "resume" ? RESUME_BOOST : 0) + Math.floor(w.passed / AGING_PASSES);
}

/** Gate policy → run config fields. */
export function gatePolicyConfig(policy: GatePolicyName): {
  requirePlanApproval: boolean;
  requireFinalApproval: boolean;
  approvalTimeoutMinutes: number;
  finalAutoApproveIfGreen: boolean;
} {
  switch (policy) {
    case "manual":
      return { requirePlanApproval: true, requireFinalApproval: true, approvalTimeoutMinutes: 0, finalAutoApproveIfGreen: false };
    case "review_plan":
      return { requirePlanApproval: true, requireFinalApproval: true, approvalTimeoutMinutes: 0, finalAutoApproveIfGreen: true };
    case "auto_if_green":
      return { requirePlanApproval: false, requireFinalApproval: true, approvalTimeoutMinutes: 0, finalAutoApproveIfGreen: true };
    case "full_auto":
      return { requirePlanApproval: false, requireFinalApproval: false, approvalTimeoutMinutes: 0, finalAutoApproveIfGreen: false };
  }
}

export type GatePolicyName = "manual" | "review_plan" | "auto_if_green" | "full_auto";

/** Gate policies from least to most automatic. */
export const GATE_POLICY_AUTOMATION: readonly GatePolicyName[] = ["manual", "review_plan", "auto_if_green", "full_auto"];

/** The requested policy, lowered to `cap` when it is more automatic than the cap allows. */
export function capGatePolicy(policy: GatePolicyName, cap: GatePolicyName): GatePolicyName {
  const rank = GATE_POLICY_AUTOMATION.indexOf(policy);
  // An unknown policy is never trusted to be within the cap.
  return rank < 0 || rank > GATE_POLICY_AUTOMATION.indexOf(cap) ? cap : policy;
}

/** Run config fields that belong to the gate policy (approvals, timeouts, auto-approve). */
export const GATE_CONFIG_FIELDS = [
  "requirePlanApproval",
  "requireFinalApproval",
  "approvalTimeoutMinutes",
  "onPlanTimeout",
  "onFinalTimeout",
  "finalAutoApproveIfGreen",
] as const;

/** Config overrides without the gate fields (the gate policy sets those). */
export function withoutGateFields<T extends object>(config: T): Omit<T, (typeof GATE_CONFIG_FIELDS)[number]> {
  const copy = { ...config } as Record<string, unknown>;
  for (const key of GATE_CONFIG_FIELDS) delete copy[key];
  return copy as Omit<T, (typeof GATE_CONFIG_FIELDS)[number]>;
}
