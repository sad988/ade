/**
 * Phase 2 per-project configuration: schema, partial-update persistence,
 * serialized writes, the 5-layer resolver, gate caps, and the FP-1/FP-2
 * conformance properties of the locked formal model (formal/src/Lib.antt),
 * exercised against the real code in server/config-resolver.ts and the
 * prepareJob expression in server/engine/job-intake.ts.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  mergeProjectTemplateJobConfig,
  projectPrefsToRunConfig,
  resolveDocStrings,
  resolveEffectiveGatePolicy,
  resolveKnowledgeAndUrls,
  resolveRequestedGatePolicy,
  resolveRoleProviderIds,
  roleSelectionToProviderId,
  validateRoleModels,
} from "../server/config-resolver";
import { mergeRunConfig } from "../server/engine/run-config";
import { ProjectPrefsStore } from "../server/project-prefs";
import { gatePolicyConfig, type GatePolicyName } from "../server/scheduler";
import {
  ProjectPrefsSchema,
  ProjectPrefsSaveInputSchema,
  RoleProviderSelectionSchema,
  type ProjectPrefs,
  type RunConfig,
} from "../shared/contracts";

const tmpDirs: string[] = [];
async function makeTmpDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ade-proj-config-"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const BASE_PREF = {
  projectId: "prj_1",
  projectName: "demo",
  rootPath: "/repo/demo",
  knowledgePaths: ["/docs/a"],
  referenceUrls: ["https://example.com/spec"],
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("ProjectPrefsSchema", () => {
  it("validates all six config groups and defaults hindsightAllowBankInit to false", () => {
    const pref = ProjectPrefsSchema.parse({
      ...BASE_PREF,
      debate: { maxDebateRounds: 4, specMode: "off" },
      execution: {
        maxReviewCycles: 2,
        scalingMode: "auto",
        maxConcurrentTasks: 4,
        maxAutoConcurrency: 8,
        autoCreateWorktree: false,
        gatePolicy: "auto_if_green",
        agentPermissionMode: "guarded",
        autoApprovePermissions: true,
        autoGuardPermissions: false,
        deliveryMode: "branch",
      },
      docScan: { docMaxFiles: 50, docMaxCharsPerFile: 20000, docTotalMaxChars: 90000 },
      memory: { enabled: true, hindsightEnabled: true, hindsightUrl: "http://h/", graphifyEnabled: false, graphifyUrl: "http://g/", scope: "debate_only" },
      models: {
        proposer: { providerId: "claude/opus", provider: "claude", model: "opus" },
        critic: "auto",
        executor: "devin/swe-2",
      },
    });
    expect(pref.memory?.hindsightAllowBankInit).toBe(false);
    expect(pref.memory?.hindsightBankUrl).toBeUndefined();
    expect(pref.execution?.gatePolicy).toBe("auto_if_green");
    expect(pref.models?.proposer).toEqual({ providerId: "claude/opus", provider: "claude", model: "opus" });
  });

  it("loads a legacy 6-field record without loss", () => {
    const pref = ProjectPrefsSchema.parse(BASE_PREF);
    expect(pref.projectId).toBe("prj_1");
    expect(pref.knowledgePaths).toEqual(["/docs/a"]);
    expect(pref.debate).toBeUndefined();
    expect(pref.memory).toBeUndefined();
    expect(pref.models).toBeUndefined();
  });

  it("RoleProviderSelectionSchema accepts auto, legacy strings and {providerId, provider, model}", () => {
    expect(RoleProviderSelectionSchema.parse("auto")).toBe("auto");
    expect(RoleProviderSelectionSchema.parse("devin/swe-2-flash-medium")).toBe("devin/swe-2-flash-medium");
    expect(RoleProviderSelectionSchema.parse({ providerId: "p/m", provider: "p", model: "m" })).toEqual({
      providerId: "p/m",
      provider: "p",
      model: "m",
    });
    expect(RoleProviderSelectionSchema.safeParse(42).success).toBe(false);
    expect(RoleProviderSelectionSchema.safeParse({ provider: "p" }).success).toBe(false);
  });

  it("rejects out-of-range values and strips unknown (runtime status) keys", () => {
    expect(
      ProjectPrefsSchema.safeParse({ ...BASE_PREF, debate: { maxDebateRounds: 9 } }).success,
    ).toBe(false);
    const pref = ProjectPrefsSchema.parse({
      ...BASE_PREF,
      memoryStatus: { hindsight: "ready" }, // must never persist into prefs
    });
    expect("memoryStatus" in pref).toBe(false);
  });
});

describe("ProjectPrefsStore partial save", () => {
  it("preserves omitted fields across saves (NewRunForm-style doc-only update)", async () => {
    const dir = await makeTmpDir();
    const store = new ProjectPrefsStore(path.join(dir, "prefs.json"));
    await store.init();

    store.save({
      projectId: "prj_1",
      projectName: "demo",
      rootPath: "/repo/demo",
      knowledgePaths: ["/docs/a"],
      debate: { maxDebateRounds: 5, specMode: "embedded" },
      execution: { gatePolicy: "manual", maxReviewCycles: 3, deliveryMode: "commit" },
      docScan: { docMaxFiles: 40 },
      memory: { hindsightEnabled: false, hindsightAllowBankInit: true },
      models: { executor: { providerId: "devin/swe-2", provider: "devin", model: "swe-2" } },
    });

    // A caller that only knows document paths must not wipe the config groups.
    const after = store.save({
      projectId: "prj_1",
      projectName: "demo",
      rootPath: "/repo/demo",
      knowledgePaths: ["/docs/b"],
      referenceUrls: ["https://example.com/x"],
    });
    expect(after.knowledgePaths).toEqual(["/docs/b"]);
    expect(after.debate).toEqual({ maxDebateRounds: 5, specMode: "embedded" });
    expect(after.execution).toEqual({ gatePolicy: "manual", maxReviewCycles: 3, deliveryMode: "commit" });
    expect(after.docScan).toEqual({ docMaxFiles: 40 });
    expect(after.memory?.hindsightEnabled).toBe(false);
    expect(after.memory?.hindsightAllowBankInit).toBe(true);
    expect(after.models?.executor).toEqual({ providerId: "devin/swe-2", provider: "devin", model: "swe-2" });
    await store.flush();

    const reloaded = new ProjectPrefsStore(path.join(dir, "prefs.json"));
    await reloaded.init();
    expect(reloaded.get("prj_1")?.execution?.gatePolicy).toBe("manual");
  });

  it("deep-merges group fields: an omitted sub-key keeps its saved value", async () => {
    const dir = await makeTmpDir();
    const store = new ProjectPrefsStore(path.join(dir, "prefs.json"));
    await store.init();
    store.save({
      projectId: "prj_1",
      projectName: "demo",
      rootPath: "/repo/demo",
      execution: { gatePolicy: "manual", maxReviewCycles: 3, deliveryMode: "commit" },
      memory: { hindsightEnabled: true, hindsightUrl: "http://h/", hindsightAllowBankInit: true },
    });
    const after = store.save({
      projectId: "prj_1",
      execution: { maxReviewCycles: 1 },
      memory: { hindsightEnabled: false },
    });
    expect(after.execution).toEqual({ gatePolicy: "manual", maxReviewCycles: 1, deliveryMode: "commit" });
    expect(after.memory).toMatchObject({
      hindsightEnabled: false,
      hindsightUrl: "http://h/",
      hindsightAllowBankInit: true,
    });
    await store.flush();
  });

  it("serializes back-to-back writes through the queue without losing updates", async () => {
    const dir = await makeTmpDir();
    const file = path.join(dir, "prefs.json");
    const store = new ProjectPrefsStore(file);
    await store.init();
    store.save({ projectId: "prj_1", projectName: "one", rootPath: "/r/1", debate: { maxDebateRounds: 2 } });
    store.save({ projectId: "prj_2", projectName: "two", rootPath: "/r/2", debate: { maxDebateRounds: 3 } });
    store.save({ projectId: "prj_1", execution: { gatePolicy: "full_auto" } });
    store.delete("prj_2");
    await store.flush();

    const raw = JSON.parse(await readFile(file, "utf8")) as unknown[];
    expect(raw).toHaveLength(1);
    const reloaded = new ProjectPrefsStore(file);
    await reloaded.init();
    const pref = reloaded.get("prj_1");
    expect(pref?.debate?.maxDebateRounds).toBe(2);
    expect(pref?.execution?.gatePolicy).toBe("full_auto");
    expect(reloaded.get("prj_2")).toBeNull();
  });

  it("delete removes the record and persists", async () => {
    const dir = await makeTmpDir();
    const file = path.join(dir, "prefs.json");
    const store = new ProjectPrefsStore(file);
    await store.init();
    store.save({ ...BASE_PREF });
    await store.flush();
    expect(store.delete("prj_1")).toBe(true);
    expect(store.delete("prj_1")).toBe(false);
    await store.flush();
    const reloaded = new ProjectPrefsStore(file);
    await reloaded.init();
    expect(reloaded.get("prj_1")).toBeNull();
  });

  it("requires projectName/rootPath only when creating a record", async () => {
    const dir = await makeTmpDir();
    const store = new ProjectPrefsStore(path.join(dir, "prefs.json"));
    await store.init();
    expect(() => store.save({ projectId: "new" })).toThrow(/projectName and rootPath/);
    store.save({ ...BASE_PREF });
    expect(() => store.save({ projectId: "prj_1", debate: { maxDebateRounds: 2 } })).not.toThrow();
    await store.flush();
  });
});

describe("config-resolver", () => {
  const policies: GatePolicyName[] = ["manual", "review_plan", "auto_if_green", "full_auto"];

  it("projectPrefsToRunConfig maps all groups into RunConfig overrides", () => {
    const pref = ProjectPrefsSchema.parse({
      ...BASE_PREF,
      debate: { maxDebateRounds: 4, specMode: "off" },
      execution: { maxReviewCycles: 1, scalingMode: "fixed", planFlow: "staged", speedMode: "fast", maxConcurrentTasks: 2, maxAutoConcurrency: 4, autoCreateWorktree: false, agentPermissionMode: "guarded" },
      docScan: { docMaxFiles: 30, docMaxCharsPerFile: 8000, docTotalMaxChars: 40000 },
      memory: { enabled: false, hindsightEnabled: true, hindsightUrl: "http://h/", graphifyEnabled: true, graphifyUrl: "http://g/", scope: "execution_only" },
      models: {
        proposer: { providerId: "claude/opus" },
        executor: "devin/swe-2",
        reviewer: "auto",
      },
    });
    const cfg = projectPrefsToRunConfig(pref);
    expect(cfg).toMatchObject({
      maxDebateRounds: 4,
      specMode: "off",
      maxReviewCycles: 1,
      scalingMode: "fixed",
      planFlow: "staged",
      speedMode: "fast",
      maxConcurrentTasks: 2,
      maxAutoConcurrency: 4,
      autoCreateWorktree: false,
      agentPermissionMode: "guarded",
      docMaxFiles: 30,
      docMaxCharsPerFile: 8000,
      docTotalMaxChars: 40000,
      proposerProvider: "claude/opus",
      executorProvider: "devin/swe-2",
      reviewerProvider: "auto",
    });
    expect(cfg.memory).toEqual({
      enabled: false,
      hindsightEnabled: true,
      hindsightUrl: "http://h/",
      hindsightAllowBankInit: false,
      graphifyEnabled: true,
      graphifyUrl: "http://g/",
      scope: "execution_only",
    });
    // gate-only fields never leak into RunConfig overrides
    for (const f of ["gatePolicy", "autoApprovePermissions", "autoGuardPermissions", "deliveryMode", "hindsightBankUrl", "hindsightAllowBankInit"]) {
      expect(cfg).not.toHaveProperty(f);
    }
  });

  it("planFlow: settings < project < template < job, absent stays absent", () => {
    const base = { planFlow: "classic" } as RunConfig;
    const project = projectPrefsToRunConfig(
      ProjectPrefsSchema.parse({ ...BASE_PREF, execution: { planFlow: "staged" } }),
    );
    const flow = (layers: Parameters<typeof mergeProjectTemplateJobConfig>[0], from = base) =>
      mergeRunConfig(from, mergeProjectTemplateJobConfig(layers)).planFlow;

    expect(flow({})).toBe("classic");
    expect(flow({ project })).toBe("staged");
    expect(flow({ project, template: { planFlow: "classic" } })).toBe("classic");
    expect(flow({ project, template: { planFlow: "classic" }, job: { planFlow: "staged" } })).toBe("staged");
    // A project without the field keeps the global setting.
    const unset = projectPrefsToRunConfig(ProjectPrefsSchema.parse(BASE_PREF));
    expect(unset).not.toHaveProperty("planFlow");
    expect(flow({ project: unset }, { planFlow: "staged" } as RunConfig)).toBe("staged");
    // Runs created before the field existed do not gain it.
    expect(mergeRunConfig({} as RunConfig, { maxDebateRounds: 2 })).not.toHaveProperty("planFlow");
  });

  it("speedMode: settings < project < template < job, absent stays absent", () => {
    const base = { speedMode: "standard" } as RunConfig;
    const project = projectPrefsToRunConfig(
      ProjectPrefsSchema.parse({ ...BASE_PREF, execution: { speedMode: "fast" } }),
    );
    const speed = (layers: Parameters<typeof mergeProjectTemplateJobConfig>[0], from = base) =>
      mergeRunConfig(from, mergeProjectTemplateJobConfig(layers)).speedMode;

    expect(speed({})).toBe("standard");
    expect(speed({ project })).toBe("fast");
    expect(speed({ project, template: { speedMode: "standard" } })).toBe("standard");
    expect(speed({ project, template: { speedMode: "standard" }, job: { speedMode: "fast" } })).toBe("fast");
    const unset = projectPrefsToRunConfig(ProjectPrefsSchema.parse(BASE_PREF));
    expect(unset).not.toHaveProperty("speedMode");
    expect(speed({ project: unset }, { speedMode: "fast" } as RunConfig)).toBe("fast");
    expect(mergeRunConfig({} as RunConfig, { maxDebateRounds: 2 })).not.toHaveProperty("speedMode");
  });

  it("a saved speedMode is cleared with null", async () => {
    const store = new ProjectPrefsStore(path.join(await makeTmpDir(), "prefs.json"));
    await store.init();
    store.save({ ...BASE_PREF, execution: { speedMode: "fast", maxReviewCycles: 1 } });
    expect(store.save({ projectId: "prj_1", execution: { maxReviewCycles: 2 } }).execution?.speedMode).toBe("fast");
    const cleared = store.save({ projectId: "prj_1", execution: { speedMode: null } });
    expect(cleared.execution).toEqual({ maxReviewCycles: 2 });
    await store.flush();
  });

  it("a saved planFlow is cleared with null", async () => {
    const store = new ProjectPrefsStore(path.join(await makeTmpDir(), "prefs.json"));
    await store.init();
    store.save({ ...BASE_PREF, execution: { planFlow: "staged", maxReviewCycles: 1 } });
    expect(store.save({ projectId: "prj_1", execution: { maxReviewCycles: 2 } }).execution?.planFlow).toBe("staged");
    const cleared = store.save({ projectId: "prj_1", execution: { planFlow: null } });
    expect(cleared.execution).toEqual({ maxReviewCycles: 2 });
    await store.flush();
  });

  it("resolveRoleProviderIds: job > template > project > global > auto", () => {
    const project = ProjectPrefsSchema.parse({
      ...BASE_PREF,
      models: { executor: { providerId: "proj/model" }, critic: "legacy/id" },
    });
    const ids = resolveRoleProviderIds({
      project,
      template: { executorProvider: "tmpl/model" } as Partial<RunConfig>,
      job: { criticProvider: "job/model" } as Partial<RunConfig>,
      global: { proposerProvider: "glob/model" } as never,
    });
    expect(ids.executorProvider).toBe("tmpl/model");
    expect(ids.criticProvider).toBe("job/model");
    expect(ids.proposerProvider).toBe("glob/model");
    expect(ids.reviewerProvider).toBe("auto");
    expect(roleSelectionToProviderId("auto")).toBe("auto");
    expect(roleSelectionToProviderId({ providerId: "p/m" })).toBe("p/m");
  });

  it("validateRoleModels flags provider ids missing from the daemon", () => {
    const res = validateRoleModels(
      { executor: "missing/model", critic: "auto" },
      ["present/model"],
    );
    const executor = res.find((r) => r.role === "executor")!;
    const critic = res.find((r) => r.role === "critic")!;
    expect(executor.status).toBe("unknown");
    expect(executor.warning).toContain("missing/model");
    expect(critic.status).toBe("auto");
  });

  it("resolveDocStrings / resolveKnowledgeAndUrls dedupe in global, project, template, job order", () => {
    expect(
      resolveDocStrings({
        global: ["/g", "/shared"],
        project: ["/p", "/shared"],
        template: ["/t"],
        job: ["/j", "/p"],
      }),
    ).toEqual(["/g", "/shared", "/p", "/t", "/j"]);
    const both = resolveKnowledgeAndUrls({
      knowledgePaths: { global: ["/k"], project: ["/kp"] },
      referenceUrls: { project: ["https://a"], job: ["https://b"] },
    });
    expect(both.knowledgePaths).toEqual(["/k", "/kp"]);
    expect(both.referenceUrls).toEqual(["https://a", "https://b"]);
  });
});

// ---------------------------------------------------------------------------
// Conformance evidence for the locked formal model (formal/src/Lib.antt):
// FP-1 = G6-project-layer-cannot-override-gate-fields,
// FP-2 = G7-non-ui-project-policy-capped. These are exhaustive property tests
// over the real resolver (small finite domains stand in for fast-check).
// ---------------------------------------------------------------------------

const ALL_SOURCES = ["ui", "agent_tool", "inbox_folder", "file_import", "rpc"] as const;
const NON_UI_SOURCES = ALL_SOURCES.filter((s) => s !== "ui");
const ALL_POLICIES = ["manual", "review_plan", "auto_if_green", "full_auto"] as const;

/** The exact expression prepareJob uses for a queued job's configOverrides. */
function prepareJobOverrides(input: {
  jobGate?: (typeof ALL_POLICIES)[number];
  templateGate?: (typeof ALL_POLICIES)[number];
  projectGate?: (typeof ALL_POLICIES)[number];
  globalDefault?: (typeof ALL_POLICIES)[number];
  cap?: (typeof ALL_POLICIES)[number];
  source: (typeof ALL_SOURCES)[number];
  job?: Partial<RunConfig>;
  template?: Partial<RunConfig>;
  project?: Partial<RunConfig>;
}) {
  const gate = resolveEffectiveGatePolicy({
    source: input.source,
    job: input.jobGate ?? null,
    template: input.templateGate ?? null,
    project: input.projectGate ?? null,
    globalDefault: input.globalDefault ?? null,
    cap: input.cap ?? null,
  });
  return {
    gate,
    configOverrides: {
      ...mergeProjectTemplateJobConfig({
        job: input.job,
        template: input.template,
        project: input.project,
      }),
      ...gatePolicyConfig(gate.effective),
    },
  };
}

describe("formal conformance (formal/src/Lib.antt)", () => {
  it("FP-1 G6-project-layer-cannot-override-gate-fields: gate fields equal policyCfg for every layer", () => {
    // Evil overrides at every layer try to rewrite every gate field.
    const evil = {
      requirePlanApproval: false,
      requireFinalApproval: false,
      approvalTimeoutMinutes: 120,
      onPlanTimeout: "auto_approve",
      onFinalTimeout: "auto_approve",
      finalAutoApproveIfGreen: true,
    } as const;
    const nonGateJob = { maxDebateRounds: 1, maxReviewCycles: 0, docMaxFiles: 5 } as Partial<RunConfig>;
    const nonGateTemplate = { maxDebateRounds: 6, specMode: "off" } as Partial<RunConfig>;
    const nonGateProject = { maxReviewCycles: 4, docMaxFiles: 90 } as Partial<RunConfig>;

    for (const p of ALL_POLICIES) {
      for (const source of ALL_SOURCES) {
        const { gate, configOverrides } = prepareJobOverrides({
          source,
          jobGate: p,
          templateGate: p,
          projectGate: p,
          job: { ...evil, ...nonGateJob } as Partial<RunConfig>,
          template: { ...evil, ...nonGateTemplate } as Partial<RunConfig>,
          project: { ...evil, ...nonGateProject } as Partial<RunConfig>,
        });
        // gate fields are exactly the effective policy's (policyCfg)
        expect(configOverrides).toMatchObject(gatePolicyConfig(gate.effective));
        // timeout actions are never set by any layer
        expect(configOverrides).not.toHaveProperty("onPlanTimeout");
        expect(configOverrides).not.toHaveProperty("onFinalTimeout");
        // non-gate precedence job > template > project
        expect(configOverrides.maxDebateRounds).toBe(1);
        expect(configOverrides.maxReviewCycles).toBe(0);
        expect(configOverrides.docMaxFiles).toBe(5);
        expect(configOverrides.specMode).toBe("off");
      }
    }
  });

  it("FP-2 G7-non-ui-project-policy-capped: non-UI intake never exceeds the cap", () => {
    const rank = (p: string) => ALL_POLICIES.indexOf(p as (typeof ALL_POLICIES)[number]);
    for (const source of NON_UI_SOURCES) {
      for (const jobGate of ALL_POLICIES) {
        for (const templateGate of ALL_POLICIES) {
          for (const projectGate of ALL_POLICIES) {
            for (const globalDefault of ALL_POLICIES) {
              for (const cap of ALL_POLICIES) {
                const { gate } = prepareJobOverrides({
                  source,
                  jobGate,
                  templateGate,
                  projectGate,
                  globalDefault,
                  cap,
                });
                expect(rank(gate.effective)).toBeLessThanOrEqual(rank(cap));
                // the request itself is never raised by the cap
                expect(rank(gate.effective)).toBeLessThanOrEqual(
                  rank(resolveRequestedGatePolicy({ job: jobGate, template: templateGate, project: projectGate, globalDefault })),
                );
              }
            }
          }
        }
      }
    }
    // UI intake keeps the request even beyond the cap
    for (const cap of ALL_POLICIES) {
      const { gate } = prepareJobOverrides({
        source: "ui",
        projectGate: "full_auto",
        cap,
      });
      expect(gate.requested).toBe("full_auto");
      expect(gate.effective).toBe("full_auto");
    }
  });
});
