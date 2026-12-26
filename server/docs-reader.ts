import { readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type DocSourceItem,
  firstExecutionTarget,
  isExecutionTarget,
  type WorkspaceTargetInput,
} from "../shared/contracts";
import { isOfficeFile, OFFICE_EXTENSIONS, readOfficeText } from "./office-reader";
import { detectWorkspaceSignals } from "./workspace-profiles";

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  "coverage",
  ".cache",
  ".venv",
  "venv",
  "__pycache__",
  "target",
]);

const DOC_EXTENSIONS: ReadonlySet<string> = new Set([".md", ".mdx", ".txt", ".rst", ".adoc"]);
/** Knowledge folders hold documents on purpose; in a workspace an Office file is often test data. */
const KNOWLEDGE_EXTENSIONS: ReadonlySet<string> = new Set([...DOC_EXTENSIONS, ...OFFICE_EXTENSIONS]);
const PRIORITY_FILENAMES = new Set([
  "agents.md",
  "claude.md",
  "readme.md",
  "architecture.md",
  "prd.md",
  "spec.md",
  "todo.md",
  "overview.md",
  "paseo.json",
  "package.json",
]);

export interface DocLimits {
  files: number;
  charsPerFile: number;
  totalChars: number;
}

/** How much documentation goes into one job. */
export const DOC_LIMITS: DocLimits = { files: 25, charsPerFile: 12_000, totalChars: 60_000 };

export interface DocScanOptions {
  targets: WorkspaceTargetInput[];
  primaryWorkspaceId?: string;
  /**
   * Paseo project root on the host (never a worktree). ADE worktrees carry no
   * `graphify-out`; when set, a graph detected there is surfaced once with a
   * base-branch caveat.
   */
  projectRootPath?: string;
  knowledgePaths: string[];
  /** Defaults to `DOC_LIMITS`; tests use smaller ones. */
  limits?: DocLimits;
  signal?: AbortSignal;
}

export function mergeUniqueStrings(...lists: readonly (readonly string[])[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const list of lists) {
    for (const raw of list) {
      const trimmed = raw.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

export interface DocScanResult {
  docs: DocSourceItem[];
  totalChars: number;
  contextBrief: string;
}

export function resolveUserPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/")) return path.join(os.homedir(), trimmed.slice(2));
  return path.resolve(trimmed);
}

export function isWithinRoot(candidatePath: string, rootPath: string): boolean {
  const rel = path.relative(path.resolve(rootPath), path.resolve(candidatePath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Resolve a configured tool location the way every gate agrees on: bare names (no path
 * separator, no `~`) stay bare so the OS PATH lookup applies; anything path-like goes
 * through `resolveUserPath`. Shared by the preflight probes and the gate runners so a
 * tool that probes ok is the same tool the gate executes.
 */
export function resolveToolPath(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return trimmed;
  if (/[/\\]/.test(trimmed) || trimmed === "~" || trimmed.startsWith("~/")) {
    return resolveUserPath(trimmed);
  }
  return trimmed;
}

function scoreDocFile(relativePath: string): number {
  const lower = relativePath.toLowerCase();
  const base = path.basename(lower);
  if (base === "agents.md" || base === "claude.md") return 100;
  if (base === "prd.md" || base === "spec.md" || base === "architecture.md") return 95;
  if (base === "readme.md" || base === "overview.md") return 90;
  if (base === "todo.md") return 85;
  if (base === "paseo.json" || base === "package.json") return 80;
  if (lower.startsWith("docs/") || lower.startsWith("documents/") || lower.startsWith(".agents/")) {
    return 70 - lower.split("/").length;
  }
  return 40 - lower.split("/").length;
}

function readDocument(filePath: string, signal?: AbortSignal): Promise<string> {
  return isOfficeFile(filePath) ? readOfficeText(filePath, signal) : readFile(filePath, { encoding: "utf8", signal });
}

async function collectCandidateFiles(
  rootDir: string,
  extensions: ReadonlySet<string>,
  signal?: AbortSignal,
  maxDepth = 4,
): Promise<{ fullPath: string; relPath: string; score: number }[]> {
  const results: { fullPath: string; relPath: string; score: number }[] = [];

  async function walk(dir: string, depth: number): Promise<void> {
    if (signal?.aborted || depth > maxDepth) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (signal?.aborted) return;
      const fullPath = path.join(dir, entry.name);
      const relPath = path.relative(rootDir, fullPath);

      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        if (entry.name.startsWith(".") && entry.name !== ".agents") continue;
        await walk(fullPath, depth + 1);
        continue;
      }

      // `~$name.docx` is the lock file of a document open in Office.
      if (!entry.isFile() || entry.name.startsWith("~$")) continue;
      const lower = entry.name.toLowerCase();
      const ext = path.extname(lower);
      if (PRIORITY_FILENAMES.has(lower) || extensions.has(ext)) {
        results.push({
          fullPath,
          relPath,
          score: scoreDocFile(relPath),
        });
      }
    }
  }

  try {
    const info = await stat(rootDir);
    if (info.isFile()) {
      return [{ fullPath: rootDir, relPath: path.basename(rootDir), score: 100 }];
    }
    if (!info.isDirectory()) return [];
  } catch {
    return [];
  }

  await walk(rootDir, 0);
  results.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath));
  return results;
}

export async function scanDocumentation(options: DocScanOptions): Promise<DocScanResult> {
  const limits = options.limits ?? DOC_LIMITS;
  const docs: DocSourceItem[] = [];
  const seenPaths = new Set<string>();
  let totalChars = 0;

  const tryReadFile = async (
    fullPath: string,
    meta: {
      sourceType: "workspace" | "knowledge";
      label: string;
      workspaceId?: string;
      projectName?: string;
    },
  ): Promise<void> => {
    if (options.signal?.aborted) return;
    if (docs.length >= limits.files || totalChars >= limits.totalChars) return;
    const resolved = path.resolve(fullPath);
    if (seenPaths.has(resolved)) return;
    seenPaths.add(resolved);

    try {
      const content = await readDocument(resolved, options.signal);
      const trimmed = content.trim();
      if (!trimmed) return;
      const remainingBudget = Math.max(500, limits.totalChars - totalChars);
      const cap = Math.min(limits.charsPerFile, remainingBudget);
      const truncated = trimmed.length > cap;
      const excerpt = truncated ? `${trimmed.slice(0, cap)}\n...[truncated]` : trimmed;
      totalChars += excerpt.length;

      docs.push({
        id: `doc-${docs.length + 1}`,
        sourceType: meta.sourceType,
        label: meta.label,
        pathOrUrl: resolved,
        workspaceId: meta.workspaceId,
        projectName: meta.projectName,
        sizeChars: trimmed.length,
        excerpt,
        truncated,
      });
    } catch (error) {
      docs.push({
        id: `doc-${docs.length + 1}`,
        sourceType: meta.sourceType,
        label: meta.label,
        pathOrUrl: resolved,
        workspaceId: meta.workspaceId,
        projectName: meta.projectName,
        sizeChars: 0,
        excerpt: "",
        truncated: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  let graphDocPath: string | undefined;
  for (const target of options.targets) {
    const rootDir = resolveUserPath(target.cwd);

    // Guarantee agent-instruction files (AGENTS.md, CLAUDE.md, .agents/*, ...) are
    // always read first for each target, independent of the generic doc budget.
    const signals = await detectWorkspaceSignals(rootDir).catch(() => ({
      instructionFiles: [] as string[],
      graphifyGraphPath: undefined as string | undefined,
    }));
    for (const rel of signals.instructionFiles) {
      await tryReadFile(path.join(rootDir, rel), {
        sourceType: "workspace",
        label: `${target.projectName}/${rel} (workspace rules)`,
        workspaceId: target.workspaceId,
        projectName: target.projectName,
      });
    }

    // Surface graphify knowledge-graph presence so agents know to query it via MCP.
    if (signals.graphifyGraphPath) {
      graphDocPath = signals.graphifyGraphPath;
      const graphRel = path.relative(rootDir, signals.graphifyGraphPath);
      docs.push({
        id: `doc-${docs.length + 1}`,
        sourceType: "workspace",
        label: `${target.projectName}/${graphRel} (graphify knowledge graph)`,
        pathOrUrl: signals.graphifyGraphPath,
        workspaceId: target.workspaceId,
        projectName: target.projectName,
        sizeChars: 0,
        excerpt:
          `A graphify knowledge graph was detected at ${signals.graphifyGraphPath}. ` +
          `When the graphify MCP server is attached, prefer its query/path/explain tools ` +
          `for code-structure and relationship questions over scanning raw files.`,
        truncated: false,
      });
    }

    const candidates = await collectCandidateFiles(rootDir, DOC_EXTENSIONS, options.signal);
    const perTargetCap = Math.max(4, Math.ceil(limits.files / Math.max(1, options.targets.length)));
    for (const candidate of candidates.slice(0, perTargetCap)) {
      await tryReadFile(candidate.fullPath, {
        sourceType: "workspace",
        label: `${target.projectName}/${candidate.relPath}`,
        workspaceId: target.workspaceId,
        projectName: target.projectName,
      });
    }
  }

  // MEM-1: ADE targets are usually worktrees without graphify-out; the graph
  // lives under the Paseo project root. Surface it once, with the caveat that
  // it reflects the project's base branch, not this run's worktree changes.
  if (options.projectRootPath?.trim()) {
    const projectRoot = resolveUserPath(options.projectRootPath);
    const projectSignals = await detectWorkspaceSignals(projectRoot).catch(() => null);
    const projectGraph = projectSignals?.graphifyGraphPath;
    if (projectGraph && projectGraph !== graphDocPath) {
      const projectName = path.basename(projectRoot);
      docs.push({
        id: `doc-${docs.length + 1}`,
        sourceType: "workspace",
        label: `${projectName}/graphify-out (graphify knowledge graph — project root)`,
        pathOrUrl: projectGraph,
        projectName,
        sizeChars: 0,
        excerpt:
          `A graphify knowledge graph was detected at ${projectGraph} under the Paseo ` +
          `project root ${projectRoot}. ADE agents run in worktrees that do not contain ` +
          `this graph, and it reflects the project's base branch — not uncommitted ` +
          `changes inside this run's worktree. When the graphify MCP server is attached, ` +
          `prefer its query/path/explain tools with the project_path hint for ` +
          `code-structure and relationship questions over scanning raw files.`,
        truncated: false,
      });
    }
  }

  for (const rawKnowledgePath of options.knowledgePaths) {
    if (!rawKnowledgePath.trim()) continue;
    const rootDir = resolveUserPath(rawKnowledgePath);
    const candidates = await collectCandidateFiles(rootDir, KNOWLEDGE_EXTENSIONS, options.signal);
    for (const candidate of candidates) {
      if (docs.length >= limits.files || totalChars >= limits.totalChars) break;
      await tryReadFile(candidate.fullPath, {
        sourceType: "knowledge",
        label: `${path.basename(rootDir)}/${candidate.relPath}`,
      });
    }
  }

  const contextBrief = formatContextBrief(options.targets, docs, options.primaryWorkspaceId);
  return { docs, totalChars, contextBrief };
}

export function formatContextBrief(
  targets: WorkspaceTargetInput[],
  docs: DocSourceItem[],
  primaryWorkspaceId?: string,
): string {
  const resolvedPrimaryId = primaryWorkspaceId ?? firstExecutionTarget(targets)?.workspaceId;
  const targetLines = targets.map((t) => {
    const role = t.targetRole ?? "full";
    const isPrimary =
      resolvedPrimaryId !== undefined &&
      t.workspaceId === resolvedPrimaryId &&
      isExecutionTarget(t);
    const markers = [`role: ${role}`, ...(isPrimary ? ["primary"] : [])].join(", ");
    return `- ${t.projectName}/${t.name} (workspaceId: ${t.workspaceId}, cwd: ${t.cwd}, git: ${t.isGit ? "yes" : "no"}, ${markers})`;
  });

  const docSections = docs.map((doc) => {
    if (doc.error) {
      return `### [${doc.sourceType.toUpperCase()}] ${doc.label}\nSource: ${doc.pathOrUrl}\nError: ${doc.error}`;
    }
    return `### [${doc.sourceType.toUpperCase()}] ${doc.label}\nSource: ${doc.pathOrUrl} (${doc.sizeChars} chars${doc.truncated ? ", truncated" : ""})\n\n${doc.excerpt}`;
  });

  return [
    "## Target Workspaces",
    ...targetLines,
    "",
    `## Discovered Documentation (${docs.length} sources)`,
    ...(docSections.length > 0 ? docSections : ["No documentation files were found."]),
  ].join("\n\n");
}

export async function readDocSafe(
  targetPath: string,
  allowedRoots: string[],
  maxChars = 20_000,
  signal?: AbortSignal,
): Promise<{ path: string; content: string; truncated: boolean }> {
  const resolved = resolveUserPath(targetPath);
  const resolvedRoots = allowedRoots.map(resolveUserPath);
  const allowed = resolvedRoots.some((root) => isWithinRoot(resolved, root));
  if (!allowed) {
    throw new Error(`Access denied: ${resolved} is outside the configured workspace/knowledge roots.`);
  }
  const content = await readDocument(resolved, signal);
  const truncated = content.length > maxChars;
  return {
    path: resolved,
    content: truncated ? `${content.slice(0, maxChars)}\n...[truncated]` : content,
    truncated,
  };
}
