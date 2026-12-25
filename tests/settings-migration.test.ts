import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AdeDebateEngine } from "../server/debate-engine";
import { AdeRunStore } from "../server/store";
import { adeSettings, adeSettingsSchema, normalizeGraphifyUrl } from "../shared/settings";

const tmpDirs: string[] = [];
const stores: AdeRunStore[] = [];
const engines: AdeDebateEngine[] = [];

async function makeTmpDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ade-settings-migration-"));
  tmpDirs.push(dir);
  return dir;
}

async function makeStore(): Promise<AdeRunStore> {
  const store = new AdeRunStore(path.join(await makeTmpDir(), "runs.json"));
  stores.push(store);
  await store.init();
  return store;
}

function settingsReturning(values: () => Record<string, unknown>) {
  return {
    async read() {
      return { status: "ready" as const, revision: "1", values: values() as never };
    },
    subscribe() {
      return () => {};
    },
  };
}

function makeEngine(store: AdeRunStore, settings: ReturnType<typeof settingsReturning>, maxActiveRuns?: number) {
  const engine = new AdeDebateEngine({
    paseo: {} as never,
    store,
    settings: settings as never,
    notifications: { async send() { return { status: "sent" as const }; } } as never,
    ...(maxActiveRuns !== undefined ? { maxActiveRuns } : {}),
  });
  engines.push(engine);
  return engine;
}

afterEach(async () => {
  for (const e of engines.splice(0)) e.dispose();
  stores.length = 0;
  await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("settings v9 (maxActiveRuns 6)", () => {
  it("REQ-1: defaults maxActiveRuns to 6", () => {
    expect(adeSettings.version).toBe(12);
    expect(adeSettingsSchema.parse({}).maxActiveRuns).toBe(6);
  });

  it("REQ-1: migrates a stored 2 to 6 and keeps every other stored value", async () => {
    const migrate = adeSettings.migrate!;
    // A stored 2 (the old default) becomes 6 on every pre-v9 version.
    for (const fromVersion of [0, 5, 7, 8]) {
      const migrated = adeSettingsSchema.parse(await migrate({ maxActiveRuns: 2 }, fromVersion));
      expect(migrated.maxActiveRuns).toBe(6);
    }
    // Other stored values are kept.
    const kept = adeSettingsSchema.parse(
      await migrate({ maxActiveRuns: 3, knowledgePaths: ["/kb"], defaultMaxDebateRounds: 4 }, 8),
    );
    expect(kept.maxActiveRuns).toBe(3);
    expect(kept.knowledgePaths).toEqual(["/kb"]);
    expect(kept.defaultMaxDebateRounds).toBe(4);
    const one = adeSettingsSchema.parse(await migrate({ maxActiveRuns: 1 }, 8));
    expect(one.maxActiveRuns).toBe(1);
    // A v9 store that deliberately keeps 2 is not touched.
    const v9 = adeSettingsSchema.parse(await migrate({ maxActiveRuns: 2 }, 9));
    expect(v9.maxActiveRuns).toBe(2);
  });

  it("FP-6: migrate-slots-in-range — every stored slot count 1..8 stays in range and only 2 becomes 6", async () => {
    const migrate = adeSettings.migrate!;
    for (let v = 1; v <= 8; v++) {
      const migrated = adeSettingsSchema.parse(await migrate({ maxActiveRuns: v }, 8));
      expect(migrated.maxActiveRuns).toBeGreaterThanOrEqual(1);
      expect(migrated.maxActiveRuns).toBeLessThanOrEqual(8);
      if (v === 2) {
        expect(migrated.maxActiveRuns).toBe(6);
      } else {
        expect(migrated.maxActiveRuns).toBe(v);
      }
    }
  });

  it("REQ-1: keeps the v8 deliveryMode migration", async () => {
    const migrated = adeSettingsSchema.parse(await adeSettings.migrate!({ deliveryMode: "branch" }, 7));
    expect(migrated.deliveryMode).toBe("commit");
  });
});

describe("settings v10 (Graphify /mcp, per-project bank, path mappings)", () => {
  it("REQ-1: defaults graphifyUrl to the /mcp endpoint", () => {
    expect(adeSettings.version).toBe(12);
    const defaults = adeSettingsSchema.parse({});
    expect(defaults.graphifyUrl).toBe("http://localhost:8889/mcp");
    expect(defaults.hindsightBankMode).toBe("per_project");
    expect(defaults.graphifyPathMappings).toEqual([
      { hostPath: "~/projects", serverPath: "/workspace" },
    ]);
  });

  it("REQ-1: migrates the legacy default /sse Graphify URL on every pre-v10 version", async () => {
    const migrate = adeSettings.migrate!;
    for (const fromVersion of [0, 5, 8, 9]) {
      const migrated = adeSettingsSchema.parse(
        await migrate({ graphifyUrl: "http://localhost:8889/sse" }, fromVersion),
      );
      expect(migrated.graphifyUrl).toBe("http://localhost:8889/mcp");
    }
    const loopback = adeSettingsSchema.parse(
      await migrate({ graphifyUrl: "http://127.0.0.1:8889/sse/" }, 9),
    );
    expect(loopback.graphifyUrl).toBe("http://localhost:8889/mcp");
  });

  it("REQ-1: keeps custom Graphify URLs, including a deliberate /sse transport", async () => {
    const migrate = adeSettings.migrate!;
    for (const url of [
      "http://host:9000/sse",
      "http://localhost:8889/mcp",
      "https://graphify.example.com/sse",
      "not a url",
    ]) {
      const migrated = adeSettingsSchema.parse(await migrate({ graphifyUrl: url }, 9));
      expect(migrated.graphifyUrl).toBe(url);
    }
    // A v10 store is never re-migrated.
    const v10 = adeSettingsSchema.parse(
      await migrate({ graphifyUrl: "http://localhost:8889/sse" }, 10),
    );
    expect(v10.graphifyUrl).toBe("http://localhost:8889/sse");
  });

  it("REQ-1: normalizeGraphifyUrl only rewrites the legacy default shape", () => {
    expect(normalizeGraphifyUrl("http://localhost:8889/sse")).toBe("http://localhost:8889/mcp");
    expect(normalizeGraphifyUrl("http://127.0.0.1:8889/sse/")).toBe("http://localhost:8889/mcp");
    expect(normalizeGraphifyUrl("http://localhost:8889/sse?x=1")).toBe("http://localhost:8889/mcp");
    expect(normalizeGraphifyUrl("http://host:9000/sse")).toBe("http://host:9000/sse");
    expect(normalizeGraphifyUrl("http://localhost:9999/sse")).toBe("http://localhost:9999/sse");
    expect(normalizeGraphifyUrl("http://localhost:8889/mcp")).toBe("http://localhost:8889/mcp");
    expect(normalizeGraphifyUrl(":::not-a-url")).toBe(":::not-a-url");
  });
});

describe("settings v11 (defaultPlanFlow)", () => {
  it("gives older configs the classic flow and keeps every other value", async () => {
    const migrate = adeSettings.migrate!;
    for (const fromVersion of [0, 5, 9, 10]) {
      const old = { defaultMaxDebateRounds: 5, defaultScalingMode: "fixed", specMode: "off", maxActiveRuns: 4 };
      const migrated = adeSettingsSchema.parse(await migrate(old, fromVersion));
      expect(migrated.defaultPlanFlow).toBe("classic");
      expect(migrated).toMatchObject(old);
    }
  });

  it("keeps a stored staged flow", async () => {
    const stored = adeSettingsSchema.parse(await adeSettings.migrate!({ defaultPlanFlow: "staged" }, 11));
    expect(stored.defaultPlanFlow).toBe("staged");
  });
});

describe("settings v12 (defaultSpeedMode)", () => {
  it("gives older configs the standard mode and keeps every other value", async () => {
    for (const fromVersion of [0, 9, 11]) {
      const old = { defaultPlanFlow: "staged", defaultMaxReviewCycles: 3, verificationMode: "antt", maxActiveRuns: 4 };
      const migrated = adeSettingsSchema.parse(await adeSettings.migrate!(old, fromVersion));
      expect(migrated.defaultSpeedMode).toBe("standard");
      expect(migrated).toMatchObject(old);
    }
  });

  it("keeps a stored fast mode", async () => {
    const stored = adeSettingsSchema.parse(await adeSettings.migrate!({ defaultSpeedMode: "fast" }, 12));
    expect(stored.defaultSpeedMode).toBe("fast");
  });
});

describe("engine scheduler limit", () => {
  it("REQ-1: an engine constructed without a limit defaults to 6", async () => {
    const store = await makeStore();
    const engine = makeEngine(store, settingsReturning(() => adeSettingsSchema.parse({})));
    expect(engine.getQueueState().maxActiveRuns).toBe(6);
  });

  it("REQ-1: settings without maxActiveRuns fall back to 6", async () => {
    const store = await makeStore();
    let values: Record<string, unknown> = { maxActiveRuns: 2 };
    const engine = makeEngine(store, settingsReturning(() => values));
    await (engine as unknown as { applySettings(): Promise<void> }).applySettings();
    expect(engine.getQueueState().maxActiveRuns).toBe(2);
    values = adeSettingsSchema.parse({});
    delete (values as Record<string, unknown>).maxActiveRuns;
    await (engine as unknown as { applySettings(): Promise<void> }).applySettings();
    expect(engine.getQueueState().maxActiveRuns).toBe(6);
  });
});
