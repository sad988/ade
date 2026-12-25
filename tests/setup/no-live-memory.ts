/**
 * Test guard: ADE's unit tests must never touch the real memory endpoints.
 * The live Hindsight (port 8888) and Graphify (port 8889) servers are shared
 * infrastructure — Hindsight in particular has a strict daily request quota —
 * so any fetch to them is rejected unless the suite is explicitly run with
 * ADE_LIVE_MEMORY=1 (the read-only live check). Tests that need an MCP server
 * stub `globalThis.fetch` (which replaces this wrapper entirely) or point at
 * a fake in-process server.
 */
const LIVE_MEMORY_PORTS = new Set(["8888", "8889"]);

function isLiveMemoryUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (host !== "localhost" && host !== "127.0.0.1") return false;
    const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
    return LIVE_MEMORY_PORTS.has(port);
  } catch {
    return false;
  }
}

const originalFetch = globalThis.fetch;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url =
    typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (process.env.ADE_LIVE_MEMORY !== "1" && isLiveMemoryUrl(url)) {
    throw new Error(`blocked live memory endpoint ${url}`);
  }
  return originalFetch(input, init);
}) as typeof fetch;

// The host's real project → bank table must not decide test results.
process.env.MEM_REGISTRY = "/nonexistent/mem/projects.json";
// Nor may a test add its throwaway project to that table or build a code graph for it.
process.env.ADE_MEM_COMMAND = "ade-test-no-mem";
process.env.ADE_GRAPHIFY_COMMAND = "ade-test-no-graphify";
