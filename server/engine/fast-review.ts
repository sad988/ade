/** The one review of a fast run: review everything, fix once, confirm. Knows nothing about Paseo. */
import type { FastReviewState, MinorConcern, WorkspaceTaskPlan } from "../../shared/contracts";
import { formatSpecSection, readConformanceVerdicts } from "../debate-parser";
import { type TaskDiff, tasksConflict, unownedFiles } from "../fast-plan";

export interface FastReviewIssue {
  text: string;
  /** Task it belongs to: the executor that fixes it, or the task that did not finish. */
  taskId?: string;
}

export interface FastReviewTask {
  plan: WorkspaceTaskPlan;
  /** False for a failed or skipped task: nothing of it can be trusted, and its executor gets no fixes. */
  completed: boolean;
  /** The executor's report. */
  output: string;
}

export interface FastReviewDeps {
  log: (level: "info" | "warn", message: string) => void;
  /** Persisted for the UI. */
  onState: (status: FastReviewState["status"], issues: string[]) => void;
  /** One reviewer turn; both kinds reach the same agent. */
  review: (kind: "review" | "confirm", prompt: string) => Promise<string>;
  /** One turn of the executor of a completed task. */
  fix: (taskId: string, prompt: string) => Promise<string>;
  /** Runs the configured quality gates once over the worktree; [] when green or off. */
  runGates: () => Promise<string[]>;
  /**
   * With `formal` only: checks the code against the proved model. `verdicts` is what the reviewer said
   * per property id, null when nobody reviewed.
   */
  checkConformance?: (verdicts: ConformanceVerdicts | null) => Promise<FastReviewIssue[]>;
  diff: () => Promise<TaskDiff>;
}

export type ConformanceVerdicts = Record<string, "ok" | "mismatch">;

export interface FastReviewInput {
  goal: string;
  planSummary: string;
  spec: { title: string; markdown: string } | null;
  cwd: string;
  tasks: readonly FastReviewTask[];
  minorConcerns: readonly MinorConcern[];
  /** ADE's e2e gate already runs the full test command, so the reviewer must not. */
  gateRunsTests: boolean;
  /** False when reviews are off: gates only, and the result is never APPROVED. */
  reviewEnabled: boolean;
  /** Proved properties the code must match: their ids and what the reviewer is told about them. */
  formal?: { propertyIds: readonly string[]; section: string };
  /** A person asked for changes at the final gate: applied first, then reviewed. */
  revisionNote?: string;
  /** Changes a person asked for in earlier passes, oldest first; they still hold. */
  earlierNotes?: readonly string[];
  signal: AbortSignal;
}

export interface FastReviewResult {
  approved: boolean;
  /** What is still wrong; empty when approved. */
  openIssues: FastReviewIssue[];
  /** Last reply of the reviewer. */
  reviewText: string;
}

// ---------------------------------------------------------------------------
// Turns
// ---------------------------------------------------------------------------

const MAX_REPORT_CHARS = 3_000;
const MAX_DIFF_STAT_CHARS = 8_000;
const MAX_LISTED_FILES = 100;
const MAX_EXCERPT_CHARS = 600;

type Attempt<T> = { ok: true; value: T } | { ok: false; error: string };

interface Ctx {
  deps: FastReviewDeps;
  input: FastReviewInput;
  /** Its executor gets everything that belongs to no single task. */
  generalist: FastReviewTask | undefined;
}

interface ReviewReply {
  approved: boolean;
  issues: FastReviewIssue[];
  /** Changes were requested without a list, so the only issue is the summary. */
  vague: boolean;
  conformance: ConformanceVerdicts;
}

interface ReviewOutcome {
  reply: ReviewReply | null;
  /** Set when nothing could be read; no executor can fix that. */
  unreadable: FastReviewIssue[];
  text: string;
}

interface GateOutcome {
  /** False when the gates could not be run at all. */
  ran: boolean;
  issues: FastReviewIssue[];
}

interface DiffInfo extends TaskDiff {
  /** Why there is no diff, if so. */
  error?: string;
}

interface FixReport {
  label: string;
  attempt: Attempt<string>;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function throwIfCanceled(signal: AbortSignal): void {
  if (signal.aborted) throw new Error("Run canceled.");
}

/** Never rejects, so parallel work can always be awaited to its end; the caller checks for a cancel afterwards. */
async function attempt<T>(ctx: Ctx, call: () => Promise<T>): Promise<Attempt<T>> {
  try {
    throwIfCanceled(ctx.input.signal);
    return { ok: true, value: await call() };
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
}

const texts = (issues: readonly FastReviewIssue[]): string[] => issues.map((issue) => issue.text);

/** The end of a report holds the results, so that is what stays. */
function keepEnd(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `[start truncated]...\n${trimmed.slice(-max)}`;
}

function parseIssue(raw: unknown, completedIds: ReadonlyMap<string, string>): FastReviewIssue | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object") {
    const text = String(raw).trim();
    if (!text || /^(none|n\/a|no issues?( found)?|không( có)?)\.?$/i.test(text)) return null;
    // The prompts list issues as `[task-1] ...`, so a reviewer may answer in the same form.
    const named = completedIds.get(/^\[([\w.-]+)\]/.exec(text)?.[1]?.toLowerCase() ?? "");
    return { text, ...(named ? { taskId: named } : {}) };
  }
  const { text, taskId, ...rest } = raw as Record<string, unknown>;
  const owner = typeof taskId === "string" ? completedIds.get(taskId.trim().toLowerCase()) : undefined;
  // Whatever else the reviewer wrote stays readable: a task that gets no fixes, or a separate file and line.
  const extra = JSON.stringify(owner ? rest : { taskId: taskId || undefined, ...rest });
  const shown = typeof text === "string" ? text.trim() : "";
  if (!shown) return { text: JSON.stringify(raw), ...(owner ? { taskId: owner } : {}) };
  return { text: extra === "{}" ? shown : `${shown} ${extra}`, ...(owner ? { taskId: owner } : {}) };
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Texts that may hold the verdict, the likeliest first: tagged blocks, else code fences, else everything. */
function verdictTexts(raw: string): string[] {
  const tagged = [...raw.matchAll(/<ade_review>/gi)].map((tag) => raw.slice(tag.index + tag[0].length));
  if (tagged.length > 0) {
    // An issue may quote the closing tag, so a block can also end at the last one.
    return tagged.reverse().map((text) => {
      const [first] = text.split(/<\/ade_review>/i);
      return parseObject(first!) ? first! : text.replace(/<\/ade_review>(?![\s\S]*<\/ade_review>)[\s\S]*$/i, "");
    });
  }
  const fences = [...raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((fence) => fence[1]!).reverse();
  return fences.length > 0 ? fences : [raw];
}

/** Null when the reply holds no usable verdict. */
function parseReply(raw: string, tasks: readonly FastReviewTask[]): ReviewReply | null {
  const replies = verdictTexts(raw).map((text) => {
    const obj = parseObject(text);
    return obj && readVerdict(obj, tasks);
  });
  const reply = replies.find((candidate) => candidate !== null) ?? null;
  // An approval counts only when it is the last block and no other one disagrees: it may be a draft or an example.
  if (reply?.approved && (replies[0] !== reply || replies.some((other) => other && !other.approved && !raw.includes("<ade_review>")))) {
    return null;
  }
  return reply;
}

function readVerdict(obj: Record<string, unknown>, tasks: readonly FastReviewTask[]): ReviewReply | null {
  const verdict = typeof obj.verdict === "string" ? obj.verdict.trim().toUpperCase().replace(/[\s-]+/g, "_") : "";
  const summary = typeof obj.summary === "string" ? obj.summary.trim() : "";
  const completedIds = new Map(tasks.filter((task) => task.completed).map(({ plan }) => [plan.id.toLowerCase(), plan.id]));
  const issues = (Array.isArray(obj.issues) ? obj.issues : [obj.issues])
    .map((issue) => parseIssue(issue, completedIds))
    .filter((issue) => issue !== null);
  const conformance = readConformanceVerdicts(obj.conformance);

  if (issues.length > 0) return { approved: false, issues, vague: false, conformance };
  if (verdict === "APPROVED") return { approved: true, issues, vague: false, conformance };
  if (verdict === "CHANGES_REQUESTED" && summary) return { approved: false, issues: [{ text: summary }], vague: true, conformance };
  return null;
}

/** The second reply only completes the first: what the first one found stays. */
function mergeReplies(first: ReviewReply, second: ReviewReply): ReviewReply {
  const known = new Set(texts(first.issues));
  const added = second.issues.filter((issue) => !known.has(issue.text));
  return {
    approved: first.approved && second.approved,
    issues: [...first.issues, ...added],
    vague: first.vague && added.length === 0,
    conformance: { ...first.conformance, ...second.conformance },
  };
}

async function takeReview(ctx: Ctx, kind: "review" | "confirm", prompt: string): Promise<ReviewOutcome> {
  const { deps, input } = ctx;
  let text = "";
  let problem = "";
  let next = prompt;
  let partial: ReviewReply | null = null;
  for (let turn = 1; turn <= 2; turn += 1) {
    const result = await attempt(ctx, () => deps.review(kind, next));
    if (input.signal.aborted) break;
    const answer = result.ok ? result.value.trim() : "";
    if (answer) text = answer;
    const reply = answer ? parseReply(answer, input.tasks) : null;
    if (reply) {
      const merged = partial ? mergeReplies(partial, reply) : reply;
      const missing = (input.formal?.propertyIds ?? []).filter((id) => !merged.conformance[id.toUpperCase()]);
      if (missing.length === 0 || turn === 2) return { reply: merged, unreadable: [], text };
      partial = reply;
      deps.log("warn", `Người đánh giá chưa kết luận độ khớp mã của ${missing.join(", ")}; hỏi lại một lần.`);
      next = `Your last reply has no conformance verdict for ${missing.join(", ")}. Compare the code with the model for them now if you have not, then reply again in the same form. The issues you already listed are recorded; list only new ones.\n${REPLY_FORMAT}\n\n${input.formal!.section}`;
      continue;
    }

    problem = !result.ok
      ? `lượt đánh giá bị lỗi: ${result.error}`
      : answer
        ? `câu trả lời không có kết luận dạng JSON: ${keepEnd(answer, MAX_EXCERPT_CHARS)}`
        : "câu trả lời trống";
    deps.log("warn", `Không đọc được kết quả đánh giá (lần ${turn}/2): ${problem}`);
    // Without an answer the review may never have happened, so asking for just the JSON would invite a guess.
    next = answer
      ? joinSections([
          `Your last reply could not be read. Do not review again: reply with only the result of the review you just did.\n${REPLY_FORMAT}`,
          input.formal?.section,
        ])
      : `Your previous turn ended without an answer. Continue the review where it stopped, or do it now if it was not done. The request was:\n\n${prompt}`;
  }
  // The question about conformance went wrong, but the review itself was readable.
  if (partial) return { reply: partial, unreadable: [], text };
  const name = kind === "review" ? "đánh giá" : "xác nhận sau khi sửa";
  return { reply: null, unreadable: [{ text: `Không đọc được kết quả ${name} của người đánh giá: ${problem}` }], text };
}

async function takeGates(ctx: Ctx): Promise<GateOutcome> {
  const result = await attempt(ctx, () => ctx.deps.runGates());
  if (result.ok) return { ran: true, issues: result.value.map((text) => ({ text })) };
  return { ran: false, issues: [{ text: `Không chạy được cổng kiểm tra chất lượng: ${result.error}` }] };
}

/** After the review, whose verdict it needs; also after the gates, so two test runs never share the worktree. */
async function takeConformance(ctx: Ctx, reply: ReviewReply | null): Promise<GateOutcome> {
  const { deps, input } = ctx;
  if (!input.formal || !deps.checkConformance) return { ran: true, issues: [] };
  const result = await attempt(ctx, () => deps.checkConformance!(reply?.conformance ?? null));
  throwIfCanceled(input.signal);
  if (result.ok) return { ran: true, issues: result.value };
  return { ran: false, issues: [{ text: `Không kiểm tra được độ khớp mã với mô hình AnTT: ${result.error}` }] };
}

const joinOutcomes = (a: GateOutcome, b: GateOutcome): GateOutcome => ({ ran: a.ran && b.ran, issues: [...a.issues, ...b.issues] });

async function takeDiff(ctx: Ctx): Promise<DiffInfo> {
  const result = await attempt(ctx, () => ctx.deps.diff());
  throwIfCanceled(ctx.input.signal);
  if (result.ok) return result.value;
  // Only a hint for the reviewer, who can run git: no reason to hold the job back.
  ctx.deps.log("warn", `Không lấy được diff, người đánh giá phải tự xem bằng git: ${result.error}`);
  return { diffStat: "", diffFiles: [], error: result.error };
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

const REPLY_FORMAT = [
  "End your reply with exactly one block of this form:",
  "<ade_review>",
  '{ "verdict": "APPROVED or CHANGES_REQUESTED", "summary": "...", "issues": [{ "taskId": "task-1", "text": "file:line, what is wrong, and the input that shows it" }] }',
  "</ade_review>",
  "`taskId` is the task whose files need the fix; leave it out when the fix spans tasks or belongs to none. APPROVED only with an empty `issues` list.",
].join("\n");

const SHARED_WORKTREE_RULES =
  "The worktree is shared and its changes are uncommitted: never commit, stash, reset, check out or clean anything.";

const bullets = (lines: readonly string[]): string => lines.map((line) => `- ${line}`).join("\n");

const joinSections = (sections: readonly (string | false | undefined)[]): string => sections.filter(Boolean).join("\n\n");

/** Starts a report line that asks for a change in a file its author does not own. */
const OUTSIDE = "OUTSIDE MY FILES:";
const asksOutside = ({ attempt: result }: FixReport): boolean =>
  result.ok && /^\W*OUTSIDE MY FILES:\W*(?!none\b|n\/a\b)\w/im.test(result.value);

const issueLines = (issues: readonly FastReviewIssue[]): string =>
  issues.map(({ taskId, text }, index) => `${index + 1}. ${taskId ? `[${taskId}] ` : ""}${text}`).join("\n");

function noteSection({ earlierNotes = [], revisionNote }: FastReviewInput): string {
  const notes = [...earlierNotes, ...(revisionNote ? [revisionNote] : [])];
  if (notes.length <= 1) return notes[0] ? `## Change requested by the user after seeing the result\n${notes[0]}` : "";
  return [
    "## Changes requested by the user after seeing the result",
    "Oldest first. All of them hold; where two contradict each other, the later one counts.",
    ...notes.map((note, index) => `${index + 1}. ${note}`),
  ].join("\n");
}

function reportSection(heading: string, reports: readonly FixReport[]): string {
  if (reports.length === 0) return "";
  const parts = reports.map(({ label, attempt: result }) =>
    result.ok
      ? `### ${label}\n${keepEnd(result.value, MAX_REPORT_CHARS) || "(no report)"}`
      : `### ${label}\nTHE TURN FAILED, its work may be missing or half done: ${result.error}`,
  );
  return `## ${heading}\n${parts.join("\n\n")}`;
}

function diffSection(ctx: Ctx, diff: DiffInfo): string {
  if (diff.error !== undefined) {
    return "## Diff\nADE could not read the diff. Inspect it yourself with git, new files included, and look for changes in files no task lists.";
  }
  const unowned = unownedFiles(diff.diffFiles, ctx.input.tasks.map((task) => task.plan));
  const more = unowned.length - MAX_LISTED_FILES;
  return joinSections([
    `## Diff stat\n${keepEnd(diff.diffStat, MAX_DIFF_STAT_CHARS) || "(empty)"}`,
    unowned.length > 0 &&
      `## Changed files that no task owns\nCheck that each of these changes was needed.\n${bullets(unowned.slice(0, MAX_LISTED_FILES))}${more > 0 ? `\n- and ${more} more, see git status` : ""}`,
  ]);
}

function checksText(input: FastReviewInput): string {
  return input.gateRunsTests
    ? "ADE runs the configured full test command itself at this moment: do not run the whole test suite. Run once only what that does not cover, such as the type check and lint, independent parts in parallel."
    : "Run the full checks once (type check, lint, the whole test suite), independent parts in parallel.";
}

function taskSection({ plan, completed, output }: FastReviewTask): string {
  return [
    `### ${plan.id}: ${plan.title} (${completed ? "completed" : "NOT completed"})`,
    plan.description,
    `Acceptance criteria:\n${bullets(plan.acceptanceCriteria) || "(none)"}`,
    `Files it owns: ${plan.files?.join(", ") || "(not listed)"}`,
    `Executor's report:\n${keepEnd(output, MAX_REPORT_CHARS) || "(none)"}`,
  ].join("\n");
}

function buildReviewPrompt(ctx: Ctx, diff: DiffInfo, revision: readonly FixReport[]): string {
  const { input } = ctx;
  return joinSections([
    "You are the **independent reviewer** of a finished job. Do NOT edit files and do not run git commands that change state.",
    "Several agents implemented the tasks below in parallel in one worktree. No one has reviewed anything yet: yours is the only review, so check the code itself and not just the reports.",
    `Worktree: ${input.cwd}`,
    `## Goal\n${input.goal}`,
    formatSpecSection(input.spec),
    `## Plan summary\n${input.planSummary}`,
    `## Tasks\n${input.tasks.map(taskSection).join("\n\n")}`,
    noteSection(input),
    reportSection("Report on the requested change", revision),
    diffSection(ctx, diff),
    input.minorConcerns.length > 0 &&
      `## Minor concerns from the plan review (not blocking by themselves)\n${bullets(input.minorConcerns.map((concern) => concern.text))}`,
    [
      "## What to look for",
      "- Contracts between tasks: types, signatures and assumptions that do not fit together, stubs left as TODO.",
      "- Requirements, acceptance criteria or requested changes that nobody implemented.",
      "- Defects that lose data or hide failures.",
      "- Tests that would still pass with the feature broken.",
      "- Behaviour changes outside the request.",
      "Confirm a suspected defect by running something small. Report only real defects, no style remarks. ADE already reports that a task is NOT completed: list only what such a task left broken.",
    ].join("\n"),
    `## Checks\n${checksText(input)} A failing check is an issue.`,
    `## Reply\n${REPLY_FORMAT}`,
    input.formal?.section,
  ]);
}

function buildConfirmPrompt(
  ctx: Ctx,
  open: { issues: readonly FastReviewIssue[]; firstUnreadable: boolean },
  reports: readonly FixReport[],
  diff: DiffInfo,
): string {
  const { input } = ctx;
  return joinSections([
    "You are the independent reviewer of this job. The issues below were handed to the executors; check the result. Do NOT edit files and do not run git commands that change state.",
    `Worktree: ${input.cwd}`,
    `## Goal\n${input.goal}`,
    noteSection(input),
    `## Issues\n${issueLines(open.issues)}`,
    open.firstUnreadable && "Your first review could not be read, so also list every defect you found in it that is not above.",
    reportSection("Reports of the executors", reports),
    diffSection(ctx, diff),
    [
      "## What to do",
      "1. Check each issue in the code, not only in the reports.",
      "2. Check whether the fixes broke something else.",
      `3. ${checksText(input)}`,
      "There is no further fix round. List only what is still wrong or newly broken; an issue you leave out counts as solved. If you could not check one, list it and say so.",
    ].join("\n"),
    `## Reply\n${REPLY_FORMAT}`,
    input.formal?.section,
  ]);
}

function buildRevisionPrompt(input: FastReviewInput): string {
  return joinSections([
    input.earlierNotes?.length
      ? "The user saw the finished job and asks for a change: the last one below. Apply it and keep the earlier ones intact."
      : "The user saw the finished job and asks for a change. Apply it.",
    `Worktree: ${input.cwd}`,
    `## Goal of the job\n${input.goal}`,
    noteSection(input),
    [
      "## Rules",
      "- Run git status and git diff first: an earlier attempt at this change may already be there. Continue from it.",
      "- You may edit any file of the worktree, also those of other tasks; no one else is working in it now.",
      `- ${SHARED_WORKTREE_RULES}`,
      "- Run the related tests, not the whole suite: a full review follows.",
      "- Report what you changed, how you checked it, and what is left.",
    ].join("\n"),
  ]);
}

function buildOwnerFixPrompt(input: FastReviewInput, plan: WorkspaceTaskPlan, issues: readonly FastReviewIssue[]): string {
  return joinSections([
    `An independent reviewer found defects in your task ${plan.id}: ${plan.title}. Fix them.`,
    `Worktree: ${input.cwd}`,
    `## Goal of the job\n${input.goal}`,
    noteSection(input),
    `## Issues\n${issueLines(issues)}`,
    [
      "## Rules",
      `- Other executors are fixing their own tasks in this worktree right now. Edit only your files: ${plan.files?.join(", ") || "those your task needed"}.`,
      `- When a fix needs a change in another file, do not make it. End your report with one line per change: \`${OUTSIDE} <file>: <exact change>\`. Another agent makes it afterwards.`,
      `- ${SHARED_WORKTREE_RULES}`,
      "- Add or correct a test that fails without the fix where that makes sense. Run only the related tests: the full checks follow.",
      "- Report for each issue what you changed, or why it is not a defect.",
    ].join("\n"),
  ]);
}

function buildGeneralFixPrompt(input: FastReviewInput, issues: readonly FastReviewIssue[], reports: readonly FixReport[]): string {
  return joinSections([
    issues.length > 0
      ? "The review of the whole job left issues that belong to no single task. Fix them one after another."
      : `The executors of single tasks need changes in files they do not own. Make every change marked \`${OUTSIDE}\` in the reports below.`,
    `Worktree: ${input.cwd}`,
    `## Goal of the job\n${input.goal}`,
    noteSection(input),
    issues.length > 0 && `## Issues\n${issueLines(issues)}`,
    reportSection("What the executors of the single tasks just reported", reports),
    [
      "## Rules",
      "- You may edit any file of the worktree; no one else is working in it now. Also make the changes the reports above ask for in files their authors do not own.",
      "- Run git status and git diff first: part of the work may already be there.",
      `- ${SHARED_WORKTREE_RULES}`,
      "- Run the related tests and the check that failed, not the whole suite: the full checks follow.",
      "- Report for each issue what you changed, or why it is not a defect.",
    ].join("\n"),
  ]);
}

// ---------------------------------------------------------------------------
// Phases
// ---------------------------------------------------------------------------

async function applyRevision(ctx: Ctx, note: string): Promise<{ failed: FastReviewIssue[]; reports: FixReport[] }> {
  const { deps, input, generalist } = ctx;
  const issue = { text: `Yêu cầu sửa của người dùng chưa làm xong: ${note}` };
  deps.onState("fixing", [issue.text]);
  if (!generalist) {
    deps.log("warn", "Không có task nào hoàn thành để giao yêu cầu sửa của người dùng.");
    return { failed: [issue], reports: [] };
  }
  const label = generalist.plan.id;
  deps.log("info", `Giao yêu cầu sửa của người dùng cho ${label}.`);
  const result = await attempt(ctx, () => deps.fix(label, buildRevisionPrompt(input)));
  throwIfCanceled(input.signal);
  if (!result.ok) deps.log("warn", `Lượt làm theo yêu cầu sửa của người dùng bị lỗi: ${result.error}`);
  return { failed: result.ok ? [] : [issue], reports: [{ label, attempt: result }] };
}

async function fixIssues(ctx: Ctx, generalist: FastReviewTask, issues: readonly FastReviewIssue[]): Promise<FixReport[]> {
  const { deps, input } = ctx;
  const fix = async (taskId: string, label: string, prompt: string): Promise<FixReport> => {
    const result = await attempt(ctx, () => deps.fix(taskId, prompt));
    if (!result.ok && !input.signal.aborted) deps.log("warn", `Lượt sửa của ${label} bị lỗi: ${result.error}`);
    return { label, attempt: result };
  };

  const started: { plan: WorkspaceTaskPlan; done: Promise<FixReport> }[] = [];
  for (const { plan } of input.tasks) {
    const own = issues.filter((issue) => issue.taskId === plan.id);
    if (own.length === 0) continue;
    // Tasks that ran one after another may own the same file; those fixes must not overlap either.
    const before = started.filter((other) => tasksConflict(other.plan, plan)).map((other) => other.done);
    const done = Promise.all(before).then(() => fix(plan.id, plan.id, buildOwnerFixPrompt(input, plan, own)));
    started.push({ plan, done });
  }
  const reports = await Promise.all(started.map((entry) => entry.done));
  throwIfCanceled(input.signal);

  const shared = issues.filter((issue) => !issue.taskId);
  if (shared.length > 0 || reports.some(asksOutside)) {
    const { id } = generalist.plan;
    reports.push(await fix(id, `${id} (issues without a task)`, buildGeneralFixPrompt(input, shared, reports)));
    throwIfCanceled(input.signal);
  }
  return reports;
}

/** What is still open after the confirmation; an earlier issue goes away only when something says it is solved. */
function openAfterConfirm(
  found: readonly FastReviewIssue[],
  gates: GateOutcome,
  confirm: ReviewOutcome,
  gatesAgain: GateOutcome,
): FastReviewIssue[] {
  const settled = confirm.reply !== null && !confirm.reply.vague;
  return [
    ...(settled ? [] : found),
    ...(confirm.reply?.issues ?? []),
    ...(!gatesAgain.ran && gates.ran ? gates.issues : []),
    ...gatesAgain.issues,
    ...confirm.unreadable,
  ];
}

/** Reporting must not decide the review: a failed log line or state write is dropped, not thrown. */
function withSafeReporting(deps: FastReviewDeps): FastReviewDeps {
  const log: FastReviewDeps["log"] = (level, message) => {
    try {
      deps.log(level, message);
    } catch {
      // Nowhere left to report it.
    }
  };
  return {
    log,
    onState: (status, issues) => {
      try {
        deps.onState(status, issues);
      } catch (error) {
        log("warn", `Không lưu được trạng thái đánh giá: ${errorText(error)}`);
      }
    },
    review: (kind, prompt) => deps.review(kind, prompt),
    fix: (taskId, prompt) => deps.fix(taskId, prompt),
    runGates: () => deps.runGates(),
    ...(deps.checkConformance ? { checkConformance: (verdicts) => deps.checkConformance!(verdicts) } : {}),
    diff: () => deps.diff(),
  };
}

/** Rejects only when `signal` aborts; any other failure becomes an open issue. */
export async function runFastReview(rawDeps: FastReviewDeps, input: FastReviewInput): Promise<FastReviewResult> {
  const deps = withSafeReporting(rawDeps);
  const { signal } = input;
  const generalist = input.tasks.findLast((task) => task.completed);
  const ctx: Ctx = { deps, input, generalist };
  throwIfCanceled(signal);

  const unfinished = input.tasks
    .filter((task) => !task.completed)
    .map(({ plan }) => ({ taskId: plan.id, text: `Task ${plan.id} (${plan.title}) chưa hoàn thành.` }));
  const finish = (openIssues: FastReviewIssue[], reviewText: string): FastReviewResult => {
    const approved = input.reviewEnabled && openIssues.length === 0;
    deps.onState(approved ? "approved" : "changes_requested", texts(openIssues));
    deps.log(
      approved ? "info" : "warn",
      approved ? "Đánh giá chung: đạt." : `Đánh giá chung: chưa đạt, còn ${openIssues.length} vấn đề.`,
    );
    return { approved, openIssues, reviewText };
  };

  const note = input.revisionNote?.trim();
  const revision = note ? await applyRevision(ctx, note) : { failed: [], reports: [] };

  deps.onState("reviewing", texts([...revision.failed, ...unfinished]));
  if (!input.reviewEnabled) {
    deps.log("warn", "Đánh giá đang tắt: chỉ chạy cổng kiểm tra, không sửa tự động và kết quả không được tính là đạt.");
    const gates = joinOutcomes(await takeGates(ctx), await takeConformance(ctx, null));
    throwIfCanceled(signal);
    return finish([...revision.failed, ...gates.issues, ...unfinished], "");
  }

  deps.log("info", `Bắt đầu đánh giá chung ${input.tasks.length} task, chạy cổng kiểm tra cùng lúc.`);
  const reviewPrompt = buildReviewPrompt(ctx, await takeDiff(ctx), revision.reports);
  const [review, gates] = await Promise.all([takeReview(ctx, "review", reviewPrompt), takeGates(ctx)]);
  throwIfCanceled(signal);
  const conformance = await takeConformance(ctx, review.reply);

  const found = [...revision.failed, ...(review.reply?.issues ?? [])];
  const fixable = [...found, ...(gates.ran ? gates.issues : []), ...(conformance.ran ? conformance.issues : [])];
  const open = [...found, ...gates.issues, ...conformance.issues, ...review.unreadable, ...unfinished];
  deps.log(
    open.length > 0 ? "warn" : "info",
    `Đánh giá xong: ${review.reply?.issues.length ?? 0} vấn đề từ người đánh giá, ${gates.issues.length} từ cổng kiểm tra${input.formal ? `, ${conformance.issues.length} về độ khớp mã` : ""}.`,
  );
  if (fixable.length === 0) return finish(open, review.text);
  if (!generalist) {
    deps.log("warn", "Không có task nào hoàn thành để giao việc sửa.");
    return finish(open, review.text);
  }

  deps.onState("fixing", texts(open));
  deps.log("info", `Bắt đầu sửa ${fixable.length} vấn đề.`);
  const reports = await fixIssues(ctx, generalist, fixable);

  deps.onState("confirming", texts(open));
  deps.log("info", `Sửa xong, kiểm tra lại ${fixable.length} vấn đề.`);
  const confirmPrompt = buildConfirmPrompt(
    ctx,
    { issues: fixable, firstUnreadable: review.reply === null },
    reports,
    await takeDiff(ctx),
  );
  const [confirm, gatesAgain] = await Promise.all([takeReview(ctx, "confirm", confirmPrompt), takeGates(ctx)]);
  throwIfCanceled(signal);
  const conformanceAgain = await takeConformance(ctx, confirm.reply);

  // An unread first review stays open: the confirmation only covers the fixes.
  const left = [
    ...openAfterConfirm(found, gates, confirm, gatesAgain),
    ...(!conformanceAgain.ran && conformance.ran ? conformance.issues : []),
    ...conformanceAgain.issues,
    ...review.unreadable,
    ...unfinished,
  ];
  return finish(left, confirm.text || review.text);
}
