import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HindsightBankCheck } from "./memory";

const MEMORY_STATUS_FILENAME = "ade-project-memory-status.json";

/** Honest Graphify states: ready | missing | unavailable (never "registered"). */
export type GraphifyMemoryStatus = "ready" | "missing" | "unavailable";

export interface ProjectHindsightStatus {
  /** Effective bank URL last probed (shared hindsightUrl or an opted-in bank override). */
  bankUrl?: string;
  /** True when the shared configured hindsightUrl is used (projects isolated by tags). */
  sharedBank?: boolean;
  /** Last `get_bank` classification. */
  bankCheck?: HindsightBankCheck;
  /** Result of the last ensure attempt. */
  init?: "none" | "updated" | "skipped" | "failed";
  checkedAt?: string;
  note?: string;
}

export interface ProjectGraphifyStatus {
  status: GraphifyMemoryStatus;
  checkedAt?: string;
  hint?: string;
  /** Local graph file detected (graphify-out/graph.json or manifest.json). */
  graphPath?: string;
}

/**
 * Runtime probe/init status for a project's memory integrations. Deliberately
 * separate from `ade-project-prefs.json`: prefs saves must never overwrite
 * probe results, and status writes must never touch user configuration.
 */
export interface ProjectMemoryStatus {
  projectId: string;
  hindsight?: ProjectHindsightStatus;
  graphify?: ProjectGraphifyStatus;
  updatedAt: string;
}

export function defaultMemoryStatusPath(): string {
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(paseoHome, MEMORY_STATUS_FILENAME);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const BANK_CHECKS = new Set<HindsightBankCheck>([
  "okWithMission",
  "okEmpty",
  "error",
  "unknownShape",
]);
const GRAPHIFY_STATUSES = new Set<GraphifyMemoryStatus>(["ready", "missing", "unavailable"]);
const INIT_STATES = new Set(["none", "updated", "skipped", "failed"]);

function parseHindsight(value: unknown): ProjectHindsightStatus | undefined {
  if (!isRecord(value)) return undefined;
  const out: ProjectHindsightStatus = {};
  if (typeof value.bankUrl === "string") out.bankUrl = value.bankUrl;
  if (typeof value.sharedBank === "boolean") out.sharedBank = value.sharedBank;
  if (typeof value.bankCheck === "string" && BANK_CHECKS.has(value.bankCheck as HindsightBankCheck)) {
    out.bankCheck = value.bankCheck as HindsightBankCheck;
  }
  if (typeof value.init === "string" && INIT_STATES.has(value.init)) {
    out.init = value.init as ProjectHindsightStatus["init"];
  }
  if (typeof value.checkedAt === "string") out.checkedAt = value.checkedAt;
  if (typeof value.note === "string") out.note = value.note;
  return out;
}

function parseGraphify(value: unknown): ProjectGraphifyStatus | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.status !== "string" || !GRAPHIFY_STATUSES.has(value.status as GraphifyMemoryStatus)) {
    return undefined;
  }
  const out: ProjectGraphifyStatus = { status: value.status as GraphifyMemoryStatus };
  if (typeof value.checkedAt === "string") out.checkedAt = value.checkedAt;
  if (typeof value.hint === "string") out.hint = value.hint;
  if (typeof value.graphPath === "string") out.graphPath = value.graphPath;
  return out;
}

function parseStatus(value: unknown): ProjectMemoryStatus | null {
  if (!isRecord(value)) return null;
  if (typeof value.projectId !== "string" || !value.projectId) return null;
  const out: ProjectMemoryStatus = {
    projectId: value.projectId,
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : new Date(0).toISOString(),
  };
  const hindsight = parseHindsight(value.hindsight);
  if (hindsight) out.hindsight = hindsight;
  const graphify = parseGraphify(value.graphify);
  if (graphify) out.graphify = graphify;
  return out;
}

/**
 * Persists per-project memory probe/init status in
 * `~/.paseo/ade-project-memory-status.json` (override with `PASEO_HOME`).
 *
 * Writes are atomic (temp file + rename) and serialized through a per-file
 * queue, mirroring `ProjectPrefsStore`, so concurrent/back-to-back updates on
 * the same file never corrupt or lose entries.
 */
export class ProjectMemoryStatusStore {
  private readonly filePath: string;
  private readonly statuses = new Map<string, ProjectMemoryStatus>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(filePath = defaultMemoryStatusPath()) {
    this.filePath = filePath;
  }

  async init(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      for (const item of parsed) {
        const status = parseStatus(item);
        if (status) this.statuses.set(status.projectId, status);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.error("[ADE] Failed to load project memory status:", error);
      }
    }
  }

  list(): ProjectMemoryStatus[] {
    return Array.from(this.statuses.values()).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
  }

  get(projectId: string): ProjectMemoryStatus | null {
    const found = this.statuses.get(projectId);
    return found ? structuredClone(found) : null;
  }

  delete(projectId: string): boolean {
    const existed = this.statuses.delete(projectId);
    if (existed) void this.persist();
    return existed;
  }

  /**
   * Merge a partial status update for a project. `hindsight`/`graphify`
   * sub-objects merge one level deep so a Graphify-only probe never wipes a
   * previously recorded Hindsight result.
   */
  update(projectId: string, patch: Omit<ProjectMemoryStatus, "projectId" | "updatedAt">): ProjectMemoryStatus {
    const existing = this.statuses.get(projectId);
    const merged: ProjectMemoryStatus = {
      projectId,
      hindsight: patch.hindsight !== undefined
        ? { ...(existing?.hindsight ?? {}), ...patch.hindsight }
        : existing?.hindsight,
      graphify: patch.graphify !== undefined
        ? { ...(existing?.graphify ?? {}), ...patch.graphify }
        : existing?.graphify,
      updatedAt: new Date().toISOString(),
    };
    this.statuses.set(projectId, merged);
    void this.persist();
    return structuredClone(merged);
  }

  private persist(): Promise<void> {
    const snapshot = Array.from(this.statuses.values());
    this.writeQueue = this.writeQueue
      .then(async () => {
        await mkdir(path.dirname(this.filePath), { recursive: true });
        const tmpPath = `${this.filePath}.${process.pid}.tmp`;
        await writeFile(tmpPath, JSON.stringify(snapshot, null, 2), "utf8");
        await rename(tmpPath, this.filePath);
      })
      .catch((error) => {
        console.error("[ADE] Failed to persist project memory status:", error);
      });
    return this.writeQueue;
  }

  flush(): Promise<void> {
    return this.writeQueue;
  }
}
