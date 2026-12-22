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

- **Scheduler** (`server/scheduler.ts`): at most `maxActiveRuns` runs hold a slot. Order: runs that already started (returning from a gate or resumed after a restart), then priority (0–9, higher first), then queue time. A paused queue starts no fresh run; started runs keep going. A run waiting at a gate holds no slot.
- **Resumable lifecycle** (`executeRunLifecycle(runId, signal, resumeFrom)`): phases `start | plan_gate | execute | final_gate`, derived from persisted state by `resumePointFor`.
  - `start`: the plan phase is restarted cleanly. Debate turns are cheap; running posts are marked failed.
  - `plan_gate` / `final_gate`: the persisted gate is re-opened with its original deadline. A deadline that passed while ADE was down fires after 1 s. A decision sent before the gate is back is kept (`earlyDecisions`) and applied when it re-opens. Revising a resumed plan gives the new proposer its previous proposal.
  - `execute`: completed tasks stay completed and their outputs feed dependents. The other tasks run again in their existing workspace, using their existing executor agent when Paseo still has it, with a "resumed after a restart" note.
  - Gate decisions are persisted (`decidedGate`) until the run acts on them. An approval given while the run waits for a slot survives a restart and is applied, not asked again. Approving the final gate needs no slot.
  - An interrupted revision is persisted (`activeRevision`). A final-gate revision re-runs every task with the note. A plan revision is handed to the restarted debate as a human forum reply.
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
| Queue view → Quick add | ADE screen → Queue card | picked from Paseo projects | priority, gate policy |
| Agent tool `ade_submit_job` | ask any Paseo agent "give this to ADE…" | agent's cwd (or `projectPath`) | `ade_job_status` reports progress; ADE's own agents never get these tools (`submitToolScope`) |
| Inbox folder | `<project>/.ade/inbox/*.md` | the project root (or `project:` sub-path) | polled every `inboxPollSeconds`. The job is written to disk before its file moves to `processed/` (with `<file>.result.json` on finish). Rejected files go to `failed/` with the reason appended. Add `.ade/` to `.gitignore` |
| RPC `ade.jobs.submit` | other plugins / tooling | `projectId` or `projectPath` | `dedupeKey` returns the existing unfinished run instead of queuing twice |
| GitHub issues | label an issue (`githubIssueLabel`, off by default) | each Paseo git project, via `gh issue list` in its root | read-only, uses your gh login; each issue queued once |
| Linear issues | label an issue (`linearApiKey` + `linearLabel`) | team key → project (`linearTeamProjects`, `ENG=/path`) | read-only GraphQL; each issue queued once |
| Recurring | a Paseo schedule whose agent calls `ade_submit_job` | — | no separate scheduler in ADE |

On GitHub and Linear issues, labels `ade:p0`…`ade:p9` set the priority and `ade:manual` / `ade:review_plan` / `ade:auto_if_green` / `ade:full_auto` set the gate policy. Seen issue keys are kept in `_queue.json`, last 1000.

## Job templates

Templates are presets for a job: gate policy, priority, debate/review depth (`configOverrides`), standing instructions appended to the goal, and extra docs/URLs. Every intake channel accepts one: `template` in the agent tool, `template:` in inbox frontmatter, the chip row in Quick add, and `template` in the RPC. Explicit job settings override the template's.

Four templates are built in:

| Template | Gate policy | Config |
|---|---|---|
| Quick fix | `auto_if_green` | 1 debate round, 1 review |
| Feature | `review_plan` | 3 rounds, 2 reviews |
| Chore | `full_auto` | priority 3 |
| Formal proof | `manual` | AnTT verification on |

User templates live in `~/.paseo/ade-job-templates.json`, either global or limited to one project. Save one from Quick add; long-press a chip to delete it. RPCs: `ade.templates.list/save/delete`.

## Delivery, conflicts, digest

- **Delivery** (`deliveryMode`):
  - `branch` (default): changes stay on the ADE branch.
  - `commit`: commits them on that branch.
  - `pull_request`: also runs `git push -u origin <branch>` and `gh pr create`.

  Delivery runs only on ADE-created worktrees whose branch starts with `ade/`, never on your own checkout. Results are kept in `run.delivery` and shown in run details, the inbox `result.json`, and a notification. Commands run on the server via `execFile`, outside Paseo permission prompts.
- **File conflicts**: at the final gate ADE compares the run's changed files with other ADE runs on the same project. Compared runs are unfinished, or completed within 7 days, and not failed or canceled. Overlaps are listed in the gate summary and in a `Run coordination` forum post. With `blockAutoApproveOnConflicts` (on), a green run still waits for you.
- **Daily digest** (`dailyDigestHour`, default 18, `-1` = off): one notification per local day covering the last 24 h: completed, failed, working, queued, and waiting for you.

Inbox file format:

```markdown
---
title: Fix flaky login test
priority: 7            # 0–9, higher starts sooner (default 5)
gate: review_plan      # manual | review_plan | auto_if_green | full_auto
project: packages/web  # optional, path inside the project
by: alice
urls: https://example.com/issue/12
---
The login e2e test fails 1 in 5 runs on CI…
```

Queued jobs get their worktree workspace only when they get a slot. The branch then starts from the base as it is at that moment, and a waiting job holds no worktree.

## Gate policies

| Policy | Plan gate | Final gate |
|---|---|---|
| `manual` | waits for you, no timeout | waits for you, no timeout |
| `review_plan` (default for jobs) | waits for you, no timeout | auto-approved when green, otherwise waits |
| `auto_if_green` | none | auto-approved when green, otherwise waits |
| `full_auto` | none | none |

"Green" (`isRunGreen`): every task completed, every code task's last review `APPROVED` (when reviews are on), and every formal property proved. Runs created from the New Run form keep the existing timeout behaviour.

## Settings (`ade-config` v7)

- **v6:** `maxActiveRuns` (1–8, 2), `pauseQueueAfterFailures` (0–20, 3), `maxResumeAttempts` (0–10, 3), `intakeDefaultGatePolicy` (`review_plan`), `submitToolScope` (`all_agents` / `off`), `inboxFolderEnabled` (on), `inboxProjectRoots`, `inboxPollSeconds` (10–3600, 30), `autoArchiveWorktreesDays` (0–365, 0 = off).
- **v7:** `deliveryMode` (`branch` / `commit` / `pull_request`), `blockAutoApproveOnConflicts` (on), `dailyDigestHour` (-1–23, 18), `githubIssueLabel` (empty = off), `linearApiKey` (empty = off), `linearLabel` (`ade`), `linearTeamProjects`, `externalPollSeconds` (60–86400, 300).

**Product defaults (confirmed by the owner, 2026-12-22):** 2 runs working at once; queued jobs use `review_plan`; results stay on the ADE branch (`deliveryMode` = `branch`); only local users of this machine submit jobs (no remote intake endpoint).

## Plan status

| Plan item | Status |
|---|---|
| 0.1 Scheduler (slots, priority, gates release slots) | done |
| 0.2 Phase checkpoints / resume after restart | done (debate restarts from round 1; execution resumes per task) |
| 0.3 Durable gates (re-open, deadlines, early decisions) | done |
| 0.4 Engine bootstrap without the app | done (hooks + RPC); confirmed live 12-22 (first hook/RPC after restart) |
| 0.5 Per-run files, debounced writes, archive | done |
| 1 Job model + Queue view + agent tool + inbox folder + RPC | done |
| 1 Job templates (per-project presets) | done (4 built-in + user templates, global or per project) |
| 1 External trackers (GitHub issues, Linear) | done: read-only polling, off by default (gh CLI / Linear API key) |
| 2 Gate policies incl. auto-approve when green | done |
| 2 Circuit breaker, provider backoff | done |
| 2 Stalled-turn watchdog | existing: 10 min turn timeout × 3 attempts |
| 2 Worktree retention sweep | done (off by default) |
| 2 Auto commit / push / PR | done, opt-in (`deliveryMode`, default `branch`) |
| 2 Cross-run file-conflict warning | done (gate summary + forum post + holds auto-approval). No automatic rebase. |
| 3 Queue view, sidebar queue card, intake line in run details | done |
| 3 Daily digest | done |
| 3 Throughput charts | not done: the Queue view shows counts only |
| Live-app verification | PENDING: see `continuous-mode-verification.md` |

## Known limits

- Debate progress is not checkpointed per round. A restart during the debate restarts it from round 1, keeping the history.
- Agents that were mid-turn when the plugin stopped keep running in the daemon. ADE does not adopt their result; it re-runs the task.
- Archiving a worktree can drop uncommitted changes. Keep `autoArchiveWorktreesDays` at 0 unless results are committed or merged by then.
- Bootstrap relies on the `paseo` object from hook contexts staying usable after the hook returns. The docs call it the "existing SDK connected to this daemon", and the engine already reused the RPC one this way. Confirm it live (checklist item 2).
