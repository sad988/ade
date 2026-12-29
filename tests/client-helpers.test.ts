import { describe, expect, it } from "vitest";
import {
  buildSpecSubmission,
  graphifyPathMappingsToText,
  isTerminalRunStatus,
  matchesWorkspaceFilter,
  parseGraphifyPathMappingsText,
  reconcileTargetsAndPrimary,
  type WorkspaceCardSnapshot,
} from "../client/lib/ade-helpers";
import { projectBankSlugForPath, providerOfModelId, sharedPair } from "../shared/project-config";
import type { ProviderOption, SpecDocument, WorkspaceTargetInput } from "../shared/contracts";
import { resolveDebatePair } from "../shared/role-models";

describe("ADE client helpers", () => {
  it("auto-reassigns primaryWorkspaceId when primary is deselected or demoted to docs_only", () => {
    const t1: WorkspaceTargetInput = {
      workspaceId: "wks_1",
      cwd: "/tmp/a",
      name: "a",
      projectName: "proj",
      isGit: true,
      targetRole: "full",
    };
    const t2: WorkspaceTargetInput = {
      workspaceId: "wks_2",
      cwd: "/tmp/b",
      name: "b",
      projectName: "proj",
      isGit: false,
      targetRole: "docs_only",
    };
    const t3: WorkspaceTargetInput = {
      workspaceId: "wks_3",
      cwd: "/tmp/c",
      name: "c",
      projectName: "proj",
      isGit: true,
      targetRole: "full",
    };

    // Keeps current full primary
    expect(reconcileTargetsAndPrimary([t1, t2, t3], "wks_3").primaryWorkspaceId).toBe("wks_3");

    // Demoting wks_1 to docs_only skips docs_only wks_2 and assigns wks_3
    const demoted = reconcileTargetsAndPrimary(
      [{ ...t1, targetRole: "docs_only" }, t2, t3],
      "wks_1",
    );
    expect(demoted.primaryWorkspaceId).toBe("wks_3");

    // Deselecting primary wks_1 skips docs_only wks_2 and assigns wks_3
    const deselected = reconcileTargetsAndPrimary([t2, t3], "wks_1");
    expect(deselected.primaryWorkspaceId).toBe("wks_3");

    // When only docs_only targets remain, primaryWorkspaceId becomes undefined
    expect(reconcileTargetsAndPrimary([t2], "wks_2").primaryWorkspaceId).toBeUndefined();
    expect(reconcileTargetsAndPrimary([], "wks_1").primaryWorkspaceId).toBeUndefined();
  });

  it("treats empty spec markdown as null spec and omitted specSeed", () => {
    const emptyRes = buildSpecSubmission({
      runTitle: "My Run",
      specTitle: "Ignored",
      specMarkdown: "   \n  ",
    });
    expect(emptyRes.specSeed).toBeUndefined();
    expect(emptyRes.spec).toBeNull();

    const existingSpec: SpecDocument = {
      id: "spec-1",
      title: "Initial Spec",
      markdown: "# Old",
      status: "ready",
      version: 2,
      updatedAt: "2026-12-18T00:00:00.000Z",
      source: "generated",
    };

    const updatedRes = buildSpecSubmission({
      runTitle: "My Run",
      specTitle: "Updated Spec",
      specMarkdown: "# Updated",
      existingSpec,
      now: "2026-12-18T01:00:00.000Z",
    });
    expect(updatedRes.specSeed).toEqual({
      title: "Updated Spec",
      markdown: "# Updated",
    });
    expect(updatedRes.spec).toEqual({
      id: "spec-1",
      title: "Updated Spec",
      markdown: "# Updated",
      status: "ready",
      version: 3,
      updatedAt: "2026-12-18T01:00:00.000Z",
      source: "user",
    });
  });

  it("filters workspace snapshots by search, repo kind, pinned state, and status", () => {
    const baseSnap: WorkspaceCardSnapshot = {
      workspaceId: "wks_wt",
      cwd: "/tmp/repo-wt",
      name: "feature-auth",
      projectName: "backend-api",
      isGit: true,
      branch: "feat/oauth",
      kind: "worktree",
      projectKind: "git",
      status: "running",
      indicator: "running",
      directory: "/tmp/repo-wt",
      labels: ["priority", "auth"],
      pinnedAt: "2026-12-18T00:00:00.000Z",
    };

    expect(
      matchesWorkspaceFilter(baseSnap, {
        search: "oauth",
        repo: "worktree",
        pinnedOnly: true,
        status: "running",
      }),
    ).toBe(true);

    expect(
      matchesWorkspaceFilter(baseSnap, {
        search: "#auth".slice(1),
        repo: "git",
        pinnedOnly: true,
        status: "all",
      }),
    ).toBe(true);

    expect(
      matchesWorkspaceFilter(baseSnap, {
        search: "",
        repo: "non_git",
        pinnedOnly: false,
        status: "all",
      }),
    ).toBe(false);

    expect(
      matchesWorkspaceFilter(
        { ...baseSnap, pinnedAt: null },
        {
          search: "",
          repo: "all",
          pinnedOnly: true,
          status: "all",
        },
      ),
    ).toBe(false);

    expect(
      matchesWorkspaceFilter(baseSnap, {
        search: "",
        repo: "all",
        pinnedOnly: false,
        status: "failed",
      }),
    ).toBe(false);
  });

  it("identifies terminal run statuses eligible for edit and rerun", () => {
    expect(isTerminalRunStatus("completed")).toBe(true);
    expect(isTerminalRunStatus("failed")).toBe(true);
    expect(isTerminalRunStatus("canceled")).toBe(true);
    expect(isTerminalRunStatus("queued")).toBe(false);
    expect(isTerminalRunStatus("reading_docs")).toBe(false);
    expect(isTerminalRunStatus("debating")).toBe(false);
    expect(isTerminalRunStatus("executing")).toBe(false);
    expect(isTerminalRunStatus("awaiting_final_approval")).toBe(false);
  });

});

import { COMMIT_TYPE_OPTIONS, dependencyWaitTitles, importRequestFromText, queueSections, relativeTime } from "../client/lib/queue-helpers";
import type { AdeRunSummary } from "../shared/contracts";

describe("queue helpers (Continuous Mode)", () => {
  const summary = (id: string, status: AdeRunSummary["status"], extra: Partial<AdeRunSummary> = {}): AdeRunSummary => ({
    id,
    title: id,
    goal: id,
    status,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    targetCount: 1,
    targetNames: ["p/w"],
    currentRound: 0,
    consensusReached: false,
    taskCount: 0,
    completedTaskCount: 0,
    hasPendingGate: false,
    ...extra,
  });

  it("splits runs into working / waiting / gates and follows the scheduler order", () => {
    const runs = [
      summary("a", "queued", { priority: 2, queuedAt: "2026-12-20T00:00:01.000Z" }),
      summary("b", "queued", { priority: 9, queuedAt: "2026-12-20T00:00:02.000Z" }),
      summary("c", "executing", { startedAt: "2026-12-20T00:01:00.000Z" }),
      summary("d", "awaiting_final_approval", { hasPendingGate: true }),
      summary("e", "completed"),
      // Approved at the gate, now waiting for a slot.
      summary("f", "awaiting_final_approval", { hasPendingGate: false, priority: 1 }),
    ];
    const fallback = queueSections(runs, null);
    expect(fallback.waiting.map((r) => r.id)).toEqual(["b", "a", "f"]);
    expect(fallback.working.map((r) => r.id)).toEqual(["c"]);
    expect(fallback.gates.map((r) => r.id)).toEqual(["d"]);

    const ordered = queueSections(runs, {
      paused: false,
      consecutiveFailures: 0,
      maxActiveRuns: 1,
      activeRunIds: ["c"],
      waitingRunIds: ["f", "a", "b"],
      waitingOnDependencyRunIds: [],
      gateRunIds: ["d"],
      engineReady: true,
    });
    expect(ordered.waiting.map((r) => r.id)).toEqual(["f", "a", "b"]);
  });

  it("formats relative times", () => {
    const now = Date.parse("2026-12-20T12:00:00.000Z");
    expect(relativeTime("2026-12-20T11:59:50.000Z", now)).toBe("vừa xong");
    expect(relativeTime("2026-12-20T11:55:00.000Z", now)).toBe("5 phút trước");
    expect(relativeTime("2026-12-20T09:00:00.000Z", now)).toBe("3 giờ trước");
    expect(relativeTime("2026-12-17T12:00:00.000Z", now)).toBe("3 ngày trước");
    expect(relativeTime("nope", now)).toBe("");
  });

  it("resolves dependency wait titles for queue rows, falling back to the run id", () => {
    const run = summary("b", "queued");
    const queue = {
      paused: false,
      consecutiveFailures: 0,
      maxActiveRuns: 6,
      activeRunIds: ["a"],
      waitingRunIds: [],
      waitingOnDependencyRunIds: [
        { runId: "b", waitingOnRunIds: ["a", "archived_pred"] },
        { runId: "other", waitingOnRunIds: ["a"] },
      ],
      gateRunIds: [],
      engineReady: true,
    };
    const titles = new Map([["a", "First job"]]);
    expect(dependencyWaitTitles(run, queue, (id) => titles.get(id))).toEqual(["First job", "archived_pred"]);
    expect(dependencyWaitTitles(summary("other", "queued"), queue, (id) => titles.get(id))).toEqual(["First job"]);
    expect(dependencyWaitTitles(summary("c", "queued"), queue, (id) => titles.get(id))).toEqual([]);
    expect(dependencyWaitTitles(run, null, (id) => titles.get(id))).toEqual([]);
  });

});

describe("import box", () => {
  it("treats a single path-like line as a host file, anything else as content", () => {
    expect(importRequestFromText("  ", null)).toBeNull();
    expect(importRequestFromText("/home/me/backlog.csv", null)).toEqual({ path: "/home/me/backlog.csv" });
    expect(importRequestFromText("~/jobs.json", "json")).toEqual({ path: "~/jobs.json", format: "json" });
    expect(importRequestFromText("./todo.md", null)).toEqual({ path: "./todo.md" });
    expect(importRequestFromText("title,goal\nA,B", "csv")).toEqual({ content: "title,goal\nA,B", format: "csv" });
    expect(importRequestFromText("/not-a-job-file.txt", null)).toEqual({ content: "/not-a-job-file.txt" });
    expect(COMMIT_TYPE_OPTIONS[0]).toEqual({ value: null, label: "Tự động" });
  });
});

import { summarizeMemoryStatus } from "../client/lib/memory-status";
import type { ProjectMemoryStatus, ProjectPrefs } from "../shared/contracts";

describe("memory status", () => {
  it("sums the last check up in one line", () => {
    const status: ProjectMemoryStatus = {
      projectId: "prj_1",
      hindsight: { bankCheck: "okWithMission", sharedBank: true },
      graphify: { status: "missing" },
      updatedAt: "2026-12-20T00:00:00.000Z",
    };
    expect(summarizeMemoryStatus(status)).toBe("Hindsight ngân hàng sẵn sàng, chưa có đồ thị code");
    expect(summarizeMemoryStatus({ projectId: "prj_1", updatedAt: status.updatedAt })).toBeNull();
    expect(summarizeMemoryStatus(null)).toBeNull();
  });
});

import {
  configLinesToList,
  pickerValueToRoleSelection,
  projectConfigFormFromPrefs,
  projectConfigFormToSaveInput,
  roleSelectionPickerValue,
  criticSwap,
  sharedPairNote,
  type ProjectConfigFormState,
} from "../client/lib/project-config-form";

describe("project config form helpers", () => {
  const pref = (overrides: Partial<ProjectPrefs> = {}): ProjectPrefs => ({
    projectId: "prj_1",
    projectName: "Demo",
    rootPath: "/tmp/demo",
    knowledgePaths: [],
    updatedAt: "2026-12-20T00:00:00.000Z",
    ...overrides,
  });
  const ids = { projectId: "prj_1", projectName: "Demo", rootPath: "/tmp/demo" };

  it("saves an empty form as no documents and no models", () => {
    expect(projectConfigFormToSaveInput(projectConfigFormFromPrefs(null), ids)).toEqual({ ...ids, code: "", knowledgePaths: [] });
  });

  it("carries code, documents and models of a stored record through the form unchanged", () => {
    const models = { proposer: { providerId: "prov/m1", provider: "prov", model: "m1" }, critic: "auto", executor: "legacy/model" };
    const form = projectConfigFormFromPrefs(pref({ code: "KHO", knowledgePaths: ["/docs", "/more"], models }));
    expect(form.models.reviewer).toBeUndefined();
    expect(projectConfigFormToSaveInput(form, ids)).toEqual({ ...ids, code: "KHO", knowledgePaths: ["/docs", "/more"], models });
  });

  it("splits paths on new lines only: a comma is part of a path", () => {
    expect(configLinesToList(" /a \n/b, /c \n\n")).toEqual(["/a", "/b, /c"]);
  });

  it("maps role selections to picker values and back", () => {
    const providers = [
      { id: "prov/m1", provider: "prov", model: "m1", label: "M1", isDefault: false },
      { id: "prov/m2", provider: "prov", model: "m2", label: "M2", isDefault: true },
    ];
    expect(roleSelectionPickerValue(undefined)).toBe("auto");
    expect(roleSelectionPickerValue("auto")).toBe("auto");
    expect(roleSelectionPickerValue("prov/m1")).toBe("prov/m1");
    expect(roleSelectionPickerValue({ providerId: "prov/m2", provider: "prov", model: "m2" })).toBe("prov/m2");

    expect(pickerValueToRoleSelection("auto", providers)).toBe("auto");
    expect(pickerValueToRoleSelection("prov/m1", providers)).toEqual({
      providerId: "prov/m1",
      provider: "prov",
      model: "m1",
    });
    // Unknown id stays a legacy string so nothing is lost.
    expect(pickerValueToRoleSelection("other/x", providers)).toBe("other/x");
  });
});

describe("shared models of proposer and critic", () => {
  it("shares a pair exactly when the two model ids have the same provider", () => {
    const ids = ["claude", "claude/opus", "claude/sonnet", "google", "google/opus", "openai/opus", "/opus"];
    for (const a of ids) {
      for (const b of ids) {
        expect(sharedPair(a, b) !== null).toBe(providerOfModelId(a) === providerOfModelId(b));
      }
    }
  });

  it("names one model only for a full id; a bare provider name shares only the provider", () => {
    expect(sharedPair("prov/m1", "prov/m1")).toBe("same-model");
    expect(sharedPair("prov/m1", "prov/m2")).toBe("same-provider");
    expect(sharedPair("claude", "claude")).toBe("same-provider");
    expect(sharedPair("claude", "claude/opus")).toBe("same-provider");
    expect(sharedPair("prov/m1", "other/m1")).toBeNull();
  });

  const option = (id: string, isDefault = false): ProviderOption => {
    const slash = id.indexOf("/");
    return { id, provider: id.slice(0, slash), model: id.slice(slash + 1), label: id, isDefault };
  };
  const formWith = (models: Partial<ProjectConfigFormState["models"]>): ProjectConfigFormState => ({
    code: "",
    knowledgeText: "",
    models: { proposer: undefined, critic: undefined, executor: undefined, reviewer: undefined, ...models },
  });
  const auto = { proposerProvider: "auto", criticProvider: "auto" };
  const O = "claude/opus-5";
  const G = "opencode/glm-5.4";
  const X = "codex/gpt-6";
  const options = [O, G, X].map((id) => option(id));
  const sameModel = (id: string) => `Đề xuất và Phản biện cùng model ${id}.`;

  it("notes the shared model or provider of the form, following the general setting where the form is unset", () => {
    const prov = [option("prov/m1"), option("other/x")];
    expect(sharedPairNote(formWith({ proposer: "prov/m1", critic: "prov/m1" }), auto, prov, [])).toBe(
      "Đề xuất và Phản biện cùng model prov/m1.",
    );
    // A critic on auto takes the only model left, which is the proposer's own.
    expect(
      sharedPairNote(formWith({ proposer: { providerId: "prov/m1", provider: "prov", model: "m1" }, critic: "auto" }), auto, [option("prov/m1")], []),
    ).toBe("Đề xuất và Phản biện cùng model prov/m1.");
    expect(sharedPairNote(formWith({}), { proposerProvider: "prov/m1", criticProvider: "prov/m1" }, prov, [])).toBe(
      "Đề xuất và Phản biện cùng model prov/m1.",
    );
    // A provider name stands for its default model, so the two roles share only the provider.
    const claude = [option("claude/sonnet", true), option("claude/opus")];
    expect(sharedPairNote(formWith({ proposer: "claude", critic: "claude/opus" }), auto, claude, [])).toBe(
      "Đề xuất và Phản biện cùng nhà cung cấp claude.",
    );
    // The form wins over the general setting; the setting is used where the form is unset.
    const others = [option("other/x"), option("other/y"), option("prov/m1")];
    expect(sharedPairNote(formWith({ critic: "other/y" }), { proposerProvider: "other/x", criticProvider: "prov/m1" }, others, [])).toBe(
      "Đề xuất và Phản biện cùng nhà cung cấp other.",
    );
    expect(sharedPairNote(formWith({}), { proposerProvider: "other/x", criticProvider: "prov/m1" }, others, [])).toBeNull();
    // An auto critic avoids the provider of the manual proposer, so no note.
    expect(sharedPairNote(formWith({ proposer: "prov/m1", critic: "auto" }), auto, prov, [])).toBeNull();
  });

  it("notes the pair a job would run: an auto role avoids the other's provider and skips models on quota", () => {
    expect(sharedPairNote(formWith({ proposer: G, critic: "auto" }), auto, options, [])).toBeNull();
    expect(sharedPairNote(formWith({ proposer: "auto", critic: O }), auto, options, [])).toBeNull();
    expect(sharedPairNote(formWith({ proposer: O, critic: O }), auto, options, [])).toBe(sameModel(O));
    expect(sharedPairNote(formWith({ proposer: "claude", critic: O }), auto, options, [])).toBe(sameModel(O));
    // Only O is left, so the auto critic runs on the same model as the proposer.
    expect(sharedPairNote(formWith({ proposer: O, critic: "auto" }), auto, options, [G, X])).toBe(sameModel(O));
    expect(sharedPairNote(formWith({ proposer: O, critic: O }), auto, options, [O])).toBeNull();
    // Every model on quota: the job uses all of them again.
    expect(sharedPairNote(formWith({ proposer: O, critic: O }), auto, options, [O, G, X])).toBe(sameModel(O));
  });

  it("does not keep a manual model on quota as shared, and an auto role never takes the other's provider", () => {
    // The suggestions this note used to read ignored quota; a manual G on both roles is shared only while G has quota.
    expect(sharedPairNote(formWith({ proposer: G, critic: G }), auto, options, [])).toBe(sameModel(G));
    expect(sharedPairNote(formWith({ proposer: G, critic: G }), auto, options, [G])).toBeNull();
    expect(sharedPairNote(formWith({ proposer: G, critic: "auto" }), auto, options, [])).toBeNull();
  });

  it("gives one provider's model to both roles, and says nothing without models or settings", () => {
    expect(sharedPairNote(formWith({}), auto, [option(O)], [])).toBe(sameModel(O));
    expect(sharedPairNote(formWith({}), auto, [option(O)], [O])).toBe(sameModel(O));
    expect(sharedPairNote(formWith({}), auto, [], [])).toBeNull();
    expect(sharedPairNote(formWith({}), null, options, [])).toBeNull();
  });

  it("notes a pair exactly when the pair a job would run shares a provider, for every choice and quota state", () => {
    const choices = [undefined, "auto", "claude", O, G, "unknown/x"];
    const generals = ["auto", "codex", G];
    const quotaStates: string[][] = [[], [O], [G], [X], [O, G], [O, X], [G, X], [O, G, X]];
    for (const proposer of choices) {
      for (const critic of choices) {
        for (const proposerProvider of generals) {
          for (const criticProvider of generals) {
            for (const exhausted of quotaStates) {
              const live = options.filter((o) => !exhausted.includes(o.id));
              const pair = resolveDebatePair(live.length > 0 ? live : options, {
                proposer: proposer ?? proposerProvider,
                critic: critic ?? criticProvider,
              });
              const shares = pair !== null && pair.proposer.provider === pair.critic.provider;
              const note = sharedPairNote(formWith({ proposer, critic }), { proposerProvider, criticProvider }, options, exhausted);
              expect(note !== null).toBe(shares);
            }
          }
        }
      }
    }
  });

  it("offers the best model of another provider only for a shared pair, from the models not on quota", () => {
    const swapId = (proposer: string, critic: string, exhausted: string[] = []) =>
      criticSwap(formWith({ proposer, critic }), auto, options, exhausted)?.id ?? null;
    expect(swapId(O, O)).toBe(G);
    expect(swapId("claude", O)).toBe(G);
    expect(swapId(O, O, [G])).toBe(X);
    expect(swapId(O, O, [G, X])).toBeNull();
    expect(sharedPairNote(formWith({ proposer: O, critic: O }), auto, options, [G, X])).toBe(sameModel(O));
    expect(swapId(O, O, [O, G, X])).toBe(G);
    expect(swapId(G, O)).toBeNull();
    expect(swapId(O, "auto")).toBeNull();
    expect(swapId("auto", O)).toBeNull();
    expect(criticSwap(formWith({ proposer: O, critic: O }), null, options, [])).toBeNull();
    expect(criticSwap(formWith({ proposer: O, critic: O }), auto, [], [])).toBeNull();
  });

  it("separates every shared pair by swapping the critic, and keeps the proposer's model", () => {
    const choices = ["auto", O, G, X];
    const quotaStates: string[][] = [[], [O], [G], [X], [O, G], [O, X], [G, X], [O, G, X]];
    for (const proposer of choices) {
      for (const critic of choices) {
        for (const exhausted of quotaStates) {
          const form = formWith({ proposer, critic });
          const live = options.filter((o) => !exhausted.includes(o.id));
          const pool = live.length > 0 ? live : options;
          const pair = resolveDebatePair(pool, { proposer, critic });
          expect(pair).not.toBeNull();
          const shares = pair?.proposer.provider === pair?.critic.provider;
          const hasOther = pool.some((o) => o.provider !== pair?.proposer.provider);

          const swap = criticSwap(form, auto, options, exhausted);
          expect(swap !== null).toBe(shares && hasOther);
          expect(criticSwap(form, null, options, exhausted)).toBeNull();
          if (swap === null) continue;

          const after = { ...form, models: { ...form.models, critic: pickerValueToRoleSelection(swap.id, options) } };
          expect(sharedPairNote(after, auto, options, exhausted)).toBeNull();
          const swapped = resolveDebatePair(pool, { proposer, critic: swap.id });
          expect(swapped?.critic.id).toBe(swap.id);
          expect(swapped?.proposer.provider).not.toBe(swapped?.critic.provider);
          expect(swapped?.proposer.id).toBe(pair?.proposer.id);
        }
      }
    }
  });

  it("says nothing when nothing is shared, when there are no models, or when the settings are not loaded yet", () => {
    const providers = [option("google/gemini"), option("openai/gpt")];
    const form = formWith({ proposer: "google/gemini", critic: "openai/gpt" });
    expect(sharedPairNote(form, auto, providers, [])).toBeNull();
    // The auto critic takes the other provider, so still nothing is shared.
    expect(sharedPairNote({ ...form, models: { ...form.models, critic: "auto" } }, auto, providers, [])).toBeNull();
    expect(sharedPairNote(form, null, providers, [])).toBeNull();
    expect(sharedPairNote(form, auto, [], [])).toBeNull();
  });
});

describe("graphify path mappings text helpers", () => {
  it("round-trips mappings through the settings text format", () => {
    const mappings = [
      { hostPath: "~/projects", serverPath: "/workspace" },
      { hostPath: "/data/repos", serverPath: "/repos" },
    ];
    const text = graphifyPathMappingsToText(mappings);
    expect(text).toBe("~/projects=/workspace, /data/repos=/repos");
    expect(parseGraphifyPathMappingsText(text)).toEqual({ mappings, invalid: [] });
  });

  it("parses comma- and newline-separated pairs and reports malformed entries", () => {
    const res = parseGraphifyPathMappingsText(
      "~/projects=/workspace\n/bad-entry, /x=/y=", // first-'=' split: serverPath keeps the rest
    );
    expect(res.mappings).toEqual([
      { hostPath: "~/projects", serverPath: "/workspace" },
      { hostPath: "/x", serverPath: "/y=" },
    ]);
    expect(res.invalid).toEqual(["/bad-entry"]);
  });

  it("handles empty input", () => {
    expect(parseGraphifyPathMappingsText("")).toEqual({ mappings: [], invalid: [] });
    expect(parseGraphifyPathMappingsText("  , ,")).toEqual({ mappings: [], invalid: [] });
  });
});

describe("projectBankSlugForPath", () => {
  it("slugs the last path segment like init-ai-project.sh", () => {
    expect(projectBankSlugForPath("/home/u/projects/TCI_CLM")).toBe("tci-clm");
    expect(projectBankSlugForPath("/home/u/projects/TCI_CLM/")).toBe("tci-clm");
    expect(projectBankSlugForPath("C:\\work\\My Project.v2")).toBe("my-project-v2");
    expect(projectBankSlugForPath("")).toBe("");
    expect(projectBankSlugForPath("/")).toBe("");
  });
});
