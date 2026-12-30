# Quality gates: deslop, e2e, and agent-driven setup

ADE can run **output-testing gates** together with the final tests of a job
(`docs/job-flows.md`). Every gate is **off by default**.

| Gate | What it checks | Setting |
|---|---|---|
| **deslop** | No *new* lint debt in the files of each flow before it passes, and in the files of the whole job at the end (`deslop-please`) | `qualityGates.deslop.enabled` |
| **e2e** | One configured argv command exits 0 in the worktree | `qualityGates.e2e.enabled` |

New settings (v9): `qualityGates.deslop {enabled, binaryPath, lang, ignoreLints[],
timeoutSeconds}`, `qualityGates.e2e {enabled, command[], commandSource, timeoutSeconds}`,
`setupAllowedRoots[]`,
`setupPermissionTimeoutMinutes` (default `15`), `setupAutoApply` (default `false`).

## Setup: preflight, the installer agent, and applying the result

Everything is driven from **Settings → Plugins → ADE → Cổng chất lượng
(quality gates)** (`client/components/QualityGatesPanel.tsx`):

- **Kiểm tra công cụ cổng chất lượng** calls `ade.gates.preflight`, which probes
  `deslop-please -V`, runs `antt check` on a bundled fixture model
  (`server/fixtures/formal-pipeline`), checks `antt-core --version`, and probes
  the configured e2e argv (`--version` for bare names, executable-bit for paths).
  A disabled gate reports `skipped`; a missing tool reports `missing` with the
  probe detail. Nothing is installed by preflight.
- **Cài đặt công cụ** calls `ade.gates.setup {projectPath, tools[], sandboxHome?}`.
  ADE launches an *installer* agent (`ade/role=installer`, `ade/setup=<id>`,
  optionally `HOME=<sandboxHome>`) in an **asking** mode — the first ready
  provider with a non-unattended, non-plan/read-only mode
  (`pickAskingLaunch`). If no provider can ask, the session is `refused` with an
  audit entry; `setupAllowedRoots` empty refuses the same way. Sessions are
  capped at 20 (`MAX_SETUP_SESSIONS`) and listed via `ade.gates.sessions.list`.
- The installer reports once through the `ade_gate_setup_report` tool. ADE
  verifies every path (`verifySetupPaths`): absolute, realpath inside
  `setupAllowedRoots ∪ projectPath ∪ PATH`, a known setting
  (`qualityGates.deslop.binaryPath`, `anttBinaryPath`, `anttCoreBinaryPath`,
  `anttLibPath`, `anttSkillPath`), and — for binaries — the matching preflight
  probe must pass (the AnTT fixture check prefers `lib`/`core` companions from
  the same report over stale settings).
- **Applying** (`ade.gates.setup.apply`, or automatically with `setupAutoApply`)
  writes `$PASEO_HOME/plugin-settings/ade/ade-config.json` only when the report
  is non-empty, *every* path is in the roots and verified, and consent exists.
  The write merges one level deep so unrelated settings survive. The plugin SDK
  (0.21.5) has no settings-write API, so the file is written directly; if a host
  caches settings in memory a later UI save could overwrite it — re-apply then.

### Setup permission hook

The installer is not part of a run, so `agent.permission.before` resolves the
setup session **before** `findRunByAgentId`. For every request it extracts shell
commands and classifies them (`tokenizeShell` + `classifySetupPermission` in
`server/gates/quality-gates.ts`):

- `deny` — any destructive token (the shared ADE denylist: `rm -rf`,
  `git push --force`, `git reset --hard`, `git clean -fd`, `mkfs`, `dd if=`),
  on any request kind;
- `auto` — a `kind === "tool"` request whose tokens carry no risk flag;
- `needs_bypass` — not a tool call, or any token `privileged` (sudo/su/doas,
  system package managers, shells, unverifiable wrappers, user-level installers
  writing outside the roots, interpreter eval flags), `remoteScript`
  (curl/wget/…), `pathOutside`, `outward` (ssh/scp/systemctl/kill/`git push`),
  or `cdUnparseable`. ADE answers nothing — Paseo shows its normal prompt —
  sends a notification, writes an audit entry, and denies the request if nobody
  answers within `setupPermissionTimeoutMinutes`.

Every verdict is appended to the session's `audit` log (kind `permission`),
visible in the Quality Gates panel.

## The deslop gate

`deslop-please` does not look into nested repositories, so ADE runs it in the job's worktree and in every submodule that is
checked out there. Each is compared with a **baseline** taken in place after the setup and before anybody codes, cached in
`$PASEO_HOME/ade-gate-cache/<runId>/` (deleted with the run; kept while a failed job can go on). A clean checkout is no use as
a baseline: without installed packages and generated files deslop-please finds less, and old debt would count as new.

**When it runs.** With the gate on, ADE checks each flow's files with deslop before the flow's contract tests run. Only findings that
are new since the baseline, in files the flow changed and not in unfinished code of another flow, count for that flow. Such a finding
goes back to the flow's coder at once, without the Critic, up to twice (`MAX_DESLOP_FIXES`); after that the flow goes back to its
debate, and the finding is not counted as a bug. With the gate off, nothing is checked early. If deslop cannot run, ADE logs a warning
and the flow goes on; the final run reports `error` as before.

The check runs `deslop-please --json --allow <baseline>` in the task's
`executionCwd`. Findings are attributed by `(lint, key)`:

- `counted` = findings not in the baseline and not already owned by another
  task's latest finished result in the same cwd — these are what the gate
  reports to the reviewer;
- `inherited` = new relative to the baseline but already reported by a sibling
  task (only `counted` findings are inherited, so ownership never circulates);
- findings that name no file changed since the baseline are listed as `inherited` too and do not fail the gate;
- `ignoreLints` filters diagnostics before attribution; `lang: "auto"` reads
  every language found.

A result is `passed` when nothing is left to fix; `failed` otherwise; `skipped` in a repository without code it reads; `error`
when the binary is missing, times out (`timeoutSeconds`), or returns unparseable
output. Gates in the same cwd run **one at a time** (`withCwdLock`).

**Project-root requirement (observed live).** `deslop-please` finds its
workspace root by walking up from the cwd to a project manifest
(`package.json`, `Cargo.toml`, …); in a directory with no manifest it keeps
climbing and scans whatever ancestor it reaches — a bare git repo under `/tmp`
made it try to walk `/tmp` itself and die on an unreadable entry
(`cannot walk '/tmp': /tmp/pritunl: Permission denied`), which the gate
reports as `error`. Enable the deslop gate only for projects deslop can
scope; the failure is fail-closed (the gate errors, the run cannot go green
without a person), not a silent pass.

## The e2e gate

Runs one argv command (no shell) in the task's `executionCwd`, after deslop.
Exit 0 → `passed`; non-zero exit → `failed`; unsafe argv, spawn failure, timeout
or misconfiguration → `error` (never green).

- `commandSource: "settings"` (default): always `qualityGates.e2e.command`.
- `commandSource: "manifest"`: `<executionCwd>/.ade/e2e.json` wins when present —
  exactly `{ "command": [..], "cwd"?: "..", "timeoutSeconds"?: n }`; `cwd` must
  resolve (realpath, symlinks included) to an existing directory inside the task
  workspace; `timeoutSeconds` is capped at 3600. A malformed manifest is an
  `error`, not a silent fallback; an absent file falls back to the settings
  command.
- Every argv goes through `isSafeGateArgv` (`gateArgvProblem`): known wrappers
  (`env`, `timeout`, `nice`, …) are unwrapped first, then the command is refused
  when it is a shell interpreter, remote fetcher (`curl`/`wget`/`aria2c`),
  privilege wrapper (`sudo`/`su`/`doas`/`pkexec`/`run0`), package installer
  (`apt`, `dnf`, `pacman`, `brew`, `apk`, … or `npm|pnpm|yarn|bun|pip|cargo|go|
  gem|composer install|add|update|…`, `python -m pip install`, `npm exec`/`pnpm
  dlx`/`yarn dlx`/`bunx`), remote runner (`npx`, `bunx`), an interpreter eval
  flag (`-e`, `--eval`, `-c`, combined short flags, `deno eval`), `find -exec`,
  or matches the existing `DANGEROUS_ARGV` denylist. `xargs`, `busybox`, `chrt`,
  `ionice`, `taskset` and `env -S`/`--split-string` are refused outright because
  their payload cannot be verified statically.

## When the gates run

Once every flow of the job passed, after the unit, integration and end-to-end
steps the Proposer listed. Each directory is checked once. Each flow was already checked before it passed, so this run checks the whole job. Findings go to the flow that
caused them, like failed tests; when it is fixed, all final tests and gates run again. A
finding no flow caused waits for a person at the final gate. Each result is posted as a
`verification` post with verdict `GATE_PASSED` / `GATE_FAILED`.

## Green, timeout and delivery

- `isRunGreen` = every flow passed, the final tests passed, every formal property
  `proved`, **∧ `gatesOk`**. `gatesOk` takes the
  *latest* result per `(gate, taskId, cwd)`: every effective result must be
  `passed` or `skipped`. With all gates off the list is empty.
- **No final gate** (`requireFinalApproval` off): the run is `completed` only
  when it is green; otherwise it is `failed` — a
  failed gate is never silently accepted or committed.
- **Acceptance** uses `isRunGreen`, so a failed gate makes ADE ask a person. Only that person's approval
  brings a failed gate to a commit.
- **`deliver()`**: a `completed` run is committed
  only when `deliveryAllowed` — `gatesOk`, **or** the last final-gate decision
  was a *person's* `approved` (auto-approvals never count). Otherwise each
  delivery entry is recorded `skipped: "quality gate failed and no person
  approved the final gate"` and a warning is logged. ADE never pushes.
- The final gate summary and the run card append a table
  `| Gate | Task | Result | Attempts | Evidence |` with the latest result per
  gate/task (`formatGateSummary`).

Two proved models cover this: `proofs/src/Gate.antt` (ADE's own scheduler model,
theorems **G15** green-with-gates parity and **G16** failed-gate-needs-human-to-commit)
and the run model `formal/src/Lib.antt` (module `model`, **FP-1**
green-with-gates, **FP-2** failed-gate-needs-human-to-commit, **FP-4**
setup-classifier-token-safety, plus FP-3/FP-5/FP-6). The TypeScript side is checked
by `tests/formal/quality-gates.formal.test.ts` (FP-1/FP-2/FP-4),
`tests/formal/gate-setup.formal.test.ts` (FP-5) and `tests/proofs-model.test.ts`
(G15/G16).

## Recommendations (not implemented)

- **`guarded` ≡ `autonomous` for permission purposes**: `pickModeForRole` returns
  the same modes under both, so the ADE permission hook sees the same requests —
  read-only roles still get `plan` (which can ask), executors get the unattended
  mode. If a user expects `guarded` to intercept more than `autonomous`, only
  `provider_default` changes what agents ask; the naming oversells the difference.
- **Timeout policy for review/formal failures**: `onFinalTimeout: auto_approve`
  still auto-approves when only *review* or *formal* checks failed (only quality
  gates block it). Extending the block to those is a possible follow-up.

## Tests

```sh
npx vitest run tests/quality-gates.test.ts tests/deslop-gate.test.ts tests/gate-setup.test.ts
npx vitest run tests/formal/quality-gates.formal.test.ts tests/proofs-model.test.ts
```

Live verification on a real daemon: `docs/quality-gates-live-checklist.md`.
