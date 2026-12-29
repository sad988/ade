/** Agents and commands of a job in tests: they answer in the form the flow prompts ask for. */
import type { JobHost } from "../../server/flows/job";
import type { AdeRun, WorkspaceTaskPlan } from "../../shared/contracts";
import { type FlowBoard, FlowBoardSchema, type FlowPhase } from "../../shared/flows";

export type JobStep = "split" | "split-review" | "setup" | "contract" | "review" | "test-review" | "code" | "assign" | "prove" | "improve";

export interface FakeFlow {
  id: string;
  title: string;
  dependsOn?: string[];
  files?: string[];
}

export interface FakeJobOptions {
  flows?: FakeFlow[];
  /** Milliseconds a coder takes. */
  codeDelayMs?: number;
  /** Replaces the usual reply to one step; undefined keeps it. */
  onStep?: (step: JobStep, prompt: string, title: string) => string | undefined | Promise<string | undefined>;
}

const OPENINGS: readonly [string, JobStep][] = [
  ["You cut a job into small flows", "split"],
  ["Correct the flows.", "split"],
  ["You check how a job was cut", "split-review"],
  ["Prepare the fresh worktree", "setup"],
  ["You answer one small question", "contract"],
  ["Correct the contract.", "contract"],
  ["You are the Critic of one small flow", "review"],
  ["Its contract tests are green", "test-review"],
  ["The Proposer sends a new version", "review"],
  ["You code one small flow", "code"],
  ["You may now also change", "code"],
  ["You fix the tests of flow", "code"],
  ["Every flow of a job passed its own tests", "assign"],
  ["The person looked at the finished job", "assign"],
  ["The person directs a job", "assign"],
  ["You improve ADE", "improve"],
];

export function stepOf(prompt: string, title: string): JobStep {
  if (title.includes("Chứng minh")) return "prove";
  const step = OPENINGS.find(([opening]) => prompt.includes(opening))?.[1];
  if (!step) throw new Error(`No fake reply for ${title}: ${prompt.slice(0, 200)}`);
  return step;
}

export const block = (tag: string, value: unknown): string => `<${tag}>${JSON.stringify(value)}</${tag}>`;

/** The Critic's check of the tests: every rule and bug of the prompt is red, except the ids in `wrong`, which stay green. */
export function testReviewReply(prompt: string, wrong: readonly string[] = []): string {
  const ids = [...prompt.matchAll(/^- (\S+) \((?:rule|bug)\):/gm)].map(([, id]) => id!);
  return block("ade_test_review", {
    checks: ids.map((id) => (wrong.includes(id) ? { id, red: false, gap: "the wrong code stays green", fix: "assert the rule" } : { id, red: true })),
  });
}

const DEFAULT_FLOWS: readonly FakeFlow[] = [{ id: "L1", title: "Run step" }];

export const filesOf = ({ id, files }: FakeFlow): string[] => files ?? [`src/${id}.ts`];

/** The first directory the prompt offers for code. */
const workspaceIn = (prompt: string): string => /^- (\S+) \((?!.*documents only)/m.exec(prompt.split("## Workspaces\n")[1] ?? "")?.[1] ?? "";

/** What the Proposer sends when it cuts the job. */
export function flowsReply(cwd: string, flows: readonly FakeFlow[] = DEFAULT_FLOWS, extra: Record<string, unknown> = {}): string {
  return block("ade_flows", {
    summary: "Plan OK",
    alreadyDone: [],
    questions: [],
    setup: "",
    flows: flows.map((flow) => ({
      id: flow.id,
      title: flow.title,
      question: `How does ${flow.title} work?`,
      description: `Do ${flow.title}`,
      targetCwd: cwd,
      files: filesOf(flow),
      dependsOn: flow.dependsOn ?? [],
      acceptanceCriteria: ["Done"],
    })),
    checks: {
      groups: [{ id: "all", flows: flows.map(({ id }) => id), build: [], test: { name: "contract tests", argv: ["contract-tests", "{tests}"] } }],
      final: [{ name: "unit", argv: ["final-tests"] }],
    },
    ...extra,
  });
}

/** A question to the person in the form ADE accepts. */
export const QUESTION = {
  text: "Who may reject?",
  options: [
    { answer: "Level 1", effect: "faster" },
    { answer: "Level 2", effect: "safer" },
  ],
  recommended: "Level 2",
  reason: "Like approval",
};

/** For `onStep`: the first flow of a job with this goal waits for the person's answer. */
export const questionFor = (goal: string) => (step: JobStep, prompt: string): string | undefined =>
  step === "split" && prompt.includes(goal) ? flowsReply("", undefined, { questions: [{ flow: "L1", ...QUESTION }] }) : undefined;

export function contractReply(files: string[], extra: Record<string, unknown> = {}): string {
  return block("ade_contract", {
    answer: "It works like this",
    rules: [{ id: "R1", text: "rule" }],
    files,
    tests: [{ selector: `${files[0]}.test`, covers: ["R1"] }],
    formalProperties: [],
    noProofReason: "no rule",
    ...extra,
  });
}

/** Answers every prompt of a job, so nothing goes wrong unless a test asks for it. */
export function fakeJobReply(options: FakeJobOptions): (title: string, prompt: string) => Promise<string> {
  const flows = options.flows ?? DEFAULT_FLOWS;
  return async (title, prompt) => {
    const step = stepOf(prompt, title);
    if (step === "code" && options.codeDelayMs) await new Promise((resolve) => setTimeout(resolve, options.codeDelayMs));
    const special = await options.onStep?.(step, prompt, title);
    if (special !== undefined) return special;
    if (step === "split") return flowsReply(workspaceIn(prompt), flows);
    if (step === "split-review" || step === "review") return block("ade_contract_review", { summary: "R1 is covered by its test", concerns: [] });
    if (step === "contract") {
      const flow = flows.find(({ id }) => title.includes(`${id} ·`));
      const files = flow ? filesOf(flow) : ["src/new.ts"];
      const bugs = [...new Set(prompt.match(/^- BUG-\d+/gm)?.map((line) => line.slice(2)))];
      return contractReply(files, bugs.length > 0 ? { tests: [{ selector: `${files[0]}.test`, covers: ["R1", ...bugs] }] } : {});
    }
    if (step === "test-review") return testReviewReply(prompt);
    if (step === "assign") return block("ade_assign", { flows: [], open: ["not ours"] });
    if (step === "improve") return block("ade_improve", { summary: "Không có gì chung", lesson: null, change: null });
    return "Executed cleanly.";
  };
}

export type FakeCommands = Required<Pick<JobHost, "command" | "programExists">>;

/** Test commands that pass; `onRun` may return the output of a failure. */
export function fakeCommands(onRun?: (argv: readonly string[]) => string | undefined): FakeCommands & { runs: string[] } {
  const runs: string[] = [];
  return {
    runs,
    command: async (argv) => {
      runs.push(argv.join(" "));
      const failure = onRun?.(argv);
      return { ok: failure === undefined, output: failure ?? "", unavailable: false, durationMs: 1 };
    },
    programExists: async () => true,
  };
}

/** A stored job whose flows are all in one phase. */
export function storedFlows(tasks: readonly WorkspaceTaskPlan[], phase: FlowPhase, extra: Partial<FlowBoard> = {}): Pick<AdeRun, "tasksPlan" | "flows"> {
  const locked = !["drafting", "reviewing", "asking"].includes(phase);
  const flows = tasks.map(({ id, files }) => ({
    id,
    phase,
    since: "2026-12-20T00:00:00.000Z",
    ...(locked ? { version: 1, contract: { answer: "It works like this", files: files ?? [`src/${id}.ts`], tests: [{ selector: `${id}.test` }] } } : {}),
  }));
  const checks = {
    groups: [{ id: "all", flows: tasks.map(({ id }) => id), test: { name: "contract tests", argv: ["contract-tests", "{tests}"] } }],
    final: [{ name: "unit", argv: ["final-tests"] }],
  };
  return { tasksPlan: [...tasks], flows: FlowBoardSchema.parse({ checks, setupDone: true, flows, ...extra }) };
}
