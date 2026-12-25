/** Rules of fast mode: its fixed settings, who owns which file, and the prompt text about both. */
import { posix } from "node:path";
import type { RunConfig, WorkspaceTaskPlan } from "../shared/contracts";

export const FAST_MODE = { targetMinutes: 15, taskMinutes: 6, maxTasks: 6, maxDepth: 2 } as const;

export interface TaskDiff {
  diffStat: string;
  diffFiles: string[];
}

/** The settings fast mode fixes; everything else stays as configured. Unchanged when the mode is not `fast`. */
export function applyFastMode(config: RunConfig): RunConfig {
  if (config.speedMode !== "fast") return config;
  return {
    ...config,
    maxDebateRounds: 1,
    planFlow: "classic",
    maxReviewCycles: Math.min(config.maxReviewCycles, 1),
    scalingMode: "auto",
    // A fixed pool is a limit the user chose for this machine.
    maxAutoConcurrency: Math.min(
      (config.scalingMode === "auto" ? config.maxAutoConcurrency : config.maxConcurrentTasks) ?? FAST_MODE.maxTasks,
      FAST_MODE.maxTasks,
    ),
  };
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
const listedFiles = (task: WorkspaceTaskPlan): string[] | undefined => (task.files?.length ? task.files : undefined);

/** Entries of both tasks that can name the same file. */
function overlaps(a: WorkspaceTaskPlan, b: WorkspaceTaskPlan): string[] {
  const absolute = (task: WorkspaceTaskPlan) =>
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
export function tasksConflict(a: WorkspaceTaskPlan, b: WorkspaceTaskPlan): boolean {
  if (listedFiles(a) && listedFiles(b)) return overlaps(a, b).length > 0;
  const [outer, inner] = [toSegments(a.targetCwd), toSegments(b.targetCwd)].sort((x, y) => x.length - y.length);
  return outer.every((segment, i) => segment === inner[i]);
}

// ---------------------------------------------------------------------------
// Plan warnings
// ---------------------------------------------------------------------------

/** Ids of the longest dependency chain, first task first. A dependency that closes a cycle is ignored. */
function longestChain(tasks: readonly WorkspaceTaskPlan[]): string[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const chains = new Map<string, string[]>();
  const chainTo = (task: WorkspaceTaskPlan): string[] => {
    const known = chains.get(task.id);
    if (known) return known;
    chains.set(task.id, []);
    let longest: string[] = [];
    for (const id of task.dependsOn) {
      const dependency = byId.get(id);
      const chain = dependency ? chainTo(dependency) : [];
      if (chain.length > longest.length) longest = chain;
    }
    const result = [...longest, task.id];
    chains.set(task.id, result);
    return result;
  };
  return tasks.map(chainTo).reduce((best, chain) => (chain.length > best.length ? chain : best), []);
}

function dependsOnTask(from: string, to: string, byId: ReadonlyMap<string, WorkspaceTaskPlan>): boolean {
  const seen = new Set<string>();
  const queue = [from];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    if (seen.has(id)) continue;
    seen.add(id);
    const dependencies = byId.get(id)?.dependsOn ?? [];
    if (dependencies.includes(to)) return true;
    queue.push(...dependencies);
  }
  return false;
}

/** Vietnamese warnings for the plan gate: the plan will probably miss the time target. */
export function fastPlanWarnings(tasks: readonly WorkspaceTaskPlan[]): string[] {
  const code = tasks.filter((t) => t.kind !== "formal");
  const warnings: string[] = [];
  if (code.length > FAST_MODE.maxTasks) {
    warnings.push(
      `Kế hoạch có ${code.length} task, nhiều hơn mức ${FAST_MODE.maxTasks} của chế độ nhanh: ${code.map((t) => t.id).join(", ")}.`,
    );
  }
  const chain = longestChain(code);
  if (chain.length > FAST_MODE.maxDepth) {
    warnings.push(`Chuỗi phụ thuộc dài ${chain.length} bậc (nên tối đa ${FAST_MODE.maxDepth}): ${chain.join(" → ")}.`);
  }
  const withoutFiles = code.filter((t) => !listedFiles(t));
  if (withoutFiles.length > 0) {
    warnings.push(`Task không khai báo \`files\` dùng được nên phải chạy một mình: ${withoutFiles.map((t) => t.id).join(", ")}.`);
  }
  const byId = new Map(tasks.map((t) => [t.id, t]));
  code.forEach((a, i) => {
    for (const b of code.slice(i + 1)) {
      const shared = overlaps(a, b);
      if (shared.length === 0 || dependsOnTask(a.id, b.id, byId) || dependsOnTask(b.id, a.id, byId)) continue;
      warnings.push(`Task ${a.id} và ${b.id} cùng sửa ${shared.join(", ")} nên không chạy song song được.`);
    }
  });
  return warnings;
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

const PLANNING_RULES = [
  "- All tasks of a target run in ONE shared worktree, in parallel, each by its own agent. Leave out `useWorktree`, `branchName` and `parts`: ADE chooses the worktree, and parts only cost time.",
  '- Give every task `files`: everything only that task may create, edit or delete, relative to its `targetCwd`. Exact paths, directories ending in `/`, or globs (`*` stays inside one directory level, `**` crosses levels). Example task shape: `{ "id": "task-2", "title": "...", "description": "...", "targetCwd": "/exact/path", "files": ["src/a.ts", "src/feature/", "tests/a*.test.ts"], "acceptanceCriteria": ["..."], "dependsOn": ["task-1"] }` plus the other fields the instructions above require.',
  "- Tasks that can run at the same time must not share any file. Give shared files (package manifests, indexes, registrations, configuration, docs) exactly one owner. Look at the code to find every file that must change; a file without owner will not be changed. Never list the whole workspace.",
  "- Tests belong to the task that owns the tested code.",
  "- When tasks need common types or signatures, make one small first task that writes only those (types plus stubs that compile) and let the others depend on it; a later task may then own the stub files. Put the exact names and signatures in the descriptions.",
  `- Add any other dependency only when the task cannot start without the result, and give the reason in its description. At most ${FAST_MODE.maxDepth} dependency levels.`,
  `- At most ${FAST_MODE.maxTasks} tasks, each about ${FAST_MODE.taskMinutes} minutes for one agent and of similar size. Do not split work that is naturally one small task.`,
  "- Do not add tasks for reviewing, for running the full test suite or for final integration: ADE does one review and one full check of everything at the end.",
  "- If the goal does not fit these limits, plan it completely anyway and say in `summary` how to split it into several jobs. Never drop a requirement to save time.",
];

/** Only with AnTT on. */
const FORMAL_PLANNING_RULE =
  "- ADE adds the task that proves `formalProperties` and lets only the tasks linked by `requirementIds` wait for it. Put in `requirementIds` of each task and property exactly the requirements it is about, so that unrelated tasks can start at once. A task linked to a property needs a test file in its `files` for the property tests; never list the model folder.";

const CRITIC_RULES = [
  "- All tasks of a target run in ONE shared worktree, in parallel. Missing `parts`, `useWorktree` or `branchName` is correct here, not a concern.",
  '- Each task lists what only it may edit, relative to its `targetCwd`: `"files": ["src/a.ts", "src/feature/", "tests/a*.test.ts"]`. Check against the real code that:',
  "  - tasks that can run at the same time never own the same file, also not through a directory or glob;",
  "  - every file that must change (callers, registrations, configuration, tests, docs) is owned by a task that knows about it;",
  "  - a contract task holds only shared types, signatures and stubs, and the signatures are precise enough for the tasks that depend on it;",
  "  - every dependency is really needed; remove those that only make tasks wait;",
  `  - no task is much larger than about ${FAST_MODE.taskMinutes} minutes, and there are at most ${FAST_MODE.maxTasks} tasks and ${FAST_MODE.maxDepth} dependency levels, unless \`summary\` says how to split the job.`,
  "- A problem that would make tasks collide, leave a needed file without owner or miss a requirement is `blocking`. Name the tasks and files and give the exact correction.",
  "- This is the only critique round. Report everything you find now; there is no later round to add to it.",
];

/** Appended to the debate prompts; it overrides the general rules about parts and worktrees. */
export function fastPlanSection(role: "proposer" | "critic" | "synthesizer", formal = false): string {
  return [
    "## Fast Mode",
    `This job should finish in about ${FAST_MODE.targetMinutes} minutes. The rules below OVERRIDE everything above about \`parts\`, \`useWorktree\`, \`branchName\` and worktree isolation.`,
    ...(role === "critic" ? CRITIC_RULES : PLANNING_RULES),
    ...(formal && role !== "critic" ? [FORMAL_PLANNING_RULE] : []),
    ...(role === "synthesizer"
      ? ["- Your plan is executed without another critique: resolve every blocking concern and check that every task has `files` and that they do not overlap."]
      : []),
  ].join("\n");
}

const codeList = (entries: readonly string[]) => entries.map((entry) => `\`${entry}\``).join(", ");

/** Appended to the executor prompt of one task. */
export function fastExecutorSection(task: WorkspaceTaskPlan, others: readonly WorkspaceTaskPlan[]): string {
  const files = listedFiles(task);
  const neighbours = others.filter((t) => t.id !== task.id);
  const lines = [
    "## Fast Mode",
    "These rules override any instruction above about verification and scope.",
  ];
  if (files) {
    lines.push(
      `- Your files, relative to your workspace directory: ${codeList(files)}. Create, edit and delete only these. If another file must change, do not touch it: report the file and exactly what it needs.`,
    );
  } else {
    lines.push(
      "- This task lists no files, so it runs alone in this worktree. Still change only what its description asks for; other tasks own the rest.",
    );
  }
  if (files && neighbours.length > 0) {
    lines.push(
      "- Other agents work in this same worktree, some of them right now:",
      ...neighbours.map((t) => {
        const where = t.targetCwd === task.targetCwd ? "" : ` (in ${t.targetCwd})`;
        return `  - ${t.id} "${t.title}"${where}: ${t.files?.length ? codeList(t.files) : "no files listed"}`;
      }),
    );
  }
  lines.push(
    "- Errors and failing tests in files you do not own may be work in progress: do not fix them or wait for them; mention them only if they block you.",
    "- Use shared types and signatures exactly as they are, unless writing them is your task. If one is wrong, report it.",
    "- Run only the tests of what you changed, plus a type check if the project has one. Never run the full test suite: ADE runs one full check at the end.",
    "- Never run git commands that change state (stash, checkout, restore, reset, clean, add, commit): they would destroy the work of others. Reading (status, diff, log) is fine.",
    "- Keep the code compiling after every edit; others type-check the same files.",
    `- Aim to finish in about ${FAST_MODE.taskMinutes} minutes, but do not leave out a requirement to do so.`,
    "- End with a short report: what changed, what you ran and its result, what is left or needed from others.",
  );
  return lines.join("\n");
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
function ownsPath(task: WorkspaceTaskPlan, path: string): boolean {
  const target = [...toSegments(path), ...(path.endsWith("/") ? ["**"] : [])];
  const cwd = toSegments(task.targetCwd);
  return (task.files ?? []).some((entry) => {
    const pattern = entryPattern(entry);
    return pathsMeet(pattern, target) || cwd.some((_, i) => pathsMeet([...cwd.slice(i), ...pattern], target));
  });
}

/** The shared worktree's diff reduced to the files of one task; unchanged when the task lists none. */
export function ownedDiff(diff: TaskDiff, task: WorkspaceTaskPlan): TaskDiff {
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
export function unownedFiles(diffFiles: readonly string[], tasks: readonly WorkspaceTaskPlan[]): string[] {
  if (tasks.some((task) => !listedFiles(task))) return [];
  const paths = new Set(diffFiles.flatMap(statusPaths));
  return [...paths].filter((path) => !tasks.some((task) => ownsPath(task, path)));
}
