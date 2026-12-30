/**
 * What an agent of a job may delete although the safety guard blocks recursive deletes: caches and
 * build output, surplus documents, and the worktrees of finished jobs. Anything that cannot be read
 * with certainty (variables, globs, substitutions, pipes) stays blocked.
 */
import { realpathSync } from "node:fs";
import path from "node:path";
import type { AdeRun } from "../../shared/contracts";
import { isWithinRoot } from "../docs-reader";
import { DESTRUCTIVE_COMMAND_PATTERNS } from "../gates/quality-gates";

const CACHE_NAMES = new Set([
  "node_modules", "dist", "build", "out", "target", "coverage", "tmp", "temp", ".tmp", ".cache", ".next", ".nuxt", ".output",
  ".turbo", ".vite", ".vitest", ".parcel-cache", ".gradle", ".pytest_cache", ".mypy_cache", ".ruff_cache", "__pycache__",
  ".nyc_output", "test-results", "playwright-report", "surefire-reports", "failsafe-reports",
]);
const DOCUMENT_FOLDERS = new Set(["docs", "doc", "documentation", "notes", ".artifacts"]);
const DOCUMENT_FILE = /\.(md|mdx|txt|html?|pdf|docx?|adoc|rst|log)$/i;
/** Expansion, substitution, redirection, pipes, globs, escapes: the target is not what it looks like. */
const UNCLEAR = /[$`(){}*?[\]~\\<>|!#]|(^|[^&])&([^&]|$)/;

export interface CleanupScope {
  /** Directory the command starts in. */
  cwd: string;
  /** Worktrees made for the agent's own job. */
  ownTrees: readonly string[];
  /** Worktrees of finished jobs whose result is committed. */
  finishedTrees: readonly string[];
}

const isDestructive = (command: string): boolean => DESTRUCTIVE_COMMAND_PATTERNS.some((pattern) => pattern.test(command));

/** Words of a simple command; quotes only around whole words. Null when it is not simple. */
function wordsOf(segment: string): string[] | null {
  const words = segment.match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? [];
  return words.join(" ").replace(/\s+/g, " ") === segment.trim().replace(/\s+/g, " ") ? words.map((word) => word.replace(/^(["'])(.*)\1$/, "$2")) : null;
}

/** The place itself, with links in the folders above it followed. */
function realPlace(target: string): string {
  let parent = path.dirname(target);
  const rest = [path.basename(target)];
  for (;;) {
    try {
      return path.join(realpathSync(parent), ...rest);
    } catch {
      const above = path.dirname(parent);
      if (above === parent) return target;
      rest.unshift(path.basename(parent));
      parent = above;
    }
  }
}

function mayDelete(target: string, scope: CleanupScope): boolean {
  const place = realPlace(target);
  if (scope.finishedTrees.some((tree) => realPlace(path.resolve(tree)) === place)) return true;
  return scope.ownTrees.some((tree) => {
    const root = realPlace(path.resolve(tree));
    if (place === root || !isWithinRoot(place, root)) return false;
    const names = path.relative(root, place).split(path.sep);
    if (names.includes(".git")) return false;
    return names.some((name) => CACHE_NAMES.has(name)) || DOCUMENT_FILE.test(place) || names.some((name) => DOCUMENT_FOLDERS.has(name));
  });
}

/** True when everything destructive in the command is a cleanup the job may do. */
export function isAllowedCleanup(command: string, scope: CleanupScope): boolean {
  if (UNCLEAR.test(command)) return false;
  let cwd = path.resolve(scope.cwd);
  for (const segment of command.split(/&&|;|\n/)) {
    const words = wordsOf(segment);
    if (!words) return false;
    if (words[0] === "cd") {
      if (words.length !== 2 || words[1]!.startsWith("-")) return false;
      cwd = path.resolve(cwd, words[1]!);
      continue;
    }
    if (!isDestructive(segment)) continue;
    if (words[0] !== "rm") return false;
    const end = words.indexOf("--");
    const targets = end === -1 ? words.slice(1).filter((word) => !word.startsWith("-")) : words.slice(end + 1);
    if (targets.length === 0 || !targets.every((target) => target !== "" && mayDelete(path.resolve(cwd, target), scope))) return false;
  }
  return true;
}

/** Worktrees ADE made for a run; never the person's own checkout. */
export function ownTreesOf(run: Pick<AdeRun, "targets" | "executions" | "createdWorkspaceIds">): string[] {
  const created = new Set(run.createdWorkspaceIds ?? []);
  return [
    ...new Set([
      ...run.targets.filter(({ workspaceId }) => created.has(workspaceId)).map(({ cwd }) => cwd),
      ...run.executions.flatMap(({ isWorktree, executionCwd }) => (isWorktree && executionCwd ? [executionCwd] : [])),
    ]),
  ];
}

/** True when a part of the result could not be put on a branch of the project. */
export const hasResultOnlyInWorktree = ({ delivery }: Pick<AdeRun, "delivery">): boolean =>
  (delivery ?? []).some(({ error, submodules }) => error !== undefined || submodules?.some((part) => part.error));

/** Worktrees nothing is lost with: the job is completed and all of its work is committed. */
export function finishedTreesOf(runs: readonly Pick<AdeRun, "status" | "delivery">[]): string[] {
  return runs.flatMap(({ status, delivery }) =>
    status === "completed" ? (delivery ?? []).filter(({ commit, error, excluded, submodules }) => commit && !error && !excluded?.length && !submodules?.some((part) => part.error)).map(({ cwd }) => cwd) : [],
  );
}
