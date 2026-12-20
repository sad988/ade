import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type ProjectPrefs, ProjectPrefsSchema } from "../shared/contracts";
import { mergeUniqueStrings } from "./docs-reader";

const PROJECT_PREFS_FILENAME = "ade-project-prefs.json";

export function defaultProjectPrefsPath(): string {
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(paseoHome, PROJECT_PREFS_FILENAME);
}

/**
 * Stores per-project default document locations (knowledgePaths & referenceUrls)
 * so creating future runs for a project automatically pre-fills them.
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

  save(input: {
    projectId: string;
    projectName: string;
    rootPath: string;
    knowledgePaths: string[];
    referenceUrls: string[];
  }): ProjectPrefs {
    const pref: ProjectPrefs = {
      projectId: input.projectId,
      projectName: input.projectName,
      rootPath: input.rootPath,
      knowledgePaths: mergeUniqueStrings(input.knowledgePaths),
      referenceUrls: mergeUniqueStrings(input.referenceUrls),
      updatedAt: new Date().toISOString(),
    };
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
