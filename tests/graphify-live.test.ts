/**
 * MEM-1 live check (read-only): runs scripts/check-graphify-live.ts against the
 * real Graphify server using the exact MCP config ADE generates for agents.
 *
 * Skipped unless ADE_LIVE_MEMORY=1 — tests/setup/no-live-memory.ts blocks
 * fetches to the live memory ports otherwise. Run with:
 *
 *   ADE_LIVE_MEMORY=1 npx vitest run tests/graphify-live.test.ts
 */

import { describe, expect, it } from "vitest";
import {
  checkGraphifyLive,
  formatGraphifyLiveCheck,
} from "../scripts/check-graphify-live";

const live = process.env.ADE_LIVE_MEMORY === "1";

describe.skipIf(!live)("graphify live check", () => {
  it(
    "initialize + tools/list succeed via the ADE-generated agent config",
    { timeout: 20000 },
    async () => {
      const result = await checkGraphifyLive();
      // eslint-disable-next-line no-console
      console.log(formatGraphifyLiveCheck(result));
      expect(result.ok, result.reason).toBe(true);
      expect(result.skipped).not.toBe(true);
      expect(result.transport).toBe("http");
      expect(result.graphifyUrl).toBe("http://localhost:8889/mcp");
      expect(result.toolCount).toBeGreaterThan(0);
    },
  );
});
