import { execFile, spawn } from "node:child_process";
import path from "node:path";
import type { AnttOutcome } from "../shared/formal";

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

export interface CaptureResult {
  /** True only when the process exited 0 without timeout, abort, truncation or spawn failure. */
  ok: boolean;
  exitCode: number | null;
  /** Full stdout, up to `maxBytes` (a larger stream sets `truncated` and fails `ok`). */
  stdout: string;
  stderr: string;
  truncated: boolean;
  /** Set when the process could not be spawned at all (e.g. ENOENT). */
  spawnError?: string;
  durationMs: number;
}

/**
 * Run a program without a shell and stream stdout into memory up to `maxBytes` — for callers
 * (fingerprinting) that must see the FULL output: anything over the cap kills the child and
 * reports `truncated`/`ok:false` instead of silently hashing a prefix.
 */
export function runProcessCapture(
  file: string,
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal; maxBytes?: number },
): Promise<CaptureResult> {
  const started = Date.now();
  const maxBytes = opts.maxBytes ?? MAX_BUFFER_BYTES;
  return new Promise((resolve) => {
    const child = spawn(file, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    let outBytes = 0;
    let stderr = "";
    let truncated = false;
    let failure: "timeout" | "aborted" | "truncated" | null = null;
    let settled = false;

    const done = (r: CaptureResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve(r);
    };
    const timer = setTimeout(() => {
      failure = "timeout";
      child.kill("SIGKILL");
    }, opts.timeoutMs);
    const onAbort = () => {
      failure = "aborted";
      child.kill("SIGKILL");
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (d: Buffer) => {
      if (failure === "truncated") return;
      outBytes += d.length;
      if (outBytes > maxBytes) {
        failure = "truncated";
        truncated = true;
        child.kill("SIGKILL");
        return;
      }
      outChunks.push(d);
    });
    child.stderr.on("data", (d: Buffer) => {
      if (stderr.length < MAX_CAPTURE_CHARS) stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      done({
        ok: false,
        exitCode: null,
        stdout: "",
        stderr: `${file}: ${err.message}`,
        truncated,
        spawnError: err.message,
        durationMs: Date.now() - started,
      });
    });
    child.on("close", (code) => {
      const durationMs = Date.now() - started;
      const note = failure ? `\n${file} ${failure === "truncated" ? `produced more than ${maxBytes} bytes` : `stopped (${failure})`}.` : "";
      done({
        ok: code === 0 && failure === null,
        exitCode: typeof code === "number" ? code : null,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: `${stderr}${note}`.trim(),
        truncated,
        durationMs,
      });
    });
  });
}

/** argv[0] basename, lowercased ("/usr/bin/Sudo" → "sudo"). */
export function argvExe(argv: readonly string[]): string {
  return path.basename(argv[0] ?? "").toLowerCase();
}
