import path from "node:path";
import type { MemoryRunConfig, ProjectPrefs } from "../shared/contracts";
import { projectPrefsToRunConfig } from "./config-resolver";
import {
  inspectHindsightBank,
  normalizeGraphifyUrl,
  registerHindsightProject,
  resolveHindsightBankUrl,
  resolveMemoryConfig,
  usesDedicatedHindsightBank,
  type HindsightBankCheck,
  type ResolvedMemoryConfig,
} from "./memory";
import type {
  GraphifyMemoryStatus,
  ProjectGraphifyStatus,
  ProjectHindsightStatus,
  ProjectMemoryStatus,
  ProjectMemoryStatusStore,
} from "./memory-status-store";
import type { ProjectPrefsStore } from "./project-prefs";
import { detectWorkspaceSignals } from "./workspace-profiles";

// ---------------------------------------------------------------------------
// Hindsight ensure (models formal/src/Lib.antt `ensureHindsight`, FP-3)
// ---------------------------------------------------------------------------

export type HindsightEnsureStatus = "ready" | "registered" | "skipped" | "unavailable";

export interface HindsightEnsureResult {
  bankUrl: string;
  sharedBank: boolean;
  bankCheck?: HindsightBankCheck;
  /** True iff `hindsightAllowBankInit === true` AND get_bank returned okEmpty. */
  updateBank: boolean;
  /** Whether retain/recall may proceed for this project (non-blocking either way). */
  retain: boolean;
  /** Hard guarantees: ADE never deletes or clears bank contents. */
  deleteBank: false;
  clearMemories: false;
  /** Memory problems never fail the ticket. */
  ticketFailed: false;
  status: HindsightEnsureStatus;
  detail?: string;
}

/**
 * Ensure a project's Hindsight memory is usable, following the proved FP-3
 * call order: `get_bank` → decide → optional non-destructive `update_bank`.
 *
 * - The bank comes from `resolveHindsightBank`: explicit `hindsightBankUrl` →
 *   per-project bank derived from `projectRootPath` (per_project mode) → the
 *   shared `hindsightUrl`. `project:<projectId>` tags apply on the shared bank
 *   only.
 * - `update_bank` is emitted if and only if `hindsightAllowBankInit === true`
 *   AND `get_bank` returned `okEmpty` (a confirmed valid response with empty
 *   `name` and `mission`). It is never emitted on `error`, `unknownShape`, or
 *   `okWithMission`, and `delete_bank`/`clear_memories` are never called.
 * - Every outcome is non-blocking: the result always reports a status and
 *   `ticketFailed` is always false.
 */
export async function ensureHindsightMemory(
  memory: ResolvedMemoryConfig,
  project: { projectId: string; projectName?: string; mission?: string },
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<HindsightEnsureResult> {
  const bankUrl = resolveHindsightBankUrl(memory);
  const sharedBank = !usesDedicatedHindsightBank(memory);
  const base = {
    bankUrl,
    sharedBank,
    updateBank: false,
    retain: false,
    deleteBank: false as const,
    clearMemories: false as const,
    ticketFailed: false as const,
  };

  if (!bankUrl) {
    return { ...base, status: "skipped", detail: "No Hindsight URL configured." };
  }

  const check = await inspectHindsightBank(bankUrl, options);
  const withCheck = { ...base, bankCheck: check.outcome };

  switch (check.outcome) {
    case "okWithMission":
      // Existing bank (shared or dedicated) keeps working untouched.
      return { ...withCheck, retain: true, status: "ready" };
    case "okEmpty": {
      if (memory.hindsightAllowBankInit !== true) {
        return {
          ...withCheck,
          status: "skipped",
          detail: "Bank is empty and bank initialization is not enabled for this project.",
        };
      }
      const ok = await registerHindsightProject(bankUrl, project, options);
      if (!ok) {
        return {
          ...withCheck,
          updateBank: true,
          status: "unavailable",
          detail: "update_bank call failed; continuing without bank initialization.",
        };
      }
      return {
        ...withCheck,
        updateBank: true,
        retain: true,
        status: "registered",
        detail: "Empty bank initialized via non-destructive update_bank.",
      };
    }
    case "error":
      return { ...withCheck, status: "unavailable", detail: check.detail };
    case "unknownShape":
      return {
        ...withCheck,
        status: "unavailable",
        detail: check.detail ?? "Unrecognized get_bank response; bank left untouched.",
      };
  }
}

// ---------------------------------------------------------------------------
// Graphify status (honest: ready | missing | unavailable — never "registered")
// ---------------------------------------------------------------------------

async function probeHttpStatus(
  url: string,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<number | null> {
  const timeoutMs = options?.timeoutMs ?? 2000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onOuterAbort = () => controller.abort();
  options?.signal?.addEventListener("abort", onOuterAbort, { once: true });
  try {
    const res = await fetch(url, {
      method: "GET",
      signal: controller.signal,
      headers: { Accept: "*/*" },
    });
    const status = res.status;
    // Release the connection immediately: Graphify answers SSE, and an
    // unconsumed body would leak an open stream.
    void res.body?.cancel().catch(() => {});
    return status;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener("abort", onOuterAbort);
  }
}

export interface GraphifyInspection {
  status: GraphifyMemoryStatus;
  hint: string;
  graphPath?: string;
}

/**
 * Report honest Graphify status for a project: `ready` when a local
 * `graphify-out/graph.json`/`manifest.json` exists under any root dir or the
 * configured endpoint answers 2xx; `unavailable` when a configured endpoint
 * answers non-2xx/404/errors/times out; `missing` when nothing is present and
 * no endpoint is configured. No shell commands are ever run.
 */
export async function inspectGraphify(options: {
  rootDirs?: readonly (string | null | undefined)[];
  endpointUrl?: string | null;
  enabled?: boolean;
  signal?: AbortSignal;
}): Promise<GraphifyInspection> {
  if (options.enabled === false) {
    return { status: "missing", hint: "Graphify is disabled in this project's memory settings." };
  }

  for (const dir of options.rootDirs ?? []) {
    if (!dir?.trim()) continue;
    const signals = await detectWorkspaceSignals(dir).catch(() => null);
    if (signals?.graphifyGraphPath) {
      return {
        status: "ready",
        graphPath: signals.graphifyGraphPath,
        hint: `Local graph found at ${signals.graphifyGraphPath}.`,
      };
    }
  }

  const endpoint = options.endpointUrl?.trim();
  if (endpoint) {
    const status = await probeHttpStatus(endpoint, { signal: options.signal });
    if (status !== null && status >= 200 && status < 300) {
      return { status: "ready", hint: `Graphify endpoint ${endpoint} responded ${status}.` };
    }
    return {
      status: "unavailable",
      hint:
        status === null
          ? `Graphify endpoint ${endpoint} is unreachable (connection failed or timed out).`
          : `Graphify endpoint ${endpoint} returned HTTP ${status}; check the Graphify server.`,
    };
  }

  return {
    status: "missing",
    hint: "No graphify-out graph found and no Graphify endpoint configured.",
  };
}

// ---------------------------------------------------------------------------
// Per-project orchestration
// ---------------------------------------------------------------------------

export interface ProjectMemoryLookup {
  projectId?: string;
  rootPath?: string;
  /**
   * Whether `rootPath` is the verified project root (defaults to true for
   * callers that probe an actual project). Pass false when `rootPath` is only
   * a workspace/target cwd — it still drives pref lookup, projectId fallback
   * and graph probing, but must not feed `projectRootPath`, or the probe could
   * derive a per-project bank from a worktree directory name while the run
   * engine uses the shared bank.
   */
  rootIsProjectRoot?: boolean;
}

export interface ProjectMemoryContext {
  projectId: string;
  pref: ProjectPrefs | null;
  memory: ResolvedMemoryConfig;
  /** Workspace roots probed for a local graphify graph (project root first). */
  rootDirs: string[];
}

type MemorySettingsInput = Parameters<typeof resolveMemoryConfig>[0];

/**
 * Resolve the effective memory configuration for a project lookup: project
 * prefs (all six groups already flattened into run-config overrides) merged
 * over global settings via `resolveMemoryConfig`.
 */
export function resolveProjectMemoryContext(
  prefs: ProjectPrefsStore,
  settings: MemorySettingsInput,
  input: ProjectMemoryLookup,
): ProjectMemoryContext | { error: string } {
  const pref = input.projectId
    ? prefs.get(input.projectId) ?? (input.rootPath ? prefs.findByRootPath(input.rootPath) : null)
    : input.rootPath
      ? prefs.findByRootPath(input.rootPath)
      : null;

  const projectId =
    pref?.projectId ??
    input.projectId?.trim() ??
    (input.rootPath?.trim() ? path.basename(path.resolve(input.rootPath.trim())) : "");
  if (!projectId) {
    return { error: "projectId or rootPath is required." };
  }

  const overrides = pref ? projectPrefsToRunConfig(pref) : null;
  const memory = resolveMemoryConfig(settings, overrides?.memory ?? null);
  // The project root (prefs first, then the lookup path) drives the
  // per-project bank slug and the Graphify path mapping — never a worktree.
  // An empty-string rootPath counts as absent and falls through, and a
  // rootPath explicitly flagged as not-the-project-root (e.g. a run's target
  // cwd) is used for lookup/probing only, never for bank derivation.
  memory.projectRootPath =
    (pref?.rootPath?.trim() ? pref.rootPath : undefined) ??
    (input.rootIsProjectRoot !== false ? input.rootPath?.trim() || undefined : undefined);

  // Graph probing order: the resolved project root first (it owns the
  // graphify-out graph), then the pref/input roots, deduplicated.
  const rootDirs = Array.from(
    new Set(
      [memory.projectRootPath, pref?.rootPath, input.rootPath].filter(
        (d): d is string => typeof d === "string" && d.trim().length > 0,
      ),
    ),
  );

  return { projectId, pref, memory, rootDirs };
}

/** Shape echoed back to the UI so the panel can show the effective config. */
export function memoryConfigEcho(memory: ResolvedMemoryConfig) {
  return {
    enabled: memory.enabled,
    hindsightEnabled: memory.hindsightEnabled,
    hindsightUrl: memory.hindsightUrl,
    bankUrl: resolveHindsightBankUrl(memory),
    sharedBank: !usesDedicatedHindsightBank(memory),
    hindsightAllowBankInit: memory.hindsightAllowBankInit === true,
    graphifyEnabled: memory.graphifyEnabled,
    graphifyUrl: memory.graphifyUrl,
    scope: memory.scope,
  };
}

export interface EnsureProjectMemoryDeps {
  prefs: ProjectPrefsStore;
  statusStore: ProjectMemoryStatusStore;
}

export interface EnsureProjectMemoryInput extends ProjectMemoryLookup {
  /** Extra workspace roots to probe for a local graphify graph. */
  rootDirs?: string[];
  /**
   * The run's merged memory config (job > template > project > global already
   * resolved into `run.config.memory`). Layered over the project-prefs-resolved
   * config so per-job/template overrides (e.g. `hindsightEnabled: false`,
   * `hindsightBankUrl`, `hindsightAllowBankInit`) are honored by the probe.
   */
  memoryOverride?: MemoryRunConfig | null;
}

export interface EnsureProjectMemoryResult {
  status: ProjectMemoryStatus;
  memory: ReturnType<typeof memoryConfigEcho>;
  hindsight: HindsightEnsureResult | null;
  graphify: GraphifyInspection;
}

const HINDSIGHT_INIT: Record<HindsightEnsureStatus, ProjectHindsightStatus["init"]> = {
  ready: "none",
  registered: "updated",
  skipped: "skipped",
  unavailable: "failed",
};

/**
 * Probe Hindsight (`get_bank` → optional guarded `update_bank`) and Graphify
 * for a project, persist the results into the memory status store, and return
 * the fresh status. Never throws for unreachable endpoints and never fails a
 * ticket: every probe degrades to a recorded status.
 */
export async function ensureProjectMemory(
  deps: EnsureProjectMemoryDeps,
  settings: MemorySettingsInput,
  input: EnsureProjectMemoryInput,
  options?: { signal?: AbortSignal },
): Promise<EnsureProjectMemoryResult | { error: string }> {
  const ctx = resolveProjectMemoryContext(deps.prefs, settings, input);
  if ("error" in ctx) return ctx;

  const { projectId, pref } = ctx;
  // The run's own memory config wins per-field over the project-resolved one;
  // for prepareJob runs it already contains the project layer merged in.
  const override = input.memoryOverride ?? null;
  const memory: ResolvedMemoryConfig = override
    ? {
        enabled: override.enabled ?? ctx.memory.enabled,
        hindsightEnabled: override.hindsightEnabled ?? ctx.memory.hindsightEnabled,
        hindsightUrl: override.hindsightUrl ?? ctx.memory.hindsightUrl,
        hindsightBankUrl: override.hindsightBankUrl ?? ctx.memory.hindsightBankUrl,
        hindsightBankMode: override.hindsightBankMode ?? ctx.memory.hindsightBankMode,
        projectRootPath: ctx.memory.projectRootPath,
        hindsightAllowBankInit:
          override.hindsightAllowBankInit ?? ctx.memory.hindsightAllowBankInit,
        graphifyEnabled: override.graphifyEnabled ?? ctx.memory.graphifyEnabled,
        graphifyUrl: normalizeGraphifyUrl(override.graphifyUrl ?? ctx.memory.graphifyUrl),
        graphifyPathMappings: ctx.memory.graphifyPathMappings,
        scope: override.scope ?? ctx.memory.scope,
      }
    : ctx.memory;
  const now = new Date().toISOString();

  let hindsight: ProjectHindsightStatus | undefined;
  let hindsightResult: HindsightEnsureResult | null = null;
  if (memory.enabled && memory.hindsightEnabled) {
    hindsightResult = await ensureHindsightMemory(
      memory,
      { projectId, projectName: pref?.projectName },
      options,
    );
    hindsight = {
      bankUrl: hindsightResult.bankUrl,
      sharedBank: hindsightResult.sharedBank,
      bankCheck: hindsightResult.bankCheck,
      init: HINDSIGHT_INIT[hindsightResult.status],
      checkedAt: now,
      note: hindsightResult.detail,
    };
  } else {
    // Explicitly clear probe fields: the store merges one level deep, so
    // undefined values overwrite stale results from earlier probes.
    hindsight = {
      bankUrl: undefined,
      sharedBank: undefined,
      bankCheck: undefined,
      init: undefined,
      checkedAt: now,
      note: "Hindsight disabled in memory settings.",
    };
  }

  const graphify = await inspectGraphify({
    rootDirs: [...ctx.rootDirs, ...(input.rootDirs ?? [])],
    endpointUrl: memory.enabled && memory.graphifyEnabled ? memory.graphifyUrl : null,
    enabled: memory.enabled && memory.graphifyEnabled,
    signal: options?.signal,
  });
  const graphifyStatus: ProjectGraphifyStatus = {
    status: graphify.status,
    checkedAt: now,
    hint: graphify.hint,
    graphPath: graphify.graphPath,
  };

  const status = deps.statusStore.update(projectId, { hindsight, graphify: graphifyStatus });
  return { status, memory: memoryConfigEcho(memory), hindsight: hindsightResult, graphify };
}
