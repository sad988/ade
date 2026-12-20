# Formal Verification (AnTT) — live-app verification checklist

This checklist covers what the automated tests cannot prove: a real Paseo app, a real LLM provider acting as Prover/Executor/Reviewer, and a real formal run. It follows the format of `docs/forum-mode-verification.md` (results PENDING / PASS / FAIL / BLOCKED; PASS and FAIL require evidence).

Automated coverage already in place (run on 2026-12-20, all green):

- `npx tsc --noEmit` clean.
- `npx vitest run` → 82 passed, 8 skipped (skipped = real-AnTT tests without `ANTT_BIN`/`ANTT_LIB`).
- `ANTT_BIN=$HOME/vendor/rattle/antt/target/release/antt ANTT_LIB=$HOME/vendor/antt-lib npx vitest run` → 90 passed, including `tests/formal-antt.integration.test.ts` (7 real-checker tests) and the real-AnTT engine lifecycle test in `tests/formal.test.ts`.

What those tests do **not** cover: a real LLM writing AnTT, the hooks running inside the daemon, the client UI rendering in the app, and the plan/final gates driven from the UI.

## 1. Preconditions

If one does not hold, every dependent item is **BLOCKED** with the reason.

- Paseo ≥ 0.21.5 running; `pluginsEnabled: true`; plugin `ade` installed from this folder (`config.json` → `plugins.ade.path`).
- **ADE plugin reloaded** after the formal-verification change (`paseo plugin reload ade`, or Settings → Plugins → ade → Reload). Settings must show version 5 fields.
- AnTT built: `antt` and `antt-core` binaries, the standard library folder, and the AnTT `SKILL.md`.
- ADE settings → **Formal Verification (AnTT)**: `verificationMode = antt`, `anttBinaryPath`, `anttCoreBinaryPath`, `anttLibPath`, `anttSkillPath` set to absolute paths; `finalKernelRecheck` on; `conformanceMode = property_tests`.
- One enabled provider with a capable model (the Prover needs a strong model).
- A scratch git repository with one commit. Do not use a repo with your own uncommitted work.

## 2. Smoke-run setup

1. New run, target = scratch repo, **Formal Proofs** chip on, **Code Conformance** = property tests.
2. Goal: *"Implement a two-stage pipeline (Executor/Reviewer counters) in TypeScript with `step(state, action)`; the Executor may never be more than 1 part ahead of the Reviewer. Add property tests."*
3. `maxReviewCycles = 1`, `maxProofAttempts = 3`, plan gate and final gate on.
4. Open run details → **Formal verification (AnTT)** card and the **Forum** tab; keep them visible.

Record the `runId` immediately.

## 3. Items

Live run: `ade-mxvxingm-vqc91` (2026-12-20), scratch repo `~/scratch/ade-formal-live`, Paseo 0.21.6, providers `claude/claude-sonnet-5-5` (Proposer, Critic, Synthesizer, Reviewer) and `claude/claude-opus-5-5` (Executor/Prover), `agentPermissionMode: autonomous`. The run was driven through the plugin RPCs (`settings.ade-config.write`, `ade.runs.create`, `ade.runs.approve`, `ade.runs.get`) by a script that connects to the local daemon the same way the bundled `paseo` CLI does. Evidence is read from `ade.runs.get`.

| # | Item | Expected | Evidence | Result |
| --- | --- | --- | --- | --- |
| 1 | Plan gate shows formal properties | Plan gate summary has the formal section; task list starts with `formal-model` and code tasks depend on it | Gate summary: "## Formal Properties To Prove (AnTT model)" with FP-1…FP-5, each with theorem name and REQ ids. `tasksPlan`: `formal-model` (kind formal, useWorktree false), `task-1` with `dependsOn: ["formal-model"]` | PASS |
| 2 | Statements locked on approval | `approvedHash` / `approvedAt` set after approve | `approvedHash 94b1eb6c…ce5`, `approvedAt 2026-12-20T14:18:08Z`, set by `ade.runs.approve` | PASS |
| 3 | Prover agent launched correctly | Labels, skill text, `ade_antt_check` attached | Agent `5f13790a…` labels `ade/role=prover`, `ade/formal=true`, `ade/task=formal-model`. The prompt lists the 5 approved properties, the project root, and the no-axiom / no-project-file rules. The agent called `mcp__paseo__ade_antt_check` | PASS |
| 3a | Tool output reaches the model | The prover sees checker goals and errors | **FAIL, fixed.** In the run, every call returned only `{"outcome":"refused","exitCode":1}`: Claude Code shows `structuredContent` in place of `text`. The prover worked around it with the local `antt`. Fix: the tool returns text only (`server/hooks.ts`, regression test in `tests/formal.test.ts`). After `paseo plugin reload ade`, the same agent got the full `antt check` output (exit 0, 16 declarations admitted) and the `antt type` statement | PASS after fix |
| 4 | Proof loop with verifier posts | `proof` and `verification` posts with `PROVED`/`PROOF_FAILED` | `thread-formal`: the prover's `proof` post with an `<ade_formal>` report, then a verifier `PROVED` post ("accepted · 0.3s · holes: 0 · axioms: none"). All 5 proved on attempt 1, so the `PROOF_FAILED` → retry path was not exercised live (it is covered by the lifecycle test) | PASS |
| 5 | Project file guard | Agent edits of `antt-project.json`, or non-prover edits in the formal root, are denied | With `autonomous` (and `guarded`, which picks the same unattended mode), agents run in bypass mode and the permission hook never fires (documented in `docs/formal-verification.md` → Guards). Live probe: the task-1 Executor was switched to Claude `default` mode. Asked to add an axiom it refused on its own (its ADE prompt marks the model read-only). Asked to Write a harmless `formal/GUARD_PROBE.md`, it made the call and the real hook answered `Blocked by ADE formal guard: The formal model in …/formal is proved and locked; only the ADE prover may change it.` The run log has `warn Blocked formal-model edit by [ADE Exec] …` (14:25:56Z); the file was not created and the model hashes are unchanged. Shell writes are not parsed (`formal/conformance/` is writable by design) | PASS (with a permission-asking mode) |
| 6 | Tamper detection after lock | Changing a locked theorem or a definition after the proof → `tampered`, final check fails | (a) Run `ade-mxvxxaf3-86thf`: after PROVED, FP-2 was weakened by hand (one conjunct dropped, proof adjusted) so the model **still checked**. Final check `ok false`, FP-2 `tampered`, issue "the statement of `model.Counter.counter-sequence-bounded` changed after it was proved and locked", gate shows "⚠ Final formal check failed". (b) **Gap found:** changing a definition (`MAX = 3` → `5`) keeps every statement's printed text, and the proofs still check, so statement hashes cannot see it. **Fix:** whole-model source lock (`modelHash`, set at the proof gate, compared at the recheck and the final check). It is confirmed with real AnTT in `tests/formal-antt.integration.test.ts` ("detects a changed definition …") and live in run `ade-mxvy1rth-fkuj2`: after `MAX = 5`, FP-1 and FP-2 were `tampered` ("Model sources changed after the proof was accepted"). Both probe runs were cancelled at the final gate and the files restored | PASS (gap found and fixed) |
| 7 | Executor writes conformance manifest | `formal/conformance/<taskId>.json` with `testCommand` and the property → tests mapping | `formal/conformance/task-1.json`: `testCommand ["node","--test","test/pipeline.test.js"]` and test names for FP-1…FP-5 | PASS |
| 8 | Conformance gate | Levels raised to `property_tested` after APPROVED and passing tests | `task-1` verifier post "Target: property_tested", FP-1…FP-5 `conformance = property_tested`, evidence lists the reviewer and test names. The failing-test → CHANGES_REQUESTED path was not hit live (covered by the lifecycle test) | PASS |
| 9 | Final kernel recheck | Fresh cache plus `antt-core` → `kernelRecheck = passed` | `checks[-1]`: `kind final, ok true, freshCache true, 1105 ms`. Every property has `kernelRecheck: passed`, `kernelOutput` (tail of `antt-core --show`) and `standalonePrint` (6002 chars) | PASS |
| 10 | Traceability table at final gate | Table in the final gate summary, consistent with stored state | Final gate summary "## Formal Verification — Proofs re-checked from an empty cache and by the proved kernel." with 5 rows `proved / passed / property tests pass`. **Bug found:** the table had no blank lines around it, so GFM would render it badly. Fixed in `server/debate-engine.ts` (sections joined with blank lines) | PASS after fix |
| 11 | UI rendering | Formal card, badges, `∀ x/y proved`; readable in dark/light and compact | Checked by screenshot in the real Paseo 0.21.6 web build (`app-dist`, the same bundle the desktop app loads), connected to the live daemon, with the plugin client bundle served by the daemon. Wide dark and light: the "Formal verification (AnTT)" card has green `5/5 proved · kernel 5/5 · code 5/5 at property tested` badges, the explanation, and the traceability table. A property row expands to the locked statement and the `antt-core` output. Tampered runs show `0/2 proved` and `1/2` badges. The forum shows the "∀ Formal model & proofs" thread with PROVER and VERIFIER posts, labelled PROVED and PROOF_FAILED. **Two issues found and fixed:** in the wide layout the `∀ x/y proved` text was cut off at the end of the run-list subtitle (moved to a badge on the status row), and on compact (400 px) the six-column table overflowed (hidden on compact; the property rows carry the same facts). Re-checked after `paseo plugin reload ade` in both layouts | PASS after fix |
| 12 | AnTT unavailable path | "AnTT checker not available" instead of a hang | Run `ade-mxvxv6jd-2ch4c` with `anttBinaryPath=/nonexistent/antt`: log `error Formal task failed: AnTT checker not available (/nonexistent/antt: not found.). Set "AnTT binary path" in ADE settings.`, plus a system post in `thread-formal` with the same text. The code task ran with `warn … runs without a proved model`; the final table shows FP-1 `failed / not_run / none`. Note: the run ends `completed` with the formal execution `failed`, which matches how ADE treats any failed task | PASS |
| 13 | Cache cleanup | Deleting the run removes `~/.paseo/ade-antt-cache/<runId>` | Probe run `ade-mxvxrb0k-47quj`: created, cancelled, cache dir with a marker file created, `ade.runs.delete` → `{"deleted":true}`, the directory is gone. No agents were left for the probe run | PASS |

Run result: `completed` after the final approval via RPC; FP-1…FP-5 `proved / passed / property_tested`. In the scratch repo, `node --test` passes 15/15.

## 4. Execution log

| Date | Who | Items | Result | Notes |
| --- | --- | --- | --- | --- |
| 2026-12-20 (first attempt) | Claude Code session | 1–13 | BLOCKED | From the agent session, every daemon-backed `paseo` CLI command (`plugin ls`, `ls`, `daemon status`) hung until killed, though the daemon port answered HTTP. The Paseo MCP tools have no plugin reload and no plugin RPC call, so the agent could neither reload `ade` nor start a run (`ade.runs.create`) or approve gates. There was no UI automation available. No ADE run was active at the time. These items must be run by a person in the app. |
| 2026-12-20 (second attempt) | Claude Code session | 1–13 | see table | The hang came from `~/.local/bin/paseo` (the AppImage launcher). The bundled CLI `<mount>/resources/bin/paseo` works: it reloaded `ade`, and plugin RPCs were called through the CLI's connect helper. Live run `ade-mxvxingm-vqc91` completed; two bugs were found and fixed (3a, 10); 5, 6, 11 and 12 remain for a person. |
| 2026-12-20 (third pass) | Claude Code session | 5, 6, 12 | PASS | Item 5: the hook denied a live Write (`default` mode). Item 12: missing AnTT run `ade-mxvxv6jd-2ch4c`. Item 6: tamper runs `ade-mxvxxaf3-86thf` and `ade-mxvy1rth-fkuj2`; found and fixed the definition-change gap with a model source lock. Still open: item 11 (visual UI check). |
| 2026-12-20 (fourth pass) | Claude Code session | 11 | PASS | UI checked by screenshots (wide dark, wide light, 400 px dark) of the Paseo web build against the live daemon; two layout fixes. Every item is now PASS. |
