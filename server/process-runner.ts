import { execFile } from "node:child_process";
import path from "node:path";
import type { AnttOutcome } from "../shared/formal";

/** Runs a program and rejects when it fails; tests put a fake in its place. */
export type ExecFn = (
  cmd: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number },
) => Promise<{ stdout: string; stderr: string }>;

/** Output kept from one spawned process (each stream, after the run). */
export const MAX_CAPTURE_CHARS = 200_000;
/** Hard cap on bytes buffered per stream before the child is killed. */
const MAX_BUFFER_BYTES = 8 * 1024 * 1024;

export interface ProcessResult {
  outcome: AnttOutcome;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
}

/** Programs never run through the shared argv runner's callers (conformance, gates). */
export const DANGEROUS_ARGV = [/^rm$/, /^dd$/, /^mkfs/, /^sudo$/, /^shutdown$/, /^reboot$/, /^git$/];

/** Map an exit status to an outcome (0 accepted, 1 refused, 2 wrong call, 3 limit). */
export function outcomeForExit(code: number | null): AnttOutcome {
  if (code === 0) return "accepted";
  if (code === 1) return "refused";
  if (code === 2) return "usage";
  if (code === 3) return "limit";
  return "refused";
}

/** Run a program without a shell, with a timeout, abort signal and bounded output. */
export function runProcess(
  file: string,
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
): Promise<ProcessResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        timeout: opts.timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: MAX_BUFFER_BYTES,
        ...(opts.signal ? { signal: opts.signal } : {}),
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const durationMs = Date.now() - started;
        const out = String(stdout ?? "").slice(0, MAX_CAPTURE_CHARS);
        const err = String(stderr ?? "").slice(0, MAX_CAPTURE_CHARS);
        if (!error) {
          resolve({ outcome: "accepted", exitCode: 0, stdout: out, stderr: err, durationMs });
          return;
        }
        const e = error as NodeJS.ErrnoException & { killed?: boolean; code?: unknown; signal?: string | null };
        if (e.code === "ENOENT" || e.code === "EACCES") {
          resolve({
            outcome: "unavailable",
            exitCode: null,
            stdout: out,
            stderr: `${file}: ${e.code === "ENOENT" ? "not found" : "not executable"}. ${err}`.trim(),
            durationMs,
          });
          return;
        }
        if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          resolve({
            outcome: "limit",
            exitCode: null,
            stdout: out,
            stderr: `${err}\n${file} produced more than ${MAX_BUFFER_BYTES} bytes on one stream; the command was stopped.`.trim(),
            durationMs,
          });
          return;
        }
        if (e.killed || e.signal === "SIGKILL" || e.name === "AbortError") {
          resolve({
            outcome: "timeout",
            exitCode: null,
            stdout: out,
            stderr: `${err}\n${file} stopped after ${Math.round(durationMs / 1000)}s (timeout or cancel).`.trim(),
            durationMs,
          });
          return;
        }
        const exitCode = typeof e.code === "number" ? e.code : null;
        resolve({ outcome: outcomeForExit(exitCode), exitCode, stdout: out, stderr: err, durationMs });
      },
    );
  });
}

/** argv[0] basename, lowercased ("/usr/bin/Sudo" → "sudo"). */
export function argvExe(argv: readonly string[]): string {
  return path.basename(argv[0] ?? "").toLowerCase();
}
