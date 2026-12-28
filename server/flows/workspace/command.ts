/** Runs one check command without a shell and ends everything it started. */
import { spawn } from "node:child_process";
import { access, constants, readdir, readFile } from "node:fs/promises";
import path from "node:path";

export interface CommandResult {
  ok: boolean;
  output: string;
  /** The program does not exist on this machine. */
  unavailable: boolean;
  /** Stopped because it neither wrote anything nor used the processor: it hung. */
  stalled?: boolean;
  durationMs: number;
}

export interface CommandOptions {
  cwd: string;
  timeoutMs: number;
  signal: AbortSignal;
  /** Added to the environment of the command. */
  env?: Record<string, string>;
  /** Stop after so long without output and without CPU use. */
  stallMs?: number;
  /** Called once each time the command has been quiet for `quietMs`. */
  onQuiet?: (quietMs: number) => void;
  quietMs?: number;
  /** How often to look. */
  watchMs?: number;
}

const DEFAULT_STALL_MS = 15 * 60_000;
const DEFAULT_QUIET_MS = 5 * 60_000;
const DEFAULT_WATCH_MS = 15_000;
/** An idle Java or Node process still uses a little; real work uses far more. */
const IDLE_CPU_SHARE = 0.03;
/** Linux counts processor time in hundredths of a second. */
const TICKS_PER_MS = 0.1;

/** Processor time of every process in the session of `leader`, by process; null where the system does not tell. */
async function cpuTicks(leader: number): Promise<Map<string, number> | null> {
  if (process.platform !== "linux") return null;
  const names = await readdir("/proc").catch(() => null);
  if (!names) return null;
  const ticks = new Map<string, number>();
  await Promise.all(
    names.filter((name) => /^\d+$/.test(name)).map(async (pid) => {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
      // The name of the program is in brackets and may hold spaces.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (Number(fields[3]) === leader) ticks.set(pid, Number(fields[11]) + Number(fields[12]));
    }),
  );
  return ticks;
}

/** Calls `onStall` when neither output nor processor time shows any work. Returns how to end it. */
function watch(leader: number, lastOutput: () => number, options: Pick<CommandOptions, "stallMs" | "quietMs" | "watchMs" | "onQuiet">, onStall: (quietMs: number) => void): () => void {
  const { stallMs = DEFAULT_STALL_MS, quietMs = DEFAULT_QUIET_MS, watchMs = DEFAULT_WATCH_MS, onQuiet } = options;
  let busyAt = Date.now();
  let told = false;
  let ended = false;
  let before: { at: number; ticks: Map<string, number> } | null = null;
  let timer: NodeJS.Timeout;
  const look = async () => {
    const ticks = await cpuTicks(leader);
    if (ended) return;
    const now = Date.now();
    let used = 0;
    if (ticks && before) for (const [pid, count] of ticks) used += Math.max(0, count - (before.ticks.get(pid) ?? 0));
    // Without numbers nobody can tell a hung command from a silent one.
    const busy = !ticks || !before || used > (now - before.at) * TICKS_PER_MS * IDLE_CPU_SHARE;
    if (ticks) before = { at: now, ticks };
    if (busy) busyAt = now;
    const quiet = now - Math.max(busyAt, lastOutput());
    if (quiet < quietMs) told = false;
    else if (!told) {
      told = true;
      onQuiet?.(quiet);
    }
    if (quiet >= stallMs) return onStall(quiet);
    timer = setTimeout(look, watchMs);
  };
  timer = setTimeout(look, 0);
  return () => {
    ended = true;
    clearTimeout(timer);
  };
}

/** Kept from the start and from the end of an output: errors come early, summaries late. */
const KEEP_CHARS = 300_000;

export function runCommand(
  argv: readonly string[],
  options: CommandOptions,
): Promise<CommandResult> {
  const { cwd, timeoutMs, signal } = options;
  const started = Date.now();
  return new Promise((resolve) => {
    // Its own process group: build tools start servers and workers that outlive a plain kill.
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd,
      detached: process.platform !== "win32",
      env: { ...process.env, ...options.env, CI: "1", NO_COLOR: "1", FORCE_COLOR: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let head = "";
    let tail = "";
    let stopped = "";
    let stalled = false;
    let lastOutput = started;
    const keep = (chunk: Buffer) => {
      lastOutput = Date.now();
      const text = chunk.toString("utf8");
      if (head.length < KEEP_CHARS) head += text;
      else tail = (tail + text).slice(-KEEP_CHARS);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);

    const kill = (reason: string) => {
      stopped ||= reason;
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // It ended by itself in the meantime.
      }
    };
    const timer = setTimeout(() => kill(`stopped after ${Math.round(timeoutMs / 60_000)} minutes`), timeoutMs);
    const onAbort = () => kill("canceled");
    const endWatch = child.pid
      ? watch(child.pid, () => lastOutput, options, (quiet) => {
          stalled = true;
          kill(`hung: no output and no CPU use for ${Math.round(quiet / 60_000)} minutes, so ADE stopped it`);
        })
      : () => {};
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();

    const finish = (result: Pick<CommandResult, "ok" | "unavailable">, note = "") => {
      clearTimeout(timer);
      endWatch();
      signal.removeEventListener("abort", onAbort);
      const output = [head, tail && "\n…\n", tail, note && `\nerror: ${argv[0]} ${note}`].join("");
      resolve({ ...result, output, ...(stalled ? { stalled } : {}), durationMs: Date.now() - started });
    };
    child.on("error", (error: NodeJS.ErrnoException) => finish({ ok: false, unavailable: error.code === "ENOENT" || error.code === "EACCES" }, error.message));
    child.on("close", (code) => finish({ ok: code === 0 && !stopped, unavailable: false }, stopped));
  });
}

/** True when `program` can be started from `cwd`. */
export async function programExists(program: string, cwd: string): Promise<boolean> {
  const candidates = /[/\\]/.test(program)
    ? [path.resolve(cwd, program)]
    : (process.env.PATH ?? "").split(path.delimiter).filter(Boolean).map((directory) => path.join(directory, program));
  for (const candidate of candidates) {
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) return true;
  }
  return false;
}
