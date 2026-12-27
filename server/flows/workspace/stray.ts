/**
 * Files that no contract owns and that changed while coders worked in a worktree. The worktree is looked at
 * before and after every coder's turn; a change is blamed on a flow only when that flow was the sole coder at work.
 */
import { stat } from "node:fs/promises";
import path from "node:path";
import type { AdeRun } from "../../../shared/contracts";
import type { FlowBoard, StrayWatch } from "../../../shared/flows";
import { isByProduct } from "../../by-products";
import { changedPathsFromStatusZ, type ExecFn, isSecretPath } from "../../continuous-extras";
import { ownerOf } from "../schedule";
import { type FileOwner, unownedFiles } from "./files";

const GIT_TIMEOUT_MS = 60_000;
const GONE = "gone";

/** The part of a run that files are judged against. */
export type StrayRun = Pick<AdeRun, "tasksPlan" | "flows">;

async function stampOf(file: string): Promise<string> {
  const info = await stat(file).catch(() => null);
  return info ? `${info.size}:${info.mtimeMs}` : GONE;
}

/** Stamp of every file git reports as changed in `cwd`; null when git cannot tell. */
export async function snapshotStrays(cwd: string, exec: ExecFn): Promise<Record<string, string> | null> {
  try {
    const [status, top] = await Promise.all([
      exec("git", ["status", "--porcelain", "-z", "--untracked-files=all"], { cwd, timeoutMs: GIT_TIMEOUT_MS }),
      exec("git", ["rev-parse", "--show-toplevel"], { cwd, timeoutMs: GIT_TIMEOUT_MS }),
    ]);
    // Status paths are relative to the repository root, whatever directory git ran in.
    const root = top.stdout.trim();
    const files = [...new Set(changedPathsFromStatusZ(status.stdout))];
    const stamps = await Promise.all(files.map(async (file): Promise<[string, string]> => [file, await stampOf(path.join(root, file))]));
    return Object.fromEntries(stamps);
  } catch {
    return null;
  }
}

export interface StrayLook {
  watch: StrayWatch;
  /** Files new or with a stamp different from the last look. */
  changed: string[];
  /** Coders the changes since the last look may come from. */
  suspects: string[];
}

/**
 * One look at a worktree against the last one. `now` null means git failed: the old stamps stay and both
 * sets of coders are remembered. The first look only sets the baseline.
 */
export function placeStrays(watch: StrayWatch | undefined, now: Record<string, string> | null, coders: readonly string[]): StrayLook {
  if (now === null) {
    return { watch: { files: watch?.files ?? {}, coders: [...new Set([...(watch?.coders ?? []), ...coders])] }, changed: [], suspects: [] };
  }
  if (!watch) return { watch: { files: now, coders: [...coders] }, changed: [], suspects: [] };
  const changed = Object.keys(now).filter((file) => now[file] !== watch.files[file]);
  return { watch: { files: now, coders: [...coders] }, changed, suspects: watch.coders };
}

function ownersOf(run: StrayRun): FileOwner[] {
  const plans = new Map(run.tasksPlan.map((plan) => [plan.id, plan]));
  return (run.flows?.flows ?? []).map((flow) => ownerOf(flow, plans)).filter((owner) => owner.files?.length);
}

/**
 * Records the changed files no owner claims. Only a sole suspect gets them in `strayFiles`; with several
 * coders at work they go to `unplacedStrays`. Returns the files newly recorded.
 */
export function recordStrays(
  board: FlowBoard,
  changed: readonly string[],
  suspects: readonly string[],
  owners: readonly FileOwner[],
  modelDir: string,
): string[] {
  const coders = [...new Set(suspects)];
  if (changed.length === 0 || coders.length === 0) return [];
  const known = new Set([...board.unplacedStrays, ...board.flows.flatMap(({ strayFiles }) => strayFiles)]);
  const fresh = unownedFiles(changed.map((file) => `?? ${file}`), owners).filter(
    (file) => !known.has(file) && !isSecretPath(file) && !isByProduct(file, true, modelDir),
  );
  if (fresh.length === 0) return [];
  if (coders.length > 1) {
    board.unplacedStrays = [...board.unplacedStrays, ...fresh];
    return fresh;
  }
  const flow = board.flows.find(({ id }) => id === coders[0]);
  if (!flow) return [];
  flow.strayFiles = [...flow.strayFiles, ...fresh];
  return fresh;
}

export interface StrayHost {
  exec: ExecFn;
  /** Changes the stored run; a stopped engine writes nothing. */
  mutate: (fn: (run: StrayRun) => void) => void;
  /** Directory of the AnTT models, relative to the worktree. */
  modelDir: () => string;
  log: (level: "info" | "warn", message: string) => void;
}

/** Looks at each worktree before and after every coder's turn, one look at a time per worktree. */
export class StrayTracker {
  /** Flows whose coder is at work, by cwd. */
  private readonly coding = new Map<string, Set<string>>();
  private readonly queues = new Map<string, Promise<void>>();

  constructor(private readonly host: StrayHost) {}

  /** Runs one coder's turn in `cwd`; the looks before and after it happen even when the turn fails. */
  async turn<T>(cwd: string, flowId: string, work: () => Promise<T>): Promise<T> {
    const coders = this.codersOf(cwd);
    coders.add(flowId);
    try {
      await this.look(cwd);
      return await work();
    } finally {
      coders.delete(flowId);
      await this.look(cwd);
    }
  }

  private codersOf(cwd: string): Set<string> {
    let coders = this.coding.get(cwd);
    if (!coders) {
      coders = new Set();
      this.coding.set(cwd, coders);
    }
    return coders;
  }

  private look(cwd: string): Promise<void> {
    const next = (this.queues.get(cwd) ?? Promise.resolve()).then(() => this.lookNow(cwd));
    this.queues.set(cwd, next.catch(() => undefined));
    return next;
  }

  private async lookNow(cwd: string): Promise<void> {
    const coders = [...this.codersOf(cwd)];
    const now = await snapshotStrays(cwd, this.host.exec);
    this.host.mutate((run) => {
      const board = run.flows;
      if (!board || (now === null && !board.strayWatch[cwd])) return;
      const { watch, changed, suspects } = placeStrays(board.strayWatch[cwd], now, coders);
      board.strayWatch[cwd] = watch;
      const fresh = recordStrays(board, changed, suspects, ownersOf(run), this.host.modelDir());
      if (fresh.length === 0) return;
      const list = `${fresh.slice(0, 5).join(", ")}${fresh.length > 5 ? "…" : ""}`;
      this.host.log(
        "warn",
        suspects.length === 1
          ? `${suspects[0]}: code chạm ${fresh.length} file ngoài mọi contract: ${list}`
          : `${fresh.length} file ngoài mọi contract, nhiều luồng cùng code nên chưa rõ của luồng nào: ${list}`,
      );
    });
  }
}
