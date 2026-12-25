/** Reads the output of a failed command: which flow caused it. */
import { createHash } from "node:crypto";
import path from "node:path";

export interface CommandOutput {
  name: string;
  ok: boolean;
  output: string;
}

/** A flow as the output can name it. */
export interface Suspect {
  id: string;
  /** Test selectors of its contract. */
  tests: string[];
  /** True when a path found in the output is one of its files. */
  owns: (file: string) => boolean;
}

export interface Verdict {
  /** Flows of the test run whose tests or files the errors name. */
  failed: string[];
  /** Flows outside the test run whose unfinished files broke it. */
  outside: string[];
}

const ANSI = /\u001b\[[0-9;]*m/g;
const ERROR_LINE = /\berrors?\b|\bfail(ed|ure|ures|s)?\b|\bexception\b|✗|✕|✘|×|❯|●|\bnot ok\b|panicked/i;
/** Passing summaries mention failures too: "Tests run: 7, Failures: 0, Errors: 0". */
const NO_ERROR = /\bfailures?: 0, errors: 0\b(?!.*<<<)|\b0 (errors|failed|failures)\b/i;
const FILE = /(?:[A-Za-z]:)?[\w@.()[\]\-/\\]*[\w)\]]\.[A-Za-z]\w{0,9}/g;

/** The lines of an output that report a problem, without colours. */
export function errorLines(output: string): string[] {
  return output
    .replace(ANSI, "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => ERROR_LINE.test(line) && !NO_ERROR.test(line));
}

/** The same error at another line or after another duration is the same error. */
const normalized = (line: string): string => line.replace(/\d+/g, "#").replace(/\s+/g, " ");

export const baselineOf = (output: string): string[] => [...new Set(errorLines(output).map(normalized))];

/** Tells whether two failures are the same one. */
export const failureKey = (kind: string, lines: readonly string[]): string =>
  createHash("sha256")
    .update(JSON.stringify([kind, [...new Set(lines.map(normalized))].sort()]))
    .digest("hex")
    .slice(0, 16);

/** Errors that were not there before the job. */
export function newErrors(output: string, baseline: readonly string[]): string[] {
  const known = new Set(baseline);
  return errorLines(output).filter((line) => !known.has(normalized(line)));
}

/** `src/a/FooTest.java`, `com.acme.FooTest#bar` and `FooTest` are all found as `FooTest`. */
function testName(selector: string): string {
  const base = path.posix.basename(selector.split(/[#:]/)[0]!.replace(/\\/g, "/"));
  return /\.(java|kt|scala|cs)$/i.test(base) || !/[/.](test|spec)\.|\.\w{1,4}$/.test(base)
    ? base.replace(/\.(java|kt|scala|cs)$/i, "").split(".").at(-1)!
    : base;
}

function mentions(line: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w])${escaped}(?![\\w])`).test(line);
}

/** Who the errors point to. Both lists are empty when the output names nobody. */
export function judge(lines: readonly string[], tested: readonly Suspect[], others: readonly Suspect[]): Verdict {
  const files = [...new Set(lines.flatMap((line) => line.match(FILE) ?? []))].filter((file) => /[/\\]/.test(file));
  const named = (suspect: Suspect): boolean =>
    files.some(suspect.owns) || suspect.tests.some((test) => lines.some((line) => mentions(line, testName(test))));
  return { failed: tested.filter(named).map((s) => s.id), outside: others.filter(named).map((s) => s.id) };
}

/** The part of an output worth reading: the errors, then the end of it. */
export function excerpt(output: string, max = 6000): string {
  const clean = output.replace(ANSI, "").trim();
  if (clean.length <= max) return clean;
  const errors = errorLines(clean).join("\n").slice(0, Math.floor(max / 2));
  return `${errors}\n…\n${clean.slice(-(max - errors.length))}`;
}
