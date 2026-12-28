import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { programExists, runCommand } from "../server/flows/workspace/command";

let cwd = "";
beforeAll(async () => {
  cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "ade-command-")));
});
afterAll(() => rm(cwd, { recursive: true, force: true }));

const run = (argv: string[], options: { timeoutMs?: number; signal?: AbortSignal } = {}) =>
  runCommand(argv, { cwd, timeoutMs: 20_000, signal: new AbortController().signal, ...options });
const node = (code: string) => [process.execPath, "-e", code];
const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

it("returns the output of both streams and the result", async () => {
  expect(await run(node("console.log(process.cwd()); console.error('warn')"))).toMatchObject({ ok: true, unavailable: false, output: expect.stringContaining(cwd) });
  const failed = await run(node("console.error('boom'); process.exit(3)"));
  expect(failed).toMatchObject({ ok: false, unavailable: false });
  expect(failed.output).toContain("boom");
});

it("does not use a shell", async () => {
  const { output } = await run([process.execPath, "-e", "console.log(process.argv[1])", "$HOME;ls"]);
  expect(output.trim()).toBe("$HOME;ls");
});

it("tells a missing program from a failing one", async () => {
  expect(await run(["no-such-program-ade"])).toMatchObject({ ok: false, unavailable: true });
  await writeFile(path.join(cwd, "tool.sh"), "#!/bin/sh\n", { mode: 0o755 });
  await writeFile(path.join(cwd, "notes.txt"), "");
  const found = await Promise.all(["./tool.sh", "notes.txt", "./notes.txt", "no-such-program-ade", "sh"].map((program) => programExists(program, cwd)));
  expect(found).toEqual([true, false, false, false, true]);
});

it.skipIf(process.platform === "win32")("ends everything a command started when time is up", async () => {
  const child = "const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' }); console.log(c.pid); setInterval(() => {}, 1000)";
  const { ok, output } = await run(node(child), { timeoutMs: 700 });
  expect(ok).toBe(false);
  expect(output).toContain("stopped after");
  const pid = Number(output.split("\n")[0]);
  expect(pid).toBeGreaterThan(0);
  await expect.poll(() => isAlive(pid)).toBe(false);
});

it("stops when the job is canceled", async () => {
  const controller = new AbortController();
  controller.abort();
  const { ok, output } = await run(node("setInterval(() => {}, 1000)"), { signal: controller.signal });
  expect(ok).toBe(false);
  expect(output).toContain("canceled");
});

it.skipIf(process.platform !== "linux")("stops a command that hangs, and tells before", async () => {
  const quiet: number[] = [];
  const watch = { stallMs: 900, quietMs: 300, watchMs: 100 };
  const hung = await runCommand(node("console.log('start'); setInterval(() => {}, 60_000)"), {
    cwd, timeoutMs: 20_000, signal: new AbortController().signal, ...watch, onQuiet: (ms) => quiet.push(ms),
  });
  expect(hung).toMatchObject({ ok: false, stalled: true });
  expect(hung.output).toContain("hung: no output and no CPU use");
  expect(quiet).toHaveLength(1);
});

it.skipIf(process.platform !== "linux")("leaves a silent command alone while a process of it works", async () => {
  const busy = "const end = Date.now() + 2000; while (Date.now() < end);";
  const child = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(busy)}]).on('close', () => process.exit(0))`;
  const result = await runCommand(node(child), { cwd, timeoutMs: 20_000, signal: new AbortController().signal, stallMs: 900, quietMs: 600, watchMs: 100 });
  expect(result.ok).toBe(true);
  expect(result.stalled).toBeUndefined();
});

it.skipIf(process.platform === "win32")("hands on whole lines, and lets a command clean up when a line ends it", async () => {
  const lines: string[] = [];
  const code = "process.on('SIGTERM', () => { console.log('cleaned'); process.exit(0); }); process.stdout.write('on'); setTimeout(() => console.log('e\\nstop'), 50); setInterval(() => {}, 1000)";
  const result = await runCommand(node(code), {
    cwd, timeoutMs: 20_000, signal: new AbortController().signal,
    onLine: (line) => {
      lines.push(line);
      return line === "stop" ? "stopped after 10 red cases" : undefined;
    },
  });
  expect(lines).toEqual(["one", "stop", "cleaned"]);
  expect(result.ok).toBe(false);
  expect(result.output).toContain("stopped after 10 red cases");
});

it.skipIf(process.platform === "win32")("ends a command that ignores the gentle end", async () => {
  const result = await runCommand(node("process.on('SIGTERM', () => {}); console.log('stop'); setInterval(() => {}, 1000)"), {
    cwd, timeoutMs: 20_000, signal: new AbortController().signal, graceMs: 200, onLine: () => "enough",
  });
  expect(result.ok).toBe(false);
  expect(result.durationMs).toBeLessThan(10_000);
});
