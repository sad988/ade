import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { newFlow } from "../server/flows/runner";
import { checkReuse } from "../server/flows/workspace/reuse";
import { block } from "./support/fake-job";
import { world } from "./support/flow-world";

/** The extensions whose names ADE reads; a name missing from any of them is wrong. */
const SOURCE_EXTENSIONS = ["ts", "tsx", "js", "jsx", "vue", "java", "kt", "py", "go", "rs", "cs", "css", "scss", "json"];

let dir: string;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "reuse-"));
  await fs.mkdir(path.join(dir, "src", "lib"), { recursive: true });
  await fs.mkdir(path.join(dir, "src", "ext"), { recursive: true });
  await Promise.all([
    fs.writeFile(path.join(dir, "src", "store.ts"), "export function fetchUser() {}\nexport const $fetch = 1;\nexport class Repo {\n  load() {}\n}\n"),
    fs.writeFile(path.join(dir, "src", "Widget.ts"), "export {};\n"),
    fs.writeFile(path.join(dir, "src", "reexport.ts"), 'export * from "./store";\n'),
    fs.writeFile(path.join(dir, "src", "star.ts"), 'import * as all from "./store";\n'),
    fs.writeFile(path.join(dir, "src", "notes.rb"), "def helper; end\n"),
    fs.writeFile(path.join(dir, "src", "Model.java"), "import lombok.Data;\n@Data\nclass Model {}\n"),
    fs.writeFile(path.join(dir, "src", "lib", "index.ts"), "export {};\n"),
    ...SOURCE_EXTENSIONS.map((ext) => fs.writeFile(path.join(dir, "src", "ext", `sample.${ext}`), "export {};\n")),
  ]);
});

afterAll(() => fs.rm(dir, { recursive: true, force: true }));

const cases: [string, "ok" | "wrong" | "note"][] = [
  ["src/store.ts", "ok"],
  ["src/lib", "ok"],
  ["src/store.ts#fetchUser", "ok"],
  ["src/store.ts#fetchUser()", "ok"],
  ["src/store.ts#fetchUser (helper)", "ok"],
  ["src/store.ts#fetchUser, Repo", "ok"],
  ["src/store.ts#Repo.load", "ok"],
  ["src/store.ts#Repo::load", "ok"],
  ["src/store.ts#$fetch", "ok"],
  ["src/Widget.ts#Widget", "ok"],
  ["src/store.ts#fetchAll", "wrong"],
  ["src/store.ts#$fetchAll", "wrong"],
  ["src/store.ts#fetch", "wrong"],
  ["src/store.ts#User", "wrong"],
  ["src/store.ts#Repo.save", "wrong"],
  ["src/store.ts#fetchUser, nope", "wrong"],
  ["src/gone.ts", "wrong"],
  ["src/gone.php#f", "wrong"],
  ["gone.ts", "wrong"],
  ["gone.rb", "note"],
  ["src/my file.ts", "note"],
  ["src/*.ts#x", "note"],
  ["src/store.ts#fetch-user", "note"],
  ["src/store.ts#", "note"],
  ["#fetchUser", "note"],
  ["src/lib#x", "note"],
  ["src/notes.rb#absent", "note"],
  ["src/reexport.ts#absent", "note"],
  ["src/star.ts#absent", "note"],
  ["src/Model.java#getName", "note"],
];

it.each(cases)("%s is %s", async (entry, verdict) => {
  const result = await checkReuse([entry], { roots: [dir], others: [] });
  expect(result.wrong).toHaveLength(verdict === "wrong" ? 1 : 0);
  expect(result.notes).toHaveLength(verdict === "note" ? 1 : 0);
});

it.each(SOURCE_EXTENSIONS)("a name missing from a .%s file is wrong", async (ext) => {
  const result = await checkReuse([`src/ext/sample.${ext}#absent`], { roots: [dir], others: [] });
  expect(result.wrong).toHaveLength(1);
  expect(result.notes).toHaveLength(0);
});

it("notes a name missing from a file that another flow owns, and holds one that nobody owns", async () => {
  const owners = [{ id: "L9", cwd: dir, files: ["src/store.ts"] }];
  expect(await checkReuse(["src/store.ts#absentName"], { roots: [dir], others: owners })).toEqual({
    wrong: [],
    notes: [expect.stringContaining("L9")],
  });
  expect(await checkReuse(["src/store.ts#absentName"], { roots: [dir], others: [] })).toEqual({
    wrong: [expect.stringContaining("absentName")],
    notes: [],
  });
});

it("notes a missing file that another flow creates, and holds one that nobody creates", async () => {
  const owners = [{ id: "L9", cwd: dir, files: ["src/elsewhere.ts"] }];
  expect(await checkReuse(["src/elsewhere.ts#make"], { roots: [dir], others: owners })).toEqual({
    wrong: [],
    notes: [expect.stringContaining("L9")],
  });
  expect(await checkReuse(["src/elsewhere.ts#make"], { roots: [dir], others: [] })).toEqual({
    wrong: [expect.stringContaining("src/elsewhere.ts")],
    notes: [],
  });
});

/** The Proposer's reply for `id`: one rule, one test, and the reuse it names. */
const contract = (id: string, reuse: string[] = []) =>
  block("ade_contract", {
    answer: `answer ${id}`,
    rules: [{ id: "R1", text: "rule" }],
    files: [`src/${id}.ts`],
    reuse,
    tests: [{ selector: `tests/${id}.test.ts`, covers: ["R1"] }],
  });

it("sends a draft back once: a draft still wrong after that goes to the review as an objection", async () => {
  const w = world([{ id: "L1" }]);
  const prompts: string[] = [];
  w.reply.proposer = (_turn, prompt) => {
    prompts.push(prompt);
    return contract("L1", prompts.length <= 2 ? ["src/nothere.ts#make"] : []);
  };
  await w.start();
  expect(w.count("proposer:L1")).toBe(3);
  expect(prompts[1]).toContain("không có file src/nothere.ts");
  expect(w.count("critic:L1")).toBe(2);
  expect(w.flow("L1").round).toBe(2);
  expect(w.board.final?.status).toBe("passed");
});

it("checks a reuse against locked contracts only: a contract of a flow still being drafted blocks the one that names it", async () => {
  const w = world([{ id: "L1" }, { id: "L2" }], { board: { setupDone: true } });
  let release: () => void = () => {};
  const l2Reviewed = new Promise<void>((resolve) => (release = resolve));
  const propose = w.reply.proposer!;
  w.reply.proposer = async (turn, prompt) => {
    if (turn.flowId === "L2") return contract("L2", ["src/L1.ts#make"]);
    await l2Reviewed;
    return propose(turn, prompt);
  };
  let l2Reviews = 0;
  w.reply.critic = async ({ flowId }) => {
    if (flowId === "L2") {
      l2Reviews += 1;
      if (l2Reviews === 1) release();
      else while (w.flow("L1").version === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    return block("ade_contract_review", { summary: "R1 is covered by its test", concerns: [] });
  };
  await w.start();
  expect(w.flow("L2").history.map(({ text }) => text)).toContainEqual(expect.stringContaining("Phản biện nêu 1 vấn đề"));
  expect(w.flow("L2").round).toBe(2);
  expect(w.count("proposer:L2")).toBe(2);
  expect(w.board.final?.status).toBe("passed");
});

it("does not count a round when the Critic reopens a contract that the flow reuses from a file it will create", async () => {
  const w = world([{ id: "L1" }, { id: "L2", dependsOn: ["L1"] }], { board: { setupDone: true } });
  const propose = w.reply.proposer!;
  w.reply.proposer = (turn, prompt) => (turn.flowId === "L2" ? contract("L2", ["src/L1.ts#make"]) : propose(turn, prompt));
  let reopened = false;
  w.reply.critic = async ({ flowId }) => {
    if (flowId !== "L2" || reopened) return block("ade_contract_review", { summary: "R1 is covered by its test", concerns: [] });
    reopened = true;
    return block("ade_contract_review", { concerns: [], reopen: [{ id: "L1", reason: "other status code" }] });
  };
  await w.start();
  expect(w.flow("L2").round).toBe(1);
  expect(w.count("proposer:L2")).toBe(1);
  expect(w.count("critic:L2")).toBe(2);
  expect(w.flow("L2").remarks).toContainEqual(expect.stringContaining("src/L1.ts#make"));
  expect(w.flow("L2").history.map(({ text }) => text)).toContainEqual(expect.stringContaining("src/L1.ts#make"));
  expect(w.board.final?.status).toBe("passed");
});

it("holds a name in the file of its own flow when that flow already has patches", async () => {
  const now = "2026-01-01T00:00:00Z";
  const w = world([{ id: "L1" }], {
    board: { setupDone: true, flows: [{ ...newFlow("L1", now), patches: ["/patches/L1.patch"] }] },
  });
  w.reply.proposer = () => contract("L1", ["src/L1.ts#make"]);
  await w.start();
  expect(w.count("proposer:L1")).toBe(2);
  expect(w.count("critic:L1")).toBe(1);
  expect(w.flow("L1").remarks).toContainEqual(expect.stringContaining("src/L1.ts#make"));
  expect(w.board.final?.status).toBe("passed");
});

it.each([
  { wrong: 1, objects: false },
  { wrong: 2, objects: true },
  { wrong: 3, objects: false },
  { wrong: 1, objects: true },
])("never locks a contract with $wrong unknown reuse entries (critic objects: $objects)", async ({ wrong, objects }) => {
  const reuse = Array.from({ length: wrong }, (_, i) => `src/absent${i}.ts#make`);
  const w = world([{ id: "L1" }]);
  w.reply.proposer = () => contract("L1", reuse);
  w.reply.critic = () =>
    block("ade_contract_review", {
      summary: "R1 is covered by its test",
      concerns: objects ? [{ severity: "blocking", text: "the rule is loose", where: "R1" }] : [],
    });
  const stop = new AbortController();
  w.deps.ask = (id) => {
    w.asked.push(id);
    stop.abort();
  };
  await expect(w.start({ signal: stop.signal })).rejects.toThrow("canceled");
  expect(w.asked).toEqual(["L1"]);
  expect(w.count("proposer:L1")).toBe(4);
  expect(w.flow("L1").blockingFindings).toBe(objects ? 2 : 0);
  expect(w.flow("L1")).toMatchObject({ version: 0 });
  expect(w.flow("L1").lockedKey).toBeUndefined();
});

it("keeps drafting when a direction adds a flow while another flow's Proposer is working", async () => {
  const now = "2026-01-01T00:00:00Z";
  const w = world([{ id: "L1" }]);
  const propose = w.reply.proposer!;
  let added = false;
  w.reply.proposer = (turn, prompt) => {
    if (!added) {
      added = true;
      w.deps.mutate((run) => {
        run.flows?.flows.push(newFlow("L4", now));
        run.tasksPlan.push({
          id: "L4",
          title: "Question L4",
          description: "",
          targetCwd: "/repo",
          acceptanceCriteria: [],
          dependsOn: [],
          files: ["src/L4.ts"],
        });
        run.executions.push({
          taskId: "L4",
          title: "L4",
          description: "",
          targetCwd: "/repo",
          executionCwd: "/work",
          status: "pending",
          reviewCycles: 0,
          isWorktree: false,
          updatedAt: now,
        });
      });
    }
    return propose(turn, prompt);
  };
  const stop = new AbortController();
  w.deps.ask = (id) => {
    w.asked.push(id);
    stop.abort();
  };
  await w.start({ signal: stop.signal }).catch(() => undefined);
  expect(w.asked).toEqual([]);
  expect(w.flow("L1").phase).toBe("passed");
  expect(w.flow("L4").phase).toBe("passed");
  expect(w.board.final?.status).toBe("passed");
});
