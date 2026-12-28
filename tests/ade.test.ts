import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AdeDebateEngine } from "../server/debate-engine";
import { readDocSafe, scanDocumentation } from "../server/docs-reader";
import { AdeRunStore } from "../server/store";
import type { AdeRun, WorkspaceTargetInput } from "../shared/contracts";
import { adeSettingsSchema } from "../shared/settings";
import { fakeCommands, fakeJobReply } from "./support/fake-job";

const sampleTargets: WorkspaceTargetInput[] = [
  {
    workspaceId: "wks_1",
    cwd: "/tmp/repo-a",
    name: "main",
    projectName: "repo-a",
    isGit: true,
  },
  {
    workspaceId: "wks_2",
    cwd: "/tmp/repo-b",
    name: "docs",
    projectName: "repo-b",
    isGit: false,
  },
];

describe("ADE server core", () => {
  it("scanDocumentation reads prioritized workspace and knowledge docs and enforces readDocSafe root", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "ade-docs-test-"));
    const wsDir = path.join(tmpDir, "ws");
    const kbDir = path.join(tmpDir, "kb");
    await mkdir(path.join(wsDir, "docs"), { recursive: true });
    await mkdir(kbDir, { recursive: true });

    await writeFile(path.join(wsDir, "AGENTS.md"), "# Agent Rules\nAlways test.", "utf8");
    await writeFile(path.join(wsDir, "docs", "spec.md"), "# Spec\nBuild feature X.", "utf8");
    await writeFile(path.join(kbDir, "architecture.md"), "# Central KB\nShared conventions.", "utf8");

    try {
      const res = await scanDocumentation({
        targets: [
          {
            workspaceId: "wks_test",
            cwd: wsDir,
            name: "main",
            projectName: "test-proj",
            isGit: false,
          },
        ],
        knowledgePaths: [kbDir],
        limits: { files: 10, charsPerFile: 5000, totalChars: 20000 },
      });

      expect(res.docs).toHaveLength(3);
      expect(res.docs[0]?.label).toContain("AGENTS.md");
      expect(res.contextBrief).toContain("Shared conventions");

      const safeRead = await readDocSafe(path.join(kbDir, "architecture.md"), [wsDir, kbDir]);
      expect(safeRead.content).toContain("Central KB");

      await expect(
        readDocSafe(path.join(tmpDir, "..", "outside.md"), [wsDir, kbDir]),
      ).rejects.toThrow(/Access denied/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("AdeRunStore persists runs, finds by agentId, and recovers interrupted runs on init", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "ade-store-test-"));
    const storePath = path.join(tmpDir, "ade-runs.json");

    const makeRun = (id: string, status: AdeRun["status"]): AdeRun => ({
      forum: { threads: [], posts: [] },
      id,
      title: `Run ${id}`,
      goal: "Test goal",
      status,
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
      targets: [sampleTargets[0]!],
      knowledgePaths: [],
      config: {
        proposerProvider: "auto",
        criticProvider: "auto",
        executorProvider: "auto",
        reviewerProvider: "auto",
      },
      debateWorkspaceId: sampleTargets[0]!.workspaceId,
      spec: null,
      docs: [],
      docsContextSummary: "",
      currentRound: 1,
      consensusReached: false,
      debateMessages: [
        {
          id: "m1",
          round: 1,
          role: "proposer",
          agentId: "agt_proposer_1",
          provider: "antigravity/gemini-4-hydrogen",
          title: "Round 1 — Proposer",
          status: "completed",
          summary: "Draft",
          fullText: "Draft",
          createdAt: "2026-12-18T00:00:00.000Z",
        },
      ],
      agreedPlanSummary: "",
      tasksPlan: [],
      executions: [],
      pendingGate: null,
      gateHistory: [],
      logs: [],
    });

    try {
      const store1 = new AdeRunStore(storePath);
      await store1.init();
      store1.upsert(makeRun("run_active", "debating"));
      store1.upsert(makeRun("run_gate", "awaiting_final_approval"));
      await store1.flush();

      expect(store1.findRunByAgentId("agt_proposer_1")?.id).toBe("run_active");

      // Continuous Mode: a restart no longer fails active runs; they keep their phase and are
      // marked interrupted so the engine can resume them.
      const store2 = new AdeRunStore(storePath);
      await store2.init();
      expect(store2.get("run_active")?.status).toBe("debating");
      expect(store2.get("run_active")?.interruptedAt).toBeTypeOf("string");
      expect(store2.get("run_gate")?.status).toBe("awaiting_final_approval");
      expect(store2.get("run_gate")?.interruptedAt).toBeTypeOf("string");
      expect(store2.listUnfinished().map((r) => r.id).sort()).toEqual(["run_active", "run_gate"]);

      // Putting a finished run away survives a restart and does not change when it ended.
      const ended = store2.upsert(makeRun("run_done", "completed"));
      expect(store2.setPutAway("run_done", true).updatedAt).toBe(ended.updatedAt);
      expect(() => store2.setPutAway("run_active", true)).toThrow("đã xong");
      expect(() => store2.setPutAway("run_none", true)).toThrow("Không tìm thấy");
      await store2.flush();
      const store3 = new AdeRunStore(storePath);
      await store3.init();
      const summaryOf = (id: string) => store3.listSummaries().find((r) => r.id === id);
      expect(summaryOf("run_done")?.archivedAt).toBeTypeOf("string");
      store3.setPutAway("run_done", false);
      expect(summaryOf("run_done")).not.toHaveProperty("archivedAt");
      await store3.flush();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("AdeRunStore names the wrong field of a run it cannot load", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "ade-store-invalid-"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await mkdir(path.join(tmpDir, "ade-runs"));
      await writeFile(path.join(tmpDir, "ade-runs", "ade-bad.json"), JSON.stringify({ id: "ade-bad", status: "nowhere" }), "utf8");
      const store = new AdeRunStore(path.join(tmpDir, "ade-runs.json"));
      await store.init();
      expect(store.get("ade-bad")).toBeNull();
      expect(error).toHaveBeenCalledWith(expect.stringMatching(/invalid run ade-bad: .*status/));
    } finally {
      error.mockRestore();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("AdeDebateEngine runs a job from start to accepted result without asking", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "ade-engine-auto-"));
    const wsDir = path.join(tmpDir, "ws");
    await mkdir(wsDir, { recursive: true });
    await writeFile(path.join(wsDir, "README.md"), "# Demo\nSample project.", "utf8");

    const store = new AdeRunStore(path.join(tmpDir, "runs.json"));
    await store.init();

    const reply = fakeJobReply({});
    const makeFakeAgent = (roleTitle: string) => ({
      id: `agt_${roleTitle}_${Math.random().toString(36).slice(2, 6)}`,
      async run(prompt: string) {
        return { status: "idle" as const, final: null, error: null, lastMessage: await reply(roleTitle, prompt) };
      },
      async waitForFinish() {
        return { status: "idle" as const, final: null, error: null, lastMessage: "Done" };
      },
      subscribe() {
        return () => {};
      },
      async refresh() {
        return null;
      },
      timeline: {
        async refetch() {
          return { entries: [] };
        },
      },
    });

    const fakePaseo = {
      providers: {
        async waitForReady() {
          return {
            entries: [
              {
                provider: "antigravity",
                enabled: true,
                status: "ready",
                label: "Antigravity",
                models: [
                  { provider: "antigravity", id: "gemini-4-hydrogen", label: "Gemini 4", isDefault: true },
                ],
                modes: [{ id: "plan", label: "Plan" }, { id: "accept-edits", label: "Accept edits" }],
              },
            ],
          };
        },
        async snapshot() {
          return { entries: [] };
        },
        async listModels() {
          return { models: [] };
        },
      },
      workspaces: {
        ref(id: string) {
          return {
            id,
            directory: wsDir,
            agents: {
              async create(opts: { title?: string }) {
                return makeFakeAgent(opts.title ?? "agent");
              },
            },
          };
        },
      },
    };

    const settings = {
      async read() {
        return {
          status: "ready" as const,
          revision: "1",
          values: adeSettingsSchema.parse({ }),
        };
      },
      subscribe() {
        return () => {};
      },
    };

    const notifications = {
      async send() {
        return { status: "sent" as const };
      },
    };

    const engine = new AdeDebateEngine({
      job: fakeCommands(),
      paseo: fakePaseo as never,
      store,
      settings,
      notifications: notifications as never,
    });

    try {
      const started = await engine.startRun({
        title: "Automatic run",
        goal: "Nothing to decide",
        targets: [
          {
            workspaceId: "wks_fake",
            cwd: wsDir,
            name: "main",
            projectName: "demo",
            isGit: false,
          },
        ],
        knowledgePaths: [],
      });

      const finished = await new Promise<AdeRun>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for engine")), 3000);
        const unsub = store.subscribe((ev) => {
          if (ev.type === "run_updated" && ev.run.id === started.id && ev.run.status === "completed") {
            clearTimeout(timer);
            unsub();
            resolve(ev.run);
          }
        });
        const cur = store.get(started.id);
        if (cur?.status === "completed") {
          clearTimeout(timer);
          unsub();
          resolve(cur);
        }
      });

      expect(finished.status).toBe("completed");
      expect(finished.gateHistory).toHaveLength(1);
      expect(finished.gateHistory[0]).toMatchObject({ kind: "final", decision: "auto_approved" });
      expect(finished.executions[0]?.status).toBe("completed");
    } finally {
      engine.dispose();
      await store.flush();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
