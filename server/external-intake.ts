/**
 * External intake for Continuous Mode (opt-in, read-only).
 *
 * - GitHub: open issues with a label, listed with the `gh` CLI in each git project root (gh resolves
 *   the repository from the checkout's remote and uses the user's own gh login).
 * - Linear: issues with a label, read through the Linear GraphQL API with an API key, mapped to
 *   projects by team key ("ENG=/path/to/repo").
 *
 * ADE never writes back to GitHub or Linear. Each item is queued once (seen keys are persisted).
 * Labels `ade:p0`…`ade:p9` set the priority and `ade:manual` / `ade:review_plan` /
 * `ade:auto_if_green` / `ade:full_auto` set the gate policy.
 */
import path from "node:path";
import { type GatePolicy, GatePolicySchema } from "../shared/contracts";
import type { ExecFn } from "./continuous-extras";

export interface ExternalJob {
  key: string;
  source: "github" | "linear";
  title: string;
  goal: string;
  url: string;
  projectPath: string;
  priority?: number;
  gatePolicy?: GatePolicy;
  submittedBy?: string;
}

/** Priority / gate policy from `ade:p7`, `ade:full_auto` style labels. */
export function hintsFromLabels(labels: readonly string[]): { priority?: number; gatePolicy?: GatePolicy } {
  const out: { priority?: number; gatePolicy?: GatePolicy } = {};
  for (const raw of labels) {
    const label = raw.trim().toLowerCase();
    const p = /^ade:p([0-9])$/.exec(label);
    if (p) out.priority = Number(p[1]);
    const g = /^ade:([a-z_]+)$/.exec(label);
    if (g) {
      const parsed = GatePolicySchema.safeParse(g[1]);
      if (parsed.success) out.gatePolicy = parsed.data;
    }
  }
  return out;
}

const MAX_BODY = 12_000;

export async function fetchGithubIssues(input: {
  roots: readonly string[];
  label: string;
  exec: ExecFn;
  onError?: (root: string, message: string) => void;
}): Promise<ExternalJob[]> {
  const jobs: ExternalJob[] = [];
  for (const root of input.roots) {
    let stdout: string;
    try {
      ({ stdout } = await input.exec(
        "gh",
        ["issue", "list", "--label", input.label, "--state", "open", "--limit", "20", "--json", "number,title,body,url,labels,author"],
        { cwd: root, timeoutMs: 30_000 },
      ));
    } catch (error) {
      input.onError?.(root, error instanceof Error ? error.message : String(error));
      continue;
    }
    let issues: unknown;
    try {
      issues = JSON.parse(stdout);
    } catch {
      input.onError?.(root, "gh returned non-JSON output");
      continue;
    }
    if (!Array.isArray(issues)) continue;
    for (const raw of issues) {
      const issue = raw as {
        number?: number;
        title?: string;
        body?: string;
        url?: string;
        labels?: { name?: string }[];
        author?: { login?: string };
      };
      if (typeof issue.number !== "number" || !issue.url) continue;
      const labels = (issue.labels ?? []).map((l) => l.name ?? "").filter(Boolean);
      jobs.push({
        key: `github:${issue.url}`,
        source: "github",
        title: `#${issue.number} ${issue.title ?? ""}`.trim().slice(0, 120),
        goal: `${(issue.body ?? "").trim().slice(0, MAX_BODY) || issue.title || ""}\n\nGitHub issue: ${issue.url}`,
        url: issue.url,
        projectPath: root,
        ...hintsFromLabels(labels),
        ...(issue.author?.login ? { submittedBy: `github @${issue.author.login}` } : {}),
      });
    }
  }
  return jobs;
}

/** "ENG=/path/to/repo" entries → map of team key (upper case) to absolute path. */
export function parseTeamProjects(entries: readonly string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of entries) {
    const idx = entry.indexOf("=");
    if (idx <= 0) continue;
    const key = entry.slice(0, idx).trim().toUpperCase();
    const p = entry.slice(idx + 1).trim();
    if (key && p) map.set(key, path.resolve(p));
  }
  return map;
}

export type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

const LINEAR_QUERY = `query AdeIssues($label: String!) {
  issues(first: 30, filter: { labels: { name: { eqIgnoreCase: $label } }, state: { type: { in: ["backlog", "unstarted", "started"] } } }) {
    nodes { identifier title description url team { key } labels { nodes { name } } creator { name } }
  }
}`;

export async function fetchLinearIssues(input: {
  apiKey: string;
  label: string;
  teamProjects: Map<string, string>;
  fetch: FetchFn;
  onError?: (message: string) => void;
}): Promise<ExternalJob[]> {
  let res;
  try {
    res = await input.fetch("https://api.linear.app/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: input.apiKey },
      body: JSON.stringify({ query: LINEAR_QUERY, variables: { label: input.label } }),
    });
  } catch (error) {
    input.onError?.(error instanceof Error ? error.message : String(error));
    return [];
  }
  if (!res.ok) {
    input.onError?.(`Linear API returned HTTP ${res.status}`);
    return [];
  }
  const data = (await res.json()) as {
    data?: { issues?: { nodes?: unknown[] } };
    errors?: { message?: string }[];
  };
  if (data.errors?.length) {
    input.onError?.(data.errors.map((e) => e.message).join("; "));
    return [];
  }
  const jobs: ExternalJob[] = [];
  for (const raw of data.data?.issues?.nodes ?? []) {
    const n = raw as {
      identifier?: string;
      title?: string;
      description?: string;
      url?: string;
      team?: { key?: string };
      labels?: { nodes?: { name?: string }[] };
      creator?: { name?: string };
    };
    if (!n.identifier || !n.url) continue;
    const projectPath = input.teamProjects.get((n.team?.key ?? "").toUpperCase());
    if (!projectPath) {
      input.onError?.(`Linear issue ${n.identifier}: team ${n.team?.key ?? "?"} has no project mapping (linearTeamProjects).`);
      continue;
    }
    jobs.push({
      key: `linear:${n.identifier}`,
      source: "linear",
      title: `${n.identifier} ${n.title ?? ""}`.trim().slice(0, 120),
      goal: `${(n.description ?? "").trim().slice(0, MAX_BODY) || n.title || ""}\n\nLinear issue: ${n.url}`,
      url: n.url,
      projectPath,
      ...hintsFromLabels((n.labels?.nodes ?? []).map((l) => l.name ?? "")),
      ...(n.creator?.name ? { submittedBy: `linear ${n.creator.name}` } : {}),
    });
  }
  return jobs;
}
