import { type AdeRun, isExecutionTarget } from "../../shared/contracts";
import { GENERAL_THREAD_ID } from "../../shared/forum";
import type { ExecFn } from "../continuous-extras";
import { type AdeRunStore, TERMINAL_RUN_STATUSES } from "../store";
import type { RunDelivery } from "./run-delivery";
import { jobBranchPrefix } from "./run-ids";

/** How often a dependency-parked run re-checks its predecessors (also drives settle retries). */
const DEPENDENCY_RECHECK_MS = 30_000;
/** Minimum gap between lazy delivery-settle retries triggered by waiting dependents. */
const SETTLE_RETRY_MS = 30_000;
/** Consecutive dependent-driven settle failures after which dependents are canceled. */
const MAX_DEP_SETTLE_FAILURES = 5;

/** Ordered linked jobs: hold a run until its predecessors delivered, then merge their commits. */
export class RunDependencies {
  private readonly store: AdeRunStore;
  private readonly exec: ExecFn;
  private readonly delivery: RunDelivery;
  private readonly publishQueue: () => void;
  private readonly ensureBaseThreads: (runId: string) => void;
  /** Runs parked in waitForRunDependencies, woken when a predecessor's state may have changed. */
  private readonly dependencyWaiters = new Map<string, Set<() => void>>();
  /** Last delivery-settle attempt per run (throttles lazy retries from dependent waits). */
  private readonly settleAttempts = new Map<string, number>();
  /** Consecutive delivery-settle failures per run, counted on attempts driven by dependent waits. */
  private readonly settleFailures = new Map<string, number>();
  /** Dependency ids whose archive lookup was already attempted for queue display (sync path). */
  private readonly depArchiveProbes = new Set<string>();

  constructor(deps: {
    store: AdeRunStore;
    exec: ExecFn;
    delivery: RunDelivery;
    publishQueue: () => void;
    ensureBaseThreads: (runId: string) => void;
  }) {
    this.store = deps.store;
    this.exec = deps.exec;
    this.delivery = deps.delivery;
    this.publishQueue = deps.publishQueue;
    this.ensureBaseThreads = deps.ensureBaseThreads;
  }

  /** Queued runs held back by ordered linked jobs, with the run ids each one waits for. */
  dependencyWaits(): { runId: string; waitingOnRunIds: string[] }[] {
    const out: { runId: string; waitingOnRunIds: string[] }[] = [];
    this.store.forEachRun((run) => {
      if (TERMINAL_RUN_STATUSES.has(run.status)) return;
      const waitingOn = run.dependencyWait?.runIds ?? this.unsettledDependencyIds(run);
      if (waitingOn.length > 0) {
        out.push({ runId: run.id, waitingOnRunIds: waitingOn });
      }
    });
    return out;
  }

  /**
   * Declared dependencies of a queued run that are not satisfied yet (the run has not been
   * evaluated by waitForRunDependencies, or is parked before its first check). A dependency is
   * satisfied once its run completed AND its delivery settled.
   */
  private unsettledDependencyIds(run: AdeRun): string[] {
    if (run.status !== "queued") return [];
    const ids = run.intake?.dependsOnRunIds;
    if (!ids || ids.length === 0) return [];
    return ids.filter((id) => {
      // Same satisfaction rule as waitForRunDependencies, best-effort synchronous version:
      // live run, else the archived copy when the archive cache already holds it.
      const live = this.store.get(id);
      const dep = live ?? this.store.peekArchived(id);
      const archived = live === null && dep !== null;
      if (dep?.status === "completed" && (archived || dep.deliverySettledAt !== undefined)) {
        return false;
      }
      if (!dep && !this.depArchiveProbes.has(id)) {
        // Not live and not cached: warm the archive cache once so the next queue publish can
        // apply the archived rule. The authoritative check in waitForRunDependencies reads
        // the archive directly, so a late-archived run is still handled correctly.
        this.depArchiveProbes.add(id);
        void this.store.getArchived(id).then((archived) => {
          if (archived) this.publishQueue();
        });
      }
      return true;
    });
  }

  /** Live run first, then the archive folder (getArchived caches hits, so repeats are cheap). */
  private async lookupRunAnywhere(runId: string): Promise<{ dep: AdeRun | null; archived: boolean }> {
    const live = this.store.get(runId);
    if (live) return { dep: live, archived: false };
    const archived = await this.store.getArchived(runId);
    return { dep: archived, archived: archived !== null };
  }

  /**
   * Park a dependent run until every intake.dependsOnRunIds predecessor completed AND its
   * delivery settled. A predecessor evicted to the archive counts too: archived completed is
   * satisfied (its delivery long predates the signal and can no longer be settled), archived
   * failed/canceled cancels the dependent like a live one. Records run.dependencyWait while
   * waiting (shown in the queue), clears it once satisfied. Returns false when a predecessor
   * ended without completing — the dependent is then canceled itself (the cancel cascades to
   * its own dependents) and the lifecycle must stop. Throws "Run canceled." when the
   * lifecycle's signal aborts.
   */
  async waitForRunDependencies(runId: string, signal: AbortSignal): Promise<boolean> {
    const depIds = this.store.get(runId)?.intake?.dependsOnRunIds ?? [];
    if (depIds.length === 0) return true;
    // Satisfied: completed, and either live with its delivery settled or archived (an archived
    // run's settle can never run again, so its stamp is not required).
    const satisfied = (d: { dep: AdeRun | null; archived: boolean }) =>
      d.dep?.status === "completed" && (d.archived || d.dep.deliverySettledAt !== undefined);
    const cancelDependent = (msg: string): false => {
      this.store.mutate(runId, (r) => {
        r.status = "canceled";
        r.pendingGate = null;
        r.error = msg;
        delete r.dependencyWait;
      });
      this.store.appendLog(runId, "warn", msg);
      this.publishQueue();
      return false;
    };
    for (;;) {
      if (signal.aborted) throw new Error("Run canceled.");
      const run = this.store.get(runId);
      if (!run || TERMINAL_RUN_STATUSES.has(run.status)) return false;
      const deps = await Promise.all(depIds.map((id) => this.lookupRunAnywhere(id)));
      // Only a predecessor that ended without completing blocks the dependent. A completed run
      // whose delivery has not settled yet (e.g. a crash cut it short) keeps the dependent
      // waiting — never canceled.
      const blockedAt = deps.findIndex(
        (d) => !d.dep || (d.dep.status !== "completed" && TERMINAL_RUN_STATUSES.has(d.dep.status)),
      );
      if (blockedAt >= 0) {
        const depId = depIds[blockedAt]!;
        const dep = deps[blockedAt]!.dep;
        return cancelDependent(`Canceled: dependency "${dep?.title ?? depId}" ${dep ? dep.status : "missing"}.`);
      }
      // A live completed predecessor whose delivery never settled owes the step. Dependents
      // await settleDelivery themselves (single-flight); after MAX_DEP_SETTLE_FAILURES
      // consecutive failures the wait is bounded and the dependent is canceled with a reason.
      const undeliverableAt = deps.findIndex(
        (d, i) =>
          !d.archived &&
          d.dep?.status === "completed" &&
          d.dep.deliverySettledAt === undefined &&
          (this.settleFailures.get(depIds[i]!) ?? 0) >= MAX_DEP_SETTLE_FAILURES,
      );
      if (undeliverableAt >= 0) {
        return cancelDependent(`Canceled: dependency "${deps[undeliverableAt]!.dep!.title}" could not settle its delivery.`);
      }
      const waitingOn = depIds.filter((_, i) => !satisfied(deps[i]));
      if (waitingOn.length === 0) {
        this.store.mutate(runId, (r) => {
          delete r.dependencyWait;
        });
        return true;
      }
      const current = run.dependencyWait?.runIds ?? [];
      if (current.length !== waitingOn.length || current.some((id, i) => id !== waitingOn[i])) {
        this.store.mutate(runId, (r) => {
          r.dependencyWait = { runIds: waitingOn, since: r.dependencyWait?.since ?? new Date().toISOString() };
        });
        this.publishQueue();
      }
      // Drive owed settles inline (spec: the dependent awaits settleDelivery). Throttled per
      // predecessor; a successful settle is re-checked immediately instead of sleeping.
      let attempted = false;
      for (const [i, d] of deps.entries()) {
        if (!d.archived && d.dep?.status === "completed" && d.dep.deliverySettledAt === undefined) {
          if (await this.trySettleDependency(depIds[i]!, signal)) attempted = true;
        }
      }
      if (attempted) continue;
      await this.waitForDependencyChange(depIds, signal);
    }
  }

  /**
   * Await a predecessor's delivery settle on behalf of a waiting dependent. settleDelivery is
   * single-flight, so concurrent dependents share one attempt; an attempt already in flight is
   * awaited without counting as a new try. Returns true when a settle attempt ran to
   * completion (success or failure — the caller re-checks state), false when the per-run
   * throttle skipped it. Failures started here are counted toward MAX_DEP_SETTLE_FAILURES.
   */
  private async trySettleDependency(predId: string, signal: AbortSignal): Promise<boolean> {
    const inFlight = this.delivery.isSettling(predId);
    const last = this.settleAttempts.get(predId) ?? 0;
    const started = !inFlight && Date.now() - last >= SETTLE_RETRY_MS;
    if (!inFlight && !started) return false;
    if (started) this.settleAttempts.set(predId, Date.now());
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error("Run canceled."));
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([this.delivery.settleDelivery(predId), aborted]);
      this.settleFailures.delete(predId);
    } catch (err) {
      if (signal.aborted) throw new Error("Run canceled.");
      if (started) {
        this.settleFailures.set(predId, (this.settleFailures.get(predId) ?? 0) + 1);
        const msg = err instanceof Error ? err.message : String(err);
        this.store.appendLog(predId, "warn", `Delivery settle failed: ${msg}`);
        console.error(`[ADE] Delivery settle failed for ${predId}:`, err);
      }
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
    return true;
  }

  /** Resolve on the next wake-up for any of these run ids, a recheck timeout, or signal abort. */
  private waitForDependencyChange(depIds: readonly string[], signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const wake = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        cleanup();
        reject(new Error("Run canceled."));
      };
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        for (const id of depIds) {
          const set = this.dependencyWaiters.get(id);
          set?.delete(wake);
          if (set && set.size === 0) this.dependencyWaiters.delete(id);
        }
      };
      // Periodic recheck: covers a missed wake and drives the throttled settle retry.
      const timer = setTimeout(wake, DEPENDENCY_RECHECK_MS);
      signal.addEventListener("abort", onAbort, { once: true });
      for (const id of depIds) {
        let set = this.dependencyWaiters.get(id);
        if (!set) this.dependencyWaiters.set(id, (set = new Set()));
        set.add(wake);
      }
    });
  }

  /** Wake every run parked on this run id (its state may now satisfy or block them). */
  wakeDependencyWaiters(runId: string): void {
    const set = this.dependencyWaiters.get(runId);
    if (!set) return;
    this.dependencyWaiters.delete(runId);
    for (const wake of [...set]) wake();
  }

  /** Current branch of a git worktree, or null when it cannot be determined. */
  private async currentGitBranch(cwd: string): Promise<string | null> {
    try {
      const res = await this.exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeoutMs: 15_000 });
      return res.stdout.trim() || null;
    } catch {
      return null;
    }
  }

  /**
   * Ordered linked jobs: this run's workspaces branched off the project root, so merge every
   * settled predecessor's delivered commit (delivery[].commitSha, per project) into each git
   * target — but only into the worktrees ADE made for this run. A directory fallback or a
   * user-picked workspace sits on the user's own branch: merging there would rewrite their
   * checkout, so it is skipped with a warning instead. Every skipped merge (failed merge,
   * missing commitSha, unmapped project, non-ADE target) is logged and posted to the forum;
   * the run continues from the project HEAD rather than failing.
   */
  async mergeDependencyCommits(runId: string, signal: AbortSignal): Promise<void> {
    const run = this.store.get(runId);
    const depIds = run?.intake?.dependsOnRunIds ?? [];
    if (!run || depIds.length === 0 || signal.aborted) return;
    const problems: string[] = [];
    const warn = (msg: string) => {
      problems.push(msg);
      this.store.appendLog(runId, "warn", msg);
    };

    // Resolve each predecessor's delivered commits first (live run or archive).
    const depInfos: { depId: string; label: string; shasByProject: Map<string, Set<string>> }[] = [];
    for (const depId of depIds) {
      if (signal.aborted) return;
      // The predecessor may have been evicted to the archive: its delivery record (and the
      // commit shas) survive there, so an archived predecessor's work still merges.
      const dep = (await this.lookupRunAnywhere(depId)).dep;
      const label = dep ? `"${dep.title}" (${depId})` : depId;
      const withSha = (dep?.delivery ?? []).filter((e) => e.commitSha);
      if (!dep || withSha.length === 0) {
        warn(
          `Predecessor ${label} has no delivered commit to merge (${
            !dep
              ? "run not found"
              : dep.delivery?.length
                ? "delivery without commitSha (branch mode, skipped or errored)"
                : "no delivery record"
          }); this run starts from the project HEAD.`,
        );
        continue;
      }
      // Which project each delivered worktree belongs to: its target cwd, or an execution cwd
      // under one (task worktrees). Entries whose project is unknown are not merged anywhere.
      const projectByCwd = new Map<string, string>();
      for (const t of dep.targets) projectByCwd.set(t.cwd, t.projectName);
      for (const ex of dep.executions) {
        if (ex.executionCwd && ex.targetCwd && !projectByCwd.has(ex.executionCwd)) {
          const owner = dep.targets.find((t) => t.cwd === ex.targetCwd)?.projectName;
          if (owner) projectByCwd.set(ex.executionCwd, owner);
        }
      }
      const shasByProject = new Map<string, Set<string>>();
      for (const entry of withSha) {
        const project = projectByCwd.get(entry.cwd);
        if (!project) {
          warn(`Predecessor ${label} commit ${entry.commitSha} maps to no known project; it is not merged.`);
          continue;
        }
        const set = shasByProject.get(project) ?? new Set<string>();
        set.add(entry.commitSha!);
        shasByProject.set(project, set);
      }
      if (shasByProject.size > 0) depInfos.push({ depId, label, shasByProject });
    }

    // Merge targets: only ADE-created worktrees. materializeProjectTargets falls back to a
    // directory workspace at the project root when worktree creation fails (and non-queue
    // runs can target the user's own checkout): those are on the user's branch, never merged.
    const cwdsByProject = new Map<string, string[]>();
    for (const t of run.targets) {
      if (!isExecutionTarget(t) || !t.isGit) continue;
      if (signal.aborted) return;
      const branch = await this.currentGitBranch(t.cwd);
      if (branch?.startsWith(jobBranchPrefix(runId))) {
        const list = cwdsByProject.get(t.projectName) ?? [];
        list.push(t.cwd);
        cwdsByProject.set(t.projectName, list);
      } else {
        warn(
          `Skipped dependency merge into ${t.cwd}: not an ADE worktree (branch ${branch ?? "unknown"}); it starts from the project HEAD.`,
        );
      }
    }

    for (const info of depInfos) {
      for (const [project, cwds] of cwdsByProject) {
        const shas = info.shasByProject.get(project);
        if (!shas) {
          warn(`No delivered commit of ${info.label} maps to project "${project}"; those targets start from the project HEAD.`);
          continue;
        }
        for (const cwd of cwds) {
          for (const sha of shas) {
            if (signal.aborted) return;
            try {
              await this.exec("git", ["merge", "--no-edit", sha], { cwd, timeoutMs: 120_000 });
              this.store.appendLog(runId, "info", `Merged predecessor ${info.depId} commit ${sha} into ${cwd}.`);
            } catch (error) {
              const msg = (error instanceof Error ? error.message : String(error)).slice(0, 300);
              await this.exec("git", ["merge", "--abort"], { cwd, timeoutMs: 30_000 }).catch(() => {});
              warn(`Could not merge predecessor ${info.label} commit ${sha} into ${cwd}: ${msg}. Continuing without it.`);
            }
          }
        }
      }
    }

    if (problems.length > 0) {
      this.ensureBaseThreads(runId);
      this.store.addForumPost(runId, {
        threadId: GENERAL_THREAD_ID,
        authorRole: "system",
        agentId: null,
        kind: "status",
        summary: `Dependency merge incomplete (${problems.length} issue${problems.length === 1 ? "" : "s"})`,
        body: problems.join("\n"),
      });
    }
  }
}
