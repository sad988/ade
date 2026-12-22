/**
 * Ordered linked jobs (Continuous Mode): resolve the `dependsOn` references of a batch of jobs
 * (one RPC, one imported file, one inbox file) into concrete dependencies before anything is
 * queued.
 *
 * A reference resolves, in order, to:
 *   1. the `id` of a row in the same batch (a job file's `id` / external id);
 *   2. a run id (live store or archive);
 *   3. an external job id / dedupe key: the unique unfinished run carrying that key, or — when no
 *      unfinished run has it — the most recent completed run (already satisfied).
 *
 * The whole batch is rejected when a reference matches nothing, matches several unfinished runs,
 * or closes a dependency cycle (over the batch rows plus the queued runs they point at).
 * `sequential: true` additionally makes every row after the first depend on the previous row.
 */
import type { AdeRun } from "../shared/contracts";
import { TERMINAL_RUN_STATUSES } from "./store";
import type { AdeRunStore } from "./store";

/** One job of an intake batch, as dependency resolution sees it. */
export interface JobDependencyItem {
  /** Raw `dependsOn` references as submitted. */
  dependsOn?: readonly string[];
  /** External id of this row (a job file's `id`), matchable by other rows' references. */
  externalId?: string;
  /** Dedupe key of this row, matchable by other rows' references. */
  dedupeKey?: string;
  /** Label for error messages ("row 3", "job 1"). */
  label?: string;
}

export interface ResolvedJobDependencies {
  /** Ids of already-existing runs this job must wait for. */
  runIds: string[];
  /** Indexes of rows in the same batch this job must wait for. */
  rowDeps: number[];
}

function refMatchesKeys(ref: string, keys: readonly (string | undefined)[]): boolean {
  return keys.some((k) => typeof k === "string" && k.length > 0 && k === ref);
}

function runKeys(run: AdeRun): (string | undefined)[] {
  return [run.intake?.externalUrl, run.intake?.dedupeKey];
}

/**
 * Resolve every row's dependencies. Returns one entry per batch row (input order), or throws an
 * Error listing every problem found — callers must then queue nothing.
 */
export async function resolveJobDependencies(
  batch: readonly JobDependencyItem[],
  store: AdeRunStore,
  opts: { sequential?: boolean } = {},
): Promise<ResolvedJobDependencies[]> {
  const runs = store.listRuns();
  const byId = new Map(runs.map((r) => [r.id, r]));
  const unfinished = runs.filter((r) => !TERMINAL_RUN_STATUSES.has(r.status));
  const completed = runs
    .filter((r) => r.status === "completed")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  // Batch rows reference each other by external id or dedupe key.
  const rowKeyMatchers = batch.map((item) => (ref: string) =>
    refMatchesKeys(ref, [item.externalId, item.dedupeKey]),
  );

  const errors: string[] = [];
  const resolved: ResolvedJobDependencies[] = batch.map(() => ({ runIds: [], rowDeps: [] }));

  for (const [i, item] of batch.entries()) {
    const label = item.label ?? `job ${i + 1}`;
    const refs = [...new Set((item.dependsOn ?? []).map((r) => r.trim()).filter(Boolean))];
    for (const ref of refs) {
      // 1. A row id in the same batch.
      // Self references match here too; the cycle check below rejects them.
      const rowMatches = batch.map((_, j) => j).filter((j) => rowKeyMatchers[j]!(ref));
      const distinctRows = Array.from(new Set(rowMatches));
      if (distinctRows.length > 1) {
        errors.push(`${label}: dependency "${ref}" matches several jobs in the same file.`);
        continue;
      }
      if (distinctRows.length === 1) {
        const j = distinctRows[0]!;
        if (!resolved[i]!.rowDeps.includes(j)) resolved[i]!.rowDeps.push(j);
        continue;
      }
      // 2. A run id (live store first, then the archive folder).
      if (byId.has(ref)) {
        if (!resolved[i]!.runIds.includes(ref)) resolved[i]!.runIds.push(ref);
        continue;
      }
      const archived = await store.getArchived(ref);
      if (archived) {
        if (!resolved[i]!.runIds.includes(ref)) resolved[i]!.runIds.push(ref);
        continue;
      }
      // 3. An external job id / dedupe key of an earlier run.
      const unfinishedMatches = Array.from(
        new Set(unfinished.filter((r) => refMatchesKeys(ref, runKeys(r))).map((r) => r.id)),
      );
      if (unfinishedMatches.length > 1) {
        errors.push(`${label}: dependency "${ref}" matches several unfinished runs.`);
        continue;
      }
      if (unfinishedMatches.length === 1) {
        if (!resolved[i]!.runIds.includes(unfinishedMatches[0]!)) resolved[i]!.runIds.push(unfinishedMatches[0]!);
        continue;
      }
      const done = completed.find((r) => refMatchesKeys(ref, runKeys(r)));
      if (done) {
        // Already finished: the dependency is satisfied as soon as it is evaluated.
        if (!resolved[i]!.runIds.includes(done.id)) resolved[i]!.runIds.push(done.id);
        continue;
      }
      errors.push(`${label}: unknown dependency "${ref}" (not a run id, a job id in this file, or the id/dedupe key of an earlier run).`);
    }
  }

  // sequential: row i waits for row i-1 (in addition to its own references).
  if (opts.sequential) {
    for (let i = 1; i < batch.length; i++) {
      if (!resolved[i]!.rowDeps.includes(i - 1)) resolved[i]!.rowDeps.push(i - 1);
    }
  }

  // Cycle check over the batch rows plus the dependency closure of the runs they point at.
  // Run → run edges come from persisted intake.dependsOnRunIds; run nodes can never reach a
  // batch row, so a cycle always involves at least one batch row.
  const runDeps = new Map<string, string[]>();
  const runDepsOf = (runId: string): string[] => {
    let deps = runDeps.get(runId);
    if (!deps) {
      const run = byId.get(runId);
      deps = run?.intake?.dependsOnRunIds ?? [];
      runDeps.set(runId, deps);
    }
    return deps;
  };
  type Node = { kind: "row"; index: number } | { kind: "run"; id: string };
  const nodeKey = (n: Node) => (n.kind === "row" ? `r${n.index}` : `u${n.id}`);
  const edgesOf = (n: Node): Node[] =>
    n.kind === "row"
      ? [
          ...resolved[n.index]!.rowDeps.map((j): Node => ({ kind: "row", index: j })),
          ...resolved[n.index]!.runIds.map((id): Node => ({ kind: "run", id })),
        ]
      : runDepsOf(n.id)
          .filter((id) => byId.has(id))
          .map((id): Node => ({ kind: "run", id }));

  const cycleRows = new Set<number>();
  const reachesCycle = new Map<string, boolean>();
  const detect = (n: Node, trail: Set<string>): boolean => {
    const key = nodeKey(n);
    if (trail.has(key)) return true;
    const memo = reachesCycle.get(key);
    if (memo !== undefined) return memo;
    trail.add(key);
    let cyclic = false;
    for (const next of edgesOf(n)) {
      if (detect(next, trail)) cyclic = true;
    }
    trail.delete(key);
    reachesCycle.set(key, cyclic);
    return cyclic;
  };
  for (let i = 0; i < batch.length; i++) {
    if (detect({ kind: "row", index: i }, new Set())) cycleRows.add(i);
  }
  for (const i of cycleRows) {
    const label = batch[i]!.label ?? `job ${i + 1}`;
    errors.push(`${label}: dependency cycle involving this job and/or earlier runs; break the loop before queueing.`);
  }

  if (errors.length > 0) {
    throw new Error(errors.slice(0, 10).join("; ") + (errors.length > 10 ? ` (+${errors.length - 10} more)` : ""));
  }
  return resolved;
}
