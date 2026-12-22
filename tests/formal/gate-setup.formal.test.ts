/**
 * Conformance property test for task-5 (ADE quality-gate setup), required by
 * `formal/conformance/task-5.json` (`testCommand`: `npx vitest run tests/formal`).
 *
 * FP-5 `setup-write-needs-verify-and-consent` (formal/src/Lib.antt):
 *   if applySetupReport writes settings then the reported path list is non-empty,
 *   every path has inRoots = true and verified = true, and (confirmed or autoApply).
 *   With autoApply = false and confirmed = false there is never a write.
 *
 * The real `applySetupReport` runs against a temp settings file; the inRoots/verified
 * flags come from the same `verifySetupPaths` ADE uses, so the property under test is
 * the write decision itself (verification correctness is unit-tested separately).
 */
import { mkdtemp, mkdir, readFile, rm, writeFile, chmod } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applySetupReport, verifySetupPaths } from "../../server/gates/gate-setup";
import { AdeRunStore } from "../../server/store";
import { SetupSessionSchema, type SetupSession } from "../../shared/contracts";
import { adeSettingsSchema, type AdeSettings } from "../../shared/settings";

const tmpDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function tmp(prefix = "ade-fp5-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function executable(file: string): Promise<string> {
  await writeFile(file, "#!/bin/sh\nexit 0\n", "utf8");
  await chmod(file, 0o755);
  return file;
}

function makeSession(id: string, projectPath: string, paths: { setting: string; path: string }[]): SetupSession {
  const now = new Date().toISOString();
  return SetupSessionSchema.parse({
    id,
    projectPath,
    tools: ["deslop"],
    status: "reported",
    report: { paths: paths.map((p) => ({ ...p, verified: true })) },
    audit: [],
    createdAt: now,
    updatedAt: now,
  });
}

/** Independent oracle for the modeled write decision. */
function oracleWrites(
  flags: readonly { inRoots: boolean; verified: boolean }[],
  confirmed: boolean,
  autoApply: boolean,
): boolean {
  return flags.length > 0 && flags.every((f) => f.inRoots && f.verified) && (confirmed || autoApply);
}

describe("FP-5 setup-write-needs-verify-and-consent", () => {
  it("writes settings iff paths non-empty, all inRoots+verified, and confirmed-or-autoApply", async () => {
    const dir = await tmp();
    const root = path.join(dir, "tools");
    await mkdir(root, { recursive: true });
    const outside = await tmp("ade-fp5-out-");
    await mkdir(path.join(outside, "odir"), { recursive: true });

    // A pool covering every (inRoots, verified) combination for real paths.
    const pool = [
      { setting: "qualityGates.deslop.binaryPath", path: await executable(path.join(root, "deslop")) }, // T,T
      { setting: "qualityGates.deslop.binaryPath", path: path.join(root, "missing") }, // T,F (in root, absent)
      { setting: "anttLibPath", path: path.join(outside, "odir") }, // F,T (outside roots, is a dir)
      { setting: "anttLibPath", path: path.join(outside, "nope") }, // F,F
      { setting: "qualityGates.deslop.binaryPath", path: path.join(root, "deslop") }, // T,T dup setting ok
    ];

    // Pre-compute the flags ADE's verifier assigns (the modeled inputs).
    const flags = await verifySetupPaths({
      paths: pool,
      projectPath: dir,
      allowedRoots: [root],
    });
    expect(flags.map((f) => [f.inRoots, f.verified])).toEqual([
      [true, true],
      [true, false],
      [false, true],
      [false, false],
      [true, true],
    ]);

    const values = (autoApply: boolean): AdeSettings =>
      adeSettingsSchema.parse({ setupAllowedRoots: [root], setupAutoApply: autoApply });

    let caseNo = 0;
    // Every subset of the pool (including empty) × confirmed × autoApply.
    for (let mask = 0; mask < 1 << pool.length; mask++) {
      const chosen = pool.filter((_, i) => (mask & (1 << i)) !== 0);
      const chosenFlags = flags.filter((_, i) => (mask & (1 << i)) !== 0);
      for (const confirmed of [false, true]) {
        for (const autoApply of [false, true]) {
          caseNo += 1;
          const storeDir = await tmp("ade-fp5-run-");
          const store = new AdeRunStore(path.join(storeDir, "runs.json"));
          await store.init();
          const settingsFile = path.join(storeDir, "ade-config.json");
          store.upsertSetupSession(makeSession(`s-${caseNo}`, dir, chosen));

          const res = await applySetupReport({
            store,
            sessionId: `s-${caseNo}`,
            confirmed,
            settingsValues: values(autoApply),
            settingsFilePath: settingsFile,
          });

          let wrote = false;
          try {
            await readFile(settingsFile, "utf8");
            wrote = true;
          } catch {
            wrote = false;
          }
          const expected = oracleWrites(chosenFlags, confirmed, autoApply);
          expect(res.applied, `case ${caseNo} mask=${mask} confirmed=${confirmed} auto=${autoApply}`).toBe(expected);
          expect(wrote, `file write case ${caseNo}`).toBe(expected);
          expect(res.session.status).toBe(expected ? "applied" : "reported");
          await store.flush();
        }
      }
    }
    expect(caseNo).toBe((1 << pool.length) * 4);
  });

  it("never writes when confirmed=false and autoApply=false, whatever the paths", async () => {
    const dir = await tmp();
    const root = path.join(dir, "tools");
    await mkdir(root, { recursive: true });
    const bin = await executable(path.join(root, "deslop"));
    const settingsFile = path.join(dir, "ade-config.json");
    const store = new AdeRunStore(path.join(dir, "runs.json"));
    await store.init();
    store.upsertSetupSession(
      makeSession("s-never", dir, [{ setting: "qualityGates.deslop.binaryPath", path: bin }]),
    );
    const res = await applySetupReport({
      store,
      sessionId: "s-never",
      confirmed: false,
      settingsValues: adeSettingsSchema.parse({ setupAllowedRoots: [root], setupAutoApply: false }),
      settingsFilePath: settingsFile,
    });
    expect(res.applied).toBe(false);
    await expect(readFile(settingsFile, "utf8")).rejects.toThrow();
    await store.flush();
  });
});
