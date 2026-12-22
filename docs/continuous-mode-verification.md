# Continuous Mode — live-app verification checklist

Automated tests (`tests/continuous.test.ts`) cover the scheduler, resume points, durable gates, intake and the agent tools against a fake Paseo. This checklist covers what only a real Paseo daemon and provider can show. Every item starts as **PENDING**; a person runs it and records PASS / FAIL with evidence.

## Preconditions

- Paseo ≥ 0.21.5; ADE plugin reloaded from the build under test; settings show **Continuous Mode (Queue & Intake)**.
- At least one enabled provider with a selectable model.
- A scratch git project registered in Paseo, with `.ade/` in its `.gitignore`.
- The Paseo home folder located: runs are in `~/.paseo/ade-runs/` (one file per run). Read only.

| # | Item | Steps | Expected | Result |
|---|---|---|---|---|
| 1 | Store migration | Start the new build on a host that has `ade-runs.json` | Old runs listed; `ade-runs/` holds one file per run; `ade-runs.json.migrated` exists | PASS (12-22, isolated daemon, copy of the real `ade-runs.json`): 9 runs → 9 files, `ade-runs.json.migrated` written, all listed |
| 2 | Bootstrap without the app | Restart the daemon with a run waiting at the plan gate; do not open ADE; open any agent chat | Run log shows "Re-opened plan approval gate after restart"; a deadline that passed while ADE was down applies within seconds | PASS: daemon restarted with J4 at the plan gate; nothing happened until an ordinary agent ran, then "Re-opened plan approval gate after restart" (no ADE RPC). With the app open, its sidebar query starts the engine on connect |
| 3 | Approve after restart | Restart the daemon while a run waits at the plan gate; open ADE and approve | Execution starts; no "not waiting for approval" error | PASS: approved J4 and J1 after the restart; no error; they took the next free slots before fresh jobs |
| 4 | Resume execution | Restart the daemon while a two-task run is executing (task 1 done) | Log shows `Resuming after restart at phase "execute"`; only task 2 runs again, in the same worktree; `resumeCount` = 1 | PASS: F8 (2 tasks) restarted while task 2 ran: `Resuming after restart at phase "execute"`, "1 task(s) already finished, 1 to run", `resumeCount` 1, own worktrees kept |
| 5 | Plugin reload ≠ cancel | Disable and re-enable the ADE plugin mid-debate | Run continues (debate restarted from round 1), not Canceled | PASS: J4 disabled/enabled mid-debate → not canceled, debate restarted, `resumeCount` 1. Found and fixed: never-started queued runs were marked interrupted and could take the slot before the started run (recovery now resumes in scheduler order) |
| 6 | Queue limit | `maxActiveRuns` = 1; queue three jobs from Quick add | One works, two show "Queued #1/#2"; they start one after another | PASS: `maxActiveRuns` 1 + 4 jobs → 1 active, 3 waiting, started one after another |
| 7 | Gate frees the slot | Job A (`manual`) reaches the plan gate | Job B starts while A waits; approving A lets it continue once a slot frees | PASS: J4 (review_plan) at the plan gate → J1 started; J4 continued after approval when a slot freed |
| 8 | Priority | While waiting, raise job C to P9 | C moves to #1 and starts next | PASS: J4 raised to P9 while waiting → moved from #4 to #1 and started first |
| 9 | Agent tool | In an ordinary agent chat inside the project: "give ADE this job: add a CONTRIBUTING.md" | Agent calls `ade_submit_job`; reply contains the run id; `ade_job_status` reports it | PASS: ordinary agent called `ade_submit_job` then `ade_job_status`; replied with the run id, "queued, position 3"; run source `agent_tool` |
| 10 | Inbox folder | Write `.ade/inbox/docs.md` (frontmatter `priority: 8`, `gate: review_plan`) | Within the poll interval: a queued run with source "inbox folder"; file in `processed/`; `.result.json` when the run ends | PASS: `docs.md` (priority 8, review_plan) → run "I6 docs usage" source `inbox_folder`, file in `processed/`, `.result.json` with tasks + delivery when done |
| 11 | Inbox rejection | Write a file with `gate: yolo` | File moves to `failed/` with the reason appended; a notification is sent | PASS: `gate: yolo` → `failed/` with "gate must be one of …" appended; an ADE push notification was sent at that moment |
| 12 | Auto-approve when green | `review_plan` job whose reviews pass | Final gate history shows `auto_approved`; "ADE job completed" notification | PASS: J4 (review_plan) gate history `plan approved`, `final auto_approved`; "Final gate auto-approved: all tasks green" |
| 13 | Circuit breaker | `pauseQueueAfterFailures` = 2; disable the provider; queue 3 jobs | After 2 failures the queue pauses with the reason and a notification; job 3 stays queued; Resume queue resets the streak | PASS (failures forced by deleting the project folder): `pauseQueueAfterFailures` 2, 1 slot → B4, B5 failed, queue paused with the reason, B6 stayed queued; Resume reset the streak to 0. With 2 slots a third job may already be running when the breaker trips (expected) |
| 14 | Deferred worktree | Queue a job while the slot is busy | No `[ADE]` workspace exists for it until it starts | PASS: with 4 queued jobs only the running job had an `[ADE]` workspace |
| 16 | Template | Quick add with template "Quick fix" | Run log/intake line shows the template; 1 debate round; gate policy auto_if_green | PASS: "Quick fix" → intake `templateId` builtin-quick-fix, 1 debate round, auto_if_green; the queued log line now also names the template |
| 17 | Conflict hold | Two `auto_if_green` jobs on the same project editing the same file | The second final gate waits and lists the first run under "Possible conflicts" | PASS: J3 and V9 (auto_if_green, math.js) final gates held, listing J2/J3 under "Possible conflicts". Found and fixed: the first letter of file names was cut ("ath.js") |
| 18 | Delivery commit | `deliveryMode` = commit; complete a job | The ADE branch has a new commit "ADE: <title>"; run details show "committed" | PASS: commits "ADE: J2 subtract" etc. on the ADE branches; run details show branch + commit. Found and fixed: a worktree without changes on a branch with no upstream was reported as delivered (and would be pushed in PR mode); branch names had a stray dash (`ade/-60gv6-…`) |
| 19 | Local Conventional commit | default `deliveryMode` (commit); complete a job typed `bug` and one with no type | Commits `fix: <title>` and an inferred type on the `ade/*` branch; nothing pushed (no remote touched); run details show "committed locally … not pushed" | PASS: CSV job `type: bug` → commit `339f5d2 "fix: Subtract returns wrong sign"`; job with no type → `37beec2 "docs: Add CHANGELOG"` (inferred). Bodies carry the goal, tasks, `ADE run:` and `Refs: T-1`/`T-2`; log "Not pushed."; the bare remote still had only `main` |
| 20 | Import job file | Queue view → Import: paste a CSV with 2 rows (one `type: bug`), then give a JSON file path; then a CSV with one bad row | Runs queued with source "file import", commit type and priority from the rows; re-import of the same ids queues nothing; the bad file queues nothing and names the row | PASS (through `ade.jobs.import`, the RPC the Import box calls): CSV 2 rows → source `file_import`, T-1 fix/P8, T-2 no type; re-import → 2 deduplicated; JSON by path → `feat` from the `feat:` title prefix, `perf`/P7 from labels; bad CSV → "row 3: priority must be …", nothing queued |
| 21 | Inbox JSON / CSV / Markdown | Drop `jobs.json` (2 jobs), `jobs.csv` and a Markdown file with two `## ` sections into `.ade/inbox/` | One run per job; files in `processed/` (JSON/CSV unchanged, note in `.ade.txt`); `.result.json` lists each job's run | PASS: `jobs.json` (2), `jobs.csv` (`;` delimiter, 1), `todo.md` (two `## `) → 5 runs with types chore/–/test/fix/refactor; JSON still valid in `processed/`, notes in `.ade.txt` (md: appended comment); each `.result.json` listed all its runs after cancel; a CSV with one bad row went to `failed/` naming row 3, nothing queued |
| 22 | Daily digest | Set the digest hour to the current hour | One "ADE daily digest" notification today, none on the next tick | PASS: digest hour = current hour → one ADE notification on the next tick, `lastDigestDate` recorded, none on the following ~15 ticks |
| 15 | UI, compact layout | Open the Queue view on a phone-width window | Back button returns to the run list; panels readable; no horizontal overflow | PASS (12-22, checked by the user in the Paseo app) |

## Isolated daemon smoke check — 2026-12-22

Run against a throwaway daemon (Paseo 0.22.1, `--home /tmp/ade-live-home`, `127.0.0.1:6799`, relay off), not the main daemon. No agents were created; the queue was paused for the whole job test. Afterwards the throwaway home was deleted; `~/.paseo/ade-runs.json` was untouched (no migration ran on real data).

| Check | Result |
|---|---|
| `paseo plugin install <repo dir>` | PASS: status `running`, log "Plugin ready", no errors |
| RPC methods registered | PASS: 24 methods, including `ade.jobs.submit`, `ade.queue.*`, `ade.templates.*`, `ade.runs.cleanup_worktrees` |
| `ade.queue.get` | PASS: `maxActiveRuns` 2; `engineReady` false at the first call, true once bootstrapped (no app connected) |
| `ade.templates.list` | PASS: Quick fix, Feature, Chore, Formal proof |
| `settings.ade-config.read` | PASS: status `ready`, defaults returned |
| Submit to an unregistered path | PASS: clear error "No Paseo project contains … Add the project in Paseo first." |
| Submit while paused (temp project) | PASS: run `queued`, listed in `waitingRunIds`, never started; `ade-runs/<id>.json` written after the debounce |
| Dedupe key | PASS: the second submit with the same `dedupeKey` returned `deduplicated: true` |
| Cancel and delete | PASS: status `canceled`, then `deleted: true`; run file removed |
| Paused flag across `plugin reload` | PASS: `paused: true` with its reason after the reload (`_queue.json`) |

## Live run on an isolated daemon — 2026-12-22

Items 1–14, 16–18 and 22 above (and the new 19–21, in a second session the same day) were run on a second, throwaway daemon (Paseo 0.22.1, `--home /tmp/ade-live-home`, port 6799, relay off) with a scratch git repo, every role on `claude/claude-haiku-5-5`, memory off, 1 debate round. 14 real ADE runs. The main daemon and `~/.paseo` were not touched; the throwaway home was deleted afterwards.

Bugs found by the live run (all fixed, with tests):

1. Read-only debate agents (plan mode) calling `ExitPlanMode` waited forever for a permission nobody answers. ADE now declines plan exits and user questions for its own agents with an instruction to continue in text (`unattendedPermissionReply`).
2. After a restart, queued runs that never started were logged as "interrupted" and could take the free slot before a run that had started (recovery resumed in store order). Recovery now resumes in scheduler order.
3. Conflict lists cut the first letter of file names (`ath.js`): status lines are stored trimmed.
4. Delivery reported a worktree with no changes as delivered when its branch had no upstream (in PR mode it would push an empty branch). It now counts commits no other branch has.
5. ADE branch names had a stray dash (`ade/-60gv6-…`).

Item 15 was checked by the user in the Paseo app (PASS). The original items 19–21 (pull request, GitHub intake, Linear intake) were removed with those features on 12-22 (owner decision: no GitHub, no Linear, ADE commits locally and never pushes) and replaced by the items 19–21 above.
