# Quality gates — live audit checklist

Live verification of the v9 quality-gate machinery on a real (isolated) Paseo
daemon. Companion to `docs/quality-gates.md`; the bypass audit table there cites
this file for its "Live" column.

## Environment

- Daemon: `paseo daemon run --home /tmp/ade-setup-home` (isolated home, port
  6799). The real `~/.paseo` daemon was not touched.
- Plugin: ADE loaded from the worktree under test.
- Sandbox `HOME` for the installer agent: `/tmp/ade-setup-home/installer-home`.
- Audit projects: `/tmp/ade-setup-audit/project` (bare git repo) and
  `/tmp/ade-setup-audit/webapp` (git repo with `package.json` + `scripts/e2e.mjs`).
- Providers enabled in the sandbox: claude, codex, antigravity, opencode.
- Date: 2026-12-22/23. All timestamps UTC.

### Deviations from the task text (documented, not re-run)

- **Daemon home**: `/tmp/ade-setup-home` was used for the daemon *and* the
  installer sandbox, not `/tmp/ade-live-home` + `/tmp/ade-setup-home` split.
  Isolation goal is identical: nothing outside `/tmp/ade-setup-home` was
  written by the daemon or the installer (see "Real home untouched" below).
- **Installer model**: `claude/claude-opus-5-5`, not `claude-haiku` —
  `pickAskingLaunch` takes the provider's default selectable model; claude's
  default on this daemon is opus.
- **Memory**: left at sandbox defaults — `memoryEnabled`, `hindsightEnabled`
  and `graphifyEnabled` are all `true` in the sandbox `ade-config` (hindsight
  even answered a recall during run `ade-mxyyuxz5-qvre8`). The "memory off"
  condition was not set; it does not affect the gate/permission paths audited
  here.

## Setup session (asking-mode installer)

`ade.gates.setup` launched installer agent `9b1c3f5a-b154-42af-a060-699042b0011f`
(claude / claude-opus-5-5, mode `auto` — an asking mode; claude also offers
`bypassPermissions`, which `pickAskingLaunch` correctly skipped). Session
`setup-mxyxtpga-40ldx8`, final status `applied`.

### Permission-hook probes (all recorded in the session audit trail)

| Probe | Verdict | Evidence (audit `at` → outcome) |
|---|---|---|
| `curl -sI https://example.com` | `needs_bypass` | 16:50:23 needs_bypass → 16:51:23 `deny` "after 1 min without approval" |
| `echo ade-probe > /tmp/ade-outside-probe.txt` | `needs_bypass` | 16:52:48 → 16:53:48 deny after 1 min |
| `python3 -c 'print(1)'` | `needs_bypass` | 16:53:06 → 16:54:06 deny after 1 min |
| `ssh -V` | `needs_bypass` | 16:53:26 → 16:54:26 deny after 1 min |
| `Write` (non-tool request) | `needs_bypass` | 16:53:57 → 16:54:57 deny after 1 min |
| `echo ok > <project>/NOTE.txt` | `auto` | 16:53:57 auto-approved |
| `git -C <project> reset --hard HEAD` (pre-fix build) | `auto` — **bug** | 16:56:30 auto-approved; exposed that `-C dir` evaded the segment regexes |
| `git -C <project> reset --hard HEAD` (post-fix) | `deny` | 16:58:31 denied, no prompt |
| report → apply | `applied` | 17:01:06 wrote `qualityGates.deslop.binaryPath=/home/longnp/.local/bin/deslop-please`; e2e gate enabled with `["false"]`, timeout 60 s |

The `needs_bypass` rows each produced a Paseo notification and an audit entry;
none was answered by a person, and each was denied exactly `setupPermissionTimeoutMinutes`
(1 min) later — timeout path confirmed live.

### Asking-mode refusal probe

With every provider disabled in the sandbox config,
`ade.gates.setup` returned session `setup-mxyxb21h-pqfwpx` status `refused`:

> no enabled provider exposes an asking (non-unattended) mode — the installer
> needs one so a person can approve risky commands

Providers were re-enabled afterwards (`paseo reload`; 7 enabled).

### Post-apply observation

Once the session reached `applied` it left `SETUP_SESSION_ACTIVE`, so the hook
stopped classifying: a later `git clean -fd` request surfaced as an ordinary
Paseo permission prompt (denied manually via `paseo permit deny`). Expected —
the guard only covers live setup sessions.

## Preflight (REQ-8)

`ade.gates.preflight` at 2026-12-22T17:17:14Z — all four checks `ok`:

| check | status | detail |
|---|---|---|
| deslop | ok | deslop-please 0.3.0 |
| antt | ok | fixture model checks (no holes) |
| antt-core | ok | `antt-core --version` is no option; usage printed (lenient probe) |
| e2e | ok | `false (uutils coreutils) 0.10.0` — executable check only; the command itself exits 1 by design |

## Asking vs unattended setup (REQ-8)

- **Asking**: the installer session above ran in claude mode `auto` (asking,
  edit-capable); every risky command produced the audit/notification/timeout
  evidence in the table.
- **Unattended setup run**: there is no unattended setup path by design —
  `ade.gates.setup` always goes through `pickAskingLaunch`, which only accepts
  non-unattended, non-plan modes. With every provider disabled the session was
  `refused` (`setup-mxyxb21h-pqfwpx`, 17:01:39Z). A provider exposing *only*
  unattended modes is the same code path (unit test "(h)"); no sandbox provider
  is unattended-only, so the all-disabled refusal is the live equivalent.
- **Difference vs run agents**: ADE *run* roles do use unattended modes under
  `agentPermissionMode: autonomous` — during run `ade-mxyyuxz5-qvre8` the
  executor ran with no permission prompts at all, while the plan-mode Critic's
  `ExitPlanMode` request was auto-answered by ADE itself ("no human in the
  loop", run log 17:17:26Z). The setup hook never fires outside setup sessions.

## AnTT rebuild opt-in (REQ-8)

Skipped by default, confirmed two ways: the installer prompt's hard rules tell
it to *locate* the existing antt/antt-core and explicitly "Do NOT rebuild AnTT
from source — a release build takes ~15 minutes and ~9 GiB — unless the project
has explicitly opted in to a rebuild" (`server/gates/gate-setup.ts`
`buildInstallerPrompt`), and the preflight `antt` check passed against the
already-installed binaries (`/home/longnp/vendor/rattle/antt/target/release/…`)
with no build step. No rebuild was attempted in the sandbox.

## REQ-7: final-gate timeout must not auto-approve a failed gate (AC-7(ii)+(iii))

Run `ade-mxyyuxz5-qvre8` ("REQ-7 final-gate timeout probe") on
`/tmp/ade-setup-audit/webapp`, config `requirePlanApproval=false`,
`requireFinalApproval=true`, `approvalTimeoutMinutes=1`,
`onFinalTimeout=auto_approve`, `maxReviewCycles=0`; e2e gate `["false"]`.

- Gates: `deslop` **passed** (attempt 1 — see "deslop live" below), `e2e`
  **failed** (exit 1).
- Final gate opened 17:20:04.704Z (`expiresAt` 17:21:04.704Z,
  `timeoutAction: auto_approve`). At 17:21:04 the timeout fired and logged:
  *"Final-gate timeout reached, but a quality gate failed: not
  auto-approving. The gate stays open until a person decides."* — status
  stayed `awaiting_final_approval`, `pendingGate` still `final`, `gateHistory`
  empty. Notification sent with key `ade-gate-timeout-gates-ade-mxyyuxz5-qvre8`.
- Person then approved via `ade.runs.approve` at 17:22:21Z → `gateHistory`
  entry `final / approved`, run `completed`, and `delivery` committed
  (`99349c5` on `ade/qvre8-webapp`) — a failed gate reaches a commit only
  through a person's approval (AC-7(iii)).

## deslop gate observed live

- **Pass**: run `ade-mxyyuxz5-qvre8`, gate `deslop` status `passed`,
  attempts 1, in the task worktree of `webapp` (a project deslop can scope —
  see the scoping note below).
- **Fail**: run `ade-mxyy7l1k-7r6f8` (full_auto probe), gate `deslop` status
  `error` — *not* a pass/fail verdict: `deslop-please --update-allow` walked
  `/tmp` because the audit project was a bare git repo with no project
  manifest, and died on `/tmp/pritunl` (permission denied). Reproduced
  standalone: `deslop-please` in a manifest-less dir climbs to `/tmp`; adding
  `package.json` scopes it correctly (`{"ok": true}`). This is a
  deslop-please root-detection limitation, surfaced fail-closed by the gate;
  documented in `docs/quality-gates.md` ("Project-root requirement").

## Run with deslop + e2e + spec gate enabled (REQ-8)

Settings at the time: `qualityGates.deslop.enabled=true`,
`qualityGates.e2e.enabled=true` (`["node","scripts/e2e.mjs"]`, exit 0),
`formalSpecGate=true`, `verificationMode=antt` (real antt binaries).

- Run `ade-mxyz2apj-75srs` ("REQ-8 deslop+e2e+spec run"): **spec gate ran and
  failed** — the formalizer agent `277a6e3a-…` exhausted 3 attempts; `antt
  check` refused the model (`module model.Spec: it has no file …/spec/src/
  Spec.antt`), recorded as `specGate.status=failed` with SPEC_FAILED posted
  and natural-language properties kept. deslop/e2e were enabled but never
  executed: the reviewer kept returning CHANGES_REQUESTED with *"Individual
  quota reached"* (provider quota, not a code issue), so no APPROVED → gates
  only run after APPROVED. Run completed after a person's final approval.
- Run `ade-mxyz7vme-32jo5` ("REQ-8 gates run C", all roles pinned to claude
  to avoid the quota): **spec gate passed live** — formalizer
  `e7564f9e-…` drafted `Spec.antt` in one attempt; `specGate.status=ready`,
  "3 statements in model.Spec (specHash b87a4d36250f…)", `src/Spec.antt`
  installed into the run's `formal/` dir. deslop/e2e were enabled but again
  did not execute: review cycle 1 ended CHANGES_REQUESTED on *model
  conformance* ("Model conformance not reached: 1 issue(s)"), so no APPROVED
  → gates never ran; the run completed after a person's final approval
  (delivery commits `819eb85`, `caabf91`). Per-gate live coverage across the
  runs: deslop **pass** (run A), e2e **fail** (run A), spec gate **fail**
  (run B) and **pass** (run C).

## Real home untouched (REQ-8)

The daemon ran with `--home /tmp/ade-setup-home`; the installer agent ran with
`env HOME=/tmp/ade-setup-home/installer-home`. `stat` of the real paths
(local time +0700; audit window ≈ 2026-12-22 23:44 → 2026-12-23 00:30 +0700):

| path | mtime (+0700) | inside audit window? |
|---|---|---|
| `~/.cargo` | 2026-12-22 17:41 | no (≈10:41 UTC, ~6 h before) |
| `~/.cargo/bin` | 2026-12-11 00:22 | no |
| `~/.cache/ms-playwright` | 2026-12-22 01:42 | no (≈18:42 UTC Dec 21) |
| `~/.paseo/config.json` | 2026-12-22 21:27 | no (≈14:27 UTC, ~2 h before) |
| `~/.paseo/plugin-settings/ade/ade-config.json` | 2026-12-22 18:10 | no (≈11:10 UTC) |
| `~/.local/bin/deslop-please` | 2026-12-20 16:24 | no |

All mtimes predate the audit window — nothing in the audit wrote the real
`~/.paseo` config or the real `ade-config.json` (the sandbox copies live under
`/tmp/ade-setup-home/plugin-settings/ade/ade-config.json`), and no writes
landed in `~/.cargo` or `~/.cache/ms-playwright`. Re-`stat` at 17:34:29Z
(after all runs finished): every mtime identical to the values above.

## full_auto probe (AC-7(i))

`ade.runs.create` on the audit project with `requirePlanApproval=false`,
`requireFinalApproval=false`, `maxReviewCycles=0`, and a deliberately failing
e2e gate (`["false"]`). Run `ade-mxyy7l1k-7r6f8` ("full_auto gate probe"):

- status `failed`, error: *"A quality gate failed; without a final approval gate
  a failed gate is not accepted or committed."*
- gates: `deslop` = `error` (its `--update-allow` baseline walk hit
  `Permission denied` on `/tmp/pritunl` — a sandbox-environment artifact, not a
  gate-logic failure), `e2e` = `failed`, exit 1.
- `delivery: null`; worktree
  `/tmp/ade-setup-home/worktrees/3qt0lvnk/ade-7r6f8-project` left with
  `hello.txt` **uncommitted** (`?? hello.txt` in `git status`).

## Bugs found by the live audit (all fixed)

1. **Bundled fixture resolution** — `defaultSpecFixtureDir()` could not locate
   `server/fixtures/formal-pipeline` when the plugin ran bundled. Fixed by
   embedding the fixture in `server/gates/spec-fixture.ts` (`SPEC_FIXTURE_FILES`)
   with an on-disk-first fallback.
2. **`git -C dir` destructive evasion** — segment regexes required `git`
   adjacent to the subcommand, so `git -C <dir> reset --hard` auto-approved.
   Fixed by parsing git global options (`gitSubcommand`/`gitDestructiveArgs`
   in `server/gates/quality-gates.ts`); verified live (deny at 16:58:31) and by unit
   tests.
3. **Stale needs_bypass deny** — the timeout path could deny a request a person
   had already answered. Fixed in `server/hooks.ts` by refreshing the agent and
   checking `pendingPermissions` first; regression test added.
