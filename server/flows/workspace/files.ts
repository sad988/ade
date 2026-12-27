/** Which files a flow owns, and which flows may not be coded at the same time. */
import path, { posix } from "node:path";
import type { WorkspaceTaskPlan } from "../../../shared/contracts";

/** What ownership needs to know: file patterns relative to a directory. */
export type FileOwner = Pick<WorkspaceTaskPlan, "targetCwd" | "files">;

export interface TaskDiff {
  diffStat: string;
  diffFiles: string[];
}

// ---------------------------------------------------------------------------
// File patterns
// ---------------------------------------------------------------------------

/** Only `*`, `**` and `?` are wildcards: `[id]` is a normal directory name in many web projects. */
const WILDCARD = /[*?]/;

const toPosix = (path: string) => path.replace(/\\/g, "/");
const toSegments = (path: string) => toPosix(path).split("/").filter((s) => s !== "" && s !== ".");

function expandBraces(entry: string): string[] {
  const group = /\{([^{}]*,[^{}]*)\}/.exec(entry);
  if (!group) return [entry];
  const before = entry.slice(0, group.index);
  const after = entry.slice(group.index + group[0].length);
  return group[1].split(",").flatMap((choice) => expandBraces(before + choice.trim() + after));
}

/**
 * More than one plain path or simple glob: remarks (`a.ts (new)`), lists, line numbers, and the glob
 * forms not understood here (`[a-m]*`, `@(a|b)`, `{1..3}`). Reading them literally would hide an overlap.
 */
const UNCLEAR = /[\s`"',{}]|:\d|[@+?*!]\(|\[[!^]|\[[^\]/]-[^\]/]\]|\[[^\]/]*\][^/]*[*?]|[*?][^/]*\[/;

/** One clean entry, or null when it reaches outside `cwd` or covers all of it. */
function cleanEntry(entry: string, cwd: string): string | null {
  // `!x` excludes and `a*/../b` depends on what matches: neither says what is owned.
  if (UNCLEAR.test(entry) || /^[!~]/.test(entry) || (WILDCARD.test(entry) && entry.split("/").includes(".."))) return null;
  let path = posix.normalize(entry);
  if (/^([a-z]:)?\//i.test(path)) {
    if (!path.startsWith(`${cwd}/`)) return null;
    path = path.slice(cwd.length + 1);
  }
  const segments = toSegments(path);
  return segments[0] === ".." || segments.every((s) => /^\*+$/.test(s)) ? null : path;
}

/** `files` of one task as the plan sent it: clean paths relative to `targetCwd`. Undefined when unusable. */
export function normalizeTaskFiles(raw: unknown, targetCwd: string): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cwd = posix.normalize(toPosix(targetCwd)).replace(/\/+$/, "");
  const files = new Set<string>();
  for (const item of raw) {
    // Dropping a bad entry would leave a file without owner, so the whole list goes.
    if (typeof item !== "string") return undefined;
    if (!item.trim()) continue;
    for (const entry of expandBraces(toPosix(item.trim()))) {
      const path = cleanEntry(entry, cwd);
      if (path === null) return undefined;
      files.add(path);
    }
  }
  return files.size > 0 ? [...files] : undefined;
}

/** True when some sequence matches both patterns; `star` stands for any number of items. */
function patternsMeet(a: readonly string[], b: readonly string[], star: string, meets: (x: string, y: string) => boolean): boolean {
  // `next[j]`: the rest of `a` after item i and the rest of `b` from j on can match the same thing.
  let next: boolean[] = [];
  for (let i = a.length; i >= 0; i--) {
    const row: boolean[] = [];
    for (let j = b.length; j >= 0; j--) {
      if (i === a.length && j === b.length) row[j] = true;
      else if (a[i] === star || b[j] === star) row[j] = (i < a.length && next[j]) || (j < b.length && row[j + 1]);
      else row[j] = i < a.length && j < b.length && meets(a[i], b[j]) && next[j + 1];
    }
    next = row;
  }
  return next[0];
}

const segmentsMeet = (a: string, b: string): boolean =>
  a === b ||
  ((WILDCARD.test(a) || WILDCARD.test(b)) &&
    patternsMeet([...a], [...b], "*", (x, y) => x === y || x === "?" || y === "?"));

/** A path without wildcards may be a directory, whatever its name: it covers what is listed below it. */
const isParent = (path: readonly string[], other: readonly string[]): boolean =>
  path.length <= other.length && path.every((segment, i) => segment === other[i] && !WILDCARD.test(segment));

const pathsMeet = (a: readonly string[], b: readonly string[]): boolean =>
  isParent(a, b) || isParent(b, a) || patternsMeet(a, b, "**", segmentsMeet);

/**
 * `dir/` and a bare `dir` match everything below. A name with an extension counts as a file here,
 * or a glob for `.ts` files would conflict with every `src/x.css`.
 */
function entryPattern(entry: string): string[] {
  const mayBeDirectory = entry.endsWith("/") || (!WILDCARD.test(entry) && !/[^/]\.[a-z]\w*$/i.test(entry));
  return [...toSegments(entry), ...(mayBeDirectory ? ["**"] : [])];
}

/** The files a task lists; undefined when it lists none. */
const listedFiles = (task: FileOwner): string[] | undefined => (task.files?.length ? task.files : undefined);

/** Entries of both that can name the same file. */
export function sharedFiles(a: FileOwner, b: FileOwner): string[] {
  const absolute = (task: FileOwner) =>
    (task.files ?? []).map((entry) => ({
      entry,
      // `App.ts` and `app.ts` are one file on some disks.
      pattern: [...toSegments(task.targetCwd), ...entryPattern(entry)].map((segment) => segment.toLowerCase()),
    }));
  const right = absolute(b);
  return absolute(a).flatMap((x) =>
    right
      .filter((y) => pathsMeet(x.pattern, y.pattern))
      .map((y) => (x.entry === y.entry ? x.entry : `${x.entry} ↔ ${y.entry}`)),
  );
}

/** True when both tasks may edit the same file, so they must not run at the same time. */
export function tasksConflict(a: FileOwner, b: FileOwner): boolean {
  if (listedFiles(a) && listedFiles(b)) return sharedFiles(a, b).length > 0;
  const [outer, inner] = [toSegments(a.targetCwd), toSegments(b.targetCwd)].sort((x, y) => x.length - y.length);
  return outer.every((segment, i) => segment === inner[i]);
}

// ---------------------------------------------------------------------------
// Diff of one task
// ---------------------------------------------------------------------------

/** Undo git's C-style quoting of paths with spaces or non-ASCII bytes. */
function unquote(path: string): string {
  if (!/^".*"$/.test(path)) return path;
  const escapes: Record<string, string> = { n: "\n", t: "\t", r: "\r" };
  const bytes = [...path.slice(1, -1).matchAll(/\\([0-7]{3})|\\(.)|[^\\]+/g)].map(([text, octal, escaped]) =>
    octal ? Buffer.from([parseInt(octal, 8)]) : Buffer.from(escaped ? (escapes[escaped] ?? escaped) : text),
  );
  return Buffer.concat(bytes).toString("utf8");
}

/** Paths of a `git status --short` line: two for a rename or copy. A trimmed line may have lost its first column. */
function statusPaths(line: string): string[] {
  const match = /^\s*([A-Z?!]{1,2})\s+(.+?)\s*$/.exec(line);
  if (!match) return [];
  const paths = /[RC]/.test(match[1]) ? match[2].split(" -> ") : [match[2]];
  return paths.map((path) => unquote(path).replace(/^(\.\.\/)+/, ""));
}

/**
 * Status paths are relative to the directory git ran in and stat paths to the repository root; neither
 * directory is known here. Both are assumed to be `targetCwd` or a parent of it, so an entry matches as
 * written or behind any trailing part of `targetCwd`. In doubt this matches too much: an extra file in a
 * review is harmless, a hidden one is not. `dir/` (untracked) matches when it can contain an owned file.
 */
function ownsPath(task: FileOwner, path: string): boolean {
  const target = [...toSegments(path), ...(path.endsWith("/") ? ["**"] : [])];
  const cwd = toSegments(task.targetCwd);
  return (task.files ?? []).some((entry) => {
    const pattern = entryPattern(entry);
    return pathsMeet(pattern, target) || cwd.some((_, i) => pathsMeet([...cwd.slice(i), ...pattern], target));
  });
}

/** The shared worktree's diff reduced to the files of one task; unchanged when the task lists none. */
export function ownedDiff(diff: TaskDiff, task: FileOwner): TaskDiff {
  if (!listedFiles(task)) return diff;
  const diffFiles = diff.diffFiles.filter((line) => statusPaths(line).some((path) => ownsPath(task, path)));
  const ownedPaths = diffFiles.flatMap(statusPaths);
  const stat = diff.diffStat
    .split("Changed/untracked:\n")[0]
    .split("\n")
    .filter((line) => {
      // The total line has no `|` and would be wrong for a part of the diff.
      const name = /^\s*(.+?)\s+\|\s/.exec(line)?.[1];
      if (!name) return false;
      // Git shortens long paths to `.../end/of/path`; the status lines have them in full.
      if (name.startsWith("...")) {
        const end = name.slice(3);
        return ownedPaths.some((path) => `/${path}`.endsWith(end) || end.endsWith(`/${path}`));
      }
      return ownsPath(task, unquote(name));
    });
  const diffStat = [stat.join("\n").trim(), diffFiles.length > 0 ? `Changed/untracked:\n${diffFiles.join("\n")}` : ""]
    .filter(Boolean)
    .join("\n\n");
  return { diffStat, diffFiles };
}

/** Changed files no task owns. None when a task lists no files: any of them may be its work. */
export function unownedFiles(diffFiles: readonly string[], tasks: readonly FileOwner[]): string[] {
  if (tasks.some((task) => !listedFiles(task))) return [];
  const paths = new Set(diffFiles.flatMap(statusPaths));
  return [...paths].filter((path) => !tasks.some((task) => ownsPath(task, path)));
}

const CLASS_SELECTOR = /^(\w+\.)*[A-Z]\w*(\$\w+)*$/;
const CLASS_FILE_EXTENSIONS = [".java", ".kt", ".scala", ".cs"];

/** Paths a selector may name: the file itself, or a class in the languages above (`com.acme.FooTest`). */
function selectorPaths(selector: string): string[] {
  const head = selector.split(/[#:]/, 1)[0];
  if (head.includes("/") || !CLASS_SELECTOR.test(head)) return [head];
  const file = head.replace(/\$\w+/g, "").split(".").join("/");
  return CLASS_FILE_EXTENSIONS.map((extension) => file + extension);
}

/**
 * Selectors of files git already tracked that these `git status --short` lines show as changed, with the
 * paths of those lines (both names of a rename). A new file ("??", or "A" in the first column such as "AM"
 * and "AD") is the flow's own work; a modified one may be weakened to pass.
 */
export function modifiedSelectors(statusLines: readonly string[], selectors: readonly string[]): { selector: string; files: string[] }[] {
  const tracked = statusLines.filter((line) => {
    const code = line.trimStart().slice(0, 2);
    return !code.includes("?") && !code.startsWith("A") && /[MDRTC]/.test(code);
  });
  return selectors.flatMap((selector) => {
    const paths = selectorPaths(selector);
    const matches = (path: string) => paths.some((target) => path === target || path.endsWith(`/${target}`));
    const files = tracked.flatMap((line) => {
      const lineFiles = statusPaths(line);
      return lineFiles.some(matches) ? lineFiles : [];
    });
    return files.length > 0 ? [{ selector, files: [...new Set(files)] }] : [];
  });
}

// ---------------------------------------------------------------------------
// Weakening a test that already existed
// ---------------------------------------------------------------------------

/** An assertion in the common JS/Python test spellings; `-`/`+` lines only, never context. */
const ASSERTION =
  /expect\s*\(|\bassert\w*\s*\(|\.(toBe|toEqual|toStrictEqual|toThrow\w*|toMatch\w*|toContain|toHaveBeen\w*|toBeTruthy|toBeFalsy|toBeNull|toBeUndefined|toBeGreaterThan\w*|toBeLessThan\w*|toHaveLength|toMatchObject|toBeCloseTo|toInclude|toContainEqual)\s*\(/;
const TEST_CASE = /\b(?:it|test|describe|suite)\s*\(\s*['"`]/;
/** A test skipped where it stands: a call or decorator that starts a line, after indentation. */
const SKIP_CALL =
  /^\s*(?:(?:it|test|describe|suite|t|ctx|context|this|pytest)(?:\.\w+)*\.(?:skip|skipIf|runIf|only|todo)\b|x(?:it|test|describe)\s*\(|self\.skipTest\s*\(|@pytest\.mark\.skip\w*|@unittest\.skip\w*|@(?:Disabled|Ignore)\b)/;
/** The name string is matched first, so `it("says skip: true", …)` does not count; the options come before the callback. */
const SKIP_OPTION_CALL = /^\s*(?:it|test|describe|suite)\s*\(\s*(['"`])(?:\\.|(?!\1).)*\1\s*,((?:(?!=>|\bfunction\b).)*)/;
const SKIP_OPTION = /\bskip\s*:\s*true\b/;

function skipsTest(text: string): boolean {
  if (SKIP_CALL.test(text)) return true;
  const options = SKIP_OPTION_CALL.exec(text);
  return options !== null && SKIP_OPTION.test(options[2]);
}

/**
 * Net loss of assertions and test cases in a unified diff: how many more `-` lines carry them
 * than `+` lines do. Positive means the edit removed checks; zero or less means it kept or added.
 * A rewrite that moves or rewords assertions nets out, while deleting a case or loosening an
 * expectation shows up. Filler assertions can still fool it — the count is a signal, not proof.
 * `cases` is the larger of the net removed cases and the net added skips, floored at 0. A skip is a call
 * or decorator that starts a line (`it.skip`, `xit(`, `{ skip: true }` among the options, `@pytest.mark.skip`,
 * `self.skipTest(`). Skips inside a body (`if (x) this.skip()`, `return t.skip()`) are not seen, and turning
 * a test into a comment is not counted here.
 */
export function weakeningLoss(diff: string): { assertions: number; cases: number } {
  let assertions = 0;
  let caseLoss = 0;
  let skipGain = 0;
  for (const line of diff.split("\n")) {
    const sign = line.startsWith("---") || line.startsWith("+++") ? 0 : line.startsWith("-") ? -1 : line.startsWith("+") ? 1 : 0;
    if (sign === 0) continue;
    const text = line.slice(1);
    if (ASSERTION.test(text)) assertions -= sign;
    if (TEST_CASE.test(text)) caseLoss -= sign;
    if (skipsTest(text)) skipGain += sign;
  }
  return { assertions: Math.max(0, assertions), cases: Math.max(0, caseLoss, skipGain) };
}

/** Exact, unlike `ownsPath`: decides what is committed or put aside. `file` is absolute, `cwd` replaces `targetCwd`. */
export function ownsFile(owner: FileOwner, cwd: string, file: string): boolean {
  const relative = toSegments(path.relative(cwd, file));
  if (relative[0] === "..") return false;
  return (owner.files ?? []).some((entry) => {
    const pattern = entryPattern(entry);
    return isParent(pattern, relative) || patternsMeet(pattern, relative, "**", segmentsMeet);
  });
}

/** Directory of a file pattern that exists without knowing what it matches. */
export function patternDirectory(entry: string): string {
  const segments = toSegments(entry);
  const wild = segments.findIndex((segment) => WILDCARD.test(segment));
  return (wild === -1 ? segments : segments.slice(0, wild)).join("/");
}
