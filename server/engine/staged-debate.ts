/** Orchestrates the staged plan debate. Knows nothing about Paseo: agent turns go through `runTurn`. */
import type { AdeRun, MinorConcern, PlanPiece, PlanReopen, PlanStages } from "../../shared/contracts";
import { extractSpecRequirementIds } from "../debate-parser";
import { type ProposalDoc, readProposalDoc } from "../debate-patch";
import {
  createPlanStages,
  crossCheckPlan,
  type DraftPieceId,
  invalidatedBy,
  type PieceIssue,
  planRequirementIds,
} from "./plan-pieces";
import {
  addPieceTime,
  currentDoc,
  findPiece,
  handoffText,
  lockWith,
  PIECE_LABELS,
  runParallelParts,
  runPart,
  type StagedContext,
  type StagedDebateDeps,
  type StagedDebateInput,
  stagesOf,
  takeTurn,
  throwIfCanceled,
  updatePiece,
  updateStages,
} from "./staged-part";
import { buildCrossCheckPrompt, type CrossCheckReply, parseCrossCheckReply, parseReopenRequest } from "./staged-prompts";

export type { StagedDebateDeps, StagedDebateInput, StagedTurn, StagedTurnOutcome } from "./staged-part";

export interface StagedDebateResult {
  planText: string;
  /** Every part agreed and nothing is left unresolved. */
  consensus: boolean;
  unresolved: string[];
  minorConcerns: MinorConcern[];
}

const LATER_PARTS = ["formal", "tasks"] as const;

const unique = (values: readonly string[]): string[] => [...new Set(values)];

/** The parts of this run; a stale formal part is ignored once verification is off. */
function activePieces(ctx: StagedContext): PlanPiece[] {
  return stagesOf(ctx).pieces.filter((piece) => piece.id !== "formal" || ctx.input.formal);
}

function openLaterParts(ctx: StagedContext): DraftPieceId[] {
  const open = activePieces(ctx).filter((piece) => piece.status !== "locked").map((piece) => piece.id);
  return LATER_PARTS.filter((id) => open.includes(id));
}

function allMinorConcerns(ctx: StagedContext): MinorConcern[] {
  const seen = new Set<string>();
  return activePieces(ctx)
    .flatMap((piece) => piece.minorConcerns)
    .filter(({ text }) => {
      const key = text.replace(/\s+/g, " ").trim().toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

// ---------------------------------------------------------------------------
// Reopening
// ---------------------------------------------------------------------------

/** Requests raised together count as one reopening; one request without ids makes it broad. */
function mergeReopens(requests: readonly PlanReopen[]): PlanReopen {
  const broad = requests.some((request) => request.requirementIds.length === 0);
  return {
    by: requests.find((request) => request.by === "human")?.by ?? requests[0]!.by,
    requirementIds: broad ? [] : unique(requests.flatMap((request) => request.requirementIds)),
    reason: unique(requests.map((request) => request.reason)).join("; "),
  };
}

function reopenNote(reopen: PlanReopen): string {
  const ids = reopen.requirementIds.length > 0 ? ` (${reopen.requirementIds.join(", ")})` : "";
  return `${reopen.by === "human" ? "Người dùng yêu cầu sửa" : "Cần xem lại yêu cầu"}${ids}: ${reopen.reason}`;
}

/** What the last lock of a part left open. */
function leftOpenBy(stages: PlanStages, id: PlanPiece["id"]): string[] {
  const prefix = `${PIECE_LABELS[id]}: `;
  return stages.unresolved.filter((text) => text.startsWith(prefix)).map((text) => text.slice(prefix.length));
}

/** `ids` undefined opens every existing unit of the part. */
function reopenPiece(stages: PlanStages, piece: PlanPiece, notes: readonly string[], ids?: readonly string[]): void {
  const wasLocked = piece.status === "locked";
  // The next lock replaces what this part left open, so it has to be dealt with now.
  piece.openConcerns = unique([...piece.openConcerns, ...leftOpenBy(stages, piece.id), ...notes]);
  piece.round = 0;
  piece.status = "needs_reopen";
  if (!ids) delete piece.reopenedIds;
  else if (wasLocked) piece.reopenedIds = unique(ids);
  // An open part without `reopenedIds` may already change everything.
  else if (piece.reopenedIds) piece.reopenedIds = unique([...piece.reopenedIds, ...ids]);
}

function resetCrossCheck(stages: PlanStages): void {
  const piece = findPiece(stages, "cross_check");
  if (!piece) return;
  piece.status = "pending";
  piece.round = 0;
}

/**
 * The plan before an interrupted reopening. Only the requirements change during one, and every turn
 * of another part recorded the plan with the requirements that were locked at that time.
 */
function recoverBefore(run: AdeRun, after: ProposalDoc): ProposalDoc | null {
  const message = run.debateMessages.findLast((m) => m.piece !== "requirements" && m.mergedProposalText);
  const spec = message?.mergedProposalText ? readProposalDoc(message.mergedProposalText)?.spec : null;
  return spec ? { ...after, spec } : null;
}

const isLeftByPart = (text: string): boolean => Object.values(PIECE_LABELS).some((label) => text.startsWith(`${label}: `));

function beginReopen(ctx: StagedContext, requests: readonly PlanReopen[]): void {
  const { pendingReopen, requestedReopens = [] } = stagesOf(ctx);
  const reopen = mergeReopens([...(pendingReopen ? [pendingReopen] : []), ...requestedReopens, ...requests]);
  // A reopening left over from an earlier process already changed the requirements.
  if (!pendingReopen) ctx.beforeReopen = currentDoc(ctx);
  updateStages(ctx, (stages) => {
    stages.pendingReopen = reopen;
    delete stages.requestedReopens;
    if (reopen.by !== "human") stages.autoReopens += 1;
    // Requests nobody acted on are settled now; what a part left open stays until that part locks again.
    const waiting = reopen.by === "human" ? stages.unresolved.filter((text) => !isLeftByPart(text)) : [];
    stages.unresolved = stages.unresolved.filter((text) => !waiting.includes(text));
    const requirements = findPiece(stages, "requirements");
    if (requirements) reopenPiece(stages, requirements, [reopenNote(reopen), ...waiting]);
    resetCrossCheck(stages);
  });
  ctx.deps.log("info", `Mở lại phần Yêu cầu. ${reopenNote(reopen)}`);
}

/** The requirements are locked again: open only what they invalidated, in one write. */
function finishReopen(ctx: StagedContext, reopen: PlanReopen): void {
  const run = ctx.deps.getRun();
  const after = currentDoc(ctx);
  const before = ctx.beforeReopen ?? recoverBefore(run, after);
  delete ctx.beforeReopen;
  const stale = before ? invalidatedBy(before, after, reopen) : null;
  const broad = !stale || stale.broad;
  const issues = crossCheckPlan(after, run.targets, { formal: ctx.input.formal });
  const note = `${reopenNote(reopen)}. Phần Yêu cầu đã được sửa và khoá lại, hãy cập nhật theo bản mới.`;
  const opened: string[] = [];

  updateStages(ctx, (stages) => {
    for (const id of LATER_PARTS) {
      const piece = findPiece(stages, id);
      if (!piece) continue;
      const own = issues.filter((issue) => issue.piece === id);
      const staleIds = (id === "tasks" ? stale?.taskIds : stale?.propertyIds) ?? [];
      const ids = unique([...staleIds, ...own.flatMap((issue) => (id === "tasks" ? issue.taskIds : issue.propertyIds))]);
      const affected = broad || ids.length > 0 || own.length > 0;
      if (piece.status === "locked" && !affected) continue;
      const wasLocked = piece.status === "locked";
      reopenPiece(stages, piece, [note, ...(wasLocked ? own.map((issue) => issue.text) : [])], broad ? undefined : ids);
      if (wasLocked) opened.push(`${PIECE_LABELS[id]} (${broad ? "toàn bộ" : ids.join(", ") || "chỉ bổ sung"})`);
    }
    delete stages.pendingReopen;
  });
  ctx.deps.log(
    "info",
    opened.length > 0
      ? `Yêu cầu đã khoá lại. Cần làm lại: ${opened.join("; ")}.`
      : "Yêu cầu đã khoá lại. Không có phần đã khoá nào bị ảnh hưởng.",
  );
}

// ---------------------------------------------------------------------------
// Cross-check
// ---------------------------------------------------------------------------

/**
 * Existing units an issue opens: the ones it names, else those linked to its requirements (none linked
 * = additions only). Undefined when it names nothing the plan knows, so everything opens.
 */
function idsToReopen(id: DraftPieceId, issues: readonly PieceIssue[], doc: ProposalDoc): string[] | undefined {
  const units = id === "tasks" ? doc.tasks : doc.formalProperties;
  const known = new Set(units.map((unit) => String(unit.id)));
  const requirements = planRequirementIds(doc);
  const ids: string[] = [];
  for (const issue of issues) {
    const named = (id === "tasks" ? issue.taskIds : issue.propertyIds).filter((unitId) => known.has(unitId));
    if (named.length === 0 && !issue.requirementIds.some((req) => requirements.includes(req))) return undefined;
    const linked = units.filter((unit) =>
      extractSpecRequirementIds(JSON.stringify(unit)).some((req) => issue.requirementIds.includes(req)),
    );
    ids.push(...(named.length > 0 ? named : linked.map((unit) => String(unit.id))));
  }
  return unique(ids);
}

/** Send issues back to the parts that own them, within the automatic limits. False when nothing may be redone. */
function redoFor(ctx: StagedContext, issues: readonly PieceIssue[]): boolean {
  const { autoReopens, crossRepairs } = stagesOf(ctx);
  const onRequirements = issues.filter((issue) => issue.piece === "requirements");
  const onLaterParts = issues.filter((issue) => issue.piece !== "requirements");
  const reopen = onRequirements.length > 0 && autoReopens < 1;
  const repair = onLaterParts.length > 0 && crossRepairs < 1;

  if (!repair && !reopen) return false;
  // Issues without a redo left stay with the part that owns them, or the next check would drop them.
  const kept = [...(reopen ? [] : onRequirements), ...(repair ? [] : onLaterParts)];
  if (kept.length > 0) {
    const texts = kept.map((issue) => `${PIECE_LABELS[issue.piece]}: ${issue.text}`);
    updateStages(ctx, (stages) => {
      stages.unresolved = unique([...stages.unresolved, ...texts]);
    });
    ctx.deps.log("warn", `Kiểm tra chéo: đã hết lượt tự sửa cho các vấn đề sau, đưa ra cổng duyệt: ${texts.join("; ")}`);
  }

  if (repair) {
    const doc = currentDoc(ctx);
    updateStages(ctx, (stages) => {
      stages.crossRepairs += 1;
      const crossCheck = findPiece(stages, "cross_check");
      if (crossCheck) crossCheck.status = "pending";
      for (const id of LATER_PARTS) {
        const own = onLaterParts.filter((issue) => issue.piece === id);
        const piece = findPiece(stages, id);
        if (!piece || own.length === 0) continue;
        reopenPiece(stages, piece, own.map((issue) => issue.text), idsToReopen(id, own, doc));
      }
    });
    ctx.deps.log("info", `Kiểm tra chéo: trả lại ${onLaterParts.length} vấn đề để sửa: ${onLaterParts.map((i) => i.text).join("; ")}`);
  }
  if (reopen) {
    beginReopen(
      ctx,
      onRequirements.map((issue) => ({ by: "cross_check", requirementIds: issue.requirementIds, reason: issue.text })),
    );
  }
  return true;
}

function readCrossCheck(ctx: StagedContext, raw: string): CrossCheckReply {
  const reply = parseCrossCheckReply(raw);
  const request = parseReopenRequest(raw, "cross_check");
  const issues = [...reply.issues];
  if (request && !issues.some((issue) => issue.piece === "requirements")) {
    issues.push({ piece: "requirements", text: request.reason, requirementIds: request.requirementIds, taskIds: [], propertyIds: [] });
  }
  // Without a formal part its issues would have no owner and vanish.
  return {
    ...reply,
    issues: issues.map((issue) => (issue.piece === "formal" && !ctx.input.formal ? { ...issue, piece: "tasks" } : issue)),
  };
}

/** parseCrossCheckReply reports an unreadable reply as one issue that repeats the summary and names nothing. */
function isUnreadable({ summary, issues }: CrossCheckReply): boolean {
  const [issue] = issues;
  return (
    issues.length === 1 &&
    issue!.text === summary &&
    issue!.requirementIds.length + issue!.taskIds.length + issue!.propertyIds.length === 0
  );
}

/** Returns true when parts were sent back and the flow must go round again. */
async function crossCheck(ctx: StagedContext): Promise<boolean> {
  const run = ctx.deps.getRun();
  const interrupted = findPiece(stagesOf(ctx), "cross_check")?.status === "reviewing";
  updatePiece(ctx, "cross_check", (piece) => {
    piece.status = "reviewing";
    if (!interrupted || piece.round === 0) piece.round += 1;
  });
  const codeIssues = crossCheckPlan(currentDoc(ctx), run.targets, { formal: ctx.input.formal });
  if (codeIssues.length > 0 && redoFor(ctx, codeIssues)) return true;

  const codeTexts = codeIssues.map((issue) => issue.text);
  const earlierIssues = unique([
    ...(findPiece(stagesOf(ctx), "cross_check")?.openConcerns ?? []),
    ...leftOpenBy(stagesOf(ctx), "cross_check"),
  ]).filter((text) => !codeTexts.includes(text));
  const prompt = (fresh: boolean): string =>
    buildCrossCheckPrompt({
      goal: run.goal,
      ...(fresh && run.docsContextSummary ? { contextBrief: run.docsContextSummary } : {}),
      draftText: stagesOf(ctx).draftText,
      formal: ctx.input.formal,
      openMinorConcerns: allMinorConcerns(ctx),
      earlierIssues,
    });
  let reply: CrossCheckReply | undefined;
  await takeTurn(
    ctx,
    {
      piece: "cross_check",
      role: "critic",
      agentKey: "main",
      round: findPiece(stagesOf(ctx), "cross_check")?.round ?? 1,
      prompt,
      handoff: () => handoffText(ctx, "cross_check", "critic", codeTexts),
      interpret: (raw, attempt) => {
        reply = readCrossCheck(ctx, raw);
        return {
          summary: reply.summary,
          verdict: reply.issues.length > 0 ? "CONCERNS" : "CONSENSUS",
          ...(attempt === 1 && isUnreadable(reply) ? { retryPrompt: prompt(false) } : {}),
        };
      },
    },
    ctx.input.signal,
  );
  if (!reply) throw new Error("Kiểm tra chéo: không nhận được phản biện của Critic.");
  const { issues, minorConcerns } = reply;
  updatePiece(ctx, "cross_check", (piece) => {
    piece.minorConcerns = minorConcerns;
    piece.openConcerns = unique([...codeTexts, ...issues.map((issue) => issue.text)]);
  });
  // A reply nobody could read says nothing about the plan, so it goes to the person, not to the parts.
  if (!isUnreadable(reply) && redoFor(ctx, issues)) return true;

  const leftOpen = unique([...codeTexts, ...issues.map((issue) => issue.text)]);
  lockWith(ctx, "cross_check", leftOpen.length > 0 ? "synthesizer" : "consensus", leftOpen);
  if (leftOpen.length > 0) ctx.deps.log("warn", `Kiểm tra chéo: còn vấn đề chưa giải quyết, đưa ra cổng duyệt: ${leftOpen.join("; ")}`);
  else ctx.deps.log("info", "Kiểm tra chéo: kế hoạch nhất quán.");
  return false;
}

async function timedCrossCheck(ctx: StagedContext): Promise<boolean> {
  const startedAt = ctx.deps.now();
  try {
    return await crossCheck(ctx);
  } finally {
    addPieceTime(ctx, "cross_check", startedAt);
  }
}

// ---------------------------------------------------------------------------
// Flow
// ---------------------------------------------------------------------------

/** Every step reads the persisted state, so a restart continues with the first part that is not locked. */
async function runToLock(ctx: StagedContext): Promise<void> {
  for (;;) {
    throwIfCanceled(ctx.input.signal);
    if (findPiece(stagesOf(ctx), "requirements")?.status !== "locked") {
      await runPart(ctx, "requirements", ctx.input.signal);
    }
    const { pendingReopen } = stagesOf(ctx);
    if (pendingReopen) finishReopen(ctx, pendingReopen);
    if (stagesOf(ctx).requestedReopens?.length) {
      beginReopen(ctx, []);
      continue;
    }

    const open = openLaterParts(ctx);
    if (open.length > 0) {
      await runParallelParts(ctx, open);
      continue;
    }
    if (findPiece(stagesOf(ctx), "cross_check")?.status === "locked") return;
    if (!(await timedCrossCheck(ctx))) return;
  }
}

/** Continues from `run.planStages` when present (restart, revision), else starts fresh. */
export async function runStagedDebate(deps: StagedDebateDeps, input: StagedDebateInput): Promise<StagedDebateResult> {
  const ctx: StagedContext = { deps, input, suggestions: new Map(), replyErrors: new Map(), drafted: new Set() };
  deps.mutate((run) => {
    run.planStages ??= createPlanStages({ formal: input.formal });
  });
  if (input.humanReopen) beginReopen(ctx, [input.humanReopen]);

  await runToLock(ctx);

  const { draftText, unresolved } = stagesOf(ctx);
  return {
    planText: draftText,
    consensus: unresolved.length === 0 && activePieces(ctx).every((piece) => piece.lockedBy === "consensus"),
    unresolved: [...unresolved],
    minorConcerns: allMinorConcerns(ctx),
  };
}
