/** Pure rules of the staged plan debate: part ownership, locks, invalidation and cross-checks. */
import { isExecutionTarget, type PlanPieceId, type PlanReopen, type PlanStages, type WorkspaceTargetInput } from "../../shared/contracts";
import { FORMAL_TASK_ID } from "../../shared/formal";
import { extractSpecRequirementIds, normalizeTaskList } from "../debate-parser";
import {
  allText,
  applyPatch,
  canonicalJson,
  createFenceTracker,
  diffProposals,
  formalPropertyErrors,
  type FullReplyRule,
  isObject,
  isText,
  type JsonObject,
  type ProposalDoc,
  type ProposalTurn,
  readBlocks,
  readProposalDoc,
  serializeProposal,
  specErrors,
  taskListErrors,
  toDoc,
} from "../debate-patch";

/** A part an agent drafts (the cross-check only reviews). */
export type DraftPieceId = Exclude<PlanPieceId, "cross_check">;

export interface PieceIssue {
  piece: DraftPieceId;
  text: string;
  requirementIds: string[];
  taskIds: string[];
  propertyIds: string[];
}

/** What must be redone after requirements changed. `broad` = could not tell, so everything. */
export interface Invalidation {
  broad: boolean;
  requirementIds: string[];
  taskIds: string[];
  propertyIds: string[];
}

// ---------------------------------------------------------------------------
// Part state
// ---------------------------------------------------------------------------

/** Fresh state; `formal` is left out of `pieces` when formal verification is off. */
export function createPlanStages(options: { formal: boolean }): PlanStages {
  const ids: PlanPieceId[] = ["requirements", ...(options.formal ? (["formal"] as const) : []), "tasks", "cross_check"];
  return {
    pieces: ids.map((id) => ({ id, status: "pending", round: 0, version: 0, openConcerns: [], minorConcerns: [] })),
    draftText: "",
    autoReopens: 0,
    crossRepairs: 0,
    unresolved: [],
  };
}

/** Mark a part locked: bumps version, clears open concerns, reopenedIds. */
export function lockPiece(stages: PlanStages, id: PlanPieceId, by: "consensus" | "synthesizer"): void {
  const piece = stages.pieces.find((p) => p.id === id);
  if (!piece) throw new Error(`Kế hoạch không có phần "${id}" để khoá.`);
  piece.status = "locked";
  piece.version += 1;
  piece.lockedBy = by;
  piece.openConcerns = [];
  delete piece.reopenedIds;
}

// ---------------------------------------------------------------------------
// One part's reply
// ---------------------------------------------------------------------------

const PIECE_RULES: Record<DraftPieceId, FullReplyRule> = {
  requirements: {
    accepts: (value) => isObject(value.spec) || isText(value.specMarkdown),
    missing: "`spec` object",
  },
  formal: { accepts: (value) => Array.isArray(value.formalProperties), missing: "`formalProperties` array" },
  tasks: { accepts: (value) => Array.isArray(value.tasks), missing: "`tasks` array" },
};

const PIECE_KEYS: Record<DraftPieceId, readonly string[]> = {
  requirements: ["spec", "specMarkdown", "specTitle"],
  formal: ["formalProperties"],
  tasks: ["tasks"],
};

const DRAFT_PIECES: readonly DraftPieceId[] = ["requirements", "formal", "tasks"];

function pieceContent(doc: ProposalDoc, piece: DraftPieceId): ProposalDoc["spec"] | JsonObject[] {
  if (piece === "requirements") return doc.spec;
  return piece === "formal" ? doc.formalProperties : doc.tasks;
}

function lockedPieceErrors(piece: DraftPieceId, base: ProposalDoc, next: ProposalDoc, sent: JsonObject): string[] {
  return DRAFT_PIECES.filter(
    (other) =>
      other !== piece &&
      PIECE_KEYS[other].some((key) => sent[key] !== undefined && sent[key] !== null) &&
      canonicalJson(pieceContent(next, other)) !== canonicalJson(pieceContent(base, other)),
  ).map((other) => `The \`${other}\` part is locked and cannot be changed here; send only the \`${piece}\` part.`);
}

/** Merge a reopened list: units outside `reopenedIds` keep their place and content. */
function mergeReopened(
  base: readonly JsonObject[],
  next: readonly JsonObject[],
  reopenedIds: readonly string[],
  keepAbsent: boolean,
  errors: string[],
): JsonObject[] {
  const nextById = new Map(next.map((unit) => [unit.id, unit]));
  const reopened = new Set<unknown>(reopenedIds);
  const merged: JsonObject[] = [];
  for (const unit of base) {
    const sent = nextById.get(unit.id);
    if (reopened.has(unit.id)) {
      if (sent) merged.push(sent);
      continue;
    }
    merged.push(unit);
    if (sent ? canonicalJson(sent) !== canonicalJson(unit) : !keepAbsent) {
      errors.push(`"${unit.id}" is locked and must stay unchanged; only these may change: ${reopenedIds.join(", ") || "(none)"}.`);
    }
  }
  const baseIds = new Set(base.map((unit) => unit.id));
  return [...merged, ...next.filter((unit) => !baseIds.has(unit.id))];
}

function pieceErrors(piece: DraftPieceId, doc: ProposalDoc, sent: JsonObject, formal: boolean): string[] {
  if (piece === "requirements") {
    const errors = specErrors(doc.spec);
    if (errors.length === 0 && planRequirementIds(doc).length === 0) {
      errors.push("The spec must define at least one requirement id such as REQ-1.");
    }
    return errors;
  }
  const units = piece === "tasks" ? doc.tasks : doc.formalProperties;
  const errors = units
    .filter((unit) => "..." in unit)
    .map((unit) => `"${unit.id}" still has the "..." placeholder; send every field.`);
  if (piece === "tasks") {
    errors.push(...taskListErrors(doc.tasks, formal));
    errors.push(...dependencyCycles(doc.tasks).map((cycle) => `\`dependsOn\` has a cycle: ${cycle.join(" -> ")}.`));
    return errors;
  }
  const explicitlyEmpty = Array.isArray(sent.formalProperties) && sent.formalProperties.length === 0;
  if (units.length === 0 && !explicitlyEmpty) {
    errors.push("There are no formal properties; if none are needed, send `formalProperties` as an explicit `[]`.");
  }
  return [...errors, ...formalPropertyErrors(units)];
}

/**
 * Resolve a drafter's reply for one part against the whole draft (`draftText`).
 * Accepts `<ade_proposal>` or `<ade_patch>` holding only that part's fields
 * (requirements: summary+spec, formal: formalProperties, tasks: tasks; `summary` is allowed everywhere
 * but only `requirements` changes it). Touching another part, or an existing id outside `reopenedIds`,
 * makes the turn invalid. The returned text/doc is the whole plan with only this part replaced.
 */
export function resolvePieceTurn(
  piece: DraftPieceId,
  raw: string,
  draftText: string,
  options: { formal: boolean; reopenedIds?: readonly string[] },
): ProposalTurn {
  const previous = readProposalDoc(draftText);
  if (!previous && draftText.trim()) return { kind: "invalid", errors: ["The saved plan draft is not readable."] };
  const base: ProposalDoc = previous ?? { summary: "", spec: null, tasks: [], formalProperties: [] };

  const blocks = readBlocks(raw, PIECE_RULES[piece]);
  const sent = blocks.full ?? blocks.patch;
  if (!sent) {
    const errors = blocks.errors.length > 0 ? blocks.errors : ["The reply has no readable <ade_proposal> or <ade_patch> block."];
    return { kind: "invalid", errors };
  }
  const kind = blocks.full ? "full" : "patch";
  if (kind === "patch" && !previous) return { kind: "invalid", errors: ["There is no previous draft to patch."] };

  const reply = kind === "full" ? toDoc(sent, raw) : applyPatch(base, sent);
  const errors = [...reply.errors];
  if (errors.length === 0) errors.push(...lockedPieceErrors(piece, base, reply.doc, sent));

  const doc: ProposalDoc = { ...base };
  if (!base.summary || (piece === "requirements" && isText(sent.summary))) doc.summary = reply.doc.summary;
  if (piece === "requirements") doc.spec = reply.doc.spec;
  else {
    const key = piece === "tasks" ? "tasks" : "formalProperties";
    doc[key] = options.reopenedIds
      ? mergeReopened(base[key], reply.doc[key], options.reopenedIds, kind === "full", errors)
      : reply.doc[key];
  }
  if (errors.length === 0) errors.push(...pieceErrors(piece, doc, sent, options.formal));
  if (errors.length > 0) return { kind: "invalid", errors };

  const before = pieceContent(base, piece);
  const isFirstDraft = Array.isArray(before) ? before.length === 0 : before === null;
  return { kind, text: serializeProposal(doc), doc, changes: isFirstDraft ? null : diffProposals(base, doc) };
}

// ---------------------------------------------------------------------------
// Requirement ids
// ---------------------------------------------------------------------------

const ID = String.raw`(?:REQ|FR|NFR|SPEC|AC)[-_]\d+(?:[.-]\d+)*`;
const MARKUP = "[*_`\\[\\]()]*";
const RANGE = new RegExp(String.raw`\b([A-Z]+[-_])(\d+)${MARKUP}\s*(?:(?:[-–—…]|\.{2,3}|to|through|đến)\s*${MARKUP}\1|\.{2,3})(\d+)\b`, "gi");
const LEADING_IDS = new RegExp(String.raw`^(?:\[[ x]\]\s*)?[\s|*_\x60\[(]*(${ID}(?:${MARKUP}\s*(?:[,/&+–—…-]|\.{2,3}|and|và|to|đến)\s*${MARKUP}${ID})*)${MARKUP}\s*(.?)`, "i");
const LABELLED_ID = new RegExp(String.raw`^[^:]*?\b(${ID})${MARKUP}\s*:`, "i");

/** Ids named in a text, including those inside a range such as "REQ-1 đến REQ-4". */
function mentionedIds(text: string): string[] {
  const ids = new Set(extractSpecRequirementIds(text));
  for (const [, prefix, from, to] of text.matchAll(RANGE)) {
    const last = Math.min(Number(to), Number(from) + 100);
    for (let n = Number(from); n <= last; n++) ids.add(`${prefix!.toUpperCase()}${n}`);
  }
  return [...ids];
}

interface SpecLine {
  kind: "heading" | "item" | "row" | "text";
  /** Heading level, or the indentation of any other line. */
  depth: number;
  text: string;
  afterBlank: boolean;
}

function readSpecLines(markdown: string): SpecLine[] {
  const lines: SpecLine[] = [];
  const isFenced = createFenceTracker();
  let afterBlank = true;
  for (const line of markdown.split("\n")) {
    const fenced = isFenced(line);
    const text = line.trim().replace(/\s+/g, " ").replace(/-{3,}/g, "---");
    if (!text) {
      afterBlank = true;
      continue;
    }
    const depth = /^\s*/.exec(line)![0].replace(/\t/g, "    ").length;
    const heading = fenced ? null : /^(#{1,6}) (.+)$/.exec(text);
    const item = fenced ? null : /^(?:[-*+]|\d+[.)]) (.+)$/.exec(text);
    if (heading) lines.push({ kind: "heading", depth: heading[1]!.length, text: heading[2]!, afterBlank });
    else if (item) lines.push({ kind: "item", depth, text: item[1]!, afterBlank });
    else lines.push({ kind: !fenced && text.startsWith("|") ? "row" : "text", depth, text, afterBlank });
    afterBlank = false;
  }
  return lines;
}

/** Ids a line introduces, unlike ids it only refers to. Acceptance criteria ids are not requirements. */
function definedIds(line: SpecLine): string[] {
  const leading = LEADING_IDS.exec(line.text);
  let ids: string[] = [];
  // A wrapped sentence may start with an id, so plain text needs a separator after it.
  if (leading && (line.kind !== "text" || /[:.–—-]/.test(leading[2]!))) ids = mentionedIds(leading[1]!);
  else if (line.kind !== "text") ids = mentionedIds(LABELLED_ID.exec(line.text)?.[1] ?? "");
  return ids.filter((id) => !id.startsWith("AC"));
}

function requirementsSectionLines(lines: readonly SpecLine[]): SpecLine[] {
  const inside: SpecLine[] = [];
  let level = 0;
  for (const line of lines) {
    if (line.kind === "heading" && (level === 0 || line.depth <= level)) {
      const title = line.text.normalize("NFC").toLowerCase();
      const opens = /requirement|yêu cầu/.test(title) && !/out[- ]of[- ]scope|ngoài phạm vi/.test(title);
      level = opens && definedIds(line).length === 0 ? line.depth : 0;
    } else if (level > 0) inside.push(line);
  }
  return inside;
}

/** REQ-* ids defined by the spec of the plan. */
export function planRequirementIds(doc: ProposalDoc): string[] {
  const lines = readSpecLines(doc.spec?.markdown ?? "");
  const section = requirementsSectionLines(lines);
  const mentioned = (from: readonly SpecLine[]) => from.flatMap((l) => mentionedIds(l.text)).filter((id) => !id.startsWith("AC"));
  for (const find of [
    () => section.flatMap(definedIds),
    () => lines.flatMap(definedIds),
    () => mentioned(section),
    () => mentioned(lines),
  ]) {
    const ids = [...new Set(find())];
    if (ids.length > 0) return ids;
  }
  return [];
}

/**
 * A person's request at the plan gate. Ids the plan does not have stay in: they may name a requirement
 * to add, and `invalidatedBy` opens everything when they turn out to be unknown.
 */
export function humanReopenFromNote(note: string): PlanReopen {
  return { by: "human", requirementIds: mentionedIds(note), reason: note };
}

/** Requirement ids a task or property is linked to, by its id list or its text. */
function linkedIds(unit: JsonObject): string[] {
  const fields = ["requirementIds", "specRequirements", "requirements", "title", "description", "acceptanceCriteria", "statement"];
  return mentionedIds(fields.map((field) => allText(unit[field])).join("\n"));
}

// ---------------------------------------------------------------------------
// Invalidation
// ---------------------------------------------------------------------------

/** Spec text by requirement id; text that belongs to no known requirement is under "". */
function textByRequirement(markdown: string, known: ReadonlySet<string>): Map<string, string> {
  const texts = new Map<string, string>();
  const lastPath = new Map<string, string>();
  const headings: { depth: number; ids: string[]; text: string }[] = [];
  /** List items (and `REQ-1: ...` paragraphs) the current line is nested in. */
  let owners: { depth: number; ids: string[] }[] = [];
  const knownIn = (text: string) => mentionedIds(text).filter((id) => known.has(id));

  readSpecLines(markdown).forEach((line, index) => {
    const own = knownIn(line.text);
    // The first `# ` line is the title of the document.
    if (index === 0 && line.kind === "heading" && line.depth === 1 && own.length === 0) return;
    const defines = definedIds(line).length > 0;

    if (line.kind === "heading") {
      owners = [];
      while (headings.length > 0 && headings.at(-1)!.depth >= line.depth) headings.pop();
    } else if (line.kind !== "text" || defines || line.afterBlank) {
      owners = owners.filter((owner) => owner.depth < line.depth);
    }
    const path = headings.filter((h) => h.ids.length === 0).map((h) => h.text).join(" / ");
    const ids = new Set([...headings.flatMap((h) => h.ids), ...owners.flatMap((o) => o.ids), ...own]);
    if (line.kind === "heading") headings.push({ depth: line.depth, ids: defines ? own : [], text: line.text });
    else if (line.kind === "item" || (line.kind === "text" && defines)) owners.push({ depth: line.depth, ids: own });

    for (const id of ids.size > 0 ? ids : [""]) {
      const moved = lastPath.get(id) !== path ? `\n[${path}]` : "";
      lastPath.set(id, path);
      texts.set(id, `${texts.get(id) ?? ""}${moved}${line.kind === "text" ? " " : "\n"}${line.text}`);
    }
  });
  return texts;
}

/**
 * Tasks and properties to redo after the requirements went from `before` to `after`.
 * Covers the reopened ids plus every requirement whose text really changed.
 */
export function invalidatedBy(before: ProposalDoc, after: ProposalDoc, reopen: PlanReopen): Invalidation {
  const current = new Set(planRequirementIds(after));
  const known = new Set([...planRequirementIds(before), ...current]);
  const oldTexts = textByRequirement(before.spec?.markdown ?? "", known);
  const newTexts = textByRequirement(after.spec?.markdown ?? "", known);
  const asked = mentionedIds(reopen.requirementIds.join("\n"));

  // An id nobody knows means the request may be about anything.
  if (asked.length === 0 || asked.some((id) => !known.has(id)) || oldTexts.get("") !== newTexts.get("")) {
    return {
      broad: true,
      requirementIds: [...known],
      taskIds: after.tasks.map((task) => String(task.id)),
      propertyIds: after.formalProperties.map((property) => String(property.id)),
    };
  }

  const changed = new Set([...known].filter((id) => asked.includes(id) || oldTexts.get(id) !== newTexts.get(id)));
  const links = (unit: JsonObject) => linkedIds(unit).filter((id) => known.has(id));
  const mustRedo = (unit: JsonObject) => {
    const ids = links(unit);
    return ids.length === 0 || ids.some((id) => changed.has(id));
  };
  // A task whose every requirement is gone will be dropped, so tasks built on it change too.
  const surviving = new Set<unknown>([FORMAL_TASK_ID]);
  for (const task of after.tasks) {
    const ids = links(task);
    if (ids.length === 0 || ids.some((id) => current.has(id))) surviving.add(task.id);
  }
  const lostDependency = (task: JsonObject) => Array.isArray(task.dependsOn) && task.dependsOn.some((dep) => !surviving.has(dep));
  return {
    broad: false,
    requirementIds: [...changed],
    taskIds: after.tasks.filter((task) => mustRedo(task) || lostDependency(task)).map((task) => String(task.id)),
    propertyIds: after.formalProperties.filter(mustRedo).map((property) => String(property.id)),
  };
}

// ---------------------------------------------------------------------------
// Cross-check
// ---------------------------------------------------------------------------

/** Each cycle as a closed path of task ids: a, b, a. */
function dependencyCycles(tasks: readonly JsonObject[]): string[][] {
  const dependencies = new Map(
    tasks.map((task) => [String(task.id), Array.isArray(task.dependsOn) ? task.dependsOn.filter(isText) : []]),
  );
  const done = new Set<string>();
  const path: string[] = [];
  const cycles: string[][] = [];
  const visit = (id: string) => {
    const start = path.indexOf(id);
    if (start >= 0) {
      cycles.push([...path.slice(start), id]);
      return;
    }
    if (done.has(id)) return;
    path.push(id);
    for (const dep of dependencies.get(id) ?? []) visit(dep);
    path.pop();
    done.add(id);
  };
  for (const id of dependencies.keys()) visit(id);
  return cycles;
}

/** Entries of `requirementIds` that the spec does not define. */
function unknownRequirementIds(unit: JsonObject, known: ReadonlySet<string>): string[] {
  const entries = Array.isArray(unit.requirementIds) ? unit.requirementIds.filter(isText) : [];
  const ids = entries.flatMap((entry) => {
    const found = mentionedIds(entry);
    return found.length > 0 ? found : [entry.trim()];
  });
  return [...new Set(ids)].filter((id) => !known.has(id));
}

/** Why the task's target cannot be used, or null. Matching itself is left to normalizeTaskList. */
function targetProblem(task: JsonObject, targets: readonly WorkspaceTargetInput[]): string | null {
  const asked = [task.targetCwd, task.targetWorkspaceId].filter(isText).map((value) => value.trim());
  const eligible = targets.filter(isExecutionTarget);
  if (eligible.length === 0) return "không có workspace nào được phép thực thi";
  if (asked.length === 0) return null;
  let matched = true;
  normalizeTaskList([task], [...targets], false, "check", { onWarning: () => (matched = false) });
  if (matched) return null;
  const docsOnly = targets.some(
    (t) => !isExecutionTarget(t) && [t.cwd, t.workspaceId, t.projectName, t.name].some((name) => asked.includes(name)),
  );
  const reason = docsOnly ? "là workspace chỉ chứa tài liệu (docs_only)" : "không thuộc workspace nào của run";
  return `targetCwd "${asked[0]}" ${reason}; hãy dùng một trong: ${eligible.map((t) => t.cwd).join(", ")}`;
}

/** Code-level consistency checks of the whole plan; each issue names the part that must fix it. */
export function crossCheckPlan(
  doc: ProposalDoc,
  targets: readonly WorkspaceTargetInput[],
  options: { formal: boolean },
): PieceIssue[] {
  const issues: PieceIssue[] = [];
  const report = (piece: DraftPieceId, text: string, ids: Partial<Omit<PieceIssue, "piece" | "text">>) =>
    issues.push({ piece, text, requirementIds: [], taskIds: [], propertyIds: [], ...ids });

  const defined = planRequirementIds(doc);
  // Acceptance criteria may carry ids of their own; pointing at one is fine.
  const known = new Set([...defined, ...mentionedIds(doc.spec?.markdown ?? "").filter((id) => id.startsWith("AC"))]);
  // ADE drops proposed `kind: "formal"` tasks and inserts its own.
  const tasks = doc.tasks.filter((task) => task.kind !== "formal");

  const covered = new Set(tasks.flatMap(linkedIds));
  for (const id of defined) {
    if (!covered.has(id)) report("tasks", `Yêu cầu ${id} chưa có task nào thực hiện.`, { requirementIds: [id] });
  }

  const taskIds = new Set<unknown>([...tasks.map((task) => task.id), ...(options.formal ? [FORMAL_TASK_ID] : [])]);
  for (const task of tasks) {
    const id = String(task.id);
    const name = `Task "${id}"`;
    const unknown = unknownRequirementIds(task, known);
    if (unknown.length > 0) {
      report("tasks", `${name} trỏ tới yêu cầu không có trong đặc tả: ${unknown.join(", ")}.`, { requirementIds: unknown, taskIds: [id] });
    }
    const target = targetProblem(task, targets);
    if (target) report("tasks", `${name}: ${target}.`, { taskIds: [id] });
    if (task.dependsOn === undefined || task.dependsOn === null) continue;
    if (!Array.isArray(task.dependsOn)) {
      report("tasks", `${name}: dependsOn phải là danh sách id task.`, { taskIds: [id] });
      continue;
    }
    const missing = (task.dependsOn as unknown[]).filter((dep) => !taskIds.has(dep));
    if (missing.length > 0) {
      const list = missing.map((dep) => (typeof dep === "string" ? dep : JSON.stringify(dep))).join(", ");
      report("tasks", `${name} phụ thuộc vào task không tồn tại: ${list}.`, { taskIds: [id] });
    }
  }
  for (const cycle of dependencyCycles(tasks)) {
    report("tasks", `Các task phụ thuộc vòng: ${cycle.join(" → ")}.`, { taskIds: cycle.slice(0, -1) });
  }

  if (!options.formal) return issues;
  for (const property of doc.formalProperties) {
    const id = String(property.id);
    const unknown = unknownRequirementIds(property, known);
    if (unknown.length > 0) {
      report("formal", `Tính chất "${id}" trỏ tới yêu cầu không có trong đặc tả: ${unknown.join(", ")}.`, {
        requirementIds: unknown,
        propertyIds: [id],
      });
    } else if (linkedIds(property).length === 0) {
      report("formal", `Tính chất "${id}" chưa gắn với yêu cầu nào; hãy ghi requirementIds.`, { propertyIds: [id] });
    }
  }
  return issues;
}
