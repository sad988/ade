import { readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * The host's project → Hindsight bank table, shared with the `mem` working
 * memory (`~/.config/mem/projects.json`, or `$MEM_REGISTRY`).
 *
 * - `bank`: the project is listed with this bank.
 * - `unlisted`: the table exists but does not cover the project (or cannot be
 *   parsed) — no bank may be guessed from the directory name.
 * - `no_table`: the host has no table; callers keep the slug rule.
 */
export type BankLookup =
  | { kind: "bank"; bank: string }
  | { kind: "unlisted" }
  | { kind: "no_table" };

function realOrResolved(p: string): string {
  const abs = path.resolve(p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

export function lookupProjectBank(projectRoot: string): BankLookup {
  const file = process.env.MEM_REGISTRY || path.join(os.homedir(), ".config", "mem", "projects.json");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "no_table" } : { kind: "unlisted" };
  }
  let projects: unknown;
  try {
    projects = (JSON.parse(text) as { projects?: unknown } | null)?.projects;
  } catch {
    return { kind: "unlisted" };
  }
  if (!Array.isArray(projects)) return { kind: "unlisted" };

  const target = realOrResolved(projectRoot);
  let best: { length: number; bank: string } | null = null;
  for (const entry of projects as Array<{ root?: unknown; bank?: unknown } | null>) {
    if (typeof entry?.root !== "string" || typeof entry.bank !== "string" || !entry.bank.trim()) continue;
    const root = realOrResolved(entry.root);
    if (target !== root && !target.startsWith(root + path.sep)) continue;
    if (!best || root.length > best.length) best = { length: root.length, bank: entry.bank.trim() };
  }
  return best ? { kind: "bank", bank: best.bank } : { kind: "unlisted" };
}
