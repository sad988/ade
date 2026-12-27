import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { bentRules } from "../server/debate-engine";
import type { ExecFn } from "../server/continuous-extras";
import { ownerOf } from "../server/flows/schedule";
import { placeStrays, recordStrays, type StrayRun, snapshotStrays, StrayTracker } from "../server/flows/workspace/stray";
import type { FileOwner } from "../server/flows/workspace/files";
import type { AdeRun, WorkspaceTaskPlan } from "../shared/contracts";
import { FlowBoardSchema, type FlowBoard } from "../shared/flows";
import { storedFlows } from "./support/fake-job";

const tasksOf = (ids: string[]): WorkspaceTaskPlan[] =>
  ids.map((id) => ({ id, title: id, description: "", targetCwd: "/repo", acceptanceCriteria: [], dependsOn: [] }));

/** Every flow is coding, so each one owns `src/<id>.ts`. */
const freshBoard = (ids: string[] = ["A", "B", "C", "D"]): FlowBoard => storedFlows(tasksOf(ids), "coding").flows!;
const ownersOf = (board: FlowBoard) => board.flows.map(({ id }) => ({ targetCwd: "/repo", files: [`src/${id}.ts`] }));
const flowOf = (board: FlowBoard, id: string) => board.flows.find((flow) => flow.id === id)!;
const runOf = (flows: FlowBoard) => ({ flows }) as never as AdeRun;

/** Git answers for a worktree at `root` that lists `listed` as changed. */
function gitIn(root: string, listed: () => string[]): ExecFn {
  return async (_cmd, args) => ({
    stdout: args[0] === "rev-parse" ? `${root}\n` : listed().map((file) => `?? ${file}\0`).join(""),
    stderr: "",
  });
}

async function inTempRoot(test: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "ade-stray-"));
  try {
    await test(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function writeUnder(root: string, file: string): Promise<void> {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await writeFile(path.join(root, file), "x");
}

function trackerFor(store: { run: StrayRun }, exec: ExecFn): StrayTracker {
  const owners = (run: StrayRun): FileOwner[] => {
    const plans = new Map(run.tasksPlan.map((plan) => [plan.id, plan]));
    return (run.flows?.flows ?? []).map((flow) => ownerOf(flow, plans));
  };
  return new StrayTracker({ exec, mutate: (fn) => fn(store.run), owners, modelDir: () => "formal", log: () => undefined });
}

describe("stray files", () => {
  it("keeps the flows folder within the entry limit of the deslop gate", async () => {
    const entries = await readdir(fileURLToPath(new URL("../server/flows", import.meta.url)));
    expect(entries.length).toBeLessThanOrEqual(15);
  });

  it("keeps modules of the workspace folder from importing their parent folder", async () => {
    const folder = fileURLToPath(new URL("../server/flows/workspace", import.meta.url));
    const parentImport = /(from|import)\s*\(?\s*["']\.\.\/(?!\.\.\/)/;
    const offenders: string[] = [];
    for (const name of (await readdir(folder)).filter((entry) => entry.endsWith(".ts"))) {
      if (parentImport.test(await readFile(path.join(folder, name), "utf8"))) offenders.push(name);
    }
    expect(offenders).toEqual([]);
  });

  it("only sets the baseline on the first look", () => {
    const look = placeStrays(undefined, { "a.ts": "1:1" }, ["A"]);
    expect(look).toEqual({ watch: { files: { "a.ts": "1:1" }, coders: ["A"] }, changed: [], suspects: [] });
  });

  it("counts a file as changed when it is new, re-stamped or gone, and blames the coders of the last look", () => {
    const now = { "a.ts": "1:1", "b.ts": "9:9", "d.ts": "4:4", "c.ts": "gone" };
    const look = placeStrays({ files: { "a.ts": "1:1", "b.ts": "2:2", "c.ts": "3:3" }, coders: ["A"] }, now, ["B"]);
    expect([...look.changed].sort()).toEqual(["b.ts", "c.ts", "d.ts"]);
    expect(look.suspects).toEqual(["A"]);
    expect(look.watch).toEqual({ files: now, coders: ["B"] });
  });

  it("keeps the stamps and remembers both sets of coders when git cannot tell", () => {
    const look = placeStrays({ files: { "a.ts": "1:1" }, coders: ["A"] }, null, ["B"]);
    expect(look).toEqual({ watch: { files: { "a.ts": "1:1" }, coders: ["A", "B"] }, changed: [], suspects: [] });
  });

  it("judges the first look after a restart by the coders saved in the board", () => {
    const stored = FlowBoardSchema.parse(JSON.parse(JSON.stringify({ ...freshBoard(), strayWatch: { "/repo": { files: {}, coders: ["A"] } } })));
    const look = placeStrays(stored.strayWatch["/repo"], { "lib/x.ts": "1:1" }, ["B"]);
    expect(look.suspects).toEqual(["A"]);
    expect(look.watch.coders).toEqual(["B"]);
  });

  it("reads the stamps from the repository root, not from the directory git ran in", async () => {
    await inTempRoot(async (root) => {
      await writeUnder(root, "lib/new.ts");
      const stamps = await snapshotStrays("/repo/sub", gitIn(root, () => ["lib/new.ts"]));
      expect(stamps?.["lib/new.ts"]).toBeDefined();
      expect(stamps?.["lib/new.ts"]).not.toBe("gone");
    });
  });

  it("gives no snapshot when git fails", async () => {
    const failing: ExecFn = async () => {
      throw new Error("not a git repository");
    };
    expect(await snapshotStrays("/nowhere", failing)).toBeNull();
  });

  it("blames a flow only when it was the sole coder at work, over many looks", () => {
    const ids = ["A", "B", "C", "D"];
    const pool = ["lib/x.ts", "lib/y.ts", "src/A.ts", "src/B.ts", "docs/z.md"];
    let seed = 7;
    const pick = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let round = 0; round < 500; round++) {
      const board = freshBoard(ids);
      const coders = ids.filter(() => pick(2) === 0);
      const now = Object.fromEntries(pool.filter(() => pick(2) === 0).map((file) => [file, "1:1"]));
      const look = placeStrays({ files: {}, coders }, now, []);
      recordStrays(board, look.changed, look.suspects, ownersOf(board), "formal");
      for (const flow of board.flows) {
        if (flow.strayFiles.length > 0) expect(coders).toEqual([flow.id]);
      }
      if (coders.length !== 1) expect(board.flows.every(({ strayFiles }) => strayFiles.length === 0)).toBe(true);
    }
  });

  it("does not blame a coder for files that were already there before its turn", () => {
    const board = freshBoard();
    const look = placeStrays({ files: { "lib/old.ts": "1:1" }, coders: ["A"] }, { "lib/old.ts": "1:1" }, ["B"]);
    expect(recordStrays(board, look.changed, look.suspects, ownersOf(board), "formal")).toEqual([]);
    expect(board.flows.every(({ strayFiles }) => strayFiles.length === 0)).toBe(true);
  });

  it("does not give a file to one of two coders at work", () => {
    const board = freshBoard();
    const look = placeStrays({ files: {}, coders: ["A", "B"] }, { "lib/new.ts": "1:1" }, ["A"]);
    recordStrays(board, look.changed, look.suspects, ownersOf(board), "formal");
    expect(board.unplacedStrays).toEqual(["lib/new.ts"]);
    expect(flowOf(board, "A").strayFiles).toEqual([]);
  });

  it("skips secrets, models and files a contract owns, and records each file once", () => {
    const board = freshBoard();
    const changed = ["lib/new.ts", "src/A.ts", "id_rsa", "formal/flows/L2/model.antt"];
    expect(recordStrays(board, changed, ["A"], ownersOf(board), "formal")).toEqual(["lib/new.ts"]);
    expect(recordStrays(board, changed, ["A"], ownersOf(board), "formal")).toEqual([]);
    expect(flowOf(board, "A").strayFiles).toEqual(["lib/new.ts"]);
  });

  it("still records what a coder left behind when its turn fails", async () => {
    await inTempRoot(async (root) => {
      const listed: string[] = [];
      const store = { run: storedFlows(tasksOf(["A"]), "coding") };
      const tracker = trackerFor(store, gitIn(root, () => listed));
      await expect(
        tracker.turn("/repo", "A", async () => {
          await writeUnder(root, "lib/new.ts");
          listed.push("lib/new.ts");
          throw new Error("coder crashed");
        }),
      ).rejects.toThrow("coder crashed");
      expect(flowOf(store.run.flows!, "A").strayFiles).toEqual(["lib/new.ts"]);
    });
  });

  it("does not blame a coder when another coder was at work during its turn", async () => {
    await inTempRoot(async (root) => {
      const listed: string[] = [];
      const store = { run: storedFlows(tasksOf(["A", "B"]), "coding") };
      const tracker = trackerFor(store, gitIn(root, () => listed));
      await tracker.turn("/repo", "A", () =>
        tracker.turn("/repo", "B", async () => {
          await writeUnder(root, "lib/new.ts");
          listed.push("lib/new.ts");
        }),
      );
      expect(store.run.flows!.unplacedStrays).toEqual(["lib/new.ts"]);
      expect(flowOf(store.run.flows!, "A").strayFiles).toEqual([]);
      expect(flowOf(store.run.flows!, "B").strayFiles).toEqual([]);
    });
  });

  it("asks the person when a stray file has no single flow to blame", () => {
    const board = freshBoard();
    expect(bentRules(runOf(board))).toBe(false);
    board.unplacedStrays = ["lib/new.ts"];
    expect(bentRules(runOf(board))).toBe(true);
  });
});
