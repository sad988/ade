import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { WorkspaceProfile, WorkspaceTargetInput } from "../shared/contracts";
import { probeEndpoint } from "./memory";

const PROFILES_FILENAME = "ade-workspaces.json";

export function defaultProfilesPath(): string {
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(paseoHome, PROFILES_FILENAME);
}

const INSTRUCTION_FILE_CANDIDATES = [
  "AGENTS.md",
  "agents.md",
  "CLAUDE.md",
  "claude.md",
  "AGENT.md",
];

const INSTRUCTION_DIRS = [".agents", ".devin", ".claude"];

export interface WorkspaceSignals {
  instructionFiles: string[];
  graphifyGraphPath?: string;
}

/** Detect agent-instruction files and graphify graph presence under a workspace root. */
export async function detectWorkspaceSignals(rootDir: string): Promise<WorkspaceSignals> {
  const instructionFiles: string[] = [];
  const seenInstruction = new Set<string>();

  for (const name of INSTRUCTION_FILE_CANDIDATES) {
    if (seenInstruction.has(name.toLowerCase())) continue;
    const full = path.join(rootDir, name);
    try {
      const info = await stat(full);
      if (info.isFile()) {
        instructionFiles.push(name);
        seenInstruction.add(name.toLowerCase());
      }
    } catch {
      // absent
    }
  }

  for (const dir of INSTRUCTION_DIRS) {
    const dirPath = path.join(rootDir, dir);
    try {
      const entries = await readdir(dirPath, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile() && /\.(md|mdx|txt)$/i.test(entry.name)) {
          instructionFiles.push(path.join(dir, entry.name));
        }
      }
    } catch {
      // absent
    }
  }

  let graphifyGraphPath: string | undefined;
  for (const candidate of [
    path.join(rootDir, "graphify-out", "graph.json"),
    path.join(rootDir, "graphify-out", "manifest.json"),
  ]) {
    try {
      const info = await stat(candidate);
      if (info.isFile()) {
        graphifyGraphPath = candidate;
        break;
      }
    } catch {
      // absent
    }
  }

  return { instructionFiles, graphifyGraphPath };
}

export class WorkspaceProfileStore {
  private readonly filePath: string;
  private readonly profiles = new Map<string, WorkspaceProfile>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(filePath = defaultProfilesPath()) {
    this.filePath = filePath;
  }

  async init(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      for (const item of parsed) {
        if (
          typeof item === "object" &&
          item !== null &&
          typeof (item as WorkspaceProfile).workspaceId === "string"
        ) {
          const profile = item as WorkspaceProfile;
          this.profiles.set(profile.workspaceId, profile);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.error("[ADE] Failed to load workspace profiles:", error);
      }
    }
  }

  list(): WorkspaceProfile[] {
    return Array.from(this.profiles.values()).sort((a, b) =>
      (b.lastRunAt ?? "").localeCompare(a.lastRunAt ?? ""),
    );
  }

  get(workspaceId: string): WorkspaceProfile | null {
    const p = this.profiles.get(workspaceId);
    return p ? structuredClone(p) : null;
  }

  /**
   * Record/refresh a workspace profile after a run starts. Probes memory
   * endpoints and detects instruction files + graphify graph presence. ADE
   * worktrees carry no `graphify-out`; when `projectRootPath` (the Paseo
   * project root) is given, its graph counts too.
   */
  async recordRun(
    target: WorkspaceTargetInput,
    memory: { hindsightUrl: string; graphifyUrl: string } | null,
    runId: string,
    projectRootPath?: string,
  ): Promise<WorkspaceProfile> {
    const signals = await detectWorkspaceSignals(target.cwd).catch(
      () => ({ instructionFiles: [], graphifyGraphPath: undefined }) as WorkspaceSignals,
    );
    let graphifyGraphPath = signals.graphifyGraphPath;
    if (!graphifyGraphPath && projectRootPath?.trim()) {
      const projectSignals = await detectWorkspaceSignals(projectRootPath).catch(() => null);
      graphifyGraphPath = projectSignals?.graphifyGraphPath;
    }

    const [hindsight, graphify] = memory
      ? await Promise.all([
          probeEndpoint(memory.hindsightUrl).catch(() => false),
          probeEndpoint(memory.graphifyUrl).catch(() => false),
        ])
      : [false, false];

    const existing = this.profiles.get(target.workspaceId);
    const now = new Date().toISOString();
    const profile: WorkspaceProfile = {
      workspaceId: target.workspaceId,
      cwd: target.cwd,
      projectName: target.projectName,
      name: target.name,
      isGit: target.isGit,
      instructionFiles: signals.instructionFiles,
      hasGraphifyGraph: Boolean(graphifyGraphPath),
      graphifyGraphPath,
      memoryEndpoints: { hindsight, graphify },
      runCount: (existing?.runCount ?? 0) + 1,
      lastRunAt: now,
    };
    this.profiles.set(target.workspaceId, profile);
    void this.persist();
    return structuredClone(profile);
  }

  private persist(): Promise<void> {
    const snapshot = Array.from(this.profiles.values());
    this.writeQueue = this.writeQueue
      .then(async () => {
        await mkdir(path.dirname(this.filePath), { recursive: true });
        const tmpPath = `${this.filePath}.${process.pid}.tmp`;
        await writeFile(tmpPath, JSON.stringify(snapshot, null, 2), "utf8");
        await rename(tmpPath, this.filePath);
      })
      .catch((error) => {
        console.error("[ADE] Failed to persist workspace profiles:", error);
      });
    return this.writeQueue;
  }

  flush(): Promise<void> {
    return this.writeQueue;
  }
}
