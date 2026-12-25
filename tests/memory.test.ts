import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scanDocumentation } from "../server/docs-reader";
import {
  buildAgentMcpServers,
  callMcpToolDetailed,
  callMcpToolHttp,
  deriveProjectBankUrl,
  graphifyTransportFor,
  mapToGraphifyPath,
  probeEndpoint,
  projectBankSlug,
  recallMemory,
  resolveHindsightBank,
  resolveHindsightBankUrl,
  resolveMemoryConfig,
  usesDedicatedHindsightBank,
} from "../server/memory";
import { detectWorkspaceSignals } from "../server/workspace-profiles";
import type { WorkspaceTargetInput } from "../shared/contracts";

const tmpDirs: string[] = [];

async function makeTmpDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ade-mem-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  vi.unstubAllGlobals();
});

const baseMemory = resolveMemoryConfig({
  hindsightUrl: "http://localhost:8888/mcp/memory/",
  graphifyUrl: "http://localhost:8889/mcp",
});

describe("memory config resolution", () => {
  it("resolveMemoryConfig takes the servers from the settings", () => {
    const cfg = resolveMemoryConfig({ hindsightUrl: "http://h:1/mcp/memory/", graphifyUrl: "http://g:2/sse" });
    expect(cfg.hindsightUrl).toBe("http://h:1/mcp/memory/");
    expect(cfg.graphifyUrl).toBe("http://g:2/sse");
  });
});

describe("buildAgentMcpServers", () => {
  it("gives every agent hindsight and graphify", () => {
    const servers = buildAgentMcpServers(baseMemory);
    expect(servers?.hindsight).toEqual({ type: "http", url: "http://localhost:8888/mcp/memory/" });
    expect(servers?.graphify).toEqual({ type: "http", url: "http://localhost:8889/mcp" });
  });

  it("REQ-1: picks the transport from the URL — /mcp is http, a custom /sse stays sse", () => {
    expect(graphifyTransportFor("http://localhost:8889/mcp")).toBe("http");
    expect(graphifyTransportFor("http://localhost:8889/mcp/")).toBe("http");
    expect(graphifyTransportFor("http://localhost:9999/sse")).toBe("sse");
    expect(graphifyTransportFor("https://graphify.example.com/sse")).toBe("sse");
    expect(graphifyTransportFor("not a url")).toBe("http");

    const sseMemory = resolveMemoryConfig(
      {
        hindsightUrl: "http://localhost:8888/mcp/memory/",
        graphifyUrl: "http://localhost:9999/sse",
      },
    );
    expect(buildAgentMcpServers(sseMemory)?.graphify).toEqual({
      type: "sse",
      url: "http://localhost:9999/sse",
    });
  });

  it("REQ-1: resolveMemoryConfig normalizes a stored legacy /sse graphifyUrl", () => {
    const cfg = resolveMemoryConfig(
      {
        hindsightUrl: "http://localhost:8888/mcp/memory/",
        graphifyUrl: "http://127.0.0.1:8889/sse/",
      },
    );
    expect(cfg.graphifyUrl).toBe("http://localhost:8889/mcp");
  });

  it("returns undefined without a memory config", () => {
    expect(buildAgentMcpServers(null)).toBeUndefined();
  });
});

describe("hindsight MCP calls", () => {
  function mockMcpFetch(captured: { calls: { url: string; body: Record<string, unknown> }[] }) {
    return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      captured.calls.push({ url, body });
      const id = body.id;
      const toolName = (body.params as { name?: string } | undefined)?.name;
      const text =
        toolName === "recall"
          ? JSON.stringify({
              results: [
                {
                  text: "remembered fact",
                  fact_type: "world",
                  occurred_start: "2026-12-20T00:00:00Z",
                },
              ],
            })
          : "memory-result-text";
      const result =
        body.method === "tools/call"
          ? {
              content: [{ type: "text", text }],
            }
          : { protocolVersion: "2025-03-26", capabilities: {} };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
  }

  it("recallMemory returns a compact markdown section on success", async () => {
    const captured = { calls: [] as { url: string; body: Record<string, unknown> }[] };
    vi.stubGlobal("fetch", mockMcpFetch(captured));
    const recall = await recallMemory(baseMemory, "goal text");
    expect(recall.kind).toBe("ok");
    if (recall.kind === "ok") {
      expect(recall.count).toBe(1);
      expect(recall.section).toContain("## Recalled Memory (hindsight)");
      expect(recall.section).toContain("- (world, 2026-12-20) remembered fact");
      expect(recall.section).not.toContain('{"results"');
    }
    const toolCall = captured.calls.find((c) => c.body.method === "tools/call");
    expect((toolCall?.body.params as { name?: string })?.name).toBe("recall");
  });

  it("recall reports an error reason when the endpoint is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("connection refused");
      }),
    );
    const recall = await recallMemory(baseMemory, "q");
    expect(recall.kind).toBe("error");
    if (recall.kind === "error") expect(recall.reason).toContain("network error");
  });

  it("REQ-3: recall sends project tags only on the shared bank", async () => {
    const captured = { calls: [] as { url: string; body: Record<string, unknown> }[] };
    vi.stubGlobal("fetch", mockMcpFetch(captured));

    // Shared bank: the project:<id> isolation tag is sent.
    await recallMemory(baseMemory, "goal", { projectId: "proj-1" });
    let toolCall = captured.calls.find((c) => c.body.method === "tools/call");
    expect((toolCall?.body.params as { arguments?: { tags?: string[] } })?.arguments?.tags).toEqual([
      "project:proj-1",
    ]);

    // Per-project bank: no tag — the endpoint itself isolates the project.
    captured.calls.length = 0;
    const projectBank = { ...resolveMemoryConfig(null), projectRootPath: "/home/u/projects/TCI_CLM" };
    await recallMemory(projectBank, "goal", { projectId: "proj-1" });
    toolCall = captured.calls.find((c) => c.body.method === "tools/call");
    const args = (toolCall?.body.params as { arguments?: Record<string, unknown> })?.arguments;
    expect(args?.tags).toBeUndefined();
    expect(toolCall?.url).toBe("http://localhost:8888/mcp/tci-clm/");
  });
});

describe("callMcpToolDetailed", () => {
  function mockSequence(
    handlers: {
      initialize?: { status?: number; body?: unknown };
      call?: { status?: number; body?: unknown } | "throw";
    },
  ) {
    return vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (body.method === "initialize") {
        const h = handlers.initialize ?? { body: { jsonrpc: "2.0", id: 1, result: {} } };
        if (h.status && h.status !== 200) {
          return new Response("err", { status: h.status });
        }
        return new Response(JSON.stringify(h.body ?? { jsonrpc: "2.0", id: 1, result: {} }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (body.method === "tools/call") {
        const h = handlers.call ?? {
          body: {
            jsonrpc: "2.0",
            id: 2,
            result: { content: [{ type: "text", text: "ok-text" }] },
          },
        };
        if (h === "throw") throw new Error("socket hangup");
        if (h.status && h.status !== 200) {
          return new Response("err", { status: h.status });
        }
        return new Response(JSON.stringify(h.body ?? {}), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      // notifications/initialized and anything else
      return new Response("{}", { status: 200 });
    });
  }

  it("returns ok with the text content on success", async () => {
    vi.stubGlobal("fetch", mockSequence({}));
    const res = await callMcpToolDetailed("http://x/mcp/", "recall", { query: "q" });
    expect(res).toEqual({ ok: true, text: "ok-text" });
    expect(await callMcpToolHttp("http://x/mcp/", "recall", {})).toBe("ok-text");
  });

  it("reports HTTP status, JSON-RPC error and tool isError reasons", async () => {
    vi.stubGlobal(
      "fetch",
      mockSequence({ initialize: { status: 503 } }),
    );
    expect(await callMcpToolDetailed("http://x/", "t", {})).toEqual({
      ok: false,
      reason: "initialize failed: HTTP 503",
    });

    vi.stubGlobal(
      "fetch",
      mockSequence({
        call: {
          body: { jsonrpc: "2.0", id: 2, error: { code: -32602, message: "bad args" } },
        },
      }),
    );
    const rpc = await callMcpToolDetailed("http://x/", "t", {});
    expect(rpc.ok).toBe(false);
    if (!rpc.ok) expect(rpc.reason).toContain("JSON-RPC error -32602");

    vi.stubGlobal(
      "fetch",
      mockSequence({
        call: {
          body: {
            jsonrpc: "2.0",
            id: 2,
            result: {
              isError: true,
              content: [{ type: "text", text: "Invalid arguments for tool 'retain'" }],
            },
          },
        },
      }),
    );
    const toolErr = await callMcpToolDetailed("http://x/", "retain", {});
    expect(toolErr).toEqual({
      ok: false,
      reason: "tool error: Invalid arguments for tool 'retain'",
    });
    // The wrapper still collapses failures to null.
    expect(await callMcpToolHttp("http://x/", "retain", {})).toBeNull();
  });

  it("reports network errors with a short reason", async () => {
    vi.stubGlobal("fetch", mockSequence({ call: "throw" }));
    const res = await callMcpToolDetailed("http://x/", "t", {});
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("network error");
  });
});

describe("hindsight bank helpers", () => {
  it("REQ-2: projectBankSlug matches the init-ai-project.sh slug rule", () => {
    expect(projectBankSlug("TCI_CLM")).toBe("tci-clm");
    expect(projectBankSlug("My Project.v2")).toBe("my-project-v2");
    expect(projectBankSlug("--Already--Slug--")).toBe("already--slug");
    expect(projectBankSlug("a__b")).toBe("a-b");
    expect(projectBankSlug("___")).toBe("");
  });

  it("REQ-2: deriveProjectBankUrl swaps the /mcp/<bank>/ segment", () => {
    expect(deriveProjectBankUrl("http://localhost:8888/mcp/memory/", "tci-clm")).toBe(
      "http://localhost:8888/mcp/tci-clm/",
    );
    expect(deriveProjectBankUrl("http://localhost:8888/mcp/memory/", "")).toBeNull();
    expect(deriveProjectBankUrl("http://localhost:8888/", "tci-clm")).toBeNull();
    expect(deriveProjectBankUrl("not a url", "tci-clm")).toBeNull();
  });

  it("REQ-2/REQ-3: the project's own bank, else the shared one", () => {
    const withRoot = (settings: Parameters<typeof resolveMemoryConfig>[0]) => ({ ...resolveMemoryConfig(settings), projectRootPath: "/home/u/projects/TCI_CLM" });
    const project = withRoot(null);
    expect(resolveHindsightBank(project)).toEqual({ url: "http://localhost:8888/mcp/tci-clm/", source: "project" });
    expect(resolveHindsightBankUrl(project)).toBe("http://localhost:8888/mcp/tci-clm/");
    expect(resolveHindsightBank(resolveMemoryConfig(null))).toEqual({ url: "http://localhost:8888/mcp/memory/", source: "shared" });
    // A hindsightUrl without a /mcp/<bank>/ segment names no bank to derive from.
    expect(resolveHindsightBank(withRoot({ hindsightUrl: "http://hs:1/", graphifyUrl: "http://localhost:8889/mcp" })).source).toBe("shared");
  });
});

describe("graphify path mapping", () => {
  it("REQ-7: mapToGraphifyPath maps whole-segment prefixes, longest wins", () => {
    const mappings = [
      { hostPath: "/home/u/projects", serverPath: "/workspace" },
      { hostPath: "/home/u/projects/TCI_CLM", serverPath: "/workspace/tci" },
    ];
    expect(mapToGraphifyPath("/home/u/projects/TCI_CLM", mappings)).toBe(
      "/workspace/tci",
    );
    expect(
      mapToGraphifyPath("/home/u/projects/TCI_CLM/sub/dir", [mappings[0]!]),
    ).toBe("/workspace/TCI_CLM/sub/dir");
    // "projectsX" is not a whole-segment match for "projects".
    expect(mapToGraphifyPath("/home/u/projectsX", [mappings[0]!])).toBeNull();
    expect(mapToGraphifyPath("/elsewhere/x", mappings)).toBeNull();
    expect(mapToGraphifyPath("", mappings)).toBeNull();
    expect(mapToGraphifyPath("/home/u/projects", mappings)).toBe("/workspace");
  });

  it("REQ-7: expands ~ and uses the configured default mapping", () => {
    const home = os.homedir();
    expect(
      mapToGraphifyPath(`${home}/projects/TCI_CLM`, [
        { hostPath: "~/projects", serverPath: "/workspace" },
      ]),
    ).toBe("/workspace/TCI_CLM");
    expect(
      mapToGraphifyPath("~/projects/TCI_CLM", [
        { hostPath: "~/projects", serverPath: "/workspace" },
      ]),
    ).toBe("/workspace/TCI_CLM");
  });
});

describe("probeEndpoint", () => {
  it("returns true on any HTTP response and false on network error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("ok", { status: 200 })),
    );
    await expect(probeEndpoint("http://x/")).resolves.toBe(true);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("down");
      }),
    );
    await expect(probeEndpoint("http://x/")).resolves.toBe(false);
  });
});

describe("workspace signals and AGENTS.md guarantee", () => {
  it("detectWorkspaceSignals finds instruction files and graphify graph", async () => {
    const dir = await makeTmpDir();
    await writeFile(path.join(dir, "AGENTS.md"), "# rules", "utf8");
    await mkdir(path.join(dir, ".agents"), { recursive: true });
    await writeFile(path.join(dir, ".agents", "notes.md"), "notes", "utf8");
    await mkdir(path.join(dir, "graphify-out"), { recursive: true });
    await writeFile(path.join(dir, "graphify-out", "graph.json"), "{}", "utf8");

    const signals = await detectWorkspaceSignals(dir);
    expect(signals.instructionFiles).toContain("AGENTS.md");
    expect(signals.instructionFiles).toContain(path.join(".agents", "notes.md"));
    expect(signals.graphifyGraphPath).toBe(path.join(dir, "graphify-out", "graph.json"));
  });

  it("scanDocumentation always includes AGENTS.md first even with tiny maxFiles", async () => {
    const dir = await makeTmpDir();
    await writeFile(path.join(dir, "AGENTS.md"), "# Agent Rules\nRule one.", "utf8");
    for (let i = 0; i < 20; i++) {
      await writeFile(path.join(dir, `doc-${i}.md`), `# Doc ${i}\ncontent ${i}`, "utf8");
    }

    const target: WorkspaceTargetInput = {
      workspaceId: "wks_sig",
      cwd: dir,
      name: "main",
      projectName: "sig-proj",
      isGit: false,
    };

    const res = await scanDocumentation({
      targets: [target],
      knowledgePaths: [],
      limits: { files: 5, charsPerFile: 2000, totalChars: 10000 },
    });

    expect(res.docs[0]?.label).toContain("AGENTS.md");
    expect(res.docs[0]?.label).toContain("workspace rules");
    expect(res.contextBrief).toContain("Agent Rules");
  });

  it("scanDocumentation surfaces graphify-out detection as a doc entry", async () => {
    const dir = await makeTmpDir();
    await writeFile(path.join(dir, "README.md"), "# hi", "utf8");
    await mkdir(path.join(dir, "graphify-out"), { recursive: true });
    await writeFile(path.join(dir, "graphify-out", "manifest.json"), "{}", "utf8");

    const res = await scanDocumentation({
      targets: [
        {
          workspaceId: "wks_g",
          cwd: dir,
          name: "main",
          projectName: "g-proj",
          isGit: false,
        },
      ],
      knowledgePaths: [],
      limits: { files: 10, charsPerFile: 2000, totalChars: 10000 },
    });

    const graphDoc = res.docs.find((d) => d.label.includes("graphify knowledge graph"));
    expect(graphDoc).toBeDefined();
    expect(graphDoc?.excerpt).toContain("graphify");
  });
});
