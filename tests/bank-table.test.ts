import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lookupProjectBank } from "../server/bank-table";
import {
  buildAgentMcpServers,
  recallMemory,
  resolveHindsightBank,
  resolveMemoryConfig,
} from "../server/memory";
import { ensureHindsightMemory } from "../server/memory-registry";

let dir: string;
const saved = process.env.MEM_REGISTRY;

async function table(content: unknown): Promise<void> {
  const file = path.join(dir, "projects.json");
  await writeFile(file, typeof content === "string" ? content : JSON.stringify(content));
  process.env.MEM_REGISTRY = file;
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "ade-bank-"));
});
afterEach(async () => {
  process.env.MEM_REGISTRY = saved;
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

describe("project → bank table", () => {
  it("matches whole path segments, deepest root first, through symlinks", async () => {
    await mkdir(path.join(dir, "app", "sub"), { recursive: true });
    await symlink(path.join(dir, "app"), path.join(dir, "link"));
    await table({
      projects: [
        { root: path.join(dir, "app"), bank: "bank-app" },
        { root: path.join(dir, "app", "sub"), bank: "bank-sub" },
        { root: path.join(dir, "nobank") },
        null,
      ],
    });
    expect(lookupProjectBank(path.join(dir, "app"))).toEqual({ kind: "bank", bank: "bank-app" });
    expect(lookupProjectBank(path.join(dir, "app", "sub", "x"))).toEqual({ kind: "bank", bank: "bank-sub" });
    expect(lookupProjectBank(path.join(dir, "link"))).toEqual({ kind: "bank", bank: "bank-app" });
    expect(lookupProjectBank(path.join(dir, "application"))).toEqual({ kind: "unlisted" });
    expect(lookupProjectBank(path.join(dir, "nobank"))).toEqual({ kind: "unlisted" });
  });

  it("a missing table keeps the slug rule; a broken one never guesses a bank", async () => {
    process.env.MEM_REGISTRY = path.join(dir, "absent.json");
    expect(lookupProjectBank("/x/TCI_CLM")).toEqual({ kind: "no_table" });
    const memory = resolveMemoryConfig(null, { projectRootPath: "/x/TCI_CLM" });
    expect(resolveHindsightBank(memory).url).toBe("http://localhost:8888/mcp/tci-clm/");
    for (const bad of ["{", "null", "[]", '{"projects":{}}']) {
      await table(bad);
      expect(lookupProjectBank("/x/TCI_CLM")).toEqual({ kind: "unlisted" });
    }
  });

  it("uses the listed bank, not the directory name", async () => {
    await table({ projects: [{ root: "/x/TCI_CLM", bank: "claims" }] });
    expect(resolveHindsightBank(resolveMemoryConfig(null, { projectRootPath: "/x/TCI_CLM" }))).toEqual({
      url: "http://localhost:8888/mcp/claims/",
      source: "project",
    });
  });

  it("an unlisted project gets no Hindsight at all, but keeps Graphify", async () => {
    await table({ projects: [{ root: "/x/other", bank: "other" }] });
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const memory = resolveMemoryConfig(null, { projectRootPath: "/x/new", hindsightAllowBankInit: true });
    expect(resolveHindsightBank(memory).url).toBe("");
    expect(Object.keys(buildAgentMcpServers(memory, "executor") ?? {})).toEqual(["graphify"]);
    expect(await recallMemory(memory, "goal")).toEqual({ kind: "empty" });
    expect((await ensureHindsightMemory(memory, { projectId: "p" })).status).toBe("skipped");
    expect(fetchSpy).not.toHaveBeenCalled();

    // An explicit bank URL is the user's own choice and still wins.
    const user = { ...memory, hindsightBankUrl: "http://localhost:9999/mcp/mine/" };
    expect(resolveHindsightBank(user)).toEqual({ url: "http://localhost:9999/mcp/mine/", source: "user" });
  });
});
