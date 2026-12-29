import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runningText } from "../client/lib/work-helpers";
import { guardedCommand } from "../server/flows/workspace/guarded-command";
import type { CommandResult } from "../server/flows/workspace/command";
import { MachineGuard, type MachineRoom, readOomKills, readRoom, workersFor } from "../server/machine-guard";

const GIB = 1024 ** 3;
const room = (share: number, stall = 0): MachineRoom => ({ share, bytes: share * 30 * GIB, stall });
const never = new AbortController().signal;

describe("MachineGuard", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  function guardAt(first: MachineRoom | null) {
    const state = { room: first };
    const changes: (string | null)[] = [];
    const guard = new MachineGuard({ read: async () => state.room, oomKills: async () => 0, onChange: (reason) => changes.push(reason) });
    const started: string[] = [];
    const enter = (name: string, signal = never) => guard.enter(signal).then(() => void started.push(name));
    return { state, guard, changes, started, enter };
  }

  it("lets everything through at once when memory is plentiful or unknown", async () => {
    for (const reading of [room(0.6), null]) {
      const { enter, started } = guardAt(reading);
      await Promise.all([enter("a"), enter("b"), enter("c")]);
      expect(started).toEqual(["a", "b", "c"]);
    }
  });

  it("holds work back until enough memory is free again, and says why", async () => {
    const { state, guard, changes, enter, started } = guardAt(room(0.1));
    void enter("a");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(started).toEqual([]);
    expect(guard.heldBecause()).toContain("Máy gần hết RAM");
    state.room = room(0.18); // above the line that closes the gate, below the one that opens it
    await vi.advanceTimersByTimeAsync(20_000);
    expect(started).toEqual([]);
    state.room = room(0.5);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(started).toEqual(["a"]);
    expect(changes).toEqual([expect.stringContaining("Máy gần hết RAM"), null]);
  });

  it("holds work back while the machine stands still for memory", async () => {
    const { enter, started } = guardAt(room(0.5, 30));
    void enter("a");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(started).toEqual([]);
  });

  it("starts waiting work one by one, in order", async () => {
    const { state, enter, started } = guardAt(room(0.1));
    for (const name of ["a", "b", "c"]) void enter(name);
    await vi.advanceTimersByTimeAsync(5_000);
    state.room = room(0.3);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(started).toEqual(["a"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(started).toEqual(["a", "b"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(started).toEqual(["a", "b", "c"]);
  });

  it("a canceled job leaves the line and does not block the next", async () => {
    const { state, enter, started } = guardAt(room(0.1));
    const controller = new AbortController();
    const canceled = expect(enter("a", controller.signal)).rejects.toThrow("Run canceled.");
    void enter("b");
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    await canceled;
    state.room = room(0.5);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(started).toEqual(["b"]);
  });

  it("does not wait for good when idle programs hold the memory, unless the machine struggles", async () => {
    const calm = guardAt(room(0.1));
    void calm.enter("a");
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    expect(calm.started).toEqual(["a"]);
    for (const reading of [room(0.02), room(0.1, 30)]) {
      const bad = guardAt(reading);
      void bad.enter("a");
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(bad.started).toEqual([]);
    }
  });
});

it("gives test runners the workers that fit", () => {
  expect(workersFor(room(0.7), 12)).toBe(2); // memory for five, but never more than two
  expect(workersFor(room(0.37), 12)).toBe(2);
  expect(workersFor(room(0.2), 12)).toBe(1);
  expect(workersFor(room(0.05), 12)).toBe(1);
  expect(workersFor(null, 12)).toBe(2);
  expect(workersFor(null, 1)).toBe(1);
});

describe("limits for test runners", () => {
  const names = ["VITEST_MAX_WORKERS", "VITEST_MAX_FORKS", "VITEST_MAX_THREADS"];
  const envOf = () => new MachineGuard({ read: async () => room(0.37) }).env();
  beforeEach(() => names.forEach((name) => vi.stubEnv(name, "")));
  afterEach(() => void vi.unstubAllEnvs());

  it("reach Vitest 3 as well as Vitest 4", async () => {
    const env = await envOf();
    const most = String(workersFor(room(0.37)));
    expect(names.map((name) => env[name])).toEqual([most, most, most]);
    expect([env.VITEST_MIN_FORKS, env.VITEST_MIN_THREADS]).toEqual(["1", "1"]);
  });

  it.each(names)("never go above what the person has set in %s", async (name) => {
    vi.stubEnv(name, "1");
    const env = await envOf();
    expect(names.map((other) => env[other])).toEqual(["1", "1", "1"]);
  });
});

it.skipIf(process.platform !== "linux")("reads this machine", async () => {
  const now = await readRoom();
  expect(now!.share).toBeGreaterThan(0);
  expect(now!.share).toBeLessThanOrEqual(1);
  expect(await readOomKills()).toBeGreaterThanOrEqual(0);
});

describe("guardedCommand", () => {
  const options = { cwd: "/", timeoutMs: 1_000, signal: never };
  const result = (ok: boolean): CommandResult => ({ ok, output: ok ? "fine" : "Worker exited unexpectedly", unavailable: false, durationMs: 1 });

  /** `kills`: processes the kernel kills during each run. */
  function setup(kills: number[]) {
    let total = 3;
    let runs = 0;
    const guard = new MachineGuard({ read: async () => room(0.7), oomKills: async () => total });
    const envs: (string | undefined)[] = [];
    const logs: string[] = [];
    const command = guardedCommand(
      async (_argv, { env }) => {
        envs.push(env?.VITEST_MAX_WORKERS);
        const killed = kills[runs++] ?? 0;
        total += killed;
        return result(killed === 0 && runs > 1);
      },
      guard,
      (_level, message) => void logs.push(message),
    );
    return { command, envs, logs };
  }

  it("runs a check once more, with fewer workers, when the kernel killed one of its processes", async () => {
    const { command, envs, logs } = setup([1, 0]);
    expect(await command(["npm", "test"], options)).toMatchObject({ ok: true });
    expect(envs).toHaveLength(2);
    expect(Number(envs[1])).toBeLessThanOrEqual(Number(envs[0]));
    expect(logs.join()).toContain("hết RAM");
  });

  it("says so when the second run is killed too, and does not repeat an ordinary failure", async () => {
    const twice = setup([1, 1]);
    expect((await twice.command(["npm", "test"], options)).output).toContain("may not come from the code");
    expect(twice.envs).toHaveLength(2);
    const plain = setup([0]);
    expect(await plain.command(["npm", "test"], options)).toMatchObject({ ok: false });
    expect(plain.envs).toHaveLength(1);
  });

  it("leaves git alone", async () => {
    const { command, envs } = setup([1]);
    await command(["git", "status"], options);
    expect(envs).toEqual([undefined]);
  });
});

it("the list says when the machine holds work back", () => {
  const queue = { paused: false, consecutiveFailures: 0, maxActiveRuns: 6, activeRunIds: ["a"], waitingRunIds: [], waitingOnDependencyRunIds: [], gateRunIds: [], engineReady: true };
  expect(runningText(queue)).toBe("1 trên tối đa 6");
  expect(runningText({ ...queue, machineHold: "Máy gần hết RAM (còn 3.0 GB, 10%)" })).toContain("bước mới đang chờ");
});
