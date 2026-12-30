# Changelog

Notable changes to the ADE plugin. Versions follow [Semantic Versioning](https://semver.org/);
while the version is below 1.0.0, a minor bump may change behavior or settings. How to cut a
release: [docs/releasing.md](docs/releasing.md).

## [Unreleased]

Settings schema: v14.

### Added

- **The result of a job is always on a branch of the project.** For submodules it was only in the job's worktree and gone with it. ADE now
  copies that branch to the same submodule in the project, without touching the branches and the checkout there, and the push command runs
  from the project. When that is not possible the result says so, and ADE does not archive that worktree by itself.
  See [docs/continuous-mode.md](docs/continuous-mode.md).
- **The code graph follows finished jobs.** When the code of a finished job is in the project's checkout, ADE runs `graphify update` there,
  which reads only the files that were added, changed or deleted. See [docs/phase2-kanban.md](docs/phase2-kanban.md).
- **Deslop runs before a flow passes.** With the deslop gate on, a flow's files are checked before its contract tests run. Only findings
  new in that flow count; they go back to its coder at once, up to twice. The whole job is still checked at the end. See [docs/quality-gates.md](docs/quality-gates.md).
- **Agents see the exact test commands.** Proposer, Critic and coder get the build and test commands of the group that holds their flow
  (working directory, argv without a shell, how `{tests}` is filled in) and the final unit command, with a note when a command runs every
  test file. See [docs/job-flows.md](docs/job-flows.md).
- **ADE improves itself after each job.** It counts minutes, weak tests and send-backs per flow, and a read-only agent looks for what made
  the job slow or wrong. A lesson goes into the prompts of the next jobs of every project at once and is removed when its number does not
  fall. A weakness in the code of ADE that two jobs show starts a job on ADE's own repository, which ends as a local branch for you to
  merge. The new screen "Cải tiến ADE" shows all of it; `autoImprove` (on by default) switches it off. Projects can have a short code.
  See [docs/job-flows.md](docs/job-flows.md).
- **Weak tests no longer go round in circles.** The coder is told to write, for every rule, a test that fails when the code breaks it. The
  Critic sees the objections of the last review and does not raise again what is answered. Weak tests are fixed up to twice before the
  flow goes back to its debate. The same rules being weak again counts as the same failure even when the Critic words it differently, and
  the second send-back for them asks you.
- **Contracts are checked against the code before they are locked.** The Proposer opens every file it names, includes earlier checks on the
  same path, claims tests only for behaviour a unit test can turn red, and asks nothing of the coder that it may not do.
- **The final tests know every case.** An end-to-end command that prints `ADE-CASE` lines gets its progress shown case by case. All
  samples run before the first full suite, and red cases run again before the rest. A case that passed
  never runs again: not after a fix, a restart or a direction, and not in the full suite when it passed in the sample. When the test is wrong and the code is right, only the test is corrected: no debate, no
  bug, no lost points. Cases that need a decision of the person are listed as "chờ chốt" and ADE asks before it accepts the job.
  See [docs/final-tests.md](docs/final-tests.md).
- **Failures from before the job no longer count.** A final command that is red runs once more on the code before the job, also in a
  submodule. Failures that are there too are listed and left out: no flow goes back for them, and with nothing else red the command
  passes. When the old code cannot run, every failure counts as before. See [docs/final-tests.md](docs/final-tests.md).
- **A runner that does not take the final commands is found at once.** The flow that writes the end-to-end runner gets the exact commands,
  and ADE tries them with `ADE_DRY_RUN=1` before the flow passes. A command that still breaks off before its first case in the final tests
  goes back to that flow without an agent looking for the cause.
- **New browser tests run on Lightpanda.** When a job needs browser tests and the project has no suite, the agents write a runner on
  `agent-browser --engine lightpanda` instead of adding Playwright. Chrome runs what depends on the layout and repeats every red case; its
  result counts. A suite the project has keeps its tool. See [docs/final-tests.md](docs/final-tests.md).
- **Red cases no longer stop the final tests.** An agent looks for their causes while the next cases run. A wrong test runner is
  corrected at once; product code is debated meanwhile and written when the running suite has ended, because the system under test
  rebuilds as soon as its files change. Only ten red cases in a row, or a command that breaks off, stop a run.
- **A bug of the product that the final tests find gets a flow of its own** when no flow covers it and the goal of the job wants it fixed.
  It used to end as a remark for the person, stayed red, and kept the full suite from ever running to its end.
- **Every red case gets a place.** The agent that places failed final tests names red cases by id instead of copying log lines, and is
  asked again when one has no place, so no cause gets lost until the next round. The model of the proposer does it when there are red cases.
- **A corrected test is reviewed for the correction only.** The Critic no longer reopens the whole flow then. An objection that names
  neither the wrong code nor a change, or says that no change is needed, is dropped after it was asked for once more, instead of stopping the job with a question.
- **Finished jobs can be swiped.** To the left deletes the job after a second press, to the right archives it. Archived jobs are behind
  "Đã lưu trữ" and come back with the same swipe. The menu of a job has both too. See [docs/ui.md](docs/ui.md).
- **Long end-to-end tests no longer run for nothing.** When a job has a sample (the full command plus arguments that select a few cases)
  and any final test is red, ADE runs the samples but not the full commands. A command with `retryArgs` that was red in the round
  before first repeats only what failed, then runs in full once.
- **The Critic can no longer send a flow back over a file that is there.** Each test review runs in a new session and gets the current
  test files in the prompt. When the Critic says that a file or a test does not exist and ADE has just read it, it is asked once more;
  if it insists, the item is dropped: no test fix, no return, no lost points. The statistics count these false claims per Critic model.
- **A finished job always leaves a branch, a local commit and the push command.** The branch gets the name `{project}/{type}/{task-name}`
  instead of `ade/<id>-…`, also when an agent left the worktree on no branch. The result, `ade_job_status`, the job view (with a copy
  button) and the notification give the command; ADE still never pushes. Submodules are covered: code left uncommitted there is
  committed, commits on no branch get one, and their push command comes first.
- **ADE no longer freezes the machine.** While memory is short, agent turns and checks wait, and Vitest gets at most two workers,
  also Vitest 3, which does not read `VITEST_MAX_WORKERS`. A check hit by a kernel out-of-memory kill runs once more. `scripts/install-memory-limit.sh` caps Paseo itself. See [docs/machine-guard.md](docs/machine-guard.md).
- **Bug tests must fail on the old code.** For each test that covers a `BUG-…`, ADE runs it on the code before the fix in a temporary
  worktree. Red is valid; green marks a weak test; a result that cannot be told is recorded with its reason and never blocks.
- **`reuse` names are checked by ADE, not by a model.** Every `path#name` must exist in the code. A wrong one goes back to the Proposer
  once; if it is still wrong, the Critic blocks the contract.
- **A blocking remark needs a concrete case.** It must give an input, the wrong result and the right result, or point to the exact place.
  Without one it is asked once more, then becomes a non-blocking remark.
- **A shared provider or model is shown once.** When the Proposer and the Critic use the same provider or model, the project settings and
  the result say so in one line. Each flow records the model that answered each role.
- **Model statistics and diff size are for viewing only.** The settings screen shows, per role, model and difficulty, the flows, returns,
  weak tests, flags, score, and changed lines of code and tests. They never change the score or the model choice; a group with too few
  flows is marked as not enough data.
- **ADE opens when Paseo starts, and as a tab in every workspace.** The button "ADE" in the sidebar opens the page with every job; the
  desktop and web app start with it. The tab "ADE" of a workspace is now the full interface, starting with the jobs of its project.
  See [docs/ui.md](docs/ui.md).
- **Office files are read with [OfficeCLI](https://github.com/iOfficeAI/OfficeCLI), and only with it.** Knowledge paths and
  `ade_read_doc` now give the text of `.docx`, `.xlsx` and `.pptx` files (before: raw bytes, or skipped in a folder), and every ADE
  agent is told to use `officecli`. It must be installed on the host; without it the document is listed with the error.
- **Passed flows get a test review.** Before a flow passes, the Critic reads its real test code against its contract and says
  which rule or bug a test would not catch. A weak test is fixed once by the coder and checked again; if it stays weak, the flow goes back to its debate.
- **Failures return a flow only with evidence.** A final or early unit test failure returns a flow only when the agent quotes one line of the log
  that the flow caused. Shared evidence returns only the root flow; failures without evidence go to the open list.
- **Early unit tests.** After every 5 passed flows, the unit steps of the final tests run early in a temporary worktree of the passed commits.
  Their failures are blamed on the flows passed since the previous early run; failures already there before the job are not blamed. They never make the job green.
- **Less surplus code in the result.** A contract names the existing code to use (`reuse`), keeps tests few, and the Critic refuses
  repeated or unrequested work. AnTT models and new `.artifacts` are no longer committed: they move to `$PASEO_HOME/ade-job-files/<run>/`,
  and the result says so. Uncommitted code left in a submodule is reported.
- **Every bug that was fixed becomes a test, without anybody typing it in.** A failed contract test, a failed final test, a change the
  person asks for in the result, and the bug a flow was made to fix are kept as bugs of the flow. The contract must have a unit test for each,
  or a reason the Critic accepts. The result lists the bugs with their tests.
- A running job, or one flow of it, can be directed: "Chỉ đạo" in the job view, or `ade.runs.direct`. Every later step reads the direction; flows that go against
  it go back to their debate, and work no flow covers becomes a new flow.
  A direction is carried out at once: ADE stops the step, test run or split it concerns, and runs a final command when asked to.
- A failed job can go on from where it stopped: "Chạy tiếp" in the job view, or `ade.runs.continue`; flows that passed stay as they are.
- A check command that hangs (no output, no CPU use) is reported after 5 minutes and stopped after 15. Linux only.
- Integration tests are an option when a job is created: in the forms, `ade_submit_job`, job files and templates
  (`integrationTests`). Off by default; the result says when they did not run.
- **Every flow gets a deterministic payoff score.** Once a flow passes its contract tests and again when the final tests
  pass, ADE records a 0–100 score computed only from recorded facts — no LLM grades anything: bonuses for a clean first
  pass, guarded bugs and proved properties, penalties for every send-back into the debate, bugs without a test, and files
  changed outside every contract (detected from the worktree diff after each coding turn). The score never decides
  pass/fail — the tests do — it shows in the flow's detail and as a run average, so a person sees at a glance which flows
  converged cleanly and which needed pushing.
- **A Critic that agrees without evidence is asked once more.** When a flow's review comes back with no blocking concern
  and no mention of any rule id, bug id, test selector or contract file, ADE sends it back demanding the concrete anchors
  it checked. A second empty agreement is allowed — the contract tests still decide — but is counted on the flow
  (`consensusStrikes`) and logged, so rubber-stamping a contract is visible instead of free.
- **The final gate shows the payoff table and the suspicious edits.** The question ADE asks when the job is done now
  lists every scored flow with what pulled its score down. After each coding turn ADE also notices when a flow changes
  a contract test file git already tracked (`testEdits`) — allowed when the contract changes what it checks, but worth
  a look — and warns in the log and in the gate summary.
- **A green run with bent rules no longer auto-approves.** Passing every test is necessary but not sufficient: when a
  flow weakened a pre-existing test or touched files outside every contract, ADE asks the person anyway, says why in
  the gate question ("điểm luồng cho thấy có luồng bẻ luật"), logs a warning, and shows the payoff table with the flags.
  A clean green run still completes without asking — the score decides how loudly the system escalates, never whether
  the tests passed.
- **Weakening a pre-existing test is now penalized, not just flagged.** When a flow changes a contract test file git
  already tracked, ADE diffs it against HEAD and counts the assertions and test cases the edit removed beyond what it
  added. A net loss lands in `weakenedTests`, costs points in the payoff like a stray file, and is called out in the
  log, the flow facts and the gate summary. An edit that keeps or adds checks — a legitimate contract change — is not
  punished; the count is a deterministic signal, and filler assertions can still fool it, which is why the flag stays
  visible for the person either way.
- **The Critic's findings are judged by what they changed.** Every blocking review is counted on the flow, and the
  next draft is compared with the contract that was criticized: a draft that changes its rules, inputs, outputs,
  errors, files or tests makes the finding productive; wording and the order of files, tests and covers do not. Each
  blocking review is scored once, even when a contract goes back and forth. A `reopen` claim is still checked when the
  other flow relocks, by its rules and surface only: a changed contract proves the Critic right, an unchanged one proves
  it wrong (`reopenHits`/`reopenMisses`). Both show up next to the flow's facts and in the gate summary, so praise
  without effect and claims without substance are visible instead of free.
- **Automatic roles avoid the other role's provider.** When one of the Proposer and the Critic is hand-picked, the automatic one takes
  the best model from another provider than the model that really runs for the other role. Two hand-picked models are kept even when
  they share a provider; with one usable provider, the flow still runs and is not blocked.
- **One click moves the Critic to another provider.** When the two roles share a provider or model, the project settings offer a button
  that switches the Critic to the best model of another provider. It only changes the form; save as usual. No button when no other provider exists.
- **Model statistics compare same and different providers.** The viewing-only "Model statistics" section groups the Proposer/Critic pairs
  by difficulty into same-provider and different-provider flows: measured flows, returns, weak tests and average score. A group with
  too few flows is marked as not enough data.

### Changed

- **New interface, the same on desktop and phone.** One list replaces the Kanban, run and queue views: jobs that need an answer, running jobs
  with a block per flow, waiting jobs to drag into order, finished ones with their branch. Questions are answered in the list. A job
  opens to a table of its flows with four steps each. The form asks for a goal and a project; the rest is under "Tùy chọn thêm".
  People choose from three priorities; agents and job files keep 0–9. Run summaries carry `projects`, `flowPhases` and `branches`. See [docs/ui.md](docs/ui.md).
- The deslop gate checks every submodule of a job, compares with the state after the setup, and fails only for files the job changed.
  A repository without code it can read is skipped.
- **Mandatory: a flow tests only its contract**, with AnTT and fast unit tests. ADE refuses integration and end-to-end tests
  in the contract tests of a flow.
- **One way to run a job: small flows.** A job is cut into flows of one question each. Every flow is debated,
  agreed as a contract, proved with AnTT, coded and tested on its own, and only a failed flow goes back to its
  debate. See [docs/job-flows.md](docs/job-flows.md).
- **ADE decides how a job runs; there is nothing to set.** The agent that cuts the job rates each flow (2 debate rounds,
  4 or 6 for a hard one) and says how many run side by side (1 to 16).
- A flow goes on by itself while its failures change. ADE asks when the same failure came 3 times in a row, or after 8 returns. Hung
  tests do not count.
- Questions to the person are one short sentence with 2 or 3 options and a recommendation, answered with one press; evidence is in the details.
- Stopping or reloading the plugin normally no longer counts towards the restart limit of a job.
- **No approval steps.** A green result is accepted, committed on a local branch and reported with branch and commit. ADE asks
  only what it cannot decide: a business question at its flow, or a result that is not green or touches files of another job.
  This also holds for jobs from agents and files.
- **Memory is always on.** A project without a Hindsight bank entry or a code graph gets both before its first job.
- Destructive commands are denied except for cleanup: caches, build output and surplus documents in a worktree of the job, and
  worktrees of completed, committed jobs. Unattended agents are also told this rule.
- ADE runs contract tests for 2 or 3 flows together, and unit and end-to-end tests once at the end. Approved exception: unit tests
  also run early after every 5 passed flows; integration and end-to-end tests still run only at the end, and the final tests still run in full.
- "Green" now means: every flow passed, the final tests passed, every property proved, every quality gate passed.
- Unfinished runs from an earlier version start again with cutting the job into flows.

### Removed

- Settings, project options and job fields for reference URLs, debate rounds, spec mode, gate policies and timeouts, agents side by
  side, worktrees, permissions, delivery mode, document limits and memory switches. Stored values are dropped on migration; the
  `gate` and `urls` columns of job files are ignored.
- Plan flow (`classic` / `staged`), speed mode (`standard` / `fast`), review cycles, parts of a task, the synthesizer
  role, the AnTT spec gate, conformance modes and `maxGateAttempts`. Settings are migrated; the `speed` column of job
  files is no longer read.

### Fixed

- **Devin's "weekly usage quota has been exhausted" counts as out of quota.** Before, such a turn was tried again on Devin and then waited
  for a person, and ADE went on choosing Devin as the replacement for other models.
- **Test files named `*_tests.<ext>` are recognised.** Before, such a file counted as product code, so a flow that only changed its tests
  could be sent back for changing code. See [docs/job-flows.md](docs/job-flows.md).
- **Early unit tests and old-code checks work in submodules.** They run in the repository that holds the flow's code, submodules included.
  Before, every early run of such a project was skipped. A temporary tree that truly cannot be made is still skipped, with the reason.
  See [docs/job-flows.md](docs/job-flows.md).
- The agent that reads finished jobs to improve ADE never answered on Antigravity: it tried shell commands, ADE refused them, and the
  refusal ended its turn. It is now told to use only its file tools, and is told to go on in the same session when its turn ends early.
  The screen says "chưa trả lời" for an empty answer instead of "sai mẫu".
- A job file with an invalid field made the job vanish and stand still without a word. ADE now logs the job and the wrong field.
- The agent that assigns failures of the final tests often writes its `open` entries as objects. ADE dropped them without a word and then
  asked for the place of every problem; now their text is kept.
- Flows no longer wait for each other in a circle: a coded flow whose base has no code yet puts its code aside when it holds a
  file others need or breaks their tests. Before, the same contract tests ran again and again.
- Two flows that hold the same file no longer stop the job: one that is back in its debate or waits to be coded lets the other go on.
- A merge the setup left open is committed before the code of a flow is committed or put aside. Before, Git refused and ADE
  stopped releasing files for the rest of the job.
- A flow is no longer sent back because of its read-only AnTT model, whatever the coder says about it; the tests decide.
- A job whose flows all wait for each other lets one of them go first instead of failing.
- "Change this" on a result, sent before a restart, is carried out instead of being replaced by automatic approval.
- A thread on the forum closes when its flow passed.

## [0.1.0] - 2026-12-25

First numbered version. Settings schema: v10. Requires Paseo 0.21.5 or later.

### Added

- Debate loop (proposer, critic, synthesizer), plan and final approval gates, and execution in git worktrees.
- Forum Mode: per-part review and an auto-scaling worker pool.
- Continuous Mode: run queue, job intake (UI, agent tool, inbox folder, JSON/CSV/Markdown import), runs that
  resume after a restart, local commits and a daily digest.
- Ordered linked jobs, up to six runs at once by default, and model fallback when a provider quota runs out.
- Formal verification with AnTT, and a proved model of ADE's own scheduler and gates (`proofs/`).
- Quality gates: deslop, e2e and the AnTT spec gate, with an installer agent for their tools.
- Kanban board with drag and drop, per-project settings, and a Vietnamese interface.
- Mobile interface: bottom navigation, sheets and the mobile Kanban.
- `npm run lint`: `deslop-please` on this repository. Existing debt is listed in `deslop.allow`; new debt fails.
- `npm run check`: typecheck, lint and tests in one command.

### Changed

- `server/debate-engine.ts` is split for the first time: agent turns, run config, job intake, the inbox poller,
  delivery, run dependencies and run workspaces now live in `server/engine/`. Behavior is unchanged.

### Fixed

- Long agent turns are no longer cut off while the agent is still working.
- Claude's named usage limits are recognized as an exhausted quota.
- A final-gate revision runs unfinished tasks again.
- Local commits work when a run renamed or deleted files with git, and include the run's own ADE worktree.
- Hindsight banks are looked up in the host's project table, never guessed from a directory name.
