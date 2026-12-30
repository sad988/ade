/**
 * Keeps the code graph of a project in step with its finished jobs. The graph shows the project's own checkout, and the
 * result of a job is a branch, so the graph is updated when that code is in the checkout: at once for a job that worked
 * there, else after the branch was merged. Graphify then reads only the files that were added, changed or deleted.
 */
import { stat } from "node:fs/promises";
import path from "node:path";
import { type AdeRun, isExecutionTarget } from "../../shared/contracts";
import { isWithinRoot } from "../docs-reader";
import type { MachineGuard } from "../machine-guard";
import { GRAPH_FILE, updateGraph } from "../memory-provision";
import type { ExecFn } from "../process-runner";

const GIT_TIMEOUT = 30_000;
/** A result nobody merged for so long is not looked for any more. */
const WATCH_DAYS = 30;
const IN_PROJECT = "in the project";

interface ResultPart {
  /** Folder that holds the project's graph. */
  root: string;
  /** The project's checkout the commit belongs in: its own repository or a submodule. */
  repo: string;
  /** Null for a job that worked in the project's folder itself. */
  commit: string | null;
  runId: string;
}

/** Everything a finished job made, by where in the project it belongs. */
export function resultParts(run: Pick<AdeRun, "id" | "targets" | "delivery" | "memoryContext">): ResultPart[] {
  const known = run.memoryContext?.projectRootPath;
  const parts: ResultPart[] = [];
  if (known && run.targets.some((target) => isExecutionTarget(target) && path.resolve(target.cwd) === path.resolve(known))) {
    parts.push({ root: known, repo: known, commit: null, runId: run.id });
  }
  for (const { repository, commit, commitSha, submodules } of run.delivery ?? []) {
    const repo = repository ?? known;
    if (!repo) continue;
    const root = known && isWithinRoot(known, repo) ? known : repo;
    const sha = commitSha ?? commit;
    if (sha) parts.push({ root, repo, commit: sha, runId: run.id });
    for (const part of submodules ?? []) if (part.commit) parts.push({ root, repo: path.join(repo, part.path), commit: part.commit, runId: run.id });
  }
  return parts;
}

export class GraphRefresh {
  private readonly forEachRun: (visit: (run: AdeRun) => void) => void;
  private readonly exec: ExecFn;
  private readonly guard: MachineGuard | undefined;
  private readonly stopped = new AbortController();
  /**
   * Result part → HEAD it was last looked for in, or IN_PROJECT. Not kept over a restart: the first look then updates
   * each graph once more, which costs little when no file changed.
   */
  private readonly seen = new Map<string, string>();
  private underway: Promise<void> | null = null;
  private again = false;

  constructor(deps: { forEachRun: (visit: (run: AdeRun) => void) => void; exec: ExecFn; guard?: MachineGuard | undefined }) {
    this.forEachRun = deps.forEachRun;
    this.exec = deps.exec;
    this.guard = deps.guard;
  }

  stop(): void {
    this.stopped.abort();
  }

  /** Updates the graph of every project that got the code of a finished job since the last look. Never throws. */
  check(nowMs = Date.now()): Promise<void> {
    if (this.underway) {
      this.again = true;
      return this.underway;
    }
    this.underway = (async () => {
      do {
        this.again = false;
        await this.look(nowMs).catch((error) => console.error("[ADE] Looking for merged results failed:", error));
      } while (this.again && !this.stopped.signal.aborted);
    })().finally(() => {
      this.underway = null;
    });
    return this.underway;
  }

  private async look(nowMs: number): Promise<void> {
    const oldest = nowMs - WATCH_DAYS * 24 * 60 * 60_000;
    const byRoot = new Map<string, ResultPart[]>();
    this.forEachRun((run) => {
      if (run.status !== "completed" || Date.parse(run.updatedAt) < oldest) return;
      for (const part of resultParts(run)) byRoot.set(part.root, [...(byRoot.get(part.root) ?? []), part]);
    });
    for (const [root, parts] of byRoot) {
      const hasGraph = await stat(path.join(root, GRAPH_FILE)).then((entry) => entry.isFile(), () => false);
      // A project without a graph gets a whole one before its next job.
      if (hasGraph && (await this.anyArrived(parts))) await this.update(root);
      if (this.stopped.signal.aborted) return;
    }
  }

  private async anyArrived(parts: readonly ResultPart[]): Promise<boolean> {
    const heads = new Map<string, string>();
    let arrived = false;
    for (const { repo, commit, runId } of parts) {
      const key = `${repo}\n${commit ?? runId}`;
      if (this.seen.get(key) === IN_PROJECT) continue;
      if (commit !== null) {
        const head = heads.get(repo) ?? (await this.git(repo, "rev-parse", "HEAD"));
        heads.set(repo, head);
        if (!head || this.seen.get(key) === head) continue;
        this.seen.set(key, head);
        if (!(await this.contains(repo, head, commit))) continue;
      }
      this.seen.set(key, IN_PROJECT);
      arrived = true;
    }
    return arrived;
  }

  /** Whether merging `commit` would change nothing: it is merged, or its changes are there after a squash or cherry-pick. */
  private async contains(repo: string, head: string, commit: string): Promise<boolean> {
    const merged = (await this.git(repo, "merge-tree", "--write-tree", head, commit)).split("\n")[0];
    return Boolean(merged) && merged === (await this.git(repo, "rev-parse", `${head}^{tree}`));
  }

  /** Empty when git refuses, as it does for a conflict or a commit the repository does not have. */
  private git(repo: string, ...args: string[]): Promise<string> {
    return this.exec("git", args, { cwd: repo, timeoutMs: GIT_TIMEOUT }).then(({ stdout }) => stdout.trim(), () => "");
  }

  private async update(root: string): Promise<void> {
    try {
      await this.guard?.enter(this.stopped.signal);
    } catch {
      return;
    }
    const failure = await updateGraph(root, this.exec);
    if (failure) console.error(`[ADE] Code graph of ${root} not updated: ${failure}`);
    else console.log(`[ADE] Code graph of ${root} updated with the files that changed.`);
  }
}
