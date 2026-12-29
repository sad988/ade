import { z } from "zod";

/**
 * Per-project configuration, stored in `~/.paseo/ade-project-prefs.json` by
 * `server/project-prefs.ts`: the documents to read and a model per role. Everything
 * else is fixed or decided per job by the agent that cuts the job up.
 *
 * This module is intentionally self-contained (it must not import
 * `shared/contracts.ts`, which re-exports these schemas).
 *
 * Runtime memory probe/init status deliberately does NOT live here: it is kept
 * in the separate `~/.paseo/ade-project-memory-status.json` store so prefs saves
 * never overwrite it. Unknown keys are stripped on parse, so status fields can
 * never be persisted into this file.
 */

// ---------------------------------------------------------------------------
// Per-role models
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
  "executor",
  "reviewer",
] as const;
export type AdeRoleName = (typeof ADE_ROLE_NAMES)[number];

export const ProjectRoleModelsSchema = z.object({
  proposer: RoleProviderSelectionSchema.optional(),
  critic: RoleProviderSelectionSchema.optional(),
  executor: RoleProviderSelectionSchema.optional(),
  reviewer: RoleProviderSelectionSchema.optional(),
});
export type ProjectRoleModels = z.infer<typeof ProjectRoleModelsSchema>;

/** Save-input variant: a role set to `null` clears that role's saved selection. */
export const ProjectRoleModelsPatchSchema = z.object({
  proposer: RoleProviderSelectionSchema.nullable().optional(),
  critic: RoleProviderSelectionSchema.nullable().optional(),
  executor: RoleProviderSelectionSchema.nullable().optional(),
  reviewer: RoleProviderSelectionSchema.nullable().optional(),
});
export type ProjectRoleModelsPatch = z.infer<typeof ProjectRoleModelsPatchSchema>;

// ---------------------------------------------------------------------------
// Models two roles share
// ---------------------------------------------------------------------------

/** Provider of a model id `provider/model`: the part before the first `/`. A bare provider name is its own provider. */
export function providerOfModelId(id: string): string {
  const slash = id.indexOf("/");
  return slash > 0 ? id.slice(0, slash) : id;
}

/**
 * What two model ids share: the same model, only the same provider, or nothing (null).
 * A bare provider name never names a model, so two of them share only the provider.
 */
export type SharedPair = "same-model" | "same-provider" | null;

export function sharedPair(a: string, b: string): SharedPair {
  if (providerOfModelId(a) !== providerOfModelId(b)) return null;
  return a === b && providerOfModelId(a) !== a ? "same-model" : "same-provider";
}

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
 * Records written by older versions hold more groups (reference URLs, debate, execution,
 * document limits, memory); they are dropped on parse.
 */
export const ProjectPrefsSchema = z.object({
  projectId: z.string(),
  projectName: z.string(),
  rootPath: z.string(),
  /** Short name in the list of what ADE learned; without it one is made from the name. */
  code: z.string().optional(),
  knowledgePaths: z.array(z.string()).default([]),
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
  /** Empty goes back to the one made from the name. */
  code: z.string().optional(),
  knowledgePaths: z.array(z.string()).optional(),
  models: ProjectRoleModelsPatchSchema.optional(),
});
export type ProjectPrefsSaveInput = z.infer<typeof ProjectPrefsSaveInputSchema>;
