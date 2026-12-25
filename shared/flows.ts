import { z } from "zod";
import { FormalStateSchema } from "./formal";

/**
 * A job is cut into flows: one question each, debated, agreed as a contract, coded and tested on
 * its own. A flow that fails goes back to its own debate; the others keep going.
 */

/** Flows tested together in one run of the project's test command. */
export const MAX_BATCH_FLOWS = 3;
/** So many flows are enough to start a test run. */
export const MIN_BATCH_FLOWS = 2;
/** How hard a flow is, judged by the agent that cuts the job up. */
export const FlowDifficultySchema = z.enum(["normal", "hard", "very_hard"]);
export type FlowDifficulty = z.infer<typeof FlowDifficultySchema>;
/**
 * What the difficulty allows before a person is asked: debate rounds until both sides agree, and
 * times failed tests send the flow back to its debate.
 */
export const FLOW_LIMITS: Record<FlowDifficulty, { rounds: number; returns: number }> = {
  normal: { rounds: 2, returns: 2 },
  hard: { rounds: 4, returns: 3 },
  very_hard: { rounds: 6, returns: 4 },
};
export const FLOW_DIFFICULTY_LABELS: Record<FlowDifficulty, string> = { normal: "Thường", hard: "Khó", very_hard: "Rất khó" };

/** Agents at work at the same time when the job does not say. */
export const DEFAULT_PARALLEL = 6;
export const MAX_PARALLEL = 16;
const MAX_STEP_MINUTES = 240;

/** What a final test command runs. */
export const FlowTestKindSchema = z.enum(["unit", "integration", "e2e", "other"]);

/** One command, without a shell. */
export const FlowCheckStepSchema = z.object({
  name: z.string().min(1),
  argv: z.array(z.string()).min(1),
  /** Relative to the directory the flows are coded in. */
  cwd: z.string().default(""),
  /** Kept within 1 minute and 4 hours; an odd estimate is no reason to refuse the whole reply. */
  timeoutMinutes: z.number().default(15).transform((minutes) => Math.min(MAX_STEP_MINUTES, Math.max(1, minutes))),
  /** Final tests only. */
  kind: FlowTestKindSchema.optional().catch(undefined),
});
export type FlowCheckStep = z.infer<typeof FlowCheckStepSchema>;

/** How the contract tests of some flows run, e.g. everything Maven builds or everything Vitest runs. */
export const FlowCheckGroupSchema = z.object({
  id: z.string().min(1),
  flows: z.array(z.string()).min(1),
  /** Compile or type check. Errors that were there before the job do not count. */
  build: z.array(FlowCheckStepSchema).default([]),
  /** Its `{tests}` argument becomes the selected tests. */
  test: FlowCheckStepSchema,
  /** Joins the tests into one argument (Maven: ","). Absent: one argument per test. */
  testJoin: z.string().optional(),
});
export type FlowCheckGroup = z.infer<typeof FlowCheckGroupSchema>;

export const FlowChecksSchema = z.object({
  groups: z.array(FlowCheckGroupSchema).default([]),
  /** Unit, integration and end-to-end tests of the whole job, once every flow has passed. */
  final: z.array(FlowCheckStepSchema).default([]),
});
export type FlowChecks = z.infer<typeof FlowChecksSchema>;

export const FlowContractSchema = z.object({
  /** The answer to the flow's question, in plain words. */
  answer: z.string(),
  /** Fixes only: why it goes wrong today. */
  cause: z.string().optional(),
  inputs: z.array(z.string()).default([]),
  outputs: z.array(z.string()).default([]),
  errors: z.array(z.string()).default([]),
  rules: z.array(z.object({ id: z.string(), text: z.string() })).default([]),
  /** Everything the flow may create, edit or delete, relative to its target. */
  files: z.array(z.string()).min(1),
  tests: z.array(z.object({ selector: z.string().min(1), covers: z.array(z.string()).default([]) })).min(1),
  /** Why AnTT has nothing to prove here; only when there is no property. */
  noProofReason: z.string().optional(),
});
export type FlowContract = z.infer<typeof FlowContractSchema>;

export const FlowPhaseSchema = z.enum([
  /** The Proposer answers the question. */
  "drafting",
  /** The Critic checks the draft, once the contracts it builds on are locked. */
  "reviewing",
  "proving",
  /** Contract locked, waiting for its files. */
  "ready",
  "coding",
  /** Coded, waiting for a test run. */
  "queued",
  "testing",
  /** Tests passed; waits for the final tests. */
  "passed",
  /** Waits for a person. */
  "asking",
]);
export type FlowPhase = z.infer<typeof FlowPhaseSchema>;

export const FlowEventSchema = z.object({ at: z.string(), text: z.string() });

export const FlowStateSchema = z.object({
  /** Id of its entry in `run.tasksPlan`. */
  id: z.string(),
  phase: FlowPhaseSchema,
  /** When the phase began. */
  since: z.string(),
  difficulty: FlowDifficultySchema.default("normal"),
  /** Debate round since the flow last entered the debate. */
  round: z.number().int().positive().default(1),
  /** Times tests sent it back since a person last answered. */
  returns: z.number().int().nonnegative().default(0),
  /** Agreed only once `version` counts it; before that it is the draft under discussion. */
  contract: FlowContractSchema.optional(),
  /** Times a contract was locked. */
  version: z.number().int().nonnegative().default(0),
  /** The rules last locked, to see whether a new contract changes anything for others. */
  lockedKey: z.string().optional(),
  /** Blocking objections of the last critique. */
  concerns: z.array(z.string()).default([]),
  /** Why the flow is back in the debate: test output, a person's note, a clash with another contract. */
  evidence: z.string().optional(),
  question: z.object({ text: z.string(), askedAt: z.string() }).optional(),
  answers: z.array(z.string()).default([]),
  /** Its files hold code that is not committed yet, so nobody else may edit them. */
  holdsFiles: z.boolean().default(false),
  /** Code put aside when its tests failed. */
  patches: z.array(z.string()).default([]),
  /** Another flow showed that this contract is wrong; it goes back as soon as its current step ends. */
  recall: z.string().optional(),
  /** Non-blocking remarks of the Critic, for the coder. */
  remarks: z.array(z.string()).default([]),
  /** Flows whose unfinished code broke its last test run. */
  blockedBy: z.array(z.string()).default([]),
  formal: FormalStateSchema.nullable().optional(),
  proverAgentId: z.string().optional(),
  commits: z.array(z.object({ cwd: z.string(), sha: z.string() })).default([]),
  /** Newest last. */
  history: z.array(FlowEventSchema).default([]),
});
export type FlowState = z.infer<typeof FlowStateSchema>;

export const FlowBatchSchema = z.object({
  id: z.string(),
  flowIds: z.array(z.string()),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  failedIds: z.array(z.string()).default([]),
});
export type FlowBatch = z.infer<typeof FlowBatchSchema>;

export const FlowFinalSchema = z.object({
  /** `fixing`: flows went back, so the tests run again once these pass. `failed`: a person decides. */
  status: z.enum(["running", "passed", "fixing", "failed"]),
  /** Final test runs so far. */
  round: z.number().int().positive(),
  steps: z.array(
    z.object({ name: z.string(), status: z.enum(["pending", "running", "passed", "failed"]), durationMs: z.number().optional() }),
  ),
  /** Failures no flow caused or that nobody could place; a person decides about them. */
  open: z.array(z.string()).default([]),
});
export type FlowFinal = z.infer<typeof FlowFinalSchema>;

export const FlowBoardSchema = z.object({
  checks: FlowChecksSchema,
  /** Work needed before anything compiles (submodules, dependencies); done once by an agent. */
  setup: z.string().default(""),
  setupDone: z.boolean().default(false),
  /** Build errors that were there before the job, by check group and step. */
  baseline: z.record(z.string(), z.array(z.string())).default({}),
  /** Agents at work at the same time, decided from the amount of work. */
  parallel: z.number().int().min(1).max(MAX_PARALLEL).default(DEFAULT_PARALLEL),
  /** Every agent that worked on the job since the list was made. */
  agentIds: z.array(z.string()).default([]),
  flows: z.array(FlowStateSchema).default([]),
  batches: z.array(FlowBatchSchema).default([]),
  final: FlowFinalSchema.optional(),
  /** False once a checkpoint commit failed: failed code then stays in place with its files locked. */
  checkpoints: z.boolean().default(true),
});
export type FlowBoard = z.infer<typeof FlowBoardSchema>;

export const FLOW_PHASE_LABELS: Record<FlowPhase, string> = {
  drafting: "Tranh luận: đề xuất",
  reviewing: "Tranh luận: phản biện",
  proving: "Chứng minh contract",
  ready: "Chờ file để code",
  coding: "Đang code",
  queued: "Chờ gom test",
  testing: "Đang test contract",
  passed: "Đạt, đợi test cuối",
  asking: "Đang hỏi bạn",
};
