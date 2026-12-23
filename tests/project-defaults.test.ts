import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reconcileProjectTargetsAndPrimary } from "../client/lib/ade-helpers";
import { AdeDebateEngine } from "../server/debate-engine";
import { resolveMemoryConfig } from "../server/memory";
import { ProjectPrefsStore } from "../server/project-prefs";
import { suggestRoleModels } from "../server/provider-selector";
import { AdeRunStore } from "../server/store";
import type { ProviderOption } from "../shared/contracts";
import { adeSettingsSchema } from "../shared/settings";

const tmpDirs: string[] = [];

async function makeTmpDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ade-proj-defaults-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("memory default enabled", () => {
  it("enables memory by default in settings schema and resolver", () => {
    const defaults = adeSettingsSchema.parse({});
    expect(defaults.memoryEnabled).toBe(true);
    expect(resolveMemoryConfig(null).enabled).toBe(true);
    expect(resolveMemoryConfig(null, { enabled: false }).enabled).toBe(false);
  });
});

describe("suggestRoleModels", () => {
  it("recommends distinct CLIs and role-appropriate models from local providers", () => {
    const localOptions: ProviderOption[] = [
      { id: "antigravity/gemini-helium", provider: "antigravity", model: "gemini-helium", label: "Antigravity — Gemini Helium", isDefault: true },
      { id: "antigravity/gemini-4-hydrogen", provider: "antigravity", model: "gemini-4-hydrogen", label: "Antigravity — Gemini 4 Hydrogen", isDefault: false },
      { id: "devin/swe-2-flash-medium", provider: "devin", model: "swe-2-flash-medium", label: "Devin CLI — SWE-2 Flash Medium", isDefault: true },
      { id: "devin/swe-1-6-slow", provider: "devin", model: "swe-1-6-slow", label: "Devin CLI — SWE-1.6 Slow", isDefault: false },
      { id: "opencode/opencode-go/deepseek-v4-pro", provider: "opencode", model: "opencode-go/deepseek-v4-pro", label: "OpenCode — DeepSeek V4 Pro", isDefault: false },
      { id: "opencode/opencode-go/glm-5.4", provider: "opencode", model: "opencode-go/glm-5.4", label: "OpenCode — GLM-5.4", isDefault: false },
      { id: "opencode/opencode/flint-v1.1-free", provider: "opencode", model: "opencode/flint-v1.1-free", label: "OpenCode — Flint 1.1 Free", isDefault: false },
    ];

    const suggestions = suggestRoleModels(localOptions);
    expect(suggestions).toHaveLength(5);

    const byRole = new Map(suggestions.map((s) => [s.role, s]));
    const proposer = byRole.get("proposer")!;
    const critic = byRole.get("critic")!;
    const synthesizer = byRole.get("synthesizer")!;
    const executor = byRole.get("executor")!;
    const reviewer = byRole.get("reviewer")!;

    expect(critic.provider).not.toBe(proposer.provider);
    expect(new Set([proposer.provider, critic.provider, synthesizer.provider]).size).toBe(3);
    expect(reviewer.provider).not.toBe(executor.provider);
    expect(executor.providerId).toBe("devin/swe-2-flash-medium");
    expect(proposer.model).not.toContain("free");
    expect(critic.model).not.toContain("free");
  });

  it("returns empty list when no providers are available", () => {
    expect(suggestRoleModels([])).toEqual([]);
  });
});

describe("ProjectPrefsStore", () => {
  it("persists deduplicated document paths and URLs per project across reloads", async () => {
    const dir = await makeTmpDir();
    const filePath = path.join(dir, "ade-project-prefs.json");
    const store = new ProjectPrefsStore(filePath);
    await store.init();

    const saved = store.save({
      projectId: "prj_ade",
      projectName: "ade",
      rootPath: "/Users/test/projects/ade",
      knowledgePaths: ["/docs/arch", "/docs/arch", "  /docs/memory  "],
      referenceUrls: ["https://example.com/spec", "https://example.com/spec"],
    });
    expect(saved.knowledgePaths).toEqual(["/docs/arch", "/docs/memory"]);
    expect(saved.referenceUrls).toEqual(["https://example.com/spec"]);
    await store.flush();

    const reloaded = new ProjectPrefsStore(filePath);
    await reloaded.init();
    const fetched = reloaded.get("prj_ade");
    expect(fetched?.knowledgePaths).toEqual(["/docs/arch", "/docs/memory"]);
    expect(fetched?.referenceUrls).toEqual(["https://example.com/spec"]);
    expect(reloaded.findByRootPath("/Users/test/projects/ade")?.projectId).toBe("prj_ade");
  });

  it("treats null leaves as clear-override and preserves untouched fields", async () => {
    const dir = await makeTmpDir();
    const store = new ProjectPrefsStore(path.join(dir, "prefs.json"));
    await store.init();

    store.save({
      projectId: "prj_ade",
      projectName: "ade",
      rootPath: "/tmp/ade",
      execution: {
        gatePolicy: "full_auto",
        autoGuardPermissions: false,
        autoCreateWorktree: true,
      },
      memory: { hindsightUrl: "http://hs:1/mcp", hindsightBankUrl: "http://bank:2/mcp" },
      debate: { maxDebateRounds: 5 },
    });

    // Partial save: null clears the named overrides, omitted keys are preserved.
    const saved = store.save({
      projectId: "prj_ade",
      execution: { gatePolicy: null, autoCreateWorktree: false },
      memory: { hindsightBankUrl: null },
      debate: { specMode: "off" },
    });

    expect(saved.execution?.gatePolicy).toBeUndefined();
    expect(saved.execution?.autoGuardPermissions).toBe(false); // untouched, preserved
    expect(saved.execution?.autoCreateWorktree).toBe(false); // boolean always written
    expect(saved.memory?.hindsightUrl).toBe("http://hs:1/mcp"); // untouched
    expect(saved.memory?.hindsightBankUrl).toBeUndefined(); // cleared
    expect(saved.debate?.maxDebateRounds).toBe(5); // untouched
    expect(saved.debate?.specMode).toBe("off");
    await store.flush();
  });
});

describe("reconcileProjectTargetsAndPrimary", () => {
  it("reassigns primary when demoted to docs_only or removed", () => {
    const p1 = { projectId: "prj_1", projectName: "one", rootPath: "/one", isGit: true, targetRole: "docs_only" as const };
    const p2 = { projectId: "prj_2", projectName: "two", rootPath: "/two", isGit: true, targetRole: "full" as const };

    expect(reconcileProjectTargetsAndPrimary([p1, p2], "prj_1").primaryProjectId).toBe("prj_2");
    expect(reconcileProjectTargetsAndPrimary([p1], "prj_1").primaryProjectId).toBeUndefined();
  });
});

describe("AdeDebateEngine startRun with projectTargets", () => {
  it("creates a new workspace for each full project and saves docs prefs for the primary project", async () => {
    const dir = await makeTmpDir();
    const store = new AdeRunStore(path.join(dir, "runs.json"));
    const prefs = new ProjectPrefsStore(path.join(dir, "prefs.json"));
    await Promise.all([store.init(), prefs.init()]);

    const createWorkspace = vi.fn(async (opts: { title?: string; source: { kind: string; projectId?: string } }) => ({
      id: `wks_new_${opts.source.projectId}`,
      projectId: opts.source.projectId ?? null,
      directory: `/tmp/worktrees/${opts.source.projectId}`,
      name: opts.title ?? "new-ws",
      status: "idle",
      metadata: null,
    }));

    const fakePaseo = {
      workspaces: { create: createWorkspace, archive: vi.fn() },
      providers: {
        waitForReady: vi.fn(async () => ({ entries: [] })),
        snapshot: vi.fn(() => ({ entries: [] })),
        listModels: vi.fn(async () => ({ models: [] })),
      },
      agents: { create: vi.fn() },
    };

    const engine = new AdeDebateEngine({
      paseo: fakePaseo as never,
      store,
      settings: {
        read: async () => ({ status: "ready", revision: "1", values: adeSettingsSchema.parse({}) }),
      } as never,
      notifications: { show: vi.fn() } as never,
      projectPrefs: prefs,
    });

    const run = await engine.startRun({
      title: "Project-based run",
      goal: "Build a feature in a fresh workspace",
      targets: [],
      projectTargets: [
        { projectId: "prj_ade", projectName: "ade", rootPath: "/repo/ade", isGit: true, targetRole: "full" },
        { projectId: "prj_mem", projectName: "memory", rootPath: "/repo/memory", isGit: true, targetRole: "docs_only" },
      ],
      primaryProjectId: "prj_ade",
      knowledgePaths: ["/repo/memory"],
      referenceUrls: ["https://example.com/rfc"],
    });

    engine.dispose();
    await Promise.all([store.flush(), prefs.flush()]);

    expect(createWorkspace).toHaveBeenCalledTimes(1);
    expect(createWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        source: expect.objectContaining({
          kind: "worktree",
          projectId: "prj_ade",
          cwd: "/repo/ade",
          action: "branch-off",
        }),
      }),
    );
    expect(run.primaryWorkspaceId).toBe("wks_new_prj_ade");
    expect(run.targets).toHaveLength(2);
    expect(run.targets[0]?.workspaceId).toBe("wks_new_prj_ade");
    expect(run.targets[1]?.targetRole).toBe("docs_only");
    expect(run.targets[1]?.workspaceId).toBe("proj:prj_mem");

    const savedPref = prefs.get("prj_ade");
    expect(savedPref?.knowledgePaths).toEqual(["/repo/memory"]);
    expect(savedPref?.referenceUrls).toEqual(["https://example.com/rfc"]);
    expect(prefs.get("prj_mem")).toBeNull();
  });
});
