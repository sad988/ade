import type { PaseoApi, PaseoWorkspaceHandle } from "@getpaseo/client";
import { type AdeRun, isExecutionTarget, type ProjectTargetInput, type WorkspaceTargetInput } from "../../shared/contracts";
import type { AdeRunStore } from "../store";
import { validateRunInputs } from "./run-config";
import { jobBranchPrefix, makeId, runShortId, sanitizeBranchSlug } from "./run-ids";

/** Creates the Paseo workspaces a run works in, and archives them afterwards. */
export class RunWorkspaces {
  private readonly paseo: PaseoApi;
  private readonly store: AdeRunStore;

  constructor(deps: { paseo: PaseoApi; store: AdeRunStore }) {
    this.paseo = deps.paseo;
    this.store = deps.store;
  }

  /** Create one Paseo workspace per execution project (worktree on git, else directory). */
  async materializeProjectTargets(
    runId: string,
    derivedTitle: string,
    projectTargets: ProjectTargetInput[],
    primaryProjectId: string,
  ): Promise<{ targets: WorkspaceTargetInput[]; primaryWorkspaceId?: string; logs: AdeRun["logs"] }> {
    const logs: AdeRun["logs"] = [];
    const createdTargets: WorkspaceTargetInput[] = [];
    let mappedPrimaryWsId: string | undefined;
    const log = (level: "info" | "warn", message: string) =>
      logs.push({ id: makeId("log"), timestamp: new Date().toISOString(), level, message });

    for (const pt of projectTargets) {
      if (!isExecutionTarget(pt)) {
        createdTargets.push({
          workspaceId: `proj:${pt.projectId}`,
          cwd: pt.rootPath,
          name: pt.projectName,
          projectName: pt.projectName,
          isGit: pt.isGit,
          targetRole: "docs_only",
        });
        continue;
      }

      const wsTitle = `[ADE] ${derivedTitle.slice(0, 42)}`;
      const branchName = `${jobBranchPrefix(runId)}${sanitizeBranchSlug(pt.projectName)}`;
      let ws: PaseoWorkspaceHandle | null = null;
      if (pt.isGit) {
        try {
          ws = await this.paseo.workspaces.create({
            title: wsTitle,
            source: {
              kind: "worktree",
              projectId: pt.projectId,
              cwd: pt.rootPath,
              action: "branch-off",
              branchName,
            },
          });
          log("info", `Created new worktree workspace "${ws.name ?? ws.id}" (branch: ${branchName}) for project "${pt.projectName}".`);
        } catch (err) {
          log(
            "warn",
            `Worktree workspace creation failed for "${pt.projectName}" (${err instanceof Error ? err.message : String(err)}); falling back to directory workspace.`,
          );
        }
      }
      if (!ws) {
        ws = await this.paseo.workspaces.create({
          title: wsTitle,
          source: {
            kind: "directory",
            path: pt.rootPath,
            projectId: pt.projectId,
          },
        });
        log("info", `Created new workspace "${ws.name ?? ws.id}" for project "${pt.projectName}".`);
      }

      createdTargets.push({
        workspaceId: ws.id,
        cwd: ws.directory ?? pt.rootPath,
        name: ws.name ?? `${pt.projectName} (${runShortId(runId)})`,
        projectName: pt.projectName,
        isGit: pt.isGit,
        targetRole: "full",
      });
      if (pt.projectId === primaryProjectId) {
        mappedPrimaryWsId = ws.id;
      }
    }
    return { targets: createdTargets, ...(mappedPrimaryWsId ? { primaryWorkspaceId: mappedPrimaryWsId } : {}), logs };
  }

  /** Queue jobs: replace placeholder project targets with real workspaces once the run has a slot. */
  async materializeDeferredTargets(runId: string): Promise<void> {
    const run = this.store.get(runId);
    if (!run?.deferredProjects) return;
    const { projectTargets, primaryProjectId } = run.deferredProjects;
    const materialized = await this.materializeProjectTargets(runId, run.title, projectTargets, primaryProjectId);
    const validated = validateRunInputs({
      goal: run.goal,
      targets: materialized.targets,
      ...(materialized.primaryWorkspaceId ? { primaryWorkspaceId: materialized.primaryWorkspaceId } : {}),
    });
    this.store.mutate(runId, (r) => {
      r.targets = materialized.targets;
      r.createdWorkspaceIds = materialized.targets
        .filter((t) => isExecutionTarget(t) && !t.workspaceId.startsWith("proj:"))
        .map((t) => t.workspaceId);
      if (validated.primaryWorkspaceId) r.primaryWorkspaceId = validated.primaryWorkspaceId;
      else delete r.primaryWorkspaceId;
      r.debateWorkspaceId = validated.debateWorkspaceId;
      delete r.deferredProjects;
      r.logs.push(...materialized.logs);
    });
  }

  async cleanupWorktrees(
    runId: string,
    force = false,
    options: { includeCreatedWorkspaces?: boolean } = {},
  ): Promise<{ archivedWorkspaceIds: string[]; errors: string[] }> {
    const run = this.store.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);

    const archivedWorkspaceIds: string[] = [];
    const errors: string[] = [];

    const uniqueWorktreeIds = Array.from(
      new Set(
        run.executions
          .filter((ex) => ex.isWorktree && ex.executionWorkspaceId)
          .map((ex) => ex.executionWorkspaceId!)
          .concat(options.includeCreatedWorkspaces ? (run.createdWorkspaceIds ?? []) : []),
      ),
    );

    for (const workspaceId of uniqueWorktreeIds) {
      try {
        const ws = this.paseo.workspaces.ref(workspaceId);
        // Archive ADE-owned agents in this worktree first when force=true
        if (force) {
          const agents = await this.paseo.agents.list({
            filter: { workspaceId, includeArchived: false },
            page: { limit: 50 },
          });
          for (const entry of agents.entries) {
            if (entry.agent.labels["ade/run"] === runId) {
              await this.paseo.agents.ref(entry.agent.id).archive().catch(() => {});
            }
          }
        }
        const res = await ws.archive();
        if (res.archivedAt) {
          archivedWorkspaceIds.push(workspaceId);
        } else {
          errors.push(res.error ?? `Workspace ${workspaceId} could not be archived.`);
        }
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }

    this.store.appendLog(
      runId,
      errors.length > 0 ? "warn" : "info",
      `Worktree cleanup archived ${archivedWorkspaceIds.length} workspace(s)${errors.length > 0 ? ` with ${errors.length} error(s)` : ""}.`,
    );

    return { archivedWorkspaceIds, errors };
  }
}
