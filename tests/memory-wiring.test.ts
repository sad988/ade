import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  recallMemory,
  resolveMemoryConfig,
  retainMemory,
  type ResolvedMemoryConfig,
} from "../server/memory";

/**
 * MEM-1 engine wiring: recall/retain against a fake Streamable HTTP MCP
 * server (node:http on an ephemeral port — never the live 8888/8889
 * endpoints, which tests/setup/no-live-memory.ts also blocks). The server
 * records every tools/call and answers with a configurable reply per tool.
 */

type ToolReply =
  | { kind: "json"; value: unknown }
  | { kind: "text"; text: string }
  | { kind: "isError"; text: string }
  | { kind: "delay"; ms: number; then: ToolReply };

interface RecordedCall {
  /** Request path, e.g. "/mcp/tci-clm/" — identifies the bank that was hit. */
  path: string;
  name: string;
  args: Record<string, unknown>;
}

interface FakeMcp {
  url: (bank?: string) => string;
  calls: RecordedCall[];
  replies: Record<string, ToolReply>;
  close: () => Promise<void>;
}

const RECALL_RESULTS = {
  results: [
    {
      id: "m1",
      text: "first remembered fact\nwith a second line",
      fact_type: "world",
      occurred_start: "2026-12-20T10:00:00+00:00",
      mentioned_at: "2026-12-21T09:00:00+00:00",
    },
    {
      id: "m2",
      text: "second fact",
      fact_type: "observation",
      occurred_start: null,
      mentioned_at: "2026-12-22T08:30:00+00:00",
    },
  ],
};

const RETAIN_ACCEPTED = { status: "accepted", message: "queued", operation_id: "op-1" };

async function startFakeMcp(): Promise<FakeMcp> {
  const calls: RecordedCall[] = [];
  const replies: Record<string, ToolReply> = {};

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      let body: {
        id?: number | string | null;
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        res.writeHead(400).end();
        return;
      }
      const reply = (result: unknown) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? null, result }));
      };
      if (body.method === "initialize") {
        reply({
          protocolVersion: "2025-03-26",
          capabilities: {},
          serverInfo: { name: "fake-mcp", version: "0.0.0" },
        });
        return;
      }
      if (typeof body.method === "string" && body.method.startsWith("notifications/")) {
        res.writeHead(202).end();
        return;
      }
      if (body.method === "tools/call") {
        const name = body.params?.name ?? "";
        calls.push({
          path: req.url ?? "",
          name,
          args: body.params?.arguments ?? {},
        });
        const respond = (r: ToolReply): void => {
          if (r.kind === "delay") {
            setTimeout(() => respond(r.then), r.ms);
            return;
          }
          if (r.kind === "isError") {
            reply({ isError: true, content: [{ type: "text", text: r.text }] });
          } else if (r.kind === "text") {
            reply({ content: [{ type: "text", text: r.text }] });
          } else {
            reply({ content: [{ type: "text", text: JSON.stringify(r.value) }] });
          }
        };
        respond(replies[name] ?? { kind: "json", value: {} });
        return;
      }
      reply({});
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: (bank = "memory") => `http://127.0.0.1:${port}/mcp/${bank}/`,
    calls,
    replies,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const servers: FakeMcp[] = [];

async function fakeMcp(): Promise<FakeMcp> {
  const server = await startFakeMcp();
  servers.push(server);
  return server;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

function memoryWith(fake: FakeMcp, patch: Partial<ResolvedMemoryConfig> = {}): ResolvedMemoryConfig {
  return {
    ...resolveMemoryConfig(null, null),
    hindsightUrl: fake.url("memory"),
    ...patch,
  };
}

/** Shared-bank config (no project root → source "shared"). */
function sharedMemory(fake: FakeMcp): ResolvedMemoryConfig {
  return memoryWith(fake, { hindsightBankMode: "shared" });
}

/** Per-project bank config: worktree target, project root TCI_CLM. */
function projectMemory(fake: FakeMcp): ResolvedMemoryConfig {
  return memoryWith(fake, { projectRootPath: "/home/u/projects/TCI_CLM" });
}

describe("recallMemory", () => {
  it("sends the low-budget recall arguments and formats compact lines", async () => {
    const fake = await fakeMcp();
    fake.replies.recall = { kind: "json", value: RECALL_RESULTS };
    const result = await recallMemory(sharedMemory(fake), "fix the login bug", {
      projectId: "proj-1",
    });

    expect(result.kind).toBe("ok");
    const call = fake.calls.find((c) => c.name === "recall");
    expect(call).toBeDefined();
    expect(call!.args.query).toBe("fix the login bug");
    expect(call!.args.max_tokens).toBe(1500);
    expect(call!.args.budget).toBe("low");
    expect(call!.args.prefer_observations).toBe(true);
    expect(call!.args.tags).toEqual(["project:proj-1"]);

    if (result.kind === "ok") {
      expect(result.count).toBe(2);
      expect(result.section).toContain("## Recalled Memory (hindsight)");
      expect(result.section).toContain("may be outdated");
      expect(result.section).toContain(
        "- (world, 2026-12-20) first remembered fact with a second line",
      );
      expect(result.section).toContain("- (observation, 2026-12-22) second fact");
      expect(result.section).not.toContain('{"results"');
    }
  });

  it("sends no tags on a per-project bank even with a projectId", async () => {
    const fake = await fakeMcp();
    fake.replies.recall = { kind: "json", value: { results: [] } };
    await recallMemory(projectMemory(fake), "q", { projectId: "proj-1" });
    const call = fake.calls.find((c) => c.name === "recall");
    expect(call!.args.tags).toBeUndefined();
    expect(call!.path).toBe("/mcp/tci-clm/");
  });

  it("returns empty for results:[] and never reports it as memories", async () => {
    const fake = await fakeMcp();
    fake.replies.recall = { kind: "json", value: { results: [] } };
    const result = await recallMemory(sharedMemory(fake), "q");
    expect(result).toEqual({ kind: "empty" });
  });

  it("returns error for non-JSON text and for tool isError replies", async () => {
    const fake = await fakeMcp();
    fake.replies.recall = { kind: "text", text: "not json at all" };
    const bad = await recallMemory(sharedMemory(fake), "q");
    expect(bad.kind).toBe("error");
    if (bad.kind === "error") expect(bad.reason).toContain("not JSON");

    fake.replies.recall = { kind: "isError", text: "bank does not exist" };
    const toolErr = await recallMemory(sharedMemory(fake), "q");
    expect(toolErr.kind).toBe("error");
    if (toolErr.kind === "error") expect(toolErr.reason).toContain("bank does not exist");
  });
});

describe("retainMemory", () => {
  const payload = {
    content: "run summary",
    context: "ade_run",
    tags: ["ADE", "Run:R1", "ade"],
    projectId: "Proj-1",
    documentId: "ade-run:r1",
    metadata: { run_id: "r1", status: "completed", project: "Proj-1" },
  };

  it("sends string metadata, document_id and lowercased deduped tags; project tag only on shared", async () => {
    const fake = await fakeMcp();
    fake.replies.retain = { kind: "json", value: RETAIN_ACCEPTED };

    // Shared bank: project:<id> tag included (lowercased).
    const shared = await retainMemory(sharedMemory(fake), payload);
    expect(shared).toEqual({ ok: true, operationId: "op-1" });
    let call = fake.calls.find((c) => c.name === "retain");
    expect(call!.args.document_id).toBe("ade-run:r1");
    expect(call!.args.tags).toEqual(["ade", "run:r1", "project:proj-1"]);
    expect(call!.args.metadata).toEqual({
      run_id: "r1",
      status: "completed",
      project: "Proj-1",
    });
    for (const value of Object.values(call!.args.metadata as Record<string, unknown>)) {
      expect(typeof value).toBe("string");
    }

    // Per-project bank: no project tag — the endpoint isolates the project.
    fake.calls.length = 0;
    const project = await retainMemory(projectMemory(fake), payload);
    expect(project.ok).toBe(true);
    call = fake.calls.find((c) => c.name === "retain");
    expect(call!.args.tags).toEqual(["ade", "run:r1"]);
    expect(call!.path).toBe("/mcp/tci-clm/");
  });

  it("does not report success for {status:'error'}, isError, or missing operation_id", async () => {
    const fake = await fakeMcp();

    fake.replies.retain = {
      kind: "json",
      value: { status: "error", message: "metadata.taskCount must be a string" },
    };
    const errStatus = await retainMemory(sharedMemory(fake), payload);
    expect(errStatus.ok).toBe(false);
    if (!errStatus.ok) expect(errStatus.reason).toContain("metadata.taskCount");

    fake.replies.retain = { kind: "isError", text: "Invalid arguments for tool 'retain'" };
    const isErr = await retainMemory(sharedMemory(fake), payload);
    expect(isErr.ok).toBe(false);
    if (!isErr.ok) expect(isErr.reason).toContain("Invalid arguments");

    fake.replies.retain = { kind: "json", value: { status: "accepted", message: "queued" } };
    const noOp = await retainMemory(sharedMemory(fake), payload);
    expect(noOp.ok).toBe(false);
    if (!noOp.ok) expect(noOp.reason).toContain("operation_id");

    fake.replies.retain = { kind: "text", text: "handler exploded" };
    const plain = await retainMemory(sharedMemory(fake), payload);
    expect(plain.ok).toBe(false);
    if (!plain.ok) expect(plain.reason).toContain("handler exploded");
  });
});
