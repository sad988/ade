ADE Autonomous Debate runs a spec-driven, semi-automatic multi-agent debate and execution workflow across Paseo workspaces.

## How it works

1. Documentation scan: reads markdown and config files from each selected workspace (prioritizing the primary workspace and always scanning `AGENTS.md`/`CLAUDE.md` rulebooks), effective central knowledge paths, and optional HTTP/HTTPS reference URLs.
2. Spec-driven debate loop: launches Proposer and Critic agents (using distinct available providers by default) across configurable rounds (`1–6`) until consensus or Synthesizer consolidation. When `specMode` is `embedded` (default), an optional `specSeed` seeds a draft `SpecDocument`, and consensus/synthesis produces a `ready` specification (`Goal`, `Scope`, `Non-Goals`, `Constraints`, `Architecture Notes`, `Requirement IDs`, `Acceptance Criteria`) capped at `24,000` chars stored (`8,000` chars in prompts). When `specMode` is `off`, legacy plan-only prompts are used and `run.spec` stays `null`.
3. Semi-auto plan gate: notifies you with the agreed plan and specification summary, pausing for approval, task selection, or revision feedback before any files are modified (or applying configured `approvalTimeoutMinutes` / `onPlanTimeout` policy).
4. Auto-scaled parallel execution with per-part review: executes approved tasks in a worker pool that either auto-scales to every task that can run in parallel (`scalingMode: auto`, capped by `maxAutoConcurrency`, `1–16`) or stays fixed (`scalingMode: fixed`, `maxConcurrentTasks`, `1–8`), optionally creating a git worktree per task on git repositories. Tasks may be split into ordered `parts` (`1–6`); the Reviewer critiques each finished part on the run forum while the Executor continues with the next one, then a holistic review over the whole task runs for the configured review cycles (`0–4`). Each Executor and Reviewer receives the specification (when present) and verifies requirement traceability and acceptance criteria.
5. Semi-auto final gate: shows diffs and review results before marking the run complete (or applying `onFinalTimeout` policy). Created ADE worktrees remain intact for inspection and are archived manually via **Archive ADE Worktrees**.

## Continuous Mode (work queue & intake)

ADE runs continuously: hand it work at any time and each job runs its own full ADE flow (own worktree, forum, gates). Details: `docs/continuous-mode.md`.

- **Queue & scheduler**: at most `maxActiveRuns` (`1–8`, default `2`) runs work at once; others show **Queued #n**. Order: runs that already started, then priority (`0–9`, higher first), then queue time. Runs waiting at an approval gate give their slot back. **Pause / Resume queue** in the Queue view; `pauseQueueAfterFailures` consecutive failures pause it automatically (circuit breaker + notification).
- **Intake**: **Queue view → Quick add** (project, priority, gate policy, commit type) and **Import job file** (paste or give the path of a JSON / CSV / Markdown job list); the **`ade_submit_job`** / **`ade_import_jobs`** / **`ade_job_status`** agent tools on every interactive Paseo agent (`submitToolScope`; ADE's own agents excluded); job files (`.json`, `.csv`, `.md`, many jobs per file) in **`<project>/.ade/inbox/`** (polled every `inboxPollSeconds`; moved to `processed/` with a `.result.json`, or to `failed/` with the reasons — one bad row rejects the file); RPCs **`ade.jobs.submit`** (`dedupeKey` avoids double-queuing) and **`ade.jobs.import`**. Fields: `title`, `goal`/`description`, `type`, `priority`, `gate`, `template`, `project`, `by`, `urls`, `id` (format: `docs/continuous-mode.md`, "Job files"). ADE does not poll GitHub or Linear. A queued job's worktree is created when it starts.
- **Gate policies** for jobs (`intakeDefaultGatePolicy`, default `review_plan`): `manual` (both gates, no timeout), `review_plan` (plan gate; final gate auto-approved when green), `auto_if_green` (no plan gate; final auto when green), `full_auto` (no gates). Green = every task completed, every code review `APPROVED`, every formal property proved, and every enabled quality gate passed.
- **Restart-safe**: a daemon or plugin restart no longer fails or cancels runs. Unfinished runs resume from their phase: plan phase restarts; persisted gates re-open with their original deadline and accept decisions sent before they re-open; execution keeps finished tasks and re-runs the others in their workspace (`maxResumeAttempts`, default `3`). The engine starts from the first RPC or agent hook, so no app needs to be open.
- **Retention**: `autoArchiveWorktreesDays` (`0` = off) archives ADE-created worktrees of finished runs hourly.
- **Job templates**: built-in `Quick fix`, `Feature`, `Chore`, `Formal proof` plus user templates (global or per project), with preset gate policy, priority, debate/review depth, standing instructions and docs. Usable from Quick add, the agent tool, inbox `template:` and `ade.jobs.submit`.
- **Local commit** (`deliveryMode`, default `commit`; or `branch` = leave uncommitted): completed runs are committed locally in their ADE-created `ade/*` worktrees with a Conventional Commits subject (`feat:`, `fix:`, `chore:`, `docs:`, `refactor:`, `test:`, …; type from the job, its template, a `type:` title prefix, or guessed). **ADE never pushes**; pushing and merging are up to you.
- **Conflicts & digest**: the final gate lists other ADE runs on the project that changed the same files and, with `blockAutoApproveOnConflicts`, holds auto-approval; `dailyDigestHour` sends one summary notification per day.

## Formal Verification (AnTT model proofs)

Optional (`verificationMode: antt`, off by default; per run via the **Formal Proofs** chip). Proofs are about a small model of the design written in [AnTT](https://github.com/anthropics/rattle/tree/main/antt), not about the code; the code is tied to the model by review and tests. Setup and details: `docs/formal-verification.md`.

- **Debate & plan gate**: Proposer/Critic agree on `formalProperties` (`FP-*`: statement, theorem name, optional signature, requirement ids, code refs). The plan gate lists them; approving locks them (hash). ADE inserts a `formal-model` task that code tasks sharing requirement ids depend on.
- **Prover ⇄ proof gate**: a prover agent writes the model in `<primary>/<formalDir>` using the `ade_antt_check` tool. After every turn the ADE server runs `antt report src --declared` (no holes) with a per-run cache, restores `antt-project.json`, refuses unapproved axioms, checks every approved theorem exists with its approved signature, and locks each proved statement (`antt type`, sha256). Refusals become fix turns (`maxProofAttempts`, `1–6`). Posts appear in the **Formal model & proofs** forum thread (`PROVED` / `PROOF_FAILED`).
- **Conformance**: code tasks get the locked statements and write `<cwd>/<formalDir>/conformance/<taskId>.json`. After reviewer approval ADE raises each property to `reviewed`, `property_tested` (runs `testCommand`) or `differential_tested` (compares implementation output with `antt nf` of the prover's cases) per `conformanceMode`; shortfalls become fix turns.
- **Final gate**: recheck into an empty cache, `antt-core --show` (proved kernel) per theorem, `antt print --standalone`, and a traceability table Requirement → Property → Theorem → Proof → Kernel → Conformance in the gate summary and the run's **Formal verification** card.
- **Guards**: only the prover edits the model folder; nobody edits `antt-project.json`; per-run AnTT caches are never shared and are deleted with the run.
- **ADE's own model** (`proofs/`): ADE's scheduler, gate policy, circuit breaker and commit types are modeled and proved in AnTT (slot bound, waiting order, a tight wait bound, gate fields owned by the policy, the cap for non-UI jobs, green ⇒ reviewed, a commit requires green gates or a person's approval). `npm test` re-checks the proofs, re-checks the headline theorems with `antt-core`, and compares the model with the real `RunScheduler` on random traces whenever AnTT is available. See `proofs/README.md`.

## Quality Gates (deslop, e2e, AnTT spec)

Optional output-testing gates (`ade-config` v9, all off by default; with every gate off a run behaves exactly as before). Details: `docs/quality-gates.md`.

- **deslop** (`qualityGates.deslop`): runs `deslop-please` per task against a baseline captured once per run — a detached worktree of the base commit for worktree tasks, the cwd as-is (with a coordination warning) otherwise. Findings are attributed by `(lint, key)`: `counted` = new debt this run must fix, `inherited` = already owned by a sibling task in the same cwd.
- **e2e** (`qualityGates.e2e`): one argv command (no shell, `isSafeGateArgv`-checked) in the task's execution cwd; from settings or per-project `.ade/e2e.json` when `commandSource` is `manifest`.
- **Gate loop**: after the reviewer's `APPROVED` and conformance, still approved → deslop, then e2e, serialized per cwd. A failure becomes `CHANGES_REQUESTED` → fix turn → re-review; `maxGateAttempts` (`1–6`, default `2`) grants extra cycles for gate-only failures only. Reviews off → each gate runs once, no fix.
- **Green & delivery**: `isRunGreen` now also requires `gatesOk`. Without a final gate, `completed` requires `gatesOk` — a failed gate fails the run. A final-gate timeout with `auto_approve` while a gate failed keeps waiting plus a notification; `deliver()` commits a failed-gate run only when a *person* approved the final gate.
- **AnTT spec gate** (`formalSpecGate`, needs `verificationMode: antt`): a read-only formalizer writes `Spec.antt` statements between consensus and the plan gate; see the Formal Verification section and `docs/formal-verification.md`.
- **Setup agent**: an installer agent (asking mode only) finds/installs the gate tools and reports paths; ADE verifies each path (inside `setupAllowedRoots`, passing its own probe) and writes settings only after you confirm (`ade.gates.setup.apply`) or with `setupAutoApply`. Risky installer commands that cannot be proven safe surface as `needs_bypass`: Paseo's normal prompt plus a notification and an audit entry, denied after `setupPermissionTimeoutMinutes`.

## Forum Mode

Each run is displayed as a forum (**Forum** tab in run details) instead of waiting for whole tasks to finish before anything is discussed:

- **Threads**: `Debate & specification` (Proposer/Critic/Synthesizer turns, critiques reply to the proposal they review), one thread per task (Executor progress posts per part, Reviewer critiques replying to the part they review, fix posts), and `Run coordination` (system posts such as worker-pool scaling).
- **Live posts**: every agent turn appears as a post while it is running (`đang soạn…`) and is completed with a summary, verdict (`PROPOSAL`, `CONCERNS`, `CONSENSUS`, `PLAN_READY`, `APPROVED`, `CHANGES_REQUESTED`, `ERROR`) and full body.
- **Pipelined per-part critique**: the review of part *k* runs concurrently with the Executor working on part *k+1*. The Executor is never more than one part ahead of the Reviewer (part *k+2* waits for the review of part *k*). `CHANGES_REQUESTED` issues are injected into the next part's prompt; issues that arrive after the last part started trigger a dedicated fix turn before the holistic review. With `maxReviewCycles = 0` no review (per-part or holistic) runs. Tasks without `parts` behave as a single part (previous behavior).
- **Human replies (`ade.forum.post`)**: on active runs you can reply in any thread; replies are injected exactly once into the next turn of that thread (next Executor part/fix for task threads, next Proposer turn for the debate thread). Terminal runs reject replies.
- **Limits**: up to `400` posts per run (oldest non-opening posts are dropped first) and `12,000` characters per post body. Runs created before Forum Mode load with an empty forum; the legacy **Debate**/**Execution** tabs remain available.

## Workspace Roles & Primary Selection

- **Target roles (`full` vs `docs_only`)**: Each selected workspace can be marked `full` (execution-eligible) or `docs_only` (read-only documentation context). `docs_only` targets are scanned for docs and readable via `ade_read_doc`, but never receive execution tasks (any task referencing a `docs_only` target is reassigned to the first `full` target with a warning) and are excluded from auto-approved mutation roots. At least one `full` target is required.
- **Primary workspace (`primaryWorkspaceId`)**: One `full` workspace is designated as the primary lead (`debateWorkspaceId`) for the debate loop and documentation priority. Deselecting or demoting the primary workspace automatically reassigns `primaryWorkspaceId` to the first remaining `full` target.

## Scoped Autonomous Permissions

- **Role launch modes (`agentPermissionMode`)**: Unless set to `provider_default`, read-only roles (`proposer`, `critic`, `synthesizer`, `reviewer`) prefer `plan` mode (falling back to an `isUnattended` provider mode), while `executor` prefers an `isUnattended` mode (falling back to edit/auto modes such as `accept-edits`, `auto`, `build`, `auto_edit`, or `smart`).
- **Permission guard & scoped auto-approval (`agent.permission.before`)**:
  - When `autoGuardPermissions` is enabled, destructive shell commands (recursive+forced `rm`, `git push --force`/`-f`, `git reset --hard`, `git clean -fd`, `mkfs`, `dd if=`) are always denied and logged.
  - When `agentPermissionMode` is not `provider_default` and `autoApprovePermissions` is enabled, ADE auto-approves **only** non-destructive `kind === "tool"` requests whose paths (for file-mutating tools) or explicit shell `cwd` stay within the agent `cwd`, `full` target roots, or assigned task `executionCwd`s. Non-tool requests and out-of-scope paths require manual approval.

## Knowledge Paths Semantics

- Global `knowledgePaths` configured in plugin settings and per-run `knowledgePaths` configured on a run are combined as a deduplicated union (`mergeUniqueStrings(settings.knowledgePaths, run.knowledgePaths)`) during doc preview (`ade.docs.scan`), run execution, and `ade_read_doc` root authorization, while each run persists its own `run.knowledgePaths` inputs.

## Edit & Rerun Lineage

- **Terminal-only editing**: Only `completed`, `failed`, or `canceled` runs expose **Edit Run**. Active and gate-waiting runs (`queued`, `reading_docs`, `debating`, `executing`, `awaiting_plan_approval`, `awaiting_final_approval`) cannot be edited.
- **Save changes (`ade.runs.update`)**: Patches stored title, goal, targets/roles, `primaryWorkspaceId`, `knowledgePaths`, `referenceUrls`, `spec` (empty markdown stays `null`), and run config without starting agents, and stamps `inputsUpdatedAt` (displayed as **Inputs edited after run finished** in run details).
- **Save & rerun (`ade.runs.create`)**: Leaves the original run and its history unchanged and launches a new linked run with `sourceRunId` and any non-empty `specSeed`.
- **Lineage navigation**: Run details render `sourceRunId` as a clickable link to the source run; runs past the live history limit (`MAX_STORED_RUNS = 200`) are read from the archive, and the link degrades gracefully if the source run was deleted.

## Setup & Complete Settings

Requires Paseo 0.21.5 or newer and at least one enabled provider with a selectable model on the host daemon. Configure defaults under **Settings > Plugins > ADE Autonomous Debate** (`ade-config` schema v9, with automatic migration and full reset including uncontrolled inputs):

- **Autonomy & Safety Gates**: `requirePlanApproval`, `requireFinalApproval`, `approvalTimeoutMinutes` (`0–120m`), `onPlanTimeout` (`auto_approve` / `cancel`), `onFinalTimeout` (`auto_approve` / `keep_waiting`), `autoCreateWorktree`, `agentPermissionMode` (`autonomous` / `guarded` / `provider_default`), `autoApprovePermissions`, `autoGuardPermissions`.
- **Debate, Spec & Verification**: `defaultMaxDebateRounds` (`1–6`), `defaultMaxReviewCycles` (`0–4`), `defaultMaxConcurrentTasks` (`1–8`), `defaultScalingMode` (`auto` / `fixed`, default `auto`), `defaultMaxAutoConcurrency` (`1–16`, default `6`), `specMode` (`embedded` / `off`). Runs created before scaling existed keep the fixed pool.
- **Documentation Scan**: `docMaxFiles` (`5–100`), `docMaxCharsPerFile` (`1000–40000`), `docTotalMaxChars` (`5000–150000`).
- **Default Role Providers**: `proposerProvider`, `criticProvider`, `synthesizerProvider`, `executorProvider`, `reviewerProvider`.
- **Memory & Knowledge Graph**: `memoryEnabled`, `hindsightEnabled`, `hindsightUrl`, `graphifyEnabled`, `graphifyUrl`, `memoryScope` (`all_roles` / `debate_only` / `execution_only`).
- **Central Knowledge Paths**: `knowledgePaths`.
- **Continuous Mode** (`ade-config` v6–v8): `maxActiveRuns`, `intakeDefaultGatePolicy`, `pauseQueueAfterFailures`, `maxResumeAttempts`, `submitToolScope`, `inboxFolderEnabled`, `inboxPollSeconds`, `inboxProjectRoots`, `autoArchiveWorktreesDays`, `deliveryMode` (v8: `commit` / `branch`), `blockAutoApproveOnConflicts`, `dailyDigestHour`.
- **Formal Verification (AnTT)** (`ade-config` v5): `verificationMode` (`off` / `antt`), `conformanceMode` (`review` / `property_tests` / `differential`), `maxProofAttempts` (`1–6`), `anttCheckTimeoutSeconds` (`30–3600`), `conformanceTimeoutSeconds` (`10–1800`), `finalKernelRecheck`, `anttBinaryPath`, `anttCoreBinaryPath`, `anttLibPath`, `anttSkillPath`, `formalDir`, `allowedAxioms`, `allowedNativeExtensions`.
- **Quality Gates** (`ade-config` v9): `qualityGates.deslop` (`enabled`, `binaryPath`, `lang`, `ignoreLints`, `timeoutSeconds`), `qualityGates.e2e` (`enabled`, `command`, `commandSource` `settings`/`manifest`, `timeoutSeconds`), `formalSpecGate`, `maxGateAttempts` (`1–6`), `setupAllowedRoots`, `setupPermissionTimeoutMinutes`, `setupAutoApply`. All off by default.

## Capabilities, data, and limits

- Reads files inside selected target workspaces and configured knowledge paths, and fetches HTTP/HTTPS reference URLs explicitly provided by the user.
- Sends documentation excerpts and task prompts to the selected AI providers running on the daemon.
- Persists up to `200` live runs (`MAX_STORED_RUNS = 200`, older finished runs move to `ade-runs/archive/`) and logs locally under the Paseo daemon home directory in `ade-runs/` (one file per run, plus `_queue.json`; a legacy `ade-runs.json` is migrated once), plus per-workspace profiles.
- With `deliveryMode: commit` (default): runs `git add -A` / `git commit` in ADE-created worktrees on `ade/*` branches on the server, outside Paseo permission prompts. Never runs `git push` and calls no external tracker.
- With Continuous Mode: reads `<project>/.ade/inbox/` of every registered Paseo project (and `inboxProjectRoots`), moves picked-up files to `processed/` / `failed/`, and writes `.result.json` next to processed files. `ade.jobs.import` / `ade_import_jobs` read a job file at the given path on the host (up to 500 KB, 200 jobs). Attaches `ade_submit_job` / `ade_import_jobs` / `ade_job_status` to interactive agents unless `submitToolScope` is `off`.
- Registers an `agent.open.before` hook for ADE-labeled agents (attaching the `ade_read_doc` tool and role prompt) and an `agent.permission.before` guard/scoped-approver, plus `agent.create.after` / `agent.turn.after` / `workspace.create.after` hooks used only to start the ADE engine after a restart.
- With formal verification on: runs the configured `antt`/`antt-core` binaries on the model folder (per-run cache under the Paseo home in `ade-antt-cache/`), and runs agent-written conformance commands (argv, no shell, task workspace, timeout, a denylist of dangerous programs) on the server — outside Paseo permission prompts; use `conformanceMode: review` where that is not acceptable. Registers the `ade_antt_check` agent tool and blocks edits to the locked model by non-prover agents.
- With quality gates on: runs `deslop-please` and the configured e2e argv (no shell, `isSafeGateArgv`-checked, per-cwd serialized, timeouts) inside each task's review loop, caches deslop baselines under `$PASEO_HOME/ade-gate-cache/<runId>/`, and can launch a gate-tools installer agent that reports paths ADE verifies before writing `ade-config`. See `docs/quality-gates.md`.
- Optionally integrates `hindsight` long-term memory (recalling into debate context and retaining outcomes on completion) and `graphify` knowledge-graph MCP servers according to `memoryScope` and per-run overrides.
