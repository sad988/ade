# Phase 2 Kanban — live-app verification checklist

> The Kanban board was replaced by the list in `docs/ui.md`; the items about its columns and cards no longer apply.

> Written for settings v9. Gate policies, reference URLs, debate, execution, scan and memory options left the project
> configuration in settings v14, so item 4 no longer applies and items that set them need only documents and models.

This checklist covers what the automated tests cannot prove: a real Paseo app, real providers,
real Hindsight/Graphify endpoints, a real daemon restart, and the Vietnamese Kanban UI. It
follows the format of `docs/formal-verification-live-checklist.md` and
`docs/forum-mode-verification.md` (results PENDING / PASS / FAIL / BLOCKED; PASS and FAIL
require evidence).

Scope and claims are taken from `docs/phase2-kanban.md` and the Phase 2 sections of
`OVERVIEW.md`. Automated coverage is referenced by test name; those tests live in
`tests/kanban.test.ts`, `tests/project-config.test.ts`, `tests/project-defaults.test.ts`,
`tests/memory-registry.test.ts`, `tests/memory.test.ts`, `tests/proofs-model.test.ts`, and
`tests/proofs.antt.test.ts`.

## 1. Preconditions

If one does not hold, every dependent item is **BLOCKED** with the reason.

- Paseo ≥ 0.21.5 running; `pluginsEnabled: true`; plugin `ade` installed from this folder and
  **reloaded** after the Phase 2 build (`paseo plugin reload ade`, or Settings → Plugins → ade
  → Reload). The ADE screen must show the **Kanban** view.
- At least one enabled provider with a selectable model on the host daemon.
- A scratch Paseo project (git repo preferred) registered in Paseo, used for tickets. Do not
  use a repository with uncommitted work of your own.
- Paseo daemon home located, so `~/.paseo/ade-project-prefs.json`,
  `~/.paseo/ade-project-memory-status.json`, and `~/.paseo/ade-runs/` can be read for
  evidence. Read them only; never edit them by hand except where an item explicitly says to
  seed a fixture (item 5).
- A way to call plugin RPCs (`ade.jobs.submit`, `ade.runs.update`, `ade.runs.cancel`,
  `ade.projects.prefs.*`, `ade.projects.memory.*`, `ade.loop.ping`) and read run records —
  the bundled `paseo` CLI connect helper or the Paseo MCP tools. Record which one was used.
- For items 2–4 and 8: the endpoints/schedules described in each item. Missing endpoints make
  only that item **BLOCKED**, not the others.

## 2. Setup

1. Note the current contents of `~/.paseo/ade-project-prefs.json` (copy it aside as
   `ade-project-prefs.backup.json`) and `~/.paseo/ade-project-memory-status.json`.
2. Open ADE → **Kanban**. Confirm the board renders and note the `runId`s of any existing
   runs (they will appear in columns).
3. Record the scratch project's `projectId` (from Paseo or `ade.projects.prefs.list` after
   first save).

## 3. Result definitions

| Result | Meaning | What is required |
| --- | --- | --- |
| **PASS** | The behaviour was observed exactly as the item states. | Every evidence field filled, or marked `n/a` with a reason. |
| **FAIL** | The behaviour was observed and does not match the item. | Same evidence as PASS, plus a short description of the mismatch. A FAIL must be raised as a bug. |
| **BLOCKED** | The item cannot be run because the app, a provider, an endpoint, a schedule, or a client for the required RPC is unavailable. | A written reason naming the missing precondition. |
| **PENDING** | The item has not been run. | Nothing. This is the only valid result for an item that has not been executed. |

Rules:

- PASS and FAIL **require evidence**. An observation not backed by the evidence fields is
  recorded as PENDING, not PASS.
- BLOCKED must name the missing precondition, for example "no Hindsight server at
  `hindsightUrl`", "no way to create a Paseo recurring schedule", or "no RPC client
  available".
- Items are independent. A BLOCKED item does not block the others unless its preconditions
  are shared.

## 4. Evidence fields

| Field | Source | Notes |
| --- | --- | --- |
| `runId` | run record (`id` in `~/.paseo/ade-runs/<id>.json`) | Required for run-level items. |
| `screenshotPath` | local path to a screenshot | `none` if not taken. |
| `filePath` + `excerpt` | `~/.paseo/ade-project-prefs.json`, `~/.paseo/ade-project-memory-status.json`, or a run record | Quote the relevant JSON keys/values. |
| `rpc` + `response` | plugin RPC call | RPC name and the salient part of the response or error. |
| `agentId` / `providerModel` | Paseo agent record / `run.executions[].executorProvider` etc. | For item 9. |
| `timestamps` | run record `createdAt`/`updatedAt`/`logs[].timestamp`, daemon log | For item 8 especially. |

## 5. Checklist

| # | Item | Result | Mapped automated tests |
| --- | --- | --- | --- |
| 1 | Kanban renders 7 columns in wide dark, wide light, and 400 px compact | PENDING | `kanban columns: maps every RunStatus to exactly one kanban column`; `kanban columns: exposes the Vietnamese column labels in board order` (`tests/kanban.test.ts`) |
| 2 | Graphify endpoint returning HTTP 404 reports `unavailable` | PENDING | `inspectGraphify: reports unavailable on HTTP 404 (tested before missing)` (`tests/memory-registry.test.ts`) |
| 3 | Hindsight default: shared bank URL unchanged, `allowBankInit=false` guard holds | PENDING | `hindsight bank url & project tags: keeps the configured shared hindsightUrl by default`; `ensureHindsightMemory: okEmpty without opt-in -> skipped, no writes at all`; `default config (no allowBankInit) never calls update_bank` (`tests/memory-registry.test.ts`) |
| 4 | Project `gatePolicy: "full_auto"` is capped to `intakeMaxGatePolicy` for inbox/agent jobs | PENDING | `ade.jobs.submit project config inheritance: caps non-UI intake gate policies at intakeMaxGatePolicy` (`tests/kanban.test.ts`); `FP-2 G7-non-ui-project-policy-capped` (`tests/project-config.test.ts`) |
| 5 | Legacy 6-field `ade-project-prefs.json` migrates without loss | PENDING | `ProjectPrefsSchema: loads a legacy 6-field record without loss` (`tests/project-config.test.ts`) |
| 6 | `NewRunForm` partial save preserves the other config groups | PENDING | `ProjectPrefsStore partial save: preserves omitted fields across saves (NewRunForm-style doc-only update)`; `deep-merges group fields: an omitted sub-key keeps its saved value` (`tests/project-config.test.ts`) |
| 7 | TODO badges, edit/cancel/priority, and resumed-run edit rejection | PENDING | `TODO ticket editing: edits title/goal/priority on an unstarted queued run and reorders the queue`; `rejects edits on a queued run that already started or was interrupted`; `rejects non-ticket fields on an unstarted queued run`; `isUnstartedQueuedRun: accepts a fresh queued ticket and rejects every touched state` (`tests/kanban.test.ts`) |
| 8 | Daemon restart, no UI open: scheduled cheap agent calls `ade_job_status` → queued TODO ticket claimed automatically | PENDING | `ade.loop.ping: reports engine bootstrap and live queue/circuit-breaker state` (`tests/kanban.test.ts`) — bootstrap path only; the schedule itself is Paseo-side |
| 9 | Project-configured role model appears on the spawned agent | PENDING | `role providerModel forwarding: passes the project-configured per-role model verbatim to paseo.agents.create`; `falls back to automatic selection with a warning when the configured model is unavailable` (`tests/kanban.test.ts`) |

Mapping notes:

- Items 2–4 exercise `server/memory-registry.ts` / `server/config-resolver.ts` through the real
  RPC surface; the unit tests stub fetch/Paseo, so the live evidence is the recorded status
  file contents and run log lines.
- Item 8 cannot be fully automated: it depends on a Paseo recurring schedule actually firing.
  The automated test only proves `ade.loop.ping` reports bootstrap state; the hook-driven
  engine start is exercised indirectly by every other run item.

## 6. Items

### Item 1 — Kanban renders 7 columns in wide dark, wide light, and 400 px compact

**Steps**

1. Open ADE → **Kanban** in the real app at wide width, dark theme. Screenshot.
2. Switch to light theme. Screenshot.
3. Narrow the window (or use device emulation) to ~400 px wide. Screenshot.
4. If the board has fewer than 7 non-empty columns, that is fine — every column header must
   still render with its Vietnamese label (`TODO`, `Đọc tài liệu`, `Trao đổi / Phân tích`,
   `Chờ duyệt`, `Đang thực thi`, `Hoàn thành`, `Lỗi / Hủy`). The `Lỗi / Hủy` column is hidden
   until **Hiện Lỗi/Hủy** is toggled.

**Pass criterion**: all seven column headers are visible and labelled in all three captures;
wide layout shows the horizontal scroll affordance for columns; compact layout does not clip
card text or overlap the filter row; dark and light themes are both readable.

| Capture | Theme / width | Columns visible | Issues | screenshotPath |
| --- | --- | --- | --- | --- |
| 1 | dark / wide | | | |
| 2 | light / wide | | | |
| 3 | dark / 400 px | | | |

**Result**: PENDING

### Item 2 — Graphify endpoint returning HTTP 404 reports `unavailable`

**Steps**

1. In **Cấu hình**, pick the scratch project. Under memory settings set `graphifyUrl`
   to an endpoint that answers HTTP 404 (e.g. `http://localhost:<port>/nonexistent` against
   any local HTTP server, or the configured Graphify URL when the server is down — Graphify
   returns 404 in this environment). Make sure no `graphify-out/graph.json` or
   `manifest.json` exists under the project roots (check first; if one exists, this item is
   **BLOCKED** — local `ready` legitimately wins over the endpoint).
2. Save, then press **Kiểm tra bộ nhớ**.
3. Read `~/.paseo/ade-project-memory-status.json` for the project.

**Pass criterion**: `graphify.status === "unavailable"`, `checkedAt` is fresh, and `hint`
mentions the HTTP status or unreachability. The badge shows **Không khả dụng**. No `ready` or
`missing` is reported while a configured endpoint 404s.

| Evidence | Value |
| --- | --- |
| rpc | `ade.projects.memory.ensure` response `graphify` |
| filePath | `~/.paseo/ade-project-memory-status.json` excerpt |
| badge label | |

**Result**: PENDING

### Item 3 — Hindsight default: shared bank URL unchanged, `allowBankInit=false` guard holds

**Steps**

1. Ensure a Hindsight server is reachable at the configured `hindsightUrl` (default
   `http://localhost:8888/mcp/memory/`). If none exists, this item is **BLOCKED**.
2. In the project config panel, confirm the memory section shows the **shared bank** default
   (`sharedBank: true`, tag isolation `project:<projectId>`) and that
   `hindsightAllowBankInit` is off. Do **not** set `hindsightBankUrl`.
3. Press **Kiểm tra bộ nhớ**.
4. Inspect the `ade.projects.memory.ensure` response and the status file.

**Pass criterion**:

- `memory.bankUrl` equals the configured `hindsightUrl` (unchanged — no per-project bank was
  substituted) and `sharedBank === true`.
- With an existing bank (`okWithMission`): `hindsight.status === "ready"`, `updateBank ===
  false`, `retain === true`, `deleteBank === false`, `clearMemories === false`.
- With an empty bank (`okEmpty`) and `allowBankInit === false`: `hindsight.status ===
  "skipped"`, `updateBank === false` — prove no write happened by checking the bank's
  `name`/`mission` is still empty afterwards (call `get_bank` again or check the Hindsight
  UI).
- `bankCheck` in the status file matches the observed outcome.

| Evidence | Value |
| --- | --- |
| rpc | `ade.projects.memory.ensure` → `memory.bankUrl`, `memory.sharedBank`, `hindsight.*` |
| filePath | status file `hindsight` excerpt (`bankUrl`, `sharedBank`, `bankCheck`, `init`) |
| bank state before/after | `get_bank` name/mission or Hindsight UI |

**Result**: PENDING

### Item 4 — Project `gatePolicy: "full_auto"` is capped to `intakeMaxGatePolicy` for inbox/agent jobs

**Steps**

1. Confirm global setting `intakeMaxGatePolicy` is `review_plan` (the default) in ADE
   settings.
2. Save project prefs for the scratch project with `execution.gatePolicy = "full_auto"` via
   `ade.projects.prefs.save` (or the config panel).
3. Submit a job **through a non-UI source** so the cap applies: either drop a file into
   `<project>/.ade/inbox/` or have an agent call `ade_submit_job`. Do **not** use the Kanban
   UI (source `"ui"` is intentionally uncapped).
4. Read the created run record and its logs.

**Pass criterion**: the run's `intake.gatePolicy` is `review_plan` (not `full_auto`), its
config has the gate fields of `review_plan` (`requirePlanApproval: true`,
`finalAutoApproveIfGreen: true`, no approval timeouts), and the run log contains the warning
`Gate policy lowered from full_auto to review_plan: jobs from … are limited by the "most
automatic gate policy for agent/file jobs" setting.` Optionally repeat with a UI-submitted
 ticket (`source: "ui"`) and confirm it is **not** capped — that contrast is the proof the
cap is source-aware.

| Evidence | Value |
| --- | --- |
| runId | |
| rpc / file | `ade.jobs.submit` response or inbox `.result.json` → run id |
| run record | `intake.gatePolicy`, `config.requirePlanApproval`, `config.finalAutoApproveIfGreen` |
| log excerpt | the "Gate policy lowered" warning with timestamp |

**Result**: PENDING

### Item 5 — Legacy 6-field `ade-project-prefs.json` migrates without loss

**Steps**

1. With the plugin running, stop it (or use a scratch `PASEO_HOME`). Seed
   `~/.paseo/ade-project-prefs.json` with a legacy record containing only
   `projectId`, `projectName`, `rootPath`, `knowledgePaths`, `referenceUrls`,
   `updatedAt` — copy the shape from the backup file's existing entries if present.
2. Reload the plugin (`paseo plugin reload ade`).
3. Call `ade.projects.prefs.list` (or `ade.projects.config.get` with the projectId) and
   inspect the file after any save.

**Pass criterion**: the legacy record loads and is returned intact — `knowledgePaths` and
`referenceUrls` preserved exactly, `projectId`/`projectName`/`rootPath`/`updatedAt` intact —
and the optional groups are simply absent (not corrupted, not defaulted into the file). A
subsequent `ade.projects.prefs.save` that touches only `knowledgePaths` keeps the record
valid and does not invent or wipe other fields.

| Evidence | Value |
| --- | --- |
| filePath | seeded `ade-project-prefs.json` excerpt (before) |
| rpc | `ade.projects.prefs.list` / `ade.projects.config.get` response excerpt |
| filePath | same file excerpt (after save) |

**Result**: PENDING

### Item 6 — `NewRunForm` partial save preserves the other config groups

**Steps**

1. For the scratch project, save a full config via **Cấu hình**: set at least one field
   in each of the `debate`, `execution`, `docScan`, `memory`, and `models` groups (e.g.
   `maxDebateRounds: 3`, `maxReviewCycles: 1`, `docMaxFiles: 20`, memory enabled, one role
   model). Save and verify `~/.paseo/ade-project-prefs.json` contains them.
2. Open **New Run** (`NewRunForm`), pick the same project, change only
   `knowledgePaths`/`referenceUrls` (the fields that form submits), and save — either by
   creating a run or however the form persists project doc paths.
3. Re-read `~/.paseo/ade-project-prefs.json`.

**Pass criterion**: after the NewRunForm save, every previously saved group field is still
present in the prefs record — nothing was wiped by the doc-paths-only update. For
`knowledgePaths`/`referenceUrls` specifically, the store **replaces** the arrays with
`mergeUniqueStrings(input…)` of what the caller submitted (deduplicated within the
submitted list — it is *not* a union with previously stored entries). So if the form's list
dropped an old entry, the stored array correctly reflects the submitted list; that is
expected behaviour, not a failure. The failure this item guards against is the *other*
groups (`debate`, `execution`, `docScan`, `memory`, `models`) being reset.

| Evidence | Value |
| --- | --- |
| filePath | prefs excerpt after step 1 (all groups present) |
| rpc | the save call the form makes (`ade.projects.prefs.save` input) |
| filePath | prefs excerpt after step 2 — all groups still present |

**Result**: PENDING

### Item 7 — TODO badges, edit/cancel/priority, and resumed-run edit rejection

**Steps**

1. **Pause badge**: pause the queue (**Hàng đợi** view → **Tạm dừng hàng đợi**, or `ade.loop.ping` shows
   `paused: true`). Confirm the TODO column header and each queued card show **Tạm dừng**.
   Resume afterwards.
2. **Breaker badge** (if practical): set `pauseQueueAfterFailures` low, let that many runs
   fail, confirm **Ngắt mạch lỗi** appears; then reset. If not practical, mark this sub-check
   `n/a` with the reason and rely on the pause badge plus unit coverage.
3. **Edit**: create a ticket via **+ Ticket mới** (Yêu cầu/Ưu tiên/Dự án). While it sits in
   TODO, use **Sửa** to change the requirement text; confirm the card title updates and
   `ade.runs.update` succeeds.
4. **Priority**: change the ticket's priority; confirm the TODO ordering reflects it
   (higher priority first among equal start state) and `scheduler.reprioritize` ran (check
   run logs / queue order).
5. **Reject resumed edits**: produce a `queued` run that already started — e.g. submit a
   ticket, let it acquire a slot and begin (`reading_docs`), then restart the daemon/plugin
   while it is early enough that resume re-queues it, or directly call `ade.runs.update` on a
   run whose record has `startedAt`/`interruptedAt` set and `status: "queued"`. The update
   must be rejected with `Cannot update run <id> while status is "queued"` (the
   `isUnstartedQueuedRun` guard), and non-ticket fields (`targets`, `spec`, …) must be
   rejected even on a fresh ticket with `only title, goal and priority can be edited`.
6. **Cancel**: cancel a fresh TODO ticket; confirm it moves to `Lỗi / Hủy` (or disappears per
   the failed-column filter) via `ade.runs.cancel`.

**Pass criterion**: badges appear exactly when paused/tripped; edit + priority succeed only
on unstarted queued tickets; the resumed/interrupted queued run rejects edits; cancel works.

| Evidence | Value |
| --- | --- |
| runId(s) | |
| rpc | `ade.runs.update` success response / error message for the rejected edit |
| run record | `startedAt`/`interruptedAt`/`status` of the rejected run |
| screenshotPath | TODO column with badge(s) |

**Result**: PENDING

### Item 8 — Daemon restart with no UI open: scheduled cheap agent invokes `ade_job_status` → queued TODO ticket claimed automatically

**Steps**

1. Create a **Paseo recurring schedule / heartbeat** (agent schedule) on any workspace, with
   a cheap/fast model, interval ~1 minute, and a prompt equivalent to:

   ```
   Call the ade_job_status tool once with no arguments, then reply with one short line
   summarizing the queue state and stop. Do not do anything else.
   ```

   (Schedules start agents with a prompt; they cannot call plugin RPCs directly — the agent
   must invoke the `ade_job_status` tool so the ADE agent hooks fire.)
2. Submit a TODO ticket for the scratch project (Kanban UI or `ade.jobs.submit`). Leave it
   queued — do not open the ADE screen afterwards.
3. Restart the Paseo daemon (or at minimum reload/stop-start the plugin **and** ensure no ADE
   UI/webview is connected — the point is that nothing else pokes the engine).
4. Wait for the schedule to fire (one or two intervals). Watch `~/.paseo/ade-runs/<id>.json`
   and the daemon/plugin logs.

**Pass criterion**: without any ADE UI open, the scheduled agent's `ade_job_status` call
bootstraps `AdeDebateEngine` (`ade.loop.ping` would report `engineStarted: true` if polled),
the queued ticket is claimed by the scheduler (status leaves `queued`, `startedAt` set, run
log shows slot acquisition), and unfinished runs interrupted by the restart resume. Record
the timeline: schedule fire time → agent `ade_job_status` call → run status transition.

| Evidence | Value |
| --- | --- |
| runId | |
| schedule | Paseo schedule id / interval / model used |
| timestamps | daemon restart time; schedule fire; run `createdAt`→`startedAt`; first post-restart log line |
| rpc | `ade.loop.ping` response after wake (`engineStarted`, `activeCount`, `waitingCount`) |
| agentId | the scheduled agent that called `ade_job_status` |

**Result**: PENDING

### Item 9 — Project-configured role model appears on the spawned agent

**Steps**

1. In **Cấu hình** for the scratch project, set one role's model to a concrete,
   available daemon model — e.g. `models.executor = { providerId: "<provider>/<model>" }`
   picked from `ade.providers.list`. Save.
2. Submit a ticket that will reach execution (any small goal; approve gates as needed).
3. When the Executor agent spawns, inspect the Paseo agent record (or the run's
   `executions[].executorProvider` / debate-panel log `Executor=<providerModel>`).

**Pass criterion**: the spawned executor agent's `provider/model` equals the configured
`providerId` verbatim. Optionally verify the fallback path: configure a bogus
`providerId` for another role, run again, and confirm ADE logs the "not available on this
daemon" warning and falls back to automatic selection instead of failing the run.

| Evidence | Value |
| --- | --- |
| runId | |
| config | prefs `models.executor` excerpt |
| agentId / providerModel | spawned agent's actual provider/model |
| run record | `executions[].executorProvider` or "Debate panel" log line |

**Result**: PENDING

### Item 10 — TODO drag-and-drop reorder, ↑/↓ fallback, and restart persistence

**Steps**

1. With ≥3 fresh tickets in TODO (queue may be paused — order is still meaningful),
   drag the **⠿** grip of the bottom card onto the top card: the 2 px insertion bar
   should track the pointer and the card should fade while dragging. Release — the
   card lands in the dropped slot and `ade.queue.reorder` succeeds.
2. Repeat with the **↑**/**↓** buttons on a card: each press moves the ticket one
   slot; the TODO order updates immediately.
3. Cross-tier drag: give one ticket priority 3 and another 7, drag the P3 ticket
   below the P7 one — its priority badge should read P7 afterwards (priority aligns
   to the target tier) and it should stay below.
4. Rejected drops: try dragging a card from a non-TODO column (no grip exists) and
   confirm nothing happens; confirm `ade.queue.reorder` rejects
   `runId === targetRunId` and non-fresh targets via direct RPC if desired.
5. **Restart persistence**: reorder two tickets, restart the Paseo daemon/plugin
   (or reload the plugin), reopen Kanban — the TODO order must match the pre-restart
   order (`queueOrder` survived via `recoverUnfinishedRuns` → `manualOrder`).

**Pass criterion**: drag and ↑/↓ produce the same order; cross-tier drags align
priority without losing the manual order; order survives a daemon restart.

| Evidence | Value |
| --- | --- |
| runId(s) | |
| rpc | `ade.queue.reorder` request/response for one drag |
| run record | `intake.queueOrder` values before/after restart |
| screenshotPath | TODO column mid-drag (insertion bar visible) |

**Result**: PENDING

## 7. Execution log

| Date | Who | Items | Result | Notes |
| --- | --- | --- | --- | --- |
| 2026-12-22 | ADE executor agent | — | PENDING | Checklist authored; awaiting a person with a live Paseo app. |
