import { describe, expect, it } from "vitest";
import type { FlowCheckStep } from "../shared/flows";
import { entryOf } from "../server/flows/workspace/final-commands";
import { block } from "./support/fake-job";
import { bad, type Job, OK, world } from "./support/flow-world";

const RUNNER = "tools/e2e-orders/run.mjs";
const JOBS: Job[] = [{ id: "L1", files: ["tools/e2e-orders/"] }, { id: "L2" }];
const FULL = ["node", RUNNER, "--root", "."];

const e2e = (name: string, argv: string[], more: Partial<FlowCheckStep> = {}): FlowCheckStep => ({ name, argv, cwd: "", timeoutMinutes: 60, kind: "e2e", ...more });
const planned = (ids: readonly string[]) => ({ ...OK, output: ids.map((id) => `ADE-CASE planned ${id}`).join("\n") });

/** A job whose runner has the cases A and B; `refuses` says what is wrong with a command, `fixed` once the flow went back. */
function job(refuses: (argv: readonly string[], fixed: boolean) => string | null, options: { knows?: boolean; jobs?: Job[] } = {}) {
  const w = world(options.jobs ?? JOBS);
  w.board.checks.final = [e2e("sample", [...FULL, "--case", "A"]), e2e("full", FULL, { caseArgs: ["--case", "{cases}"] })];
  const dry: string[] = [];
  const real: string[] = [];
  w.command.run = (argv, _onLine, env) => {
    if (argv[0] === "git") return options.knows === false ? bad("") : OK;
    if (argv[1] !== RUNNER) return OK;
    (env?.ADE_DRY_RUN ? dry : real).push(argv.slice(2).join(" "));
    const why = refuses(argv, w.flow("L1").sendBacks.length > 0);
    if (why) return bad(why);
    const at = argv.indexOf("--case");
    const ids = at < 0 ? ["A", "B"] : argv[at + 1]!.split(",");
    return env?.ADE_DRY_RUN ? planned(ids) : { ...OK, output: ids.flatMap((id) => [`ADE-CASE planned ${id}`, `ADE-CASE passed ${id}`]).join("\n") };
  };
  return { w, dry, real };
}

describe("entryOf", () => {
  it.each([
    [["node", RUNNER, "--root", "."], RUNNER],
    [["/usr/bin/node", "--import", "tsx", "e2e/run.ts"], "e2e/run.ts"],
    [["sh", "-c", `node ${RUNNER} --root $PWD`], RUNNER],
    [["npx", "tsx", "e2e/run.ts"], "e2e/run.ts"],
    [["./e2e/run.sh"], "./e2e/run.sh"],
    [["node", "--test", "e2e/run.test.mjs"], null],
    [["npx", "playwright", "test", "tests/e2e/a.spec.ts"], null],
    [["npm", "run", "test:e2e"], null],
    [[], null],
  ])("%j starts %s", (argv, entry) => {
    expect(entryOf(argv)).toBe(entry);
  });
});

describe("the final commands are tried before the runner passes", () => {
  it("tries every way ADE will call them, and only the runner's flow is asked", async () => {
    const { w, dry, real } = job(() => null);
    await w.start();
    expect(dry).toEqual(["--root . --case A", "--root .", "--root . --case A"]);
    expect(real.length).toBeGreaterThan(0);
    expect(w.flow("L1").sendBacks).toEqual([]);
    expect(w.board.final?.status).toBe("passed");
  });

  it.each(["Unknown option '--root'", "an absolute path is needed, got '.'"])("sends the flow back at once: %s", async (error) => {
    const { w, real } = job((_argv, fixed) => (fixed ? null : error));
    let told = "";
    const agree = w.reply.proposer!;
    w.reply.proposer = (turn, prompt) => {
      if (turn.flowId === "L1" && w.flow("L1").sendBacks.length > 0) told ||= prompt;
      return agree(turn, prompt);
    };
    await w.start();
    expect(w.flow("L1").sendBacks).toMatchObject([{ why: "Bộ chạy không nhận lệnh test cuối" }]);
    expect(told).toContain(error);
    expect(told).toContain(`$ ${FULL.join(" ")}`);
    expect(w.flow("L2").sendBacks).toEqual([]);
    // Found before the final tests: those needed one round only.
    expect(w.board.final).toMatchObject({ status: "passed", round: 1 });
    expect(real.length).toBeGreaterThan(0);
  });

  it("tries them again for a later flow that changes the same runner", async () => {
    const { w } = job((_argv) => null, { jobs: [JOBS[0]!, { id: "L2", files: [RUNNER], dependsOn: ["L1"] }] });
    const good = w.command.run;
    w.command.run = (argv, onLine, env) =>
      argv[1] === RUNNER && w.flow("L1").phase === "passed" && w.flow("L2").sendBacks.length === 0 ? bad("Unknown option '--root'") : good(argv, onLine, env);
    await w.start();
    expect(w.flow("L2").sendBacks).toMatchObject([{ why: "Bộ chạy không nhận lệnh test cuối" }]);
    expect(w.board.final).toMatchObject({ status: "passed", round: 1 });
  });

  it("finds a selection of single cases that does not work", async () => {
    const { w } = job((argv, fixed) => (!fixed && argv.includes("--case") ? "unknown option --case" : null));
    await w.start();
    expect(w.flow("L1").sendBacks).toHaveLength(1);
    expect(w.board.final).toMatchObject({ status: "passed", round: 1 });
  });

  it("never starts a runner that does not know dry runs, but sends its flow back", async () => {
    const { w, dry } = job(() => null, { knows: false });
    const git = w.command.run;
    w.command.run = (argv, onLine, env) => (argv[0] === "git" && w.flow("L1").sendBacks.length > 0 ? OK : git(argv, onLine, env));
    w.reply.critic = () => {
      if (w.flow("L1").sendBacks.length === 0) expect(dry).toEqual([]);
      return block("ade_contract_review", { summary: "R1 is covered by its test", concerns: [] });
    };
    await w.start();
    expect(w.flow("L1").sendBacks).toHaveLength(1);
    expect(w.flow("L1").bugs[0]!.text).toContain("ADE_DRY_RUN");
    expect(w.board.final?.status).toBe("passed");
  });

  it("stops a dry run that runs a case", async () => {
    const { w } = job(() => null);
    const good = w.command.run;
    w.command.run = (argv, onLine, env) =>
      env?.ADE_DRY_RUN && w.flow("L1").sendBacks.length === 0 ? { ...OK, output: "ADE-CASE planned A\nADE-CASE passed A" } : good(argv, onLine, env);
    await w.start();
    expect(w.flow("L1").bugs[0]!.text).toContain("ran a case");
  });

  it("leaves the sample out while flows that build on the runner still write its cases", async () => {
    const { w, dry } = job(() => null, { jobs: [JOBS[0]!, { id: "L2", dependsOn: ["L1"] }] });
    const l1Passed = () => w.flow("L1").phase === "passed";
    w.reply.executor = async ({ flowId }) => {
      while (flowId === "L2" && !l1Passed()) await new Promise((resolve) => setImmediate(resolve));
      return "done";
    };
    const good = w.command.run;
    // Nobody has written a case yet.
    w.command.run = (argv, onLine, env) => {
      const { ok, ...rest } = good(argv, onLine, env) as typeof OK;
      return env?.ADE_DRY_RUN && !l1Passed() ? { ...OK, output: "" } : { ok, ...rest };
    };
    await w.start();
    expect(w.flow("L1").sendBacks).toEqual([]);
    expect(dry).toEqual(["--root ."]);
    expect(w.board.final?.status).toBe("passed");
  });
});

it("a command that breaks off in the final tests goes to the runner's flow, whatever an agent would say", async () => {
  const { w } = job(() => null);
  const good = w.command.run;
  // Another flow broke the runner after it had passed.
  let broken = false;
  w.command.run = (argv, onLine, env) => {
    if (argv[1] === RUNNER && !env?.ADE_DRY_RUN && w.flow("L1").sendBacks.length === 0) broken = true;
    return argv[1] === RUNNER && broken && w.flow("L1").sendBacks.length === 0 ? bad("Unknown option '--root'") : good(argv, onLine, env);
  };
  await w.start();
  expect(w.flow("L1").sendBacks).toMatchObject([{ why: "Test cuối lỗi" }]);
  expect(w.count("reviewer:job")).toBe(0);
  expect(w.board.final).toMatchObject({ status: "passed", round: 2 });
});
