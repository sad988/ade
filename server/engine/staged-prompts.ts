/** Prompts and reply parsing of the staged plan debate. */
import type { MinorConcern, PlanReopen, SpecSeed } from "../../shared/contracts";
import {
  extractSpecRequirementIds,
  extractTaggedOrJson,
  FORMAL_CRITIC_INSTRUCTION,
  formatSpecSection,
  MAX_PROMPT_SPEC_CHARS,
  normalizeIdList,
  type ProposalChanges,
  TASK_PARTS_INSTRUCTION,
} from "../debate-parser";
import type { DraftPieceId, PieceIssue } from "./plan-pieces";

export interface PiecePromptBase {
  piece: DraftPieceId;
  goal: string;
  /** Documentation brief; given only when this agent has not seen it yet. */
  contextBrief?: string;
  /** Whole plan so far as `<ade_proposal>` text; locked parts in it are read-only. */
  draftText: string;
  formal: boolean;
}

// ---------------------------------------------------------------------------
// Wording shared by the prompts
// ---------------------------------------------------------------------------

const PIECE_LABEL: Record<DraftPieceId, string> = {
  requirements: "requirements (`summary` and `spec`)",
  formal: "formal properties (`formalProperties`)",
  tasks: "task list (`tasks`)",
};

const UNIT_LABEL: Record<DraftPieceId, string> = {
  requirements: "requirement",
  formal: "property",
  tasks: "task",
};

const READ_ONLY_TURN = "Do NOT edit files or run destructive commands during the debate phase.";

const SPEC_SECTIONS =
  "**Goal**, **Scope**, **Non-Goals**, **Constraints**, **Architecture Notes**, **Requirement IDs** and **Acceptance Criteria**";

function boundarySection({ piece, formal }: Pick<PiecePromptBase, "piece" | "formal">): string {
  const others: Record<DraftPieceId, string> = {
    requirements: `Other agents draft the task list${formal ? " and the formal properties" : ""} once the requirements are locked. Any shown in the plan are read-only here.`,
    formal: "The requirements are LOCKED. Another agent drafts the task list separately, so it may be missing or change; do not rely on it.",
    tasks: `The requirements are LOCKED.${formal ? " Another agent drafts the formal properties separately, so they may be missing or change; do not rely on them. ADE adds the formal-model task itself; do not add one." : ""}`,
  };
  return [
    "## Your Part",
    `The plan is debated in separate parts. This turn covers ONLY the ${PIECE_LABEL[piece]}.`,
    others[piece],
  ].join("\n");
}

function contextSection(input: { goal: string; contextBrief?: string }): string {
  return input.contextBrief ? `## User Goal\n${input.goal}\n\n${input.contextBrief}` : "";
}

function planSection(draftText: string): string {
  return `## Plan So Far\n${draftText}`;
}

function humanSection(userNote?: string): string {
  return userNote?.trim() ? `## Human Guidance\n${userNote}` : "";
}

function pieceRules(piece: DraftPieceId): string {
  const rules: Record<DraftPieceId, string[]> = {
    requirements: [
      `- \`spec.markdown\` has the \`## \` sections ${SPEC_SECTIONS}.`,
      "- Under Requirement IDs write one requirement per list item (`- REQ-1: ...`): a single, precise, testable statement. Under Acceptance Criteria say how each REQ is verified, naming its id.",
      "- Keep existing ids stable and never reuse a removed id. Copy requirements you do not mean to change word for word: ADE compares their text to decide which tasks and properties must be redone.",
      "- Do NOT list tasks, steps or an execution order; they belong to another part.",
    ],
    formal: [
      "- List up to 6 critical invariants or safety properties of the algorithm / state machine in this plan. They are proved about a small mathematical MODEL written in AnTT (a proof assistant), NOT about the real code; the code is later tied to the model by review and tests.",
      "- Every property carries `requirementIds` with the locked REQ ids it formalizes, and matches what those requirements say.",
      "- Prefer properties that a small model over ℕ, booleans and lists can state and that induction plus linear arithmetic can prove. Avoid vacuous statements. Leave `signature` out unless you are sure of AnTT syntax.",
      '- If nothing in this plan is worth proving, send `"formalProperties": []` and say why. Do not invent a property to fill the list.',
    ],
    tasks: [
      "- Break the work into clear, concrete, executable tasks. Use exact `targetCwd` values from Target Workspaces, only `role: full` ones, never a `docs_only` workspace.",
      "- Every task carries `requirementIds`, and together the tasks cover EVERY requirement in the locked spec. Reference those ids in `acceptanceCriteria`.",
      "- Independent tasks run in parallel. Put a task in `dependsOn` only when this one truly needs its output, and give the reason in the `description`. No cycles.",
      `- ${TASK_PARTS_INSTRUCTION}`,
    ],
  };
  return rules[piece].join("\n");
}

function fullPartFormat(piece: DraftPieceId): string {
  const fields: Record<DraftPieceId, string[]> = {
    requirements: [
      '  "summary": "Concise executive summary of the architecture and plan",',
      '  "spec": {',
      '    "title": "Short specification title",',
      '    "markdown": "## Goal\\n...\\n## Scope\\n...\\n## Non-Goals\\n...\\n## Constraints\\n...\\n## Architecture Notes\\n...\\n## Requirement IDs\\n- REQ-1: ...\\n- REQ-2: ...\\n## Acceptance Criteria\\n- REQ-1: ..."',
      "  }",
    ],
    formal: [
      '  "formalProperties": [',
      "    {",
      '      "id": "FP-1",',
      '      "statement": "Precise natural-language property",',
      '      "theorem": "kebab-case-name",',
      '      "signature": "Optional draft AnTT type, used verbatim once approved",',
      '      "requirementIds": ["REQ-1"],',
      '      "codeRefs": ["path/to/file.ts#function"]',
      "    }",
      "  ]",
    ],
    tasks: [
      '  "tasks": [',
      "    {",
      '      "id": "task-1",',
      '      "title": "Short imperative task title",',
      '      "description": "Detailed implementation instructions referencing docs, requirements and target files",',
      '      "targetCwd": "/exact/path/from/Target Workspaces",',
      '      "useWorktree": true,',
      '      "branchName": "ade/short-slug",',
      '      "requirementIds": ["REQ-1"],',
      '      "acceptanceCriteria": ["REQ-1: Criterion 1", "Criterion 2"],',
      '      "dependsOn": [],',
      '      "parts": [{ "title": "Part 1", "description": "..." }]',
      "    }",
      "  ]",
    ],
  };
  return [
    "End with exactly one `<ade_proposal>...</ade_proposal>` JSON block holding only the fields of your part; ADE rejects a reply that changes another part. Shape:",
    "```json",
    "{",
    ...fields[piece],
    "}",
    "```",
  ].join("\n");
}

function patchFormat(piece: DraftPieceId): string {
  const fields: Record<DraftPieceId, string[]> = {
    requirements: [
      '  "summary": "Updated executive summary; omit when unchanged",',
      '  "spec": {',
      '    "title": "Omit when unchanged",',
      '    "sections": [',
      '      { "op": "replace", "heading": "Constraints", "markdown": "Complete new section body" },',
      '      { "op": "add", "heading": "Rollback", "markdown": "Section body" },',
      '      { "op": "remove", "heading": "Obsolete Section" }',
      "    ]",
      "  }",
    ],
    formal: [
      '  "formalProperties": [',
      '    { "op": "replace", "id": "FP-1", "property": { "id": "FP-1", "statement": "...", "...": "every other property field" } },',
      '    { "op": "add", "property": { "id": "FP-3", "statement": "...", "...": "every other property field" } },',
      '    { "op": "remove", "id": "FP-2" }',
      "  ]",
    ],
    tasks: [
      '  "tasks": [',
      '    { "op": "replace", "id": "task-1", "task": { "id": "task-1", "title": "...", "...": "every other task field" } },',
      '    { "op": "add", "task": { "id": "task-4", "title": "...", "...": "every other task field" } },',
      '    { "op": "remove", "id": "task-2" }',
      "  ]",
    ],
  };
  const isSpec = piece === "requirements";
  return [
    `Do NOT repeat the whole part. End with one \`<ade_patch>...</ade_patch>\` JSON block that contains only the changed ${isSpec ? "spec sections (by heading)" : `${piece === "tasks" ? "tasks" : "properties"} (by \`id\`)`}. ADE merges it and keeps everything you do not mention exactly as it was. Shape:`,
    "<ade_patch>",
    "{",
    ...fields[piece],
    "}",
    "</ade_patch>",
    "",
    "Patch rules:",
    "- `op` is `add`, `replace` or `remove`. `replace` and `remove` must name an existing unit; `add` must use a new one. Mention each unit at most once.",
    isSpec
      ? "- `replace` swaps the whole section: send its complete body. `heading` is the exact text after `## `; `markdown` is the section body without that `## ` line."
      : `- \`replace\` swaps the whole ${UNIT_LABEL[piece]}: send the complete object. ADE rejects a replacement that leaves out a field the unit had; use \`null\` or \`[]\` to clear one.`,
    ...(piece === "tasks"
      ? ["- When you remove or rename a task, also replace the tasks whose `dependsOn` names it."]
      : []),
    isSpec
      ? "- If you change nothing, send a patch with only `summary`."
      : '- If you change nothing, send `<ade_patch>{"summary":"No change"}</ade_patch>`.',
    "- ADE rejects the whole patch if any entry is invalid, names an unknown unit or touches another part.",
    `- For a large rewrite you may send a complete \`<ade_proposal>{...}</ade_proposal>\` with only the fields of your part instead. Never send both.`,
  ].join("\n");
}

function reopenedSection(piece: DraftPieceId, reopenedIds?: readonly string[]): string {
  if (!reopenedIds) return "";
  const unit = UNIT_LABEL[piece];
  return [
    "## Partly Reopened",
    reopenedIds.length > 0
      ? `Only these existing ids may be changed or removed: ${reopenedIds.map((id) => `\`${id}\``).join(", ")}. You may also add a new ${unit}.`
      : `No existing ${unit} may be changed or removed; you may only add a new one.`,
    "Everything else in your part stays locked. ADE rejects a reply that alters it; in a complete part, copy locked entries unchanged.",
  ].join("\n");
}

function reopenSection(piece: DraftPieceId, role: "drafter" | "critic"): string {
  if (piece === "requirements") return "";
  return [
    "## If A Locked Requirement Is Wrong",
    "Only when a locked requirement is wrong, impossible or contradicts another one, ask to reopen it with this tag, placed outside every other block:",
    '<ade_reopen>{"requirementIds":["REQ-2"],"reason":"..."}</ade_reopen>',
    "Name every affected requirement and state the actual contradiction. Never use it for wording, style or a preference: a reopening costs another debate and is allowed once per run. Do not write the tag otherwise.",
    role === "drafter"
      ? "Even then, still send the best possible version of your part in the same reply."
      : "Even then, still send your complete critique of this part in the same reply.",
  ].join("\n");
}

function openMinorSection(concerns?: readonly MinorConcern[]): string {
  if (!concerns?.length) return "";
  return [
    "## Minor Concerns From The Previous Pass",
    "Check each one against the current plan. Repeat every one that is still open in `concerns` with the same text; ADE drops the ones you leave out as resolved.",
    ...concerns.map((c) => `- ${JSON.stringify({ ...c, severity: "minor" })}`),
  ].join("\n");
}

const SEVERITY_RULES = [
  "- Give every concern a `severity`:",
  "  - `blocking`: it would make execution wrong, miss a requirement, be unsafe, or leave the result unverifiable.",
  "  - `minor`: a real improvement that execution can safely proceed without. It does not open another round; ADE passes it to the executor and reviewer.",
  "  - Never downgrade a concern to `minor` just to finish the debate early. When unsure, use `blocking`.",
].join("\n");

function joinSections(sections: readonly string[]): string {
  return sections.filter(Boolean).join("\n\n");
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

/** First draft of a part. */
export function buildPieceDraftPrompt(
  input: PiecePromptBase & { autoCreateWorktree: boolean; specSeed?: SpecSeed | null; userNote?: string },
): string {
  const { piece } = input;
  const seed =
    piece === "requirements" ? formatSpecSection(input.specSeed, MAX_PROMPT_SPEC_CHARS, "Initial Spec Seed") : "";
  return joinSections([
    `You are the **Proposer (Lead Architect)** of the ${PIECE_LABEL[piece]} in an Autonomous Debate Engine (ADE) loop.\n${READ_ONLY_TURN} Ground your work strictly in the discovered documentation and target workspaces.`,
    boundarySection(input),
    contextSection(input),
    seed &&
      `${seed}\nRevise and refine this specification seed as needed to satisfy the User Goal, constraints, and discovered documentation.`,
    humanSection(input.userNote),
    planSection(input.draftText),
    [
      "## Instructions",
      pieceRules(piece),
      ...(piece === "tasks"
        ? [`- Worktree isolation preference: ${input.autoCreateWorktree ? "enabled for git repositories" : "disabled"}.`]
        : []),
    ].join("\n"),
    reopenSection(piece, "drafter"),
    `## Output Format\n${fullPartFormat(piece)}`,
  ]);
}

/** Revision after a critique, a cross-check issue or a reopening. Asks for an `<ade_patch>`. */
export function buildPieceRevisionPrompt(
  input: PiecePromptBase & {
    round: number;
    feedback: string;
    userNote?: string;
    /** Only these existing ids may change (plus additions). */
    reopenedIds?: readonly string[];
  },
): string {
  const { piece } = input;
  return joinSections([
    `# Debate Round ${input.round} — Revise The ${PIECE_LABEL[piece]}\n${READ_ONLY_TURN}`,
    boundarySection(input),
    contextSection(input),
    planSection(input.draftText),
    humanSection(input.userNote),
    `## Feedback To Address\n${input.feedback}`,
    reopenedSection(piece, input.reopenedIds),
    [
      "## Instructions",
      "Respond briefly to each concern: accept valid points or refute them with evidence. Fix every blocking concern; handle minor ones only when the fix is cheap.",
      pieceRules(piece),
    ].join("\n"),
    reopenSection(piece, "drafter"),
    `## Output Format\n${patchFormat(piece)}`,
  ]);
}

/** One retry after an invalid reply: a complete part, no patch. */
export function buildPieceRetryPrompt(
  input: PiecePromptBase & { errors: readonly string[]; reopenedIds?: readonly string[] },
): string {
  const { piece } = input;
  return joinSections([
    `# Resend The Complete ${PIECE_LABEL[piece]}\n${READ_ONLY_TURN}`,
    `ADE could not use your last reply, so nothing from it was applied:\n${input.errors.map((e) => `- ${e}`).join("\n")}`,
    boundarySection(input),
    contextSection(input),
    `${planSection(input.draftText)}\n\nThis plan is still in force.`,
    reopenedSection(piece, input.reopenedIds),
    [
      "## Instructions",
      "Apply the changes you intended and send your complete part. Do NOT send an `<ade_patch>`. Keep everything you do not mean to change: whatever is missing from your part is removed from the plan.",
      pieceRules(piece),
    ].join("\n"),
    reopenSection(piece, "drafter"),
    `## Output Format\n${fullPartFormat(piece)}`,
  ]);
}

function changesSection(piece: DraftPieceId, changes?: ProposalChanges | null): string {
  if (!changes) return "";
  const list = (label: string, items: readonly string[]) =>
    `- ${label}: ${items.length > 0 ? items.map((i) => `\`${i}\``).join(", ") : "(none)"}`;
  return [
    "## Changes In This Revision",
    list("Added", changes.added),
    list("Changed", changes.changed),
    list("Removed", changes.removed),
    ...(piece === "requirements" ? [list("Requirement IDs no longer present", changes.removedRequirementIds)] : []),
    "Focus on these units and on whether earlier blocking concerns are resolved, but still check this whole part: a change can break a unit that was not touched." +
      (piece === "requirements" ? " Removing a requirement the User Goal needs is a blocking concern." : ""),
  ].join("\n");
}

const CRITIC_CHECKS: Record<DraftPieceId, string> = {
  requirements: [
    `- Evaluate completeness and ambiguity: the spec needs clear ${SPEC_SECTIONS}, and must cover the whole User Goal.`,
    "- Each REQ is one precise, testable statement in its own list item, no two contradict each other, and the acceptance criteria really verify it.",
    "- Identify missing edge cases, ungrounded assumptions, security gaps and conflicts with the documentation.",
    "- Do not ask for tasks or an execution plan: other agents write them later. A task list inside the spec is a concern.",
  ].join("\n"),
  formal: [
    FORMAL_CRITIC_INSTRUCTION,
    "- Check that each statement says what its locked requirement says, no weaker and no different.",
    "- An empty list is fine when nothing in the plan is worth proving. Name the property id in the concern text.",
  ].join("\n"),
  tasks: [
    "- Check that the tasks really implement every locked requirement, within its constraints, and that their `acceptanceCriteria` verify it.",
    "- Question every `dependsOn`: it must be a real need for the other task's output, with the reason in the description. Also look for missing dependencies and for parallel tasks that edit the same files.",
    "- Identify wrong workspace paths, `docs_only` targets, ungrounded assumptions, missing verification steps and overly risky actions.",
  ].join("\n"),
};

export function buildPieceCriticPrompt(
  input: PiecePromptBase & {
    round: number;
    maxRounds: number;
    changes?: ProposalChanges | null;
    openMinorConcerns?: readonly MinorConcern[];
    /** Problems ADE's own checks already found; they are blocking, no need to repeat them. */
    knownIssues?: readonly string[];
    /** Blocking points this revision had to settle, from any source; the Critic may not have seen them. */
    earlierConcerns?: readonly string[];
    reopenedIds?: readonly string[];
  },
): string {
  const { piece } = input;
  const taskIds = piece === "tasks" ? '"taskIds": ["task-1"], ' : "";
  return joinSections([
    `You are the **Critic (Adversarial Reviewer)** of the ${PIECE_LABEL[piece]} in Debate Round ${input.round} of ${input.maxRounds}.\nDo NOT edit files. Critically examine this part against the user's goal, workspace boundaries, documentation constraints, security, and testability.`,
    `${boundarySection(input)}\nRaise concerns about this part only.`,
    contextSection(input),
    planSection(input.draftText),
    changesSection(piece, input.changes),
    input.knownIssues?.length
      ? `## Already Found By ADE's Checks\nThese are blocking and already sent to the author. Do not repeat them; judge everything else.\n${input.knownIssues.map((i) => `- ${i}`).join("\n")}`
      : "",
    input.earlierConcerns?.length
      ? `## Points This Revision Had To Settle\nCheck each one against the plan above. Repeat every point that is not settled as a blocking concern.\n${input.earlierConcerns.map((c) => `- ${c}`).join("\n")}`
      : "",
    input.reopenedIds
      ? `## Units Open For Changes\nOnly these existing units may change now: ${input.reopenedIds.map((id) => `\`${id}\``).join(", ") || "(none)"}. New ones may be added. The author cannot fix any other unit, so a problem there that this revision did not cause is a minor concern.`
      : "",
    openMinorSection(input.openMinorConcerns),
    reopenSection(piece, "critic"),
    [
      "## Instructions",
      CRITIC_CHECKS[piece],
      SEVERITY_RULES,
      '- If this part is ready to be locked with no blocking concern, set `verdict` to `"CONSENSUS"` (minor concerns may still be listed). Otherwise set `"CONCERNS"` with specific actionable points.',
      `- ${taskIds ? "`taskIds` and `requirementIds` are" : "`requirementIds` is"} optional: name what the concern is about.`,
      "- End your response with `<ade_critic>...</ade_critic>` JSON:",
      "```json",
      "{",
      '  "verdict": "CONSENSUS or CONCERNS",',
      '  "summary": "Brief verdict summary",',
      '  "concerns": [',
      `    { "text": "Specific concern 1", "severity": "blocking", ${taskIds}"requirementIds": ["REQ-1"] },`,
      '    { "text": "Specific concern 2", "severity": "minor", "requirementIds": ["REQ-2"] }',
      "  ],",
      '  "suggestions": ["Concrete fix 1"]',
      "}",
      "```",
    ].join("\n"),
  ]);
}

/** The Synthesizer settles one part that ran out of rounds; the other parts are read-only. */
export function buildPieceSynthesizerPrompt(
  input: PiecePromptBase & { openConcerns: readonly string[]; reopenedIds?: readonly string[] },
): string {
  const { piece } = input;
  return joinSections([
    `You are the **Moderator / Synthesizer**. The debate about the ${PIECE_LABEL[piece]} ran out of rounds; settle this part now.\n${READ_ONLY_TURN}`,
    boundarySection(input),
    contextSection(input),
    planSection(input.draftText),
    `## Concerns Still Open\n${input.openConcerns.map((c) => `- ${c}`).join("\n") || "(none)"}`,
    reopenedSection(piece, input.reopenedIds),
    [
      "## Instructions",
      "Decide each open concern: fix it in the part, or keep the current version and say why. Then send the definitive, complete part. Keep everything the concerns do not touch: whatever is missing from your part is removed from the plan.",
      pieceRules(piece),
    ].join("\n"),
    `## Output Format\n${fullPartFormat(piece)}`,
  ]);
}

/** One short Critic turn over the whole plan, for contradictions code cannot see. */
export function buildCrossCheckPrompt(input: {
  goal: string;
  contextBrief?: string;
  draftText: string;
  formal: boolean;
  openMinorConcerns?: readonly MinorConcern[];
  /** Issues of the previous cross-check. */
  earlierIssues?: readonly string[];
}): string {
  const { formal } = input;
  return joinSections([
    `You are the **Critic (Adversarial Reviewer)** doing one short cross-check of the whole plan.\nDo NOT edit files. The requirements${formal ? ", formal properties" : ""} and tasks were each debated and locked on their own; do not debate them again.`,
    contextSection(input),
    planSection(input.draftText),
    input.earlierIssues?.length
      ? `## Found By The Previous Cross-Check\nReport again every issue that still holds.\n${input.earlierIssues.map((i) => `- ${i}`).join("\n")}`
      : "",
    openMinorSection(input.openMinorConcerns),
    [
      "## Instructions",
      "- Report ONLY contradictions between the parts:",
      ...(formal ? ["  - a formal property that no longer matches what its requirement says;"] : []),
      "  - a task that contradicts a constraint, a non-goal or a requirement;",
      "  - acceptance criteria that do not verify the REQ they claim to cover.",
      "- ADE's code already checked ids, requirement coverage, target workspaces and dependencies. Do not repeat those checks, and do not raise wording or new ideas.",
      SEVERITY_RULES,
      `- \`piece\` is the part that must change: ${formal ? '`"requirements"`, `"formal"` or `"tasks"`' : '`"requirements"` or `"tasks"`'}. Use \`"requirements"\` only when the requirement itself is wrong, and then name it in \`requirementIds\`; otherwise fix the part that drifted from it.`,
      `- Fill \`requirementIds\`${formal ? ", `taskIds` and `propertyIds`" : " and `taskIds`"} with every id involved: only linked entries are reopened.`,
      '- With no blocking contradiction set `verdict` to `"CONSENSUS"`, otherwise `"CONCERNS"`. End your response with `<ade_critic>...</ade_critic>` JSON:',
      "```json",
      "{",
      '  "verdict": "CONSENSUS or CONCERNS",',
      '  "summary": "Brief verdict summary",',
      '  "concerns": [',
      ...(formal
        ? [
            '    { "text": "FP-1 still states the old limit", "severity": "blocking", "piece": "formal", "requirementIds": ["REQ-1"], "taskIds": [], "propertyIds": ["FP-1"] },',
          ]
        : []),
      `    { "text": "task-2 breaks a constraint", "severity": "blocking", "piece": "tasks", "requirementIds": ["REQ-2"], "taskIds": ["task-2"]${formal ? ', "propertyIds": []' : ""} }`,
      "  ]",
      "}",
      "```",
    ].join("\n"),
  ]);
}

// ---------------------------------------------------------------------------
// Replies
// ---------------------------------------------------------------------------

type JsonObject = Record<string, unknown>;

function parseObject(text: string): JsonObject | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : null;
  } catch {
    return null;
  }
}

/** A reason somebody wrote, not the `...` placeholder of the prompt. */
function readableReason(value: unknown): string {
  return typeof value === "string" && /\p{L}/u.test(value) ? value.trim() : "";
}

/** `reason` of a block that is not valid JSON. */
function salvageReason(text: string): string {
  const match = /["']?\breason["']?\s*:\s*(["'])([\s\S]*?)(?:\1\s*[,}]|$)/.exec(text);
  return readableReason(match?.[2]?.slice(0, 1_000));
}

/** `<ade_reopen>` in a drafter's or critic's reply of a later part; null when absent. */
export function parseReopenRequest(raw: string, by: PlanReopen["by"]): PlanReopen | null {
  const reasons: string[] = [];
  const requirementIds: string[] = [];
  let broad = false;
  // A key must follow the brace, so prose and tags quoted inside JSON strings (`{\"`) do not count.
  const openings = /<ade_reopen>\s*(?:```(?:json)?\s*)?(?=\{\s*["'\w])/gi;
  for (let match = openings.exec(raw); match; match = openings.exec(raw)) {
    const start = openings.lastIndex;
    const blocks = [...raw.slice(start).matchAll(/<\/ade_reopen>/gi)].map((closing) => ({
      text: raw.slice(start, start + closing.index).replace(/\s*```\s*$/, ""),
      end: start + closing.index,
    }));
    const valid = blocks.map(({ text, end }) => ({ value: parseObject(text), end })).find(({ value }) => value);
    if (valid) openings.lastIndex = valid.end;
    const obj = valid?.value;
    const ids = normalizeIdList(obj?.requirementIds, (id) => id.toUpperCase()).flatMap((id) => {
      const known = extractSpecRequirementIds(id);
      return known.length > 0 ? known : [id];
    });
    const reason = obj ? readableReason(obj.reason) : salvageReason(blocks[0]?.text ?? raw.slice(start));
    // The example of the prompt, copied as is, is not a request.
    const placeholder = typeof obj?.reason === "string" && !reason;
    if (placeholder || (!reason && ids.length === 0)) continue;
    reasons.push(reason || "Không nêu lý do.");
    if (ids.length === 0) broad = true;
    requirementIds.push(...ids);
  }
  if (reasons.length === 0) return null;
  return {
    by,
    requirementIds: broad ? [] : [...new Set(requirementIds)],
    reason: [...new Set(reasons)].join("\n"),
  };
}

export interface CrossCheckReply {
  summary: string;
  /** Blocking findings with the part that must fix each one. */
  issues: PieceIssue[];
  minorConcerns: MinorConcern[];
}

type IssueIds = Pick<PieceIssue, "requirementIds" | "taskIds" | "propertyIds">;

const NO_IDS: IssueIds = { requirementIds: [], taskIds: [], propertyIds: [] };

function readPiece(raw: unknown, ids: IssueIds): DraftPieceId {
  const name = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (/^(requirement|spec)/.test(name)) return "requirements";
  if (/^(formal|propert)/.test(name)) return "formal";
  if (/^task/.test(name)) return "tasks";
  if (ids.taskIds.length > 0) return "tasks";
  if (ids.propertyIds.length > 0) return "formal";
  return ids.requirementIds.length > 0 ? "requirements" : "tasks";
}

/** Unreadable replies become one blocking `requirements`-independent issue on `tasks`, never a silent pass. */
export function parseCrossCheckReply(raw: string): CrossCheckReply {
  const parsed = extractTaggedOrJson(raw, "ade_critic");
  const obj = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as JsonObject) : null;
  const excerpt = raw.slice(0, 400).trim();
  if (!obj || (typeof obj.verdict !== "string" && !Array.isArray(obj.concerns))) {
    const text = `Không đọc được kết quả kiểm tra chéo của Critic${excerpt ? `: ${excerpt}` : "."}`;
    return { summary: text, issues: [{ piece: "tasks", text, ...NO_IDS }], minorConcerns: [] };
  }

  const summary = typeof obj.summary === "string" && obj.summary.trim() ? obj.summary.trim() : excerpt;
  const issues: PieceIssue[] = [];
  const minorConcerns: MinorConcern[] = [];
  for (const entry of Array.isArray(obj.concerns) ? obj.concerns : [obj.concerns]) {
    if (entry === null || entry === undefined) continue;
    if (typeof entry === "string") {
      if (entry.trim()) issues.push({ piece: "tasks", text: entry.trim(), ...NO_IDS });
      continue;
    }
    const concern = (typeof entry === "object" && !Array.isArray(entry) ? entry : {}) as JsonObject;
    const ids: IssueIds = {
      requirementIds: normalizeIdList(concern.requirementIds, (id) => id.toUpperCase()),
      taskIds: normalizeIdList(concern.taskIds, (id) => id.replace(/[^a-zA-Z0-9_-]/g, "-")),
      propertyIds: normalizeIdList(concern.propertyIds, (id) => id.toUpperCase().replace(/[^A-Z0-9_-]/g, "-")),
    };
    const text = typeof concern.text === "string" ? concern.text.trim() : null;
    const isMinor = typeof concern.severity === "string" && concern.severity.trim().toLowerCase() === "minor";
    if (text === null || !isMinor) {
      issues.push({ piece: readPiece(concern.piece, ids), text: text || JSON.stringify(entry), ...ids });
    } else if (text) {
      minorConcerns.push({
        text,
        ...(ids.taskIds.length > 0 ? { taskIds: ids.taskIds } : {}),
        ...(ids.requirementIds.length > 0 ? { requirementIds: ids.requirementIds } : {}),
      });
    }
  }

  const verdict = typeof obj.verdict === "string" ? obj.verdict.trim().toUpperCase() : "";
  const agreed = verdict === "CONSENSUS" || verdict === "APPROVED";
  if (!agreed && issues.length === 0 && minorConcerns.length === 0) {
    issues.push({ piece: "tasks", text: summary, ...NO_IDS });
  }
  return { summary, issues, minorConcerns };
}
