# Spike: can an LLM agent formalize an ADE invariant in AnTT?

Date: 2026-12-20. AnTT from `anthropics/rattle` (research preview), built locally with
`cargo build --release -p antt -p antt-core` (11 min on 12 cores, Rust nightly-2026-08-15).

## What was modeled

ADE's Forum Mode pipeline (`server/debate-engine.ts`, `executeSingleTask`): the executor
starts parts while the reviewer finishes per-part reviews in order, and part *k+2* may not
start before the review of part *k* is done. The model (`tests/fixtures/formal-pipeline/src/Pipeline.antt`)
is a state machine over two native naturals:

- `State = { started, reviewed }`, actions `start | review`;
- `step` ignores an action that is not allowed (the scheduler waits);
- `run` folds a list of actions over `init`.

Theorems proved for **every** interleaving of actions:

| Property | Theorem | Statement |
|---|---|---|
| FP-1 | `model.Pipeline.lag-bound` | `(acts : List Act) → (run init acts).started ≤ (run init acts).reviewed + 2` |
| FP-2 | `model.Pipeline.review-after-work` | `(acts : List Act) → (run init acts).reviewed ≤ (run init acts).started` |

## How it went (the agent was Claude, working from `skills/antt/SKILL.md` alone)

| Iteration | Result | Cause |
|---|---|---|
| 1 | `Parse` error | used `as` as a variable name (reserved word) |
| 2 | model checks, 1 hole | `step-inv s a h = ?goal` showed the goal |
| 3 | `step-inv` proved | `grind` closed both `cond` branches at once |
| 4 | all 11 declarations accepted, 0 holes, 0 axioms | induction lemma by clauses, main theorems by `omega` |

- Wall clock: cold check (36 std modules elaborated) 0.8 s; warm checks ~0.05 s.
- Empty-cache recheck plus `antt-core --show` (proved kernel): `passed`, `axioms: none`.
- One interesting slip the checker caught immediately; nothing needed a human.

## Findings that changed ADE's design

1. `antt report src --declared` gives everything the proof gate needs as JSON (`verdict`,
   `declared` names per module, `modules[].file`, `libraries[].sums.modules_with_holes`,
   `axioms`, `axioms_not_accepted`), so ADE parses no human-oriented text.
2. AnTT refuses any axiom not listed in `antt-project.json`'s `"axioms"`. ADE owns that file,
   restores it when an agent edits it, and the permission hook blocks edits to it.
3. Notes ("rests on N items admitted on trust…") go to stderr; stdout of `antt type` is the
   bare statement, so its hash is stable and is used to lock statements.
4. `antt nf` must run on the file of the module that declares the name: through `Lib.antt`
   it prints `‹private model.Pipeline.State.started›` instead of `started`. Differential
   tests and the agent tool resolve the module file from the qualified name.
5. `antt print --standalone` prints the whole closure (157 KB here) and the asked-for item
   last, so ADE keeps the tail; `antt-core --show` output is shorter and states what the
   theorem rests on, so ADE stores that too.

## Assessment

For small state-machine invariants over naturals, booleans and lists, an agent following
the skill file proves them in a handful of iterations, and every mistake is reported
precisely by the checker. This is one model, not a benchmark: harder properties (real
arithmetic, concurrency beyond interleavings, unbounded data) will need more attempts or
a human. ADE therefore caps attempts (`maxProofAttempts`) and reports failures instead of
weakening statements.
