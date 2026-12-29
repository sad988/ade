import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type ImproveState, ImproveStateSchema } from "../../shared/improve";

const FILE_NAME = "ade-improve.json";
const KEEP = { measures: 200, reviews: 100, lessons: 100, changes: 50 } as const;

const defaultPath = (): string => path.join(process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo"), FILE_NAME);

/** What ADE learned from its jobs, in `~/.paseo/ade-improve.json`. */
export class ImproveStore {
  private state: ImproveState = ImproveStateSchema.parse({});
  private writes: Promise<void> = Promise.resolve();
  /** False when the file is there but cannot be read: it is then never overwritten. */
  private writable = true;

  constructor(private readonly filePath = defaultPath()) {}

  async init(): Promise<void> {
    try {
      this.state = ImproveStateSchema.parse(JSON.parse(await readFile(this.filePath, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      this.writable = false;
      console.error("[ADE] Could not read what ADE learned; the file is left as it is:", error);
    }
  }

  get(): ImproveState {
    return structuredClone(this.state);
  }

  mutate(change: (state: ImproveState) => void): void {
    const next = this.get();
    change(next);
    next.measures = next.measures.slice(-KEEP.measures);
    next.reviews = next.reviews.slice(-KEEP.reviews);
    next.lessons = next.lessons.slice(-KEEP.lessons);
    next.changes = next.changes.slice(-KEEP.changes);
    this.state = next;
    this.persist();
  }

  private persist(): void {
    if (!this.writable) return;
    const json = JSON.stringify(this.state, null, 2);
    this.writes = this.writes
      .then(async () => {
        await mkdir(path.dirname(this.filePath), { recursive: true });
        const temporary = `${this.filePath}.${process.pid}.tmp`;
        await writeFile(temporary, json, "utf8");
        await rename(temporary, this.filePath);
      })
      .catch((error) => console.error("[ADE] Could not save what ADE learned:", error));
  }

  flush(): Promise<void> {
    return this.writes;
  }
}
