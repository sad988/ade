/**
 * Inbox folder intake for Continuous Mode.
 *
 * Drop a Markdown file into `<project>/.ade/inbox/` and ADE queues it as a job:
 *
 *   ---
 *   title: Fix flaky login test
 *   priority: 7            # 0–9, higher starts sooner (default 5)
 *   gate: review_plan      # manual | review_plan | auto_if_green | full_auto
 *   project: packages/web  # optional: path inside the project (default: the project root)
 *   by: alice              # optional: who asked
 *   urls: https://a, https://b
 *   template: Quick fix    # optional job template (name or id)
 *   ---
 *   The goal, in as much detail as you like.
 *
 * After pickup the file moves to `.ade/inbox/processed/` (or `.ade/inbox/failed/` with the reason
 * appended), and a `<name>.result.json` is written next to it when the run finishes.
 */
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  GatePolicySchema,
  type GatePolicy,
  RUN_PRIORITY_MAX,
  RUN_PRIORITY_MIN,
} from "../shared/contracts";

export const INBOX_DIR = path.join(".ade", "inbox");
/** Files younger than this may still be being written; they are picked up on a later poll. */
const MIN_FILE_AGE_MS = 2_000;
const MAX_INBOX_FILE_BYTES = 200_000;

export interface InboxJob {
  file: string;
  root: string;
  title?: string;
  goal: string;
  priority?: number;
  gatePolicy?: GatePolicy;
  projectPath: string;
  submittedBy?: string;
  referenceUrls: string[];
  dedupeKey: string;
  template?: string;
}

/** Split `---` frontmatter (simple `key: value` lines) from the body. */
export function parseInboxMarkdown(text: string): { meta: Record<string, string>; body: string } {
  const normalized = text.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
  if (!match) return { meta: {}, body: normalized.trim() };
  const meta: Record<string, string> = {};
  for (const line of match[1]!.split("\n")) {
    const kv = /^\s*([A-Za-z_][\w-]*)\s*:\s*(.*?)\s*$/.exec(line);
    if (!kv) continue;
    const value = kv[2]!.replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "");
    meta[kv[1]!.toLowerCase()] = value;
  }
  return { meta, body: match[2]!.trim() };
}

export function inboxJobFromText(text: string, file: string, root: string, mtimeMs: number): InboxJob {
  const { meta, body } = parseInboxMarkdown(text);
  if (!body) throw new Error("The inbox file has no goal text below the frontmatter.");

  let priority: number | undefined;
  if (meta.priority !== undefined && meta.priority !== "") {
    const n = Number(meta.priority);
    if (!Number.isInteger(n) || n < RUN_PRIORITY_MIN || n > RUN_PRIORITY_MAX) {
      throw new Error(`priority must be an integer ${RUN_PRIORITY_MIN}–${RUN_PRIORITY_MAX} (got "${meta.priority}").`);
    }
    priority = n;
  }

  const gateRaw = meta.gate ?? meta.gatepolicy;
  let gatePolicy: GatePolicy | undefined;
  if (gateRaw) {
    const parsed = GatePolicySchema.safeParse(gateRaw);
    if (!parsed.success) {
      throw new Error(`gate must be one of ${GatePolicySchema.options.join(", ")} (got "${gateRaw}").`);
    }
    gatePolicy = parsed.data;
  }

  const projectRaw = meta.project?.trim();
  const projectPath = projectRaw ? path.resolve(root, projectRaw) : root;
  const rootResolved = path.resolve(root);
  if (projectPath !== rootResolved && !projectPath.startsWith(`${rootResolved}${path.sep}`)) {
    throw new Error(`project must be inside ${rootResolved} (got "${projectRaw}").`);
  }

  const referenceUrls = (meta.urls ?? "")
    .split(/[,\s]+/)
    .map((u) => u.trim())
    .filter((u) => /^https?:\/\//i.test(u));

  const submittedBy = (meta.by ?? meta.submittedby ?? "").trim();
  const title = meta.title?.trim();
  const template = meta.template?.trim();
  return {
    file,
    root,
    ...(title ? { title: title.slice(0, 120) } : {}),
    goal: body,
    ...(priority !== undefined ? { priority } : {}),
    ...(gatePolicy ? { gatePolicy } : {}),
    projectPath,
    ...(submittedBy ? { submittedBy: submittedBy.slice(0, 120) } : {}),
    referenceUrls,
    dedupeKey: `inbox:${file}:${Math.floor(mtimeMs)}`,
    ...(template ? { template: template.slice(0, 80) } : {}),
  };
}

/** Markdown files ready for pickup in each root's `.ade/inbox/` (top level only). */
export async function listInboxFiles(roots: readonly string[], nowMs = Date.now()): Promise<{ file: string; root: string; mtimeMs: number }[]> {
  const out: { file: string; root: string; mtimeMs: number }[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    const dir = path.join(path.resolve(root), INBOX_DIR);
    if (seen.has(dir)) continue;
    seen.add(dir);
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md") || entry.name.startsWith(".")) continue;
      const file = path.join(dir, entry.name);
      try {
        const st = await stat(file);
        if (nowMs - st.mtimeMs < MIN_FILE_AGE_MS) continue;
        out.push({ file, root: path.resolve(root), mtimeMs: st.mtimeMs });
      } catch {
        // vanished between readdir and stat
      }
    }
  }
  return out.sort((a, b) => a.mtimeMs - b.mtimeMs);
}

export async function readInboxJob(entry: { file: string; root: string; mtimeMs: number }): Promise<InboxJob> {
  const st = await stat(entry.file);
  if (st.size > MAX_INBOX_FILE_BYTES) {
    throw new Error(`inbox file is larger than ${MAX_INBOX_FILE_BYTES} bytes.`);
  }
  const text = await readFile(entry.file, "utf8");
  return inboxJobFromText(text, entry.file, entry.root, entry.mtimeMs);
}

/** Path a picked-up file moves to: `<inbox>/<outcome>/<timestamp>-<name>`. */
export function inboxDestination(file: string, outcome: "processed" | "failed", now = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  return path.join(path.dirname(file), outcome, `${stamp}-${path.basename(file)}`);
}

/** Move a picked-up file to its destination and append an ADE note. */
export async function moveInboxFileTo(file: string, dest: string, note: string): Promise<string> {
  await mkdir(path.dirname(dest), { recursive: true });
  await rename(file, dest);
  const original = await readFile(dest, "utf8").catch(() => "");
  await writeFile(dest, `${original.trimEnd()}\n\n<!-- ade: ${note.replace(/-->/g, "—>")} -->\n`, "utf8");
  return dest;
}

/** Write `<processed file>.result.json` when the job's run finishes. */
export async function writeInboxResult(processedFile: string, result: Record<string, unknown>): Promise<void> {
  await mkdir(path.dirname(processedFile), { recursive: true });
  await writeFile(`${processedFile}.result.json`, `${JSON.stringify(result, null, 2)}\n`, "utf8");
}
