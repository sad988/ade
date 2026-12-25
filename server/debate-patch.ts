/** Pure, deterministic proposal patches for plan debate: no I/O, clock or randomness. */
import { FORMAL_TASK_ID, normalizeTheoremName } from "../shared/formal";
import { extractSpecRequirementIds, MAX_SPEC_MARKDOWN_CHARS, type ProposalChanges } from "./debate-parser";
import { normalizeFormalProperties } from "./formal";

/** Proposal at JSON level, before task normalization. Every task has a unique string `id`. */
export interface ProposalDoc {
  summary: string;
  spec: { title?: string; markdown: string } | null;
  tasks: Record<string, unknown>[];
  formalProperties: Record<string, unknown>[];
}

export interface ProposalOptions {
  specMode: "embedded" | "off";
  formal: boolean;
}

export type ProposalTurn =
  | { kind: "full" | "patch"; text: string; doc: ProposalDoc; changes: ProposalChanges | null }
  | { kind: "invalid"; errors: string[] };

export type JsonObject = Record<string, unknown>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

// ---------------------------------------------------------------------------
// Finding JSON blocks in a reply
// ---------------------------------------------------------------------------

/** Index just past the object that opens at `start`, or -1 when it never closes. */
function findObjectEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return i + 1;
  }
  return -1;
}

function parseObject(text: string): JsonObject | null {
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

/** A broken block that was meant as JSON, unlike prose such as `<ade_patch>{...}</ade_patch>`. */
const LOOKS_LIKE_JSON = /^\{\s*"[^"]*"\s*(?::|$)/;

interface ReplyBlocks {
  full: JsonObject | null;
  patch: JsonObject | null;
  errors: string[];
}

/** Decides whether a JSON block is a complete reply, and what to call the part it lacks otherwise. */
export interface FullReplyRule {
  accepts(value: JsonObject): boolean;
  missing: string;
}

const WHOLE_PROPOSAL: FullReplyRule = { accepts: (value) => Array.isArray(value.tasks), missing: "`tasks` array" };

export function readBlocks(raw: string, rule: FullReplyRule = WHOLE_PROPOSAL): ReplyBlocks {
  const blocks: ReplyBlocks = { full: null, patch: null, errors: [] };
  const tags = /<(ade_proposal|ade_plan|ade_patch)>\s*(?:```(?:json)?\s*)?(?=\{)/gi;
  let unterminated = false;
  let truncated = false;
  for (let match = tags.exec(raw); match; match = tags.exec(raw)) {
    const tag = match[1]!.toLowerCase();
    const start = tags.lastIndex;
    const end = findObjectEnd(raw, start);
    if (end === -1) {
      unterminated = true;
      if (LOOKS_LIKE_JSON.test(raw.slice(start))) {
        truncated = true;
        blocks.errors.push(`The <${tag}> JSON is cut off before its closing brace.`);
      }
      continue;
    }
    // Skipping the whole object keeps tags inside its strings from being read as blocks.
    tags.lastIndex = end;
    const text = raw.slice(start, end);
    const value = parseObject(text);
    if (!value) {
      if (LOOKS_LIKE_JSON.test(text)) blocks.errors.push(`The <${tag}> block is not valid JSON.`);
      continue;
    }
    // Inside a cut-off string only an empty object can still parse; it is not a real block.
    if (unterminated && Object.keys(value).length === 0) continue;
    if (tag === "ade_patch") blocks.patch = value;
    else if (rule.accepts(value)) blocks.full = value;
    else {
      blocks.errors.push(`The <${tag}> block has no ${rule.missing}.`);
      continue;
    }
    truncated = false;
  }
  // The reply was cut off inside its last block, so an earlier block is not the final answer.
  if (truncated) return { full: null, patch: null, errors: blocks.errors };
  if (blocks.full || blocks.patch || blocks.errors.length > 0) return blocks;

  const fences = /```(?:json)?\s*(?=\{)/gi;
  for (let match = fences.exec(raw); match; match = fences.exec(raw)) {
    const end = findObjectEnd(raw, fences.lastIndex);
    if (end === -1) continue;
    const value = parseObject(raw.slice(fences.lastIndex, end));
    fences.lastIndex = end;
    if (value && rule.accepts(value)) blocks.full = value;
  }
  return blocks;
}

// ---------------------------------------------------------------------------
// Proposal JSON -> ProposalDoc
// ---------------------------------------------------------------------------

interface UnitKind {
  label: "task" | "property";
  listKey: "tasks" | "formalProperties";
  idPrefix: string;
  /** Field a unit is meaningless without. */
  requiredText: "title" | "statement";
  normalizeId(raw: string): string;
}

/** Ids are normalized exactly like normalizeTaskList does, so `dependsOn` keeps matching. */
const TASK_KIND: UnitKind = {
  label: "task",
  listKey: "tasks",
  idPrefix: "task-",
  requiredText: "title",
  normalizeId: (raw) => raw.trim().replace(/[^a-zA-Z0-9_-]/g, "-"),
};

/** Same id rule as normalizeFormalProperties. */
const PROPERTY_KIND: UnitKind = {
  label: "property",
  listKey: "formalProperties",
  idPrefix: "FP-",
  requiredText: "statement",
  normalizeId: (raw) => raw.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "-"),
};

function withId(kind: UnitKind, unit: JsonObject, id: string): JsonObject {
  const out: JsonObject = { ...unit, id };
  if (kind === TASK_KIND && Array.isArray(unit.dependsOn)) {
    out.dependsOn = unit.dependsOn.map((dep: unknown) => (typeof dep === "string" ? kind.normalizeId(dep) : dep));
  }
  return out;
}

function nextFreeId(kind: UnitKind, from: number, used: ReadonlySet<string>): string {
  let n = from;
  while (used.has(`${kind.idPrefix}${n}`)) n++;
  return `${kind.idPrefix}${n}`;
}

function readUnits(kind: UnitKind, raw: unknown, errors: string[]): JsonObject[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    errors.push(`\`${kind.listKey}\` must be an array.`);
    return [];
  }
  const units: JsonObject[] = [];
  raw.forEach((entry: unknown, index) => {
    if (!isObject(entry)) errors.push(`${kind.listKey}[${index}] must be an object.`);
    else if ("op" in entry) errors.push(`${kind.listKey}[${index}] is a patch operation, not a complete ${kind.label}.`);
    else units.push(entry);
  });

  const used = new Set<string>();
  for (const unit of units) {
    if (!isText(unit.id)) continue;
    const id = kind.normalizeId(unit.id);
    if (used.has(id)) errors.push(`Duplicate ${kind.label} id "${id}".`);
    used.add(id);
  }
  return units.map((unit, index) => {
    if (isText(unit.id)) return withId(kind, unit, kind.normalizeId(unit.id));
    const positional = `${kind.idPrefix}${index + 1}`;
    const id = used.has(positional) ? nextFreeId(kind, units.length + 1, used) : positional;
    used.add(id);
    return withId(kind, unit, id);
  });
}

function readSpec(obj: JsonObject): ProposalDoc["spec"] {
  const spec = isObject(obj.spec) ? obj.spec : {};
  const markdown = isText(spec.markdown) ? spec.markdown : obj.specMarkdown;
  const title = isText(spec.title) ? spec.title : obj.specTitle;
  if (!isText(markdown)) return null;
  return { ...(isText(title) ? { title: title.trim() } : {}), markdown };
}

export function toDoc(obj: JsonObject, raw: string): { doc: ProposalDoc; errors: string[] } {
  const errors: string[] = [];
  const doc: ProposalDoc = {
    summary: isText(obj.summary) ? obj.summary.trim() : raw.slice(0, 400).trim(),
    spec: readSpec(obj),
    tasks: readUnits(TASK_KIND, obj.tasks, errors),
    formalProperties: readUnits(PROPERTY_KIND, obj.formalProperties, errors),
  };
  return { doc, errors };
}

/** Read a complete `<ade_proposal>` or `<ade_plan>` (or fenced JSON); null when none is readable. */
export function readProposalDoc(raw: string): ProposalDoc | null {
  const { full } = readBlocks(raw);
  if (!full) return null;
  const { doc, errors } = toDoc(full, raw);
  return errors.length > 0 ? null : doc;
}

/** `<ade_proposal>` text that the existing parseProposalOutput always reads back losslessly. */
export function serializeProposal(doc: ProposalDoc): string {
  const payload = {
    summary: doc.summary,
    ...(doc.spec ? { spec: doc.spec } : {}),
    tasks: doc.tasks,
    ...(doc.formalProperties.length > 0 ? { formalProperties: doc.formalProperties } : {}),
  };
  const json = JSON.stringify(payload, null, 2).replace(/</g, "\\u003c");
  return `<ade_proposal>\n${json}\n</ade_proposal>`;
}

// ---------------------------------------------------------------------------
// Spec sections
// ---------------------------------------------------------------------------

interface SpecSection {
  /** Null for the text before the first `## ` heading. */
  heading: string | null;
  /** Exact source text, heading line included. */
  raw: string;
}

/** Feed lines in order; true for every line of a fenced code block, its fences included. */
export function createFenceTracker(): (line: string) => boolean {
  let fence = "";
  return (line) => {
    if (!fence) {
      fence = /^ {0,3}(`{3,}(?!.*`)|~{3,})/.exec(line)?.[1] ?? "";
      return fence !== "";
    }
    const closing = line.trim();
    if (/^ {0,3}[`~]/.test(line) && closing.length >= fence.length && closing === fence[0]!.repeat(closing.length)) fence = "";
    return true;
  };
}

/** Split at `## ` headings outside fenced code; joining every `raw` gives the input back. */
function splitSections(markdown: string): SpecSection[] {
  const sections: SpecSection[] = [];
  const isFenced = createFenceTracker();
  for (const line of markdown.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const heading = isFenced(line) ? null : (/^##[ \t]+(.*)/.exec(line)?.[1]?.trim() ?? null);
    const current = sections.at(-1);
    if (heading !== null || !current) sections.push({ heading, raw: line });
    else current.raw += line;
  }
  return sections;
}

function applySpecOps(markdown: string, ops: readonly unknown[], errors: string[]): string {
  const sections = splitSections(markdown);
  const baseHeadings = sections.map((s) => s.heading);
  const touched = new Set<string>();
  const appended: SpecSection[] = [];

  ops.forEach((op, index) => {
    const at = `spec.sections[${index}]`;
    if (!isObject(op)) {
      errors.push(`${at} must be an object.`);
      return;
    }
    if (op.op !== "add" && op.op !== "replace" && op.op !== "remove") {
      errors.push(`${at}.op must be "add", "replace" or "remove".`);
      return;
    }
    const problems = unknownKeys(op, op.op === "remove" ? ["op", "heading"] : ["op", "heading", "markdown"], at);
    const heading = typeof op.heading === "string" ? op.heading.trim().replace(/^##[ \t]+/, "") : "";
    if (!heading || heading.includes("\n")) {
      errors.push(...problems, `${at}.heading must be the text of one \`## \` heading.`);
      return;
    }
    if (touched.has(heading)) problems.push(`${at}: section "${heading}" has more than one operation.`);
    touched.add(heading);

    const matches = baseHeadings.filter((h) => h === heading).length;
    if (op.op === "add" && matches > 0) problems.push(`${at}: section "${heading}" already exists; use "replace".`);
    if (op.op !== "add" && matches === 0) problems.push(`${at}: section "${heading}" does not exist in the previous spec.`);
    if (op.op !== "add" && matches > 1) problems.push(`${at}: the previous spec has ${matches} sections named "${heading}".`);

    let body = "";
    if (op.op !== "remove") {
      if (!isText(op.markdown)) problems.push(`${at}.markdown must be non-empty text.`);
      else {
        const parts = splitSections(trimBlankEdges(op.markdown));
        if (parts[0]?.heading === heading) parts[0].raw = parts[0].raw.replace(/^.*\n?/, "");
        else if (parts[0]?.heading != null) problems.push(`${at}.markdown contains another \`## \` heading.`);
        if (parts.length > 1) problems.push(`${at}.markdown contains another \`## \` heading.`);
        body = trimBlankEdges(parts[0]?.raw ?? "");
        if (!body) problems.push(`${at}.markdown has a heading but no text.`);
      }
    }
    if (problems.length > 0) {
      errors.push(...problems);
      return;
    }

    if (op.op === "add") {
      appended.push({ heading, raw: `## ${heading}\n${body}\n` });
      return;
    }
    const position = sections.findIndex((s) => s.heading === heading);
    const old = sections[position]!.raw;
    if (op.op === "remove") sections.splice(position, 1);
    else sections[position] = { heading, raw: `## ${heading}\n${body}${old.slice(old.trimEnd().length)}` };
  });
  if (errors.length > 0) return markdown;

  let merged = sections.map((s) => s.raw).join("");
  for (const section of appended) {
    if (merged) merged += merged.endsWith("\n\n") ? "" : merged.endsWith("\n") ? "\n" : "\n\n";
    merged += section.raw;
  }
  // An unclosed code fence would swallow the sections after it.
  const expected = [...sections, ...appended].map((s) => s.heading);
  const actual = splitSections(merged).map((s) => s.heading);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    errors.push("The merged spec sections run into each other; check for an unclosed code fence.");
  }
  return merged;
}

/** Drop blank lines around a body but keep the indentation of its first line. */
function trimBlankEdges(text: string): string {
  return text.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();
}

// ---------------------------------------------------------------------------
// Applying a patch
// ---------------------------------------------------------------------------

function unknownKeys(obj: JsonObject, allowed: readonly string[], at: string): string[] {
  return Object.keys(obj)
    .filter((key) => !allowed.includes(key))
    .map((key) => `${at} has an unexpected key "${key}".`);
}

/** `replace` swaps the whole unit, so a field left out by accident (`dependsOn`, criteria) would vanish. */
function droppedFields(previous: JsonObject, next: JsonObject, at: string): string[] {
  const isEmpty = (value: unknown) =>
    value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
  return Object.keys(previous)
    .filter((key) => key !== "id" && !isEmpty(previous[key]) && !(key in next))
    .map((key) => `${at} leaves out "${key}"; send its value, or null to clear it.`);
}

function applyUnitOps(kind: UnitKind, base: readonly JsonObject[], ops: readonly unknown[], errors: string[]): JsonObject[] {
  const units = [...base];
  const baseIds = new Set(base.map((unit) => String(unit.id)));
  const touched = new Set<string>();
  const withoutId: JsonObject[] = [];

  ops.forEach((op, index) => {
    const at = `${kind.listKey}[${index}]`;
    if (!isObject(op)) {
      errors.push(`${at} must be an object.`);
      return;
    }
    if (op.op !== "add" && op.op !== "replace" && op.op !== "remove") {
      errors.push(`${at}.op must be "add", "replace" or "remove".`);
      return;
    }
    const allowed = { add: ["op", kind.label], replace: ["op", "id", kind.label], remove: ["op", "id"] }[op.op];
    const problems = unknownKeys(op, allowed, at);
    const payload = op[kind.label];
    if (op.op !== "remove") {
      if (!isObject(payload)) problems.push(`${at}.${kind.label} must be an object.`);
      else if (!isText(payload[kind.requiredText])) problems.push(`${at}.${kind.label}.${kind.requiredText} must be non-empty text.`);
      else if ("..." in payload) problems.push(`${at}.${kind.label} still has the "..." placeholder; send every field.`);
    }

    const rawId = op.op === "add" ? (isObject(payload) ? payload.id : undefined) : op.id;
    const mayOmitId = op.op === "add" && (rawId === undefined || rawId === null);
    if (!mayOmitId && !isText(rawId)) problems.push(`${at} needs a non-empty string id.`);
    const id = isText(rawId) ? kind.normalizeId(rawId) : "";
    if (id) {
      if (touched.has(id)) problems.push(`${at}: ${kind.label} "${id}" has more than one operation.`);
      touched.add(id);
      if (op.op === "add" && baseIds.has(id)) problems.push(`${at}: ${kind.label} "${id}" already exists; use "replace".`);
      if (op.op !== "add" && !baseIds.has(id)) problems.push(`${at}: ${kind.label} "${id}" does not exist in the previous proposal.`);
      const previous = op.op === "replace" ? base.find((unit) => unit.id === id) : undefined;
      if (previous && isObject(payload)) problems.push(...droppedFields(previous, payload, `${at}.${kind.label}`));
    }
    if (problems.length > 0) {
      errors.push(...problems);
      return;
    }

    if (op.op === "add") {
      const unit = id ? withId(kind, payload as JsonObject, id) : { ...(payload as JsonObject) };
      if (!id) withoutId.push(unit);
      units.push(unit);
      return;
    }
    const position = units.findIndex((unit) => unit.id === id);
    if (op.op === "remove") units.splice(position, 1);
    else units[position] = withId(kind, payload as JsonObject, id);
  });

  // Numbered last so a generated id never takes one that this patch removes or adds explicitly.
  const used = new Set([...baseIds, ...touched]);
  for (const unit of withoutId) {
    const id = nextFreeId(kind, baseIds.size + 1, used);
    used.add(id);
    Object.assign(unit, withId(kind, unit, id));
  }
  return units;
}

export function applyPatch(base: ProposalDoc, patch: JsonObject): { doc: ProposalDoc; errors: string[] } {
  const errors = unknownKeys(patch, ["summary", "spec", "tasks", "formalProperties"], "The patch");
  const list = (value: unknown, name: string): unknown[] => {
    if (value === undefined) return [];
    if (Array.isArray(value)) return value;
    errors.push(`\`${name}\` must be an array of operations.`);
    return [];
  };

  if (patch.summary !== undefined && typeof patch.summary !== "string") errors.push("`summary` must be text.");
  const summary = isText(patch.summary) ? patch.summary.trim() : base.summary;

  let spec = base.spec;
  if (patch.spec !== undefined) {
    if (!isObject(patch.spec)) errors.push("`spec` must be an object with `title` and/or `sections`.");
    else {
      errors.push(...unknownKeys(patch.spec, ["title", "sections"], "spec"));
      if (patch.spec.title !== undefined && !isText(patch.spec.title)) errors.push("`spec.title` must be non-empty text.");
      const title = isText(patch.spec.title) ? patch.spec.title.trim() : base.spec?.title;
      const ops = list(patch.spec.sections, "spec.sections");
      const before = base.spec?.markdown ?? "";
      const specErrors: string[] = [];
      const markdown = ops.length > 0 ? applySpecOps(before, ops, specErrors) : before;
      errors.push(...specErrors);
      if (isText(markdown)) spec = { ...(title ? { title } : {}), markdown };
      else {
        if (patch.spec.title !== undefined) errors.push("`spec.title` cannot be set on an empty spec.");
        spec = null;
      }
    }
  }

  const tasks = applyUnitOps(TASK_KIND, base.tasks, list(patch.tasks, "tasks"), errors);
  const formalProperties = applyUnitOps(PROPERTY_KIND, base.formalProperties, list(patch.formalProperties, "formalProperties"), errors);
  return { doc: { summary, spec, tasks, formalProperties }, errors };
}

// ---------------------------------------------------------------------------
// Validation and diff
// ---------------------------------------------------------------------------

function validateDoc(doc: ProposalDoc, options: ProposalOptions): string[] {
  const errors = taskListErrors(doc.tasks, options.formal);
  if (options.specMode === "embedded") errors.push(...specErrors(doc.spec));
  if (options.formal) errors.push(...formalPropertyErrors(doc.formalProperties));
  return errors;
}

export function specErrors(spec: ProposalDoc["spec"]): string[] {
  const length = spec?.markdown.trim().length ?? 0;
  if (length === 0) return ["The proposal needs a `spec` with `markdown`."];
  return length > MAX_SPEC_MARKDOWN_CHARS ? [`The spec has ${length} characters; the limit is ${MAX_SPEC_MARKDOWN_CHARS}.`] : [];
}

export function taskListErrors(tasks: readonly JsonObject[], formal: boolean): string[] {
  const errors: string[] = [];
  // ADE drops proposed `kind: "formal"` tasks and inserts its own.
  const taskIds = new Set(tasks.filter((t) => t.kind !== "formal").map((t) => String(t.id)));
  if (taskIds.size === 0) errors.push("The proposal needs at least one task.");
  if (formal) taskIds.add(FORMAL_TASK_ID);
  for (const task of tasks) {
    if (task.dependsOn === undefined || task.dependsOn === null) continue;
    if (!Array.isArray(task.dependsOn)) {
      errors.push(`Task "${task.id}": \`dependsOn\` must be an array of task ids.`);
      continue;
    }
    for (const dep of task.dependsOn as unknown[]) {
      if (typeof dep !== "string" || !taskIds.has(dep)) {
        errors.push(`Task "${task.id}" depends on ${JSON.stringify(dep)}, which does not exist.`);
      }
    }
  }
  return errors;
}

export function formalPropertyErrors(properties: readonly JsonObject[]): string[] {
  const errors: string[] = [];
  for (const property of properties) {
    if (!isText(property.statement)) errors.push(`Property "${property.id}" needs a \`statement\`.`);
    for (const key of ["theorem", "signature", "requiredModule"]) {
      const value = property[key];
      if (value !== undefined && value !== null && typeof value !== "string") errors.push(`Property "${property.id}": \`${key}\` must be text.`);
    }
    for (const key of ["requirementIds", "codeRefs"]) {
      const value = property[key];
      if (value !== undefined && value !== null && !(Array.isArray(value) && value.every(isText))) {
        errors.push(`Property "${property.id}": \`${key}\` must be an array of text.`);
      }
    }
  }
  if (errors.length > 0) return errors;

  const kept = normalizeFormalProperties(properties);
  if (kept.length !== properties.length) {
    return [`Only ${kept.length} of ${properties.length} formal properties can be kept; reduce their number.`];
  }
  kept.forEach((property, index) => {
    const source = properties[index]!;
    const theorem = normalizeTheoremName(isText(source.theorem) ? source.theorem : "", `property-${index + 1}`);
    if (property.id !== source.id) errors.push(`Property id "${source.id}" is not usable.`);
    if (property.theorem !== theorem) errors.push(`Property "${source.id}": theorem name "${theorem}" is already used.`);
  });
  return errors;
}

/** Comparable units by label; the text ignores key order and trailing whitespace of sections. */
function docUnits(doc: ProposalDoc): Map<string, string> {
  const units = new Map<string, string>();
  if (doc.spec?.title) units.set("spec:(title)", doc.spec.title);
  for (const { heading, raw } of splitSections(doc.spec?.markdown ?? "")) {
    if (heading === null && !raw.trim()) continue;
    const label = `spec:${heading ?? "(preamble)"}`;
    let unique = label;
    for (let n = 2; units.has(unique); n++) unique = `${label} (${n})`;
    units.set(unique, raw.trimEnd());
  }
  for (const task of doc.tasks) units.set(`task:${task.id}`, canonicalJson(task));
  for (const property of doc.formalProperties) units.set(`property:${property.id}`, canonicalJson(property));
  return units;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    isObject(inner) ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : inner,
  );
}

export function allText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(allText).join("\n");
  return isObject(value) ? Object.values(value).map(allText).join("\n") : "";
}

export function diffProposals(before: ProposalDoc, after: ProposalDoc): ProposalChanges {
  const old = docUnits(before);
  const now = docUnits(after);
  // A requirement dropped from the spec counts as removed even if a task still mentions it.
  const anywhere = new Set(extractSpecRequirementIds(allText(after)));
  const inSpecBefore = new Set(extractSpecRequirementIds(before.spec?.markdown ?? ""));
  const inSpecAfter = new Set(extractSpecRequirementIds(after.spec?.markdown ?? ""));
  return {
    added: [...now.keys()].filter((label) => !old.has(label)),
    changed: [...now.keys()].filter((label) => old.has(label) && old.get(label) !== now.get(label)),
    removed: [...old.keys()].filter((label) => !now.has(label)),
    removedRequirementIds: extractSpecRequirementIds(allText(before)).filter(
      (id) => !anywhere.has(id) || (inSpecBefore.has(id) && !inSpecAfter.has(id)),
    ),
  };
}

/**
 * Resolve one Proposer/Synthesizer reply against the last accepted proposal text ("" when none).
 * A full proposal wins; otherwise a patch is merged completely or rejected. Never a partial merge.
 */
export function resolveProposalTurn(raw: string, baseText: string, options: ProposalOptions): ProposalTurn {
  const blocks = readBlocks(raw);
  const base = readProposalDoc(baseText);

  let kind: "full" | "patch";
  let result: { doc: ProposalDoc; errors: string[] };
  if (blocks.full) {
    kind = "full";
    result = toDoc(blocks.full, raw);
  } else if (blocks.patch) {
    if (!base) return { kind: "invalid", errors: ["There is no readable previous proposal to patch."] };
    kind = "patch";
    result = applyPatch(base, blocks.patch);
  } else {
    const errors = blocks.errors.length > 0 ? blocks.errors : ["The reply has no readable <ade_proposal> or <ade_patch> block."];
    return { kind: "invalid", errors };
  }

  const { doc } = result;
  const errors = result.errors.length > 0 ? result.errors : validateDoc(doc, options);
  if (errors.length > 0) return { kind: "invalid", errors };
  return { kind, text: serializeProposal(doc), doc, changes: base ? diffProposals(base, doc) : null };
}
