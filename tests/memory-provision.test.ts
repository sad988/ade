/** Every project gets a bank and a code graph before its first job. */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultExec, type ExecFn } from "../server/continuous-extras";
import { provisionProjectMemory } from "../server/memory-provision";

let dir: string;
let root: string;
let table: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "ade-provision-"));
  root = path.join(dir, "shop");
  table = path.join(dir, "projects.json");
  await mkdir(root, { recursive: true });
  await promisify(execFile)("git", ["init", "-q", root]);
  await writeFile(table, JSON.stringify({ projects: [] }), "utf8");
  vi.stubEnv("MEM_REGISTRY", table);
  vi.stubEnv("ADE_MEM_COMMAND", "mem");
  vi.stubEnv("ADE_GRAPHIFY_COMMAND", "graphify");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

const graphFile = () => path.join(root, "graphify-out", "graph.json");

/** The host's tools, reduced to what they leave behind. */
function tools(overrides: Partial<Record<"mem" | "graphify", () => Promise<void>>> = {}) {
  const calls: string[] = [];
  const work: Record<string, () => Promise<void>> = {
    mem: () => writeFile(table, JSON.stringify({ projects: [{ root, bank: "shop" }] }), "utf8"),
    graphify: async () => {
      await mkdir(path.dirname(graphFile()), { recursive: true });
      await writeFile(graphFile(), "{}", "utf8");
    },
    ...overrides,
  };
  const exec: ExecFn = async (command, args, options) => {
    if (command === "git") return defaultExec(command, args, options);
    calls.push([command, ...args].join(" "));
    await work[path.basename(command)]!();
    return { stdout: "", stderr: "" };
  };
  return { exec, calls };
}

describe("provisionProjectMemory", () => {
  it("makes the bank entry and the graph once, and keeps the graph out of the project's commits", async () => {
    const { exec, calls } = tools();
    const notes = await provisionProjectMemory(root, exec);
    expect(calls).toEqual([`mem register ${root}`, `graphify update ${root}`]);
    expect(notes.map(({ level }) => level)).toEqual(["info", "info"]);
    expect(await readFile(path.join(root, ".git", "info", "exclude"), "utf8")).toContain("graphify-out/");
    const { stdout } = await promisify(execFile)("git", ["-C", root, "status", "--porcelain"]);
    expect(stdout).toBe("");

    expect(await provisionProjectMemory(root, exec)).toEqual([]);
    expect(calls).toHaveLength(2);
  });

  it("shares the work between jobs that start together", async () => {
    const { exec, calls } = tools();
    await Promise.all([provisionProjectMemory(root, exec), provisionProjectMemory(root, exec)]);
    expect(calls).toHaveLength(2);
  });

  it("reports what went wrong and still does the rest", async () => {
    const { exec, calls } = tools({
      mem: async () => {
        throw Object.assign(new Error("Command failed"), { stderr: "Traceback\nregistry is read-only\n" });
      },
    });
    const [bank, graph] = await provisionProjectMemory(root, exec);
    expect(bank).toMatchObject({ level: "warn", message: expect.stringContaining("registry is read-only") });
    expect(graph).toMatchObject({ level: "info" });
    expect(calls).toHaveLength(2);
  });

  it("says so when the graph tool is not installed", async () => {
    const { exec, calls } = tools({
      graphify: async () => {
        throw Object.assign(new Error("spawn graphify ENOENT"), { code: "ENOENT" });
      },
    });
    const notes = await provisionProjectMemory(root, exec);
    expect(notes.at(-1)).toMatchObject({ level: "warn", message: expect.stringContaining("chưa cài") });
    // Also looked for where user tools live, which the daemon's PATH may lack.
    expect(calls.at(-1)).toBe(`${path.join(os.homedir(), ".local", "bin", "graphify")} update ${root}`);
  });

  it("lets a canceled job go on at once while the graph is finished for the next one", async () => {
    let finish = () => {};
    const { exec } = tools({ graphify: () => new Promise((resolve) => (finish = resolve)) });
    const controller = new AbortController();
    const waiting = provisionProjectMemory(root, exec, controller.signal);
    controller.abort();
    expect(await waiting).toEqual([]);
    const next = provisionProjectMemory(root, exec);
    await vi.waitFor(() => expect(finish.name).not.toBe("finish"));
    finish();
    await next;
  });
});
