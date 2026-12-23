import { afterEach, describe, expect, it, vi } from "vitest";
import {
  graphifyTransportFor,
  normalizeGraphifyUrl,
  recallMemory,
  resolveHindsightBank,
  resolveMemoryConfig,
  type ResolvedMemoryConfig,
} from "../../server/memory";
import { adeSettings } from "../../shared/settings";

/**
 * Property tests for the proved AnTT model in `formal/src/Lib.antt`
 * (conformance/task-1.json):
 * - FP-1 `graphify-normalize-sound`: normalizeGraphifyUrl rewrites exactly the
 *   legacy default shape (loopback host, port 8889, /sse path) to the /mcp
 *   endpoint; every other URL is unchanged, and the transport after
 *   normalization is http for legacy URLs and sse for non-legacy /sse URLs.
 * - FP-2 `recall-tags-iff-shared-and-project`: resolveHindsightBank picks
 *   user → project → shared, and recallMemory sends the project:<id> tag if
 *   and only if the source is shared and a projectId exists.
 */

function memoryWith(patch: Partial<ResolvedMemoryConfig>): ResolvedMemoryConfig {
  return {
    ...resolveMemoryConfig(null, null),
    ...patch,
  };
}

// ---------------------------------------------------------------------------
// FP-1 graphify-normalize-sound
// ---------------------------------------------------------------------------

describe("FP-1 graphify-normalize-sound", () => {
  const LOOPBACK = new Set(["localhost", "127.0.0.1"]);
  const cases: { url: string; host: string; port: string; pathIsSse: boolean }[] = [];
  for (const host of ["localhost", "127.0.0.1", "graphify.local", "192.168.1.5"]) {
    for (const port of ["8889", "9999", ""]) {
      for (const path of ["/sse", "/sse/", "/mcp", "/other"]) {
        for (const suffix of ["", "?x=1"]) {
          cases.push({
            url: `http://${host}${port ? `:${port}` : ""}${path}${suffix}`,
            host,
            port,
            pathIsSse: path.replace(/\/+$/, "") === "/sse",
          });
        }
      }
    }
  }

  function isLegacy(c: { host: string; port: string; pathIsSse: boolean }): boolean {
    // URL.port is "" for the scheme default; only an explicit :8889 counts.
    return LOOPBACK.has(c.host) && c.port === "8889" && c.pathIsSse;
  }

  it("normalize is idempotent and returns the new default exactly for legacy URLs", () => {
    for (const c of cases) {
      const legacy = isLegacy(c);
      const once = normalizeGraphifyUrl(c.url);
      const twice = normalizeGraphifyUrl(once);
      expect(twice, `idempotent: ${c.url}`).toBe(once);
      if (legacy) {
        expect(once, `legacy → default: ${c.url}`).toBe("http://localhost:8889/mcp");
        expect(graphifyTransportFor(once), `legacy transport http: ${c.url}`).toBe("http");
      } else {
        expect(once, `non-legacy unchanged: ${c.url}`).toBe(c.url);
        if (c.pathIsSse) {
          expect(graphifyTransportFor(once), `sse preserved: ${c.url}`).toBe("sse");
        }
      }
    }
  });

  it("settings migrate applies the same normalization for fromVersion < 10", async () => {
    const migrate = adeSettings.migrate!;
    for (const c of cases.filter((x) => isLegacy(x) || x.pathIsSse)) {
      const migrated = adeSettingsSchemaParse(await migrate({ graphifyUrl: c.url }, 9));
      expect(migrated, `migrate ${c.url}`).toBe(normalizeGraphifyUrl(c.url));
    }
    // fromVersion 10 never rewrites.
    const kept = adeSettingsSchemaParse(
      await migrate({ graphifyUrl: "http://localhost:8889/sse" }, 10),
    );
    expect(kept).toBe("http://localhost:8889/sse");
  });
});

function adeSettingsSchemaParse(values: unknown): string {
  return (values as { graphifyUrl: string }).graphifyUrl;
}

// ---------------------------------------------------------------------------
// FP-2 recall-tags-iff-shared-and-project
// ---------------------------------------------------------------------------

describe("FP-2 recall-tags-iff-shared-and-project", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function bankUrlFor(derivable: boolean): string {
    return derivable ? "http://localhost:8888/mcp/memory/" : "http://localhost:8888/";
  }

  it("source = user if userUrlSet; project if per_project+root+derivable; else shared", () => {
    for (const userUrlSet of [true, false]) {
      for (const sharedMode of [true, false]) {
        for (const projectRootKnown of [true, false]) {
          for (const derivable of [true, false]) {
            const memory = memoryWith({
              hindsightUrl: bankUrlFor(derivable),
              hindsightBankMode: sharedMode ? "shared" : "per_project",
              projectRootPath: projectRootKnown ? "/home/u/projects/TCI_CLM" : undefined,
              hindsightBankUrl: userUrlSet ? "http://bank:7777/mcp/x/" : undefined,
            });
            const { source } = resolveHindsightBank(memory);
            const expected = userUrlSet
              ? "user"
              : !sharedMode && projectRootKnown && derivable
                ? "project"
                : "shared";
            expect(
              source,
              `user=${userUrlSet} shared=${sharedMode} root=${projectRootKnown} derivable=${derivable}`,
            ).toBe(expected);
          }
        }
      }
    }
  });

  it("recallMemory sends tags iff source is shared and a projectId exists", async () => {
    const seen: { url: string; args: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          method?: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (body.method === "tools/call") {
          seen.push({ url: String(input), args: body.params?.arguments ?? {} });
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              result: { content: [{ type: "text", text: "[]" }] },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    );

    for (const userUrlSet of [true, false]) {
      for (const sharedMode of [true, false]) {
        for (const projectRootKnown of [true, false]) {
          for (const projectIdPresent of [true, false]) {
            seen.length = 0;
            const memory = memoryWith({
              hindsightUrl: bankUrlFor(true),
              hindsightBankMode: sharedMode ? "shared" : "per_project",
              projectRootPath: projectRootKnown ? "/home/u/projects/TCI_CLM" : undefined,
              hindsightBankUrl: userUrlSet ? "http://bank:7777/mcp/x/" : undefined,
            });
            await recallMemory(memory, "q", {
              projectId: projectIdPresent ? "proj-1" : null,
            });
            const call = seen[0];
            expect(call, "recall call recorded").toBeDefined();
            const hasTags =
              Array.isArray(call!.args.tags) && (call!.args.tags as string[]).length > 0;
            const source = resolveHindsightBank(memory).source;
            const label = `user=${userUrlSet} shared=${sharedMode} root=${projectRootKnown} projectId=${projectIdPresent}`;
            // tags iff shared && projectIdPresent — user and project banks never carry them.
            expect(hasTags, label).toBe(source === "shared" && projectIdPresent);
            if (hasTags) {
              expect(call!.args.tags).toEqual(["project:proj-1"]);
            }
          }
        }
      }
    }
  });
});
