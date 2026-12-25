import type { PaseoAgentHandle } from "@getpaseo/client";
import { describe, expect, it } from "vitest";
import { stopLeftoverTurn } from "../server/engine/agent-turn";
import { sameTree } from "../server/fast-worktree";

type Snapshot = { agent: { status: string; archivedAt?: string } } | null;

function fakeAgent(before: Snapshot | Error, after: Snapshot | Error = null) {
  const calls: string[] = [];
  const answer = (name: string, value: Snapshot | Error) => async () => {
    calls.push(name);
    if (value instanceof Error) throw value;
    return value;
  };
  const agent = { refresh: answer("refresh", before), reload: answer("reload", after), archive: answer("archive", null) };
  return { agent: agent as unknown as PaseoAgentHandle, calls };
}
const status = (value: string): Snapshot => ({ agent: { status: value } });

describe("stopLeftoverTurn", () => {
  it.each<[string, Snapshot | Error, Snapshot | Error, string, string[]]>([
    ["leaves an idle agent alone", status("idle"), null, "idle", ["refresh"]],
    ["interrupts a running one", status("running"), status("idle"), "stopped", ["refresh", "reload"]],
    ["archives one that goes on", status("running"), status("running"), "gone", ["refresh", "reload", "archive"]],
    ["archives one that cannot be interrupted", status("initializing"), new Error("no"), "gone", ["refresh", "reload", "archive"]],
    ["archives one whose state is unknown", new Error("offline"), null, "gone", ["refresh", "archive"]],
    ["does not reuse an archived one", { agent: { status: "closed", archivedAt: "2026-12-25" } }, null, "gone", ["refresh"]],
  ])("%s", async (_name, before, after, outcome, calls) => {
    const fake = fakeAgent(before, after);
    expect(await stopLeftoverTurn(fake.agent)).toBe(outcome);
    expect(fake.calls).toEqual(calls);
  });
});

describe("sameTree", () => {
  it.each([
    ["/repo", "/repo", true],
    ["/repo/", "/repo/src", true],
    ["/repo/src", "/repo", true],
    ["/repo", "/repo-two", false],
    ["C:\\repo", "C:\\repo\\src", true],
  ])("%s and %s: %s", (a, b, expected) => {
    expect(sameTree(a, b)).toBe(expected);
  });
});
