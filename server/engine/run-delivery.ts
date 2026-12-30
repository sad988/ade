import type { PluginNotifications } from "@getpaseo/plugin/server";
import { type AdeRun, keptText } from "../../shared/contracts";
import type { ByProductPlace } from "../by-products";
import { GENERAL_THREAD_ID } from "../../shared/forum";
import type { ExecFn } from "../continuous-extras";
import { deliveryAllowed } from "../gates/quality-gates";
import type { AdeRunStore } from "../store";
import { deliverRun, deliveryCwds } from "./deliver-run";

/** Where the result of a finished job is: one line per branch, for people and agents. */
function placeLines(run: Pick<AdeRun, "delivery">): string[] {
  return (run.delivery ?? []).map(({ cwd, branch, commit, message, skipped, error, kept, submodules }) => {
    const parts = (submodules ?? []).map((part) =>
      !part.error
        ? `submodule ${part.path}: nhánh ${part.branch}, commit ${part.commit}`
        : part.commit
          ? `submodule ${part.path}: nhánh ${part.branch}, commit ${part.commit} mới chỉ có trong worktree (${part.error})`
          : `submodule ${part.path}: commit lỗi (${part.error})`,
    );
    const aside = [...parts, ...(kept ? [keptText(kept)] : [])].map((text) => `; ${text}`).join("");
    const place = branch ? `nhánh ${branch}` : cwd;
    if (error) return `${place}: commit lỗi, code còn trong ${cwd} (${error})`;
    if (commit) return `${place}: commit ${commit}${message ? ` "${message}"` : ""}, worktree ${cwd}, chưa push${aside}`;
    return `${place}: không có commit (${skipped ?? "không rõ lý do"}), worktree ${cwd}${aside}`;
  });
}

/** What the person runs to push the result; empty when there is nothing to push or no remote to push to. */
const pushLine = (run: Pick<AdeRun, "delivery">): string => (run.delivery ?? []).flatMap(({ push }) => push ?? []).join(" && ");

/** The result for people and agents: its places, then the command that pushes it. */
export function resultLines(run: Pick<AdeRun, "delivery">): string[] {
  const push = pushLine(run);
  const unpushable = (run.delivery ?? []).some(({ commit, push: commands }) => commit && commands?.length === 0);
  return [
    ...placeLines(run),
    ...(push ? [`Lệnh push (ADE không tự push, bạn chạy khi đồng ý): ${push}`] : []),
    ...(unpushable ? ["Có repo chưa khai báo remote nên không có lệnh push cho repo đó."] : []),
  ];
}

/** A cut-off command must not be pasted, so the notification has it whole or not at all. */
export function doneText(title: string, delivery: AdeRun["delivery"], limit = 300): string {
  const text = `${title}: ${placeLines({ delivery }).join("; ") || "mọi luồng và test cuối đã đạt."}`;
  const push = pushLine({ delivery });
  if (!push) return text.slice(0, limit);
  const branches = (delivery ?? []).flatMap(({ branch, commit }) => (branch && commit ? [branch] : [])).join(", ");
  const short = [`${text}\n${push}`, `${branches}\n${push}`, push].find((candidate) => candidate.length <= limit);
  return short ?? `Nhánh ${branches}. Lệnh push nằm trong kết quả của công việc.`.slice(0, limit);
}

/** The delivery step of completed runs: a commit on a branch of its own and the command to push it, never a push. */
export class RunDelivery {
  private readonly store: AdeRunStore;
  private readonly notifications: PluginNotifications;
  private readonly exec: ExecFn;
  private readonly byProducts: (runId: string) => Promise<ByProductPlace>;
  /** Called after every settle attempt, successful or not. */
  private readonly onSettled: (runId: string) => void;
  /** Delivery settlements in flight, so a run's delivery step runs at most once. */
  private readonly settlingDeliveries = new Map<string, Promise<void>>();

  constructor(deps: {
    store: AdeRunStore;
    notifications: PluginNotifications;
    exec: ExecFn;
    /** Where the files go that a job makes only to check itself. */
    byProducts: (runId: string) => Promise<ByProductPlace>;
    onSettled: (runId: string) => void;
  }) {
    this.store = deps.store;
    this.notifications = deps.notifications;
    this.exec = deps.exec;
    this.byProducts = deps.byProducts;
    this.onSettled = deps.onSettled;
  }

  /** True while a settle attempt for this run is running. */
  isSettling(runId: string): boolean {
    return this.settlingDeliveries.has(runId);
  }

  /**
   * Settle a completed run's delivery exactly once: commit the result locally, report where
   * it is and stamp `deliverySettledAt`. Ordered linked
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
    // `delivery` already recorded (a previous settle or a legacy run) means the step ran: only stamp.
    if (run.delivery === undefined) {
      await this.deliver(runId);
      this.report(runId);
    }
    this.store.mutate(runId, (r) => {
      r.deliverySettledAt = new Date().toISOString();
    });
  }

  /** The result as the last post of the job: which branch and commit to look at. */
  private report(runId: string): void {
    const run = this.store.get(runId);
    const lines = run ? placeLines(run) : [];
    if (!run || lines.length === 0) return;
    const push = run.delivery!.flatMap((entry) => entry.push ?? []);
    this.store.ensureForumThread(runId, { id: GENERAL_THREAD_ID, kind: "general", title: "Run coordination" });
    this.store.addForumPost(runId, {
      threadId: GENERAL_THREAD_ID,
      authorRole: "system",
      agentId: null,
      kind: "status",
      summary: `Kết quả: ${lines[0]}`,
      body: [
        `## Báo cáo kết quả\n${lines.map((line) => `- ${line}`).join("\n")}`,
        ...(push.length > 0 ? [`## Lệnh push\n\`\`\`sh\n${push.join(" && \\\n")}\n\`\`\``] : []),
      ].join("\n\n"),
    });
  }

  /** Branch and local commit (Conventional Commits) for the result in the run's ADE worktrees. Never pushes. */
  private async deliver(runId: string): Promise<void> {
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
    const entries = await deliverRun(run, this.exec, await this.byProducts(runId));
    this.store.mutate(runId, (r) => {
      r.delivery = entries;
      // The working branch has got its final name.
      for (const { cwd, branch, commit } of entries) {
        for (const execution of r.executions) if (commit && execution.branchName && execution.executionCwd === cwd) execution.branchName = branch;
      }
    });
    const errors = entries.filter((e) => e.error || e.submodules?.some((part) => part.error));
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
    void this.notifications
      .send({
        title: errors.length > 0 ? "ADE: xong nhưng commit gặp lỗi" : "ADE: công việc hoàn thành",
        body: doneText(run.title, entries),
        key: `ade-done-${runId}`,
      })
      .catch(() => {});
  }
}
