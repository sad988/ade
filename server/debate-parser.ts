import {
  type DebateVerdict,
  firstExecutionTarget,
  isExecutionTarget,
  type SpecMode,
  type SpecSeed,
  type WorkspaceTargetInput,
  type WorkspaceTaskPlan,
} from "../shared/contracts";
import { MAX_TASK_PARTS, type TaskPart } from "../shared/forum";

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
  warnings: string[];
}

export interface ParsedCritique {
  verdict: "CONSENSUS" | "CONCERNS";
  summary: string;
  concerns: string[];
  suggestions: string[];
}

export interface ParsedReview {
  verdict: "APPROVED" | "CHANGES_REQUESTED";
  summary: string;
  issues: string[];
}

function extractTaggedOrJson(raw: string, tagName: string): unknown | null {
  const tagRegex = new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`, "i");
  const tagMatch = raw.match(tagRegex);
  const candidate = tagMatch?.[1]?.trim();

  const candidates: string[] = [];
  if (candidate) candidates.push(candidate);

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

function formatSpecSection(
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

const TASK_PARTS_INSTRUCTION =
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
    });
    return { summary, spec, tasks, warnings };
  }

  return {
    summary: rawText.slice(0, 400).trim() || "Proposal generated.",
    spec: null,
    tasks: normalizeTaskList([], targets, autoCreateWorktree, runSlug, {
      onWarning: collectWarning,
    }),
    warnings,
  };
}

export function parseCritiqueOutput(rawText: string): ParsedCritique {
  const parsed = extractTaggedOrJson(rawText, "ade_critic");
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    const rawVerdict = typeof obj.verdict === "string" ? obj.verdict.toUpperCase() : "";
    const verdict: "CONSENSUS" | "CONCERNS" =
      rawVerdict === "CONSENSUS" || rawVerdict === "APPROVED" ? "CONSENSUS" : "CONCERNS";
    const summary =
      typeof obj.summary === "string" && obj.summary.trim()
        ? obj.summary.trim()
        : rawText.slice(0, 400).trim();
    const concerns = Array.isArray(obj.concerns)
      ? obj.concerns.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [];
    const suggestions = Array.isArray(obj.suggestions)
      ? obj.suggestions.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [];
    return { verdict, summary, concerns, suggestions };
  }

  const looksConsensus = /\bCONSENSUS\b/i.test(rawText) && !/\bCONCERNS\b/i.test(rawText);
  return {
    verdict: looksConsensus ? "CONSENSUS" : "CONCERNS",
    summary: rawText.slice(0, 400).trim() || "Critique completed.",
    concerns: [],
    suggestions: [],
  };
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
    return { verdict, summary, issues };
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

export function buildProposerRevisionPrompt(input: {
  round: number;
  criticFeedback: string;
  userNote?: string;
  specMode?: SpecMode;
}): string {
  const isSpecEmbedded = input.specMode !== "off";
  return [
    `## Debate Round ${input.round} — Address Critique & Revise Proposal`,
    input.userNote ? `### Human Guidance\n${input.userNote}\n` : "",
    "### Critic Feedback",
    input.criticFeedback,
    "",
    isSpecEmbedded
      ? "Respond directly to each concern: accept valid points, refute with evidence if needed, and output an updated `<ade_proposal>{...}</ade_proposal>` JSON block including the revised `spec` (Goal, Scope, Non-Goals, Constraints, Architecture Notes, Requirement IDs, Acceptance Criteria) and traceable `tasks`."
      : "Respond directly to each concern: accept valid points, refute with evidence if needed, and output an updated `<ade_proposal>{...}</ade_proposal>` JSON block.",
  ]
    .filter(Boolean)
    .join("\n");
}

export function buildCriticPrompt(input: {
  round: number;
  maxRounds: number;
  goal: string;
  contextBrief?: string;
  proposalText: string;
  specMode?: SpecMode;
}): string {
  const isSpecEmbedded = input.specMode !== "off";
  const parts = [
    `You are the **Critic (Adversarial Reviewer)** in Debate Round ${input.round} of ${input.maxRounds}.`,
    "Do NOT edit files. Critically examine the proposal against the user's goal, workspace boundaries, documentation constraints, security, and testability.",
  ];
  if (input.contextBrief) {
    parts.push("", "## User Goal", input.goal, "", input.contextBrief);
  }
  parts.push("", "## Current Proposal to Critique", input.proposalText, "", "## Instructions");

  if (isSpecEmbedded) {
    parts.push(
      "- Evaluate **spec completeness and ambiguity**: verify `spec` defines clear Goal, Scope, Non-Goals, Constraints, Architecture Notes, Requirement IDs (`REQ-*`), and Acceptance Criteria without unresolved ambiguities.",
      "- Verify **task-to-spec traceability**: check that every task and its `acceptanceCriteria` trace to spec requirement IDs, and no task targets a `docs_only` workspace.",
    );
  }

  parts.push(
    "- Identify missing edge cases, wrong workspace paths, ungrounded assumptions, missing verification steps, or overly risky actions.",
    isSpecEmbedded
      ? '- If the spec and proposal are complete, unambiguous, aligned with documentation, traceable, and ready for execution, set `verdict` to `"CONSENSUS"`. Otherwise set `"CONCERNS"` with specific actionable points.'
      : '- If the proposal is solid, safe, aligned with documentation, and ready for execution, set `verdict` to `"CONSENSUS"`. Otherwise set `"CONCERNS"` with specific actionable points.',
    "- End your response with `<ade_critic>...</ade_critic>` JSON:",
    "```json",
    "{",
    '  "verdict": "CONSENSUS or CONCERNS",',
    '  "summary": "Brief verdict summary",',
    '  "concerns": ["Specific concern 1"],',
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
}): string {
  const isSpecEmbedded = input.specMode !== "off";
  return [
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
}): string {
  const specSection = formatSpecSection(input.spec, input.maxSpecChars ?? MAX_PROMPT_SPEC_CHARS);
  return [
    "You are an **ADE Executor Agent** working inside your assigned workspace.",
    specSection
      ? "Implement the assigned task carefully, adhere to all documentation and Specification requirements, and verify all spec requirement IDs and acceptance criteria before finishing."
      : "Implement the assigned task carefully, adhere to all documentation, and run relevant verification/tests before finishing.",
    "Do NOT push to remote or merge branches unless explicitly instructed — a human approval gate handles final merge/acceptance.",
    "",
    `## Overall Goal\n${input.goal}`,
    `## Agreed Plan Summary\n${input.agreedPlanSummary}`,
    specSection,
    `## Your Assigned Task: ${input.taskTitle}\n${input.taskDescription}`,
    `## Acceptance Criteria\n${input.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}`,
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
