# Continuous Mode — design and status

Goal: ADE runs continuously. Users hand it work at any time; each job runs its own full ADE flow (docs → debate → plan gate → execution with review → final gate) in its own worktree and forum, like a run created from the **New Run** form. ADE survives daemon/plugin restarts without losing runs.

## What was in the way (before)

| Problem | Where | Effect |
|---|---|---|
| No scheduler | `startRun` started every lifecycle at once | 10 jobs = 10 runs in parallel, each with up to 6 executors |
| Restart failed active runs | `AdeRunStore.init` | `queued`/`reading_docs`/`debating`/`executing` → `failed` |
| Gates lived only in memory | `pendingApprovals` | after a restart a gate-waiting run could never be approved; its timeout never fired |
| Engine created on first RPC | `index.server.ts` | after a daemon restart nothing ran until someone opened ADE |
| One JSON file for every run | `ade-runs.json` | whole file rewritten on every forum post; runs past 80 deleted |
| Only the New Run form | client | no way for other agents, scripts or files to hand work in |

## Architecture

```
 intake                          queue / scheduler                    lifecycle (per run)
 ──────                          ─────────────────                    ───────────────────
 Quick add (Queue view)  ┐                                            acquire slot
 ade_submit_job tool     ├─► submitJob ─► queued run ─► RunScheduler ─► materialize worktree (jobs)
 .ade/inbox/*.md         │   (project,    (intake:     (maxActiveRuns,  docs → debate
 ade.jobs.submit RPC     ┘    gate policy, priority,    resume-first,   release slot ⇢ plan gate ⇢ re-acquire
                              dedupe)      gatePolicy)  priority, FIFO) execute (+review)
                                                                        auto-approve if green │ final gate
                                                                        release slot, record outcome
```

- **Scheduler** (`server/scheduler.ts`): at most `maxActiveRuns` runs hold a slot. `maxActiveRuns` is the queue's "hàng chạy" — the `x/y đang chạy` counter in the Queue view counts *runs*, not the tasks inside a run; the tasks of one run are capped separately by `maxConcurrentTasks` / `maxAutoConcurrency` (`1–16`, default `6`). Waiters are ordered by a score, highest first: priority (0–9), plus 10 for runs that already started (returning from a gate or resumed after a restart), plus 1 for every 2 times the waiter was passed over; then queue time. So started runs go first and priority decides among equals, but ageing bounds every wait: runs cycling through gates or a stream of higher-priority jobs cannot keep a job waiting forever. A paused queue starts no fresh run; started runs keep going. A run waiting at a gate holds no slot. `acquire` is idempotent (one waiter per run). Lowering `maxActiveRuns` evicts nobody: active runs drain first.
  - **Dependency wait happens before `acquire`**: a run with unresolved `dependsOn` predecessors is parked in `waitForRunDependencies` while still `queued` — it holds no slot and never reaches the scheduler until every predecessor completed *and* its delivery settled (see "Ordered linked jobs"). The wait itself ignores a paused queue; the `acquire` that follows it respects the pause.
  - Formally checked in AnTT (`proofs/`, checked by `npm test` when AnTT is available; model and differential test against `RunScheduler`, 12,000 random steps): no step starts a run past the limit; the started waiter has the highest score among those allowed to start; a run at a gate holds no slot; no slot stays free while an eligible run waits; and a waiting run with base score *b* (priority + 10 if resumed) starts within 2·(20 − *b*) + (queue length after that phase) starts. The bound counts starts, not time, and is not first-come-first-served: a higher-scoring run that arrives before a waiter has aged still goes ahead of it.
- **Resumable lifecycle** (`executeRunLifecycle(runId, signal, resumeFrom)`): phases `start | plan_gate | execute | final_gate`, derived from persisted state by `resumePointFor`.
  - `start`: running posts are marked failed. With `planFlow: classic` the debate starts again from round 1. With `staged`, `run.planStages` is kept: locked parts are not run again, and an unfinished part starts its current round again from the saved draft (`docs/plan-debate.md`). `speedMode: fast` always uses `classic` (`docs/fast-mode.md`).
  - `plan_gate` / `final_gate`: the persisted gate is re-opened with its original deadline. A deadline that passed while ADE was down fires after 1 s. A decision sent before the gate is back is kept (`earlyDecisions`) and applied when it re-opens. Revising a resumed plan gives the new proposer its previous proposal.
  - `execute`: completed tasks stay completed and their outputs feed dependents. The other tasks run again in their existing workspace, using their existing executor agent when Paseo still has it, with a "resumed after a restart" note. With `speedMode: fast` the review of the whole job then starts over.
  - Gate decisions are persisted (`decidedGate`) until the run acts on them. An approval given while the run waits for a slot survives a restart and is applied, not asked again. Approving the final gate needs no slot.
  - An interrupted revision is persisted (`activeRevision`). A final-gate revision re-runs every task with the note; with `speedMode: fast` one executor applies it in the shared worktree and the whole review runs again. A plan revision is handed to the restarted debate as a human forum reply.
  - Early decisions apply only to the same gate (kind + `requestedAt`). If the gate does not come back, the decision is dropped and the run asks again.
  - `maxResumeAttempts` limits how often a working run is resumed. Gate waits do not count.
- **Plugin stop ≠ cancel**: `dispose()` aborts lifecycles without changing run status or gate state, so the next start resumes them. A disposed engine never resumes runs, even if its `start()` was still in flight.
- **Form runs vs. jobs**: runs from the New Run form respect the slot limit but are not held back by a paused queue. Their failures still count toward the circuit breaker. A run waiting for a slot or a paused queue says so in its log.
- **Bootstrap**: the engine starts from the first Paseo connection it sees: any RPC, or the `agent.create.after` / `agent.turn.after` / `workspace.create.after` / `agent.open.before` / `agent.permission.before` hooks. Hooks run even with no app connected. `start()` reads settings, resumes unfinished runs, and starts the inbox poller and the retention sweep. The plugin API gives no Paseo connection at load time, so a daemon that restarts with no app open and no agent activity waits for the first of those events (an open Paseo app triggers it right away through the ADE sidebar query).
- **Unattended agents**: ADE declines plan-mode exits (`ExitPlanMode`) and user questions from its own agents with an instruction to continue, so a run never waits on a dialog nobody sees.
- **Store** (`server/store.ts`): one file per run in `~/.paseo/ade-runs/<id>.json`, plus `_queue.json` (paused flag, failure streak). Writes are debounced (120 ms). A failed write batch is re-queued and retried after 5 s. Runs past 200 move to `ade-runs/archive/`, still readable through `ade.runs.get`. The legacy `ade-runs.json` is migrated once and renamed `ade-runs.json.migrated`, but only after the runs folder was written successfully.
- **Circuit breaker**: `pauseQueueAfterFailures` failed runs in a row pause the queue and send a notification. Resuming the queue resets the streak.
- **Provider backoff**: resolving role providers retries 3× with 15 s linear backoff, for providers still starting after a daemon restart.

## Intake

| Channel | How | Project | Notes |
|---|---|---|---|
| Queue view → Quick add | ADE screen → Queue card | picked from Paseo projects | priority, gate policy, commit type, `dependsOn` (run ids to wait for) |
| Queue view → Import job file | paste a JSON / CSV / Markdown job list, or a file path on the host | the project picked in Quick add, or each row's `project` | RPC `ade.jobs.import`; `sequential` chains the rows; see "Job files" |
| Agent tool `ade_submit_job` | ask any Paseo agent "give this to ADE…" | agent's cwd (or `projectPath`) | optional `commitType`, `dependsOn`; `ade_job_status` reports progress ("Waiting on: …"); ADE's own agents never get these tools (`submitToolScope`) |
| Agent tool `ade_import_jobs` | ask an agent "import backlog.csv into ADE" | the project containing the file (or `projectPath`) | same parser and rules as the Import box; `sequential` chains the rows |
| Inbox folder | `<project>/.ade/inbox/*.{md,json,csv}` | the project root (or each row's `project` sub-path) | polled every `inboxPollSeconds`. The jobs are written to disk before the file moves to `processed/` (`<file>.result.json` lists each job's run as it finishes). A file with any invalid row goes to `failed/` with the reasons (appended to Markdown, `<file>.ade.txt` for JSON/CSV) and nothing from it is queued. Add `.ade/` to `.gitignore` |
| RPC `ade.jobs.submit` | other plugins / tooling | `projectId` or `projectPath` | `dedupeKey` returns the existing unfinished run instead of queuing twice; `dependsOn` for ordered linked jobs |
| RPC `ade.jobs.import` | other plugins / tooling | `projectId`/`projectPath` or each row's `project` | `sequential: true` makes every row wait for the previous one |
| Recurring | a Paseo schedule whose agent calls `ade_submit_job` | — | no separate scheduler in ADE |

ADE does not connect to issue trackers (no GitHub, no Linear). Issues come in as files you provide.

## Job files (JSON, CSV, Markdown)

One file holds one or many jobs. The same fields work in every format; names are case-insensitive and common tracker/spreadsheet column names are accepted:

| Field | Also accepted | Meaning |
|---|---|---|
| `title` | name, summary, subject | short title; a `type:` prefix (`fix: Login crash`) sets the commit type |
| `goal` | description, body, details, task, content | what to do (defaults to the title) |
| `type` | committype, kind, category | commit type: `feat`, `fix` (also `bug`, `bugs`, `hotfix`), `chore`, `docs`, `refactor`, `test`, `perf`, `style`, `build`, `ci` |
| `priority` | prio | 0–9, `P0`–`P9`, or `low` (2) / `medium` (5) / `high` (8) / `urgent` (9) |
| `gate` | gatepolicy, policy | `manual`, `review_plan`, `auto_if_green`, `full_auto` |
| `labels` | tags | a commit type and `p0`…`p9` among the labels are used |
| `speed` | `speedMode` | `standard` or `fast` (`docs/fast-mode.md`) |
| `template`, `project`, `by`, `urls`, `id` | path; author, reporter; links; key, ref, issue, ticket | `id` is kept as the commit's `Refs:` and makes re-importing the same row a no-op while its run is active |
| `dependsOn` | after, depends, blockedby, requires | run ids this job must wait for (ordered linked jobs — see below); a list, max 50 |

```json
[
  { "id": "T-12", "title": "Login crash", "type": "bug", "priority": "high", "goal": "Crash on empty password…" },
  { "title": "feat: Dark mode", "description": "Add a theme toggle" }
]
```

```csv
id,title,type,priority,gate,goal
T-12,Login crash,bug,8,manual,"Crash on empty password, see log"
T-13,Dark mode,feat,5,,Add a theme toggle
```

The CSV needs a header row with a `title` or `goal` (or `description`) column; `,`, `;` and tab separators and quoted fields work.

Markdown: with `---` frontmatter the file is one job (fields in the frontmatter, the body is the goal). Without frontmatter each `## ` heading is one job, with optional `key: value` lines right under the heading:

```markdown
# Backlog            (text before the first ## is ignored)

## fix: Broken footer link
priority: 6
The footer link 404s.

## Add FAQ page
type: docs
Write an FAQ from the support tickets.
```

Every row is validated first (fields, project, template). If any row is invalid, nothing from the file is queued and the error lists the rows (`row 3: priority must be …`; CSV rows are numbered like a spreadsheet, header = 1).

## Ordered linked jobs (`dependsOn`)

Some jobs must run strictly one after another even when run slots are free — e.g. task B edits what task A just delivered. Every intake path accepts them: `dependsOn` on `ade.jobs.submit`, `ade_submit_job`, Quick add and job-file rows (aliases `after`, `depends`, `blockedby`, `requires`), and `sequential: true` on `ade.jobs.import`, `ade_import_jobs` and the Import box (each row after the first waits for the previous row).

**Reference resolution** (`server/job-deps.ts`, before anything is queued). Each reference resolves, in order, to:

1. the `id` of a row in the same batch (a job file's `id` / external id — rows may reference each other);
2. a run id (live store or archive);
3. an external job id / `dedupeKey` of an earlier run: the unique *unfinished* run with that key, or — when none is unfinished — the most recent `completed` run (already satisfied).

The whole submission or file is rejected when a reference matches nothing, matches several unfinished runs (or several rows in the file), or closes a dependency cycle over the batch plus the queued runs it points at. Cycles are checked before any run exists, so a self-reference or A→B→A is caught the same way. An inbox file with such a row goes to `failed/` like any other invalid row.

**Waiting.** Resolved dependencies land in `run.intake.dependsOnRunIds`. Before the run asks the scheduler for a slot it parks in `waitForRunDependencies` (status stays `queued`, shown in the Queue view as **Chờ: \<title\>** and reported by `ade_job_status` as "Waiting on: …"). Per predecessor:

- `completed` **and** `deliverySettledAt` stamped → satisfied. `deliverySettledAt` is set by `onRunFinished` after the delivery step in *every* `deliveryMode` (commit, branch, skipped entries); `settleDelivery(runId)` is single-flight and idempotent, so a crash between completion and stamping is recovered by the dependent itself — and by a startup sweep — instead of waiting forever. An archived completed run counts as satisfied (its settle can no longer run).
- `completed` without the stamp → the dependent awaits `settleDelivery` (after repeated settle failures it is canceled with a reason rather than hanging).
- `failed` / `canceled`, or missing entirely (not in the store or the archive) → the dependent is canceled (`canceled`, error "Canceled: dependency \<title\> \<status|missing\>"). This cancel is breaker-neutral — it does not count toward `pauseQueueAfterFailures` — and cascades to the dependent's own dependents.
- anything else → keep waiting on the predecessor's terminal transition.

Resume re-enters the same wait, so nothing waits forever across restarts; the wait ignores a paused queue but the `acquire` after it respects the pause.

**Branch base & commit merge.** The dependent's worktree is created from the project root exactly like any queued job's (`branch-off`), then `mergeDependencyCommits` merges each satisfied predecessor's delivered commit into every ADE-created `ade/*` worktree target of the same project: `git merge --no-edit <commitSha>` where `commitSha` is the full `git rev-parse HEAD` recorded per delivery entry (the commit object survives worktree archiving — worktrees share one object store). Merges never touch non-ADE targets (a directory fallback or the user's own checkout is skipped with a warning). A missing commit object or a conflict runs `git merge --abort` and the run continues from the project HEAD; every skipped or failed merge is logged and posted once to **Run coordination**. With `deliveryMode: branch` there is no commit to merge — the run warns and starts from the project HEAD.

**Tasks inside a run.** The plan's `dependsOn` between tasks follows the same spirit: a task starts once every dependency is `completed`, or `failed` as a `formal` task / `formal-model` (checklist item 12 — code tasks still run when the formal proof failed). A task whose dependencies are all finished but rejected by that rule is marked `skipped` ("dependency \<id\> did not complete") without an agent turn, and the skip cascades; leftover tasks in a dependency cycle are skipped ("dependency cycle or unmet dependency") rather than run in a broken order.

## Job templates

Templates are presets for a job: gate policy, priority, debate/review depth (`configOverrides`), standing instructions appended to the goal, and extra docs/URLs. Every intake channel accepts one: `template` in the agent tool, `template:` in inbox frontmatter, the chip row in Quick add, and `template` in the RPC. Explicit job settings override the template's, except the gate fields (approvals, timeouts, auto-approve): those always come from the job's gate policy, so a template cannot turn a `manual` job into one without gates.

Job files (`speed`) and `ade_submit_job` (`speedMode`) can also choose fast mode directly (`docs/fast-mode.md`); other `configOverrides` need a template.

Four templates are built in:

| Template | Gate policy | Config |
|---|---|---|
| Fast | `review_plan` | fast mode: 1 debate round, parallel tasks, one review of the whole job |
| Quick fix | `auto_if_green` | 1 debate round, 1 review |
| Feature | `review_plan` | 3 rounds, 2 reviews |
| Chore | `full_auto` | priority 3 |
| Formal proof | `manual` | AnTT verification on |

User templates live in `~/.paseo/ade-job-templates.json`, either global or limited to one project. Save one from Quick add; long-press a chip to delete it. RPCs: `ade.templates.list/save/delete`.

## Delivery, conflicts, digest

- **Local commit** (`deliveryMode`):
  - `commit` (default): when a run completes, ADE commits its changes **locally** on the ADE branch with a Conventional Commits message: `fix: Login crash` + the goal, the tasks, `ADE run: <id>` and `Refs: <id>` for imported rows.
  - `branch`: changes stay uncommitted on the ADE branch.

  **ADE never pushes** and never merges: pushing is your decision. Executor agents are told not to commit or push themselves. The commit type comes from the job (`type` / Quick add / `commitType`), else from its template (Quick fix → `fix`, Feature → `feat`, Chore → `chore`), else from a `type:` prefix in the title, else it is guessed from the title and goal (bug/fix/lỗi/sửa → `fix`, docs/readme → `docs`, refactor, test, perf, ci, cleanup/deps/config → `chore`, otherwise `feat`). Commits run only in ADE-created worktrees whose branch starts with `ade/`, never in your own checkout, and only in worktrees of tasks that completed: the task's own worktree and the run's ADE-created target it worked on (an agent may edit the target by absolute path, and the formal model is written there; a target with nothing to commit is listed as skipped). ADE stages the changed files one by one (never `git add -A` of everything; removals that are already staged, such as the old path of a `git mv` or a `git rm`, are left to the commit because `git add` cannot find them) and leaves out secrets (`.env`, `.env.*` except `.env.example`/`.sample`/`.template`, `id_rsa`/`id_ed25519`…, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.tfstate`, `.npmrc`, `.netrc`, `credentials.json`) and files over 5 MB; they are listed under `excluded` in `run.delivery`, in the log and in run details. Results are kept in `run.delivery` (branch, commit, subject) and shown in run details, the inbox `result.json`, and a notification.
- **File conflicts**: at the final gate ADE compares the run's changed files with other ADE runs on the same project. Compared runs are unfinished, or completed within 7 days, and not failed or canceled. Overlaps are listed in the gate summary and in a `Run coordination` forum post. With `blockAutoApproveOnConflicts` (on), a green run still waits for you.
- **Daily digest** (`dailyDigestHour`, default 18, `-1` = off): one notification per local day covering the last 24 h: completed, failed, working, queued, and waiting for you.

Inbox files use the formats in "Job files" above.

Queued jobs get their worktree workspace only when they get a slot. The branch then starts from the base as it is at that moment, and a waiting job holds no worktree.

**Delivery settle signal.** When a run completes, `onRunFinished` stamps `run.deliverySettledAt` after the delivery step in every `deliveryMode` — `commit` commits as usual, `branch` and skipped/errored entries are a no-op but still stamp. With `deliveryMode: commit`, `deliverRun` also records `delivery[].commitSha` (the full `git rev-parse HEAD`) per worktree, whether ADE committed or the agent's own commits exist; ordered dependents merge those commits (see "Ordered linked jobs"). `settleDelivery(runId)` is single-flight and idempotent: if a run is `completed` without the stamp — e.g. a crash cut the step short, or the run predates the field — the next dependent (or the startup sweep) runs the delivery step once and stamps it. A `completed` run whose delivery already has a `delivery` record is only stamped, never re-delivered.

## Gate policies

| Policy | Plan gate | Final gate |
|---|---|---|
| `manual` | waits for you, no timeout | waits for you, no timeout |
| `review_plan` (default for jobs) | waits for you, no timeout | auto-approved when green, otherwise waits |
| `auto_if_green` | none | auto-approved when green, otherwise waits |
| `full_auto` | none | none |

"Green" (`isRunGreen`): every task completed, every code task's last review `APPROVED`, and every formal property proved. With reviews off (`maxReviewCycles` 0) a code task is never green, so the final gate waits for you.

Without a final gate (`full_auto`), a run counts as completed only when every task completed. A partial result (a task failed, or no task ran) ends `failed`: it counts for the circuit breaker, is not committed, and its finished tasks stay in their worktrees for you to inspect.

**Limit for jobs from agents and files** (`intakeMaxGatePolicy`, default `review_plan`): jobs from `ade_submit_job`, `ade_import_jobs`, job files and the inbox may not ask for more automation than this. A `full_auto` or `auto_if_green` request (also through a template such as Quick fix or Chore) is lowered to the cap and the run log says so. Quick add in the Queue view (it sends `source: "ui"`) is not limited; `ade.jobs.submit` calls without a `source` count as `rpc` and are capped. RPC clients run on this machine and are trusted (they can also call `ade.runs.create`); the cap protects against agents and job files. This keeps an agent steered by text it read from queuing work that skips human approval.

Runs created from the New Run form keep the existing timeout behaviour.

## Settings (`ade-config` v9)

- **v6:** `maxActiveRuns` (1–8, 2), `pauseQueueAfterFailures` (0–20, 3), `maxResumeAttempts` (0–10, 3), `intakeDefaultGatePolicy` (`review_plan`), `submitToolScope` (`all_agents` / `off`), `inboxFolderEnabled` (on), `inboxProjectRoots`, `inboxPollSeconds` (10–3600, 30), `autoArchiveWorktreesDays` (0–365, 0 = off).
- **v7:** `deliveryMode`, `blockAutoApproveOnConflicts` (on), `dailyDigestHour` (-1–23, 18).
- **v8:** `deliveryMode` is `commit` (default) or `branch`; `pull_request` and the GitHub/Linear intake settings are removed. Migrating from v7 turns `branch` (the old default) and `pull_request` into `commit`. `intakeMaxGatePolicy` (`review_plan`) caps the gate policy of jobs from agents, files and the inbox.
- **v9:** `maxActiveRuns` default `2`→`6` — a stored `2` cannot be told apart from the old default, so it is raised too (a deliberately chosen `2` migrates as well; every other stored value is kept). New quota-fallback settings: `quotaFallbackEnabled` (on), `maxModelFallbacks` (`0–5`, 3), `quotaCooldownMinutes` (`1–240`, 30) — see OVERVIEW.md, "Quota fallback".

**Product defaults (confirmed by the owner, 2026-12-22):** 6 runs working at once (raised from 2 in v9); queued jobs use `review_plan`; results are committed locally on the ADE branch with Conventional Commits names and never pushed (pushing is the user's decision); only local users of this machine submit jobs, issues come in as JSON / CSV / Markdown files (no GitHub, no Linear).

## Plan status

| Plan item | Status |
|---|---|
| 0.1 Scheduler (slots, priority, gates release slots) | done; `maxActiveRuns` default raised to 6 (v9) |
| Ordered linked jobs (`dependsOn` / `sequential`, delivery settle, predecessor commit merge) | done |
| Quota fallback to another model | done (see OVERVIEW.md, "Quota fallback") |
| 0.2 Phase checkpoints / resume after restart | done (classic debate restarts from round 1, staged debate continues from its unfinished parts; execution resumes per task) |
| 0.3 Durable gates (re-open, deadlines, early decisions) | done |
| 0.4 Engine bootstrap without the app | done (hooks + RPC); confirmed live 12-22 (first hook/RPC after restart) |
| 0.5 Per-run files, debounced writes, archive | done |
| 1 Job model + Queue view + agent tool + inbox folder + RPC | done |
| 1 Job templates (per-project presets) | done (4 built-in + user templates, global or per project) |
| 1 Job files (JSON / CSV / Markdown, many jobs per file) | done: inbox folder, Import box, `ade.jobs.import`, `ade_import_jobs`. GitHub/Linear polling removed (12-22, owner decision) |
| 2 Gate policies incl. auto-approve when green | done |
| 2 Circuit breaker, provider backoff | done |
| 2 Stalled-turn watchdog | existing: 10 min turn timeout × 3 attempts |
| 2 Worktree retention sweep | done (off by default) |
| 2 Local commit, Conventional Commits naming | done (`deliveryMode` default `commit`); ADE never pushes; push/PR removed (owner decision) |
| 2 Cross-run file-conflict warning | done (gate summary + forum post + holds auto-approval). No automatic rebase. |
| 3 Queue view, sidebar queue card, intake line in run details | done |
| 3 Daily digest | done |
| 3 Throughput charts | not done: the Queue view shows counts only |
| Live-app verification | see `continuous-mode-verification.md` |

## Known limits

- Classic debate progress is not checkpointed per round: a restart during the debate restarts it from round 1, keeping the history. The staged flow keeps locked parts and repeats only the interrupted round of each unfinished part.
- Agents that were mid-turn when the plugin stopped keep running in the daemon. ADE does not adopt their result; it re-runs the task.
- Archiving a worktree can drop uncommitted changes. Keep `autoArchiveWorktreesDays` at 0 unless results are committed or merged by then.
- Bootstrap relies on the `paseo` object from hook contexts staying usable after the hook returns. The docs call it the "existing SDK connected to this daemon", and the engine already reused the RPC one this way. Confirm it live (checklist item 2).
