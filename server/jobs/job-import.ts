/**
 * Job lists from files the user provides: JSON, CSV or Markdown.
 *
 * Every format yields the same rows. Field names are case-insensitive and accept common aliases
 * (exports from issue trackers and spreadsheets usually work as they are):
 *
 *   title     — title, name, summary, subject
 *   goal      — goal, description, body, details, task, content   (defaults to the title)
 *   priority  — priority, prio  (0–9, "P8", or low / medium / high / urgent)
 *   gate      — gate, gatepolicy, policy  (manual | review_plan | auto_if_green | full_auto)
 *   type      — type, committype, kind, category  (feat, fix/bug, chore, docs, refactor, test, …)
 *   labels    — labels, tags  (a commit type and "p0"…"p9" among them are used)
 *   template  — job template name or id
 *   speed     — speed, speedmode  (standard | fast)
 *   project   — project, projectpath, path  (relative to the file's project)
 *   by        — by, submittedby, author, reporter, requester
 *   urls      — urls, links, references, url, link
 *   id        — id, key, ref, issue, ticket  (re-importing the same id while its run is active is a no-op)
 *   dependsOn — dependsOn, after, depends, blockedBy, requires  (ids of jobs/runs this one waits for)
 *
 * A "type: " prefix in the title ("fix: Login crash") also sets the commit type.
 *
 * Markdown: a file with `---` frontmatter is one job (frontmatter fields + body as the goal). A file
 * without frontmatter has one job per `## ` heading: the heading is the title, `key: value` lines
 * right under it are fields, the rest of the section is the goal. Text before the first `## ` is
 * ignored. A file with neither is one job whose goal is the whole text.
 */
import path from "node:path";
import {
  type CommitType,
  type GatePolicy,
  GatePolicySchema,
  type JobFileFormat,
  normalizeCommitType,
  RUN_PRIORITY_MAX,
  RUN_PRIORITY_MIN,
  type SpeedMode,
  SpeedModeSchema,
} from "../../shared/contracts";
import { splitCommitPrefix } from "../continuous-extras";

export const MAX_JOB_FILE_BYTES = 500_000;
export const MAX_JOBS_PER_FILE = 200;

export interface ParsedJob {
  /** 1-based row / section number in the file, for error messages. */
  row: number;
  title?: string;
  goal: string;
  priority?: number;
  gatePolicy?: GatePolicy;
  commitType?: CommitType;
  template?: string;
  speedMode?: SpeedMode;
  /** As written in the file (resolve against the file's project). */
  project?: string;
  submittedBy?: string;
  referenceUrls: string[];
  id?: string;
  /** Raw dependency references (run ids, ids of jobs in the same file, external ids / dedupe keys). */
  dependsOn?: string[];
}

export interface ParsedJobFile {
  jobs: ParsedJob[];
  /** "row 3: priority must be …"; when non-empty the file must not be queued. */
  errors: string[];
}

const FIELD_ALIASES: Record<string, string> = {
  title: "title",
  name: "title",
  summary: "title",
  subject: "title",
  goal: "goal",
  description: "goal",
  body: "goal",
  details: "goal",
  task: "goal",
  content: "goal",
  priority: "priority",
  prio: "priority",
  gate: "gate",
  gatepolicy: "gate",
  policy: "gate",
  type: "type",
  committype: "type",
  kind: "type",
  category: "type",
  labels: "labels",
  label: "labels",
  tags: "labels",
  template: "template",
  speed: "speed",
  speedmode: "speed",
  project: "project",
  projectpath: "project",
  path: "project",
  by: "by",
  submittedby: "by",
  author: "by",
  reporter: "by",
  requester: "by",
  urls: "urls",
  links: "urls",
  references: "urls",
  url: "urls",
  link: "urls",
  id: "id",
  key: "id",
  ref: "id",
  issue: "id",
  ticket: "id",
  dependson: "dependsOn",
  after: "dependsOn",
  depends: "dependsOn",
  blockedby: "dependsOn",
  requires: "dependsOn",
};

function canonicalField(name: string): string | null {
  return FIELD_ALIASES[name.toLowerCase().replace(/[\s_-]+/g, "")] ?? null;
}

const PRIORITY_WORDS: Record<string, number> = {
  lowest: 0,
  low: 2,
  normal: 5,
  medium: 5,
  high: 8,
  highest: 9,
  urgent: 9,
  critical: 9,
};

function asText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.map(asText).filter(Boolean).join(", ");
  if (typeof value === "object") return "";
  return String(value).trim();
}

function asList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(asText).filter(Boolean);
  return asText(value)
    .split(/[,;\s]+/)
    .map((v) => v.trim())
    .filter(Boolean);
}

/** Turn one record (field name → value) into a job, or throw with the reason. */
export function jobFromRecord(record: Record<string, unknown>, row: number): ParsedJob {
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    const field = canonicalField(key);
    if (field && fields[field] === undefined) fields[field] = value;
  }

  let title = asText(fields.title);
  let goal = asText(fields.goal);
  let commitType: CommitType | undefined;
  if (title) {
    const split = splitCommitPrefix(title);
    if (split.type) {
      commitType = split.type;
      title = split.rest;
    }
  }
  if (!goal) goal = title;
  if (!goal) throw new Error("no goal (or title) text.");

  let priority: number | undefined;
  const labels = asList(fields.labels);
  const priorityRaw = asText(fields.priority);
  if (priorityRaw) {
    const word = PRIORITY_WORDS[priorityRaw.toLowerCase()];
    const n = word ?? Number(priorityRaw.replace(/^p/i, ""));
    if (!Number.isInteger(n) || n < RUN_PRIORITY_MIN || n > RUN_PRIORITY_MAX) {
      throw new Error(`priority must be ${RUN_PRIORITY_MIN}–${RUN_PRIORITY_MAX}, P0–P9 or low/medium/high/urgent (got "${priorityRaw}").`);
    }
    priority = n;
  } else {
    const label = labels.find((l) => /^p[0-9]$/i.test(l));
    if (label) priority = Number(label.slice(1));
  }

  let gatePolicy: GatePolicy | undefined;
  const gateRaw = asText(fields.gate);
  if (gateRaw) {
    const parsed = GatePolicySchema.safeParse(gateRaw.toLowerCase());
    if (!parsed.success) throw new Error(`gate must be one of ${GatePolicySchema.options.join(", ")} (got "${gateRaw}").`);
    gatePolicy = parsed.data;
  }

  const typeRaw = asText(fields.type);
  if (typeRaw) {
    const t = normalizeCommitType(typeRaw);
    if (!t) throw new Error(`type must be a commit type such as feat, fix (bug), chore, docs, refactor, test (got "${typeRaw}").`);
    commitType = t;
  } else if (!commitType) {
    const fromLabel = labels.map(normalizeCommitType).find((t): t is CommitType => t !== null);
    if (fromLabel) commitType = fromLabel;
  }

  let speedMode: SpeedMode | undefined;
  const speedRaw = asText(fields.speed);
  if (speedRaw) {
    const parsed = SpeedModeSchema.safeParse(speedRaw.toLowerCase());
    if (!parsed.success) throw new Error(`speed must be one of ${SpeedModeSchema.options.join(", ")} (got "${speedRaw}").`);
    speedMode = parsed.data;
  }

  const template = asText(fields.template);
  const project = asText(fields.project);
  const submittedBy = asText(fields.by);
  const id = asText(fields.id);
  const referenceUrls = asList(fields.urls).filter((u) => /^https?:\/\//i.test(u));
  const dependsOn = Array.from(new Set(asList(fields.dependsOn)));
  if (dependsOn.length > 50) throw new Error(`dependsOn lists at most 50 jobs (got ${dependsOn.length}).`);
  return {
    row,
    ...(title ? { title: title.slice(0, 120) } : {}),
    goal: goal.slice(0, 20_000),
    ...(priority !== undefined ? { priority } : {}),
    ...(gatePolicy ? { gatePolicy } : {}),
    ...(commitType ? { commitType } : {}),
    ...(template ? { template: template.slice(0, 80) } : {}),
    ...(speedMode ? { speedMode } : {}),
    ...(project ? { project } : {}),
    ...(submittedBy ? { submittedBy: submittedBy.slice(0, 120) } : {}),
    referenceUrls,
    ...(id ? { id: id.slice(0, 120) } : {}),
    ...(dependsOn.length > 0 ? { dependsOn } : {}),
  };
}

function collect(records: { record: Record<string, unknown>; row: number }[]): ParsedJobFile {
  const jobs: ParsedJob[] = [];
  const errors: string[] = [];
  if (records.length === 0) errors.push("the file contains no jobs.");
  if (records.length > MAX_JOBS_PER_FILE) errors.push(`the file has ${records.length} jobs; the limit is ${MAX_JOBS_PER_FILE}.`);
  for (const { record, row } of records.slice(0, MAX_JOBS_PER_FILE)) {
    try {
      jobs.push(jobFromRecord(record, row));
    } catch (error) {
      errors.push(`row ${row}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { jobs, errors };
}

// ---------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------

export function parseJobsJson(text: string): ParsedJobFile {
  let data: unknown;
  try {
    data = JSON.parse(text.replace(/^﻿/, ""));
  } catch (error) {
    return { jobs: [], errors: [`invalid JSON: ${error instanceof Error ? error.message : String(error)}`] };
  }
  let items: unknown[];
  if (Array.isArray(data)) items = data;
  else if (data && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    const list = obj.jobs ?? obj.issues ?? obj.items ?? obj.tasks;
    items = Array.isArray(list) ? list : [obj];
  } else items = [];
  return collect(
    items.map((item, i) => ({
      record: typeof item === "string" ? { goal: item } : item && typeof item === "object" ? (item as Record<string, unknown>) : {},
      row: i + 1,
    })),
  );
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

/** RFC 4180 rows (quoted fields, "" escapes, CRLF). The delimiter is `,`, `;` or tab, from the header. */
export function parseCsvRows(text: string): string[][] {
  const src = text.replace(/^﻿/, "");
  const headerLine = src.split(/\r?\n/, 1)[0] ?? "";
  const counts = [",", ";", "\t"].map((d) => headerLine.split(d).length - 1);
  const delimiter = [",", ";", "\t"][counts.indexOf(Math.max(...counts))] ?? ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === delimiter) {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((f) => f.trim() !== ""));
}

export function parseJobsCsv(text: string): ParsedJobFile {
  const rows = parseCsvRows(text);
  if (rows.length === 0) return { jobs: [], errors: ["the file contains no jobs."] };
  const header = rows[0]!.map((h) => h.trim());
  if (!header.some((h) => canonicalField(h) === "goal" || canonicalField(h) === "title")) {
    return { jobs: [], errors: ['the header row needs a "title" or "goal" (or "description") column.'] };
  }
  return collect(
    rows.slice(1).map((cells, i) => ({
      record: Object.fromEntries(header.map((h, j) => [h, cells[j] ?? ""])),
      // Spreadsheet numbering: the header is line 1.
      row: i + 2,
    })),
  );
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

/** Split `---` frontmatter (simple `key: value` lines) from the body. */
export function parseFrontmatter(text: string): { meta: Record<string, string>; body: string; hasFrontmatter: boolean } {
  const normalized = text.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
  if (!match) return { meta: {}, body: normalized.trim(), hasFrontmatter: false };
  const meta: Record<string, string> = {};
  for (const line of match[1]!.split("\n")) {
    const kv = /^\s*([A-Za-z_][\w-]*)\s*:\s*(.*?)\s*$/.exec(line);
    if (!kv) continue;
    meta[kv[1]!.toLowerCase()] = kv[2]!.replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "");
  }
  return { meta, body: match[2]!.trim(), hasFrontmatter: true };
}

/** `## ` sections outside code fences. */
function markdownSections(body: string): { heading: string; text: string }[] {
  const sections: { heading: string; lines: string[] }[] = [];
  let fence = false;
  for (const line of body.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const h = !fence ? /^##\s+(.+?)\s*#*\s*$/.exec(line) : null;
    if (h) sections.push({ heading: h[1]!, lines: [] });
    else if (sections.length > 0) sections[sections.length - 1]!.lines.push(line);
  }
  return sections.map((s) => ({ heading: s.heading, text: s.lines.join("\n") }));
}

export function parseJobsMarkdown(text: string): ParsedJobFile {
  const { meta, body, hasFrontmatter } = parseFrontmatter(text);
  if (hasFrontmatter) {
    if (!body) return { jobs: [], errors: ["the file has no goal text below the frontmatter."] };
    return collect([{ record: { ...meta, goal: body }, row: 1 }]);
  }
  const sections = markdownSections(body);
  if (sections.length === 0) {
    const h1 = /^#\s+(.+)$/m.exec(body);
    return collect(body ? [{ record: { ...(h1 ? { title: h1[1]!.trim() } : {}), goal: body }, row: 1 }] : []);
  }
  return collect(
    sections.map((section, i) => {
      const record: Record<string, unknown> = { title: section.heading };
      const lines = section.text.split("\n");
      let k = 0;
      while (k < lines.length && lines[k]!.trim() === "") k++;
      for (; k < lines.length; k++) {
        const kv = /^\s*[-*]?\s*([A-Za-z][\w -]*?)\s*:\s*(.+?)\s*$/.exec(lines[k]!);
        if (!kv || !canonicalField(kv[1]!) || canonicalField(kv[1]!) === "goal") break;
        record[kv[1]!] = kv[2]!;
      }
      record.goal = lines.slice(k).join("\n").trim();
      return { record, row: i + 1 };
    }),
  );
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/** Format from the file name, else from the content. */
export function detectJobFormat(fileName: string | undefined, content: string): JobFileFormat {
  const ext = fileName ? path.extname(fileName).toLowerCase() : "";
  if (ext === ".json") return "json";
  if (ext === ".csv" || ext === ".tsv") return "csv";
  if (ext === ".md" || ext === ".markdown") return "md";
  const head = content.replace(/^﻿/, "").trimStart();
  if (head.startsWith("[") || head.startsWith("{")) return "json";
  const first = head.split(/\r?\n/, 1)[0] ?? "";
  if (!first.startsWith("#") && !first.startsWith("---") && /[,;\t]/.test(first) && canonicalHeader(first)) return "csv";
  return "md";
}

function canonicalHeader(line: string): boolean {
  return line.split(/[,;\t]/).some((h) => {
    const f = canonicalField(h.replace(/"/g, "").trim());
    return f === "title" || f === "goal";
  });
}

export function parseJobFile(content: string, format: JobFileFormat): ParsedJobFile {
  switch (format) {
    case "json":
      return parseJobsJson(content);
    case "csv":
      return parseJobsCsv(content);
    case "md":
      return parseJobsMarkdown(content);
  }
}

/** True for file names the inbox folder picks up. */
export function isJobFileName(name: string): boolean {
  return /\.(md|markdown|json|csv|tsv)$/i.test(name) && !name.startsWith(".");
}
