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
/** Debate rounds until both sides agree; then a person is asked. */
export const DEBATE_ROUNDS: Record<FlowDifficulty, number> = { normal: 2, hard: 4, very_hard: 6 };
/** A flow that fails in a new way each time makes progress, so it may come back this often before a person is asked. */
export const MAX_RETURNS = 8;
/** The same failure so many times in a row is no progress: a person is asked. */
export const MAX_SAME_FAILURES = 3;
/** Weak tests of the same rules come back this often before a person is asked: each time the tests were fixed MAX_TEST_FIXES times already. */
export const MAX_SAME_WEAK = 2;
/** A contract test the Critic finds weak is fixed this many times before the flow goes back to its debate. */
export const MAX_TEST_FIXES = 2;
/** New deslop findings of a flow are fixed this many times before the flow goes back to its debate. */
export const MAX_DESLOP_FIXES = 2;
/** Times per debate a flow only corrects its end-to-end tests because they, not the code, made the final tests red. */
export const MAX_TEST_FAULTS = 3;
/** Red cases one after the other that stop a run: more likely the system is broken than each of them, and the rest would say nothing. */
export const MAX_RED_IN_A_ROW = 10;
/** Passed flows after which the unit tests of the whole job run early. They never make the job green: the final tests do. */
export const EARLY_UNIT_FLOWS = 5;
export const FLOW_DIFFICULTY_LABELS: Record<FlowDifficulty, string> = { normal: "Thường", hard: "Khó", very_hard: "Rất khó" };
/** Flows of one model, role and difficulty below which its statistics are only a first look. */
export const MIN_MODEL_FLOWS = 10;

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
  /** Stopped after so many minutes without output and without CPU use. Only for a command that waits silently for longer than usual. */
  stallMinutes: z.number().min(1).max(MAX_STEP_MINUTES).optional(),
  /** Final tests only. */
  kind: FlowTestKindSchema.optional().catch(undefined),
  /** Final tests only: arguments that limit the command to what is still red, tried first after it failed in the round before. */
  retryArgs: z.array(z.string().min(1)).min(1).optional().catch(undefined),
  /** Final tests only: arguments that limit the command to some cases; `{cases}` becomes their ids. The command must print `ADE-CASE` lines. */
  caseArgs: z.array(z.string().min(1)).min(1).optional(),
  /** Joins the ids for `{cases}`; a comma when absent. */
  caseJoin: z.string().optional(),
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
  /** Code and test helpers that are there already and must be used, as `path#name`. */
  reuse: z.array(z.string()).default([]),
  tests: z.array(z.object({ selector: z.string().min(1), covers: z.array(z.string()).default([]) })).min(1),
  /** Bugs of the flow without a test of their own, and why no unit test can have caught them. */
  untestedBugs: z.array(z.object({ id: z.string().min(1), reason: z.string().trim().min(1) })).default([]),
  /** Cases the Proposer did not accept, and why. Not part of contractKey or findingKey. */
  declinedCases: z.array(z.object({ id: z.string().min(1), reason: z.string().trim().min(1) })).optional(),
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
  /** Tests passed; the Critic reads the test code before the flow passes. */
  "checking",
  /** Tests passed; waits for the final tests. */
  "passed",
  /** Waits for a person. */
  "asking",
]);
export type FlowPhase = z.infer<typeof FlowPhaseSchema>;

/** A question to the person: short, with the answers to choose from and the one ADE advises. */
export const PersonQuestionSchema = z.object({
  /** One sentence. */
  text: z.string(),
  options: z.array(z.object({ answer: z.string().min(1), effect: z.string().default("") })).default([]),
  /** The `answer` of the advised option. */
  recommended: z.string().optional(),
  reason: z.string().optional(),
  /** Evidence for who wants to look closer; not needed to answer. */
  details: z.string().optional(),
});
export type PersonQuestion = z.infer<typeof PersonQuestionSchema>;

/** What the person tells a running job. It holds for every later step of the flows it is for. */
export const DirectiveSchema = z.object({
  id: z.string(),
  at: z.string(),
  text: z.string(),
  /** Absent: the whole job. */
  flowId: z.string().optional(),
  /** Set once the flows it changes were sent back. */
  appliedAt: z.string().optional(),
  /** What came of it. */
  outcome: z.string().optional(),
});
export type Directive = z.infer<typeof DirectiveSchema>;

export const FlowEventSchema = z.object({ at: z.string(), text: z.string() });

/** What identifies a locked contract for reopen checks and retests: its rules and surface, not its prose, files or tests. */
export const contractKey = (contract: Pick<FlowContract, "inputs" | "outputs" | "errors" | "rules">): string =>
  JSON.stringify({ inputs: contract.inputs, outputs: contract.outputs, errors: contract.errors, rules: contract.rules });

/**
 * What a criticism changed: contractKey plus files and tests, in any order. Not part of it: the statements of formal properties,
 * untestedBugs and declinedCases, so a criticism that only rewrites those scores as unproductive.
 */
export const findingKey = (contract: Pick<FlowContract, "inputs" | "outputs" | "errors" | "rules" | "files" | "tests">): string =>
  JSON.stringify({
    contract: contractKey(contract),
    files: [...contract.files].sort(),
    tests: contract.tests.map(({ selector, covers }) => JSON.stringify({ selector, covers: [...covers].sort() })).sort(),
  });

/** Something that went wrong in the code of a flow. A test of the contract covers it, so it cannot come back unnoticed. */
export const FlowBugSchema = z.object({
  /** `BUG-1`, as the tests of the contract name it in `covers`. */
  id: z.string(),
  at: z.string(),
  text: z.string(),
  /** Tells the same failure from a new one. */
  key: z.string(),
  fixedAt: z.string().optional(),
  /** The tests that keep it from coming back. */
  tests: z.array(z.string()).default([]),
  noTestReason: z.string().optional(),
  /**
   * The code before the flow: its commit, and `patches` as paths of patch files, like FlowState.patches. `repo` is the repository the
   * commit is in, relative to the flow's folder (a submodule); absent: the outer repository, as in jobs saved before it.
   */
  oldCode: z.object({ commit: z.string(), patches: z.array(z.string()).default([]), repo: z.string().optional() }).optional(),
  /** A red run ADE already had of these tests on the old code; it is used instead of a new run. */
  redLog: z.object({ tests: z.array(z.string()), text: z.string(), at: z.string() }).optional(),
  /** The tests run on the old code. `key` is the fingerprint of the old code and the tests: the same key means no new run. */
  oldRun: z
    .union([
      z.object({ result: z.enum(["red", "green"]), from: z.enum(["run", "log"]), key: z.string(), at: z.string() }),
      z.object({ result: z.literal("unknown"), reason: z.string().trim().min(1), key: z.string(), at: z.string() }),
    ])
    .optional(),
});
export type FlowBug = z.infer<typeof FlowBugSchema>;

/** The first line of a text, cut to 160 characters. */
const firstLine = (text: string): string => {
  const line = text.split("\n")[0]!;
  return line.length <= 160 ? line : `${line.slice(0, 159)}…`;
};

/** What the old code showed: only a red run reads as red. */
const oldRunText = (oldRun: NonNullable<FlowBug["oldRun"]>): string => {
  if (oldRun.result === "unknown") return `không kết luận được: ${firstLine(oldRun.reason)}`;
  if (oldRun.result === "green") return "vẫn xanh, test chưa bắt được lỗi";
  return oldRun.from === "log" ? "đỏ, theo log đã có" : "đỏ";
};

/** One line for people: the bug, what guards against it, and what the old code did. */
export function bugLine({ id, text, fixedAt, tests, noTestReason, oldRun }: FlowBug): string {
  const guard = tests.length > 0 ? `test giữ lại: ${tests.join(", ")}` : `chưa có test riêng${noTestReason ? `: ${noTestReason}` : ""}`;
  const old = oldRun ? ` · code cũ: ${oldRunText(oldRun)}` : "";
  return `${id}: ${firstLine(text)} (${fixedAt ? guard : "đang sửa"})${old}`;
}

/** The changed files of one worktree at the last look, and the coders that worked there since. */
export const StrayWatchSchema = z.object({
  /** Per changed file: `size:mtimeMs`, or `gone`. */
  files: z.record(z.string(), z.string()),
  coders: z.array(z.string()),
});
export type StrayWatch = z.infer<typeof StrayWatchSchema>;

export const FlowModelRoleSchema = z.enum(["proposer", "critic", "executor", "reviewer", "prover"]);
export type FlowModelRole = z.infer<typeof FlowModelRoleSchema>;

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
  /** Times sent back before the person's last answer; only the payoff counts them. */
  pastReturns: z.number().int().nonnegative().default(0),
  /** The last failure and how many times in a row it came. */
  failure: z.object({ key: z.string(), times: z.number().int().positive() }).optional(),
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
  /** Oldest first. */
  bugs: z.array(FlowBugSchema).default([]),
  question: PersonQuestionSchema.extend({ askedAt: z.string() }).optional(),
  answers: z.array(z.string()).default([]),
  /** Its files hold code that is not committed yet, so nobody else may edit them. */
  holdsFiles: z.boolean().default(false),
  /** Code put aside when its tests failed. */
  patches: z.array(z.string()).default([]),
  /** Another flow showed that this contract is wrong; it goes back as soon as its current step ends. */
  recall: z.string().optional(),
  /** The recall is an instruction of the person, not a clash of contracts. */
  directed: z.boolean().optional(),
  /** Non-blocking remarks of the Critic, for the coder. */
  remarks: z.array(z.string()).default([]),
  /** Flows whose unfinished code broke its last test run. */
  blockedBy: z.array(z.string()).default([]),
  formal: FormalStateSchema.nullable().optional(),
  proverAgentId: z.string().optional(),
  commits: z.array(z.object({ cwd: z.string(), sha: z.string() })).default([]),
  /** Files changed in the worktree that no contract owns, while this flow was the only coder at work. */
  strayFiles: z.array(z.string()).default([]),
  /** Times the Critic agreed without naming anything it checked; the contract tests still decide. */
  consensusStrikes: z.number().int().nonnegative().default(0),
  /** Contract test selectors whose file git already tracked and the flow changed. */
  testEdits: z.array(z.string()).default([]),
  /** Of those, the ones whose diff lost assertions or test cases: the check itself was weakened. */
  weakenedTests: z.array(z.string()).default([]),
  /** Fixes of weak tests since the last debate; at most MAX_TEST_FIXES. */
  testFixes: z.number().int().nonnegative().default(0),
  /** Weak tests the Critic found, with its advice; cleared by a send-back or an answer. */
  weakTests: z.array(z.object({ id: z.string(), advice: z.string() })).default([]),
  /** What the last review of the tests objected to, kept through fixes and debates until a review finds nothing: the next Critic is told. */
  weakSeen: z.array(z.object({ id: z.string(), advice: z.string() })).default([]),
  /** `weakTests` comes from the final tests: the tests themselves are wrong, not too weak. */
  testFault: z.boolean().optional(),
  /** Such corrections since the last debate; at most MAX_TEST_FAULTS. */
  testFaults: z.number().int().nonnegative().default(0),
  /** New deslop findings in the files of the flow, which its coder fixes before the flow passes; `fixes` counts the fixes so far. */
  deslop: z.object({ fixes: z.number().int().nonnegative(), findings: z.array(z.string()) }).optional(),
  /** Digest of the code of the flow while its tests are fixed: only test files may change until the Critic reads them again. */
  codeKey: z.string().optional(),
  /** Weak tests caught in all. */
  weakCaught: z.number().int().nonnegative().default(0),
  /** Replies of the Critic that call a file or a test absent although ADE had just read it; the items never count as weak. */
  falseClaims: z.array(z.object({ at: z.string(), model: z.string().optional(), ids: z.array(z.string()) })).default([]),
  /** Every send-back, oldest first; `counts` is false when the flow is not to blame. */
  sendBacks: z.array(z.object({ at: z.string(), why: z.string(), counts: z.boolean() })).default([]),
  /** Reviews of this flow that raised blocking concerns. */
  blockingFindings: z.number().int().nonnegative().default(0),
  /** Of those, rounds whose next draft changed the contract (see findingKey). */
  productiveFindings: z.number().int().nonnegative().default(0),
  /** The findingKey of the contract last criticized; the next draft is compared with it to score the finding. */
  pendingFindingKey: z.string().optional(),
  /** Locked contracts this flow's Critic claimed contradict its own, checked when they relock. */
  reopenChecks: z.array(z.object({ target: z.string(), key: z.string() })).default([]),
  /** Reopen claims that proved right: the other contract changed when it relocked. */
  reopenHits: z.number().int().nonnegative().default(0),
  /** Reopen claims that proved wrong: the other contract locked unchanged. */
  reopenMisses: z.number().int().nonnegative().default(0),
  /** Cases the flow was checked on: a wrong input and the right result. Oldest first. `at` is an ISO time, like the other `at` fields. */
  cases: z
    .array(z.object({ id: z.string().min(1), at: z.string(), input: z.string(), wrong: z.string(), right: z.string() }))
    .default([]),
  /** Blocking objections the Critic lowered to remarks, word for word; their number is the length. */
  softened: z.array(z.string()).default([]),
  /** Provider and model each role actually used, also after a switch for lack of quota. Oldest first. */
  models: z.array(z.object({ role: FlowModelRoleSchema, providerModel: z.string(), at: z.string() })).default([]),
  /** Lines changed in the code and in the tests, kept apart. Never part of the score. */
  measure: z
    .object({ at: z.string(), codeLines: z.number().int().nonnegative(), testLines: z.number().int().nonnegative() })
    .optional(),
  /** Deterministic payoff score (server/payoff.ts); absent until the flow first passes its contract tests. */
  score: z
    .object({
      value: z.number(),
      parts: z.array(z.object({ id: z.string(), text: z.string(), points: z.number() })),
      at: z.string(),
    })
    .optional(),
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

/** One case of a final test command, from the `ADE-CASE` lines it prints. */
export const FlowCaseSchema = z.object({
  id: z.string().min(1),
  /** `planned`: listed, no result yet. `undecided`: the expected result needs a decision of the person; it does not make the command red. */
  status: z.enum(["planned", "passed", "failed", "undecided"]),
  why: z.string().optional(),
  /** Without a result, but red when it ran last, so it comes first. */
  red: z.boolean().optional(),
});
export type FlowCase = z.infer<typeof FlowCaseSchema>;

export const FlowFinalStepSchema = z.object({
  name: z.string(),
  status: z.enum(["pending", "running", "passed", "failed"]),
  durationMs: z.number().optional(),
  cases: z.array(FlowCaseSchema).optional(),
  /** `cases` holds every case of the command, so those without a pass can run alone. */
  listed: z.boolean().optional(),
  /** A command whose cases nobody can select was red: it repeats what was red before it runs whole. */
  redOnly: z.boolean().optional(),
  /** Estimate for the cases without a result, from the pace of this run. */
  leftMs: z.number().optional(),
  /** Failures the code before the job has as well. They do not count: with nothing else red the command passed. */
  old: z.array(z.string()).optional(),
});
export type FlowFinalStep = z.infer<typeof FlowFinalStepSchema>;

export const FlowFinalSchema = z.object({
  /** `fixing`: flows went back, so the tests run again once these pass. `failed`: a person decides. */
  status: z.enum(["running", "passed", "fixing", "failed"]),
  /** Final test runs so far. */
  round: z.number().int().positive(),
  steps: z.array(FlowFinalStepSchema),
  /** Flows went back while the tests ran, so what is red has to run again on other code. */
  changed: z.boolean().optional(),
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
  /** Times ADE let flows go on that all waited for each other. */
  unblocked: z.number().int().nonnegative().default(0),
  /** False once a checkpoint commit failed: failed code then stays in place with its files locked. */
  checkpoints: z.boolean().default(true),
  /** Last look at the changed files of each worktree, by cwd. */
  strayWatch: z.record(z.string(), StrayWatchSchema).default({}),
  /** Files no contract owns that changed while several coders were at work: no flow is blamed for them. */
  unplacedStrays: z.array(z.string()).default([]),
  /** Final test runs so far, with the flows each one sent back. */
  finalRounds: z.array(z.object({ round: z.number().int().positive(), at: z.string(), returned: z.array(z.string()) })).default([]),
  /** Early unit test runs of passed flows, oldest first. */
  earlyTests: z
    .array(
      z.object({
        id: z.string(),
        flowIds: z.array(z.string()),
        startedAt: z.string(),
        finishedAt: z.string().optional(),
        status: z.enum(["running", "passed", "failed", "skipped"]),
        note: z.string().optional(),
        returned: z.array(z.string()),
      }),
    )
    .default([]),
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
  checking: "Critic soi test",
  passed: "Đạt, đợi test cuối",
  asking: "Đang hỏi bạn",
};

/** The cases of the final tests with this status, each with its command. A case of a sample is not named again for the full command. */
export function finalCases(final: FlowFinal | undefined, status: FlowCase["status"]): (FlowCase & { step: string })[] {
  const found = new Map<string, FlowCase & { step: string }>();
  for (const { name, cases = [] } of final?.steps ?? []) {
    for (const entry of cases) if (entry.status === status) found.set(`${entry.id} ${entry.why ?? ""}`, { ...entry, step: name });
  }
  return [...found.values()];
}

/** One line for people: how far the cases of a command are; empty when it reports none. */
export function caseProgress({ cases = [], leftMs, old = [] }: Pick<FlowFinalStep, "cases" | "leftMs" | "old">): string {
  const count = (status: FlowCase["status"]) => cases.filter((entry) => entry.status === status).length;
  const minutes = leftMs === undefined ? 0 : Math.max(1, Math.round(leftMs / 60_000));
  const left = [minutes >= 60 && `${Math.floor(minutes / 60)} giờ`, minutes % 60 > 0 && `${minutes % 60} phút`].filter(Boolean).join(" ");
  return [
    cases.length > 0 && `${cases.length - count("planned")}/${cases.length} case`,
    count("failed") > 0 && `${count("failed")} đỏ`,
    count("undecided") > 0 && `${count("undecided")} chờ chốt`,
    old.length > 0 && `bỏ qua ${old.length} lỗi có từ trước job`,
    left && `còn khoảng ${left}`,
  ]
    .filter(Boolean)
    .join(", ");
}
