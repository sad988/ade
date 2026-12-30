# Continuous Mode — design and status

Goal: ADE runs continuously. Users hand it work at any time; each job runs its own full ADE flow (docs → flows → final tests → result) in its own worktree and forum, like a run created from the **New Run** form. ADE survives daemon/plugin restarts without losing runs.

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
 "Việc mới" (screen)     ┐                                            acquire slot
 ade_submit_job tool     ├─► submitJob ─► queued run ─► RunScheduler ─► materialize worktree (jobs)
 .ade/inbox/*.md         │   (project,    (intake:     (maxActiveRuns,  docs → split into flows
 ade.jobs.submit RPC     ┘    dedupe)      priority)    resume-first,   flows → final tests
                                                        priority, FIFO) green: accept │ else: release slot, ask
                                                                        commit, report, record outcome
```

- **Scheduler** (`server/scheduler.ts`): at most `maxActiveRuns` runs hold a slot. `maxActiveRuns` is the queue's "hàng chạy" — "3 trên tối đa 6" next to "Đang chạy" counts *runs*, not the agents inside a run; those are decided per job (`1–16`, see `docs/job-flows.md`). Waiters are ordered by a score, highest first: priority (0–9), plus 10 for runs that already started (returning from a gate or resumed after a restart), plus 1 for every 2 times the waiter was passed over; then queue time. So started runs go first and priority decides among equals, but ageing bounds every wait: runs cycling through gates or a stream of higher-priority jobs cannot keep a job waiting forever. A paused queue starts no fresh run; started runs keep going. A run waiting at a gate holds no slot. `acquire` is idempotent (one waiter per run). Lowering `maxActiveRuns` evicts nobody: active runs drain first.
  - **Dependency wait happens before `acquire`**: a run with unresolved `dependsOn` predecessors is parked in `waitForRunDependencies` while still `queued` — it holds no slot and never reaches the scheduler until every predecessor completed *and* its delivery settled (see "Ordered linked jobs"). The wait itself ignores a paused queue; the `acquire` that follows it respects the pause.
  - Formally checked in AnTT (`proofs/`, checked by `npm test` when AnTT is available; model and differential test against `RunScheduler`, 12,000 random steps): no step starts a run past the limit; the started waiter has the highest score among those allowed to start; a run at a gate holds no slot; no slot stays free while an eligible run waits; and a waiting run with base score *b* (priority + 10 if resumed) starts within 2·(20 − *b*) + (queue length after that phase) starts. The bound counts starts, not time, and is not first-come-first-served: a higher-scoring run that arrives before a waiter has aged still goes ahead of it.
- **Resumable lifecycle** (`executeRunLifecycle(runId, signal, resumeFrom)`): phases `start | execute | final_gate`, derived from persisted state by `resumePointFor`.
  - `start`: running posts are marked failed and the job is cut into flows again. Runs from before the flows also start here.
  - `final_gate`: the question about the result is asked again. A decision sent before that is kept (`earlyDecisions`) and applied.
  - `execute`: passed flows stay passed. The others repeat their current step in the same worktree; agents still at work from before the restart are stopped first.
  - Gate decisions are persisted (`decidedGate`) until the run acts on them. An approval given while the run waits for a slot survives a restart and is applied, not asked again. Accepting the result needs no slot.
  - An interrupted revision is persisted (`activeRevision`). It goes to the flows it is about, or becomes a new flow; the final tests then run again.
  - Early decisions apply only to the same gate (kind + `requestedAt`). If the gate does not come back, the decision is dropped and the run asks again.
  - `maxResumeAttempts` limits how often a working run is resumed. Gate waits do not count.
- **Plugin stop ≠ cancel**: `dispose()` aborts lifecycles without changing run status or gate state, so the next start resumes them. A disposed engine never resumes runs, even if its `start()` was still in flight.
- **Form runs vs. jobs**: runs from the New Run form respect the slot limit but are not held back by a paused queue. Their failures still count toward the circuit breaker. A run waiting for a slot or a paused queue says so in its log.
- **Runs from older versions**: a run that waited for approval of its list of flows goes on with those flows.
- **Bootstrap**: the engine starts from the first Paseo connection it sees: any RPC, or the `agent.create.after` / `agent.turn.after` / `workspace.create.after` / `agent.open.before` / `agent.permission.before` hooks. Hooks run even with no app connected. `start()` reads settings, resumes unfinished runs, and starts the inbox poller and the retention sweep. The plugin API gives no Paseo connection at load time, so a daemon that restarts with no app open and no agent activity waits for the first of those events (an open Paseo app triggers it right away through the ADE sidebar query).
- **Unattended agents**: ADE declines plan-mode exits (`ExitPlanMode`) and user questions from its own agents with an instruction to continue, so a run never waits on a dialog nobody sees.
- **Store** (`server/store.ts`): one file per run in `~/.paseo/ade-runs/<id>.json`, plus `_queue.json` (paused flag, failure streak). Writes are debounced (120 ms). A failed write batch is re-queued and retried after 5 s. Runs past 200 move to `ade-runs/archive/`, still readable through `ade.runs.get`. The legacy `ade-runs.json` is migrated once and renamed `ade-runs.json.migrated`, but only after the runs folder was written successfully.
- **Circuit breaker**: `pauseQueueAfterFailures` failed runs in a row pause the queue and send a notification. Resuming the queue resets the streak.
- **Provider backoff**: resolving role providers retries 3× with 15 s linear backoff, for providers still starting after a daemon restart.

## Intake

| Channel | How | Project | Notes |
|---|---|---|---|
| "Việc mới" | ADE screen → Việc mới | picked from Paseo projects | priority, commit type, `dependsOn` (run ids to wait for) |
| "Việc mới" with a list | paste a JSON / CSV / Markdown job list, or a file path on the host | the project picked in the form, or each row's `project` | RPC `ade.jobs.import`; `sequential` chains the rows; see "Job files" |
| Agent tool `ade_submit_job` | ask any Paseo agent "give this to ADE…" | agent's cwd (or `projectPath`) | optional `commitType`, `dependsOn`, `integrationTests`; `ade_job_status` reports progress ("Waiting on: …"); ADE's own agents never get these tools (`submitToolScope`) |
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
| `labels` | tags | a commit type and `p0`…`p9` among the labels are used |
| `template`, `project`, `by`, `id` | path; author, reporter; key, ref, issue, ticket | `id` is kept as the commit's `Refs:` and makes re-importing the same row a no-op while its run is active |
| `integrationTests` | it, testit, integrationtest | `yes` / `no`: run the integration tests once at the end of the job; default from the template, else no |
| `dependsOn` | after, depends, blockedby, requires | run ids this job must wait for (ordered linked jobs — see below); a list, max 50 |

```json
[
  { "id": "T-12", "title": "Login crash", "type": "bug", "priority": "high", "goal": "Crash on empty password…" },
  { "title": "feat: Dark mode", "description": "Add a theme toggle" }
]
```

```csv
id,title,type,priority,goal
T-12,Login crash,bug,8,"Crash on empty password, see log"
T-13,Dark mode,feat,5,Add a theme toggle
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

Other columns, such as `gate` and `urls` of older files, are ignored; put links into the goal.

Every row is validated first (fields, project, template). If any row is invalid, nothing from the file is queued and the error lists the rows (`row 3: priority must be …`; CSV rows are numbered like a spreadsheet, header = 1).

## Ordered linked jobs (`dependsOn`)

Some jobs must run strictly one after another even when run slots are free — e.g. task B edits what task A just delivered. Every intake path accepts them: `dependsOn` on `ade.jobs.submit`, `ade_submit_job`, Quick add and job-file rows (aliases `after`, `depends`, `blockedby`, `requires`), and `sequential: true` on `ade.jobs.import`, `ade_import_jobs` and the Import box (each row after the first waits for the previous row).

**Reference resolution** (`server/job-deps.ts`, before anything is queued). Each reference resolves, in order, to:

1. the `id` of a row in the same batch (a job file's `id` / external id — rows may reference each other);
2. a run id (live store or archive);
3. an external job id / `dedupeKey` of an earlier run: the unique *unfinished* run with that key, or — when none is unfinished — the most recent `completed` run (already satisfied).

The whole submission or file is rejected when a reference matches nothing, matches several unfinished runs (or several rows in the file), or closes a dependency cycle over the batch plus the queued runs it points at. Cycles are checked before any run exists, so a self-reference or A→B→A is caught the same way. An inbox file with such a row goes to `failed/` like any other invalid row.

**Waiting.** Resolved dependencies land in `run.intake.dependsOnRunIds`. Before the run asks the scheduler for a slot it parks in `waitForRunDependencies` (status stays `queued`, shown in the list as **Chờ: \<title\>** and reported by `ade_job_status` as "Waiting on: …"). Per predecessor:

- `completed` **and** `deliverySettledAt` stamped → satisfied. `deliverySettledAt` is set by `onRunFinished` after the delivery step, also when nothing was committed; `settleDelivery(runId)` is single-flight and idempotent, so a crash between completion and stamping is recovered by the dependent itself — and by a startup sweep — instead of waiting forever. An archived completed run counts as satisfied (its settle can no longer run).
- `completed` without the stamp → the dependent awaits `settleDelivery` (after repeated settle failures it is canceled with a reason rather than hanging).
- `failed` / `canceled`, or missing entirely (not in the store or the archive) → the dependent is canceled (`canceled`, error "Canceled: dependency \<title\> \<status|missing\>"). This cancel is breaker-neutral — it does not count toward `pauseQueueAfterFailures` — and cascades to the dependent's own dependents.
- anything else → keep waiting on the predecessor's terminal transition.

Resume re-enters the same wait, so nothing waits forever across restarts; the wait ignores a paused queue but the `acquire` after it respects the pause.

**Branch base & commit merge.** The dependent's worktree is created from the project root exactly like any queued job's (`branch-off`), then `mergeDependencyCommits` merges each satisfied predecessor's delivered commit into every ADE-created `ade/*` worktree target of the same project: `git merge --no-edit <commitSha>` where `commitSha` is the full `git rev-parse HEAD` recorded per delivery entry (the commit object survives worktree archiving — worktrees share one object store). Merges never touch non-ADE targets (a directory fallback or the user's own checkout is skipped with a warning). A missing commit object or a conflict runs `git merge --abort` and the run continues from the project HEAD; every skipped or failed merge is logged and posted once to **Run coordination**. When there is no commit to merge, the run warns and starts from the project HEAD.

**Tasks inside a run.** The plan's `dependsOn` between tasks follows the same spirit: a task starts once every dependency is `completed`, or `failed` as a `formal` task / `formal-model` (checklist item 12 — code tasks still run when the formal proof failed). A task whose dependencies are all finished but rejected by that rule is marked `skipped` ("dependency \<id\> did not complete") without an agent turn, and the skip cascades; leftover tasks in a dependency cycle are skipped ("dependency cycle or unmet dependency") rather than run in a broken order.

## Job templates

Templates are presets for a job: priority, models (`configOverrides`), standing instructions appended to the goal, and extra docs. Every intake channel accepts one: `template` in the agent tool, `template:` in inbox frontmatter, the chip row in Quick add, and `template` in the RPC. Explicit job settings override the template's.

Built in are Quick fix (commit type `fix`), Feature (`feat`), Chore (`chore`, priority 3) and Formal proof (AnTT verification on).

User templates live in `~/.paseo/ade-job-templates.json`, either global or limited to one project. Save one from the "…" menu of a job; delete it in the form, under "Tùy chọn thêm". RPCs: `ade.templates.list/save/delete`.

## Delivery, conflicts, digest

- **Local commit**: when a run completes, ADE commits its changes **locally** with a Conventional Commits message: `fix: Login crash` + the goal, the tasks, `ADE run: <id>` and `Refs: <id>` for imported rows. The report of the run names the branch and the commit, and gives the push command.

  **Branch.** While it runs, a job works on `ade/<id>-…`. With the result the branch gets its final name `{project}/{type}/{task-name}`: lower case, no accents, at most 50 characters of the title, e.g. `tci-pe/fix/sua-loi-dang-nhap`. When that name exists here or on a known remote, the job's short id is added. A worktree an agent left on no branch, or on another branch, gets a new branch at its HEAD. A job without changes gets no branch.

  **Push command.** `delivery[].push` lists `git -C <repository> push -u <remote> <branch>`, for `origin` or else the first remote. It is in the report, in the job view with a copy button, in `ade_job_status`, in `result.json`, and in the notification when it fits. A repository without a remote has none, and the result says so.

  **Submodules.** What is still uncommitted in a submodule of the worktree is committed there. Commits no remote has yet get a branch if they are on none, and their push command comes first, because the commit of the worktree only points at them. Git keeps the submodules of a worktree in that worktree's own folder, so ADE copies the branch to the same submodule in the project (`git fetch` from the worktree; nothing is checked out). A branch of that name the project already has is never moved: the result then gets `{project}/{type}/{task-name}`, or that name with the job's short id. When the project has not checked the submodule out, `delivery[].submodules[]` has both `commit` and `error`, and the retention sweep leaves that worktree alone. A submodule that is a link to another checkout is left alone. When a submodule refuses its commit, the worktree is committed anyway and `delivery[].submodules[].error` has the reason.

  **ADE never pushes** and never merges: pushing is your decision. Executor agents are told not to commit or push themselves. The commit type comes from the job (`type` / the form / `commitType`), else from its template (Quick fix → `fix`, Feature → `feat`, Chore → `chore`), else from a `type:` prefix in the title, else it is guessed from the title and goal (bug/fix/lỗi/sửa → `fix`, docs/readme → `docs`, refactor, test, perf, ci, cleanup/deps/config → `chore`, otherwise `feat`). Commits run only in worktrees ADE made for the run, never in your own checkout, and only in worktrees of tasks that completed: the task's own worktree and the run's ADE-created target it worked on (an agent may edit the target by absolute path, and the formal model is written there; a target with nothing to commit is listed as skipped). ADE stages the changed files one by one (never `git add -A` of everything; removals that are already staged, such as the old path of a `git mv` or a `git rm`, are left to the commit because `git add` cannot find them) and leaves out secrets (`.env`, `.env.*` except `.env.example`/`.sample`/`.template`, `id_rsa`/`id_ed25519`…, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.tfstate`, `.npmrc`, `.netrc`, `credentials.json`) and files over 5 MB; they are listed under `excluded` in `run.delivery`, in the log and in run details. Results are kept in `run.delivery` (branch, commit, subject) and shown in run details, the inbox `result.json`, and a notification.
- **File conflicts**: before accepting a result ADE compares the run's changed files with other ADE runs on the same project. Compared runs are unfinished, or completed within 7 days, and not failed or canceled. Overlaps are listed in the question to you and in a `Run coordination` forum post; even a green run then waits for you.
- **Daily digest** (`dailyDigestHour`, default 18, `-1` = off): one notification per local day covering the last 24 h: completed, failed, working, queued, and waiting for you.

Inbox files use the formats in "Job files" above.

Queued jobs get their worktree workspace only when they get a slot. The branch then starts from the base as it is at that moment, and a waiting job holds no worktree.

**Delivery settle signal.** When a run completes, `onRunFinished` stamps `run.deliverySettledAt` after the delivery step; skipped and errored entries still stamp. `deliverRun` also records `delivery[].commitSha` (the full `git rev-parse HEAD`) per worktree, whether ADE committed or the agent's own commits exist; ordered dependents merge those commits (see "Ordered linked jobs"). `settleDelivery(runId)` is single-flight and idempotent: if a run is `completed` without the stamp — e.g. a crash cut the step short, or the run predates the field — the next dependent (or the startup sweep) runs the delivery step once and stamps it. A `completed` run whose delivery already has a `delivery` record is only stamped, never re-delivered.

## Accepting a result

No job waits for approval of its plan. At the end ADE accepts the result by itself when it is green and no other unfinished job changed the same files. Otherwise it asks you: accept, change (with a note) or cancel. The question has no timeout, and the run gives its slot back while it waits.

"Green" (`isRunGreen`): every flow passed its contract tests, the final tests passed, every formal property is proved, and every enabled quality gate passed.

This holds for every intake channel. An agent steered by text it read can therefore queue work that runs without a person before the commit. What limits it: work happens in a worktree of its own, commits stay on a local branch, and nothing is pushed or merged. Set `submitToolScope` to `off` and `inboxFolderEnabled` to off to take jobs only from the app.

## Settings (`ade-config` v14)

- **v6:** `maxActiveRuns` (1–8, 2), `pauseQueueAfterFailures` (0–20, 3), `maxResumeAttempts` (0–10, 3), `submitToolScope` (`all_agents` / `off`), `inboxFolderEnabled` (on), `inboxProjectRoots`, `inboxPollSeconds` (10–3600, 30), `autoArchiveWorktreesDays` (0–365, 0 = off).
- **v7:** `dailyDigestHour` (-1–23, 18).
- **v8:** the GitHub/Linear intake settings are removed.
- **v9:** `maxActiveRuns` default `2`→`6` — a stored `2` cannot be told apart from the old default, so it is raised too (a deliberately chosen `2` migrates as well; every other stored value is kept). New quota-fallback settings: `quotaFallbackEnabled` (on), `maxModelFallbacks` (`0–5`, 3), `quotaCooldownMinutes` (`1–240`, 30) — see OVERVIEW.md, "Quota fallback".
- **v14:** gate policies, timeouts, debate rounds, agents side by side, document limits, permissions, worktrees, delivery mode, reference URLs and the memory switches are removed: fixed, or decided per job (`docs/job-flows.md`).

**Product defaults (confirmed by the owner, 2026-12-22):** 6 runs working at once (raised from 2 in v9); jobs run to their result without approval steps (2026-12-25); results are committed locally on the ADE branch with Conventional Commits names and never pushed (pushing is the user's decision); only local users of this machine submit jobs, issues come in as JSON / CSV / Markdown files (no GitHub, no Linear).

## Plan status

| Plan item | Status |
|---|---|
| 0.1 Scheduler (slots, priority, gates release slots) | done; `maxActiveRuns` default raised to 6 (v9) |
| Ordered linked jobs (`dependsOn` / `sequential`, delivery settle, predecessor commit merge) | done |
| Quota fallback to another model | done (see OVERVIEW.md, "Quota fallback") |
| 0.2 Phase checkpoints / resume after restart | done (an unfinished split starts over; the flows resume one by one) |
| 0.3 Durable gates (re-open, early decisions) | done |
| 0.4 Engine bootstrap without the app | done (hooks + RPC); confirmed live 12-22 (first hook/RPC after restart) |
| 0.5 Per-run files, debounced writes, archive | done |
| 1 Job model + Queue view + agent tool + inbox folder + RPC | done |
| 1 Job templates (per-project presets) | done (4 built-in + user templates, global or per project) |
| 1 Job files (JSON / CSV / Markdown, many jobs per file) | done: inbox folder, Import box, `ade.jobs.import`, `ade_import_jobs`. GitHub/Linear polling removed (12-22, owner decision) |
| 2 Gate policies | replaced: every job accepts a green result and asks otherwise (v14) |
| 2 Circuit breaker, provider backoff | done |
| 2 Stalled-turn watchdog | existing: 10 min turn timeout × 3 attempts |
| 2 Worktree retention sweep | done (off by default) |
| 2 Local commit, Conventional Commits naming | done; ADE never pushes; push/PR removed (owner decision) |
| 2 Cross-run file-conflict warning | done (question + forum post, no auto-approval). No automatic rebase. |
| 3 Queue view, sidebar queue card, intake line in run details | done |
| 3 Daily digest | done |
| 3 Throughput charts | not done: the Queue view shows counts only |
| Live-app verification | see `continuous-mode-verification.md` |

## Known limits

- A restart while the job is being cut into flows starts that step over.
- Agents that were mid-turn when the plugin stopped keep running in the daemon. ADE does not adopt their result; it stops them and repeats the step.
- Archiving a worktree can drop uncommitted changes. Keep `autoArchiveWorktreesDays` at 0 unless results are committed or merged by then.
- Bootstrap relies on the `paseo` object from hook contexts staying usable after the hook returns. The docs call it the "existing SDK connected to this daemon", and the engine already reused the RPC one this way. Confirm it live (checklist item 2).
