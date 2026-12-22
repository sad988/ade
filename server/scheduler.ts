/**
 * Run scheduler for Continuous Mode.
 *
 * Every run's lifecycle asks for a slot before it does work (docs, debate, execution) and gives
 * the slot back while it waits at an approval gate or when it ends. At most `limit` runs hold a
 * slot at once; the rest wait in order:
 *   1. "resume" waiters (runs already started: returning from a gate, or resumed after a restart),
 *   2. then higher priority,
 *   3. then earlier queue time.
 * While the queue is paused, fresh runs do not start; runs that already started keep going.
 */

export type SlotKind = "fresh" | "resume";

export interface SlotRequest {
  kind: SlotKind;
  priority: number;
  queuedAt: string;
  /** Start even while the queue is paused (runs the user started directly). */
  bypassPause?: boolean;
}

interface Waiter extends SlotRequest {
  runId: string;
  seq: number;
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
        changed = true;
      }
    }
    if (changed) this.onChange();
  }

  /**
   * Resolve once the run holds a slot. Idempotent: a run that already holds one resolves at once.
   * Rejects with "Run canceled." when the signal aborts while waiting.
   */
  acquire(runId: string, request: SlotRequest, signal?: AbortSignal): Promise<void> {
    if (this.active.has(runId)) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(new Error("Run canceled."));
    return new Promise<void>((resolve, reject) => {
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
        resolve,
        reject,
        cleanup: () => signal?.removeEventListener("abort", onAbort),
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
      this.pump();
      this.onChange();
    });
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
      if (a.kind !== b.kind) return a.kind === "resume" ? -1 : 1;
      if (a.priority !== b.priority) return b.priority - a.priority;
      if (a.queuedAt !== b.queuedAt) return a.queuedAt.localeCompare(b.queuedAt);
      return a.seq - b.seq;
    });
  }

  private pump(): void {
    while (this.active.size < this.limit) {
      const next = this.ordered().find((w) => w.kind === "resume" || w.bypassPause === true || !this.paused);
      if (!next) return;
      this.waiters = this.waiters.filter((w) => w !== next);
      next.cleanup();
      this.active.add(next.runId);
      next.resolve();
    }
  }
}

/** Gate policy → run config fields. */
export function gatePolicyConfig(policy: "manual" | "review_plan" | "auto_if_green" | "full_auto"): {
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
