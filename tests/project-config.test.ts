/** Per-project configuration: the stored record, partial updates, and how it joins the other config layers. */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  mergeProjectTemplateJobConfig,
  projectPrefsToRunConfig,
  resolveDocStrings,
  roleSelectionToProviderId,
} from "../server/config-resolver";
import { mergeRunConfig } from "../server/engine/run-config";
import { ProjectPrefsStore } from "../server/project-prefs";
import { ProjectPrefsSchema, RoleProviderSelectionSchema } from "../shared/contracts";
import { adeSettingsSchema } from "../shared/settings";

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
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("ProjectPrefsSchema", () => {
  it("keeps documents and models of a record from an older version and drops its other groups", () => {
    const models = {
      proposer: { providerId: "claude/opus", provider: "claude", model: "opus" },
      critic: "auto",
      executor: "devin/swe-2",
    };
    expect(
      ProjectPrefsSchema.parse({
        ...BASE_PREF,
        referenceUrls: ["https://example.com/spec"],
        debate: { maxDebateRounds: 4, specMode: "off" },
        execution: { gatePolicy: "manual", maxConcurrentTasks: 4, autoCreateWorktree: false, deliveryMode: "branch" },
        docScan: { docMaxFiles: 50 },
        memory: { enabled: false, scope: "debate_only" },
        memoryStatus: { hindsight: "ready" },
        models,
      }),
    ).toEqual({ ...BASE_PREF, models });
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
});

describe("ProjectPrefsStore partial save", () => {
  it("keeps what a save leaves out: documents, models, and single roles", async () => {
    const dir = await makeTmpDir();
    const store = new ProjectPrefsStore(path.join(dir, "prefs.json"));
    await store.init();
    const executor = { providerId: "devin/swe-2", provider: "devin", model: "swe-2" };
    store.save({ ...BASE_PREF, models: { executor, critic: "auto" } });

    // A caller that only knows document paths must not wipe the models.
    const documents = store.save({ projectId: "prj_1", knowledgePaths: ["/docs/b"] });
    expect(documents.knowledgePaths).toEqual(["/docs/b"]);
    expect(documents.models).toEqual({ executor, critic: "auto" });

    const role = store.save({ projectId: "prj_1", models: { critic: "claude/opus" } });
    expect(role.knowledgePaths).toEqual(["/docs/b"]);
    expect(role.models).toEqual({ executor, critic: "claude/opus" });
    await store.flush();

    const reloaded = new ProjectPrefsStore(path.join(dir, "prefs.json"));
    await reloaded.init();
    expect(reloaded.get("prj_1")).toEqual(role);
  });

  it("keeps a project code in one form and drops it when it is emptied", async () => {
    const store = new ProjectPrefsStore(path.join(await makeTmpDir(), "prefs.json"));
    await store.init();
    expect(store.save({ projectId: "prj_1", projectName: "Kho hàng", rootPath: "/r", code: " kho 1 " }).code).toBe("KHO1");
    expect(store.save({ projectId: "prj_1", knowledgePaths: ["/docs"] }).code).toBe("KHO1");
    expect(store.save({ projectId: "prj_1", code: "" }).code).toBeUndefined();
    await store.flush();
  });

  it("serializes back-to-back writes through the queue without losing updates", async () => {
    const dir = await makeTmpDir();
    const file = path.join(dir, "prefs.json");
    const store = new ProjectPrefsStore(file);
    await store.init();
    store.save({ projectId: "prj_1", projectName: "one", rootPath: "/r/1", knowledgePaths: ["/docs/1"] });
    store.save({ projectId: "prj_2", projectName: "two", rootPath: "/r/2" });
    store.save({ projectId: "prj_1", models: { critic: "claude/opus" } });
    store.delete("prj_2");
    await store.flush();

    const raw = JSON.parse(await readFile(file, "utf8")) as unknown[];
    expect(raw).toHaveLength(1);
    const reloaded = new ProjectPrefsStore(file);
    await reloaded.init();
    const pref = reloaded.get("prj_1");
    expect(pref?.knowledgePaths).toEqual(["/docs/1"]);
    expect(pref?.models?.critic).toBe("claude/opus");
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
    expect(() => store.save({ projectId: "prj_1", knowledgePaths: ["/docs/c"] })).not.toThrow();
    await store.flush();
  });
});

describe("config layers", () => {
  it("takes the models of a project and nothing else", () => {
    const pref = ProjectPrefsSchema.parse({
      ...BASE_PREF,
      models: { proposer: { providerId: "claude/opus" }, executor: "devin/swe-2", reviewer: "auto" },
    });
    expect(projectPrefsToRunConfig(pref)).toEqual({
      proposerProvider: "claude/opus",
      executorProvider: "devin/swe-2",
      reviewerProvider: "auto",
    });
    expect(projectPrefsToRunConfig(null)).toEqual({});
    expect(roleSelectionToProviderId("auto")).toBe("auto");
    expect(roleSelectionToProviderId({ providerId: "p/m" })).toBe("p/m");
    expect(roleSelectionToProviderId(undefined)).toBeUndefined();
  });

  it("resolves each role from job, template, project, global settings, then auto", () => {
    const overrides = mergeProjectTemplateJobConfig({
      job: { criticProvider: "job/model" },
      template: { executorProvider: "tmpl/model", criticProvider: "tmpl/model" },
      project: { executorProvider: "proj/model", criticProvider: "proj/model" },
    });
    const config = mergeRunConfig(adeSettingsSchema.parse({ proposerProvider: "glob/model" }), overrides);
    expect(config.criticProvider).toBe("job/model");
    expect(config.executorProvider).toBe("tmpl/model");
    expect(config.proposerProvider).toBe("glob/model");
    expect(config.reviewerProvider).toBe("auto");
  });

  it("joins knowledge paths without repeats in the order global, project, template, job", () => {
    expect(
      resolveDocStrings({
        global: ["/g", "/shared"],
        project: ["/p", "/shared"],
        template: ["/t"],
        job: ["/j", "/p"],
      }),
    ).toEqual(["/g", "/shared", "/p", "/t", "/j"]);
  });
});
