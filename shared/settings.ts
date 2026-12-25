import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Graphify serves Streamable HTTP at `/mcp`; the old default pointed at `/sse`,
 * which the server answers with 404. A stored `/sse` URL on the default
 * endpoint (localhost or 127.0.0.1, port 8889, optional trailing slash) is the
 * legacy default and migrates to `http://localhost:8889/mcp`; every other URL —
 * including a custom `/sse` endpoint — is returned unchanged. Unparseable input
 * is returned unchanged as well.
 */
export function normalizeGraphifyUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.replace(/\/+$/, "");
    if (
      (host === "localhost" || host === "127.0.0.1") &&
      parsed.port === "8889" &&
      path === "/sse"
    ) {
      return "http://localhost:8889/mcp";
    }
  } catch {
    // Not a parseable URL: keep the stored value untouched.
  }
  return url;
}

export const adeSettingsSchema = z.object({
  knowledgePaths: z.array(z.string()).default([]),
  defaultMaxDebateRounds: z.number().int().min(1).max(6).default(3),
  defaultMaxReviewCycles: z.number().int().min(0).max(4).default(2),
  requirePlanApproval: z.boolean().default(true),
  requireFinalApproval: z.boolean().default(true),
  approvalTimeoutMinutes: z.number().int().min(0).max(120).default(5),
  onPlanTimeout: z.enum(["auto_approve", "cancel"]).default("auto_approve"),
  onFinalTimeout: z.enum(["auto_approve", "keep_waiting"]).default("auto_approve"),
  autoCreateWorktree: z.boolean().default(true),
  autoGuardPermissions: z.boolean().default(true),
  proposerProvider: z.string().default("auto"),
  criticProvider: z.string().default("auto"),
  synthesizerProvider: z.string().default("auto"),
  executorProvider: z.string().default("auto"),
  reviewerProvider: z.string().default("auto"),
  docMaxFiles: z.number().int().min(5).max(100).default(25),
  docMaxCharsPerFile: z.number().int().min(1000).max(40000).default(12000),
  docTotalMaxChars: z.number().int().min(5000).max(150000).default(60000),
  memoryEnabled: z.boolean().default(true),
  hindsightEnabled: z.boolean().default(true),
  hindsightUrl: z.string().default("http://localhost:8888/mcp/memory/"),
  graphifyEnabled: z.boolean().default(true),
  graphifyUrl: z.string().default("http://localhost:8889/mcp"),
  memoryScope: z.enum(["all_roles", "debate_only", "execution_only"]).default("all_roles"),
  /**
   * Which Hindsight bank ADE reads (ade-config v10):
   * - "per_project" (default): each Paseo project's own bank, taken from
   *   the host's project table (`~/.config/mem/projects.json`) — the same bank
   *   the interactive session uses; the directory slug only without a table. An explicit `hindsightBankUrl` still wins.
   * - "shared": the configured `hindsightUrl` bank for every project, isolated
   *   only by `project:<id>` tags (the pre-v10 behaviour).
   */
  hindsightBankMode: z.enum(["per_project", "shared"]).default("per_project"),
  /**
   * Host→server path mappings used to translate a project root path into the
   * path Graphify knows on its own filesystem (ade-config v10). The Graphify
   * server runs in a container that sees the host's project directory under a
   * different mount point (e.g. the host's `~/projects` is `/workspace`
   * inside), while ADE agents run on the host in worktrees; the longest
   * matching whole-segment prefix wins.
   */
  graphifyPathMappings: z
    .array(
      z.object({
        hostPath: z.string().min(1),
        serverPath: z.string().min(1),
      }),
    )
    .default([{ hostPath: "~/projects", serverPath: "/workspace" }]),
  defaultMaxConcurrentTasks: z.number().int().min(1).max(8).default(3),
  defaultScalingMode: z.enum(["fixed", "auto"]).default("auto"),
  defaultMaxAutoConcurrency: z.number().int().min(1).max(16).default(6),
  agentPermissionMode: z.enum(["autonomous", "guarded", "provider_default"]).default("autonomous"),
  autoApprovePermissions: z.boolean().default(true),
  specMode: z.enum(["embedded", "off"]).default("embedded"),
  /** Plan debate flow (ade-config v11): the whole plan at once, or part by part with locks. */
  defaultPlanFlow: z.enum(["classic", "staged"]).default("classic"),
  /** Run speed (ade-config v12): "fast" trades debate rounds, per-task reviews and proofs for time. */
  defaultSpeedMode: z.enum(["standard", "fast"]).default("standard"),
  // Formal verification (AnTT, model-level proofs). Off by default.
  verificationMode: z.enum(["off", "antt"]).default("off"),
  anttBinaryPath: z.string().default("antt"),
  anttCoreBinaryPath: z.string().default("antt-core"),
  anttLibPath: z.string().default(""),
  anttSkillPath: z.string().default(""),
  formalDir: z.string().default("formal"),
  anttCheckTimeoutSeconds: z.number().int().min(30).max(3600).default(600),
  maxProofAttempts: z.number().int().min(1).max(6).default(3),
  allowedAxioms: z.array(z.string()).default([]),
  allowedNativeExtensions: z.array(z.string()).default(["nat"]),
  conformanceMode: z.enum(["review", "property_tests", "differential"]).default("property_tests"),
  conformanceTimeoutSeconds: z.number().int().min(10).max(1800).default(300),
  finalKernelRecheck: z.boolean().default(true),
  // Continuous Mode (ade-config v6): run queue, intake, unattended operation.
  /** Runs working at the same time (docs/debate/execution). Runs waiting at a gate hold no slot. */
  maxActiveRuns: z.number().int().min(1).max(8).default(6),
  /** Pause the queue after this many runs fail in a row (0 = never). */
  pauseQueueAfterFailures: z.number().int().min(0).max(20).default(3),
  /** Resume interrupted runs at most this many times before marking them failed. */
  maxResumeAttempts: z.number().int().min(0).max(10).default(3),
  /** Gate policy for jobs submitted through the queue (agent tool, inbox folder, quick add). */
  intakeDefaultGatePolicy: z.enum(["manual", "review_plan", "auto_if_green", "full_auto"]).default("review_plan"),
  /** Most automatic gate policy a job from an agent, a job file or the inbox may get (higher requests are lowered). */
  intakeMaxGatePolicy: z.enum(["manual", "review_plan", "auto_if_green", "full_auto"]).default("review_plan"),
  /** Attach the ade_submit_job tool: to every interactive agent, only to ADE agents, or nowhere. */
  submitToolScope: z.enum(["all_agents", "off"]).default("all_agents"),
  /** Watch <project>/.ade/inbox/*.md for jobs. */
  inboxFolderEnabled: z.boolean().default(true),
  /** Extra project roots to watch besides projects already used with ADE. */
  inboxProjectRoots: z.array(z.string()).default([]),
  inboxPollSeconds: z.number().int().min(10).max(3600).default(30),
  /** Archive ADE worktrees of finished runs after this many days (0 = keep until archived manually). */
  autoArchiveWorktreesDays: z.number().int().min(0).max(365).default(0),
  // Continuous Mode, delivery (ade-config v7; v8: local commits only, no GitHub/Linear intake).
  /**
   * What ADE does with a completed run's ADE worktrees: commit the changes locally on the ADE branch
   * with a Conventional Commits message ("fix: …", default), or leave them uncommitted. ADE never
   * pushes; pushing and merging are up to you.
   */
  deliveryMode: z.enum(["branch", "commit"]).default("commit"),
  /** Do not auto-approve a green final gate when another ADE run changed the same files. */
  blockAutoApproveOnConflicts: z.boolean().default(true),
  /** Local hour (0–23) for the daily queue digest notification; -1 = off. */
  dailyDigestHour: z.number().int().min(-1).max(23).default(18),
  // Quality gates (ade-config v9): output-testing gates run inside the review loop.
  // Every gate is off by default; with all of them off a run behaves exactly as before.
  qualityGates: z
    .object({
      /** deslop-please: no new lint debt relative to the task's base. */
      deslop: z
        .object({
          enabled: z.boolean().default(false),
          binaryPath: z.string().default("deslop-please"),
          /** deslop-please --lang value; "auto" reads every language found. */
          lang: z
            .enum(["auto", "rust", "typescript", "go", "python", "swift", "java", "kotlin", "cpp"])
            .default("auto"),
          ignoreLints: z.array(z.string()).default([]),
          timeoutSeconds: z.number().int().min(5).max(3600).default(300),
        })
        .prefault({}),
      /** End-to-end command run in each task's execution cwd after the review approves. */
      e2e: z
        .object({
          enabled: z.boolean().default(false),
          /** argv (no shell); required when commandSource is "settings". */
          command: z.array(z.string()).default([]),
          /** "settings": always the configured command; "manifest": `<cwd>/.ade/e2e.json` may override. */
          commandSource: z.enum(["settings", "manifest"]).default("settings"),
          timeoutSeconds: z.number().int().min(5).max(3600).default(600),
        })
        .prefault({}),
    })
    .prefault({}),
  /** AnTT spec gate: a read-only formalizer writes Spec.antt statements before the plan gate. */
  formalSpecGate: z.boolean().default(false),
  /** Extra review-loop cycles granted to gate failures only (1–6). */
  maxGateAttempts: z.number().int().min(1).max(6).default(2),
  /** Setup agent (gate installer): absolute roots it may write under. Empty = setup unavailable. */
  setupAllowedRoots: z.array(z.string()).default([]),
  /** Minutes a needs-bypass setup permission may wait for a person before it is denied. */
  setupPermissionTimeoutMinutes: z.number().int().min(1).max(120).default(15),
  /** Apply a verified setup report without asking (still requires every check to pass). */
  setupAutoApply: z.boolean().default(false),
  // Quota fallback (ade-config v9): when a provider/model runs out of quota, retry the turn on another model.
  /** Automatically switch an agent role to another model when its provider reports quota exhaustion. */
  quotaFallbackEnabled: z.boolean().default(true),
  /** Model swaps allowed per agent turn before ADE waits for a quota reset or fails (0–5). */
  maxModelFallbacks: z.number().int().min(0).max(5).default(3),
  /** Minutes a model stays on cooldown after quota exhaustion when the provider gave no reset time (1–240). */
  quotaCooldownMinutes: z.number().int().min(1).max(240).default(30),
});

export type AdeSettings = z.infer<typeof adeSettingsSchema>;

export const adeSettings = defineSettings({
  id: "ade-config",
  scope: "host",
  version: 12,
  schema: adeSettingsSchema,
  migrate: (values, fromVersion) => {
    const raw = values && typeof values === "object" ? { ...(values as Record<string, unknown>) } : {};
    // v8: ADE commits locally and never pushes. "pull_request" is gone, and "branch" was only the
    // v7 default, so both become "commit". GitHub/Linear intake fields are dropped by the schema.
    if (fromVersion < 8 && (raw.deliveryMode === "pull_request" || raw.deliveryMode === "branch")) {
      raw.deliveryMode = "commit";
    }
    // v9 adds quality gates, the AnTT spec gate and the setup agent. Every gate defaults to off,
    // so they change nothing for a migrated v8 configuration.
    // v9 also raises the run queue default from 2 to 6. A stored 2 cannot be told apart from the
    // old default, so it is raised too; every other stored value is kept.
    if (fromVersion < 9 && raw.maxActiveRuns === 2) {
      raw.maxActiveRuns = 6;
    }
    // v10: Graphify moved from the (404) /sse endpoint to Streamable HTTP /mcp.
    // Only the legacy default URL shape is rewritten; custom endpoints —
    // including a deliberate /sse transport — are kept as stored.
    if (fromVersion < 10 && typeof raw.graphifyUrl === "string") {
      raw.graphifyUrl = normalizeGraphifyUrl(raw.graphifyUrl);
    }
    // v11 adds defaultPlanFlow and v12 defaultSpeedMode; the schema defaults keep the previous behaviour.
    return adeSettingsSchema.parse(raw);
  },
});
