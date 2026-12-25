/**
 * Job templates for Continuous Mode: reusable presets (gate policy, priority, debate/review depth,
 * standing instructions, docs) applied when a job is submitted. Built-in templates are always
 * offered; user templates are stored per host and may be limited to one project.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type JobTemplate, JobTemplateSchema, type RunConfig } from "../../shared/contracts";

export const BUILT_IN_TEMPLATES: JobTemplate[] = [
  {
    id: "builtin-quick-fix",
    name: "Quick fix",
    description: "Small, well-understood change: one debate round, one review, auto-approved when green.",
    gatePolicy: "auto_if_green",
    instructions: "Keep the change minimal and focused on the stated problem. Do not refactor unrelated code.",
    knowledgePaths: [],
    referenceUrls: [],
    configOverrides: { maxDebateRounds: 1, maxReviewCycles: 1 },
    builtIn: true,
    commitType: "fix",
  },
  {
    id: "builtin-feature",
    name: "Feature",
    description: "New behaviour: full debate, two review cycles, you approve the plan.",
    gatePolicy: "review_plan",
    instructions: "Cover the change with tests and update user-facing docs when behaviour changes.",
    knowledgePaths: [],
    referenceUrls: [],
    configOverrides: { maxDebateRounds: 3, maxReviewCycles: 2 },
    builtIn: true,
    commitType: "feat",
  },
  {
    id: "builtin-fast",
    name: "Fast",
    description: "Small, low-risk job in about 15 minutes: one plan round, parallel tasks, one review of the whole job, no AnTT proofs. You approve the plan.",
    gatePolicy: "review_plan",
    instructions: "",
    knowledgePaths: [],
    referenceUrls: [],
    configOverrides: { speedMode: "fast" },
    builtIn: true,
  },
  {
    id: "builtin-chore",
    name: "Chore",
    description: "Low-risk maintenance (docs, deps, formatting): no gates.",
    gatePolicy: "full_auto",
    priority: 3,
    instructions: "This is maintenance work: no behaviour changes.",
    knowledgePaths: [],
    referenceUrls: [],
    configOverrides: { maxDebateRounds: 1, maxReviewCycles: 1 },
    builtIn: true,
    commitType: "chore",
  },
  {
    id: "builtin-formal",
    name: "Formal proof",
    description: "Design proved with AnTT before code; you approve plan and result.",
    gatePolicy: "manual",
    instructions: "",
    knowledgePaths: [],
    referenceUrls: [],
    configOverrides: { verification: { mode: "antt" } },
    builtIn: true,
  },
];

function defaultPath(): string {
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(paseoHome, "ade-job-templates.json");
}

export class JobTemplateStore {
  private readonly filePath: string;
  private readonly templates = new Map<string, JobTemplate>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(filePath = defaultPath()) {
    this.filePath = filePath;
  }

  async init(): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(this.filePath, "utf8")) as unknown;
      if (!Array.isArray(parsed)) return;
      for (const item of parsed) {
        const res = JobTemplateSchema.safeParse(item);
        if (res.success && !res.data.builtIn) this.templates.set(res.data.id, res.data);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.error("[ADE] Failed to load job templates:", error);
      }
    }
  }

  /** Templates offered for a project: built-ins, global user templates, and that project's own. */
  list(projectId?: string): JobTemplate[] {
    const user = Array.from(this.templates.values())
      .filter((t) => !t.projectId || !projectId || t.projectId === projectId)
      .sort((a, b) => a.name.localeCompare(b.name));
    return [...BUILT_IN_TEMPLATES.map((t) => structuredClone(t)), ...user.map((t) => structuredClone(t))];
  }

  /** Find by id, or by name (case-insensitive) among templates offered for the project. */
  resolve(ref: string, projectId?: string): JobTemplate | null {
    const key = ref.trim().toLowerCase();
    if (!key) return null;
    const offered = this.list(projectId);
    return (
      offered.find((t) => t.id.toLowerCase() === key) ??
      offered.find((t) => t.name.toLowerCase() === key) ??
      null
    );
  }

  save(input: Omit<JobTemplate, "id" | "builtIn"> & { id?: string }): JobTemplate {
    if (input.id && BUILT_IN_TEMPLATES.some((t) => t.id === input.id)) {
      throw new Error("Built-in templates cannot be changed; save a copy under a new name.");
    }
    const id = input.id ?? `tpl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const template = JobTemplateSchema.parse({ ...input, id });
    delete template.builtIn;
    this.templates.set(id, template);
    void this.persist();
    return structuredClone(template);
  }

  delete(id: string): boolean {
    const existed = this.templates.delete(id);
    if (existed) void this.persist();
    return existed;
  }

  flush(): Promise<void> {
    return this.writeQueue;
  }

  private persist(): Promise<void> {
    const snapshot = JSON.stringify(Array.from(this.templates.values()), null, 2);
    this.writeQueue = this.writeQueue
      .then(async () => {
        await mkdir(path.dirname(this.filePath), { recursive: true });
        const tmp = `${this.filePath}.${process.pid}.tmp`;
        await writeFile(tmp, snapshot, "utf8");
        await rename(tmp, this.filePath);
      })
      .catch((error) => console.error("[ADE] Failed to persist job templates:", error));
    return this.writeQueue;
  }
}

/** Template config under explicit job overrides (explicit wins; verification merged). */
export function mergeTemplateConfig(
  template: Partial<RunConfig>,
  explicit: Partial<RunConfig> | undefined,
): Partial<RunConfig> {
  const merged: Partial<RunConfig> = { ...template, ...(explicit ?? {}) };
  if (template.verification || explicit?.verification) {
    merged.verification = { ...(template.verification ?? {}), ...(explicit?.verification ?? {}) } as RunConfig["verification"];
  }
  return merged;
}
