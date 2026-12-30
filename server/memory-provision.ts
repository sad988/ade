/**
 * Gives a project the memory every job uses: its own bank in the host's project table and a code
 * graph. Both are made by the host's own tools (`mem`, `graphify`), once per project. Whatever goes
 * wrong is reported and never stops a job.
 */
import { appendFile, mkdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { lookupProjectBank } from "./bank-table";
import { defaultExec, type ExecFn } from "./continuous-extras";

export interface MemoryNote {
  level: "info" | "warn";
  message: string;
}

const REGISTER_TIMEOUT_MS = 60_000;
/** The first graph of a big project takes minutes. */
const GRAPH_TIMEOUT_MS = 15 * 60_000;
const GRAPH_FOLDER = "graphify-out";
/** Where a project has its code graph, seen from its root. */
export const GRAPH_FILE = path.join(GRAPH_FOLDER, "graph.json");

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === "ENOENT";

/** The failure in one line, without the command it repeats. */
function reasonOf(error: unknown): string {
  const { stderr, message } = error as { stderr?: string; message?: string };
  const lines = (stderr?.trim() || message || String(error)).split("\n").map((line) => line.trim()).filter(Boolean);
  return (lines.at(-1) ?? "không rõ lý do").slice(0, 300);
}

/** The daemon does not always have `~/.local/bin` in its PATH. */
async function run(exec: ExecFn, command: string, args: string[], cwd: string, timeoutMs: number): Promise<void> {
  try {
    await exec(command, args, { cwd, timeoutMs });
  } catch (error) {
    if (!isMissing(error) || command.includes(path.sep)) throw error;
    await exec(path.join(os.homedir(), ".local", "bin", command), args, { cwd, timeoutMs });
  }
}

async function provideBank(root: string, exec: ExecFn): Promise<MemoryNote | null> {
  const before = lookupProjectBank(root).kind;
  if (before === "bank") return null;
  try {
    await run(exec, process.env.ADE_MEM_COMMAND ?? "mem", ["register", root], root, REGISTER_TIMEOUT_MS);
  } catch (error) {
    // Without a table and without the tool, the bank is named after the folder.
    if (before === "no_table" && isMissing(error)) return null;
    return { level: "warn", message: `Chưa tạo được bank Hindsight cho dự án: ${reasonOf(error)}` };
  }
  const after = lookupProjectBank(root);
  return after.kind === "bank"
    ? { level: "info", message: `Đã thêm dự án vào bảng bộ nhớ, bank "${after.bank}".` }
    : { level: "warn", message: "Lệnh `mem register` đã chạy nhưng dự án vẫn chưa có bank." };
}

/** The graph is made for this machine only, so it stays out of the project's commits. */
async function keepOutOfGit(root: string, exec: ExecFn): Promise<void> {
  const git = async (...args: string[]) => (await exec("git", ["-C", root, ...args], { cwd: root, timeoutMs: 15_000 })).stdout.trim();
  const ignored = await git("check-ignore", GRAPH_FILE).catch(() => "");
  if (ignored) return;
  const common = await git("rev-parse", "--git-common-dir").catch(() => "");
  if (!common) return;
  const info = path.join(path.resolve(root, common), "info");
  await mkdir(info, { recursive: true });
  await appendFile(path.join(info, "exclude"), `\n${GRAPH_FOLDER}/\n`);
}

/**
 * Makes the graph of a project, or brings it up to date: Graphify compares the files with those of the last time and reads
 * only what was added, changed or deleted. Resolves with the reason when it fails.
 */
export async function updateGraph(root: string, exec: ExecFn): Promise<string | null> {
  try {
    // As `.`, the graph does not record where the project is on this machine; the Graphify server sees it elsewhere.
    await run(exec, process.env.ADE_GRAPHIFY_COMMAND ?? "graphify", ["update", "."], root, GRAPH_TIMEOUT_MS);
    return null;
  } catch (error) {
    return isMissing(error) ? "máy chưa cài lệnh `graphify`" : reasonOf(error);
  }
}

async function provideGraph(root: string, exec: ExecFn): Promise<MemoryNote | null> {
  const graph = path.join(root, GRAPH_FILE);
  const exists = () => stat(graph).then((entry) => entry.isFile(), () => false);
  if (await exists()) return null;
  const failure = await keepOutOfGit(root, exec).then(() => updateGraph(root, exec), reasonOf);
  if (failure) return { level: "warn", message: `Chưa tạo được đồ thị code cho dự án: ${failure}` };
  return (await exists())
    ? { level: "info", message: `Đã tạo đồ thị code tại ${graph}.` }
    : { level: "warn", message: "Lệnh `graphify update` đã chạy nhưng chưa có đồ thị code." };
}

/** Jobs of one project that start together wait for the same work. */
const underway = new Map<string, Promise<MemoryNote[]>>();

export function provisionProjectMemory(projectRoot: string, exec: ExecFn = defaultExec, signal?: AbortSignal): Promise<MemoryNote[]> {
  const root = path.resolve(projectRoot);
  let work = underway.get(root);
  if (!work) {
    work = (async () => [await provideBank(root, exec), await provideGraph(root, exec)].filter((note) => note !== null))().finally(() =>
      underway.delete(root),
    );
    underway.set(root, work);
  }
  if (!signal) return work;
  // A canceled job stops waiting; the graph is still finished for the next one.
  return new Promise((resolve, reject) => {
    const stop = () => resolve([]);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}
