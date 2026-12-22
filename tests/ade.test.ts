import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AdeDebateEngine } from "../server/debate-engine";
import {
  parseCritiqueOutput,
  parseProposalOutput,
  parseReviewOutput,
} from "../server/debate-parser";
import { readDocSafe, scanDocumentation } from "../server/docs-reader";
import { AdeRunStore } from "../server/store";
import type { AdeRun, WorkspaceTargetInput } from "../shared/contracts";
import { adeSettingsSchema } from "../shared/settings";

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
  it("parseProposalOutput extracts tagged JSON and normalizes target worktrees", () => {
    const raw = `
Here is the proposal.
<ade_proposal>
{
  "summary": "Split work across repo-a and repo-b",
  "tasks": [
    {
      "id": "impl_api",
      "title": "Add API endpoint",
      "description": "Implement /status endpoint",
      "targetCwd": "/tmp/repo-a",
      "useWorktree": true,
      "branchName": "ade/api-status",
      "acceptanceCriteria": ["Unit tests pass"],
      "dependsOn": []
    },
    {
      "id": "update_docs",
      "title": "Update docs",
      "description": "Document /status",
      "targetCwd": "/tmp/repo-b",
      "useWorktree": true,
      "acceptanceCriteria": ["Markdown updated"],
      "dependsOn": ["impl_api"]
    }
  ]
}
</ade_proposal>
`;

    const parsed = parseProposalOutput(raw, sampleTargets, true, "run1");
    expect(parsed.summary).toBe("Split work across repo-a and repo-b");
    expect(parsed.tasks).toHaveLength(2);
    expect(parsed.tasks[0]?.useWorktree).toBe(true);
    expect(parsed.tasks[0]?.branchName).toBe("ade/api-status");
    // repo-b is non-git, so useWorktree must be coerced to false
    expect(parsed.tasks[1]?.useWorktree).toBe(false);
    expect(parsed.tasks[1]?.dependsOn).toEqual(["impl_api"]);
  });

  it("parseCritiqueOutput handles CONCERNS and CONSENSUS verdicts", () => {
    const concerns = parseCritiqueOutput(
      '<ade_critic>{"verdict":"CONCERNS","summary":"Missing auth check","concerns":["No token validation"],"suggestions":["Add middleware"]}</ade_critic>',
    );
    expect(concerns.verdict).toBe("CONCERNS");
    expect(concerns.concerns).toEqual(["No token validation"]);

    const consensus = parseCritiqueOutput(
      '```json\n{"verdict":"CONSENSUS","summary":"All criteria covered","concerns":[],"suggestions":[]}\n```',
    );
    expect(consensus.verdict).toBe("CONSENSUS");
  });

  it("parseReviewOutput parses APPROVED and CHANGES_REQUESTED", () => {
    const approved = parseReviewOutput(
      '<ade_review>{"verdict":"APPROVED","summary":"Clean diff and tests pass","issues":[]}</ade_review>',
    );
    expect(approved.verdict).toBe("APPROVED");

    const changes = parseReviewOutput(
      '<ade_review>{"verdict":"CHANGES_REQUESTED","summary":"Fails lint","issues":["Unused import"]}</ade_review>',
    );
    expect(changes.verdict).toBe("CHANGES_REQUESTED");
    expect(changes.issues).toEqual(["Unused import"]);
  });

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
        referenceUrls: [],
        maxFiles: 10,
        maxCharsPerFile: 5000,
        totalMaxChars: 20000,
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
      referenceUrls: [],
      config: {
        maxDebateRounds: 3,
        maxReviewCycles: 2,
        requirePlanApproval: true,
        requireFinalApproval: true,
        approvalTimeoutMinutes: 5,
        onPlanTimeout: "auto_approve",
        onFinalTimeout: "auto_approve",
        autoCreateWorktree: true,
        proposerProvider: "auto",
        criticProvider: "auto",
        synthesizerProvider: "auto",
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
      store1.upsert(makeRun("run_gate", "awaiting_plan_approval"));
      await store1.flush();

      expect(store1.findRunByAgentId("agt_proposer_1")?.id).toBe("run_active");

      // The spec-gate formalizer resolves its run through run.specGate.agentId.
      store1.mutate("run_gate", (r) => {
        r.specGate = { status: "running", agentId: "agt_formalizer", attempts: 1 };
      });
      expect(store1.findRunByAgentId("agt_formalizer")?.id).toBe("run_gate");

      // Continuous Mode: a restart no longer fails active runs; they keep their phase and are
      // marked interrupted so the engine can resume them.
      const store2 = new AdeRunStore(storePath);
      await store2.init();
      expect(store2.get("run_active")?.status).toBe("debating");
      expect(store2.get("run_active")?.interruptedAt).toBeTypeOf("string");
      expect(store2.get("run_gate")?.status).toBe("awaiting_plan_approval");
      expect(store2.get("run_gate")?.interruptedAt).toBeTypeOf("string");
      expect(store2.listUnfinished().map((r) => r.id).sort()).toEqual(["run_active", "run_gate"]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("AdeDebateEngine auto-approves Gate 1 and Gate 2 after no-reply timeout and completes execution", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "ade-engine-timeout-"));
    const wsDir = path.join(tmpDir, "ws");
    await mkdir(wsDir, { recursive: true });
    await writeFile(path.join(wsDir, "README.md"), "# Demo\nSample project.", "utf8");

    const store = new AdeRunStore(path.join(tmpDir, "runs.json"));
    await store.init();

    const makeFakeAgent = (roleTitle: string) => ({
      id: `agt_${roleTitle}_${Math.random().toString(36).slice(2, 6)}`,
      async run() {
        if (roleTitle.includes("Proposer")) {
          return {
            status: "idle" as const,
            final: null,
            error: null,
            lastMessage: `<ade_proposal>{"summary":"Plan OK","tasks":[{"id":"t1","title":"Run step","description":"Do work","targetCwd":${JSON.stringify(wsDir)},"useWorktree":false,"acceptanceCriteria":["Done"],"dependsOn":[]}]}</ade_proposal>`,
          };
        }
        if (roleTitle.includes("Critic")) {
          return {
            status: "idle" as const,
            final: null,
            error: null,
            lastMessage: `<ade_critic>{"verdict":"CONSENSUS","summary":"Agreed","concerns":[],"suggestions":[]}</ade_critic>`,
          };
        }
        return {
          status: "idle" as const,
          final: null,
          error: null,
          lastMessage: "Task executed cleanly.",
        };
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
          values: adeSettingsSchema.parse({ memoryEnabled: false }),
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
      paseo: fakePaseo as never,
      store,
      settings,
      notifications: notifications as never,
      resolveTimeoutMs: () => 40, // 40ms simulates 5m timeout
    });

    try {
      const started = await engine.startRun({
        title: "Timeout Auto Exec Test",
        goal: "Test semi-auto timeout",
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
        referenceUrls: [],
        configOverrides: {
          maxDebateRounds: 2,
          maxReviewCycles: 0,
          requirePlanApproval: true,
          requireFinalApproval: true,
          approvalTimeoutMinutes: 5,
          onPlanTimeout: "auto_approve",
          onFinalTimeout: "auto_approve",
        },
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
      expect(finished.gateHistory).toHaveLength(2);
      expect(finished.gateHistory[0]?.kind).toBe("plan");
      expect(finished.gateHistory[0]?.decision).toBe("auto_approved");
      expect(finished.gateHistory[1]?.kind).toBe("final");
      expect(finished.gateHistory[1]?.decision).toBe("auto_approved");
      expect(finished.executions[0]?.status).toBe("completed");
    } finally {
      engine.dispose();
      await store.flush();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
