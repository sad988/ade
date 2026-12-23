import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type ProjectPrefs,
  type ProjectPrefsSaveInput,
  ProjectPrefsSchema,
} from "../shared/contracts";
import { mergeUniqueStrings } from "./docs-reader";

const PROJECT_PREFS_FILENAME = "ade-project-prefs.json";

/** Config groups merged field-by-field on partial save (omitted sub-keys preserved). */
const MERGED_GROUPS = ["debate", "execution", "docScan", "memory", "models"] as const;

export function defaultProjectPrefsPath(): string {
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(paseoHome, PROJECT_PREFS_FILENAME);
}

/**
 * Copy the defined entries of `patch` over `base` (one level deep).
 * `undefined` leaves the base value untouched; `null` deletes the key so the
 * field falls back to the global default again.
 */
function mergeDefined<T extends object>(
  base: T | undefined,
  patch: Record<string, unknown> | undefined,
): T | undefined {
  if (patch === undefined) return base;
  const out: Record<string, unknown> = { ...(base ?? {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete out[key];
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out as T;
}

/**
 * Stores per-project configuration (document paths/URLs plus the Phase 2 config
 * groups: debate, execution & gates, doc scan limits, memory, per-role models)
 * in `~/.paseo/ade-project-prefs.json`.
 *
 * `save` is a strict partial merge: fields absent from the input keep their
 * previously saved values, so callers that only send `knowledgePaths`/
 * `referenceUrls` (e.g. NewRunForm) never wipe the other groups. Group objects
 * (`debate`, `execution`, `docScan`, `memory`, `models`) merge one level deep.
 * Writes are atomic (temp file + rename) and serialized through a per-file
 * queue so back-to-back saves never corrupt or lose updates.
 */
export class ProjectPrefsStore {
  private readonly filePath: string;
  private readonly prefs = new Map<string, ProjectPrefs>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(filePath = defaultProjectPrefsPath()) {
    this.filePath = filePath;
  }

  async init(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      for (const item of parsed) {
        const res = ProjectPrefsSchema.safeParse(item);
        if (!res.success) continue;
        this.prefs.set(res.data.projectId, res.data);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.error("[ADE] Failed to load project preferences:", error);
      }
    }
  }

  list(): ProjectPrefs[] {
    return Array.from(this.prefs.values()).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
  }

  get(projectId: string): ProjectPrefs | null {
    const found = this.prefs.get(projectId);
    return found ? structuredClone(found) : null;
  }

  findByRootPath(rootPath: string): ProjectPrefs | null {
    const normalized = path.resolve(rootPath);
    for (const pref of this.prefs.values()) {
      if (path.resolve(pref.rootPath) === normalized) {
        return structuredClone(pref);
      }
    }
    return null;
  }

  /** Remove a project's saved configuration. Returns true when one existed. */
  delete(projectId: string): boolean {
    const existed = this.prefs.delete(projectId);
    if (existed) void this.persist();
    return existed;
  }

  save(input: ProjectPrefsSaveInput): ProjectPrefs {
    const existing = this.prefs.get(input.projectId) ?? null;
    if (!existing && (!input.projectName || !input.rootPath)) {
      throw new Error(
        `projectName and rootPath are required to create preferences for project ${input.projectId}.`,
      );
    }

    const merged: Record<string, unknown> = { ...(existing ?? {}) };
    if (input.projectName !== undefined) merged.projectName = input.projectName;
    if (input.rootPath !== undefined) merged.rootPath = input.rootPath;
    if (input.knowledgePaths !== undefined) {
      merged.knowledgePaths = mergeUniqueStrings(input.knowledgePaths);
    }
    if (input.referenceUrls !== undefined) {
      merged.referenceUrls = mergeUniqueStrings(input.referenceUrls);
    }
    for (const group of MERGED_GROUPS) {
      const patch = input[group] as Record<string, unknown> | undefined;
      if (patch === undefined) continue;
      merged[group] = mergeDefined(
        existing?.[group] as Record<string, unknown> | undefined,
        patch,
      );
    }

    const pref = ProjectPrefsSchema.parse({
      ...merged,
      projectId: input.projectId,
      updatedAt: new Date().toISOString(),
    });
    this.prefs.set(pref.projectId, pref);
    void this.persist();
    return structuredClone(pref);
  }

  private persist(): Promise<void> {
    const snapshot = Array.from(this.prefs.values());
    this.writeQueue = this.writeQueue
      .then(async () => {
        await mkdir(path.dirname(this.filePath), { recursive: true });
        const tmpPath = `${this.filePath}.${process.pid}.tmp`;
        await writeFile(tmpPath, JSON.stringify(snapshot, null, 2), "utf8");
        await rename(tmpPath, this.filePath);
      })
      .catch((error) => {
        console.error("[ADE] Failed to persist project preferences:", error);
      });
    return this.writeQueue;
  }

  flush(): Promise<void> {
    return this.writeQueue;
  }
}
