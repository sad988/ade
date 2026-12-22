import { access, chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AdeRunStore,
  MAX_SETUP_SESSIONS,
} from "../server/store";
import { anttConfigFromSettings } from "../server/formal";
import { resolveToolPath } from "../server/docs-reader";
import { runGatesPreflight } from "../server/gates/gate-setup";
import { SetupSessionSchema, type SetupSession } from "../shared/contracts";
import { adeSettings, adeSettingsSchema } from "../shared/settings";

const FAKE_DESLOP = path.join(__dirname, "fixtures", "fake-deslop.mjs");
const FIXTURE = path.join(__dirname, "..", "server", "fixtures", "formal-pipeline");
const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function tmp(prefix = "ade-setup-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function session(id: string, overrides: Partial<SetupSession> = {}): SetupSession {
  const now = new Date().toISOString();
  return SetupSessionSchema.parse({
    id,
    projectPath: "/repo",
    tools: ["deslop", "antt", "e2e"],
    status: "running",
    audit: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  });
}

describe("store.setupSessions", () => {
  it("stores, lists, finds by agent id, audits and deletes sessions", async () => {
    const dir = await tmp();
    const store = new AdeRunStore(path.join(dir, "ade-runs.json"));
    await store.init();

    store.upsertSetupSession(session("s-1", { agentId: "agent-1", status: "launching" }));
    store.upsertSetupSession(session("s-2", { status: "reported" }));

    expect(store.listSetupSessions().map((s) => s.id).sort()).toEqual(["s-1", "s-2"]);
    expect(store.getSetupSession("s-1")?.agentId).toBe("agent-1");
    expect(store.findSetupSessionByAgentId("agent-1")?.id).toBe("s-1");
    expect(store.findSetupSessionByAgentId("nobody")).toBeNull();

    const audited = store.appendSetupAudit("s-1", {
      kind: "permission",
      verdict: "needs_bypass",
      summary: "sudo apt-get install",
    });
    expect(audited?.audit).toHaveLength(1);
    expect(audited?.audit[0]?.verdict).toBe("needs_bypass");
    expect(store.appendSetupAudit("missing", { kind: "note", summary: "x" })).toBeNull();

    expect(store.deleteSetupSession("s-2")).toBe(true);
    expect(store.listSetupSessions().map((s) => s.id)).toEqual(["s-1"]);
    await store.flush();
  });

  it("caps sessions at 20, evicting the oldest finished ones before active ones", async () => {
    const dir = await tmp();
    const store = new AdeRunStore(path.join(dir, "ade-runs.json"));
    await store.init();

    // 19 finished sessions, then 5 more pushes the total to 24.
    for (let i = 0; i < 19; i += 1) {
      store.upsertSetupSession(
        session(`old-${i}`, {
          status: "applied",
          createdAt: new Date(2026, 0, 1, 0, i).toISOString(),
          updatedAt: new Date(2026, 0, 1, 0, i).toISOString(),
        }),
      );
    }
    // Keep one active session young so it survives the first eviction pass.
    store.upsertSetupSession(session("active", { status: "running", agentId: "a" }));
    for (let i = 0; i < 5; i += 1) {
      store.upsertSetupSession(session(`new-${i}`, { status: "reported" }));
    }

    const sessions = store.listSetupSessions();
    expect(sessions).toHaveLength(MAX_SETUP_SESSIONS);
    expect(sessions.some((s) => s.id === "active")).toBe(true);
    // The five oldest finished sessions were evicted; the newest survive.
    expect(store.getSetupSession("old-0")).toBeNull();
    expect(store.getSetupSession("old-4")).toBeNull();
    expect(store.getSetupSession("old-5")).not.toBeNull();
    expect(store.getSetupSession("new-4")).not.toBeNull();
    await store.flush();
  });

  it("persists sessions to _setup.json and reloads them on init", async () => {
    const dir = await tmp();
    const file = path.join(dir, "ade-runs.json");
    const store = new AdeRunStore(file);
    await store.init();
    store.upsertSetupSession(
      session("persist-1", {
        status: "reported",
        agentId: "agent-x",
        report: { paths: [{ setting: "qualityGates.deslop.binaryPath", path: "/opt/deslop", verified: true }] },
      }),
    );
    await store.flush();

    const reloaded = new AdeRunStore(file);
    await reloaded.init();
    const got = reloaded.getSetupSession("persist-1");
    expect(got?.status).toBe("reported");
    expect(got?.agentId).toBe("agent-x");
    expect(got?.report?.paths[0]?.path).toBe("/opt/deslop");
    expect(reloaded.findSetupSessionByAgentId("agent-x")?.id).toBe("persist-1");
  });
});

// ---------------------------------------------------------------------------
// ade.gates.preflight
// ---------------------------------------------------------------------------

const FAKE_ANTT = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("antt 0.0.0 (fake)"); process.exit(0); }
if (args[0] === "check") {
  if (process.env.FAKE_ANTT_FAIL === "1") { console.error("src: rejected"); process.exit(1); }
  console.log("src: accepted");
  process.exit(0);
}
process.exit(0);
`;

const FAKE_ANTT_CORE = `#!/bin/sh
echo "antt-core 0.0.0 (fake)"
exit 0
`;

async function writeExecutable(file: string, content: string): Promise<string> {
  await writeFile(file, content, "utf8");
  await chmod(file, 0o755);
  return file;
}

async function fakeTools(dir: string): Promise<{ antt: string; core: string }> {
  return {
    antt: await writeExecutable(path.join(dir, "fake-antt"), FAKE_ANTT),
    core: await writeExecutable(path.join(dir, "fake-antt-core"), FAKE_ANTT_CORE),
  };
}

function settingsWith(overrides: Record<string, unknown> = {}) {
  return adeSettingsSchema.parse(overrides);
}

describe("runGatesPreflight", () => {
  it("reports missing for every tool when nothing is installed", async () => {
    const dir = await tmp();
    const { checks } = await runGatesPreflight({
      settings: settingsWith({
        qualityGates: {
          deslop: { enabled: true, binaryPath: path.join(dir, "no-deslop") },
          e2e: { enabled: true, command: ["definitely-not-a-real-e2e-bin-xyz", "run"] },
        },
        anttBinaryPath: path.join(dir, "no-antt"),
        anttCoreBinaryPath: path.join(dir, "no-antt-core"),
      }),
      cwd: dir,
      fixtureDir: FIXTURE,
    });
    const byId = Object.fromEntries(checks.map((c) => [c.id, c]));
    expect(byId.deslop?.status).toBe("missing");
    expect(byId.antt?.status).toBe("missing");
    expect(byId["antt-core"]?.status).toBe("missing");
    expect(byId.e2e?.status).toBe("missing");
  });

  it("reports ok for each tool when the probes succeed", async () => {
    const dir = await tmp();
    const { antt, core } = await fakeTools(dir);
    const { checks } = await runGatesPreflight({
      settings: settingsWith({
        qualityGates: {
          deslop: { enabled: true, binaryPath: FAKE_DESLOP },
          e2e: { enabled: true, command: ["node", "--version"] },
        },
        anttBinaryPath: antt,
        anttCoreBinaryPath: core,
      }),
      cwd: dir,
      fixtureDir: FIXTURE,
    });
    const byId = Object.fromEntries(checks.map((c) => [c.id, c]));
    expect(byId.deslop?.status).toBe("ok");
    expect(byId.deslop?.detail).toContain("fake-deslop");
    expect(byId.antt?.status).toBe("ok");
    expect(byId["antt-core"]?.status).toBe("ok");
    expect(byId.e2e?.status).toBe("ok");
  });

  it("reports antt error when the fixture check is refused", async () => {
    const dir = await tmp();
    const { antt, core } = await fakeTools(dir);
    const prev = process.env.FAKE_ANTT_FAIL;
    process.env.FAKE_ANTT_FAIL = "1";
    try {
      const { checks } = await runGatesPreflight({
        settings: settingsWith({ anttBinaryPath: antt, anttCoreBinaryPath: core }),
        cwd: dir,
        fixtureDir: FIXTURE,
      });
      const anttCheck = checks.find((c) => c.id === "antt");
      expect(anttCheck?.status).toBe("error");
      expect(anttCheck?.detail).toContain("rejected");
    } finally {
      if (prev === undefined) delete process.env.FAKE_ANTT_FAIL;
      else process.env.FAKE_ANTT_FAIL = prev;
    }
  });

  it("reports antt error when the fixture directory is absent", async () => {
    const dir = await tmp();
    const { antt, core } = await fakeTools(dir);
    const { checks } = await runGatesPreflight({
      settings: settingsWith({ anttBinaryPath: antt, anttCoreBinaryPath: core }),
      cwd: dir,
      fixtureDir: path.join(dir, "no-fixture"),
    });
    expect(checks.find((c) => c.id === "antt")?.status).toBe("error");
  });

  it("e2e: skipped when disabled, error when enabled without a command or unsafe", async () => {
    const dir = await tmp();
    const disabled = await runGatesPreflight({
      settings: settingsWith({ qualityGates: { e2e: { enabled: false, command: ["node"] } } }),
      cwd: dir,
    });
    expect(disabled.checks.find((c) => c.id === "e2e")?.status).toBe("skipped");

    const noCommand = await runGatesPreflight({
      settings: settingsWith({ qualityGates: { e2e: { enabled: true, command: [] } } }),
      cwd: dir,
    });
    expect(noCommand.checks.find((c) => c.id === "e2e")?.status).toBe("error");

    const unsafe = await runGatesPreflight({
      settings: settingsWith({ qualityGates: { e2e: { enabled: true, command: ["sudo", "make", "test"] } } }),
      cwd: dir,
    });
    expect(unsafe.checks.find((c) => c.id === "e2e")?.status).toBe("error");
    expect(unsafe.checks.find((c) => c.id === "e2e")?.detail).toContain("isSafeGateArgv");
  });

  it("e2e: a path argv[0] is checked for existence, not executed with --version", async () => {
    const dir = await tmp();
    const script = path.join(dir, "run-e2e.sh");
    await writeExecutable(script, "#!/bin/sh\nexit 0\n");
    const ok = await runGatesPreflight({
      settings: settingsWith({ qualityGates: { e2e: { enabled: true, command: [script, "--fast"] } } }),
      cwd: dir,
    });
    expect(ok.checks.find((c) => c.id === "e2e")?.status).toBe("ok");

    const missing = await runGatesPreflight({
      settings: settingsWith({
        qualityGates: { e2e: { enabled: true, command: [path.join(dir, "absent.sh")] } },
      }),
      cwd: dir,
    });
    expect(missing.checks.find((c) => c.id === "e2e")?.status).toBe("missing");
  });

  it("deslop: a failing -V probe is an error, not ok", async () => {
    const dir = await tmp();
    const bad = await writeExecutable(path.join(dir, "bad-deslop"), "#!/bin/sh\nexit 3\n");
    const { checks } = await runGatesPreflight({
      settings: settingsWith({
        qualityGates: { deslop: { enabled: true, binaryPath: bad } },
        anttBinaryPath: path.join(dir, "no-antt"),
        anttCoreBinaryPath: path.join(dir, "no-core"),
      }),
      cwd: dir,
      fixtureDir: FIXTURE,
    });
    expect(checks.find((c) => c.id === "deslop")?.status).toBe("error");
  });

  it("e2e: commandSource=manifest with no settings command is skipped, not an error", async () => {
    const dir = await tmp();
    const { checks } = await runGatesPreflight({
      settings: settingsWith({
        qualityGates: { e2e: { enabled: true, command: [], commandSource: "manifest" } },
      }),
      cwd: dir,
    });
    const e2e = checks.find((c) => c.id === "e2e");
    expect(e2e?.status).toBe("skipped");
    expect(e2e?.detail).toContain(".ade/e2e.json");
  });
});

describe("shared tool-path resolution (preflight == gate)", () => {
  it("resolveToolPath keeps bare names bare and expands path-like values", () => {
    expect(resolveToolPath("antt")).toBe("antt");
    expect(resolveToolPath("deslop-please")).toBe("deslop-please");
    expect(resolveToolPath("~/bin/tool")).toBe(path.join(os.homedir(), "bin", "tool"));
    expect(resolveToolPath("./tool")).toBe(path.resolve("./tool"));
    expect(resolveToolPath("/abs/tool")).toBe("/abs/tool");
  });

  it("anttConfigFromSettings resolves bare binary names for PATH lookup, like the preflight", () => {
    const cfg = anttConfigFromSettings(settingsWith({}), "run-x");
    expect(cfg.binary).toBe("antt");
    expect(cfg.coreBinary).toBe("antt-core");
    const dir = "/tmp/ade-tools";
    const cfg2 = anttConfigFromSettings(
      settingsWith({ anttBinaryPath: `${dir}/antt`, anttCoreBinaryPath: "~/bin/antt-core" }),
      "run-x",
    );
    expect(cfg2.binary).toBe(`${dir}/antt`);
    expect(cfg2.coreBinary).toBe(path.join(os.homedir(), "bin", "antt-core"));
  });
});

// ---------------------------------------------------------------------------
// ade.gates.setup: installer launch, report verification, apply
// ---------------------------------------------------------------------------

import {
  applySetupReport,
  applySetupPatches,
  buildInstallerPrompt,
  pickAskingLaunch,
  startGateSetup,
  verifySetupPaths,
} from "../server/gates/gate-setup";
import { registerAdeHooks } from "../server/hooks";
import type { PluginSettings } from "@getpaseo/plugin/server";
import type { AdeSettings } from "../shared/settings";
import { readFile } from "node:fs/promises";

function makeSettingsPlugin(overrides: Record<string, unknown> = {}) {
  const values = adeSettingsSchema.parse(overrides);
  return {
    async read() {
      return { status: "ready" as const, revision: "1", values };
    },
    subscribe() {
      return () => {};
    },
  } as unknown as PluginSettings<typeof adeSettingsSchema>;
}

interface FakeProviderEntry {
  provider: string;
  enabled?: boolean;
  status?: string;
  modes?: { id: string; label?: string; isUnattended?: boolean }[];
  models?: { id: string; label: string; isSelectable?: boolean; isDefault?: boolean }[];
  defaultModeId?: string | null;
}

function makePaseo(entries: FakeProviderEntry[], onCreate?: (opts: Record<string, unknown>) => void) {
  const created: { opts: Record<string, unknown>; run: { prompt: string; calls: number } }[] = [];
  const snapshot = {
    entries: entries.map((e) => ({
      provider: e.provider,
      enabled: e.enabled ?? true,
      status: e.status ?? "ready",
      modes: e.modes ?? [],
      models: e.models ?? [],
      ...(e.defaultModeId !== undefined ? { defaultModeId: e.defaultModeId } : {}),
    })),
  };
  const paseo = {
    providers: {
      waitForReady: async () => snapshot,
      snapshot: async () => snapshot,
      listModes: async () => ({ modes: [] }),
      listModels: async () => ({ models: [] }),
    },
    agents: {
      create: async (opts: Record<string, unknown>) => {
        onCreate?.(opts);
        const run = { prompt: "", calls: 0 };
        created.push({ opts, run });
        return {
          id: `agent-${created.length}`,
          run: async (prompt: string) => {
            run.prompt = prompt;
            run.calls += 1;
            return { status: "idle" as const, final: null, error: null, lastMessage: "done" };
          },
        };
      },
    },
  };
  return { paseo: paseo as never, created };
}

const ASKING_PROVIDER: FakeProviderEntry = {
  provider: "prov-a",
  modes: [
    { id: "default", label: "Default" },
    { id: "auto", label: "Auto", isUnattended: true },
  ],
  models: [{ id: "big-model", label: "Big", isDefault: true }],
  defaultModeId: "default",
};

describe("pickAskingLaunch", () => {
  it("returns null when every ready provider is unattended-only", async () => {
    const { paseo } = makePaseo([
      { provider: "p1", modes: [{ id: "auto", isUnattended: true }], models: [{ id: "m", label: "M" }] },
      { provider: "p2", enabled: false, modes: [{ id: "ask" }], models: [{ id: "m", label: "M" }] },
    ]);
    expect(await pickAskingLaunch(paseo)).toBeNull();
  });

  it("picks the asking mode and default model of the first usable provider", async () => {
    const { paseo } = makePaseo([
      { provider: "unattended-only", modes: [{ id: "auto", isUnattended: true }], models: [{ id: "m", label: "M" }] },
      ASKING_PROVIDER,
    ]);
    const launch = await pickAskingLaunch(paseo);
    expect(launch).toEqual({
      provider: "prov-a",
      model: "big-model",
      providerModel: "prov-a/big-model",
      modeId: "default",
    });
  });

  it("skips plan/read-only asking modes and prefers edit-capable ones", async () => {
    const { paseo } = makePaseo([
      {
        provider: "prov-mixed",
        modes: [
          { id: "plan", label: "Plan" },
          { id: "build", label: "Build" },
        ],
        models: [{ id: "m", label: "M" }],
        defaultModeId: "plan",
      },
    ]);
    const launch = await pickAskingLaunch(paseo);
    expect(launch?.provider).toBe("prov-mixed");
    expect(launch?.modeId).toBe("build");

    // A provider whose only asking mode is plan/read-only cannot install anything.
    const { paseo: paseo2 } = makePaseo([
      { provider: "p1", modes: [{ id: "plan", label: "Plan" }], models: [{ id: "m", label: "M" }] },
      { provider: "p2", modes: [{ id: "ask", label: "Ask" }], models: [{ id: "m", label: "M" }] },
    ]);
    expect(await pickAskingLaunch(paseo2)).toBeNull();
  });
});

describe("startGateSetup", () => {
  it("refuses when setupAllowedRoots is empty", async () => {
    const dir = await tmp();
    const store = new AdeRunStore(path.join(dir, "runs.json"));
    await store.init();
    const { paseo } = makePaseo([ASKING_PROVIDER]);
    const session = await startGateSetup(
      { paseo, store, settingsValues: settingsWith({ setupAllowedRoots: [] }) },
      { projectPath: dir, tools: ["deslop"] },
    );
    expect(session.status).toBe("refused");
    expect(session.error).toContain("setupAllowedRoots");
    expect(session.audit.some((a) => a.kind === "launch" && a.summary.includes("refused"))).toBe(true);
    await store.flush();
  });

  it("refuses when no provider has an asking mode", async () => {
    const dir = await tmp();
    const store = new AdeRunStore(path.join(dir, "runs.json"));
    await store.init();
    const { paseo, created } = makePaseo([
      { provider: "p1", modes: [{ id: "auto", isUnattended: true }], models: [{ id: "m", label: "M" }] },
    ]);
    const session = await startGateSetup(
      { paseo, store, settingsValues: settingsWith({ setupAllowedRoots: [dir] }) },
      { projectPath: dir, tools: ["deslop"] },
    );
    expect(session.status).toBe("refused");
    expect(created).toHaveLength(0);
    await store.flush();
  });

  it("launches an installer agent in an asking mode with the right labels", async () => {
    const dir = await tmp();
    const store = new AdeRunStore(path.join(dir, "runs.json"));
    await store.init();
    const { paseo, created } = makePaseo([ASKING_PROVIDER]);
    const session = await startGateSetup(
      { paseo, store, settingsValues: settingsWith({ setupAllowedRoots: [dir] }) },
      { projectPath: dir, tools: ["deslop", "antt"], sandboxHome: path.join(dir, "home") },
    );
    expect(session.status).toBe("running");
    expect(session.agentId).toBe("agent-1");
    expect(session.provider).toBe("prov-a");
    expect(session.model).toBe("big-model");
    expect(created).toHaveLength(1);
    const opts = created[0]!.opts as {
      config: { provider: string; modeId?: string };
      cwd: string;
      labels: Record<string, string>;
      env?: Record<string, string>;
    };
    expect(opts.config).toEqual({ provider: "prov-a/big-model", modeId: "default" });
    expect(opts.cwd).toBe(dir);
    expect(opts.labels["ade/tools"]).toBe("true");
    expect(opts.labels["ade/role"]).toBe("installer");
    expect(opts.labels["ade/setup"]).toBe(session.id);
    expect(opts.env?.HOME).toBe(path.join(dir, "home"));
    // The installer prompt names the project, roots and the report tool.
    expect(created[0]!.run.calls).toBe(1);
    expect(created[0]!.run.prompt).toContain(dir);
    expect(created[0]!.run.prompt).toContain("ade_gate_setup_report");
    // The idle turn completion is audited.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    const after = store.getSetupSession(session.id);
    expect(after?.audit.some((a) => a.summary.includes("installer turn finished"))).toBe(true);
    await store.flush();
  });

  it("marks the session failed when agents.create throws", async () => {
    const dir = await tmp();
    const store = new AdeRunStore(path.join(dir, "runs.json"));
    await store.init();
    const { paseo } = makePaseo([ASKING_PROVIDER]);
    (paseo as unknown as { agents: { create: (o: unknown) => Promise<unknown> } }).agents.create = async () => {
      throw new Error("provider exploded");
    };
    const session = await startGateSetup(
      { paseo, store, settingsValues: settingsWith({ setupAllowedRoots: [dir] }) },
      { projectPath: dir, tools: ["deslop"] },
    );
    expect(session.status).toBe("failed");
    expect(session.error).toContain("provider exploded");
    expect(session.agentId).toBeUndefined();
    expect(session.audit.some((a) => a.kind === "launch" && a.summary.includes("launch failed"))).toBe(true);
    await store.flush();
  });

  it("scopes the installer prompt to the requested tools", () => {
    const onlyDeslop = buildInstallerPrompt({ projectPath: "/p", tools: ["deslop"], allowedRoots: ["/r"] });
    expect(onlyDeslop).toContain("deslop-please");
    expect(onlyDeslop).not.toContain("AnTT prover");
    expect(onlyDeslop).not.toContain("e2e gate");
    expect(onlyDeslop).not.toContain("vendor/rattle");

    const all = buildInstallerPrompt({ projectPath: "/p", tools: [], allowedRoots: ["/r"] });
    expect(all).toContain("AnTT prover");
    expect(all).toContain("deslop-please");
    expect(all).toContain("e2e gate");
  });
});

describe("verifySetupPaths", () => {
  it("verifies absolute in-root paths per setting kind", async () => {
    const dir = await tmp();
    const root = path.join(dir, "tools");
    await mkdir(root, { recursive: true });
    const bin = await writeExecutable(path.join(root, "deslop"), "#!/bin/sh\nexit 0\n");
    const lib = path.join(root, "lib");
    await mkdir(lib);
    const outside = await tmp("ade-outside-");
    const outsideDir = path.join(outside, "dir");
    await mkdir(outsideDir);

    const checks = await verifySetupPaths({
      paths: [
        { setting: "qualityGates.deslop.binaryPath", path: bin },
        { setting: "anttLibPath", path: lib },
        { setting: "anttLibPath", path: outsideDir }, // exists but outside roots
        { setting: "qualityGates.deslop.binaryPath", path: path.join(root, "missing") }, // inside, absent
        { setting: "anttBinaryPath", path: "relative/path" }, // not absolute
        { setting: "unknown.setting", path: bin }, // ADE does not know it
      ],
      projectPath: dir,
      allowedRoots: [root],
    });
    expect(checks.map((c) => [c.verified, c.inRoots])).toEqual([
      [true, true],
      [true, true],
      [true, false],
      [false, true],
      [false, false],
      [false, true],
    ]);
    expect(checks[5]?.detail).toContain("unknown setting");
  });

  it("rejects a directory reported as a binary and binaries that fail the preflight probe", async () => {
    const dir = await tmp();
    const root = path.join(dir, "tools");
    // A searchable directory passes X_OK — it must not verify as a binary.
    await mkdir(path.join(root, "bin-dir"), { recursive: true });
    const good = await writeExecutable(path.join(root, "deslop"), "#!/bin/sh\nexit 0\n");
    const failing = await writeExecutable(path.join(root, "bad-deslop"), "#!/bin/sh\nexit 3\n");

    const checks = await verifySetupPaths({
      paths: [
        { setting: "qualityGates.deslop.binaryPath", path: path.join(root, "bin-dir") },
        { setting: "qualityGates.deslop.binaryPath", path: good },
        { setting: "qualityGates.deslop.binaryPath", path: failing },
      ],
      projectPath: dir,
      allowedRoots: [root],
      probe: { settings: settingsWith({}), cwd: dir },
    });
    expect(checks[0]).toMatchObject({ verified: false, inRoots: true });
    expect(checks[0]?.detail).toContain("not a regular file");
    expect(checks[1]?.verified).toBe(true);
    expect(checks[2]?.verified).toBe(false);
  });

  it("probes anttBinaryPath against the co-reported lib/core, not stale settings", async () => {
    const dir = await tmp();
    const root = path.join(dir, "tools");
    await mkdir(root, { recursive: true });
    const lib = path.join(root, "antt-lib");
    await mkdir(lib);
    const core = await writeExecutable(path.join(root, "antt-core"), "#!/bin/sh\nexit 0\n");
    // The fake antt fails unless antt-project.json mounts the reported lib as std —
    // exactly what the real fixture check needs (std/native imports).
    const antt = await writeExecutable(
      path.join(root, "antt"),
      `#!/bin/sh\nnode -e 'const fs=require("fs");const p=JSON.parse(fs.readFileSync("antt-project.json","utf8"));if(!p.mounts||p.mounts.std!==${JSON.stringify(lib)}){console.error("missing std mount: "+JSON.stringify(p.mounts));process.exit(1)}'\n`,
    );

    const checks = await verifySetupPaths({
      paths: [
        { setting: "anttBinaryPath", path: antt },
        { setting: "anttCoreBinaryPath", path: core },
        { setting: "anttLibPath", path: lib },
      ],
      projectPath: dir,
      allowedRoots: [root],
      // Empty settings: without the co-reported overlay the fixture check cannot mount std.
      probe: { settings: settingsWith({}), cwd: dir, fixtureDir: FIXTURE },
    });
    expect(checks.map((c) => [c.setting, c.verified, c.inRoots])).toEqual([
      ["anttBinaryPath", true, true],
      ["anttCoreBinaryPath", true, true],
      ["anttLibPath", true, true],
    ]);
  });
});

describe("applySetupReport", () => {
  async function setupWithReport(dir: string, reportPaths: { setting: string; path: string }[]) {
    const store = new AdeRunStore(path.join(dir, "runs.json"));
    await store.init();
    const s = session("s-apply", {
      status: "reported",
      projectPath: dir,
      report: { paths: reportPaths.map((p) => ({ ...p, verified: true })) },
    });
    store.upsertSetupSession(s);
    return store;
  }

  it("writes settings only with non-empty verified in-root paths and consent", async () => {
    const dir = await tmp();
    const root = path.join(dir, "tools");
    await mkdir(root, { recursive: true });
    const bin = await writeExecutable(path.join(root, "deslop"), "#!/bin/sh\nexit 0\n");
    const settingsFile = path.join(dir, "plugin-settings", "ade", "ade-config.json");
    const values = settingsWith({
      setupAllowedRoots: [root],
      qualityGates: { deslop: { enabled: true, binaryPath: "deslop-please" } },
    });
    const good = { setting: "qualityGates.deslop.binaryPath", path: bin };

    // No consent, no autoApply: verified but not written.
    {
      const store = await setupWithReport(dir, [good]);
      const res = await applySetupReport({
        store, sessionId: "s-apply", confirmed: false, settingsValues: values, settingsFilePath: settingsFile,
      });
      expect(res.applied).toBe(false);
      expect(res.session.status).toBe("reported");
      await expect(readFile(settingsFile, "utf8")).rejects.toThrow();
      await store.flush();
    }
    // Confirmed: written, other settings preserved.
    {
      const store = await setupWithReport(dir, [good]);
      const res = await applySetupReport({
        store, sessionId: "s-apply", confirmed: true, settingsValues: values, settingsFilePath: settingsFile,
      });
      expect(res.applied).toBe(true);
      expect(res.session.status).toBe("applied");
      const written = JSON.parse(await readFile(settingsFile, "utf8"));
      expect(written.values.qualityGates.deslop.binaryPath).toBe(bin);
      expect(written.values.qualityGates.deslop.enabled).toBe(true);
      await store.flush();
    }
    // setupAutoApply counts as consent.
    {
      const store = await setupWithReport(dir, [good]);
      const auto = settingsWith({ setupAllowedRoots: [root], setupAutoApply: true });
      const res = await applySetupReport({
        store, sessionId: "s-apply", confirmed: false, settingsValues: auto, settingsFilePath: settingsFile,
      });
      expect(res.applied).toBe(true);
      await store.flush();
    }
    // A path outside the roots blocks the whole write even when confirmed.
    {
      const outside = await tmp("ade-outside-");
      const outsideBin = await writeExecutable(path.join(outside, "deslop"), "#!/bin/sh\nexit 0\n");
      const store = await setupWithReport(dir, [good, { setting: "anttBinaryPath", path: outsideBin }]);
      const res = await applySetupReport({
        store, sessionId: "s-apply", confirmed: true, settingsValues: values, settingsFilePath: settingsFile,
      });
      expect(res.applied).toBe(false);
      expect(res.reason).toContain("outside");
      await store.flush();
    }
    // An empty report never writes.
    {
      const store = await setupWithReport(dir, []);
      const res = await applySetupReport({
        store, sessionId: "s-apply", confirmed: true, settingsValues: values, settingsFilePath: settingsFile,
      });
      expect(res.applied).toBe(false);
      await store.flush();
    }
  });

  it("does not write a directory reported as a binary, even when confirmed", async () => {
    const dir = await tmp();
    const root = path.join(dir, "tools");
    await mkdir(path.join(root, "fake-bin"), { recursive: true });
    const settingsFile = path.join(dir, "plugin-settings", "ade", "ade-config.json");
    const store = await setupWithReport(dir, [
      { setting: "qualityGates.deslop.binaryPath", path: path.join(root, "fake-bin") },
    ]);
    const res = await applySetupReport({
      store,
      sessionId: "s-apply",
      confirmed: true,
      settingsValues: settingsWith({ setupAllowedRoots: [root] }),
      settingsFilePath: settingsFile,
    });
    expect(res.applied).toBe(false);
    expect(res.checks[0]?.verified).toBe(false);
    await expect(readFile(settingsFile, "utf8")).rejects.toThrow();
    await store.flush();
  });

  it("preserves audit entries appended while verification is in flight", async () => {
    const dir = await tmp();
    const root = path.join(dir, "tools");
    await mkdir(root, { recursive: true });
    // A slow probe keeps verifySetupPaths busy so we can append an audit entry mid-apply.
    // The fake binary touches a marker when it starts; waiting on the marker (not a
    // real-clock sleep) lands the append inside the probe's sleep window deterministically.
    const marker = path.join(dir, "probe-started");
    const bin = await writeExecutable(
      path.join(root, "deslop"),
      `#!/bin/sh\ntouch '${marker}'\nsleep 0.4\nexit 0\n`,
    );
    const settingsFile = path.join(dir, "plugin-settings", "ade", "ade-config.json");
    const store = await setupWithReport(dir, [{ setting: "qualityGates.deslop.binaryPath", path: bin }]);
    const pending = applySetupReport({
      store,
      sessionId: "s-apply",
      confirmed: true,
      settingsValues: settingsWith({ setupAllowedRoots: [root] }),
      settingsFilePath: settingsFile,
    });
    await vi.waitFor(
      async () => {
        await access(marker);
      },
      { timeout: 10_000, interval: 20 },
    );
    store.appendSetupAudit("s-apply", { kind: "permission", verdict: "auto", summary: "mid-apply audit" });
    const res = await pending;
    expect(res.applied).toBe(true);
    const summaries = res.session.audit.map((a) => a.summary);
    expect(summaries).toContain("mid-apply audit");
    expect(summaries.some((s) => s.includes("wrote settings"))).toBe(true);
    await store.flush();
  });

  it("stamps the written settings file with the current schema version", async () => {
    const dir = await tmp();
    const root = path.join(dir, "tools");
    await mkdir(root, { recursive: true });
    const bin = await writeExecutable(path.join(root, "deslop"), "#!/bin/sh\nexit 0\n");
    const settingsFile = path.join(dir, "plugin-settings", "ade", "ade-config.json");
    await mkdir(path.dirname(settingsFile), { recursive: true });
    await writeFile(settingsFile, JSON.stringify({ version: 8, values: { setupAllowedRoots: [root] } }), "utf8");
    const store = await setupWithReport(dir, [{ setting: "qualityGates.deslop.binaryPath", path: bin }]);
    const res = await applySetupReport({
      store,
      sessionId: "s-apply",
      confirmed: true,
      settingsValues: settingsWith({ setupAllowedRoots: [root] }),
      settingsFilePath: settingsFile,
    });
    expect(res.applied).toBe(true);
    const written = JSON.parse(await readFile(settingsFile, "utf8"));
    expect(written.version).toBe(adeSettings.version);
    expect(written.values.setupAllowedRoots).toEqual([root]);
    await store.flush();
  });

  it("applySetupPatches only patches known writable settings", () => {
    const values = settingsWith({});
    const patched = applySetupPatches(values, [
      { setting: "anttBinaryPath", path: "/x/antt", verified: true, inRoots: true },
      { setting: "nope", path: "/x/nope", verified: true, inRoots: true },
      { setting: "anttLibPath", path: "/outside", verified: true, inRoots: false },
    ]);
    expect(patched.anttBinaryPath).toBe("/x/antt");
    expect(patched.anttLibPath).toBe("");
    expect((patched as Record<string, unknown>).nope).toBeUndefined();
  });
});

describe("ade_gate_setup_report tool (hooks)", () => {
  async function openInstaller(store: AdeRunStore, settings: PluginSettings<typeof adeSettingsSchema>, agentId = "inst-1") {
    const hooks: Record<string, (event: unknown, ctx: unknown) => Promise<unknown>> = {};
    const server = {
      addHook(name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) {
        hooks[name] = fn;
        return () => {};
      },
    };
    registerAdeHooks(server as never, { store, settings });
    const opened = (await hooks["agent.open.before"]!({
      request: {
        purpose: "run",
        labels: { "ade/tools": "true", "ade/role": "installer", "ade/setup": "s-1" },
        capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
        tools: [],
        appendSystemPrompt: [],
      },
    }, { paseo: {} })) as { tools: { name: string; execute: (i: unknown, c: unknown) => Promise<{ text: string }> }[] };
    const tool = opened.tools.find((t) => t.name === "ade_gate_setup_report");
    expect(tool).toBeDefined();
    return { tool: tool!, agent: { id: agentId } };
  }

  it("is attached only to installer agents and records the report on the session", async () => {
    const dir = await tmp();
    const root = path.join(dir, "tools");
    await mkdir(root, { recursive: true });
    const bin = await writeExecutable(path.join(root, "deslop"), "#!/bin/sh\nexit 0\n");
    const store = new AdeRunStore(path.join(dir, "runs.json"));
    await store.init();
    store.upsertSetupSession(
      session("s-1", { status: "running", agentId: "inst-1", projectPath: dir }),
    );
    const settings = makeSettingsPlugin({ setupAllowedRoots: [root] });
    const { tool, agent } = await openInstaller(store, settings);

    const res = await tool.execute(
      { paths: [{ setting: "qualityGates.deslop.binaryPath", path: bin }], notes: "installed" },
      { agent },
    );
    expect(res.text).toContain("Report recorded");
    expect(res.text).toContain("verified");
    const after = store.getSetupSession("s-1");
    expect(after?.status).toBe("reported");
    expect(after?.report?.paths[0]?.verified).toBe(true);
    expect(after?.audit.some((a) => a.kind === "report")).toBe(true);

    // A non-installer agent is refused by the tool.
    const other = await tool.execute({ paths: [{ setting: "x", path: bin }] }, { agent: { id: "nobody" } });
    expect(other.text).toContain("Refused");
    await store.flush();
  });

  it("auto-applies a verified report when setupAutoApply is on", async () => {
    const dir = await tmp();
    const root = path.join(dir, "tools");
    await mkdir(root, { recursive: true });
    const bin = await writeExecutable(path.join(root, "deslop"), "#!/bin/sh\nexit 0\n");
    const paseoHome = path.join(dir, "paseo-home");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = paseoHome;
    try {
      const store = new AdeRunStore(path.join(dir, "runs.json"));
      await store.init();
      store.upsertSetupSession(
        session("s-1", { status: "running", agentId: "inst-1", projectPath: dir }),
      );
      const settings = makeSettingsPlugin({
        setupAllowedRoots: [root],
        setupAutoApply: true,
        qualityGates: { deslop: { enabled: true, binaryPath: "deslop-please" } },
      });
      const { tool, agent } = await openInstaller(store, settings);
      const res = await tool.execute(
        { paths: [{ setting: "qualityGates.deslop.binaryPath", path: bin }] },
        { agent },
      );
      expect(res.text).toContain("applied automatically");
      expect(store.getSetupSession("s-1")?.status).toBe("applied");
      const written = JSON.parse(
        await readFile(path.join(paseoHome, "plugin-settings", "ade", "ade-config.json"), "utf8"),
      );
      expect(written.values.qualityGates.deslop.binaryPath).toBe(bin);
      await store.flush();
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });
});

// ---------------------------------------------------------------------------
// Installer permission hook (agent.permission.before, REQ-6)
// ---------------------------------------------------------------------------

describe("installer permission hook", () => {
  async function setup(
    dir: string,
    opts: { timeoutMinutes?: number; sandboxHome?: string; failRespond?: boolean } = {},
  ) {
    const store = new AdeRunStore(path.join(dir, "runs.json"));
    await store.init();
    store.upsertSetupSession(
      session("s-1", {
        status: "running",
        agentId: "inst-1",
        projectPath: dir,
        ...(opts.sandboxHome ? { sandboxHome: opts.sandboxHome } : {}),
      }),
    );
    const settings = makeSettingsPlugin({
      setupAllowedRoots: [dir],
      ...(opts.timeoutMinutes ? { setupPermissionTimeoutMinutes: opts.timeoutMinutes } : {}),
    });
    const responses: { requestId: string; behavior: string; message?: string }[] = [];
    const notifications: { title: string; body: string }[] = [];
    // Requests the hook left unanswered (needs_bypass) stay pending until a
    // person answers; tests clear this to simulate an approval.
    const pending: { id: string }[] = [];
    const hooks: Record<string, (event: unknown, ctx: unknown) => Promise<unknown>> = {};
    const server = {
      addHook(name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) {
        hooks[name] = fn;
        return () => {};
      },
    };
    registerAdeHooks(server as never, {
      store,
      settings,
      notifications: {
        send: async (input: { title: string; body: string }) => {
          notifications.push(input);
          return { status: "sent" as const, notificationId: "n-1" };
        },
      } as never,
    });
    const paseo = {
      agents: {
        ref: () => ({
          pendingPermissions: pending,
          refresh: async () => {},
          respondToPermission: async (r: {
            requestId: string;
            response: { behavior: string; message?: string };
          }) => {
            if (opts.failRespond) throw new Error("respond failed");
            responses.push({
              requestId: r.requestId,
              behavior: r.response.behavior,
              message: r.response.message,
            });
          },
        }),
      },
    };
    const perm = hooks["agent.permission.before"]!;
    let seq = 0;
    const fire = async (request: Record<string, unknown>, agentId = "inst-1") => {
      const req = {
        id: `req-${seq++}`,
        kind: "tool",
        name: "Bash",
        ...request,
      };
      const before = responses.length;
      await perm(
        {
          agent: { id: agentId, cwd: dir, title: "installer" },
          request: req,
        },
        { paseo },
      );
      if (responses.length === before) pending.push({ id: req.id as string });
    };
    return { store, responses, notifications, pending, fire };
  }

  it("auto-approves plain in-scope shell commands and audits them", async () => {
    const dir = await tmp();
    const { store, responses, fire } = await setup(dir);
    await fire({ input: { command: "make" } });
    await fire({ detail: { type: "shell", command: "ls -la" } });
    expect(responses.map((r) => r.behavior)).toEqual(["allow", "allow"]);
    const audits = store.getSetupSession("s-1")?.audit.filter((a) => a.kind === "permission") ?? [];
    expect(audits.map((a) => a.verdict)).toEqual(["auto", "auto"]);
    await store.flush();
  });

  it("denies destructive commands", async () => {
    const dir = await tmp();
    const { store, responses, fire } = await setup(dir);
    await fire({ input: { command: "rm -rf /" } });
    expect(responses).toHaveLength(1);
    expect(responses[0]?.behavior).toBe("deny");
    const audit = store.getSetupSession("s-1")?.audit.find((a) => a.kind === "permission");
    expect(audit?.verdict).toBe("deny");
    await store.flush();
  });

  it("leaves risky commands to the Paseo prompt: no response, notification + audit", async () => {
    const dir = await tmp();
    const { store, responses, notifications, fire } = await setup(dir);
    await fire({ input: { command: "sudo apt-get install -y foo" } });
    expect(responses).toHaveLength(0);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.title).toContain("approval");
    const audit = store.getSetupSession("s-1")?.audit.find((a) => a.kind === "permission");
    expect(audit?.verdict).toBe("needs_bypass");
    expect(audit?.requestId).toBeTruthy();
    await store.flush();
  });

  it("non-shell requests (edits, plan exits) always need a person", async () => {
    const dir = await tmp();
    const { responses, fire } = await setup(dir);
    await fire({ kind: "plan", name: "ExitPlanMode" });
    await fire({ kind: "tool", name: "Write", input: { path: "/etc/x", content: "y" } });
    expect(responses).toHaveLength(0);
  });

  it("denies a needs_bypass request after setupPermissionTimeoutMinutes", async () => {
    vi.useFakeTimers();
    try {
      const dir = await tmp();
      const { store, responses, fire } = await setup(dir, { timeoutMinutes: 1 });
      await fire({ input: { command: "sudo id" } });
      expect(responses).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(61_000);
      expect(responses).toHaveLength(1);
      expect(responses[0]?.behavior).toBe("deny");
      expect(responses[0]?.message).toContain("no approval");
      const audits = store.getSetupSession("s-1")?.audit.filter((a) => a.kind === "permission") ?? [];
      expect(audits.map((a) => a.verdict)).toEqual(["needs_bypass", "deny"]);
      await store.flush();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not deny or audit a needs_bypass request a person already answered", async () => {
    vi.useFakeTimers();
    try {
      const dir = await tmp();
      const { store, responses, pending, fire } = await setup(dir, { timeoutMinutes: 1 });
      await fire({ input: { command: "sudo id" } });
      expect(pending).toHaveLength(1);
      // A person approves in the Paseo prompt before the timeout fires.
      pending.length = 0;
      await vi.advanceTimersByTimeAsync(61_000);
      expect(responses).toHaveLength(0);
      const audits = store.getSetupSession("s-1")?.audit.filter((a) => a.kind === "permission") ?? [];
      expect(audits.map((a) => a.verdict)).toEqual(["needs_bypass"]);
      await store.flush();
    } finally {
      vi.useRealTimers();
    }
  });

  it("never auto-approves pushes or outward/service commands — they need a person", async () => {
    const dir = await tmp();
    const { store, responses, notifications, fire } = await setup(dir);
    for (const cmd of [
      "git push origin main",
      "git -C /repo push",
      "ssh host ls",
      "scp f host:/x",
      "systemctl --user enable x",
      "kill -9 1",
    ]) {
      await fire({ input: { command: cmd } });
    }
    // Nothing was answered by ADE; every request went to the Paseo prompt + notification.
    expect(responses).toHaveLength(0);
    expect(notifications.length).toBeGreaterThanOrEqual(6);
    const audits = store.getSetupSession("s-1")?.audit.filter((a) => a.kind === "permission") ?? [];
    expect(audits.every((a) => a.verdict === "needs_bypass")).toBe(true);
    await store.flush();
  });

  it("still denies git push --force outright", async () => {
    const dir = await tmp();
    const { responses, fire } = await setup(dir);
    await fire({ input: { command: "git push --force origin main" } });
    expect(responses).toHaveLength(1);
    expect(responses[0]?.behavior).toBe("deny");
  });

  it("expands ~ against the session sandbox HOME, not the daemon's", async () => {
    const dir = await tmp();
    const sandbox = path.join(dir, "sandbox-home");
    const { responses, fire } = await setup(dir, { sandboxHome: sandbox });
    // ~/x resolves inside the sandbox (an allowed root via projectPath? no — sandbox is
    // under dir, and roots = setupAllowedRoots [dir] + projectPath dir) → auto.
    await fire({ input: { command: "cp f ~/x" } });
    expect(responses.map((r) => r.behavior)).toEqual(["allow"]);
  });

  it("denies a destructive command even on a non-tool request", async () => {
    const dir = await tmp();
    const { responses, fire } = await setup(dir);
    await fire({ kind: "plan", name: "ExitPlanMode", input: { command: "rm -rf /" } });
    expect(responses).toHaveLength(1);
    expect(responses[0]?.behavior).toBe("deny");
  });

  it("writes the audit entry even when respondToPermission throws", async () => {
    const dir = await tmp();
    const { store, fire } = await setup(dir, { failRespond: true });
    await expect(fire({ input: { command: "rm -rf /" } })).rejects.toThrow("respond failed");
    const audit = store.getSetupSession("s-1")?.audit.find((a) => a.kind === "permission");
    expect(audit?.verdict).toBe("deny");
    await store.flush();
  });

  it("replaces the pending timeout when the hook fires twice for one requestId", async () => {
    vi.useFakeTimers();
    try {
      const dir = await tmp();
      const { store, responses, fire } = await setup(dir, { timeoutMinutes: 1 });
      const request = { id: "req-dupe", input: { command: "sudo id" } };
      await fire(request);
      await fire(request);
      await vi.advanceTimersByTimeAsync(61_000);
      // Only the latest timer fires: exactly one deny for the duplicated request.
      expect(responses).toHaveLength(1);
      expect(responses[0]?.requestId).toBe("req-dupe");
      const audits = store.getSetupSession("s-1")?.audit.filter((a) => a.kind === "permission") ?? [];
      expect(audits.filter((a) => a.verdict === "deny")).toHaveLength(1);
      await store.flush();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores agents that are neither installer nor run agents", async () => {
    const dir = await tmp();
    const { responses, fire } = await setup(dir);
    await fire({ input: { command: "rm -rf /" } }, "stranger");
    expect(responses).toHaveLength(0);
  });

  it("does not classify for finished sessions", async () => {
    const dir = await tmp();
    const store = new AdeRunStore(path.join(dir, "runs.json"));
    await store.init();
    store.upsertSetupSession(session("s-1", { status: "applied", agentId: "inst-1", projectPath: dir }));
    const responses: unknown[] = [];
    const hooks: Record<string, (e: unknown, c: unknown) => Promise<unknown>> = {};
    const server = {
      addHook(n: string, f: (e: unknown, c: unknown) => Promise<unknown>) {
        hooks[n] = f;
        return () => {};
      },
    };
    registerAdeHooks(server as never, { store, settings: makeSettingsPlugin({}) });
    await hooks["agent.permission.before"]!(
      {
        agent: { id: "inst-1", cwd: dir, title: "installer" },
        request: { id: "r1", kind: "tool", name: "Bash", input: { command: "rm -rf /" } },
      },
      {
        paseo: {
          agents: {
            ref: () => ({ respondToPermission: async (r: unknown) => responses.push(r) }),
          },
        },
      },
    );
    expect(responses).toHaveLength(0);
    await store.flush();
  });
});
