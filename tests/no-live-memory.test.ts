import { describe, expect, it } from "vitest";

/**
 * REQ-9: the vitest setup guard (tests/setup/no-live-memory.ts) must reject
 * fetches to the real Hindsight/Graphify ports so a test can never consume the
 * live servers' quota. ADE_LIVE_MEMORY=1 is the explicit opt-out for the
 * read-only live check and is not exercised here.
 */
describe("live memory endpoint guard", () => {
  it("blocks fetch to localhost and 127.0.0.1 on ports 8888 and 8889", async () => {
    for (const url of [
      "http://localhost:8888/mcp/memory/",
      "http://127.0.0.1:8888/mcp/memory/",
      "http://localhost:8889/mcp",
      "http://127.0.0.1:8889/sse",
    ]) {
      await expect(fetch(url)).rejects.toThrow(`blocked live memory endpoint ${url}`);
    }
  });

  it("lets other hosts and ports through to the real fetch", async () => {
    // Port 9 (discard) has no listener, so the attempt must fail with a
    // connection error — proof the guard did not intercept it.
    await expect(fetch("http://127.0.0.1:9/")).rejects.toThrow();
    await expect(fetch("http://127.0.0.1:9/")).rejects.not.toThrow(
      "blocked live memory endpoint",
    );
  });
});
