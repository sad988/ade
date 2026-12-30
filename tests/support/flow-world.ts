/** A job of flows in tests: agents and commands that agree unless a test says otherwise, and the state they leave behind. */
import type { AdeRun } from "../../shared/contracts";
import { type FlowBoard, FlowBoardSchema, type FlowState } from "../../shared/flows";
import type { FlowDeps, FlowTurn } from "../../server/flows/context";
import { createContext, newFlow, runFlows } from "../../server/flows/runner";
import type { CommandResult } from "../../server/flows/workspace/command";
import { block, testReviewReply } from "./fake-job";

export const OK: CommandResult = { ok: true, output: "", unavailable: false, durationMs: 1 };
export const bad = (output: string): CommandResult => ({ ...OK, ok: false, output });

export interface Job {
  id: string;
  files?: string[];
  dependsOn?: string[];
}

/** A job whose agents always agree and whose commands always pass, until a test says otherwise. */
export function world(jobs: Job[], options: { board?: Partial<FlowBoard>; checkpoints?: boolean } = {}) {
  const board = FlowBoardSchema.parse({
    checks: {
      groups: [
        {
          id: "unit",
          flows: jobs.map(({ id }) => id),
          build: [{ name: "compile", argv: ["tsc"] }],
          test: { name: "contract", argv: ["vitest", "{tests}"] },
        },
      ],
      final: [
        { name: "unit", argv: ["unit"] },
        { name: "e2e", argv: ["e2e"] },
      ],
    },
    flows: jobs.map(({ id }) => newFlow(id, "2026-01-01T00:00:00Z")),
    ...options.board,
  });
  const run = {
    flows: board,
    tasksPlan: jobs.map(({ id, files, dependsOn }) => ({
      id,
      title: `Question ${id}`,
      description: "",
      targetCwd: "/repo",
      useWorktree: false,
      acceptanceCriteria: [],
      dependsOn: dependsOn ?? [],
      files: files ?? [`src/${id}.ts`],
    })),
    executions: jobs.map(({ id }) => ({ taskId: id, title: id, description: "", targetCwd: "/repo", executionCwd: "/work", status: "pending", reviewCycles: 0 })),
    targets: [{ cwd: "/repo" }],
    goal: "goal",
    config: {},
  } as unknown as AdeRun;

  const events: string[] = [];
  const answers = new Map<string, string>();
  const asked: string[] = [];
  const reply: Record<string, (turn: FlowTurn, prompt: string) => string | Promise<string>> = {
    proposer: ({ flowId }) =>
      block("ade_contract", {
        answer: `answer ${flowId}`,
        rules: [{ id: "R1", text: "rule" }],
        files: jobs.find(({ id }) => id === flowId)?.files ?? [`src/${flowId}.ts`],
        tests: [{ selector: `tests/${flowId}.test.ts`, covers: ["R1", ...board.flows.find(({ id }) => id === flowId)!.bugs.map(({ id }) => id)] }],
      }),
    critic: () => block("ade_contract_review", { summary: "R1 is covered by its test", concerns: [] }),
    "test-review": (_turn, prompt) => testReviewReply(prompt),
    executor: () => "done",
    reviewer: () => block("ade_assign", { flows: [], open: ["nobody"] }),
  };
  const command = { run: (_argv: readonly string[], _onLine?: (line: string) => string | undefined, _env?: Record<string, string>): CommandResult | Promise<CommandResult> => OK };
  /** Like the real ones, agents and commands end when their step is stopped. */
  const untilStopped = async <T>(work: T | Promise<T>, signal: AbortSignal, stopped: () => T): Promise<T> => {
    let stop = () => {};
    const end = new Promise<"stopped">((resolve) => (stop = () => resolve("stopped")));
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    const first = await Promise.race([Promise.resolve(work).then((value) => ({ value })), end]);
    signal.removeEventListener("abort", stop);
    return first === "stopped" ? stopped() : first.value;
  };
  let clock = 0;
  const deps: FlowDeps = {
    getRun: () => run,
    mutate: (fn) => fn(run),
    log: () => {},
    now: () => new Date((clock += 1000)).toISOString(),
    turn: async (turn, signal) => {
      const role = turn.label.endsWith("· Soi test") ? "test-review" : turn.role;
      const name = `${role}:${turn.flowId ?? "job"}`;
      events.push(name);
      await new Promise((resolve) => setImmediate(resolve));
      const text = await untilStopped(reply[role]!(turn, turn.prompt(true)), signal, () => {
        events.push(`${name} stopped`);
        throw new Error("stopped");
      });
      events.push(`${name} end`);
      return text;
    },
    directory: async () => "/work",
    command: async (argv, { signal, onLine, env }) => {
      events.push(argv.join(" "));
      await new Promise((resolve) => setImmediate(resolve));
      const result = await untilStopped(command.run(argv, onLine, env), signal, () => {
        events.push(`${argv.join(" ")} stopped`);
        return bad("killed");
      });
      const lines = result.output.split("\n");
      for (const [index, line] of lines.entries()) {
        const reason = onLine?.(line);
        if (reason) return bad([...lines.slice(0, index + 1), `error: ${argv[0]} ${reason}`].join("\n"));
      }
      return result;
    },
    programExists: async (program) => program !== "missing",
    checkpoints: async () =>
      options.checkpoints === false
        ? null
        : {
            commit: async (_owner, message) => {
              events.push(`commit ${message}`);
              return [{ cwd: "/work", sha: "abcdef0123" }];
            },
            putAside: async (_owner, name) => {
              events.push(`aside ${name.split("-")[0]}`);
              return [`/patches/${name}`];
            },
            bringBack: async () => [],
            codeKey: async () => "code",
          },
    earlyWorktree: async () => null,
    oldTree: async () => ({ reason: "không có cây code cũ trong test" }),
    formalState: async () => {
      throw new Error("not used");
    },
    prove: async () => [],
    prepareGates: async () => {
      events.push("gates noted");
    },
    qualityGates: async () => [],
    flowDeslop: async () => [],
    ask: (id) => {
      asked.push(id);
    },
    takeAnswers: (id) => {
      const text = answers.get(id) ?? "";
      answers.delete(id);
      return text;
    },
    whileIdle: (wait) => {
      events.push("idle");
      return wait();
    },
    commitMessage: (id) => id,
  };
  const start = (more: { revisionNote?: string; signal?: AbortSignal; maxAgents?: number } = {}) => {
    const { signal = new AbortController().signal, revisionNote, maxAgents = 4 } = more;
    const ctx = createContext(deps, { signal, formal: false, formalDir: "formal", maxAgents });
    return runFlows(ctx, { revisionNote, answerPollMs: 1 });
  };
  const flow = (id: string): FlowState => board.flows.find((candidate) => candidate.id === id)!;
  const count = (event: string) => events.filter((candidate) => candidate === event).length;
  return { run, board, events, answers, asked, reply, command, deps, start, flow, count };
}

/** The contract tests of `id` fail the first `times` times. */
export function failing(w: ReturnType<typeof world>, id: string, times: number, output = `FAIL tests/${id}.test.ts > rule`) {
  let left = times;
  w.command.run = (argv) => {
    if (argv[0] !== "vitest" || !argv.includes(`tests/${id}.test.ts`) || left === 0) return OK;
    left -= 1;
    return bad(output);
  };
}
