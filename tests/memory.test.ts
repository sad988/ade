import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scanDocumentation } from "../server/docs-reader";
import {
  buildAgentMcpServers,
  probeEndpoint,
  recallMemory,
  resolveMemoryConfig,
  retainMemory,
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
  memoryEnabled: true,
  hindsightEnabled: true,
  hindsightUrl: "http://localhost:8888/mcp/memory/",
  graphifyEnabled: true,
  graphifyUrl: "http://localhost:8889/sse",
  memoryScope: "all_roles",
});

describe("memory config resolution", () => {
  it("resolveMemoryConfig merges run overrides over settings", () => {
    const cfg = resolveMemoryConfig(
      {
        memoryEnabled: false,
        hindsightEnabled: true,
        hindsightUrl: "http://h:1/mcp/memory/",
        graphifyEnabled: true,
        graphifyUrl: "http://g:2/sse",
        memoryScope: "debate_only",
      },
      { enabled: true, scope: "execution_only" },
    );
    expect(cfg.enabled).toBe(true);
    expect(cfg.scope).toBe("execution_only");
    expect(cfg.hindsightUrl).toBe("http://h:1/mcp/memory/");
  });
});

describe("buildAgentMcpServers", () => {
  it("returns hindsight+graphify for all roles when scope is all_roles", () => {
    for (const role of ["proposer", "critic", "synthesizer", "executor", "reviewer"] as const) {
      const servers = buildAgentMcpServers(baseMemory, role);
      expect(servers?.hindsight).toEqual({ type: "http", url: "http://localhost:8888/mcp/memory/" });
      expect(servers?.graphify).toEqual({ type: "sse", url: "http://localhost:8889/sse" });
    }
  });

  it("filters roles by scope", () => {
    const debateOnly = { ...baseMemory, scope: "debate_only" as const };
    expect(buildAgentMcpServers(debateOnly, "proposer")).toBeDefined();
    expect(buildAgentMcpServers(debateOnly, "executor")).toBeUndefined();

    const execOnly = { ...baseMemory, scope: "execution_only" as const };
    expect(buildAgentMcpServers(execOnly, "reviewer")).toBeDefined();
    expect(buildAgentMcpServers(execOnly, "critic")).toBeUndefined();
  });

  it("returns undefined when disabled or no servers enabled", () => {
    expect(buildAgentMcpServers(null, "proposer")).toBeUndefined();
    expect(buildAgentMcpServers({ ...baseMemory, enabled: false }, "proposer")).toBeUndefined();
    expect(
      buildAgentMcpServers(
        { ...baseMemory, hindsightEnabled: false, graphifyEnabled: false },
        "proposer",
      ),
    ).toBeUndefined();
  });
});

describe("hindsight MCP calls", () => {
  function mockMcpFetch(captured: { calls: { url: string; body: Record<string, unknown> }[] }) {
    return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      captured.calls.push({ url, body });
      const id = body.id;
      const result =
        body.method === "tools/call"
          ? {
              content: [{ type: "text", text: "memory-result-text" }],
            }
          : { protocolVersion: "2025-03-26", capabilities: {} };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
  }

  it("recallMemory returns a markdown section on success", async () => {
    const captured = { calls: [] as { url: string; body: Record<string, unknown> }[] };
    vi.stubGlobal("fetch", mockMcpFetch(captured));
    const section = await recallMemory(baseMemory, "goal text");
    expect(section).toContain("## Recalled Memory (hindsight)");
    expect(section).toContain("memory-result-text");
    const toolCall = captured.calls.find((c) => c.body.method === "tools/call");
    expect((toolCall?.body.params as { name?: string })?.name).toBe("recall");
  });

  it("retainMemory returns true on success and sends retain args", async () => {
    const captured = { calls: [] as { url: string; body: Record<string, unknown> }[] };
    vi.stubGlobal("fetch", mockMcpFetch(captured));
    const ok = await retainMemory(baseMemory, {
      content: "run summary",
      tags: ["ade"],
      metadata: { runId: "r1" },
    });
    expect(ok).toBe(true);
    const toolCall = captured.calls.find((c) => c.body.method === "tools/call");
    const params = toolCall?.body.params as { name?: string; arguments?: Record<string, unknown> };
    expect(params?.name).toBe("retain");
    expect(params?.arguments?.content).toBe("run summary");
    expect(params?.arguments?.context).toBe("ade_run");
  });

  it("recallMemory returns null when the endpoint is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("connection refused");
      }),
    );
    await expect(recallMemory(baseMemory, "q")).resolves.toBeNull();
    await expect(retainMemory(baseMemory, { content: "x" })).resolves.toBe(false);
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
      referenceUrls: [],
      maxFiles: 5,
      maxCharsPerFile: 2000,
      totalMaxChars: 10000,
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
      referenceUrls: [],
      maxFiles: 10,
      maxCharsPerFile: 2000,
      totalMaxChars: 10000,
    });

    const graphDoc = res.docs.find((d) => d.label.includes("graphify knowledge graph"));
    expect(graphDoc).toBeDefined();
    expect(graphDoc?.excerpt).toContain("graphify");
  });
});
