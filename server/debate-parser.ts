import {
  type DebateVerdict,
  firstExecutionTarget,
  type MinorConcern,
  isExecutionTarget,
  type SpecMode,
  type SpecSeed,
  type WorkspaceTargetInput,
  type WorkspaceTaskPlan,
} from "../shared/contracts";
import { MAX_TASK_PARTS, type TaskPart } from "../shared/forum";
import {
  type ConformanceMode,
  type FormalProperty,
  type FormalPropertyState,
} from "../shared/formal";
import { normalizeTaskFiles } from "./fast-plan";
import { normalizeFormalProperties } from "./formal";

export const MAX_SPEC_MARKDOWN_CHARS = 24_000;
export const MAX_PROMPT_SPEC_CHARS = 8_000;

export interface ParsedSpec {
  title: string;
  markdown: string;
}

export interface ParsedProposal {
  summary: string;
  spec: ParsedSpec | null;
  tasks: WorkspaceTaskPlan[];
  /** Properties to prove about the model (only when formal verification is on). */
  formalProperties: FormalProperty[];
  warnings: string[];
}

/** Units that differ between two proposals. Labels are `spec:<heading>`, `task:<id>`, `property:<id>`. */
export interface ProposalChanges {
  added: string[];
  changed: string[];
  removed: string[];
  /** REQ-* ids present before and absent after. */
  removedRequirementIds: string[];
}

export interface ParsedCritique {
  verdict: "CONSENSUS" | "CONCERNS";
  summary: string;
  /** Texts of the blocking concerns. */
  concerns: string[];
  /** Non-blocking concerns; they never open another debate round. */
  minorConcerns: MinorConcern[];
  suggestions: string[];
}

export interface ParsedReview {
  verdict: "APPROVED" | "CHANGES_REQUESTED";
  summary: string;
  issues: string[];
  /** Reviewer's model↔code verdict per formal property id ("ok" | "mismatch"). */
  conformance?: Record<string, "ok" | "mismatch">;
}

/** Every opening/closing tag pairing, shortest first per opening tag, so quoted tags cannot hide the block. */
function taggedSpans(raw: string, tagName: string): string[] {
  const closings = [...raw.matchAll(new RegExp(`</${tagName}>`, "gi"))].map((m) => m.index);
  return [...raw.matchAll(new RegExp(`<${tagName}>`, "gi"))].flatMap((m) => {
    const start = m.index + m[0].length;
    return closings.filter((end) => end > start).map((end) => raw.slice(start, end).trim());
  });
}

export function extractTaggedOrJson(raw: string, tagName: string): unknown | null {
  const tagRegex = new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`, "i");
  const tagMatch = raw.match(tagRegex);
  const candidate = tagMatch?.[1]?.trim();

  const candidates: string[] = [];
  if (candidate) candidates.push(candidate);
  if (tagName === "ade_critic") candidates.push(...taggedSpans(raw, tagName).filter((x) => x && x !== candidate));

  const fencedMatches = raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi);
  for (const m of fencedMatches) {
    if (m[1]?.trim()) candidates.push(m[1].trim());
  }

  for (const text of candidates) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      const start = text.indexOf("{");
      const end = text.lastIndexOf("}");
      if (start !== -1 && end > start) {
        try {
          return JSON.parse(text.slice(start, end + 1)) as unknown;
        } catch {
          // continue trying
        }
      }
    }
  }
  return null;
}

const SPEC_REQ_ID_PATTERN = /\b(?:REQ|FR|NFR|SPEC|AC)[-_]\d+(?:[.-]\d+)*\b/gi;

/** Cap specification markdown to a bounded character length with a truncation marker. */
export function capSpecMarkdown(markdown: string, maxChars = MAX_SPEC_MARKDOWN_CHARS): string {
  const trimmed = markdown.trim();
  if (!trimmed || maxChars <= 0) return "";
  if (trimmed.length <= maxChars) return trimmed;
  const suffix = "\n...[truncated]";
  if (maxChars <= suffix.length) {
    return trimmed.slice(0, maxChars);
  }
  return `${trimmed.slice(0, maxChars - suffix.length).trimEnd()}${suffix}`;
}

/** Extract unique requirement IDs (e.g. REQ-1, FR-2, NFR-1) from spec markdown or task text. */
export function extractSpecRequirementIds(text: string): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const match of text.matchAll(SPEC_REQ_ID_PATTERN)) {
    const normalized = match[0].toUpperCase();
    if (!seen.has(normalized)) {
      seen.add(normalized);
      ids.push(normalized);
    }
  }
  return ids;
}

function parseProposalSpec(
  obj: Record<string, unknown>,
  fallbackTitle: string,
  maxSpecChars: number,
): ParsedSpec | null {
  let rawTitle = "";
  let rawMarkdown = "";

  if (obj.spec && typeof obj.spec === "object" && !Array.isArray(obj.spec)) {
    const specObj = obj.spec as Record<string, unknown>;
    if (typeof specObj.title === "string") rawTitle = specObj.title;
    if (typeof specObj.markdown === "string") rawMarkdown = specObj.markdown;
  }

  if (!rawMarkdown.trim() && typeof obj.specMarkdown === "string") {
    rawMarkdown = obj.specMarkdown;
  }
  if (!rawTitle.trim() && typeof obj.specTitle === "string") {
    rawTitle = obj.specTitle;
  }

  const markdown = capSpecMarkdown(rawMarkdown, maxSpecChars);
  if (!markdown) return null;

  const derivedTitle = fallbackTitle.split("\n")[0]?.slice(0, 64).trim() || "Specification";
  const title = rawTitle.trim() || derivedTitle;
  return { title, markdown };
}

export function formatSpecSection(
  spec: { title?: string; markdown: string } | null | undefined,
  maxSpecChars = MAX_PROMPT_SPEC_CHARS,
  heading = "Specification",
): string {
  const markdown = spec?.markdown ? capSpecMarkdown(spec.markdown, maxSpecChars) : "";
  if (!markdown) return "";
  const titleSuffix = spec?.title?.trim() ? ` (${spec.title.trim()})` : "";
  return `## ${heading}${titleSuffix}\n${markdown}`;
}

export interface NormalizeTaskOptions {
  specMarkdown?: string;
  onWarning?: (message: string) => void;
}

export interface ParseProposalOptions {
  specMode?: SpecMode;
  maxSpecChars?: number;
  /** Parse `formalProperties` (formal verification on). */
  formal?: boolean;
  onWarning?: (message: string) => void;
}

function normalizeTaskAcceptanceCriteria(
  obj: Record<string, unknown>,
  title: string,
  description: string,
  specReqIds: readonly string[],
  singleTaskFallback: boolean,
): string[] {
  const rawCriteria = Array.isArray(obj.acceptanceCriteria)
    ? obj.acceptanceCriteria.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : [];

  if (specReqIds.length === 0) {
    return rawCriteria.length > 0 ? rawCriteria : ["All checks and documentation requirements pass."];
  }

  const specReqSet = new Set(specReqIds);
  const linkedReqIds: string[] = [];
  const addLinkedId = (id: string) => {
    const upper = id.toUpperCase();
    if (!linkedReqIds.includes(upper)) {
      linkedReqIds.push(upper);
    }
  };

  for (const field of [obj.requirementIds, obj.specRequirements, obj.requirements]) {
    if (!Array.isArray(field)) continue;
    for (const item of field) {
      if (typeof item !== "string" || !item.trim()) continue;
      const extracted = extractSpecRequirementIds(item);
      if (extracted.length > 0) {
        extracted.forEach(addLinkedId);
      } else {
        const candidate = item.trim().toUpperCase();
        if (specReqSet.has(candidate)) addLinkedId(candidate);
      }
    }
  }

  for (const id of extractSpecRequirementIds(`${title}\n${description}`)) {
    if (specReqSet.has(id)) addLinkedId(id);
  }

  if (linkedReqIds.length === 0 && singleTaskFallback) {
    const existingText = rawCriteria.join("\n").toUpperCase();
    const hasAnySpecRef = specReqIds.some((id) => existingText.includes(id));
    if (!hasAnySpecRef) {
      specReqIds.forEach(addLinkedId);
    }
  }

  const existingCriteriaUpper = rawCriteria.join("\n").toUpperCase();
  const missingReqIds = linkedReqIds.filter((id) => !existingCriteriaUpper.includes(id));

  if (rawCriteria.length === 0) {
    if (missingReqIds.length > 0) {
      return [`Satisfies spec requirements: ${missingReqIds.join(", ")}.`];
    }
    return ["All checks and documentation requirements pass."];
  }

  if (missingReqIds.length > 0) {
    return [...rawCriteria, `Traces to spec requirements: ${missingReqIds.join(", ")}.`];
  }
  return rawCriteria;
}

/**
 * Normalize an optional `parts` array from a proposed task. Returns undefined when
 * the task has no (valid) parts; at most MAX_TASK_PARTS parts are kept with ids `part-N`.
 */
export function normalizeTaskParts(rawParts: unknown): TaskPart[] | undefined {
  if (!Array.isArray(rawParts)) return undefined;
  const parts: TaskPart[] = [];
  for (const entry of rawParts) {
    if (parts.length >= MAX_TASK_PARTS) break;
    let title = "";
    let description = "";
    if (typeof entry === "string") {
      title = entry.trim();
      description = title;
    } else if (entry && typeof entry === "object") {
      const obj = entry as Record<string, unknown>;
      title = typeof obj.title === "string" ? obj.title.trim() : "";
      description = typeof obj.description === "string" ? obj.description.trim() : "";
      if (!title) title = description.split("\n")[0]?.slice(0, 80) ?? "";
      if (!description) description = title;
    }
    if (!title) continue;
    parts.push({ id: `part-${parts.length + 1}`, title, description });
  }
  return parts.length > 0 ? parts : undefined;
}

/** Parts to execute for a task: its declared parts, or a single implicit part covering the whole task. */
export function resolveTaskParts(task: Pick<WorkspaceTaskPlan, "title" | "description" | "parts">): TaskPart[] {
  if (task.parts && task.parts.length > 0) return task.parts;
  return [{ id: "part-1", title: task.title, description: task.description }];
}

export const TASK_PARTS_INSTRUCTION =
  "Split each non-trivial task into 2–5 ordered, independently verifiable `parts` (`[{ \"title\", \"description\" }]`). Executors post each part to the run forum and a reviewer critiques finished parts while the executor continues with the next one.";

export function normalizeTaskList(
  rawTasks: unknown,
  targets: WorkspaceTargetInput[],
  autoCreateWorktree: boolean,
  runSlug: string,
  options?: NormalizeTaskOptions,
): WorkspaceTaskPlan[] {
  const executionTargets = targets.filter(isExecutionTarget);
  const fallbackTarget = firstExecutionTarget(targets);
  if (!fallbackTarget) {
    throw new Error('At least one execution-eligible ("full") target workspace is required.');
  }

  const specReqIds = options?.specMarkdown ? extractSpecRequirementIds(options.specMarkdown) : [];

  if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
    return [
      {
        id: "task-1",
        title: "Execute agreed plan",
        description: "Execute the agreed plan in the primary workspace.",
        targetCwd: fallbackTarget.cwd,
        targetWorkspaceId: fallbackTarget.workspaceId,
        useWorktree: autoCreateWorktree && fallbackTarget.isGit,
        branchName: `ade/${runSlug}-task-1`,
        acceptanceCriteria:
          specReqIds.length > 0
            ? [`Changes match the agreed plan, documentation, and spec requirements (${specReqIds.join(", ")}).`]
            : ["Changes match the agreed plan and documentation."],
        dependsOn: [],
      },
    ];
  }

  return rawTasks.map((entry, idx) => {
    const obj = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
    const id =
      typeof obj.id === "string" && obj.id.trim()
        ? obj.id.trim().replace(/[^a-zA-Z0-9_-]/g, "-")
        : `task-${idx + 1}`;
    const title =
      typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : `Task ${idx + 1}`;
    const description =
      typeof obj.description === "string" && obj.description.trim()
        ? obj.description.trim()
        : title;

    const rawCwd = typeof obj.targetCwd === "string" ? obj.targetCwd.trim() : "";
    const rawWorkspaceId = typeof obj.targetWorkspaceId === "string" ? obj.targetWorkspaceId.trim() : "";
    const explicitMatch =
      (rawCwd ? executionTargets.find((t) => t.cwd === rawCwd) : undefined) ??
      (rawWorkspaceId ? executionTargets.find((t) => t.workspaceId === rawWorkspaceId) : undefined) ??
      (rawCwd ? executionTargets.find((t) => t.projectName === rawCwd || t.name === rawCwd) : undefined);

    if (!explicitMatch) {
      const docsOnlyMatch = targets.find(
        (t) =>
          !isExecutionTarget(t) &&
          ((rawCwd && (t.cwd === rawCwd || t.projectName === rawCwd || t.name === rawCwd)) ||
            (rawWorkspaceId && t.workspaceId === rawWorkspaceId)),
      );
      if (docsOnlyMatch) {
        options?.onWarning?.(
          `Task "${title}" targeted docs_only workspace "${docsOnlyMatch.projectName}/${docsOnlyMatch.name}" (${docsOnlyMatch.cwd}); falling back to execution target ${fallbackTarget.cwd}.`,
        );
      } else if (rawCwd || rawWorkspaceId) {
        options?.onWarning?.(
          `Task "${title}" could not match execution target (${rawCwd || rawWorkspaceId}); falling back to execution target ${fallbackTarget.cwd}.`,
        );
      } else if (targets.length > 1) {
        options?.onWarning?.(
          `Task "${title}" omitted target workspace; falling back to execution target ${fallbackTarget.cwd}.`,
        );
      }
    }

    const matchedTarget = explicitMatch ?? fallbackTarget;
    const useWorktree =
      matchedTarget.isGit &&
      autoCreateWorktree &&
      (typeof obj.useWorktree === "boolean" ? obj.useWorktree : true);
    const rawBranch =
      typeof obj.branchName === "string" && obj.branchName.trim()
        ? obj.branchName.trim().replace(/[^a-zA-Z0-9/_-]/g, "-")
        : `ade/${runSlug}-${id}`;
    const acceptanceCriteria = normalizeTaskAcceptanceCriteria(
      obj,
      title,
      description,
      specReqIds,
      rawTasks.length === 1,
    );
    const dependsOn = Array.isArray(obj.dependsOn)
      ? obj.dependsOn.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [];
    const parts = normalizeTaskParts(obj.parts);
    const files = normalizeTaskFiles(obj.files, matchedTarget.cwd);
    const linkedRequirementIds = Array.from(
      new Set(
        [
          ...(Array.isArray(obj.requirementIds) ? obj.requirementIds : []),
          `${title}\n${description}\n${acceptanceCriteria.join("\n")}`,
        ]
          .filter((x): x is string => typeof x === "string")
          .flatMap((x) => extractSpecRequirementIds(x)),
      ),
    );
    const kind = obj.kind === "formal" ? ("formal" as const) : undefined;

    return {
      id,
      title,
      description,
      targetCwd: matchedTarget.cwd,
      targetWorkspaceId: matchedTarget.workspaceId,
      useWorktree,
      ...(useWorktree ? { branchName: rawBranch } : {}),
      acceptanceCriteria,
      dependsOn,
      ...(parts ? { parts } : {}),
      ...(files ? { files } : {}),
      ...(kind ? { kind } : {}),
      ...(linkedRequirementIds.length > 0 ? { requirementIds: linkedRequirementIds } : {}),
    };
  });
}

export function parseProposalOutput(
  rawText: string,
  targets: WorkspaceTargetInput[],
  autoCreateWorktree: boolean,
  runSlug: string,
  options?: ParseProposalOptions,
): ParsedProposal {
  const warnings: string[] = [];
  const collectWarning = (msg: string) => {
    warnings.push(msg);
    options?.onWarning?.(msg);
  };

  const parsed =
    extractTaggedOrJson(rawText, "ade_proposal") ??
    extractTaggedOrJson(rawText, "ade_plan");

  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    const summary =
      typeof obj.summary === "string" && obj.summary.trim()
        ? obj.summary.trim()
        : rawText.slice(0, 400).trim();
    const spec =
      options?.specMode === "off"
        ? null
        : parseProposalSpec(obj, summary, options?.maxSpecChars ?? MAX_SPEC_MARKDOWN_CHARS);
    const tasks = normalizeTaskList(obj.tasks, targets, autoCreateWorktree, runSlug, {
      specMarkdown: spec?.markdown,
      onWarning: collectWarning,
    }).filter((t) => t.kind !== "formal"); // ADE inserts the formal task itself
    const formalProperties = options?.formal ? normalizeFormalProperties(obj.formalProperties) : [];
    if (options?.formal && formalProperties.length === 0) {
      collectWarning("Formal verification is on but the plan lists no `formalProperties`; no proofs will run.");
    }
    return { summary, spec, tasks, formalProperties, warnings };
  }

  return {
    summary: rawText.slice(0, 400).trim() || "Proposal generated.",
    spec: null,
    tasks: normalizeTaskList([], targets, autoCreateWorktree, runSlug, {
      onWarning: collectWarning,
    }),
    formalProperties: [],
    warnings,
  };
}

export function normalizeIdList(raw: unknown, normalize: (id: string) => string): string[] {
  const items = Array.isArray(raw) ? raw : [raw];
  const ids = items.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
  return Array.from(new Set(ids.map((id) => normalize(id.trim()))));
}

/** Split critic concerns by severity; anything not clearly `minor` is blocking. */
function splitConcerns(raw: unknown): { blocking: string[]; minor: MinorConcern[] } {
  const blocking: string[] = [];
  const minor: MinorConcern[] = [];
  const entries = Array.isArray(raw) ? raw : [raw];
  for (const entry of entries) {
    if (entry === null || entry === undefined) continue;
    if (typeof entry === "string") {
      if (entry.trim()) blocking.push(entry);
      continue;
    }
    if (typeof entry !== "object" || Array.isArray(entry)) {
      blocking.push(JSON.stringify(entry));
      continue;
    }
    const obj = entry as Record<string, unknown>;
    if (typeof obj.text !== "string") {
      blocking.push(JSON.stringify(entry));
      continue;
    }
    const text = obj.text.trim();
    const isMinor = typeof obj.severity === "string" && obj.severity.trim().toLowerCase() === "minor";
    if (!isMinor) {
      blocking.push(text || JSON.stringify(entry));
    } else if (text) {
      // Same id normalization as normalizeTaskList, so the concern still finds its task.
      const taskIds = normalizeIdList(obj.taskIds, (id) => id.replace(/[^a-zA-Z0-9_-]/g, "-"));
      const requirementIds = normalizeIdList(obj.requirementIds, (id) => id.toUpperCase());
      minor.push({
        text,
        ...(taskIds.length > 0 ? { taskIds } : {}),
        ...(requirementIds.length > 0 ? { requirementIds } : {}),
      });
    }
  }
  return { blocking, minor };
}

export function parseCritiqueOutput(rawText: string): ParsedCritique {
  const parsed = extractTaggedOrJson(rawText, "ade_critic");
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    const rawVerdict = typeof obj.verdict === "string" ? obj.verdict.toUpperCase() : "";
    const { blocking: concerns, minor: minorConcerns } = splitConcerns(obj.concerns);
    const agreed = rawVerdict === "CONSENSUS" || rawVerdict === "APPROVED" || minorConcerns.length > 0;
    const verdict: "CONSENSUS" | "CONCERNS" = agreed && concerns.length === 0 ? "CONSENSUS" : "CONCERNS";
    const summary =
      typeof obj.summary === "string" && obj.summary.trim()
        ? obj.summary.trim()
        : rawText.slice(0, 400).trim();
    const suggestions = Array.isArray(obj.suggestions)
      ? obj.suggestions.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [];
    return { verdict, summary, concerns, minorConcerns, suggestions };
  }

  const looksConsensus = /\bCONSENSUS\b/i.test(rawText) && !/\bCONCERNS\b/i.test(rawText);
  return {
    verdict: looksConsensus ? "CONSENSUS" : "CONCERNS",
    summary: rawText.slice(0, 400).trim() || "Critique completed.",
    concerns: [],
    minorConcerns: [],
    suggestions: [],
  };
}

/** The `conformance` object of a review: a verdict per property id, ids in upper case. */
export function readConformanceVerdicts(raw: unknown): Record<string, "ok" | "mismatch"> {
  const verdicts: Record<string, "ok" | "mismatch"> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return verdicts;
  for (const [id, value] of Object.entries(raw)) {
    if (typeof value !== "string") continue;
    const v = value.trim().toLowerCase();
    verdicts[id.toUpperCase()] = v === "ok" || v === "match" || v === "matches" ? "ok" : "mismatch";
  }
  return verdicts;
}

export function parseReviewOutput(rawText: string): ParsedReview {
  const parsed = extractTaggedOrJson(rawText, "ade_review");
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    const rawVerdict = typeof obj.verdict === "string" ? obj.verdict.toUpperCase() : "";
    const verdict: "APPROVED" | "CHANGES_REQUESTED" =
      rawVerdict === "APPROVED" ? "APPROVED" : "CHANGES_REQUESTED";
    const summary =
      typeof obj.summary === "string" && obj.summary.trim()
        ? obj.summary.trim()
        : rawText.slice(0, 400).trim();
    const issues = Array.isArray(obj.issues)
      ? obj.issues.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [];
    const conformance = readConformanceVerdicts(obj.conformance);
    return {
      verdict,
      summary,
      issues,
      ...(Object.keys(conformance).length > 0 ? { conformance } : {}),
    };
  }

  const approved = /\bAPPROVED\b/i.test(rawText) && !/\bCHANGES_REQUESTED\b/i.test(rawText);
  return {
    verdict: approved ? "APPROVED" : "CHANGES_REQUESTED",
    summary: rawText.slice(0, 400).trim() || "Review completed.",
    issues: [],
  };
}

export function verdictToDebateBadge(verdict: "CONSENSUS" | "CONCERNS"): DebateVerdict {
  return verdict === "CONSENSUS" ? "CONSENSUS" : "CONCERNS";
}

export function buildProposerInitialPrompt(input: {
  goal: string;
  contextBrief: string;
  autoCreateWorktree: boolean;
  specMode?: SpecMode;
  specSeed?: SpecSeed | { title?: string; markdown: string } | null;
  formal?: boolean;
}): string {
  return withFormalProposal(buildProposerInitialPromptBase(input), input.formal);
}

function buildProposerInitialPromptBase(input: {
  goal: string;
  contextBrief: string;
  autoCreateWorktree: boolean;
  specMode?: SpecMode;
  specSeed?: SpecSeed | { title?: string; markdown: string } | null;
}): string {
  const isSpecEmbedded = input.specMode !== "off";
  if (!isSpecEmbedded) {
    return [
      "You are the **Proposer (Lead Architect)** in an Autonomous Debate Engine (ADE) loop.",
      "Do NOT edit files or run destructive commands during the debate phase. Analyze the user's goal and documentation thoroughly.",
      "",
      "## User Goal",
      input.goal,
      "",
      input.contextBrief,
      "",
      "## Instructions",
      "1. Ground your plan strictly in the discovered documentation and target workspace paths above.",
      "2. Break the work into clear, concrete, executable workspace tasks. Use exact `targetCwd` values from Target Workspaces.",
      `3. Worktree isolation preference: ${input.autoCreateWorktree ? "enabled for git repositories" : "disabled"}. ${TASK_PARTS_INSTRUCTION}`,
      "4. At the end of your response, include a valid JSON block inside `<ade_proposal>...</ade_proposal>` with this exact shape:",
      "```json",
      "{",
      '  "summary": "Concise executive summary of the architecture and plan",',
      '  "tasks": [',
      "    {",
      '      "id": "task-1",',
      '      "title": "Short imperative task title",',
      '      "description": "Detailed implementation instructions referencing docs and target files",',
      '      "targetCwd": "/exact/path/from/Target Workspaces",',
      '      "useWorktree": true,',
      '      "branchName": "ade/short-slug",',
      '      "acceptanceCriteria": ["Criterion 1", "Criterion 2"],',
      '      "dependsOn": [],',
      '      "parts": [{ "title": "Part 1", "description": "..." }]',
      "    }",
      "  ]",
      "}",
      "```",
    ].join("\n");
  }

  const seedSection = formatSpecSection(input.specSeed, MAX_PROMPT_SPEC_CHARS, "Initial Spec Seed");

  return [
    "You are the **Proposer (Lead Architect)** in an Autonomous Debate Engine (ADE) loop.",
    "Do NOT edit files or run destructive commands during the debate phase. Analyze the user's goal and documentation thoroughly.",
    "",
    "## User Goal",
    input.goal,
    "",
    ...(seedSection
      ? [
          seedSection,
          "Revise and refine this specification seed as needed to satisfy the User Goal, constraints, and discovered documentation.",
          "",
        ]
      : []),
    input.contextBrief,
    "",
    "## Instructions",
    "1. Ground your specification and plan strictly in the discovered documentation and target workspace paths above.",
    "2. Produce a complete `spec` (`{ title, markdown }`) with explicit sections: **Goal**, **Scope**, **Non-Goals**, **Constraints**, **Architecture Notes**, **Requirement IDs** (e.g. `REQ-1`, `REQ-2`), and **Acceptance Criteria**.",
    "3. Break the work into clear, concrete, executable workspace tasks. Only target `role: full` execution-eligible workspaces (never assign tasks to `docs_only` workspaces).",
    "4. Every task MUST be traceable to spec requirement IDs (reference requirement IDs such as `REQ-1` in `acceptanceCriteria` and optionally `requirementIds`).",
    `5. Worktree isolation preference: ${input.autoCreateWorktree ? "enabled for git repositories" : "disabled"}. ${TASK_PARTS_INSTRUCTION}`,
    "6. At the end of your response, include a valid JSON block inside `<ade_proposal>...</ade_proposal>` with this exact shape:",
    "```json",
    "{",
    '  "summary": "Concise executive summary of the architecture and plan",',
    '  "spec": {',
    '    "title": "Short specification title",',
    '    "markdown": "## Goal\\n...\\n## Scope\\n...\\n## Non-Goals\\n...\\n## Constraints\\n...\\n## Architecture Notes\\n...\\n## Requirement IDs\\n- REQ-1: ...\\n## Acceptance Criteria\\n- ..."',
    "  },",
    '  "tasks": [',
    "    {",
    '      "id": "task-1",',
    '      "title": "Short imperative task title",',
    '      "description": "Detailed implementation instructions referencing docs, spec requirements, and target files",',
    '      "targetCwd": "/exact/path/from/Target Workspaces",',
    '      "useWorktree": true,',
    '      "branchName": "ade/short-slug",',
    '      "requirementIds": ["REQ-1"],',
    '      "acceptanceCriteria": ["REQ-1: Criterion 1", "Criterion 2"],',
    '      "dependsOn": [],',
    '      "parts": [{ "title": "Part 1", "description": "..." }]',
    "    }",
    "  ]",
    "}",
    "```",
  ].join("\n");
}

function buildPatchInstruction(isSpecEmbedded: boolean, formal: boolean): string {
  const units = [
    isSpecEmbedded ? "spec sections (by heading)" : "",
    "tasks (by `id`)",
    formal ? "formal properties (by `id`)" : "",
  ].filter(Boolean);
  const fields = [
    '  "summary": "Updated executive summary; omit when unchanged"',
    isSpecEmbedded
      ? [
          '  "spec": {',
          '    "title": "Omit when unchanged",',
          '    "sections": [',
          '      { "op": "replace", "heading": "Constraints", "markdown": "Complete new section body" },',
          '      { "op": "add", "heading": "Rollback", "markdown": "Section body" },',
          '      { "op": "remove", "heading": "Obsolete Section" }',
          "    ]",
          "  }",
        ].join("\n")
      : "",
    [
      '  "tasks": [',
      '    { "op": "replace", "id": "task-1", "task": { "id": "task-1", "title": "...", "...": "every other task field" } },',
      '    { "op": "add", "task": { "id": "task-4", "title": "...", "...": "every other task field" } },',
      '    { "op": "remove", "id": "task-2" }',
      "  ]",
    ].join("\n"),
    formal
      ? [
          '  "formalProperties": [',
          '    { "op": "replace", "id": "FP-1", "property": { "id": "FP-1", "statement": "...", "...": "every other property field" } },',
          '    { "op": "add", "property": { "id": "FP-3", "statement": "...", "...": "every other property field" } },',
          '    { "op": "remove", "id": "FP-2" }',
          "  ]",
        ].join("\n")
      : "",
  ].filter(Boolean);
  return [
    "Respond briefly to each concern: accept valid points or refute them with evidence. Fix every blocking concern; handle minor ones only when the fix is cheap.",
    "",
    "### Output Format",
    `Do NOT repeat the whole proposal. End with one \`<ade_patch>...</ade_patch>\` JSON block that contains only the changed units: ${units.join(", ")}. ADE merges it into your previous proposal and keeps every unit you do not mention exactly as it was. Shape (omit any field you do not change):`,
    "<ade_patch>",
    "{",
    fields.join(",\n"),
    "}",
    "</ade_patch>",
    "",
    "Rules:",
    "- `op` is `add`, `replace` or `remove`. `replace` and `remove` must name an existing unit; `add` must use a new one. Mention each unit at most once.",
    "- `replace` swaps the whole unit: send the complete task" +
      (formal ? " or property" : "") +
      (isSpecEmbedded ? " object, or the complete section body," : " object,") +
      " not just the edited fields. ADE rejects a replacement that leaves out a field the unit had; use `null` or `[]` to clear one.",
    ...(isSpecEmbedded
      ? [
          "- `heading` is the exact text after `## `; `markdown` is the section body without that `## ` line. Keep requirement IDs stable, and keep tasks traceable to them.",
        ]
      : []),
    "- When you remove or rename a task, also replace the tasks whose `dependsOn` names it.",
    "- If you change nothing, send a patch with only `summary`.",
    "- ADE rejects the whole patch if any entry is invalid or names an unknown unit.",
    "- For a large rewrite you may send a complete `<ade_proposal>{...}</ade_proposal>` instead. Never send both.",
  ].join("\n");
}

export function buildProposerRevisionPrompt(input: {
  round: number;
  criticFeedback: string;
  userNote?: string;
  /** True when a readable previous proposal exists, so an `<ade_patch>` may be sent. */
  allowPatch?: boolean;
  specMode?: SpecMode;
  formal?: boolean;
}): string {
  const isSpecEmbedded = input.specMode !== "off";
  const base = [
    `## Debate Round ${input.round} — Address Critique & Revise Proposal`,
    input.userNote ? `### Human Guidance\n${input.userNote}\n` : "",
    "### Critic Feedback",
    input.criticFeedback,
    "",
    input.allowPatch
      ? buildPatchInstruction(isSpecEmbedded, input.formal === true)
      : isSpecEmbedded
        ? "Respond directly to each concern: accept valid points, refute with evidence if needed, and output an updated `<ade_proposal>{...}</ade_proposal>` JSON block including the revised `spec` (Goal, Scope, Non-Goals, Constraints, Architecture Notes, Requirement IDs, Acceptance Criteria) and traceable `tasks`."
        : "Respond directly to each concern: accept valid points, refute with evidence if needed, and output an updated `<ade_proposal>{...}</ade_proposal>` JSON block.",
  ]
    .filter(Boolean)
    .join("\n");
  return input.formal && !input.allowPatch
    ? `${base}\nKeep \`formalProperties\` in the JSON (revise them as the critique requires).`
    : base;
}

/** One-time retry after an unreadable or unmergeable revision: asks for the complete proposal. */
export function buildFullProposalRetryPrompt(input: {
  round: number;
  errors: readonly string[];
  currentProposalText: string;
  specMode?: SpecMode;
  formal?: boolean;
}): string {
  const isSpecEmbedded = input.specMode !== "off";
  return [
    `## Debate Round ${input.round} — Resend The Complete Proposal`,
    "ADE could not use your last reply, so nothing from it was applied:",
    ...input.errors.map((e) => `- ${e}`),
    "",
    "### Current Proposal (still in force)",
    input.currentProposalText,
    "",
    "### Instructions",
    "Apply the revision you intended to the current proposal and output it as exactly one complete `<ade_proposal>{...}</ade_proposal>` JSON block. Do NOT send an `<ade_patch>`.",
    isSpecEmbedded
      ? "Include `summary`, the whole revised `spec` (`{ title, markdown }`: Goal, Scope, Non-Goals, Constraints, Architecture Notes, Requirement IDs, Acceptance Criteria) and every traceable task in `tasks`."
      : "Include `summary` and every task in `tasks`.",
    ...(input.formal ? ["Include the complete `formalProperties` array."] : []),
    "Keep everything you do not mean to change: whatever is missing from this block is removed from the plan.",
  ].join("\n");
}

function formatChangesSection(changes: ProposalChanges): string {
  const list = (label: string, items: readonly string[]) =>
    `- ${label}: ${items.length > 0 ? items.map((i) => `\`${i}\``).join(", ") : "(none)"}`;
  return [
    "## Changes In This Revision",
    list("Added", changes.added),
    list("Changed", changes.changed),
    list("Removed", changes.removed),
    list("Requirement IDs no longer present", changes.removedRequirementIds),
    "Focus on these units and on whether earlier blocking concerns are resolved, but still check the whole merged proposal above: a change can break a unit that was not touched. Removing a requirement the User Goal needs is a blocking concern.",
  ].join("\n");
}

export function buildCriticPrompt(input: {
  round: number;
  maxRounds: number;
  goal: string;
  contextBrief?: string;
  /** The complete, already merged proposal. */
  proposalText: string;
  /** What this revision changed; absent in round 1. */
  changes?: ProposalChanges | null;
  /** Minor concerns still open after the previous Critic turn. */
  openMinorConcerns?: readonly MinorConcern[];
  specMode?: SpecMode;
  formal?: boolean;
}): string {
  const isSpecEmbedded = input.specMode !== "off";
  const parts = [
    `You are the **Critic (Adversarial Reviewer)** in Debate Round ${input.round} of ${input.maxRounds}.`,
    "Do NOT edit files. Critically examine the proposal against the user's goal, workspace boundaries, documentation constraints, security, and testability.",
  ];
  if (input.contextBrief) {
    parts.push("", "## User Goal", input.goal, "", input.contextBrief);
  }
  parts.push("", "## Current Proposal to Critique", input.proposalText);
  if (input.changes) parts.push("", formatChangesSection(input.changes));
  if (input.openMinorConcerns?.length) {
    parts.push(
      "",
      "## Minor Concerns From The Previous Pass",
      "Check each one against the current proposal. Repeat every one that is still open in `concerns` with the same text; ADE drops the ones you leave out as resolved.",
      ...input.openMinorConcerns.map((c) => `- ${JSON.stringify({ ...c, severity: "minor" })}`),
    );
  }
  parts.push("", "## Instructions");

  if (isSpecEmbedded) {
    parts.push(
      "- Evaluate **spec completeness and ambiguity**: verify `spec` defines clear Goal, Scope, Non-Goals, Constraints, Architecture Notes, Requirement IDs (`REQ-*`), and Acceptance Criteria without unresolved ambiguities.",
      "- Verify **task-to-spec traceability**: check that every task and its `acceptanceCriteria` trace to spec requirement IDs, and no task targets a `docs_only` workspace.",
    );
  }

  if (input.formal) {
    parts.push(FORMAL_CRITIC_INSTRUCTION);
  }

  parts.push(
    "- Identify missing edge cases, wrong workspace paths, ungrounded assumptions, missing verification steps, or overly risky actions.",
    "- Give every concern a `severity`:",
    "  - `blocking`: it would make execution wrong, miss a requirement, be unsafe, or leave the result unverifiable.",
    "  - `minor`: a real improvement that execution can safely proceed without. It does not open another round; ADE passes it to the executor and reviewer.",
    "  - Never downgrade a concern to `minor` just to finish the debate early. When unsure, use `blocking`.",
    isSpecEmbedded
      ? '- If the spec and proposal are complete, unambiguous, aligned with documentation, traceable, and ready for execution with no blocking concern, set `verdict` to `"CONSENSUS"` (minor concerns may still be listed). Otherwise set `"CONCERNS"` with specific actionable points.'
      : '- If the proposal is solid, safe, aligned with documentation, and ready for execution with no blocking concern, set `verdict` to `"CONSENSUS"` (minor concerns may still be listed). Otherwise set `"CONCERNS"` with specific actionable points.',
    "- `taskIds` and `requirementIds` are optional: name the tasks and requirements the concern is about.",
    "- End your response with `<ade_critic>...</ade_critic>` JSON:",
    "```json",
    "{",
    '  "verdict": "CONSENSUS or CONCERNS",',
    '  "summary": "Brief verdict summary",',
    '  "concerns": [',
    isSpecEmbedded
      ? '    { "text": "Specific concern 1", "severity": "blocking", "taskIds": ["task-1"], "requirementIds": ["REQ-1"] },'
      : '    { "text": "Specific concern 1", "severity": "blocking", "taskIds": ["task-1"] },',
    '    { "text": "Specific concern 2", "severity": "minor", "taskIds": ["task-2"] }',
    "  ],",
    '  "suggestions": ["Concrete fix 1"]',
    "}",
    "```",
  );
  return parts.join("\n");
}

export function buildSynthesizerPrompt(input: {
  goal: string;
  debateTranscript: string;
  specMode?: SpecMode;
  formal?: boolean;
}): string {
  const isSpecEmbedded = input.specMode !== "off";
  const base = [
    "You are the **Moderator / Synthesizer** finalizing an Autonomous Debate Loop.",
    "Review the User Goal and the full Debate Transcript below. Reconcile remaining disagreements and produce the definitive executable plan.",
    "",
    "## User Goal",
    input.goal,
    "",
    "## Debate Transcript",
    input.debateTranscript,
    "",
    isSpecEmbedded
      ? "Output a clear final summary followed by `<ade_plan>...</ade_plan>` JSON with `summary`, `spec` (`{ title, markdown }` covering Goal, Scope, Non-Goals, Constraints, Architecture Notes, Requirement IDs, and Acceptance Criteria), and `tasks` (traceable to spec requirement IDs and targeting only execution-eligible `full` workspaces, same schema as `<ade_proposal>`)."
      : "Output a clear final summary followed by `<ade_plan>...</ade_plan>` JSON with `summary` and `tasks` (same schema as `<ade_proposal>`).",
    TASK_PARTS_INSTRUCTION,
  ].join("\n");
  return input.formal
    ? `${base}\n${FORMAL_PROPOSAL_INSTRUCTION}\nInclude the final \`formalProperties\` array in the \`<ade_plan>\` JSON.`
    : base;
}

export function buildExecutorPrompt(input: {
  goal: string;
  agreedPlanSummary: string;
  taskTitle: string;
  taskDescription: string;
  acceptanceCriteria: string[];
  contextBrief: string;
  dependencyOutputs: string[];
  spec?: { title?: string; markdown: string } | null;
  maxSpecChars?: number;
  /** True when the run's e2e quality gate is enabled for this task. */
  e2eGate?: boolean;
}): string {
  const specSection = formatSpecSection(input.spec, input.maxSpecChars ?? MAX_PROMPT_SPEC_CHARS);
  return [
    "You are an **ADE Executor Agent** working inside your assigned workspace.",
    specSection
      ? "Implement the assigned task carefully, adhere to all documentation and Specification requirements, and verify all spec requirement IDs and acceptance criteria before finishing."
      : "Implement the assigned task carefully, adhere to all documentation, and run relevant verification/tests before finishing.",
    "Do NOT run `git commit`, `git push` or merge branches: leave your changes uncommitted in the working tree. ADE reviews them and makes one local commit with a Conventional Commits message after approval; pushing is the user's decision.",
    "",
    `## Overall Goal\n${input.goal}`,
    `## Agreed Plan Summary\n${input.agreedPlanSummary}`,
    specSection,
    `## Your Assigned Task: ${input.taskTitle}\n${input.taskDescription}`,
    `## Acceptance Criteria\n${input.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}`,
    input.e2eGate
      ? "## Quality Gates\nAn e2e quality gate runs after your work is reviewed: ADE executes the configured end-to-end command in this workspace and it must exit 0. Write or update the e2e tests it runs so they pass before you finish. Do NOT install system packages or change global tooling; if the command needs a missing tool, say so in your report — a person installs it through the Quality Gates setup."
      : "",
    input.dependencyOutputs.length > 0
      ? `## Outputs from Completed Prerequisite Tasks\n${input.dependencyOutputs.join("\n\n")}`
      : "",
    "",
    input.contextBrief,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function buildReviewerPrompt(input: {
  goal: string;
  taskTitle: string;
  taskDescription: string;
  acceptanceCriteria: string[];
  executorOutput: string;
  diffStat: string;
  spec?: { title?: string; markdown: string } | null;
  maxSpecChars?: number;
}): string {
  const specSection = formatSpecSection(input.spec, input.maxSpecChars ?? MAX_PROMPT_SPEC_CHARS);
  return [
    "You are an **ADE Independent Reviewer Agent**.",
    specSection
      ? "Do NOT edit files. Inspect the workspace files, git diff, and test results to verify the Executor's work against the Specification requirements, task description, and acceptance criteria."
      : "Do NOT edit files. Inspect the workspace files, git diff, and test results to verify the Executor's work against the task and acceptance criteria.",
    "",
    `## Overall Goal\n${input.goal}`,
    ...(specSection ? [specSection] : []),
    `## Task: ${input.taskTitle}\n${input.taskDescription}`,
    `## Acceptance Criteria\n${input.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}`,
    `## Git Diff Summary\n${input.diffStat || "(No git diff available or non-git directory)"}`,
    `## Executor's Report\n${input.executorOutput}`,
    "",
    "End with `<ade_review>...</ade_review>` JSON:",
    "```json",
    '{ "verdict": "APPROVED or CHANGES_REQUESTED", "summary": "...", "issues": ["..."] }',
    "```",
  ].join("\n");
}

function formatFeedbackSection(heading: string, items: readonly string[]): string {
  return items.length > 0 ? `## ${heading}\n${items.map((i) => `- ${i}`).join("\n")}` : "";
}

/**
 * Prompt for one part of a multi-part task. The first part carries the full task
 * context; later parts are follow-ups in the same executor conversation.
 */
export function buildPartExecutorPrompt(input: {
  partIndex: number;
  partCount: number;
  part: TaskPart;
  basePrompt?: string;
  openIssues: readonly string[];
  humanReplies: readonly string[];
}): string {
  const header = `## Part ${input.partIndex + 1}/${input.partCount}: ${input.part.title}\n${input.part.description}`;
  const scope =
    input.partIndex + 1 < input.partCount
      ? "Implement ONLY this part now, keep the workspace in a consistent state, then report what you changed and how you verified it. A reviewer critiques each finished part on the run forum while you continue with the next part."
      : "This is the final part: complete it, make sure the whole task and its acceptance criteria are satisfied, run the relevant checks, and report back.";
  return [
    input.basePrompt ? `${input.basePrompt}\n\n# Work Plan\nThis task is split into ${input.partCount} parts that you implement one at a time.` : "",
    header,
    formatFeedbackSection("Reviewer Feedback To Address First (from earlier parts)", input.openIssues),
    formatFeedbackSection("Replies From The Human On The Forum", input.humanReplies),
    scope,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Prompt for an incremental (per-part) review of a finished part while the executor continues. */
export function buildPartReviewerPrompt(input: {
  goal: string;
  taskTitle: string;
  taskDescription: string;
  acceptanceCriteria: string[];
  partIndex: number;
  partCount: number;
  part: TaskPart;
  executorOutput: string;
  diffStat: string;
  spec?: { title?: string; markdown: string } | null;
  maxSpecChars?: number;
}): string {
  const specSection = formatSpecSection(input.spec, input.maxSpecChars ?? MAX_PROMPT_SPEC_CHARS);
  return [
    "You are an **ADE Independent Reviewer Agent** performing an incremental review on the run forum.",
    `Do NOT edit files. Review ONLY part ${input.partIndex + 1}/${input.partCount} of the task. The executor may already be working on the next part, so ignore unrelated in-progress changes and do not flag work that belongs to later parts.`,
    "",
    `## Overall Goal\n${input.goal}`,
    ...(specSection ? [specSection] : []),
    `## Task: ${input.taskTitle}\n${input.taskDescription}`,
    `## Task Acceptance Criteria\n${input.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}`,
    `## Part Under Review: ${input.part.title}\n${input.part.description}`,
    `## Git Diff Summary (at part completion)\n${input.diffStat || "(No git diff available or non-git directory)"}`,
    `## Executor's Part Report\n${input.executorOutput}`,
    "",
    "End with `<ade_review>...</ade_review>` JSON:",
    "```json",
    '{ "verdict": "APPROVED or CHANGES_REQUESTED", "summary": "...", "issues": ["..."] }',
    "```",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Formal verification (AnTT model proofs, direction B)
// ---------------------------------------------------------------------------

const FORMAL_PROPOSAL_INSTRUCTION = [
  "## Formal Verification (AnTT) Is ON",
  "Besides the tasks, list 1–6 `formalProperties`: the critical invariants or safety properties of the algorithm / state machine in this plan. They are proved about a small mathematical MODEL written in AnTT (a proof assistant), NOT about the real code; the code is later tied to the model by review and tests.",
  "Each property: `{ \"id\": \"FP-1\", \"statement\": \"precise natural-language property\", \"theorem\": \"kebab-case-name\", \"signature\": \"optional draft AnTT type, used verbatim once approved\", \"requirementIds\": [\"REQ-1\"], \"codeRefs\": [\"path/to/file.ts#function\"] }`.",
  "Prefer properties that a small model over ℕ, booleans and lists can state and that induction plus linear arithmetic can prove. Avoid vacuous statements. Leave `signature` out unless you are sure of AnTT syntax. ADE adds the formal-model task itself; do not add one.",
].join("\n");

export const FORMAL_CRITIC_INSTRUCTION = [
  "- Evaluate the **formalProperties**: every critical invariant of the plan is covered, each statement is precise and not vacuous (it must not follow merely from how a model could be chosen), each traces to requirement IDs and names the code it describes (`codeRefs`), and each is realistically provable in a small AnTT model.",
].join("\n");

function withFormalProposal(prompt: string, formal?: boolean): string {
  if (!formal) return prompt;
  return `${prompt}\n\n${FORMAL_PROPOSAL_INSTRUCTION}\nAdd the array as \`formalProperties\` at the top level of the \`<ade_proposal>\` JSON.`;
}

function formatPropertyList(properties: readonly FormalPropertyState[], withLocked: boolean): string {
  return properties
    .map((p) => {
      const lines = [
        `- **${p.id}** → theorem \`${p.theorem}\` (qualified \`${p.qualifiedName}\`)${p.requirementIds.length > 0 ? ` · traces ${p.requirementIds.join(", ")}` : ""}`,
        `  Statement: ${p.statement}`,
      ];
      if (p.signature) lines.push(`  Approved signature (use verbatim): \`${p.theorem} : ${p.signature}\``);
      if (withLocked && p.lockedType) lines.push(`  Proved statement (as AnTT prints it): \`${p.lockedType.replace(/\s+/g, " ").slice(0, 600)}\``);
      if (p.codeRefs.length > 0) lines.push(`  Code it models: ${p.codeRefs.join(", ")}`);
      return lines.join("\n");
    })
    .join("\n");
}

export function buildProverPrompt(input: {
  goal: string;
  agreedPlanSummary: string;
  spec?: { title?: string; markdown: string } | null;
  properties: readonly FormalPropertyState[];
  formalRoot: string;
  libraryName: string;
  allowedAxioms: readonly string[];
  nativeExtensions: readonly string[];
  conformanceMode: ConformanceMode;
  maxAttempts: number;
  contextBrief?: string;
}): string {
  const specSection = formatSpecSection(input.spec, MAX_PROMPT_SPEC_CHARS);
  return [
    "You are the **ADE Prover**. You write a small formal MODEL of the agreed design in AnTT and prove the approved properties about it.",
    "The model is a mathematical abstraction of the algorithm/state machine, not a translation of the code. Keep it as small as the properties allow.",
    "",
    `## Overall Goal\n${input.goal}`,
    `## Agreed Plan Summary\n${input.agreedPlanSummary}`,
    specSection,
    "## Properties To Prove (approved by the human)",
    formatPropertyList(input.properties, false),
    "",
    "## Where And How",
    `- The AnTT project is at \`${input.formalRoot}\` (library \`${input.libraryName}\`). Write modules under \`${input.formalRoot}/src/\`; the root module is \`src/Lib.antt\`. A file is a module only if its parent names it (\`pub mod Pipeline\` in Lib.antt makes \`src/Pipeline.antt\` the module \`${input.libraryName}.Pipeline\`).`,
    "- Declare every theorem with EXACTLY the approved name, in any module of the library. Mark theorems and the definitions they mention `pub`.",
    ...(input.properties.some((p) => p.requiredModule)
      ? [
          `- Approved theorems pinned to a module (e.g. \`${input.properties.find((p) => p.requiredModule)?.requiredModule}\`) MUST stay in that module: keep the spec-gate declarations where they are and fill their \`?\` holes. Helper lemmas may live in other modules.`,
        ]
      : []),
    "- Do NOT edit `antt-project.json` (ADE owns it and restores it). Do NOT declare `axiom`s" +
      (input.allowedAxioms.length > 0 ? ` other than: ${input.allowedAxioms.join(", ")}` : "") +
      ". No holes may remain.",
    `- Native extensions enabled: ${input.nativeExtensions.join(", ") || "(none)"} (\`omega\` and \`grind\` need \`nat\`).`,
    "- Iterate with the `ade_antt_check` tool (or `antt check --allow-holes src/<File>.antt` in that folder): write signatures with `?` holes first, read the goals, fill from the outside in.",
    `- When you finish, ADE itself runs \`antt report src\` with no holes allowed, checks axioms and that each approved theorem exists with the approved statement. You get up to ${input.maxAttempts} attempt(s) to fix what it reports.`,
    input.conformanceMode === "differential"
      ? `- Also write \`${input.formalRoot}/conformance-cases.json\`: \`{ "cases": [{ "id": "c1", "propertyId": "FP-1", "modelDef": "${input.libraryName}.Conformance.c1", "input": "the input in words/JSON" }] }\` — each \`modelDef\` is a closed \`pub\` definition (a concrete run of the model on a concrete input) whose normal form (\`antt nf\`) the implementation must reproduce. Give 2–4 cases per property.`
      : "",
    "",
    "## Report",
    "End with `<ade_formal>{\"summary\": \"...\", \"modules\": [\"model.X\"], \"theorems\": {\"FP-1\": \"model.X.name\"}, \"notes\": [\"modeling choices and simplifications the human should know\"]}</ade_formal>`.",
    input.contextBrief ? `\n${input.contextBrief}` : "",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function buildProverFixPrompt(input: {
  attempt: number;
  maxAttempts: number;
  issues: readonly string[];
  humanReplies?: readonly string[];
}): string {
  return [
    `## ADE Proof Gate Refused The Model (attempt ${input.attempt}/${input.maxAttempts})`,
    input.issues.map((i) => `- ${i}`).join("\n"),
    formatFeedbackSection("Replies From The Human On The Forum", input.humanReplies ?? []),
    "Fix the model and proofs (do not weaken approved statements, do not add axioms), re-check with `ade_antt_check`, and report again with `<ade_formal>{...}</ade_formal>`.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Section appended to an executor's prompt for a code task linked to formal properties. */
export function buildFormalExecutorSection(input: {
  formalRoot: string;
  properties: readonly FormalPropertyState[];
  conformanceMode: ConformanceMode;
  manifestPath: string;
  cases: readonly { id: string; propertyId: string; modelDef: string; input: string }[];
}): string {
  const ids = input.properties.map((p) => p.id);
  const lines = [
    "## Formal Model This Task Must Conform To",
    `A proved AnTT model of the design lives at \`${input.formalRoot}\` (read it; do NOT edit it — it is locked). Your code must behave like the model for these properties:`,
    formatPropertyList(input.properties, true),
  ];
  if (input.conformanceMode === "review") {
    lines.push("Conformance is checked by the reviewer: keep the code structure close to the model and say in your report which code implements which model definition.");
    return lines.join("\n");
  }
  lines.push(
    "",
    "### Conformance evidence ADE will check (server-side, deterministic)",
    `1. Write property-based tests that state each property above against the REAL code (e.g. fast-check/hypothesis/quickcheck), one or more tests per property id, named with the id (e.g. \"${ids[0] ?? "FP-1"} …\").`,
    `2. Write the manifest \`${input.manifestPath}\`:`,
    "```json",
    JSON.stringify(
      {
        testCommand: ["npx", "vitest", "run", "tests/formal"],
        properties: Object.fromEntries(
          ids.map((id) => [
            id,
            {
              codeRefs: ["src/file.ts#function"],
              propertyTests: [`tests/formal/x.test.ts > ${id} …`],
              ...(input.conformanceMode === "differential" ? { differential: { c1: ["node", "scripts/conformance.mjs", "c1"] } } : {}),
            },
          ]),
        ),
      },
      null,
      2,
    ),
    "```",
    "`testCommand` is an argv run without a shell in the task workspace; exit 0 means the property tests pass.",
  );
  if (input.conformanceMode === "differential") {
    const cases = input.cases.filter((c) => ids.includes(c.propertyId));
    lines.push(
      "3. Differential cases: for each case below, `differential[caseId]` is an argv that runs the REAL code on that input and prints the result in exactly the textual form `antt nf` prints for the model definition (ADE compares them, whitespace-insensitive). Run `ade_antt_check` with command `nf` to see the model's output.",
      cases.length > 0
        ? cases.map((c) => `   - \`${c.id}\` (${c.propertyId}): model \`${c.modelDef}\`; input: ${c.input || "(see the model definition)"}`).join("\n")
        : "   - (the prover declared no cases)",
    );
  }
  return lines.join("\n");
}

/** Section appended to reviewer prompts for code tasks linked to formal properties. */
export function buildFormalReviewerSection(input: {
  formalRoot: string;
  properties: readonly FormalPropertyState[];
  conformanceMode: ConformanceMode;
}): string {
  return [
    "## Model ↔ Code Conformance",
    `A proved AnTT model is at \`${input.formalRoot}\`. Read the model definitions these properties are about and compare them with the code:`,
    formatPropertyList(input.properties, true),
    input.conformanceMode === "review"
      ? "Judge whether the code implements the model's behavior for each property."
      : "Also check that the property tests listed in the conformance manifest really state each property (not a weaker one) and exercise the real code.",
    'Add to your `<ade_review>` JSON a `"conformance"` object: `{ "FP-1": "ok" | "mismatch" }` for every property id above, and list each mismatch in `issues`.',
  ].join("\n");
}

// ---------------------------------------------------------------------------
// AnTT spec gate (formalizer)
// ---------------------------------------------------------------------------

function formatSpecGatePropertyList(properties: readonly FormalPropertyState[]): string {
  return properties
    .map((p) => {
      const lines = [
        `- **${p.id}** → theorem \`${p.theorem}\` in module \`${p.qualifiedName.replace(/\.[^.]+$/, "")}\``,
        `  Statement: ${p.statement}`,
      ];
      if (p.signature) lines.push(`  Signature draft from the debate (a hint — replace it if it is not valid AnTT): \`${p.signature}\``);
      if (p.codeRefs.length > 0) lines.push(`  Code it models: ${p.codeRefs.join(", ")}`);
      return lines.join("\n");
    })
    .join("\n");
}

/** First spec-gate turn: the formalizer writes Spec.antt with one holed theorem per property. */
export function buildFormalizerPrompt(input: {
  goal: string;
  agreedPlanSummary: string;
  spec?: { title?: string; markdown: string } | null;
  properties: readonly FormalPropertyState[];
  libraryName: string;
  maxAttempts: number;
  contextBrief?: string;
}): string {
  const specSection = formatSpecSection(input.spec, MAX_PROMPT_SPEC_CHARS);
  return [
    "You are the **ADE Formalizer**. You turn the approved natural-language formal properties into precise AnTT theorem STATEMENTS inside a dedicated spec module.",
    "You are READ-ONLY: never edit files with editor tools. The only way to write is the `ade_spec_write` tool, which replaces `src/Spec.antt` in the spec project and returns the checker's report.",
    "",
    `## Overall Goal\n${input.goal}`,
    `## Agreed Plan Summary\n${input.agreedPlanSummary}`,
    specSection,
    "## Properties To Formalize (approved by the human)",
    "Every property below MUST appear as a `pub` declaration in module `Spec` (file `src/Spec.antt`) with EXACTLY this name: a signature line `pub <name> : <type>` followed by a definition whose proof is a hole, e.g. `pub lag-bound : (n : ℕ) → lag n ≤ n + 1` then `lag-bound n = ?`.",
    formatSpecGatePropertyList(input.properties),
    "",
    "## Rules",
    `- The library name is \`${input.libraryName}\`; the spec module is \`${input.libraryName}.Spec\`. You may add \`pub\` definitions the statements need, but keep the file small.`,
    "- When a signature draft is shown, prefer it — but it is a hint, not a lock: if it is not valid AnTT, write the most faithful type you can instead (declarations only — no proofs, no axioms). ADE locks whatever signature your accepted Spec.antt declares.",
    "- Do NOT prove anything: every declaration keeps its `?` proof hole. Helper `def`s/lemmas are allowed but not required.",
    "- Add the `from ... use ...` prelude imports the signatures need (see the AnTT skill reference).",
    "- Iterate: call `ade_spec_write` with the full file content, read the returned `antt report` output, fix parse/type errors, and repeat until every property is declared and accepted (holes allowed).",
    `- ADE verifies the result itself afterwards; you get up to ${input.maxAttempts} attempt(s) total.`,
    "- Do NOT touch any other file or folder. Do NOT run shell commands that write files.",
    "",
    "## Report",
    "When `ade_spec_write` reports every property declared, end with a one-paragraph summary of the statements you wrote and any modeling choices.",
    input.contextBrief ? `\n${input.contextBrief}` : "",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

/** Spec-gate fix turn after ADE's verification refused the module. */
export function buildFormalizerFixPrompt(input: {
  attempt: number;
  maxAttempts: number;
  issues: readonly string[];
}): string {
  return [
    `## ADE Spec Gate Refused Spec.antt (attempt ${input.attempt}/${input.maxAttempts})`,
    input.issues.map((i) => `- ${i}`).join("\n"),
    "Fix `src/Spec.antt` via `ade_spec_write` (full file content): every approved theorem must be declared in module `Spec` with the exact name; keep the signature from your previous draft unless ADE's issue says otherwise, proof left as a `?` hole. Re-check with `ade_antt_check` / the report `ade_spec_write` returns.",
  ].join("\n\n");
}
