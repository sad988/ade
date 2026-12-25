import type { PluginSettings } from "@getpaseo/plugin/server";
import {
  firstExecutionTarget,
  isExecutionTarget,
  type ProjectTargetInput,
  type RunConfig,
  type RunIntake,
  type SpecSeed,
  type WorkspaceTargetInput,
} from "../../shared/contracts";
import type { adeSettingsSchema } from "../../shared/settings";

export type SettingsValues = (typeof adeSettingsSchema)["_output"];

export async function readSettingsValues(settings: PluginSettings<typeof adeSettingsSchema>): Promise<SettingsValues | null> {
  const state = await settings.read();
  return state.status === "ready" ? state.values : null;
}

/** Everything needed to create a run, from the UI, an RPC or a queued job. */
export interface StartRunInput {
  title?: string;
  goal: string;
  targets: WorkspaceTargetInput[];
  projectTargets?: ProjectTargetInput[];
  knowledgePaths: string[];
  primaryWorkspaceId?: string;
  primaryProjectId?: string;
  sourceRunId?: string;
  specSeed?: SpecSeed;
  configOverrides?: Partial<RunConfig>;
  intake?: RunIntake;
  /**
   * Doc strings remembered on the primary project's prefs. Defaults to the
   * run's merged per-run lists (UI "remember for this project" behavior);
   * job submissions pass only the project layer so template/job one-off
   * paths never leak into saved project config. `undefined` fields are not persisted.
   */
  persistDocStrings?: { knowledgePaths?: string[] };
  /** Queue jobs: create the project worktree workspaces only when the run gets a slot. */
  deferWorkspaces?: boolean;
}

export function validateRunInputs(input: {
  goal: string;
  targets: WorkspaceTargetInput[];
  primaryWorkspaceId?: string | null;
}): {
  goal: string;
  firstExec: WorkspaceTargetInput;
  primaryWorkspaceId?: string;
  debateWorkspaceId: string;
} {
  const trimmedGoal = input.goal.trim();
  if (!trimmedGoal) {
    throw new Error("Run goal must not be empty.");
  }
  if (input.targets.length === 0) {
    throw new Error("At least one target workspace is required.");
  }
  const firstExec = firstExecutionTarget(input.targets);
  if (!firstExec) {
    throw new Error('At least one execution-eligible ("full") target workspace is required.');
  }

  if (input.primaryWorkspaceId !== undefined && input.primaryWorkspaceId !== null) {
    const candidateId = input.primaryWorkspaceId.trim();
    const primaryTarget = candidateId
      ? input.targets.find((t) => t.workspaceId === candidateId)
      : undefined;
    if (!primaryTarget) {
      throw new Error(`primaryWorkspaceId "${input.primaryWorkspaceId}" must be present in targets.`);
    }
    if (!isExecutionTarget(primaryTarget)) {
      throw new Error(`primaryWorkspaceId "${candidateId}" must have targetRole "full".`);
    }
    return {
      goal: trimmedGoal,
      firstExec,
      primaryWorkspaceId: candidateId,
      debateWorkspaceId: candidateId,
    };
  }

  return {
    goal: trimmedGoal,
    firstExec,
    primaryWorkspaceId: undefined,
    debateWorkspaceId: firstExec.workspaceId,
  };
}

export function mergeRunConfig(base: RunConfig, overrides: Partial<RunConfig> = {}): RunConfig {
  const defined = Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined)) as Partial<RunConfig>;
  const verification = { ...base.verification, ...defined.verification };
  return { ...structuredClone(base), ...defined, ...(verification.mode ? { verification: { ...verification, mode: verification.mode } } : {}) };
}
