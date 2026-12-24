import type { PluginNotifications, PluginSettings } from "@getpaseo/plugin/server";
import type { adeSettingsSchema } from "../../shared/settings";
import { deliverRun, deliveryCwds, type ExecFn } from "../continuous-extras";
import { deliveryAllowed } from "../gates/quality-gates";
import type { AdeRunStore } from "../store";
import { readSettingsValues } from "./run-config";

/** The delivery step of completed runs: a local commit in commit mode, never a push. */
export class RunDelivery {
  private readonly store: AdeRunStore;
  private readonly settings: PluginSettings<typeof adeSettingsSchema>;
  private readonly notifications: PluginNotifications;
  private readonly exec: ExecFn;
  /** Called after every settle attempt, successful or not. */
  private readonly onSettled: (runId: string) => void;
  /** Delivery settlements in flight, so a run's delivery step runs at most once. */
  private readonly settlingDeliveries = new Map<string, Promise<void>>();

  constructor(deps: {
    store: AdeRunStore;
    settings: PluginSettings<typeof adeSettingsSchema>;
    notifications: PluginNotifications;
    exec: ExecFn;
    onSettled: (runId: string) => void;
  }) {
    this.store = deps.store;
    this.settings = deps.settings;
    this.notifications = deps.notifications;
    this.exec = deps.exec;
    this.onSettled = deps.onSettled;
  }

  /** True while a settle attempt for this run is running. */
  isSettling(runId: string): boolean {
    return this.settlingDeliveries.has(runId);
  }

  /**
   * Settle a completed run's delivery exactly once: run the deliveryMode step (commit mode commits
   * the result locally; other modes are a no-op) and stamp `deliverySettledAt`. Ordered linked
   * jobs wait for this signal before their dependents may start. Single-flight per run.
   */
  async settleDelivery(runId: string): Promise<void> {
    const inFlight = this.settlingDeliveries.get(runId);
    if (inFlight) return inFlight;
    const pending = (async () => {
      try {
        await this.settleDeliveryInner(runId);
      } finally {
        this.settlingDeliveries.delete(runId);
        // Dependents may start once the delivery signal landed (or failed to).
        this.onSettled(runId);
      }
    })();
    this.settlingDeliveries.set(runId, pending);
    return pending;
  }

  private async settleDeliveryInner(runId: string): Promise<void> {
    const run = this.store.get(runId);
    if (!run || run.status !== "completed" || run.deliverySettledAt) return;
    const values = await readSettingsValues(this.settings);
    const mode = values?.deliveryMode ?? "commit";
    // `delivery` already recorded (a previous settle or a legacy run) means the step ran: only stamp.
    if (mode === "commit" && run.delivery === undefined) {
      await this.deliver(runId);
    }
    this.store.mutate(runId, (r) => {
      r.deliverySettledAt = new Date().toISOString();
    });
  }

  /** deliveryMode commit: commit the result locally (Conventional Commits) in the run's ADE worktrees. Never pushes. */
  private async deliver(runId: string): Promise<void> {
    const values = await readSettingsValues(this.settings);
    const mode = values?.deliveryMode ?? "commit";
    if (mode !== "commit") return;
    const run = this.store.get(runId);
    if (!run || run.status !== "completed") return;
    // A failed quality gate is committed only when a person approved the final gate
    // (decision "approved"); auto-approvals never count.
    if (!deliveryAllowed(run)) {
      const entries = deliveryCwds(run).map((cwd) => ({
        cwd,
        skipped: "quality gate failed and no person approved the final gate",
      }));
      this.store.mutate(runId, (r) => {
        r.delivery = entries;
      });
      this.store.appendLog(
        runId,
        "warn",
        "Local commit skipped: a quality gate failed and no person approved the final gate.",
      );
      return;
    }
    const entries = await deliverRun(run, mode, this.exec);
    this.store.mutate(runId, (r) => {
      r.delivery = entries;
    });
    const errors = entries.filter((e) => e.error);
    const commits = entries.filter((e) => e.commit && !e.skipped);
    this.store.appendLog(
      runId,
      errors.length > 0 ? "warn" : "info",
      entries.length === 0
        ? "Local commit: no ADE worktree to commit."
        : `Local commit${commits[0]?.message ? ` "${commits[0].message}"` : ""}: ${entries
            .map(
              (e) =>
                `${e.branch ?? e.cwd}: ${e.error ? `error — ${e.error}` : e.skipped ? e.skipped : (e.commit ?? "")}${
                  e.excluded?.length ? ` (left out: ${e.excluded.slice(0, 10).join(", ")}${e.excluded.length > 10 ? ", …" : ""})` : ""
                }`,
            )
            .join("; ")}. Not pushed.`,
    );
    if (errors.length > 0 || commits.length > 0) {
      void this.notifications
        .send({
          title: errors.length > 0 ? "ADE: commit gặp lỗi" : "ADE đã commit kết quả tại máy",
          body: `${run.title}: ${errors.length > 0 ? errors[0]!.error! : commits.map((c) => `${c.branch} ${c.commit}`).join(", ")}`.slice(0, 300),
          key: `ade-delivery-${runId}`,
        })
        .catch(() => {});
    }
  }
}
