ADE Autonomous Debate turns a requirement into tested code across Paseo workspaces: it cuts the job into small flows, debates each one, agrees a contract, codes it and tests it.

## How it works

1. Documentation scan: reads markdown and config files from each selected workspace (prioritizing the primary workspace and always scanning `AGENTS.md`/`CLAUDE.md` rulebooks) and the knowledge paths of the settings, the project and the job.
2. Analysis and split: a Proposer compares the documents with the code and cuts the job into **flows**, one small question each, with files, dependencies and the project's test commands. It also rates how hard each flow is and how many can run side by side. A Critic checks the split once. A shared `SpecDocument` goes with it.
3. Nobody approves the list. A business question only you can answer waits at its flow; the other flows go on.
4. Flows run side by side, as many as the split says (`1–16`):
   - **Debate** of the one question, 2 rounds, or 4 to 6 for a hard flow, ending in a **contract**: inputs, outputs, errors, rules, files, and a test per rule. With AnTT on, the rules are proved before the contract is locked.
   - **Code** in one shared worktree. A flow locks its files until its contract tests and the Critic's test review have passed; a flow that needs the same file waits.
   - **Deslop per flow** (quality gate on): before a flow's contract tests run, deslop checks the flow's files. Only new findings of this flow count; they go back to its coder at once, up to twice (`MAX_DESLOP_FIXES`), then to its debate.
   - **Contract tests**, run by ADE for 2 or 3 coded flows together. A flow that passes goes through a **test review**: the Critic reads the real test code against its contract, and a weak test is fixed up to twice (`MAX_TEST_FIXES`), then the flow goes back to its debate if it stays weak. When it goes back for weak tests of the same rules a second time (`MAX_SAME_WEAK`), ADE asks you. A failed flow goes back to its own debate with its code put aside; the others go on. After 3 identical failures in a row (`MAX_SAME_FAILURES`) or 8 returns (`MAX_RETURNS`) it asks you.
5. Final tests, once every flow passed: unit, end-to-end and the enabled quality gates (deslop checks the whole job again), plus integration tests when the job was created with them. Each failure, quoted with one line of its log as **evidence**, goes back to the flow that caused it; a failure without evidence goes to the open list.
   - **Early unit tests** (an approved exception to "tests once at the end"): every 5 passed flows (`EARLY_UNIT_FLOWS`), the unit steps run early in a temporary tree of the passed commits, one for each repository the code is in, submodules included. They never make the job green; integration and end-to-end tests run only at the end, and the final tests still run in full.
6. Result: ADE accepts it when everything passed, commits it on a local branch and reports the branch and commit. Otherwise it asks you: accept, change or cancel. Worktrees remain for inspection and are archived with **Archive ADE Worktrees**.

What ADE decides per job, and what is fixed: `docs/job-flows.md`, "ADE tự quyết định gì".

**After each job ADE improves itself**: it measures the job, a read-only agent looks for what made it slow or wrong, lessons go into the prompts of the next jobs of every project and leave again when they do not help, and a weakness two jobs show starts a job on ADE's own code. That job ends as a local branch; merging it is yours. Switch: `autoImprove`.

Details: `docs/job-flows.md`.

## Continuous Mode (work queue & intake)

ADE runs continuously: hand it work at any time and each job runs its own full ADE flow (own worktree and forum). Details: `docs/continuous-mode.md`.

- **Queue & scheduler**: at most `maxActiveRuns` (`1–8`, default `6`) runs work at once — this is the queue's "hàng chạy" (`x/y đang chạy`), counting runs, not the flows inside a run; others show **Queued #n**. Order: runs that already started, then priority (`0–9`, higher first), then queue time. Runs that wait for you give their slot back. **Pause / Resume queue** in the Queue view; `pauseQueueAfterFailures` consecutive failures pause it automatically (circuit breaker + notification).
- **Machine guard**: agent turns and checks wait while the host is short of memory (`docs/machine-guard.md`).
- **Intake**: **Queue view → Quick add** (project, priority, commit type, `dependsOn`) and **Import job file** (paste or give the path of a JSON / CSV / Markdown job list, optional `sequential` chaining); the **`ade_submit_job`** (`dependsOn`) / **`ade_import_jobs`** (`sequential`) / **`ade_job_status`** agent tools on every interactive Paseo agent (`submitToolScope`; ADE's own agents excluded); job files (`.json`, `.csv`, `.md`, many jobs per file) in **`<project>/.ade/inbox/`** (polled every `inboxPollSeconds`; moved to `processed/` with a `.result.json`, or to `failed/` with the reasons — one bad row rejects the file); RPCs **`ade.jobs.submit`** (`dedupeKey` avoids double-queuing, `dependsOn`) and **`ade.jobs.import`** (`sequential`). Fields: `title`, `goal`/`description`, `type`, `priority`, `template`, `project`, `by`, `id`, `dependsOn` (format: `docs/continuous-mode.md`, "Job files"). ADE does not poll GitHub or Linear. A queued job's worktree is created when it starts.
- **Ordered linked jobs** (`dependsOn`): jobs that must run strictly one after another even when run slots are free. A dependent stays queued (holding no slot, shown as **Chờ: \<title\>**) until every predecessor is `completed` **and** its delivery is settled (`deliverySettledAt`; `settleDelivery` recovers a crash before stamping). A `failed`/`canceled`/missing predecessor cancels the dependent — breaker-neutral, and the cancel cascades to its own dependents. On start, the dependent's worktree (branched from the project root) merges each predecessor's delivered commit (`git merge --no-edit <sha>`); a missing commit or conflict aborts the merge with a warning and the run continues from the project HEAD. Unknown, ambiguous or cyclic references reject the whole submission/file (inbox files go to `failed/`). Details: `docs/continuous-mode.md`, "Ordered linked jobs".
- **No approval steps**: every job, also one from an agent or a file, runs to its result and asks only what it cannot decide. Green = every flow passed, the final tests passed, every formal property proved, and every enabled quality gate passed.
- **Restart-safe**: a daemon or plugin restart no longer fails or cancels runs. Unfinished runs resume from their phase: an unfinished split starts over; an open question about the result is asked again and accepts an answer sent before that; passed flows are kept and the others repeat their current step in the same worktree (`maxResumeAttempts`, default `3`). The engine starts from the first RPC or agent hook, so no app needs to be open.
- **Retention**: `autoArchiveWorktreesDays` (`0` = off) archives ADE-created worktrees of finished runs hourly.
- **Job templates**: built-in `Quick fix`, `Feature`, `Chore`, `Formal proof` plus user templates (global or per project), with preset priority, standing instructions, docs and models. Usable from Quick add, the agent tool, inbox `template:` and `ade.jobs.submit`.
- **Local commit**: completed runs always end as a local commit on a branch named `{project}/{type}/{task-name}` (e.g. `tci-pe/fix/login-crash`), and the result gives you the push command to copy. The commit has a Conventional Commits subject (`feat:`, `fix:`, `chore:`, `docs:`, `refactor:`, `test:`, …; type from the job, its template, a `type:` title prefix, or guessed). Submodules with a part of the result get their branch, commit and push command too. **ADE never pushes**; pushing and merging are up to you.
- **Conflicts & digest**: when another ADE run on the project changed the same files, ADE lists them and asks you instead of accepting the result; `dailyDigestHour` sends one summary notification per day.

## The screens & per-project configuration

The ADE screen is one list, the same on a phone: jobs that need an answer, running jobs with a block per flow, waiting jobs in the order they start, and finished ones with their branch. A question is answered in the list; a job opens to its flows, talk, request and log. The button "ADE" in the sidebar opens it, it opens by itself when Paseo starts, and every workspace has it as a tab. Details: `docs/ui.md`; queue and project config: `docs/phase2-kanban.md`.

- **"Việc mới"** needs only a goal and a project; the path of a job file is imported instead. Three priority levels for people (2, 5, 8), `0–9` for agents and job files.
- **Waiting jobs** can be dragged into another order, edited and canceled.
- **Safe editing**: `ade.runs.update` accepts `title`/`goal`/`priority` only while `isUnstartedQueuedRun` holds (fresh `queued`, no slot, no started/interrupted/gate/debate/execution residue); resumed queued runs reject edits. Priority changes call `scheduler.reprioritize`.
- **Per-project config** (`~/.paseo/ade-project-prefs.json`, keyed by `projectId` with `rootPath` fallback): knowledge paths and per-role models (`{ providerId, provider, model }`, `"auto"`, or legacy ids → `providerModel` on `paseo.agents.create`). Other groups in records of older versions are dropped. `ade.projects.prefs.save` is a strict partial merge (absent fields preserved, `null` clears a role), written atomically through a per-file queue.
- **Precedence** in `prepareJob`: models resolve job > template > project > global > `auto`; `knowledgePaths` are a deduplicated union (global, project, template, job).
- **Memory** (`server/memory-provision.ts`, `server/memory-registry.ts`, `server/memory.ts`) is always on. Before a job reads anything, ADE gives the project what it misses: an entry in the project table (`mem register`) and a code graph (`graphify update`, kept out of Git). A failure is logged and never stops the job. Once the code of a finished job is in the project's checkout, `graphify update` reads the files that changed (`server/engine/graph-refresh.ts`). ADE only **reads** Hindsight; long-term memories are written by `mem promote` after the user approves them. The per-project bank is looked up from the Paseo **project root** (never a worktree name) in the host's project table `~/.config/mem/projects.json` (`server/bank-table.ts`) — the same bank the interactive session uses. When the entry cannot be made, the job runs without Hindsight; a host without the table falls back to the directory slug. The shared `hindsightUrl` bank is used only when the project root is unknown; there projects are isolated by `project:<projectId>` tags. An empty bank gets a mission through `update_bank`; `delete_bank`/`clear_memories` are never called. Recall goes to the brief as short text lines (content, date, type) with a stale-memory warning — never raw JSON — and every recall failure logs a short reason. Graphify defaults to `http://localhost:8889/mcp` over Streamable HTTP (a custom `/sse` URL still selects SSE; the legacy `/sse` default migrates to `/mcp` on settings read) and reports honest `ready`/`missing`/`unavailable` status + hint; agents get a `project_path` hint translated from the project root into the path the containerized Graphify server knows via `graphifyPathMappings`, with a caveat that the graph reflects the project's base branch, not the worktree. Probe results persist separately in `~/.paseo/ade-project-memory-status.json`; the panel's **Kiểm tra lại** button runs `ade.projects.memory.ensure`.
- **24/7 wake**: a Paseo recurring schedule runs a minimal cheap agent whose prompt calls `ade_job_status` once and exits — the agent hooks bootstrap the engine, resume unfinished runs, and claim waiting jobs with no app open. `ade.loop.ping` stays a UI/scripts liveness probe only.
- **Cải tiến ADE**: the numbers of the last jobs next to those before, the lessons in use with **Gỡ**, the changes of ADE's own code, and what was read.
- **Cấu hình dự án**: a short code, documents, a model per role, and the memory status with **Kiểm tra lại**.

## Quota fallback (provider/model out of quota)

When a provider or model runs out of quota or tokens, ADE retries the turn on a different model instead of failing the run (`quotaFallbackEnabled`, default on; applies to every agent role).

- **Detection is split by outcome**: an *errored* turn matches a broad quota/rate-limit pattern list (`quota reached/exceeded`, `insufficient_quota`, `usage limit`, `rate limit`, `429`, `too many requests`, `out of tokens/credits`, …). A *completed* turn only counts as quota exhaustion when its text is at most 600 chars, contains no ADE markup (`<ade_`), and its **first non-empty line** is a strict provider quota message ("quota reached", "you've hit your limit", "insufficient_quota", "out of tokens/credits"). Context-window overflow ("context length", "prompt is too long") is never treated as quota and fails the turn as before.
- **In-memory cooldown**: the exhausted `provider/model` is parked until the provider's stated reset time (+30 s) or `quotaCooldownMinutes` (default 30, `1–240`) when none is given. The table lives only in memory — a restart forgets it.
- **Model pick**: the turn moves to the best-scoring other model for the same role, preferring providers other than the current model's and the counterpart role's; reusing the counterpart's provider is allowed as a last resort and noted. The swap recreates the agent in the same workspace with the same labels/MCP extras and role mode, prepends a handoff block (goal/spec/task context, the previous agent's last summary; executors are told partial edits may exist and to check `git status`/`git diff` first), persists the new agent id and `run.roleOverrides[role]`, and posts one forum status plus one warn log.
- **Bounded**: at most `maxModelFallbacks` swaps per turn (`0–5`, default 3). With no swap left, ADE waits for the earliest quota reset only when it is 10 minutes away or less; otherwise the turn fails clearly ("All models for \<role\> are out of quota").

## Formal Verification (AnTT model proofs)

Optional (`verificationMode: antt`, off by default; per run via the **Formal Proofs** chip). Proofs are about a small model of the design written in [AnTT](https://github.com/anthropics/rattle/tree/main/antt), not about the code; the code is tied to the model by review and tests. Setup and details: `docs/formal-verification.md`.

- **In the contract**: the debate of a flow also agrees on `formalProperties` (`FP-*`: statement, theorem name, optional signature, requirement ids, code refs), or says why there is nothing to prove. Nobody codes the flow before they are proved.
- **Prover ⇄ proof gate**: a prover agent writes the model in `<worktree>/<formalDir>/flows/<flow>` using the `ade_antt_check` tool. After every turn the ADE server runs `antt report src --declared` (no holes) with a per-run cache, restores `antt-project.json`, refuses unapproved axioms, checks every approved theorem exists with its approved signature, and locks each proved statement (`antt type`, sha256). Refusals become fix turns (`maxProofAttempts`, `1–6`); after the last one the flow goes back to its debate.
- **Tie to the code**: every property needs a contract test. When that test passes, the property counts as `property_tested`.
- **With the final tests**: recheck into an empty cache, `antt-core --show` (proved kernel) per theorem, `antt print --standalone`, and a traceability table Requirement → Property → Theorem → Proof → Kernel → Conformance in the result and the run's **Formal verification** card.
- **Guards**: only the prover of a flow edits its model; nobody edits `antt-project.json`; per-run AnTT caches are never shared and are deleted with the run.
- **ADE's own model** (`proofs/`): ADE's scheduler, acceptance of results, circuit breaker and commit types are modeled and proved in AnTT (slot bound, waiting order, a tight wait bound, a result is accepted without a person only when green, green ⇒ proved and tested, a commit requires green gates or a person's approval). `npm test` re-checks the proofs, re-checks the headline theorems with `antt-core`, and compares the model with the real `RunScheduler` on random traces whenever AnTT is available. See `proofs/README.md`.

## Quality Gates (deslop, e2e)

Optional output-testing gates (`ade-config` v9, all off by default; with every gate off a run behaves exactly as before). Details: `docs/quality-gates.md`.

- **deslop** (`qualityGates.deslop`): runs `deslop-please` in the worktree and each submodule against a baseline taken after the setup, before anybody codes. Only new findings in files the job changed count. Each flow is checked before it passes, and the whole job again at the end.
- **e2e** (`qualityGates.e2e`): one argv command (no shell, `isSafeGateArgv`-checked) in the worktree; from settings or per-project `.ade/e2e.json` when `commandSource` is `manifest`.
- **When**: with the final tests. A failure goes back to the flow that caused it, like a failed test.
- **Green & delivery**: `isRunGreen` also requires `gatesOk`. A failed gate makes ADE ask you, and `deliver()` commits such a run only when a *person* accepted the result.
- **Setup agent**: an installer agent (asking mode only) finds/installs the gate tools and reports paths; ADE verifies each path (inside `setupAllowedRoots`, passing its own probe) and writes settings only after you confirm (`ade.gates.setup.apply`) or with `setupAutoApply`. Risky installer commands that cannot be proven safe surface as `needs_bypass`: Paseo's normal prompt plus a notification and an audit entry, denied after `setupPermissionTimeoutMinutes`.

## Forum Mode

Each run is displayed as a forum (**Forum** tab in run details) so you can follow and answer while it works:

- **Threads**: `Debate & specification` (how the job is cut), one thread per flow (debate, proof, code, and questions for you), and `Run coordination` (system posts).
- **Live posts**: every agent turn appears as a post while it is running (`đang soạn…`) and is completed with a summary, verdict (`PROPOSAL`, `CONCERNS`, `CONSENSUS`, `ERROR`) and full body.
- **Questions**: a flow that needs you posts its question in its thread, sends a notification and shows up under **Cần bạn**. Your reply continues that flow; the others never stop.
- **Human replies (`ade.forum.post`)**: on active runs you can reply in any thread; replies are injected exactly once into the next turn of that thread . Terminal runs reject replies.
- **Limits**: up to `400` posts per run (oldest non-opening posts are dropped first) and `12,000` characters per post body. Runs created before Forum Mode load with an empty forum; the legacy **Debate**/**Execution** tabs remain available.

## Workspace Roles & Primary Selection

- **Target roles (`full` vs `docs_only`)**: Each selected workspace can be marked `full` (execution-eligible) or `docs_only` (read-only documentation context). `docs_only` targets are scanned for docs and readable via `ade_read_doc`, but never receive execution tasks (a flow that names one is sent back to the Proposer) and are excluded from auto-approved mutation roots. At least one `full` target is required.
- **Primary workspace (`primaryWorkspaceId`)**: One `full` workspace is designated as the primary lead (`debateWorkspaceId`) for the debate loop and documentation priority. Deselecting or demoting the primary workspace automatically reassigns `primaryWorkspaceId` to the first remaining `full` target.

## Scoped Autonomous Permissions

- **Role launch modes**: read-only roles (`proposer`, `critic`, `reviewer`) prefer `plan` mode (falling back to an `isUnattended` provider mode), while `executor` prefers an `isUnattended` mode (falling back to edit/auto modes such as `accept-edits`, `auto`, `build`, `auto_edit`, or `smart`).
- **Permission guard & scoped auto-approval (`agent.permission.before`)**:
  - Destructive shell commands (recursive+forced `rm`, `git push --force`/`-f`, `git reset --hard`, `git clean -fd`, `mkfs`, `dd if=`) are denied and logged. The exception is cleanup (`server/engine/cleanup-guard.ts`): caches, build output and documents inside a worktree made for the job, and the whole worktree of a completed job whose work is committed. A command that cannot be read with certainty (variables, globs, pipes) stays denied. Paseo shows ADE only what an agent asks permission for; an executor in its unattended mode asks for little, so the same rule is also in its instructions.
  - ADE auto-approves **only** non-destructive `kind === "tool"` requests whose paths (for file-mutating tools) or explicit shell `cwd` stay within the agent `cwd`, `full` target roots, or assigned task `executionCwd`s. Non-tool requests and out-of-scope paths require manual approval.

## Knowledge Paths Semantics

- Global `knowledgePaths` configured in plugin settings and per-run `knowledgePaths` configured on a run are combined as a deduplicated union (`mergeUniqueStrings(settings.knowledgePaths, run.knowledgePaths)`) during doc preview (`ade.docs.scan`), run execution, and `ade_read_doc` root authorization, while each run persists its own `run.knowledgePaths` inputs.
- Office files (`.docx`, `.xlsx`, `.pptx` and their macro variants) in knowledge paths, and any given to `ade_read_doc`, are read with `officecli view <file> text` (`server/office-reader.ts`; `ADE_OFFICECLI_COMMAND` names another binary). There is no other reader: when OfficeCLI is missing or refuses the file, the document carries its error. The workspace scan does not pick up Office files by itself; agents read those with `officecli`, as their instructions require.

## Edit & Rerun Lineage

- **Terminal-only editing**: Only `completed`, `failed`, or `canceled` runs expose **Edit Run**. Active and gate-waiting runs (`queued`, `reading_docs`, `debating`, `executing`, `awaiting_final_approval`) cannot be edited.
- **Save changes (`ade.runs.update`)**: Patches stored title, goal, targets/roles, `primaryWorkspaceId`, `knowledgePaths`, `spec` (empty markdown stays `null`), and run config without starting agents, and stamps `inputsUpdatedAt` (displayed as **Inputs edited after run finished** in run details).
- **Save & rerun (`ade.runs.create`)**: Leaves the original run and its history unchanged and launches a new linked run with `sourceRunId` and any non-empty `specSeed`.
- **Lineage navigation**: Run details render `sourceRunId` as a clickable link to the source run; runs past the live history limit (`MAX_STORED_RUNS = 200`) are read from the archive, and the link degrades gracefully if the source run was deleted.

## Setup & Complete Settings

Requires Paseo 0.21.5 or newer and at least one enabled provider with a selectable model on the host daemon. Configure defaults under **Settings > Plugins > ADE Autonomous Debate** (`ade-config` schema v14, with automatic migration and full reset including uncontrolled inputs):

- **Not in the settings**: debate rounds, returns, agents side by side, approvals, worktrees, permissions, document limits and delivery are fixed or decided per job (`docs/job-flows.md`).
- **Default Role Providers**: `proposerProvider`, `criticProvider`, `executorProvider`, `reviewerProvider`.
- **Memory & Knowledge Graph**: `hindsightUrl`, `graphifyUrl` (default `http://localhost:8889/mcp`, Streamable HTTP; a custom `/sse` URL keeps SSE), `graphifyPathMappings` (host→Graphify-server path map for the `project_path` hint).
- **Central Knowledge Paths**: `knowledgePaths`.
- **Continuous Mode** (`ade-config` v6–v10): `maxActiveRuns` (`1–8`; v9 raised the default `2`→`6` — a stored `2` cannot be told from the old default, so it migrates too), `pauseQueueAfterFailures`, `maxResumeAttempts`, `submitToolScope`, `inboxFolderEnabled`, `inboxPollSeconds`, `inboxProjectRoots`, `autoArchiveWorktreesDays`, `dailyDigestHour`.
- **Quota fallback** (`ade-config` v9): `quotaFallbackEnabled` (on), `maxModelFallbacks` (`0–5`, 3), `quotaCooldownMinutes` (`1–240`, 30).
- **Formal Verification (AnTT)** (`ade-config` v5): `verificationMode` (`off` / `antt`), `maxProofAttempts` (`1–6`), `anttCheckTimeoutSeconds` (`30–3600`), `finalKernelRecheck`, `anttBinaryPath`, `anttCoreBinaryPath`, `anttLibPath`, `anttSkillPath`, `formalDir`, `allowedAxioms`, `allowedNativeExtensions`.
- **Quality Gates** (`ade-config` v9): `qualityGates.deslop` (`enabled`, `binaryPath`, `lang`, `ignoreLints`, `timeoutSeconds`), `qualityGates.e2e` (`enabled`, `command`, `commandSource` `settings`/`manifest`, `timeoutSeconds`), `setupAllowedRoots`, `setupPermissionTimeoutMinutes`, `setupAutoApply`. All off by default.

## Capabilities, data, and limits

- Reads files inside selected target workspaces and configured knowledge paths.
- Sends documentation excerpts and task prompts to the selected AI providers running on the daemon.
- Persists up to `200` live runs (`MAX_STORED_RUNS = 200`, older finished runs move to `ade-runs/archive/`) and logs locally under the Paseo daemon home directory in `ade-runs/` (one file per run, plus `_queue.json`; a legacy `ade-runs.json` is migrated once), plus per-workspace profiles.
- Runs `git add` / `git commit` in ADE-created worktrees on `ade/*` branches on the server, outside Paseo permission prompts. Never runs `git push` and calls no external tracker.
- With Continuous Mode: reads `<project>/.ade/inbox/` of every registered Paseo project (and `inboxProjectRoots`), moves picked-up files to `processed/` / `failed/`, and writes `.result.json` next to processed files. `ade.jobs.import` / `ade_import_jobs` read a job file at the given path on the host (up to 500 KB, 200 jobs). Attaches `ade_submit_job` / `ade_import_jobs` / `ade_job_status` to interactive agents unless `submitToolScope` is `off`.
- Registers an `agent.open.before` hook for ADE-labeled agents (attaching the `ade_read_doc` tool and role prompt) and an `agent.permission.before` guard/scoped-approver, plus `agent.create.after` / `agent.turn.after` / `workspace.create.after` hooks used only to start the ADE engine after a restart.
- With formal verification on: runs the configured `antt`/`antt-core` binaries on the model folder (per-run cache under the Paseo home in `ade-antt-cache/`). Registers the `ade_antt_check` agent tool and blocks edits to the locked model by non-prover agents.
- Runs the project's build and test commands on the server, outside Paseo permission prompts (argv, no shell, in the worktree, with a timeout and a denylist of dangerous programs). The Proposer names them; the run shows them.
- With quality gates on: runs `deslop-please` per flow before it passes and with the final tests, and the configured e2e argv (no shell, `isSafeGateArgv`-checked, per-cwd serialized, timeouts) with the final tests, caches deslop baselines under `$PASEO_HOME/ade-gate-cache/<runId>/`, and can launch a gate-tools installer agent that reports paths ADE verifies before writing `ade-config`. See `docs/quality-gates.md`.
- Uses `hindsight` long-term memory (read-only: recalled into the debate as short text) and the `graphify` knowledge graph. For a project without them it runs `mem register` and `graphify update` on the host, which write to `~/.config/mem/projects.json`, `<project>/graphify-out/` and `.git/info/exclude`. Probe status is kept in `ade-project-memory-status.json`.
- Persists per-project configuration in `~/.paseo/ade-project-prefs.json` (partial-update saves, atomic writes) for the project config panel.
