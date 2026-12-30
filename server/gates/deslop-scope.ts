/** Which findings of deslop-please belong to a job: those in files it changed. The rest may only show because a tool generated files. */
import { runProcess } from "../process-runner";

export interface DeslopFinding {
  lint: string;
  key: string;
  /** Files the finding names. */
  files: string[];
  /** It names only some of the places. */
  shortened: boolean;
}

const PLACE = /^(\S.*?):\d+:\d+: /;

export function readFinding(value: unknown): DeslopFinding | null {
  if (!value || typeof value !== "object") return null;
  const { lint, key, file, notes } = value as Record<string, unknown>;
  if (typeof lint !== "string" || !lint.trim() || typeof key !== "string" || !key.trim()) return null;
  const lines = Array.isArray(notes) ? notes.filter((note): note is string => typeof note === "string") : [];
  const files = [typeof file === "string" ? file : "", ...lines.map((line) => PLACE.exec(line)?.[1] ?? "")].filter(Boolean);
  return { lint: lint.trim(), key: key.trim(), files: [...new Set(files)], shortened: lines.some((line) => /^and \d+ more /.test(line)) };
}

/** Files changed since `base`, new ones included; with `addedOnly`, only files added since `base`. Not what the job made only to check itself. */
export async function changedSince(cwd: string, base: string, addedOnly = false): Promise<string[]> {
  const lists = await Promise.all(
    [
      ["diff", "--name-only", "--relative", "-z", ...(addedOnly ? ["--no-renames", "--diff-filter=A"] : []), base],
      ["ls-files", "--others", "--exclude-standard", "-z"],
    ].map(async (args) => {
      const res = await runProcess("git", args, { cwd, timeoutMs: 60_000 });
      if (res.outcome !== "accepted") throw new Error(`git ${args[0]} failed in ${cwd}: ${res.stderr.trim() || res.outcome}`);
      return res.stdout.split("\0").filter(Boolean);
    }),
  );
  return [...new Set(lists.flat())].filter((file) => !`/${file}`.includes("/.artifacts/"));
}

/** `core.vn.company.sales.model` lies in `core/src/main/java/vn/company/sales/model/`, `web/app/sales` in `app/sales/`. */
function liesIn(module: string, file: string): boolean {
  const end = module.split(/::|[./]/).filter(Boolean).slice(1).slice(-3).join("/");
  return end === "" || `/${file}`.includes(`/${end}/`) || `/${file}`.includes(`/${end}.`);
}

export function concerns(finding: DeslopFinding, changed: readonly string[]): boolean {
  const { key, files, shortened } = finding;
  if (files.some((file) => changed.includes(file))) return true;
  const modules = key.split(",");
  // The place in a changed file may be among those left out.
  if (files.length > 0) return shortened && (modules.length === 1 || changed.some((file) => modules.some((module) => liesIn(module, file))));
  if (key.endsWith("/")) return changed.some((file) => file.startsWith(key));
  return changed.some((file) => file === key || liesIn(key, file));
}

/**
 * Whether a flow owns a finding: a one-module key naming a file of `mine` goes to `mine` unless it
 * names a file of `pending`; otherwise `mine` must concern it and `pending` must not.
 */
export function chargedTo(finding: DeslopFinding, mine: readonly string[], pending: readonly string[]): boolean {
  const single = finding.key.split(",").length === 1;
  if (single && finding.files.some((file) => mine.includes(file))) return !finding.files.some((file) => pending.includes(file));
  return concerns(finding, mine) && !concerns(finding, pending);
}
