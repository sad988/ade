/** Runs one check command without a shell and ends everything it started. */
import { spawn } from "node:child_process";
import { access, constants } from "node:fs/promises";
import path from "node:path";

export interface CommandResult {
  ok: boolean;
  output: string;
  /** The program does not exist on this machine. */
  unavailable: boolean;
  durationMs: number;
}

/** Kept from the start and from the end of an output: errors come early, summaries late. */
const KEEP_CHARS = 300_000;

export function runCommand(
  argv: readonly string[],
  options: { cwd: string; timeoutMs: number; signal: AbortSignal },
): Promise<CommandResult> {
  const { cwd, timeoutMs, signal } = options;
  const started = Date.now();
  return new Promise((resolve) => {
    // Its own process group: build tools start servers and workers that outlive a plain kill.
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd,
      detached: process.platform !== "win32",
      env: { ...process.env, CI: "1", NO_COLOR: "1", FORCE_COLOR: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let head = "";
    let tail = "";
    let stopped = "";
    const keep = (chunk: Buffer) => {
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
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();

    const finish = (result: Pick<CommandResult, "ok" | "unavailable">, note = "") => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      const output = [head, tail && "\n…\n", tail, note && `\nerror: ${argv[0]} ${note}`].join("");
      resolve({ ...result, output, durationMs: Date.now() - started });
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
