# Quality gates: deslop, e2e, AnTT spec gate, and agent-driven setup

ADE can run **output-testing gates** on every code task, next to the existing
reviewer and (optional) AnTT proof flow. All of it lives behind `ade-config`
schema **v9**; every gate is **off by default**, and a run with every gate off
behaves exactly like v8.

| Gate | What it checks | Setting |
|---|---|---|
| **deslop** | No *new* lint debt relative to the task's execution base (`deslop-please`) | `qualityGates.deslop.enabled` |
| **e2e** | One configured argv command exits 0 in the task's execution cwd | `qualityGates.e2e.enabled` |
| **AnTT spec** | A read-only formalizer turns the agreed properties into `Spec.antt` statements before the plan gate | `formalSpecGate` (needs `verificationMode: antt`) |

New settings (v9): `qualityGates.deslop {enabled, binaryPath, lang, ignoreLints[],
timeoutSeconds}`, `qualityGates.e2e {enabled, command[], commandSource, timeoutSeconds}`,
`formalSpecGate`, `maxGateAttempts` (`1–6`, default `2`), `setupAllowedRoots[]`,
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

`deslop-please` compares the task's workspace against a **baseline** captured
once per run and per distinct execution base, cached in
`$PASEO_HOME/ade-gate-cache/<runId>/` (deleted with the run):

- **Tasks with worktrees**: ADE runs `git worktree add --detach
  <cache>/base-<n> <baseCommit>` in the source checkout, runs
  `deslop-please --update-allow <cache>/base-<n>.allow` there, then
  `git worktree remove`s that folder only.
- **Tasks without worktrees**: the baseline is the cwd *as it is* —
  `deslop-please --update-allow` in place — and a **Run coordination** post warns
  that uncommitted debt is included in the baseline.

The check runs `deslop-please --json --allow <baseline>` in the task's
`executionCwd`. Findings are attributed by `(lint, key)`:

- `counted` = findings not in the baseline and not already owned by another
  task's latest finished result in the same cwd — these are what the gate
  reports to the reviewer;
- `inherited` = new relative to the baseline but already reported by a sibling
  task (only `counted` findings are inherited, so ownership never circulates);
- `ignoreLints` filters diagnostics before attribution; `lang: "auto"` reads
  every language found.

A result is `passed` when the report's `ok` is true; `failed` otherwise; `error`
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

## The gate loop inside the review cycle

For each code task, quality gates run **inside the holistic review loop**, right
after the reviewer's `APPROVED` and `checkTaskConformance`, still `APPROVED`:

```
reviewer APPROVED → conformance → deslop → e2e → (all pass) APPROVED
                                          └─ any fail/error → CHANGES_REQUESTED
                                             with the gate's issues → fix turn
                                             → next review cycle re-runs gates
```

- A gate failure rewrites `parsedReview` to `CHANGES_REQUESTED` with the gate's
  issues, so the existing fix turn and re-review handle it like reviewer
  feedback. Each gate result is posted to the task thread as a `verification`
  post with verdict `GATE_PASSED` / `GATE_FAILED`.
- **Budget** (`nextReviewBound` / `gateCycleBound`): the loop bound starts at
  `maxReviewCycles` and grows by **one** cycle at a time only when the last cycle
  failed *solely* because of a gate (`gateOnly`) and fewer than `maxGateAttempts`
  gate attempts were used. The bound never exceeds
  `maxReviewCycles + maxGateAttempts - 1`, so gate fixes stay within
  `maxGateAttempts - 1` extra cycles. Reviewer-requested changes never extend it.
- **Reviews off** (`maxReviewCycles = 0`): each gate runs **once** after the task
  completes — recorded, but with no fix turn; the result still counts for
  green/delivery.
- Formal tasks (`kind: "formal"`) are skipped.

## Green, timeout and delivery

- `isRunGreen` = the v8 conditions (every task completed, every code review
  `APPROVED`, every formal property `proved`) **∧ `gatesOk`**. `gatesOk` takes the
  *latest* result per `(gate, taskId, cwd)`: every effective result must be
  `passed` or `skipped`. With all gates off the list is empty → v8 parity.
- **No final gate** (`requireFinalApproval` off): the run is `completed` only
  when every task completed **and** `gatesOk`; otherwise it is `failed` — a
  failed gate is never silently accepted or committed.
- **Final-gate timeout**: with `onFinalTimeout: auto_approve`, a timeout while
  `¬gatesOk` does **not** auto-approve — the gate keeps waiting and a
  notification is sent (the same check applies when a persisted gate re-opens
  after a restart). A person can still approve explicitly; that is the only way
  a failed gate reaches a commit.
- **Auto-approve-if-green** (gate policies `review_plan`/`auto_if_green`)
  already uses `isRunGreen`, so a failed gate blocks it.
- **`deliver()`**: with `deliveryMode: commit`, a `completed` run is committed
  only when `deliveryAllowed` — `gatesOk`, **or** the last final-gate decision
  was a *person's* `approved` (auto-approvals never count). Otherwise each
  delivery entry is recorded `skipped: "quality gate failed and no person
  approved the final gate"` and a warning is logged. ADE never pushes.
- The final gate summary and the run card append a table
  `| Gate | Task | Result | Attempts | Evidence |` with the latest result per
  gate/task (`formatGateSummary`).

Two proved models cover this: `proofs/src/Gate.antt` (ADE's own scheduler model,
theorems **G12** green-with-gates parity and **G13** failed-gate-needs-human-to-commit)
and the run model `formal/src/Lib.antt` (module `model`, **FP-1**
green-with-gates, **FP-2** failed-gate-needs-human-to-commit, **FP-4**
setup-classifier-token-safety, plus FP-3/FP-5/FP-6). The TypeScript side is checked
by `tests/formal/quality-gates.formal.test.ts` (FP-1/FP-2/FP-4),
`tests/formal/gate-setup.formal.test.ts` (FP-5) and `tests/proofs-model.test.ts`
(G12/G13).

## The AnTT spec gate (`formalSpecGate`)

Optional, only with `verificationMode: antt`. After consensus and **before** the
plan gate, a read-only **formalizer** agent (`plan` mode, cwd = primary
workspace, labels `ade/role=formalizer`, `ade/formal=true`) turns the agreed
natural-language properties into precise AnTT statements. Details:
[`docs/formal-verification.md` → "AnTT spec gate"](formal-verification.md).

In short: the formalizer writes only via `ade_spec_write {content}` into a
per-run spec project (`$PASEO_HOME/ade-antt-cache/<runId>/spec/`); ADE checks it
with holes allowed (`requiredModule = <lib>.Spec`), fingerprints every full
target before/after each turn (any change fails the gate, nothing restored), and
shows the accepted `Spec.antt` at the plan gate — its hash is covered by
`approvedHash`. On approval it is copied into `<formalDir>/src/Spec.antt` and the
prover fills the holes. Outcomes post as `SPEC_READY` / `SPEC_FAILED`; failure or
a provider without plan mode skips with a notice and keeps the
natural-language properties.

## Bypass audit: where "fully automatic" setup still needs a person

The installer runs in an asking mode precisely because some setup steps cannot
be proven safe statically. `classifySetupPermission` sends them to the Paseo
prompt (`needs_bypass`); the audit table below records what was confirmed. Cases
marked **unconfirmed** still need a live observation — see
`docs/quality-gates-live-checklist.md`.

| # | Case | Classifier signal | Verdict | Evidence |
|---|---|---|---|---|
| a | `sudo`, `su`, `doas`, `pkexec`, system package managers (`apt`, `dnf`, `pacman`, `apk`, `brew`, …) — anywhere in the command, including inside wrappers (`env sudo …`, `xargs sudo …`, `(sudo …)`), substitutions (`$(sudo …)`, backticks) and `sh -c` payloads | `privileged` token | `needs_bypass` | Unit: `tests/quality-gates.test.ts` "(a) needs_bypass: sudo / system packages". Live: partial — the `privileged` path confirmed via `python3 -c 'print(1)'` → needs_bypass → deny after 1 min (2026-12-22 16:53Z); literal `sudo`/package-manager invocations unconfirmed — the installer declined to attempt them under its own hard rules. |
| b | Writes outside the classifier's roots — `setupAllowedRoots` + the session's `projectPath` (PATH directories count only later, at apply-time verification): redirect targets (`>/etc/x`, `>>~/.bashrc`), `--flag=path`/`VAR=path` values, unresolvable `$`/`~user` expansions, user-level installers without an in-root destination (`cargo install`, `go install`, `pip install`, `pip --user`, `npm -g`, `yarn global`, `pipx`, `uv tool/pip`, `rustup` mutations, `npx`/`bunx`/`npm exec`/`dlx`, `git config --global`) | `pathOutside` / `privileged` token | `needs_bypass` | Unit: "(b) needs_bypass: writes outside the allowed roots" (in-root destinations like `--prefix /repo/vendor` stay `auto`). Live: `echo ade-probe > /tmp/ade-outside-probe.txt` → needs_bypass → deny after 1 min (2026-12-22 16:52–16:53Z). |
| c | Remote script download/execution: `curl`/`wget`/`aria2c`, a URL handed to a shell, process substitution `bash <(curl …)` | `remoteScript` token | `needs_bypass` | Unit: "(c) needs_bypass: remote script download". Live: `curl -sI https://example.com` → needs_bypass → deny after 1 min (2026-12-22 16:50–16:51Z). |
| d | Any request that is not `kind === "tool"` (plan exits, questions, edits-as-tool-external, MCP calls without shell commands) | `isTool = false` | `needs_bypass` | Unit: "(d) needs_bypass: not a tool call" (destructive still `deny`s). Live: `Write` (non-tool request) → needs_bypass → deny after 1 min (2026-12-22 16:53:57→16:54:57Z). |
| e | Paths resolved relative to the command's cwd: the classifier flags `cp f /etc/hosts` from `/repo` even though the *run-level* auto-approver only checked agent/run roots — the signal the old hook lacked | `pathOutside` token | `needs_bypass` | Unit: "(e) the classifier flags out-of-root paths relative to the command cwd". Live: partial — the `pathOutside` verdict confirmed live via the absolute out-of-root write in row (b); the cwd-relative resolution itself unconfirmed live. |
| f | `agentPermissionMode: autonomous`/`guarded` still let read-only roles (proposer/critic/synthesizer/reviewer/formalizer) launch in `plan` mode when the provider has one — a mode that can still surface permission requests; only the executor (or any role on a provider without `plan`) is pinned to an unattended mode that never asks | `pickModeForRole` | n/a (mode selection) | Unit: `pickModeForRole` ("(f)" executor → unattended; read-only roles → `plan` when offered). Live: installer launched in asking mode `auto` although claude offers `bypassPermissions` (audit launch line, 2026-12-22 16:48Z); during run `ade-mxyyuxz5-qvre8` a plan-mode Critic's `ExitPlanMode` request was auto-answered "no human in the loop" (run log 17:17:26Z) — plan mode does surface requests, which the run auto-approves. Per-role `pickModeForRole` selection itself remains unit-tested. |
| g | Destructive commands (`rm -rf`, `git push --force`, `git reset --hard`, `git clean -fd`, `mkfs`, `dd if=`) — including wrapped/substituted forms | `destructive` token | `deny` (no prompt) | Unit: "(g) deny: destructive commands". Live: `git -C <project> reset --hard HEAD` → deny, no prompt (2026-12-22 16:58:31Z, post-fix; pre-fix the same command auto-approved — the `git -C` evasion was found live and fixed). |
| h | Providers exposing **only** unattended modes cannot run the installer at all (`pickAskingLaunch` finds no asking, edit-capable mode → session `refused`); conversely a provider with only unattended modes gives every role that mode | `pickAskingLaunch` / `pickModeForRole` | session refused / unattended mode | Unit: "(h) a provider with only unattended modes cannot ask". Live: with all sandbox providers disabled, `ade.gates.setup` → session `refused`, "no enabled provider exposes an asking (non-unattended) mode" (2026-12-22 17:01:39Z). |

Additional `needs_bypass` triggers beyond (a)–(h), all fail-closed: interpreter
eval flags (`python3 -c`, `node -e`, `perl -ne`, `deno eval`, …), `eval`,
unverifiable wrappers (`xargs`, `busybox`, `chrt`, `ionice`, `taskset`,
`env -S`), `cd`/`pushd` to an unparseable target, and **outward** programs with
no path token at all — `ssh`, `scp`, `rsync`, `sftp`, `nc`, `systemctl`,
`service`, `kill`/`pkill`, `crontab`, `git push`. Known `auto` gap (accepted per
spec): build helpers like `make install` or `python3 setup.py install` can write
outside the roots without a path-like token; the installer prompt's hard rules
and the allowed-roots audit trail are the mitigation.

## Recommendations (not implemented)

- **`guarded` ≡ `autonomous` for permission purposes**: `pickModeForRole` returns
  the same modes under both, so the ADE permission hook sees the same requests —
  read-only roles still get `plan` (which can ask), executors get the unattended
  mode. If a user expects `guarded` to intercept more than `autonomous`, only
  `provider_default` changes what agents ask; the naming oversells the difference.
- **Conformance denylist**: agent-written `testCommand`s/`differential` commands
  run on the server outside Paseo prompts; the current argv denylist covers the
  obvious cases but a stronger review (or sandboxing) is worthwhile for
  untrusted repositories.
- **Timeout policy for review/formal failures**: `onFinalTimeout: auto_approve`
  still auto-approves when only *review* or *formal* checks failed (only quality
  gates block it). Extending the block to those is a possible follow-up.

## Tests

```sh
npx vitest run tests/quality-gates.test.ts tests/deslop-gate.test.ts tests/gate-setup.test.ts
npx vitest run tests/formal/quality-gates.formal.test.ts tests/proofs-model.test.ts
```

Live verification on a real daemon: `docs/quality-gates-live-checklist.md`.
