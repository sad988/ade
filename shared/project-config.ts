import { z } from "zod";
import { ScalingModeSchema } from "./forum";

/**
 * Per-project configuration for ADE Phase 2 (24/7 Kanban kit), stored in
 * `~/.paseo/ade-project-prefs.json` by `server/project-prefs.ts`.
 *
 * This module is intentionally self-contained (it must not import
 * `shared/contracts.ts`, which re-exports these schemas). The enum schemas below
 * mirror the ones in `contracts.ts`/`settings.ts`; keep the values in sync.
 *
 * Runtime memory probe/init status deliberately does NOT live here: it is kept
 * in the separate `~/.paseo/ade-project-memory-status.json` store so prefs saves
 * never overwrite it. Unknown keys are stripped on parse, so status fields can
 * never be persisted into this file.
 */

// ---------------------------------------------------------------------------
// Group 2 — debate loop
// ---------------------------------------------------------------------------

export const ProjectDebateConfigSchema = z.object({
  maxDebateRounds: z.number().int().min(1).max(6).optional(),
  specMode: z.enum(["embedded", "off"]).optional(),
});
export type ProjectDebateConfig = z.infer<typeof ProjectDebateConfigSchema>;

/**
 * Save-input variant: every leaf accepts `null`, which the prefs store treats
 * as "clear this override" (the key is removed so the global default applies
 * again). `undefined` still means "leave unchanged".
 */
export const ProjectDebateConfigPatchSchema = z.object({
  maxDebateRounds: z.number().int().min(1).max(6).nullable().optional(),
  specMode: z.enum(["embedded", "off"]).nullable().optional(),
});
export type ProjectDebateConfigPatch = z.infer<typeof ProjectDebateConfigPatchSchema>;

// ---------------------------------------------------------------------------
// Group 3 — execution & semi-auto gates
// ---------------------------------------------------------------------------

export const ProjectExecutionConfigSchema = z.object({
  maxReviewCycles: z.number().int().min(0).max(4).optional(),
  scalingMode: ScalingModeSchema.optional(),
  /** Plan debate flow: whole plan at once ("classic") or part by part ("staged"). */
  planFlow: z.enum(["classic", "staged"]).optional(),
  /** "fast": one plan round, parallel tasks in one shared worktree, one review of the whole job. */
  speedMode: z.enum(["standard", "fast"]).optional(),
  maxConcurrentTasks: z.number().int().min(1).max(8).optional(),
  maxAutoConcurrency: z.number().int().min(1).max(16).optional(),
  autoCreateWorktree: z.boolean().optional(),
  /** Requested gate policy for jobs of this project (capped for non-UI intake). */
  gatePolicy: z.enum(["manual", "review_plan", "auto_if_green", "full_auto"]).optional(),
  agentPermissionMode: z.enum(["autonomous", "guarded", "provider_default"]).optional(),
  autoApprovePermissions: z.boolean().optional(),
  autoGuardPermissions: z.boolean().optional(),
  /** Local delivery of finished runs: "commit" (default) or "branch" (uncommitted). */
  deliveryMode: z.enum(["branch", "commit"]).optional(),
});
export type ProjectExecutionConfig = z.infer<typeof ProjectExecutionConfigSchema>;

/** Save-input variant: optional leaves accept `null` = clear the saved override. */
export const ProjectExecutionConfigPatchSchema = z.object({
  maxReviewCycles: z.number().int().min(0).max(4).nullable().optional(),
  scalingMode: ScalingModeSchema.nullable().optional(),
  planFlow: z.enum(["classic", "staged"]).nullable().optional(),
  speedMode: z.enum(["standard", "fast"]).nullable().optional(),
  maxConcurrentTasks: z.number().int().min(1).max(8).nullable().optional(),
  maxAutoConcurrency: z.number().int().min(1).max(16).nullable().optional(),
  autoCreateWorktree: z.boolean().optional(),
  gatePolicy: z.enum(["manual", "review_plan", "auto_if_green", "full_auto"]).nullable().optional(),
  agentPermissionMode: z.enum(["autonomous", "guarded", "provider_default"]).nullable().optional(),
  autoApprovePermissions: z.boolean().optional(),
  autoGuardPermissions: z.boolean().optional(),
  deliveryMode: z.enum(["branch", "commit"]).nullable().optional(),
});
export type ProjectExecutionConfigPatch = z.infer<typeof ProjectExecutionConfigPatchSchema>;

// ---------------------------------------------------------------------------
// Group 4 — per-run documentation scan limits
// ---------------------------------------------------------------------------

export const ProjectDocScanConfigSchema = z.object({
  docMaxFiles: z.number().int().min(5).max(100).optional(),
  docMaxCharsPerFile: z.number().int().min(1000).max(40000).optional(),
  docTotalMaxChars: z.number().int().min(5000).max(150000).optional(),
});
export type ProjectDocScanConfig = z.infer<typeof ProjectDocScanConfigSchema>;

/** Save-input variant: optional leaves accept `null` = clear the saved override. */
export const ProjectDocScanConfigPatchSchema = z.object({
  docMaxFiles: z.number().int().min(5).max(100).nullable().optional(),
  docMaxCharsPerFile: z.number().int().min(1000).max(40000).nullable().optional(),
  docTotalMaxChars: z.number().int().min(5000).max(150000).nullable().optional(),
});
export type ProjectDocScanConfigPatch = z.infer<typeof ProjectDocScanConfigPatchSchema>;

// ---------------------------------------------------------------------------
// Group 5 — memory (Hindsight + Graphify)
// ---------------------------------------------------------------------------

export const ProjectMemoryConfigSchema = z.object({
  enabled: z.boolean().optional(),
  hindsightEnabled: z.boolean().optional(),
  /** Shared Hindsight bank endpoint (the fallback bank; per-project banks derive from it). */
  hindsightUrl: z.string().optional(),
  /**
   * Bank selection: "per_project" (default) reads/writes each project's own
   * bank — the same one the interactive session uses, derived from the Paseo
   * project root. "shared" keeps every project on `hindsightUrl` isolated by
   * `project:<id>` tags only.
   */
  hindsightBankMode: z.enum(["per_project", "shared"]).optional(),
  /**
   * Explicit per-project bank URL override; wins over the per-project bank and
   * the shared bank. ADE only reads from it.
   */
  hindsightBankUrl: z.string().optional(),
  /**
   * Allow ADE to call the non-destructive `update_bank` only when `get_bank`
   * confirms a valid response with an empty bank. Default: false (never write).
   */
  hindsightAllowBankInit: z.boolean().default(false),
  graphifyEnabled: z.boolean().optional(),
  graphifyUrl: z.string().optional(),
  scope: z.enum(["all_roles", "debate_only", "execution_only"]).optional(),
});
export type ProjectMemoryConfig = z.infer<typeof ProjectMemoryConfigSchema>;

/**
 * Patch variant: no field defaults, so an omitted key stays omitted for partial
 * merge. Optional leaves accept `null` = clear the saved override.
 */
export const ProjectMemoryConfigPatchSchema = z.object({
  enabled: z.boolean().optional(),
  hindsightEnabled: z.boolean().optional(),
  hindsightUrl: z.string().nullable().optional(),
  hindsightBankMode: z.enum(["per_project", "shared"]).nullable().optional(),
  hindsightBankUrl: z.string().nullable().optional(),
  hindsightAllowBankInit: z.boolean().optional(),
  graphifyEnabled: z.boolean().optional(),
  graphifyUrl: z.string().nullable().optional(),
  scope: z.enum(["all_roles", "debate_only", "execution_only"]).nullable().optional(),
});
export type ProjectMemoryConfigPatch = z.infer<typeof ProjectMemoryConfigPatchSchema>;

// ---------------------------------------------------------------------------
// Group 6 — per-role models
// ---------------------------------------------------------------------------

/**
 * A per-role model selection. `"auto"` and plain strings are legacy provider
 * ids (`"provider/model"` or a provider name); the object form mirrors
 * `RoleSuggestionSchema` ({ providerId, provider?, model? }).
 */
export const RoleProviderSelectionSchema = z.union([
  z.literal("auto"),
  z.string().min(1),
  z.object({
    providerId: z.string().min(1),
    provider: z.string().optional(),
    model: z.string().optional(),
  }),
]);
export type RoleProviderSelection = z.infer<typeof RoleProviderSelectionSchema>;

export const ADE_ROLE_NAMES = [
  "proposer",
  "critic",
  "synthesizer",
  "executor",
  "reviewer",
] as const;
export type AdeRoleName = (typeof ADE_ROLE_NAMES)[number];

export const ProjectRoleModelsSchema = z.object({
  proposer: RoleProviderSelectionSchema.optional(),
  critic: RoleProviderSelectionSchema.optional(),
  synthesizer: RoleProviderSelectionSchema.optional(),
  executor: RoleProviderSelectionSchema.optional(),
  reviewer: RoleProviderSelectionSchema.optional(),
});
export type ProjectRoleModels = z.infer<typeof ProjectRoleModelsSchema>;

/** Save-input variant: a role set to `null` clears that role's saved selection. */
export const ProjectRoleModelsPatchSchema = z.object({
  proposer: RoleProviderSelectionSchema.nullable().optional(),
  critic: RoleProviderSelectionSchema.nullable().optional(),
  synthesizer: RoleProviderSelectionSchema.nullable().optional(),
  executor: RoleProviderSelectionSchema.nullable().optional(),
  reviewer: RoleProviderSelectionSchema.nullable().optional(),
});
export type ProjectRoleModelsPatch = z.infer<typeof ProjectRoleModelsPatchSchema>;

// ---------------------------------------------------------------------------
// Per-project Hindsight bank slug (shared by server and client)
// ---------------------------------------------------------------------------

/**
 * Bank slug for a project, identical to `init-ai-project.sh`:
 * lowercase, every run of characters outside `[a-z0-9-]` becomes a single `-`,
 * and `-` is trimmed from both ends. May return "" for names with no usable
 * characters.
 */
export function projectBankSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Slug of the last segment of a project root path — the value the per-project
 * bank derivation uses. Both `/` and `\` separators are handled so host and
 * container paths behave the same. Returns "" for empty input.
 */
export function projectBankSlugForPath(rootPath: string): string {
  const trimmed = rootPath.trim().replace(/[\\/]+$/, "");
  const base = trimmed.split(/[\\/]/).pop() ?? "";
  return projectBankSlug(base);
}

// ---------------------------------------------------------------------------
// The stored record (ade-project-prefs.json)
// ---------------------------------------------------------------------------

/**
 * Backward compatible with the legacy 6-field records
 * ({ projectId, projectName, rootPath, knowledgePaths, referenceUrls, updatedAt }):
 * every config group is optional. Groups 1–2 are the top-level
 * knowledgePaths/referenceUrls plus the nested `debate` group.
 */
export const ProjectPrefsSchema = z.object({
  projectId: z.string(),
  projectName: z.string(),
  rootPath: z.string(),
  knowledgePaths: z.array(z.string()).default([]),
  referenceUrls: z.array(z.string()).default([]),
  debate: ProjectDebateConfigSchema.optional(),
  execution: ProjectExecutionConfigSchema.optional(),
  docScan: ProjectDocScanConfigSchema.optional(),
  memory: ProjectMemoryConfigSchema.optional(),
  models: ProjectRoleModelsSchema.optional(),
  updatedAt: z.string(),
});
export type ProjectPrefs = z.infer<typeof ProjectPrefsSchema>;

/**
 * Partial-update input for `ade.projects.prefs.save`: every field optional so
 * callers that only know document paths (e.g. NewRunForm) never wipe the other
 * groups. `projectName`/`rootPath` may be omitted when updating an existing
 * record; they are required to create a new one.
 */
export const ProjectPrefsSaveInputSchema = z.object({
  projectId: z.string().min(1),
  projectName: z.string().min(1).optional(),
  rootPath: z.string().min(1).optional(),
  knowledgePaths: z.array(z.string()).optional(),
  referenceUrls: z.array(z.string()).optional(),
  debate: ProjectDebateConfigPatchSchema.optional(),
  execution: ProjectExecutionConfigPatchSchema.optional(),
  docScan: ProjectDocScanConfigPatchSchema.optional(),
  memory: ProjectMemoryConfigPatchSchema.optional(),
  models: ProjectRoleModelsPatchSchema.optional(),
});
export type ProjectPrefsSaveInput = z.infer<typeof ProjectPrefsSaveInputSchema>;
