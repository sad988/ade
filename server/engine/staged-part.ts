/** One part of the staged plan debate: its draft, critique, revision and lock. */
import type {
  AdeRun,
  DebateVerdict,
  MinorConcern,
  PlanPiece,
  PlanPieceId,
  PlanReopen,
  PlanStages,
  SpecSeed,
} from "../../shared/contracts";
import { parseCritiqueOutput, type ProposalChanges, verdictToDebateBadge } from "../debate-parser";
import { type ProposalDoc, type ProposalTurn, readProposalDoc } from "../debate-patch";
import { crossCheckPlan, type DraftPieceId, lockPiece, type PieceIssue, resolvePieceTurn } from "./plan-pieces";
import {
  buildPieceCriticPrompt,
  buildPieceDraftPrompt,
  buildPieceRetryPrompt,
  buildPieceRevisionPrompt,
  buildPieceSynthesizerPrompt,
  parseReopenRequest,
} from "./staged-prompts";

export interface StagedTurnOutcome {
  summary: string;
  verdict: DebateVerdict;
  /** Whole plan after this turn (drafter and synthesizer turns). */
  mergedProposalText?: string;
  /** Set on attempt 1 to ask the same agent once more with this prompt. */
  retryPrompt?: string;
}

export interface StagedTurn {
  piece: PlanPieceId;
  role: "proposer" | "critic" | "synthesizer";
  /**
   * Agent to reuse. Requirements, tasks and cross-check use "main", properties use "formal",
   * so the two parallel parts never share an agent. Two turns with the same key and role never overlap.
   */
  agentKey: "main" | "formal";
  round: number;
  /** `fresh` = this agent has had no turn yet in this process (first turn, restart). */
  prompt: (fresh: boolean) => string;
  /** Context for a model that takes over mid-turn after a quota swap. */
  handoff: () => string;
  /** Reads the reply; called again with attempt 2 after a retry. */
  interpret: (raw: string, attempt: 1 | 2) => StagedTurnOutcome;
}

export interface StagedDebateDeps {
  getRun: () => AdeRun;
  mutate: (fn: (run: AdeRun) => void) => void;
  log: (level: "info" | "warn", message: string) => void;
  now: () => string;
  /** Unread human replies on the debate thread, formatted, or "". Each reply is returned once. */
  takeHumanReplies: () => string;
  /**
   * Runs one agent turn and records its DebateMessage (with `piece`), forum post and role time.
   * Rejects when `signal` aborts, after stopping the agent's turn.
   */
  runTurn: (turn: StagedTurn, signal: AbortSignal) => Promise<void>;
}

export interface StagedDebateInput {
  formal: boolean;
  specSeed: SpecSeed | null;
  /** Set when a person asked for changes at the plan gate. */
  humanReopen?: PlanReopen;
  signal: AbortSignal;
}

/** State of one pass that is not worth persisting. */
export interface StagedContext {
  deps: StagedDebateDeps;
  input: StagedDebateInput;
  /** Non-blocking suggestions of the last critique, for the next revision. */
  suggestions: Map<DraftPieceId, string[]>;
  /** Why the last reply of a part without any draft was unusable, for its next draft. */
  replyErrors: Map<DraftPieceId, string[]>;
  /** Parts accepted in this pass; an accepted empty property list looks like no draft otherwise. */
  drafted: Set<DraftPieceId>;
  /** Plan when the current reopening began; lost on a restart. */
  beforeReopen?: ProposalDoc;
}

export const PIECE_LABELS: Record<PlanPieceId, string> = {
  requirements: "Yêu cầu",
  formal: "Tính chất AnTT",
  tasks: "Chia task",
  cross_check: "Kiểm tra chéo",
};

// ---------------------------------------------------------------------------
// Persisted state
// ---------------------------------------------------------------------------

export function stagesOf(ctx: StagedContext): PlanStages {
  const stages = ctx.deps.getRun().planStages;
  if (!stages) throw new Error("Thiếu trạng thái các phần của kế hoạch.");
  return stages;
}

export function findPiece(stages: PlanStages, id: PlanPieceId): PlanPiece | undefined {
  return stages.pieces.find((piece) => piece.id === id);
}

function pieceOf(ctx: StagedContext, id: PlanPieceId): PlanPiece {
  const piece = findPiece(stagesOf(ctx), id);
  if (!piece) throw new Error(`Kế hoạch không có phần "${PIECE_LABELS[id]}".`);
  return piece;
}

export function updateStages(ctx: StagedContext, fn: (stages: PlanStages, run: AdeRun) => void): void {
  ctx.deps.mutate((run) => {
    if (!run.planStages) return;
    fn(run.planStages, run);
    // Cross-checks are not debate rounds and do not count towards `maxDebateRounds`.
    run.currentRound = Math.max(0, ...run.planStages.pieces.filter((p) => p.id !== "cross_check").map((p) => p.round));
  });
}

export function updatePiece(ctx: StagedContext, id: PlanPieceId, fn: (piece: PlanPiece) => void): void {
  updateStages(ctx, (stages) => {
    const piece = findPiece(stages, id);
    if (piece) fn(piece);
  });
}

export function currentDoc(ctx: StagedContext): ProposalDoc {
  return readProposalDoc(stagesOf(ctx).draftText) ?? { summary: "", spec: null, tasks: [], formalProperties: [] };
}

/** Lock a part; what it leaves open replaces what its earlier lock left open. */
export function lockWith(ctx: StagedContext, id: PlanPieceId, by: "consensus" | "synthesizer", leftOpen: readonly string[]): void {
  const prefix = `${PIECE_LABELS[id]}: `;
  updateStages(ctx, (stages) => {
    lockPiece(stages, id, by);
    const kept = stages.unresolved.filter((text) => !text.startsWith(prefix));
    stages.unresolved = [...new Set([...kept, ...leftOpen.map((text) => prefix + text)])];
  });
}

/** Add the wall time since `startedAt` to a part. */
export function addPieceTime(ctx: StagedContext, id: PlanPieceId, startedAt: string): void {
  const ms = Date.parse(ctx.deps.now()) - Date.parse(startedAt);
  if (!(ms >= 0)) return;
  ctx.deps.mutate((run) => {
    run.timings ??= {};
    run.timings.pieceMs = { ...run.timings.pieceMs, [id]: (run.timings.pieceMs?.[id] ?? 0) + ms };
  });
}

export function throwIfCanceled(signal: AbortSignal): void {
  if (signal.aborted) throw new Error("Run canceled.");
}

export async function takeTurn(ctx: StagedContext, turn: StagedTurn, signal: AbortSignal): Promise<void> {
  throwIfCanceled(signal);
  await ctx.deps.runTurn(turn, signal);
  throwIfCanceled(signal);
}

// ---------------------------------------------------------------------------
// Helpers of one part
// ---------------------------------------------------------------------------

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function hasDraft(ctx: StagedContext, id: DraftPieceId): boolean {
  if (ctx.drafted.has(id) || pieceOf(ctx, id).version > 0) return true;
  const doc = currentDoc(ctx);
  if (id === "requirements") return Boolean(doc.spec?.markdown.trim());
  return (id === "tasks" ? doc.tasks : doc.formalProperties).length > 0;
}

function codeIssuesOf(ctx: StagedContext, id: DraftPieceId): PieceIssue[] {
  return crossCheckPlan(currentDoc(ctx), ctx.deps.getRun().targets, { formal: ctx.input.formal }).filter(
    (issue) => issue.piece === id,
  );
}

function describePiece(id: DraftPieceId, doc: ProposalDoc): string {
  if (id === "requirements") return doc.summary;
  return id === "tasks" ? `Đã chia ${doc.tasks.length} task.` : `Đã soạn ${doc.formalProperties.length} tính chất AnTT.`;
}

function bullets(lines: readonly string[]): string {
  return lines.map((line) => `- ${line}`).join("\n");
}

const agentKeyOf = (id: DraftPieceId): "main" | "formal" => (id === "formal" ? "formal" : "main");

/** What a model taking over a turn needs besides the prompt, which always holds the current plan. */
export function handoffText(ctx: StagedContext, id: PlanPieceId, role: StagedTurn["role"], notes: readonly string[]): string {
  const run = ctx.deps.getRun();
  return [
    `Goal: ${run.goal}`,
    `You are the ${role} for the "${id}" part of a plan that is debated part by part.`,
    run.docsContextSummary ? `Documentation brief:\n${run.docsContextSummary}` : "",
    notes.length > 0 ? `Open points of this part:\n${bullets(notes)}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function promptBase(ctx: StagedContext, piece: DraftPieceId, fresh: boolean) {
  const run = ctx.deps.getRun();
  return {
    piece,
    goal: run.goal,
    ...(fresh && run.docsContextSummary ? { contextBrief: run.docsContextSummary } : {}),
    draftText: stagesOf(ctx).draftText,
    formal: ctx.input.formal,
  };
}

/** An accepted reopen request pauses both parallel parts after their current turn. */
const reopenRequested = (ctx: StagedContext): boolean => (stagesOf(ctx).requestedReopens?.length ?? 0) > 0;

/** Accepts a reopen request while the automatic limit allows it; otherwise leaves it for the plan gate. */
function handleReopenRequest(ctx: StagedContext, id: DraftPieceId, raw: string): boolean {
  if (id === "requirements") return false;
  const request = parseReopenRequest(raw, id);
  if (!request) return false;
  if (stagesOf(ctx).autoReopens < 1) {
    // Saved at once: the other part may still be busy when the process restarts.
    updateStages(ctx, (stages) => {
      stages.requestedReopens = [...(stages.requestedReopens ?? []), request];
    });
    return true;
  }
  const ids = request.requirementIds.length > 0 ? ` ${request.requirementIds.join(", ")}` : "";
  const problem = `Đề nghị mở lại yêu cầu${ids} chưa được giải quyết: ${request.reason}`;
  if (!stagesOf(ctx).unresolved.includes(problem)) {
    updateStages(ctx, (stages) => stages.unresolved.push(problem));
    ctx.deps.log("warn", `${PIECE_LABELS[id]}: đã hết lượt tự mở lại yêu cầu. ${problem}. Vấn đề được đưa ra cổng duyệt.`);
  }
  return false;
}

/** Merge a reply into the latest draft. Synchronous, so a parallel part's write is never lost. */
function mergeReply(ctx: StagedContext, id: DraftPieceId, raw: string): ProposalTurn {
  const { reopenedIds } = pieceOf(ctx, id);
  const turn = resolvePieceTurn(id, raw, stagesOf(ctx).draftText, {
    formal: ctx.input.formal,
    ...(reopenedIds ? { reopenedIds } : {}),
  });
  if (turn.kind !== "invalid") {
    ctx.drafted.add(id);
    updateStages(ctx, (stages) => {
      stages.draftText = turn.text;
    });
    const removed = [...(turn.changes?.removed ?? []), ...(turn.changes?.removedRequirementIds ?? [])];
    if (removed.length > 0) ctx.deps.log("warn", `${PIECE_LABELS[id]}: đã bỏ khỏi kế hoạch: ${removed.join(", ")}.`);
  }
  return turn;
}

function retryPromptFor(ctx: StagedContext, id: DraftPieceId, errors: readonly string[]): string {
  const { reopenedIds } = pieceOf(ctx, id);
  return buildPieceRetryPrompt({ ...promptBase(ctx, id, false), errors, ...(reopenedIds ? { reopenedIds } : {}) });
}

// ---------------------------------------------------------------------------
// Turns
// ---------------------------------------------------------------------------

interface DraftResult {
  /** False when the part has no draft yet, or its open concerns were not acted on: nothing new to judge. */
  reviewable: boolean;
  changes: ProposalChanges | null;
}

const NO_CHANGES: ProposalChanges = { added: [], changed: [], removed: [], removedRequirementIds: [] };

async function draftTurn(
  ctx: StagedContext,
  id: DraftPieceId,
  round: number,
  signal: AbortSignal,
): Promise<DraftResult> {
  const { deps, input } = ctx;
  const revising = hasDraft(ctx, id);
  updatePiece(ctx, id, (piece) => {
    piece.round = round;
    piece.status = revising ? "revising" : "drafting";
  });
  const { openConcerns, reopenedIds } = pieceOf(ctx, id);
  const replies = deps.takeHumanReplies();
  const suggestions = ctx.suggestions.get(id) ?? [];
  const notes = replies ? [...openConcerns, replies] : openConcerns;
  // Replies are handed out only once: keep them until a Critic has checked that they were followed.
  if (replies) {
    updatePiece(ctx, id, (piece) => {
      piece.openConcerns = notes;
    });
  }
  const replyErrors = ctx.replyErrors.get(id) ?? [];
  const result: DraftResult = { reviewable: revising && notes.length === 0, changes: null };

  const prompt = (fresh: boolean): string => {
    const base = promptBase(ctx, id, fresh);
    if (!revising) {
      const points = [...openConcerns, ...replyErrors];
      const userNote = [points.length > 0 ? bullets(points) : "", replies].filter(Boolean).join("\n\n");
      return buildPieceDraftPrompt({
        ...base,
        autoCreateWorktree: deps.getRun().config.autoCreateWorktree,
        ...(id === "requirements" ? { specSeed: input.specSeed } : {}),
        ...(userNote ? { userNote } : {}),
      });
    }
    const feedback = [
      openConcerns.length > 0
        ? bullets(openConcerns)
        : "The debate was interrupted. Check this part of the draft against the goal and complete it.",
      suggestions.length > 0 ? `Suggestions (optional):\n${bullets(suggestions)}` : "",
    ];
    return buildPieceRevisionPrompt({
      ...base,
      round,
      feedback: feedback.filter(Boolean).join("\n\n"),
      ...(replies ? { userNote: replies } : {}),
      ...(reopenedIds ? { reopenedIds } : {}),
    });
  };

  const interpret = (raw: string, attempt: 1 | 2): StagedTurnOutcome => {
    const turn = mergeReply(ctx, id, raw);
    const reopening = handleReopenRequest(ctx, id, raw);
    if (turn.kind !== "invalid") {
      result.reviewable = true;
      ctx.replyErrors.delete(id);
      result.changes = revising ? turn.changes : null;
      return {
        summary: describePiece(id, turn.doc),
        verdict: revising ? "PLAN_READY" : "PROPOSAL",
        mergedProposalText: turn.text,
      };
    }
    const kept: StagedTurnOutcome = {
      summary: reopening
        ? "Đề nghị mở lại yêu cầu."
        : `Giữ bản trước vì câu trả lời không dùng được: ${turn.errors.join("; ")}`,
      verdict: revising ? "PLAN_READY" : "PROPOSAL",
      mergedProposalText: stagesOf(ctx).draftText,
    };
    if (reopening) return kept;
    if (attempt === 1) return { ...kept, retryPrompt: retryPromptFor(ctx, id, turn.errors) };

    result.changes = revising ? NO_CHANGES : null;
    if (!revising) ctx.replyErrors.set(id, turn.errors);
    deps.log(
      "warn",
      `${PIECE_LABELS[id]}, vòng ${round}: bản gửi lại vẫn không dùng được (${turn.errors.join("; ")}). ${
        revising ? "Giữ nguyên bản trước." : "Phần này chưa có bản nào dùng được."
      }`,
    );
    return kept;
  };

  await takeTurn(
    ctx,
    {
      piece: id,
      role: "proposer",
      agentKey: agentKeyOf(id),
      round,
      prompt,
      handoff: () => handoffText(ctx, id, "proposer", notes),
      interpret,
    },
    signal,
  );
  return result;
}

/** Returns true when the part got locked. */
async function criticTurn(
  ctx: StagedContext,
  id: DraftPieceId,
  round: number,
  changes: ProposalChanges | null,
  signal: AbortSignal,
): Promise<boolean> {
  updatePiece(ctx, id, (piece) => {
    piece.status = "reviewing";
  });
  const { minorConcerns, openConcerns, reopenedIds } = pieceOf(ctx, id);
  const knownIssues = codeIssuesOf(ctx, id).map((issue) => issue.text);
  const earlierConcerns = openConcerns.filter((text) => !knownIssues.includes(text));
  let critique: ReturnType<typeof parseCritiqueOutput> | undefined;
  let reopening = false;

  await takeTurn(
    ctx,
    {
      piece: id,
      role: "critic",
      agentKey: agentKeyOf(id),
      round,
      prompt: (fresh) =>
        buildPieceCriticPrompt({
          ...promptBase(ctx, id, fresh),
          round,
          maxRounds: ctx.deps.getRun().config.maxDebateRounds,
          changes,
          openMinorConcerns: minorConcerns,
          knownIssues,
          earlierConcerns,
          ...(reopenedIds ? { reopenedIds } : {}),
        }),
      handoff: () => handoffText(ctx, id, "critic", [...knownIssues, ...earlierConcerns]),
      interpret: (raw) => {
        critique = parseCritiqueOutput(raw);
        reopening = handleReopenRequest(ctx, id, raw);
        return { summary: critique.summary, verdict: verdictToDebateBadge(critique.verdict) };
      },
    },
    signal,
  );
  if (!critique) throw new Error(`${PIECE_LABELS[id]}: không nhận được phản biện của Critic.`);

  const { verdict, summary, concerns, suggestions } = critique;
  const minor: MinorConcern[] = critique.minorConcerns;
  const blocking = verdict === "CONSENSUS" ? [] : concerns.length > 0 ? concerns : [summary];
  ctx.suggestions.set(id, suggestions);
  updatePiece(ctx, id, (piece) => {
    piece.minorConcerns = minor;
    piece.openConcerns = [...new Set([...knownIssues, ...blocking])];
  });
  if (reopening || knownIssues.length > 0 || blocking.length > 0) return false;
  lockWith(ctx, id, "consensus", []);
  ctx.deps.log("info", `${PIECE_LABELS[id]}: đã khoá sau ${round} vòng, hai bên đồng thuận.`);
  return true;
}

/** The part ran out of rounds: settle it alone and leave its open concerns for the plan gate. */
async function synthesizerTurn(ctx: StagedContext, id: DraftPieceId, round: number, signal: AbortSignal): Promise<void> {
  const known = new Set(codeIssuesOf(ctx, id).map((issue) => issue.text));
  const { openConcerns, reopenedIds } = pieceOf(ctx, id);
  const drafted = hasDraft(ctx, id);
  let errors: string[] = [];

  await takeTurn(
    ctx,
    {
      piece: id,
      role: "synthesizer",
      agentKey: agentKeyOf(id),
      round,
      prompt: (fresh) =>
        buildPieceSynthesizerPrompt({
          ...promptBase(ctx, id, fresh),
          openConcerns,
          ...(reopenedIds ? { reopenedIds } : {}),
        }),
      handoff: () => handoffText(ctx, id, "synthesizer", openConcerns),
      interpret: (raw, attempt) => {
        const turn = mergeReply(ctx, id, raw);
        errors = turn.kind === "invalid" ? turn.errors : [];
        const outcome: StagedTurnOutcome = {
          summary: errors.length > 0 ? `Không dùng được bản chốt: ${errors.join("; ")}` : describePiece(id, currentDoc(ctx)),
          verdict: "PLAN_READY",
          mergedProposalText: stagesOf(ctx).draftText,
        };
        // Without any earlier draft an unusable reply would end the run, so ask once more.
        return errors.length > 0 && !drafted && attempt === 1
          ? { ...outcome, retryPrompt: retryPromptFor(ctx, id, errors) }
          : outcome;
      },
    },
    signal,
  );

  if (errors.length > 0) {
    if (!drafted && id !== "formal") {
      throw new Error(`Không soạn được phần "${PIECE_LABELS[id]}" của kế hoạch: ${errors.join("; ")}`);
    }
    ctx.deps.log("warn", `${PIECE_LABELS[id]}: không dùng được bản chốt của Synthesizer (${errors.join("; ")}). Giữ bản gần nhất.`);
  }
  // Code problems are checked again; the Critic's concerns cannot be, so all of them stay visible.
  const leftOpen = [
    ...openConcerns.filter((text) => !known.has(text)),
    ...codeIssuesOf(ctx, id).map((issue) => issue.text),
    ...(errors.length > 0 && !drafted ? ["Không soạn được phần này, kế hoạch chưa có tính chất nào."] : []),
  ];
  lockWith(ctx, id, "synthesizer", leftOpen);
  ctx.deps.log("warn", `${PIECE_LABELS[id]}: hết ${round} vòng mà chưa đồng thuận, Synthesizer đã chốt riêng phần này.`);
}

/** Run one part until it is locked, or until a reopen request pauses it. */
async function debatePart(ctx: StagedContext, id: DraftPieceId, signal: AbortSignal): Promise<void> {
  const { maxDebateRounds } = ctx.deps.getRun().config;
  // A part interrupted by a restart repeats its current round; a (re)opened one is at round 0.
  for (let round = Math.max(1, pieceOf(ctx, id).round); ; round++) {
    const { reviewable, changes } = await draftTurn(ctx, id, round, signal);
    if (reopenRequested(ctx)) return;
    if (reviewable && (await criticTurn(ctx, id, round, changes, signal))) return;
    if (reopenRequested(ctx)) return;
    if (round >= maxDebateRounds) return synthesizerTurn(ctx, id, round, signal);
  }
}

export async function runPart(ctx: StagedContext, id: DraftPieceId, signal: AbortSignal): Promise<void> {
  const startedAt = ctx.deps.now();
  try {
    await debatePart(ctx, id, signal);
  } finally {
    addPieceTime(ctx, id, startedAt);
  }
}

/**
 * Run the open later parts at the same time. The first failure stops the other part and is rethrown
 * once both have settled. Reopen requests that paused them are in `requestedReopens`.
 */
export async function runParallelParts(ctx: StagedContext, ids: readonly DraftPieceId[]): Promise<void> {
  const branches = ids.map((id) => ({ id, controller: new AbortController() }));
  const abortAll = (): void => branches.forEach(({ controller }) => controller.abort());
  const { signal } = ctx.input;
  if (signal.aborted) abortAll();
  signal.addEventListener("abort", abortAll, { once: true });

  let failure: { error: unknown } | null = null;
  const settle = async ({ id, controller }: (typeof branches)[number]): Promise<void> => {
    try {
      await runPart(ctx, id, controller.signal);
    } catch (error) {
      if (failure) return;
      failure = { error };
      if (branches.length > 1 && !signal.aborted) {
        ctx.deps.log("warn", `${PIECE_LABELS[id]} bị lỗi (${errorText(error)}). Dừng phần chạy song song còn lại.`);
      }
      abortAll();
    }
  };
  try {
    await Promise.all(branches.map(settle));
  } finally {
    signal.removeEventListener("abort", abortAll);
  }
  const failed = failure as { error: unknown } | null;
  if (failed) throw failed.error;
}
