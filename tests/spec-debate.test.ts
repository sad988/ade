import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdeDebateEngine } from "../server/debate-engine";
import {
  buildCriticPrompt,
  buildExecutorPrompt,
  buildProposerInitialPrompt,
  buildProposerRevisionPrompt,
  buildReviewerPrompt,
  buildSynthesizerPrompt,
  MAX_PROMPT_SPEC_CHARS,
  MAX_SPEC_MARKDOWN_CHARS,
  normalizeTaskList,
  parseProposalOutput,
} from "../server/debate-parser";
import { scanDocumentation } from "../server/docs-reader";
import { AdeRunStore } from "../server/store";
import type { AdeRun, WorkspaceTargetInput } from "../shared/contracts";
import { adeSettingsSchema, type AdeSettings } from "../shared/settings";

const tmpDirs: string[] = [];

async function makeTmpDir(prefix = "ade-spec-debate-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function makeSettingsPlugin(overrides: Partial<AdeSettings> = {}) {
  const values = adeSettingsSchema.parse({ memoryEnabled: false, ...overrides });
  return {
    async read() {
      return {
        status: "ready" as const,
        revision: "1",
        values,
      };
    },
    subscribe() {
      return () => {};
    },
  };
}

interface CapturedPrompt {
  roleTitle: string;
  prompt: string;
}

function makeFakePaseo(options: {
  wsDir: string;
  capturedPrompts: CapturedPrompt[];
  onRun: (roleTitle: string, prompt: string, turnCount: number) => string;
}) {
  return {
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
                {
                  provider: "antigravity",
                  id: "gemini-4-hydrogen",
                  label: "Gemini 4",
                  isDefault: true,
                },
              ],
              modes: [
                { id: "plan", label: "Plan" },
                { id: "accept-edits", label: "Accept Edits", isUnattended: true },
              ],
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
          directory: options.wsDir,
          agents: {
            async create(opts: { title?: string }) {
              const roleTitle = opts.title ?? "agent";
              let turnCount = 0;
              return {
                id: `agt_${Math.random().toString(36).slice(2, 8)}`,
                async run(prompt: string) {
                  turnCount += 1;
                  options.capturedPrompts.push({ roleTitle, prompt });
                  const lastMessage = options.onRun(roleTitle, prompt, turnCount);
                  return {
                    status: "idle" as const,
                    final: null,
                    error: null,
                    lastMessage,
                  };
                },
                async waitForFinish() {
                  return { status: "idle" as const, final: null, error: null, lastMessage: "" };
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
              };
            },
          },
        };
      },
    },
  };
}

async function waitForTerminalRun(store: AdeRunStore, runId: string): Promise<AdeRun> {
  const existing = store.get(runId);
  if (
    existing &&
    (existing.status === "completed" || existing.status === "failed" || existing.status === "canceled")
  ) {
    return existing;
  }
  return new Promise<AdeRun>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for run ${runId}`)), 4000);
    const unsub = store.subscribe((ev) => {
      if (
        ev.type === "run_updated" &&
        ev.run.id === runId &&
        (ev.run.status === "completed" || ev.run.status === "failed" || ev.run.status === "canceled")
      ) {
        clearTimeout(timer);
        unsub();
        resolve(ev.run);
      }
    });
  });
}

const sampleTargets: WorkspaceTargetInput[] = [
  {
    workspaceId: "wks_docs",
    cwd: "/tmp/docs-repo",
    name: "docs",
    projectName: "docs-repo",
    isGit: false,
    targetRole: "docs_only",
  },
  {
    workspaceId: "wks_app",
    cwd: "/tmp/app-repo",
    name: "main",
    projectName: "app-repo",
    isGit: true,
    targetRole: "full",
  },
];

describe("debate-parser optional SpecDocument & traceability", () => {
  it("parses optional spec:{title,markdown} and specTitle/specMarkdown, and parses legacy outputs without spec", () => {
    const withSpecObj = parseProposalOutput(
      `<ade_proposal>
      {
        "summary": "Add health check",
        "spec": {
          "title": "Health Endpoint Spec",
          "markdown": "## Goal\\nAdd /health\\n## Requirement IDs\\n- REQ-1: Return 200 OK\\n- REQ-2: Include uptime"
        },
        "tasks": [
          {
            "id": "task-1",
            "title": "Implement REQ-1 endpoint",
            "description": "Add handler satisfying REQ-1 and REQ-2",
            "targetCwd": "/tmp/app-repo",
            "acceptanceCriteria": ["Returns HTTP 200"]
          }
        ]
      }
      </ade_proposal>`,
      sampleTargets,
      true,
      "r1",
    );

    expect(withSpecObj.spec).toEqual({
      title: "Health Endpoint Spec",
      markdown: "## Goal\nAdd /health\n## Requirement IDs\n- REQ-1: Return 200 OK\n- REQ-2: Include uptime",
    });
    expect(withSpecObj.tasks[0]?.acceptanceCriteria).toEqual([
      "Returns HTTP 200",
      "Traces to spec requirements: REQ-1, REQ-2.",
    ]);

    const withFlatSpec = parseProposalOutput(
      `<ade_plan>
      {
        "summary": "Synthesized plan",
        "specTitle": "Flat Spec",
        "specMarkdown": "## Requirement IDs\\n- FR-10: Export CSV",
        "tasks": [
          {
            "id": "t1",
            "title": "CSV exporter",
            "description": "Build exporter",
            "targetCwd": "/tmp/app-repo",
            "requirementIds": ["FR-10"],
            "acceptanceCriteria": ["FR-10 passes unit test"]
          }
        ]
      }
      </ade_plan>`,
      sampleTargets,
      false,
      "r2",
    );

    expect(withFlatSpec.spec).toEqual({
      title: "Flat Spec",
      markdown: "## Requirement IDs\n- FR-10: Export CSV",
    });
    // Already references FR-10, so no duplicate traceability line added
    expect(withFlatSpec.tasks[0]?.acceptanceCriteria).toEqual(["FR-10 passes unit test"]);

    const legacy = parseProposalOutput(
      `<ade_proposal>{"summary":"Legacy plan","tasks":[{"id":"t1","title":"Do thing","description":"No spec","targetCwd":"/tmp/app-repo","acceptanceCriteria":["Done"]}]}</ade_proposal>`,
      sampleTargets,
      false,
      "r3",
    );
    expect(legacy.summary).toBe("Legacy plan");
    expect(legacy.spec).toBeNull();
    expect(legacy.tasks).toHaveLength(1);
    expect(legacy.tasks[0]?.acceptanceCriteria).toEqual(["Done"]);
  });

  it("caps oversized spec markdown and skips spec when specMode is off", () => {
    const hugeMarkdown = `## Goal\n${"x".repeat(MAX_SPEC_MARKDOWN_CHARS + 5000)}`;
    const parsed = parseProposalOutput(
      `<ade_proposal>{"summary":"Huge spec","spec":{"title":"Huge","markdown":${JSON.stringify(hugeMarkdown)}},"tasks":[]}</ade_proposal>`,
      sampleTargets,
      false,
      "r4",
    );
    expect(parsed.spec).not.toBeNull();
    expect(parsed.spec!.markdown.length).toBeLessThanOrEqual(MAX_SPEC_MARKDOWN_CHARS);
    expect(parsed.spec!.markdown).toContain("...[truncated]");

    const offMode = parseProposalOutput(
      `<ade_proposal>{"summary":"Off mode","spec":{"title":"Ignored","markdown":"## Goal\\nShould be ignored"},"tasks":[]}</ade_proposal>`,
      sampleTargets,
      false,
      "r5",
      { specMode: "off" },
    );
    expect(offMode.spec).toBeNull();
  });

  it("excludes docs_only targets, falls back to first execution-eligible target, and emits warnings", () => {
    const warnings: string[] = [];
    const parsed = parseProposalOutput(
      `<ade_proposal>{
        "summary": "Mixed targets",
        "tasks": [
          {
            "id": "t-docs",
            "title": "Docs target task",
            "description": "Should fall back",
            "targetCwd": "/tmp/docs-repo",
            "targetWorkspaceId": "wks_docs",
            "acceptanceCriteria": ["OK"]
          },
          {
            "id": "t-unknown",
            "title": "Unknown target task",
            "description": "Unmatchable path",
            "targetCwd": "/tmp/nonexistent",
            "acceptanceCriteria": ["OK"]
          }
        ]
      }</ade_proposal>`,
      sampleTargets,
      true,
      "r6",
      { onWarning: (msg) => warnings.push(msg) },
    );

    expect(parsed.tasks[0]?.targetWorkspaceId).toBe("wks_app");
    expect(parsed.tasks[0]?.targetCwd).toBe("/tmp/app-repo");
    expect(parsed.tasks[1]?.targetWorkspaceId).toBe("wks_app");
    expect(parsed.tasks[1]?.targetCwd).toBe("/tmp/app-repo");
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("docs_only");
    expect(warnings[1]).toContain("could not match");
    expect(parsed.warnings).toEqual(warnings);

    expect(() =>
      normalizeTaskList([], [sampleTargets[0]!], false, "r-only-docs"),
    ).toThrow(/execution-eligible/i);
  });
});

describe("debate-parser prompt builders (embedded vs off, specSeed, caps)", () => {
  it("builds spec-driven proposer, critic, and synthesizer prompts in embedded mode and keeps legacy prompts in off mode", () => {
    const embeddedProposer = buildProposerInitialPrompt({
      goal: "Build feature",
      contextBrief: "## Target Workspaces\n- app",
      autoCreateWorktree: true,
      specMode: "embedded",
      specSeed: { title: "Seed v1", markdown: "## Goal\nExisting seed\n- REQ-1: Keep API stable" },
    });
    expect(embeddedProposer).toContain("Initial Spec Seed (Seed v1)");
    expect(embeddedProposer).toContain("REQ-1: Keep API stable");
    for (const section of [
      "Goal",
      "Scope",
      "Non-Goals",
      "Constraints",
      "Architecture Notes",
      "Requirement IDs",
      "Acceptance Criteria",
    ]) {
      expect(embeddedProposer).toContain(section);
    }
    expect(embeddedProposer).toContain("traceable to spec requirement IDs");

    const offProposer = buildProposerInitialPrompt({
      goal: "Build feature",
      contextBrief: "## Target Workspaces\n- app",
      autoCreateWorktree: true,
      specMode: "off",
      specSeed: { title: "Seed v1", markdown: "Should not appear" },
    });
    expect(offProposer).not.toContain("Initial Spec Seed");
    expect(offProposer).not.toContain("Should not appear");
    expect(offProposer).not.toContain("Non-Goals");
    expect(offProposer).not.toContain('"spec":');

    const embeddedRevision = buildProposerRevisionPrompt({
      round: 2,
      criticFeedback: "Missing REQ-2",
      specMode: "embedded",
    });
    expect(embeddedRevision).toContain("revised `spec`");
    expect(embeddedRevision).toContain("traceable `tasks`");

    const offRevision = buildProposerRevisionPrompt({
      round: 2,
      criticFeedback: "Missing check",
      specMode: "off",
    });
    expect(offRevision).not.toContain("revised `spec`");

    const embeddedCritic = buildCriticPrompt({
      round: 1,
      maxRounds: 3,
      goal: "Build feature",
      proposalText: "proposal",
      specMode: "embedded",
    });
    expect(embeddedCritic).toContain("spec completeness and ambiguity");
    expect(embeddedCritic).toContain("task-to-spec traceability");
    expect(embeddedCritic).toContain("Non-Goals");

    const offCritic = buildCriticPrompt({
      round: 1,
      maxRounds: 3,
      goal: "Build feature",
      proposalText: "proposal",
      specMode: "off",
    });
    expect(offCritic).not.toContain("spec completeness and ambiguity");
    expect(offCritic).not.toContain("task-to-spec traceability");

    const embeddedSynth = buildSynthesizerPrompt({
      goal: "Build feature",
      debateTranscript: "transcript",
      specMode: "embedded",
    });
    expect(embeddedSynth).toContain("`spec`");
    expect(embeddedSynth).toContain("traceable to spec requirement IDs");

    const offSynth = buildSynthesizerPrompt({
      goal: "Build feature",
      debateTranscript: "transcript",
      specMode: "off",
    });
    expect(offSynth).not.toContain("`spec`");
  });

  it("includes capped Specification section and requirement verification in executor and reviewer prompts", () => {
    const longSpec = `## Requirement IDs\n- REQ-1: Verify output\n${"a".repeat(MAX_PROMPT_SPEC_CHARS + 2000)}`;

    const execPrompt = buildExecutorPrompt({
      goal: "Build feature",
      agreedPlanSummary: "Plan summary",
      taskTitle: "Task 1",
      taskDescription: "Implement REQ-1",
      acceptanceCriteria: ["REQ-1: output verified"],
      contextBrief: "## Docs",
      dependencyOutputs: [],
      spec: { title: "Core Spec", markdown: longSpec },
    });
    expect(execPrompt).toContain("## Specification (Core Spec)");
    expect(execPrompt).toContain("...[truncated]");
    expect(execPrompt).toContain("Specification requirements");
    const specMatch = execPrompt.match(/## Specification \(Core Spec\)\n([\s\S]*?)\n\n## Your Assigned Task/);
    expect(specMatch?.[1]?.length).toBeLessThanOrEqual(MAX_PROMPT_SPEC_CHARS);

    const reviewPrompt = buildReviewerPrompt({
      goal: "Build feature",
      taskTitle: "Task 1",
      taskDescription: "Implement REQ-1",
      acceptanceCriteria: ["REQ-1: output verified"],
      executorOutput: "Implemented REQ-1",
      diffStat: "1 file changed",
      spec: { title: "Core Spec", markdown: longSpec },
      maxSpecChars: 500,
    });
    expect(reviewPrompt).toContain("## Specification (Core Spec)");
    expect(reviewPrompt).toContain("...[truncated]");
    expect(reviewPrompt).toContain("Specification requirements");
    const revSpecMatch = reviewPrompt.match(/## Specification \(Core Spec\)\n([\s\S]*?)\n+## Task:/);
    expect(revSpecMatch?.[1]?.length).toBeLessThanOrEqual(500);

    const execNoSpec = buildExecutorPrompt({
      goal: "Build feature",
      agreedPlanSummary: "Plan summary",
      taskTitle: "Task 1",
      taskDescription: "Do work",
      acceptanceCriteria: ["Done"],
      contextBrief: "## Docs",
      dependencyOutputs: [],
      spec: null,
    });
    expect(execNoSpec).not.toContain("## Specification");

    const reviewNoSpec = buildReviewerPrompt({
      goal: "Build feature",
      taskTitle: "Task 1",
      taskDescription: "Do work",
      acceptanceCriteria: ["Done"],
      executorOutput: "Done",
      diffStat: "",
      spec: null,
    });
    expect(reviewNoSpec).not.toContain("## Specification");
  });
});

describe("AdeDebateEngine spec-driven debate loop end to end", () => {
  it("persists run.spec on consensus, includes spec in plan-gate/executor/reviewer/hindsight, and excludes docs_only targets from tasks", async () => {
    const tmpDir = await makeTmpDir();
    const docsDir = path.join(tmpDir, "docs-only");
    const appDir = path.join(tmpDir, "app-full");
    await mkdir(docsDir, { recursive: true });
    await mkdir(appDir, { recursive: true });
    await writeFile(path.join(docsDir, "ARCHITECTURE.md"), "# Shared Architecture\nReference only.", "utf8");
    await writeFile(path.join(appDir, "README.md"), "# App\nMain codebase.", "utf8");

    const retainedPayloads: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (body.method === "tools/call") {
          const params = body.params as { name?: string; arguments?: Record<string, unknown> };
          if (params?.name === "retain") {
            retainedPayloads.push(params.arguments ?? {});
            return new Response(
              JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "ok" }] } }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (params?.name === "recall") {
            return new Response(
              JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "prior memory" }] } }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
        }
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: {} } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    );

    const store = new AdeRunStore(path.join(tmpDir, "runs.json"));
    await store.init();
    const capturedPrompts: CapturedPrompt[] = [];

    const engine = new AdeDebateEngine({
      paseo: makeFakePaseo({
        wsDir: appDir,
        capturedPrompts,
        onRun: (roleTitle) => {
          if (roleTitle.includes("Proposer")) {
            return `<ade_proposal>${JSON.stringify({
              summary: "Spec-backed implementation plan",
              spec: {
                title: "Service Spec",
                markdown: "## Goal\nImplement ping\n## Scope\nApp service\n## Non-Goals\nUI\n## Constraints\nNo breaking changes\n## Architecture Notes\nREST handler\n## Requirement IDs\n- REQ-1: Add /ping handler\n## Acceptance Criteria\n- Returns pong",
              },
              tasks: [
                {
                  id: "t1",
                  title: "Add ping handler",
                  description: "Implement REQ-1 in app-full",
                  targetCwd: docsDir, // intentionally target docs_only to test fallback + warning
                  targetWorkspaceId: "wks_docs",
                  useWorktree: false,
                  acceptanceCriteria: ["Responds with pong"],
                  dependsOn: [],
                },
              ],
            })}</ade_proposal>`;
          }
          if (roleTitle.includes("Critic")) {
            return `<ade_critic>{"verdict":"CONSENSUS","summary":"Spec and tasks complete","concerns":[],"suggestions":[]}</ade_critic>`;
          }
          if (roleTitle.includes("Review")) {
            return `<ade_review>{"verdict":"APPROVED","summary":"Verified against REQ-1","issues":[]}</ade_review>`;
          }
          return "Implemented REQ-1 cleanly.";
        },
      }) as never,
      store,
      settings: makeSettingsPlugin({
        memoryEnabled: true,
        hindsightEnabled: true,
        hindsightUrl: "http://localhost:8888/mcp/memory/",
        graphifyEnabled: false,
      }),
      notifications: { async send() { return { status: "sent" as const }; } } as never,
      resolveTimeoutMs: () => 25,
    });

    try {
      const scanRes = await scanDocumentation({
        targets: [
          { workspaceId: "wks_docs", cwd: docsDir, name: "docs", projectName: "docs-repo", isGit: false, targetRole: "docs_only" },
          { workspaceId: "wks_app", cwd: appDir, name: "main", projectName: "app-repo", isGit: false, targetRole: "full" },
        ],
        knowledgePaths: [],
        referenceUrls: [],
        maxFiles: 10,
        maxCharsPerFile: 4000,
        totalMaxChars: 20000,
      });
      expect(scanRes.docs.some((d) => d.workspaceId === "wks_docs")).toBe(true);
      expect(scanRes.contextBrief).toContain("Reference only.");

      const started = await engine.startRun({
        title: "Spec Consensus Run",
        goal: "Implement ping endpoint",
        targets: [
          { workspaceId: "wks_docs", cwd: docsDir, name: "docs", projectName: "docs-repo", isGit: false, targetRole: "docs_only" },
          { workspaceId: "wks_app", cwd: appDir, name: "main", projectName: "app-repo", isGit: false, targetRole: "full" },
        ],
        knowledgePaths: [],
        referenceUrls: [],
        configOverrides: {
          maxDebateRounds: 2,
          maxReviewCycles: 1,
          requirePlanApproval: true,
          requireFinalApproval: false,
          approvalTimeoutMinutes: 1,
          onPlanTimeout: "auto_approve",
          specMode: "embedded",
        },
      });

      const finished = await waitForTerminalRun(store, started.id);

      expect(finished.status).toBe("completed");
      expect(finished.spec).not.toBeNull();
      expect(finished.spec?.title).toBe("Service Spec");
      expect(finished.spec?.status).toBe("ready");
      expect(finished.spec?.source).toBe("generated");
      expect(finished.spec?.version).toBe(1);
      expect(finished.spec?.markdown).toContain("REQ-1: Add /ping handler");

      // docs_only was excluded from task execution and logged warning
      expect(finished.tasksPlan[0]?.targetWorkspaceId).toBe("wks_app");
      expect(finished.tasksPlan[0]?.targetCwd).toBe(appDir);
      expect(finished.tasksPlan[0]?.acceptanceCriteria.some((c) => c.includes("REQ-1"))).toBe(true);
      expect(finished.executions[0]?.sourceWorkspaceId).toBe("wks_app");
      expect(finished.logs.some((l) => l.level === "warn" && l.message.includes("docs_only"))).toBe(true);

      // Plan gate summary includes spec title & markdown
      const planGate = finished.gateHistory.find((g) => g.kind === "plan");
      expect(planGate?.summary).toContain("## Specification: Service Spec");
      expect(planGate?.summary).toContain("REQ-1: Add /ping handler");

      // Executor & Reviewer prompts include spec section
      const execPrompt = capturedPrompts.find((p) => p.roleTitle.includes("Exec"))?.prompt ?? "";
      expect(execPrompt).toContain("## Specification (Service Spec)");
      expect(execPrompt).toContain("REQ-1: Add /ping handler");

      const revPrompt = capturedPrompts.find((p) => p.roleTitle.includes("Review"))?.prompt ?? "";
      expect(revPrompt).toContain("## Specification (Service Spec)");
      expect(revPrompt).toContain("REQ-1: Add /ping handler");

      // Hindsight retain includes spec summary (runs right after status transitions to completed)
      await vi.waitFor(() => {
        expect(retainedPayloads).toHaveLength(1);
      });
      expect(String(retainedPayloads[0]?.content ?? "")).toContain("Spec: Service Spec");
      expect(String(retainedPayloads[0]?.content ?? "")).toContain("REQ-1: Add /ping handler");
    } finally {
      engine.dispose();
      await store.flush();
    }
  });

  it("includes non-empty specSeed in initial proposer prompt and updates run.spec via synthesizer revision", async () => {
    const tmpDir = await makeTmpDir();
    const appDir = path.join(tmpDir, "app");
    await mkdir(appDir, { recursive: true });
    await writeFile(path.join(appDir, "README.md"), "# App", "utf8");

    const store = new AdeRunStore(path.join(tmpDir, "runs.json"));
    await store.init();
    const capturedPrompts: CapturedPrompt[] = [];

    const engine = new AdeDebateEngine({
      paseo: makeFakePaseo({
        wsDir: appDir,
        capturedPrompts,
        onRun: (roleTitle) => {
          if (roleTitle.includes("Proposer")) {
            return `<ade_proposal>{"summary":"Draft","tasks":[{"id":"t1","title":"Step","description":"Work","targetCwd":${JSON.stringify(appDir)},"acceptanceCriteria":["OK"],"dependsOn":[]}]}</ade_proposal>`;
          }
          if (roleTitle.includes("Critic")) {
            return `<ade_critic>{"verdict":"CONCERNS","summary":"Needs synthesis","concerns":["Incomplete spec"],"suggestions":["Add REQ-2"]}</ade_critic>`;
          }
          if (roleTitle.includes("Synthesizer")) {
            return `<ade_plan>${JSON.stringify({
              summary: "Synthesized spec plan",
              spec: {
                title: "Revised Seed Spec",
                markdown: "## Goal\nUpdated from seed\n## Requirement IDs\n- REQ-1: Seed req\n- REQ-2: Added req",
              },
              tasks: [
                {
                  id: "t1",
                  title: "Execute REQ-1 and REQ-2",
                  description: "Implement both",
                  targetCwd: appDir,
                  acceptanceCriteria: ["REQ-1 and REQ-2 pass"],
                  dependsOn: [],
                },
              ],
            })}</ade_plan>`;
          }
          return "Done";
        },
      }) as never,
      store,
      settings: makeSettingsPlugin(),
      notifications: { async send() { return { status: "sent" as const }; } } as never,
    });

    try {
      const started = await engine.startRun({
        title: "Rerun Seeded Spec",
        goal: "Refine seeded spec",
        targets: [
          { workspaceId: "wks_app", cwd: appDir, name: "main", projectName: "app", isGit: false, targetRole: "full" },
        ],
        knowledgePaths: [],
        referenceUrls: [],
        sourceRunId: "ade_prev_1",
        specSeed: {
          title: "Seeded Spec",
          markdown: "## Goal\nInitial user spec seed\n- REQ-1: Keep compatibility",
        },
        configOverrides: {
          maxDebateRounds: 1,
          maxReviewCycles: 0,
          requirePlanApproval: false,
          requireFinalApproval: false,
          specMode: "embedded",
        },
      });

      const finished = await waitForTerminalRun(store, started.id);
      expect(finished.status).toBe("completed");
      expect(finished.consensusReached).toBe(false);

      const proposerPrompt = capturedPrompts.find((p) => p.roleTitle.includes("Proposer"))?.prompt ?? "";
      expect(proposerPrompt).toContain("## Initial Spec Seed (Seeded Spec)");
      expect(proposerPrompt).toContain("REQ-1: Keep compatibility");

      expect(finished.spec?.title).toBe("Revised Seed Spec");
      expect(finished.spec?.status).toBe("ready");
      expect(finished.spec?.source).toBe("revised");
      expect(finished.spec?.version).toBe(2);
    } finally {
      engine.dispose();
      await store.flush();
    }
  });

  it("keeps run.spec null for legacy outputs without spec and preserves legacy behavior when specMode is off", async () => {
    const tmpDir = await makeTmpDir();
    const appDir = path.join(tmpDir, "app");
    await mkdir(appDir, { recursive: true });
    await writeFile(path.join(appDir, "README.md"), "# App", "utf8");

    const store = new AdeRunStore(path.join(tmpDir, "runs.json"));
    await store.init();
    const capturedPrompts: CapturedPrompt[] = [];

    const engine = new AdeDebateEngine({
      paseo: makeFakePaseo({
        wsDir: appDir,
        capturedPrompts,
        onRun: (roleTitle) => {
          if (roleTitle.includes("Proposer")) {
            // Even when proposer outputs a spec, specMode: "off" must skip persisting it
            return `<ade_proposal>${JSON.stringify({
              summary: "Legacy output",
              spec: { title: "Should Be Ignored", markdown: "## Goal\nIgnored" },
              tasks: [
                {
                  id: "t1",
                  title: "Run work",
                  description: "Do work",
                  targetCwd: appDir,
                  acceptanceCriteria: ["Works"],
                  dependsOn: [],
                },
              ],
            })}</ade_proposal>`;
          }
          if (roleTitle.includes("Critic")) {
            return `<ade_critic>{"verdict":"CONSENSUS","summary":"OK","concerns":[],"suggestions":[]}</ade_critic>`;
          }
          if (roleTitle.includes("Review")) {
            return `<ade_review>{"verdict":"APPROVED","summary":"OK","issues":[]}</ade_review>`;
          }
          return "Done.";
        },
      }) as never,
      store,
      settings: makeSettingsPlugin(),
      notifications: { async send() { return { status: "sent" as const }; } } as never,
    });

    try {
      const offRun = await engine.startRun({
        title: "Spec Off Run",
        goal: "Legacy workflow",
        targets: [
          { workspaceId: "wks_app", cwd: appDir, name: "main", projectName: "app", isGit: false, targetRole: "full" },
        ],
        knowledgePaths: [],
        referenceUrls: [],
        specSeed: { title: "Ignored Seed", markdown: "## Goal\nIgnored" },
        configOverrides: {
          maxDebateRounds: 1,
          maxReviewCycles: 1,
          requirePlanApproval: false,
          requireFinalApproval: false,
          specMode: "off",
        },
      });

      const finishedOff = await waitForTerminalRun(store, offRun.id);
      expect(finishedOff.status).toBe("completed");
      expect(finishedOff.spec).toBeNull();

      const proposerOff = capturedPrompts.find((p) => p.roleTitle.includes("Proposer"))?.prompt ?? "";
      expect(proposerOff).not.toContain("Initial Spec Seed");
      expect(proposerOff).not.toContain('"spec":');

      const criticOff = capturedPrompts.find((p) => p.roleTitle.includes("Critic"))?.prompt ?? "";
      expect(criticOff).not.toContain("spec completeness and ambiguity");

      const execOff = capturedPrompts.find((p) => p.roleTitle.includes("Exec"))?.prompt ?? "";
      expect(execOff).not.toContain("## Specification");

      const revOff = capturedPrompts.find((p) => p.roleTitle.includes("Review"))?.prompt ?? "";
      expect(revOff).not.toContain("## Specification");
    } finally {
      engine.dispose();
      await store.flush();
    }
  });

  it("keeps run.spec null in embedded mode when proposal/plan outputs omit spec", async () => {
    const tmpDir = await makeTmpDir();
    const appDir = path.join(tmpDir, "app");
    await mkdir(appDir, { recursive: true });
    await writeFile(path.join(appDir, "README.md"), "# App", "utf8");

    const store = new AdeRunStore(path.join(tmpDir, "runs.json"));
    await store.init();
    const capturedPrompts: CapturedPrompt[] = [];

    const engine = new AdeDebateEngine({
      paseo: makeFakePaseo({
        wsDir: appDir,
        capturedPrompts,
        onRun: (roleTitle) => {
          if (roleTitle.includes("Proposer")) {
            return `<ade_proposal>{"summary":"No spec block","tasks":[{"id":"t1","title":"Do work","description":"Work","targetCwd":${JSON.stringify(appDir)},"acceptanceCriteria":["OK"],"dependsOn":[]}]}</ade_proposal>`;
          }
          if (roleTitle.includes("Critic")) {
            return `<ade_critic>{"verdict":"CONSENSUS","summary":"OK","concerns":[],"suggestions":[]}</ade_critic>`;
          }
          return "Done.";
        },
      }) as never,
      store,
      settings: makeSettingsPlugin(),
      notifications: { async send() { return { status: "sent" as const }; } } as never,
    });

    try {
      const started = await engine.startRun({
        title: "No Spec Output Run",
        goal: "Legacy output with embedded setting",
        targets: [
          { workspaceId: "wks_app", cwd: appDir, name: "main", projectName: "app", isGit: false, targetRole: "full" },
        ],
        knowledgePaths: [],
        referenceUrls: [],
        configOverrides: {
          maxDebateRounds: 1,
          maxReviewCycles: 0,
          requirePlanApproval: false,
          requireFinalApproval: false,
          specMode: "embedded",
        },
      });

      const finished = await waitForTerminalRun(store, started.id);
      expect(finished.status).toBe("completed");
      expect(finished.spec).toBeNull();
      const execPrompt = capturedPrompts.find((p) => p.roleTitle.includes("Exec"))?.prompt ?? "";
      expect(execPrompt).not.toContain("## Specification");
    } finally {
      engine.dispose();
      await store.flush();
    }
  });
});
