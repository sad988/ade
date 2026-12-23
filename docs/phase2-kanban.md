# Phase 2 — 24/7 Kanban agent kit & per-project configuration

Phase 2 turns ADE into a Kanban board: the user drops a ticket (requirement, priority, target
Paseo project) into **TODO**, and ADE claims it, reads the project's docs, debates/analyzes,
executes with review, and completes it — around the clock, driven by per-project configuration
and safe Hindsight + Graphify memory. It is built on Continuous Mode
(`docs/continuous-mode.md`): a ticket **is** an `AdeRun` created through the single intake path
`ade.jobs.submit` with `source: "ui"`. There is no separate ticket store and no
`ade.tickets.create` RPC.

## Kanban workflow

The main ADE screen has four views: **Kanban** (default), **Lượt chạy**, **Hàng đợi**, and
**Cấu hình** (project config). Columns are derived purely from `RunStatus`
(`shared/kanban.ts` → `deriveKanbanColumn`):

| Column | Label | Run statuses |
|---|---|---|
| `todo` | TODO | `queued` |
| `reading_docs` | Đọc tài liệu | `reading_docs` |
| `debating` | Trao đổi / Phân tích | `debating` |
| `awaiting_approval` | Chờ duyệt | `awaiting_plan_approval`, `awaiting_final_approval` |
| `executing` | Đang thực thi | `executing` |
| `done` | Hoàn thành | `completed` |
| `failed` | Lỗi / Hủy | `failed`, `canceled` (toggleable filter) |

- The **TODO** column header and its cards carry explicit markers while the queue is stopped:
  **Tạm dừng** (manually paused) or **Ngắt mạch lỗi** (circuit breaker tripped after
  `pauseQueueAfterFailures` consecutive failures). Runs waiting at a gate give their scheduler
  slot back, so they sit in *Chờ duyệt* without blocking the queue.
- **+ Ticket mới** opens the minimal Create Ticket modal requiring only **Yêu cầu** (the
  requirement; the first non-empty line also becomes the card title via `deriveTicketTitle`),
  **Ưu tiên** (`0–9`, higher first), and **Dự án** (live Paseo projects). Submitting calls
  `ade.jobs.submit` with `source: "ui"`, `goal` = the requirement, `projectId`/`projectPath`
  = the chosen project, and optional per-ticket overrides; the modal previews the project's
  saved config summary (`summarizeProjectPrefs`) so the user sees what the ticket inherits.
- TODO cards expose **Sửa** (edit), priority change, **Hủy** (cancel → `ade.runs.cancel`),
  and drag-and-drop reordering (see below).

### Safe TODO editing

`ade.runs.update` accepts `title`/`goal`/`priority` edits on a non-terminal run **only** when
`isUnstartedQueuedRun(run, scheduler.isActive(run.id))` is true — i.e. `status === "queued"`,
no scheduler slot, and no trace of a start (`!startedAt`, `!interruptedAt`, `!decidedGate`,
`!activeRevision`, `currentRound === 0`, empty debate messages, forum posts, spec, executions,
`pendingGate === null`, `gateHistory.length === 0`). Any other field (`targets`,
`knowledgePaths`, `referenceUrls`, `primaryWorkspaceId`, `spec`, `configOverrides`) is rejected
while queued. A `queued` run that already started once and was re-queued by a restart
(`startedAt`/`interruptedAt` set) is **not** editable — resumed runs keep their history. While
the queue-state query is still loading the UI treats the ticket as not editable rather than
risking a false pass. Priority changes go through `scheduler.reprioritize` after the store
write succeeds.

### Drag-and-drop reorder (`ade.queue.reorder`)

Fresh TODO tickets can be reordered by dragging the **⠿** grip on the card (a sibling of the
card body — never a nested pressable) onto another TODO card; a 2 px accent insertion bar
shows the live drop slot. The same reorder is available without dragging via the **↑/↓**
buttons on editable cards. Drops are resolved by `todoDropPlan`/`kanbanDropAction`
(`client/lib/kanban-helpers.ts`): only intra-TODO moves are allowed — a drop onto any other
column is rejected with an explanation (tickets change columns by executing, not by
dragging), and dropping back into the same slot is a no-op.

`ade.queue.reorder { runId, targetRunId, position: "before" | "after" }` returns
`{ run, queue, waitingRunIds }`. The engine (`reorderQueue`) requires **both** runs to be
unstarted queued tickets (`isUnstartedQueuedRun`, same guard as editing — active, resumed,
gated, or terminal runs are rejected, as is `runId === targetRunId`). It then:

1. Aligns the dragged run's priority to the target's tier (`applyRunPriority`, clamped
   `0–9`) **without** clearing its manual order — unlike `setRunPriority`, which resets
   `queueOrder` and calls `scheduler.reprioritize`.
2. Calls `scheduler.repositionWaiter`, which moves only the dragged waiter inside the
   scheduler's waiter array (relative order of all other waiters preserved) and assigns
   compact `manualOrder = 1..k` across fresh waiters. The comparator is
   score desc → has-manual → `manualOrder` asc → `queuedAt` → `seq`.
3. Persists a compact `queueOrder = 1..k` on **every** fresh queued run in a single
   `store.mutateMany` batch, ranked by the scheduler's post-reorder fresh-waiter order
   (fresh queued runs that have not acquired a waiter yet keep store order at the tail) —
   so a daemon restart reproduces exactly what the user saw.

`queueOrder` is cleared when the run starts, is canceled, or its priority is changed
explicitly (`setRunPriority`, `updateRun` priority, `reorderQueue` itself re-sets it).
`recoverUnfinishedRuns` resumes in (started, priority, has-`queueOrder`, `queueOrder`,
`queuedAt`) order and passes `manualOrder` into `scheduler.acquire`, so the dragged order
survives restarts. Stale-card guards accompany the flow: `ade.runs.cancel` accepts an
optional `expectedStatus` and `ade.runs.approve` an optional `expectedGateKind`
(`"plan" | "final"`) so decisions made from an out-of-date card are rejected instead of
silently applied.

**Formal model note:** `proofs/src/Scheduler.antt` does not yet model `manualOrder`,
`repositionWaiter`, or `opReorder` — the AnTT extension (waiter `manual` field, reorder
operation, `reorder-preserves-other-order` lemma) is deferred work; the differential test
only generates pre-reorder op traces, so the checked fragment remains valid for those ops.

## Per-project configuration

`ProjectPrefsSchema` (`shared/project-config.ts`) is stored in
`~/.paseo/ade-project-prefs.json` (override home with `PASEO_HOME`), keyed by Paseo
`projectId`, with `rootPath` fallback matching (`findByRootPath`). Records are
**backward compatible** with the legacy 6-field shape (`projectId`, `projectName`,
`rootPath`, `knowledgePaths`, `referenceUrls`, `updatedAt`): every config group is optional, so
old files load unchanged and gain fields as they are saved.

Six config groups (`server/project-prefs.ts`, `ProjectPrefsStore`):

1. **Knowledge base & shared document paths** — `knowledgePaths`, `referenceUrls`.
2. **Debate loop** (`debate`) — `maxDebateRounds` (`1–6`), `specMode` (`embedded`/`off`).
3. **Execution & semi-auto gates** (`execution`) — `maxReviewCycles` (`0–4`),
   `scalingMode` (`auto`/`fixed`), `maxConcurrentTasks` (`1–8`), `maxAutoConcurrency` (`1–16`),
   `autoCreateWorktree`, `gatePolicy` (`manual`/`review_plan`/`auto_if_green`/`full_auto`),
   `agentPermissionMode`, `autoApprovePermissions`, `autoGuardPermissions`, `deliveryMode`
   (`commit`/`branch`). Note: `autoApprovePermissions`, `autoGuardPermissions`, and
   `deliveryMode` are stored per project but are **not** currently mapped by
   `projectPrefsToRunConfig` — the runtime still reads the global settings for those three.
4. **Per-run documentation scan limits** (`docScan`) — `docMaxFiles` (`5–100`),
   `docMaxCharsPerFile` (`1000–40000`), `docTotalMaxChars` (`5000–150000`).
5. **Memory** (`memory`) — `enabled`, `hindsightEnabled`, `hindsightUrl`,
   `hindsightBankMode` (`per_project` default / `shared`), `hindsightBankUrl?`
   (explicit opt-in override only), `hindsightAllowBankInit` (default `false`),
   `graphifyEnabled`, `graphifyUrl`, `scope` (`all_roles`/`debate_only`/`execution_only`).
6. **Per-role models** (`models`) — `proposer`, `critic`, `synthesizer`, `executor`,
   `reviewer`; each accepts `"auto"`, a legacy string id (`"provider/model"` or a provider
   name), or the `RoleSuggestionSchema` object `{ providerId, provider?, model? }`.

**Partial-update save.** `ade.projects.prefs.save` takes `ProjectPrefsSaveInputSchema`: every
field optional. `ProjectPrefsStore.save` merges onto the stored record — absent fields keep
their values, group objects (`debate`, `execution`, `docScan`, `memory`, `models`) merge one
level deep, and `null` in a patch clears that override so the global default applies again.
Callers that only send `knowledgePaths`/`referenceUrls` (e.g. `NewRunForm`) never wipe the
other groups. `projectName`/`rootPath` are required only when creating a record.

**Atomic persistence.** Both stores write via temp-file-and-rename behind a serialized
per-file write queue, so concurrent/back-to-back saves on the same file never corrupt or lose
updates. Runtime memory probe status lives in a **separate** file,
`~/.paseo/ade-project-memory-status.json` (`ProjectMemoryStatusStore`), so prefs saves can
never overwrite probe results and status writes never touch user configuration.

RPCs: `ade.projects.prefs.list` / `.save` / `.delete`, `ade.projects.config.get` (whole
record for the panel), `ade.projects.memory.status` (last recorded probe, no live calls),
`ade.projects.memory.ensure` (the **Kiểm tra bộ nhớ** button — live probe, persists status,
never fails the caller).

## Five-layer precedence in `prepareJob`

`server/config-resolver.ts` resolves every job's effective config inside
`AdeDebateEngine.prepareJob` (`server/debate-engine.ts`). This mirrors the proved AnTT model
in `proofs/src/Gate.antt` (`jobConfigProj`, `pickPolicy`, `cap-rank`; theorems G12/G13/G14)
and the locked formal model `formal/src/Lib.antt`.

- **Non-gate fields**: `job override > template > projectConfig > globalSettings >
  schemaDefaults`. `mergeProjectTemplateJobConfig` merges job/template/project layers
  (project first, job last so job wins); `memory` and `verification` merge one level deeper;
  global settings and schema defaults are then applied by `mergeRunConfig`.
- **`knowledgePaths` / `referenceUrls`**: deduplicated union
  `mergeUniqueStrings(global, project, template, job)` — additive, never overridden. Only the
  project layer is persisted back onto the project prefs (`persistDocStrings`); template/job
  doc strings are per-run and never leak into saved prefs.
- **`gatePolicy`**: `job.gatePolicy ?? template.gatePolicy ?? project.gatePolicy ??
  global.intakeDefaultGatePolicy ?? "review_plan"` (`resolveRequestedGatePolicy`), then clamped
  by `capGatePolicy(..., global.intakeMaxGatePolicy)` for **every intake source other than
  `"ui"`** (`resolveEffectiveGatePolicy`). A project requesting `full_auto` still gets capped
  when the job arrives via inbox/agent/RPC; the run log records the lowering.
- **Gate fields** (`GATE_CONFIG_FIELDS`: `requirePlanApproval`, `requireFinalApproval`,
  `approvalTimeoutMinutes`, `onPlanTimeout`, `onFinalTimeout`,
  `finalAutoApproveIfGreen`): owned **exclusively** by `gatePolicyConfig(gatePolicy)` — they
  are stripped from every config layer (`withoutGateFields`), so no layer can turn a `manual`
  job into a gateless one or add auto-approve timeouts.

## Per-role models end-to-end

Project `models` selections resolve per role as `job > template > project > global > "auto"`
(`resolveRoleProviderIds`), are normalized to the `providerModel` id
(`provider/model`) passed to `paseo.agents.create` via `resolveRoleLaunches`
(`server/provider-selector.ts`). A concrete selection that is not among the daemon's
enabled provider/model options falls back to ADE's automatic per-role suggestion and calls
`onFallback` (logged as a warning) — runs never fail because of a stale model id.
`validateRoleModels` flags selections that are missing from the daemon's provider list (used
by tests/callers); the config panel itself populates its per-role pickers from
`ade.providers.list`, which returns the live provider/model options plus per-role
`suggestions`.

## Memory lifecycle (Hindsight + Graphify)

`server/memory-registry.ts` runs `ensureProjectMemory` once per run, at the start of
`prepareRunContext` (before the docs scan). It is **non-blocking by contract**: every outcome
degrades to a recorded status and `ticketFailed` is always `false`.

### Hindsight — per-project bank by default, shared bank opt-in

- Bank resolution (`resolveHindsightBank`) picks, in order: an explicit user
  `hindsightBankUrl` → the **per-project bank** derived from the Paseo project
  root (never a worktree name) with the same slug rule as `init-ai-project.sh`
  (lowercase, runs of characters outside `[a-z0-9-]` become `-`, `-` trimmed —
  e.g. `TCI_CLM` → `http://localhost:8888/mcp/tci-clm/`) when
  `hindsightBankMode === "per_project"` → the shared `hindsightUrl`. Setting
  `hindsightBankMode: "shared"` is the opt-out that keeps every project on the
  shared bank.
- The `project:<projectId>` isolation tag is merged into `recall`/`retain` tag
  lists **only on the shared bank** — a per-project or user bank already
  isolates by endpoint, so tags are never sent there.
- **Lazy bank creation**: a derived per-project bank that does not exist yet is
  created by Hindsight on the first `retain` (`_ensure_bank_exists`, the same
  lazy auto-create interactive sessions rely on). ADE accepts this; a recall
  error on a not-yet-created bank is logged with its reason and the run
  continues.
- `inspectHindsightBank` calls the read-only `get_bank` tool and classifies strictly:
  `okWithMission` (valid bank record with name/mission), `okEmpty` (valid record, both empty),
  `error` (transport/MCP failure/timeout), `unknownShape` (unrecognized payload — never
  written to).
- **Bank init is opt-in**: `update_bank` (non-destructive mission write) is called **iff**
  `hindsightAllowBankInit === true` **and** `get_bank` returned `okEmpty`. It is never called
  on `error`, `unknownShape`, or `okWithMission`. `delete_bank`/`clear_memories` are never
  called (the result type pins `deleteBank: false`, `clearMemories: false`).
- **Optional dedicated bank**: `hindsightBankUrl` is honored only when the user explicitly
  sets it — it wins over the per-project derivation, the UI warns that a new bank URL may
  create a new bank server-side on first `retain`, and the project is isolated from both
  the shared and the derived per-project bank.
- Ensure statuses: `ready` (existing bank untouched), `registered` (empty bank initialized),
  `skipped` (disabled / init not allowed), `unavailable` (probe or init failed — run
  continues).

### Recall & retain at run time (honest logging)

- **Recall** (`recallMemory`) sends `{query, max_tokens: 1500, budget: "low",
  prefer_observations: true}` plus `tags: ["project:<id>"]` only when the
  resolved bank is the shared one and a project id exists (REQ-3). Results are
  formatted into the debate brief as short lines `- (<fact_type>, <YYYY-MM-DD>)
  <text>` under a header warning that memories may be stale and must be checked
  against the code — raw JSON never reaches the brief. A recall returning 0
  results logs "0 results", and a tool/validation error logs a short reason;
  neither is logged as a success.
- **Retain** (`retainMemory`) sends string-only `metadata`
  (`run_id`, `status`, `project`, optional `commit`/`branch`), lowercase
  deduplicated tags (`ade`, `run:<id>`, `ws:<id>`, plus `project:<id>` only on
  the shared bank) and a stable `document_id` `ade-run:<runId>` so a re-run
  cannot duplicate the document. It fires **without blocking** right after the
  delivery-settled stamp for completed runs (failed runs with finished work
  retain without a commit), at most once per run.
- **Success is confirmed, not assumed**: the log says the summary was "accepted"
  (with the `operation_id`, noting processing is asynchronous) only when the
  reply parses to `status: "accepted"` plus a non-empty `operation_id`. Any
  other reply — including MCP `isError` text or a JSON-RPC error — is logged as
  a warning with a short reason. The outcome is stored on the run as
  `memoryRetain {status, operationId?, reason?, at}`.

### Graphify — honest status, status + hint only

`inspectGraphify` checks in order: (1) a local `graphify-out/graph.json`/`manifest.json`
under a project root → `ready`; (2) otherwise, if a `graphifyUrl` endpoint is configured, a
single GET probe → `ready` on 2xx, `unavailable` on non-2xx/404/error/timeout; (3) nothing
found and no endpoint → `missing` (also the result when Graphify is disabled). There is no
`"registered"` state and ADE never executes shell commands for Graphify; it reports status
and a hint only.

Agent-facing wiring (ade-config v10): the default endpoint is
`http://localhost:8889/mcp` over **Streamable HTTP** — the path's trailing `/sse`
selects the SSE transport instead, and a stored legacy `/sse` default migrates to
`/mcp` when settings are read (custom `/sse` URLs keep SSE). The Graphify
**server** runs in a container that sees the host's project directory under a
different mount point, while ADE agents run on the host in worktrees, so the
`project_path` hint is translated from the **Paseo project root** (never the
worktree) through `graphifyPathMappings` — the longest whole-segment `hostPath`
prefix wins (`~` expanded; default `~/projects` → `/workspace`). When a graph
was detected the hint states that the graph reflects the project's base
branch, not the worktree's uncommitted changes; when no graph was detected the
hint instead states that Graphify is unavailable for this project.

### Status store

Probe results (`bankCheck`, `init`, `sharedBank`, `checkedAt`, Graphify `status`/`hint`/
`graphPath`) persist in `~/.paseo/ade-project-memory-status.json`
(`ProjectMemoryStatusStore`), merged one level deep per project, atomic + serialized like the
prefs store.

## 24/7 operation — scheduled wake agent

The ADE engine bootstraps lazily from the first RPC or agent hook (`agent.open.before`,
`agent.create.after`, `agent.turn.after`, `workspace.create.after`), resumes unfinished runs,
and claims queued TODO tickets — but only when something pokes it. For unattended 24/7
operation the documented wake path is a **Paseo recurring schedule** (schedule/heartbeat)
running a **minimal, cheap agent** whose prompt instructs it to call the `ade_job_status`
agent tool (and nothing else) and exit. Calling `ade_job_status` fires the agent hooks that
bootstrap `AdeDebateEngine`, which then resumes interrupted runs and lets the scheduler claim
the next queued ticket — no ADE app window needs to be open.

Suggested schedule prompt (adjust the interval to taste, e.g. every 1–5 minutes):

```
Call the ade_job_status tool once with no arguments, then reply with one short line
summarizing the queue state and stop. Do not do anything else.
```

`ade.loop.ping` is **not** the wake path: it is a lightweight liveness probe for the ADE UI
header and for local CLI/scripts that want live queue/circuit-breaker state. It returns
`engineStarted`, `paused`, `failureStreak`, `activeCount`/`limit`, `waitingCount`. Keep the
scheduled agent on `ade_job_status` so the hooks (not just a status read) fire.

## Files & tests

- Server: `server/config-resolver.ts` (5-layer merge), `server/project-prefs.ts`,
  `server/memory-status-store.ts`, `server/memory-registry.ts`, `server/memory.ts`,
  `server/scheduler.ts`, `server/debate-engine.ts` (`prepareJob`, `updateRun`,
  `prepareRunContext`).
- Shared: `shared/kanban.ts` (columns, `isUnstartedQueuedRun`),
  `shared/project-config.ts` (schemas), `shared/contracts.ts` (RPCs).
- Client: `client/components/KanbanBoard.tsx`, `CreateTicketModal.tsx`,
  `ProjectConfigPanel.tsx`, `client/lib/kanban-helpers.ts`,
  `client/lib/project-config-form.ts`; view switch in `client/AdeScreen.tsx`.
- Proofs: `proofs/src/Gate.antt` models `jobConfigProj`/`pickPolicy`/`cap-rank` (the
  `proj : Ovr` layer); re-checked by `npm test` when AnTT is available.
- Tests: `tests/kanban.test.ts`, `tests/project-config.test.ts`,
  `tests/project-defaults.test.ts`, `tests/memory-registry.test.ts`,
  `tests/memory.test.ts`, `tests/proofs-model.test.ts`, `tests/proofs.antt.test.ts`.

Live-app verification (real Paseo app, screenshots, daemon restart) is tracked in
`docs/phase2-kanban-live-checklist.md`.
