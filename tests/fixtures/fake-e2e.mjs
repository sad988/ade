#!/usr/bin/env node
// Test double for an e2e gate command: exits 1 while `.e2e-fixture-fail`
// exists in the current directory, exits 0 otherwise.
import { access } from "node:fs/promises";
import path from "node:path";

try {
  await access(path.join(process.cwd(), ".e2e-fixture-fail"));
  console.error("fake-e2e: failing because .e2e-fixture-fail exists");
  process.exit(1);
} catch {
  console.log("fake-e2e: ok");
  process.exit(0);
}
