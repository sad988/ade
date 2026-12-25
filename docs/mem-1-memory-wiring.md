# MEM-1 — ADE memory wiring: root cause, fix, and activation

> Since settings v14 memory has no switches: `hindsightBankMode`, `hindsightBankUrl`, `hindsightAllowBankInit` and the
> on/off settings below are gone. ADE makes a missing bank entry and code graph itself (`server/memory-provision.ts`).

Covers run `ade-mxzjy5gg-vuu6k` (task-3). Scope: Graphify `/mcp` default,
per-project Hindsight bank, honest recall/retain logging, agent-facing
`project_path` hint, UI/docs, the reply-mechanism repro, and the read-only
live Graphify check.

## 1. Root cause of item 4 — "Retained" was logged but nothing reached Hindsight

Two defects compounded:

1. **The payload violated Hindsight's `retain` schema.** `retain` declares
   `metadata: dict[str, str] | None`. `maybeRetainMemory` sent `taskCount`
   (number), `targets` (list) and `specVersion` (number), so FastMCP argument
   validation rejected the call before the tool body ran. Hindsight logged
   `Invalid arguments for tool 'retain'` and the audit wrapper logged
   `status=error`; no document or operation was created.
2. **The client treated the error reply as success.** `callMcpToolHttp`
   (pre-`0958ccd`) never inspected `result.isError`: the `CallToolResult`
   whose text content is the pydantic validation message was returned as a
   normal string, `retainMemory` returned `true`, and the engine logged
   `Retained run summary to hindsight memory.` — a success line for a call
   that stored nothing.

### The incident pair (run `ade-mxyo3lkr-0vwjr`; log timestamps UTC = 00:35 +0700 on 23 Dec)

- Hindsight `17:35:57.378` UTC — `WARNING Invalid arguments for tool 'retain'`
  (`metadata.taskCount`, `metadata.targets`, `metadata.specVersion`:
  "Input should be a valid string") and audit `mcp tool=retain … status=error`.
- ADE run log `17:35:57.380` UTC — `info Retained run summary to hindsight memory.`

Across all run records at report time: **12** `Retained` lines vs **10**
`Hindsight retain failed or unavailable` lines (the task spec counted 7
`failed` lines when written; more runs have completed since). Every `Retained`
line before the `isError` guard was loaded (08:50 on 23 Dec, see below) is
suspect — under the old client *any* `isError` reply produced it. `failed`
lines mean `callMcpToolHttp` returned `null`: before the guard that was only
genuine transport/HTTP/empty failures; after it, `isError` replies land here
too — which is exactly what run `ade-mxzileh9-slv2e` shows (§1).

### Which client actually ran at the incident (version skew, corrected)

The daemon log file names (`20261222-1919`, `20261223-1102`) are **log
rotation** times, not daemon starts: pid 2164395 was the long-running daemon
across both files. What matters is when the `ade` plugin code was (re)loaded,
and the daemon log records `pluginId:"ade" … "Loaded plugin"` events:

- `main` fast-forwarded to `ca56c7f` at **21:18:16** on 22 Dec (+0700);
  `0958ccd` (the `isError` guard, committed 14:59) is **not** an ancestor of
  `ca56c7f` — `git show ca56c7f:server/memory.ts` has no `isError` check.
- The ade plugin reloaded at **21:19:37–38** on 22 Dec (+0700), ~81 s later —
  so it loaded `ca56c7f`, still without the guard.
- The guard reached `main` with the `feat/tong-hop` fast-forward to
  `21a930b` at **07:56:48** on 23 Dec, and the ade plugin first loaded it at
  **08:50:03–04** on 23 Dec (`pluginId:"ade" … "Loaded plugin"`).
- The incident retain fired at **00:35:57** on 23 Dec (+0700) — inside the
  `ca56c7f` window. (Daemon pid later changed 2164395 → 564533 → 571246
  around 09:02–09:08 on 23 Dec; that restart also post-dates the incident.)

Corroboration after the fact: run `ade-mxzileh9-slv2e` retained at ~11:41
+0700 on 23 Dec under the post-check plugin; live Hindsight logged the same
`Invalid arguments for tool 'retain'` (`metadata.taskCount`/`targets`/
`specVersion`) + `status=error` at 04:41:50 UTC, and the run logged
`Hindsight retain failed or unavailable` — the same payload now fails
honestly. Every `Retained` line before 08:50 on 23 Dec is therefore suspect;
`failed` lines in that window are genuine `null` returns
(transport/HTTP/empty), not this path.

So the wire reply **was** `isError: true`; no session/SSE quirk is needed to
explain the observation. The loaded-version account is **inferred** from the
git reflog and the plugin-load log lines above — the dead plugin process was
not probed at runtime.

## 2. Repro (throwaway; no code run in live containers)

The reply mechanism was reproduced on a **stand-in** server — the wire-level
behaviour is what matters, and the loaded-version account in §1 is inferred
from reflog/plugin-load logs, not probed at runtime. Artifacts in
`/tmp/ade-mem-repro/` (not committed):

- `hindsight_standin.py` — FastMCP **3.4.11** Streamable-HTTP server with
  Hindsight's `retain` signature copied verbatim (`metadata: dict[str,str] |
  None`, multi-bank `bank_id` variant) and `_apply_audit_logging`'s `call_tool`
  wrapper structure copied (audit calls stubbed; re-raise + `status=error`
  finally-log kept). Started with
  `.venv/bin/python hindsight_standin.py` on `127.0.0.1:8899/mcp`.
- `old_client_5aff24f.mjs` — verbatim port of `callMcpToolHttp`/`retainMemory`/
  the `maybeRetainMemory` payload from `git show 5aff24f` (no `isError` check,
  no `project:` tag); run as `node old_client_5aff24f.mjs
  http://127.0.0.1:8899/mcp`. Control variants: `old_client.mjs` (current
  client) and `old_client_valid.mjs` (string-only metadata).
- `raw_call.sh` — curl transcript of the raw handshake.

Raw reply to the old payload (`taskCount:7`, `targets:[…]`, `specVersion:1`),
verbatim from `raw_call.sh`:

```
HTTP/1.1 200 OK
content-type: text/event-stream

event: message
data: {"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"3
  validation errors for call[retain]\nmetadata.taskCount\n  Input should be a
  valid string [type=string_type, input_value=7, input_type=int]\n    For
  further information visit https://errors.pydantic.dev/2.14/v/string_type\n
  metadata.targets\n  Input should be a valid string [type=string_type,
  input_value=['/a'], input_type=list]\n    …\nmetadata.specVersion\n  Input
  should be a valid string [type=string_type, input_value=1,
  input_type=int]\n    …"}],"isError":true}}
```

Stand-in server log excerpt (`standin.log`) — same shape as live Hindsight:

```
[12/23/26 11:56:30] WARNING  Invalid arguments for tool 'retain': server.py:1403
                             [{'type': 'string_type', 'loc':
                             ('metadata', 'taskCount'), 'msg':
                             'Input should be a valid string', 'input': 7},
                             {'type': 'string_type', 'loc': ('metadata',
                             'targets'), 'msg': 'Input should be a valid
                             string', 'input': [...]}, {'type':
                             'string_type', 'loc': ('metadata',
                             'specVersion'), 'msg': 'Input should be a valid
                             string', 'input': 1}]
mcp tool=retain bank=None status=error duration_ms=2
```

| Client | Payload | `retainMemory()` | Engine would log |
|---|---|---|---|
| 5aff24f (incident-time) | old non-string metadata | **`true`** (error text returned as content) | `Retained …` ← bug reproduced |
| current (post-`0958ccd`) | old | `false` | `… failed or unavailable` |
| 5aff24f | string-only metadata | `true` | `Retained …` (genuine) |

Caveat for R5: even the post-`0958ccd` client only checks `isError`; it does
not parse Hindsight's `{"status":"accepted","operation_id":…}` envelope, so a
handler-level `{"status":"error"}` body would still read as success. The fix
parses the body (see §3).

## 3. What changed (ade-config v10)

- **R1 Graphify transport** — default `http://localhost:8889/mcp`;
  `normalizeGraphifyUrl` migrates only the legacy default `/sse` shape on
  settings read (v9→v10 `migrate`); `graphifyTransportFor` selects `sse` only
  for custom URLs ending in `/sse`, else `http`.
- **R2 per-project bank** — `projectBankSlug`/`projectBankSlugForPath`
  (`shared/project-config.ts`, same rule as `init-ai-project.sh`) derive
  `…/mcp/<slug>/` from the Paseo project root; resolution order user
  `hindsightBankUrl` → per-project bank (`hindsightBankMode: "per_project"`,
  default) → shared. `hindsightBankMode: "shared"` opts out; `project:<id>`
  tags are sent **only** on the shared bank. Per-project banks are created
  lazily by Hindsight on the first `retain`.
- **R4/R5 retain & recall honesty** — metadata is string-only and carries
  `run_id`, `status`, `project`, `commit`, `branch`; `document_id` is the
  stable `ade-run:<runId>` so retries don't duplicate; tags are lowercased.
  `retainMemory` reports success only on `status:"accepted"` +
  `operation_id`, and the engine logs "accepted … operation" (processing is
  asynchronous) — never "stored". Recall injects compact text lines
  (content/date/type) with a stale-memory warning — never raw JSON — and 0
  results or failures log their real reason.
- **R6/R7 agent wiring** — `buildAgentMcpServers` emits
  `{type:"http",url:"…/mcp"}`; `memoryHintForRun` names the resolved bank and,
  only when a graph was detected under the project root, the mapped
  `project_path` (longest whole-segment `graphifyPathMappings` prefix, default
  `~/projects`→`/workspace`) plus the base-branch caveat; otherwise it states
  Graphify is unavailable. The Graphify **server** is containerized and sees
  the host project dir under a different mount; ADE agents run on the host in
  worktrees — the mapping translates between those views.
- **UI** — settings screen: `/mcp` default, bank-mode toggle, path-mapping
  editor (malformed entries block the save with an explicit message);
  ProjectConfigPanel bank chips include an explicit "Theo cài đặt chung"
  inherit option; the kanban summary distinguishes `ngân hàng riêng` /
  `theo dự án (<slug>)` / `chung (gắn thẻ project)` / `theo cài đặt chung`.
- **Tests** — settings migration, transport selection, bank priority/slug,
  tag-iff-shared, string-only metadata, rejected retain ⇒ no success log,
  empty recall ⇒ no success log; property tests `graphify-normalize-sound`
  (FP-1) and `recall-tags-iff-shared-and-project` (FP-2) in
  `tests/formal/memory-wiring.formal.test.ts` with
  `formal/conformance/task-1.json` / `task-2.json`; the live-memory fetch
  guard in `tests/setup/no-live-memory.ts`.

## 4. Read-only live check (acceptance)

`scripts/check-graphify-live.ts` loads the stored `ade-config.json`, applies
the same migration the plugin host applies, resolves
`resolveMemoryConfig` → `buildAgentMcpServers(memory, "executor")`, then runs a
read-only `initialize` → `notifications/initialized` → `tools/list` handshake
on the generated URL/transport. Run with:

```
ADE_LIVE_MEMORY=1 npx vitest run tests/graphify-live.test.ts
```

Output (2026-12-23, against the live server — no `tools/call`, no writes):

```
settings: /home/longnp/.paseo/plugin-settings/ade/ade-config.json (stored v9)
graphify: http://localhost:8889/mcp transport=http
OK: initialize + tools/list succeeded — server=graphify v0.9.127, 13 tools
tools: query_graph, affected, get_node, get_section, get_neighbors,
       get_community, god_nodes, graph_stats, shortest_path, import_cycles,
       list_prs, get_pr_impact, triage_prs
```

The stored v9 `/sse` URL migrated to `/mcp` exactly as designed; `/sse` itself
answers 404 on the live server.

## 5. Enable steps once the current runs finish

1. Merge this branch into `main` in `/home/longnp/projects/ade` (the plugin
   loads its code from there).
2. `paseo plugin reload ade` — a plugin reload alone picks up the new code
   (observed 21:19:37 and 08:50:03 reloads); a daemon restart works too. The v9→v10
   settings migration runs on the next settings read and rewrites the stored
   `/sse` default to `/mcp` (in memory; persisted on the next settings write).
   `~/.paseo/plugin-settings` was **not** edited by this task.
3. First run after reload: the run log shows
   `Memory project root: <root>; Hindsight bank <url> (project).` and retain
   logs `Hindsight accepted the run summary (operation <id>); processing is
   asynchronous.` only when Hindsight confirms `status:"accepted"` +
   `operation_id`; failures log `Hindsight retain not accepted: <reason>`.
4. `hindsightBankMode: "shared"` (global setting or per-project override)
   opts back into the shared bank with `project:<id>` tags.
5. The old shared `memory` bank (59 documents) is untouched — no migration,
   per the task constraint.
6. The first `retain` to a project bank that does not exist yet creates it
   lazily on the Hindsight side, same as `init-ai-project.sh` sessions.
