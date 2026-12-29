/**
 * Keeps ADE from freezing the machine: agent turns and check commands wait at one gate while memory is short, and test
 * runners get as many workers as fit. It holds work back but never ends any; the hard limit is the systemd drop-in of
 * `scripts/install-memory-limit.sh`. See docs/machine-guard.md.
 */
import { readFile } from "node:fs/promises";
import os from "node:os";

const GIB = 1024 ** 3;
/** New work waits below this share of free memory… */
export const HOLD_SHARE = 0.15;
/** …until this much is free again, so that the gate does not flap. */
export const RESUME_SHARE = 0.22;
/** Percent of the last 10 seconds in which everything stood still for memory. */
const HOLD_STALL = 10;
const RESUME_STALL = 5;
/** With more than this free, work starts without a pause between two starts. */
const PLENTY_SHARE = 0.4;
/** Below this nothing starts, however long it has waited. */
const FLOOR_SHARE = 0.05;
/** A Vitest worker took 1.6–3.2 GB when the machine froze on 2026-12-27. */
const WORKER_BYTES = 2.5 * GIB;
/**
 * Never more, however much is free: several agents run tests side by side, and what is free now is not free a minute later.
 * Six workers were no faster than four on 37 files of TCI_PE, and eleven made tests time out (2026-12-29).
 */
const MOST_WORKERS = 2;
/** The rest is for what else runs. */
const WORKER_BUDGET = 0.6;
/** Vitest 4 reads the first; Vitest 3 and older only the others, and takes all CPUs but one without them. */
const MAX_WORKER_VARS = ["VITEST_MAX_WORKERS", "VITEST_MAX_FORKS", "VITEST_MAX_THREADS"];
/** A project may ask for more than the maximum here, which Vitest 3 refuses to start with. */
const MIN_WORKER_VARS = ["VITEST_MIN_FORKS", "VITEST_MIN_THREADS"];

export interface MachineRoom {
  /** Free memory, 0–1: of the machine or of ADE's own cgroup, whichever is tighter. */
  share: number;
  bytes: number;
  /** PSI "full avg10" of the memory, in percent. */
  stall: number;
}

const readText = (file: string): Promise<string | null> => readFile(file, "utf8").catch(() => null);
const field = (text: string | null, pattern: RegExp): number => Number(text?.match(pattern)?.[1] ?? Number.NaN);

/** Directory of the cgroup this process is in; null without cgroup v2. */
async function cgroupDir(): Promise<string | null> {
  const own = (await readText("/proc/self/cgroup"))?.match(/^0::(\/.+)$/m)?.[1];
  return own ? `/sys/fs/cgroup${own}` : null;
}

/** Null where the system does not tell (not Linux): then nothing is held back. */
export async function readRoom(): Promise<MachineRoom | null> {
  const [meminfo, pressure, dir] = await Promise.all([readText("/proc/meminfo"), readText("/proc/pressure/memory"), cgroupDir()]);
  const total = field(meminfo, /^MemTotal:\s+(\d+)/m) * 1024;
  const available = field(meminfo, /^MemAvailable:\s+(\d+)/m) * 1024;
  if (!(total > 0) || !(available >= 0)) return null;
  const room: MachineRoom = { share: available / total, bytes: available, stall: field(pressure, /^full avg10=([\d.]+)/m) || 0 };
  if (!dir) return room;
  const [max, current, stat] = await Promise.all(["memory.max", "memory.current", "memory.stat"].map((name) => readText(`${dir}/${name}`)));
  const limit = field(max ?? null, /^(\d+)/);
  const used = field(current ?? null, /^(\d+)/);
  if (!(limit > 0) || !(used >= 0)) return room;
  // The file cache counts as used but is given up on demand.
  const cache = (field(stat ?? null, /^inactive_file (\d+)/m) || 0) + (field(stat ?? null, /^active_file (\d+)/m) || 0);
  const left = Math.max(0, limit - Math.max(0, used - cache));
  return { ...room, share: Math.min(room.share, left / limit), bytes: Math.min(room.bytes, left) };
}

/** Processes of this cgroup the kernel has killed for lack of memory so far. */
export async function readOomKills(): Promise<number> {
  const dir = await cgroupDir();
  return dir ? field(await readText(`${dir}/memory.events`), /^oom_kill (\d+)/m) || 0 : 0;
}

export function workersFor(room: MachineRoom | null, cpus = os.cpus().length): number {
  const most = Math.max(1, Math.min(MOST_WORKERS, Math.floor(cpus / 2)));
  return room ? Math.min(most, Math.max(1, Math.floor((room.bytes * WORKER_BUDGET) / WORKER_BYTES))) : most;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

export interface MachineGuardOptions {
  read?: () => Promise<MachineRoom | null>;
  oomKills?: () => Promise<number>;
  /** Told when the gate closes (with the reason) and when it opens (null). */
  onChange?: (reason: string | null) => void;
  pollMs?: number;
  /** Pause between two starts while memory is not plentiful: new work needs time to show what it takes. */
  settleMs?: number;
  /** After so long one waiter goes on if the machine is not struggling: idle agents may hold the memory for good. */
  patienceMs?: number;
}

export class MachineGuard {
  private readonly readKills: () => Promise<number>;
  private reason: string | null = null;
  private readonly onChange: (reason: string | null) => void;
  private readonly read: () => Promise<MachineRoom | null>;
  private readonly pollMs: number;
  private readonly settleMs: number;
  private readonly patienceMs: number;
  private tail: Promise<void> = Promise.resolve();
  private lastStart = Number.NEGATIVE_INFINITY;

  constructor(options: MachineGuardOptions = {}) {
    const read = options.read ?? readRoom;
    this.read = () => read().catch(() => null);
    this.readKills = options.oomKills ?? readOomKills;
    this.onChange = options.onChange ?? (() => {});
    this.pollMs = options.pollMs ?? 5_000;
    this.settleMs = options.settleMs ?? 10_000;
    this.patienceMs = options.patienceMs ?? 15 * 60_000;
  }

  /** Why work is held back now; null while the gate is open. */
  heldBecause(): string | null {
    return this.reason;
  }

  /** Processes the kernel has killed for lack of memory so far. */
  oomKills(): Promise<number> {
    return this.readKills();
  }

  /**
   * Resolves when there is room for one more piece of heavy work, first come, first served. `onWait` gets the reason
   * once if it has to wait. Rejects with "Run canceled." when the signal aborts.
   */
  async enter(signal: AbortSignal, onWait?: (reason: string) => void): Promise<void> {
    const turn = this.tail.then(() => this.waitForRoom(signal, onWait));
    this.tail = turn;
    if (this.reason && !signal.aborted) onWait?.(this.reason);
    let onAbort = () => {};
    const aborted = new Promise<void>((resolve) => {
      onAbort = resolve;
      if (signal.aborted) resolve();
      signal.addEventListener("abort", onAbort, { once: true });
    });
    await Promise.race([turn, aborted]);
    signal.removeEventListener("abort", onAbort);
    if (signal.aborted) throw new Error("Run canceled.");
  }

  /** Limits for test runners started now; never above what the person has set. */
  async env(divideBy = 1): Promise<Record<string, string>> {
    const fitting = Math.max(1, Math.floor(workersFor(await this.read()) / divideBy));
    const own = MAX_WORKER_VARS.map((name) => Number.parseInt(process.env[name] ?? "", 10)).filter((count) => count > 0);
    const most = String(Math.min(fitting, ...own));
    return Object.fromEntries([...MAX_WORKER_VARS.map((name) => [name, most]), ...MIN_WORKER_VARS.map((name) => [name, "1"])]);
  }

  private async waitForRoom(signal: AbortSignal, onWait?: (reason: string) => void): Promise<void> {
    const since = Date.now();
    let told = this.reason !== null;
    while (!signal.aborted) {
      const room = await this.read();
      const wasHeld = this.reason !== null;
      const short = room !== null && (room.share < (wasHeld ? RESUME_SHARE : HOLD_SHARE) || room.stall > (wasHeld ? RESUME_STALL : HOLD_STALL));
      if (room && short) {
        this.setReason(`Máy gần hết RAM (còn ${(room.bytes / GIB).toFixed(1)} GB, ${Math.round(room.share * 100)}%)`);
        if (!told) onWait?.(this.reason!);
        told = true;
        if (Date.now() - since < this.patienceMs || room.stall > RESUME_STALL || room.share < FLOOR_SHARE) {
          await sleep(this.pollMs, signal);
          continue;
        }
      } else {
        this.setReason(null);
        const pause = this.lastStart + this.settleMs - Date.now();
        if (room && room.share < PLENTY_SHARE && pause > 0) {
          await sleep(pause, signal);
          continue;
        }
      }
      if (!signal.aborted) this.lastStart = Date.now();
      return;
    }
    // Whoever is next looks for itself; with nobody left the reason would stay up for good.
    this.setReason(null);
  }

  private setReason(reason: string | null): void {
    const changed = (reason === null) !== (this.reason === null);
    this.reason = reason;
    if (changed) this.onChange(reason);
  }
}
