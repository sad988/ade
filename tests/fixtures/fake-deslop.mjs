#!/usr/bin/env node
// Test double for `deslop-please`: diagnostics come from `.deslop-fixture.json`
// in the current directory so baseline and current runs can differ.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const args = process.argv.slice(2);
const opts = { allow: undefined, updateAllow: undefined, json: false, lang: undefined, ignore: new Set() };

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  const [flag, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
  const value = () => (inline !== undefined ? inline : args[++i]);
  if (flag === "--json") opts.json = true;
  else if (flag === "--allow") opts.allow = value();
  else if (flag === "--update-allow") opts.updateAllow = value();
  else if (flag === "--lang") opts.lang = value();
  else if (flag === "--ignore") {
    for (const lint of String(value() ?? "").split(",")) if (lint.trim()) opts.ignore.add(lint.trim());
  } else if (flag === "--version" || flag === "-V") {
    console.log("fake-deslop-please 0.0.0");
    process.exit(0);
  } else if (flag === "--help" || flag === "-h") {
    console.log("usage: fake-deslop-please [--json] [--allow path] [--update-allow path]");
    process.exit(0);
  }
}

async function fixtureDiagnostics() {
  try {
    const parsed = JSON.parse(await readFile(path.join(process.cwd(), ".deslop-fixture.json"), "utf8"));
    return Array.isArray(parsed?.diagnostics) ? parsed.diagnostics : [];
  } catch {
    return [];
  }
}

function clean(diagnostics) {
  return diagnostics.filter(
    (d) => d && typeof d.lint === "string" && typeof d.key === "string" && !opts.ignore.has(d.lint),
  );
}

async function readAllow(pathname) {
  try {
    const text = await readFile(pathname, "utf8");
    return new Set(
      text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("#")),
    );
  } catch {
    return new Set();
  }
}

const diagnostics = clean(await fixtureDiagnostics());

if (opts.updateAllow) {
  await mkdir(path.dirname(opts.updateAllow), { recursive: true });
  const lines = [
    "# Existing architectural debt suppressed by `deslop-please --allow`.",
    "# Fixing an entry here never fails CI; new issues not listed here fail.",
    ...diagnostics.map((d) => `${d.lint} ${d.key}`),
  ];
  await writeFile(opts.updateAllow, `${lines.join("\n")}\n`, "utf8");
  console.error(`fake-deslop-please: wrote ${diagnostics.length} entries to ${opts.updateAllow}`);
  process.exit(0);
}

if (opts.json) {
  const allowed = opts.allow ? await readAllow(opts.allow) : new Set();
  const remaining = diagnostics.filter((d) => !allowed.has(`${d.lint} ${d.key}`));
  const report = {
    ok: remaining.length === 0,
    count: remaining.length,
    fixed_allowed: diagnostics.length - remaining.length,
    diagnostics: remaining,
    ...(opts.allow ? { allow_path: opts.allow } : {}),
  };
  console.log(JSON.stringify(report, null, 2));
  process.exit(remaining.length === 0 ? 0 : 1);
}

console.error("fake-deslop-please: expected --update-allow or --json");
process.exit(2);
