# Formal verification with AnTT (model proofs)

ADE can prove agreed properties of a design with [AnTT](https://github.com/anthropics/rattle/tree/main/antt),
Anthropic's proof assistant (research preview, unmaintained, not security audited).
The proofs are about a **small mathematical model** of the algorithm or state machine,
not about the TypeScript/Python code. The code is tied to the model by the contract tests,
and the run shows for every property whether such a test passed.

## Setup

1. Build the checker (x86-64 Linux, ~15 min, ~9 GiB RAM):

   ```sh
   git clone --filter=blob:none --sparse https://github.com/anthropics/rattle.git
   cd rattle && git sparse-checkout set antt skills
   cd antt && cargo build --release -p antt -p antt-core
   cp -rL lib ~/antt-lib            # the standard library (symlinks resolved)
   ```

2. In **Settings → Plugins → ADE Autonomous Debate → Formal Verification (AnTT)** set:
   - *antt binary* / *antt-core binary*: `…/antt/target/release/antt`, `…/antt-core`;
   - *AnTT standard library*: `~/antt-lib`;
   - *AnTT skill file* (recommended): `…/rattle/skills/antt/SKILL.md` — given to the prover;
   - *Formal verification*: **AnTT model proofs** (or per run, the **Formal Proofs** chip in New Run).

Other settings: model folder (`formal`, relative to the worktree), allowed axioms
(none by default), native extensions (`nat`), max proof attempts (3), check timeout,
and whether to recheck with the proved kernel at the final gate.

## What happens in a run

1. **Debate.** The contract of a flow (`docs/job-flows.md`) also lists `formalProperties`:
   `{ id: "FP-1", statement, theorem, signature?, requirementIds, codeRefs }`, or says why there is
   nothing to prove. Every property needs a contract test that covers it.
2. **Agreement.** Once the Critic agrees, the properties are proved before the contract is locked. Nobody
   codes the flow before that; other flows are not held up.
3. **Prover ⇄ proof gate.** A prover agent writes the model in `formal/flows/<flow>/src` with the
   `ade_antt_check` tool. After each turn ADE itself, never trusting the agent:
   - restores `antt-project.json` (mounts, extensions, axioms) if it was edited;
   - runs `antt report src --declared` (no holes allowed), with a cache private to the run;
   - refuses axioms outside the approved list;
   - checks that every approved theorem exists, with the approved signature when one was given;
   - locks each statement (`antt type` output, sha256) the first time it is proved, and
     reports any later change as `tampered`;
   - when the model is accepted, locks the whole model too: sha256 of every file under
     `formal/src` (`modelHash`). The final recheck compares against it.
     A statement prints the same after a definition it mentions changes (`MAX = 3` → `5`), so
     the statement hash alone would not catch that.
   Refusals go back to the prover as a fix turn, up to *max proof attempts*; after that
   the flow goes back to its debate with what AnTT said. When AnTT cannot run at all, the flow asks you.
4. **Code.** The coder may read the locked model and check it with `ade_antt_check`, but not change it. When the
   contract tests pass, every property they cover counts as `property_tested`.
5. **Final gate.** ADE rechecks the model into an **empty cache**, runs `antt-core --show`
   (the proved kernel) per theorem, captures `antt print --standalone`, and shows the
   traceability table: Requirement → Property → Theorem → Proof → Kernel → Code conformance.

## Tie to the code

| Level | Meaning |
|---|---|
| `none` | proved about the model only |
| `property_tested` | the contract test for this property passed on the real code |

## Guards

- Only the prover of a flow may edit its model; the permission hook denies other ADE agents' file
  edits under the model folder, and everyone's edits to
  `antt-project.json`. Shell edits are not parsed, but the statement and model hashes catch them.
  The hook only sees requests that the provider asks permission for. With
  `agentPermissionMode: autonomous` (the default), agents run in their bypass mode and ask
  nothing, so the hook never fires. Only with `provider_default` do agents ask, so only then does the guard deny writes as they happen (`guarded` picks the same unattended mode as `autonomous` in `pickModeForRole`).
  In both modes the proof gate and the final recheck still catch tampering: the statement
  hashes and the model hash locked at the proof gate, the approved signature, the restored
  `antt-project.json`, and the axiom and hole checks.
- Each run has its own AnTT cache (`$PASEO_HOME/ade-antt-cache/<runId>`), deleted with the run;
  AnTT trusts its cache, so it is never shared.

## What a green run does and does not say

- It says: AnTT (and, at the final gate, the proved kernel) accepted proofs of the locked
  statements about the model, with no holes and only the approved axioms.
- It does not say the code is correct. The conformance column says how the code was tied
  to the model. It also inherits AnTT's trusted base and known holes (see AnTT's README and
  `docs/what-accepted-says.md`), and it is only as good as the statements: read the printed
  statement of each theorem in the run details before approving.

## Tests

```sh
npx vitest run                                   # unit + lifecycle tests with a stand-in antt
ANTT_BIN=…/antt ANTT_LIB=~/antt-lib npx vitest run tests/formal.test.ts tests/formal-antt.integration.test.ts
```

The second line runs the whole lifecycle and the proof gate against the real `antt` and
`antt-core`, on the model from [the spike](antt-spike.md).

## Live-app verification

The manual checklist for a real Paseo app and a real LLM provider is in `docs/formal-verification-live-checklist.md`. Live runs with real Claude agents (2026-12-20) passed every item, including the UI check by screenshot. They found and fixed five problems: tool output hidden from the prover, the final-gate table markdown, definition changes after the proof (now caught by the model source lock), the run-list badge being cut off, and the table overflowing on compact screens.
