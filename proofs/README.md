# ADE's own formal model (AnTT)

A model of ADE's run scheduler, acceptance of results, circuit breaker and commit types, with machine-checked proofs in [AnTT](../docs/antt-spike.md). It found six bugs in the first version of this code (starvation, gate overrides, auto-approval without review, partial `full_auto` results, missed commit-type aliases, a non-idempotent `acquire`). The fixed code was proved again, and a later round found that RPC jobs skipped the gate-policy cap. Gate policies are gone since settings v14; the model now covers when a result may be accepted without a person.

| Module | Models | Code |
|---|---|---|
| `src/Scheduler.antt` | `RunScheduler`: slots, waiting order (score = priority + 10 if resumed + passes/2, then queue time, then arrival), pause, abort, forget; also the order of the breaker's pause and the slot release | `server/scheduler.ts`, `server/debate-engine.ts` (`recordOutcome`, `forget`) |
| `src/Gate.antt` | "green" (flows, final tests, proofs, quality gates), when a result is accepted without a person, delivery needing green gates or a person's approval | `server/debate-engine.ts` (`isRunGreen`, lifecycle), `server/gates/quality-gates.ts` (`gatesOk`, `deliveryAllowed`) |
| `src/Breaker.antt` | the consecutive-failure counter | `server/debate-engine.ts` (`recordOutcome`) |
| `src/CommitType.antt` | `normalizeCommitType`, the title prefix | `shared/contracts.ts`, `server/continuous-extras.ts` |

## Main theorems

- **S1a, S1b, S1c:** no operation starts a run past the limit; `active ≤ limit` holds unless the limit is lowered below the active count, in which case runs drain (S1d).
- **S2:** a paused queue starts only resumed runs and runs started from the New Run form.
- **S3:** the run that starts has the highest score among the waiters allowed to start.
- **S4, S4c:** a run waiting at a gate holds no slot. **S5:** no slot stays free while an eligible run waits.
- **I1, I2:** `acquire` of a waiting run changes nothing; there is at most one waiter per run.
- **L1–L3 (liveness):** with the queue running, a waiting run with base score *b* (priority + 10 if resumed) starts within 2·(20 − *b*) starts plus the number of waiters still ahead of it once it has aged. The bound is tight. It counts starts, not time, and is not first-come-first-served. **L4:** the round-1 starvation cases end.
- **B1, B2:** the breaker trips at its threshold, and pauses the queue before the failed run's slot is freed.
- **G1–G3, G7, G8, G15, G16, G17:**
  - A green result with no open question, no file conflict and no bent rules never waits for a person (G1); an open question always waits (G2).
  - A flow that bent the rules (weakened a test or edited a file outside every contract) always waits for a person, even when green (G17).
  - Without a person only a green result with no file conflict and no bent rules is accepted (G3), so it was tested (G8).
  - Green means every flow and the final tests passed, every property is proved (G7) and every quality gate passed (G15).
  - A commit after a failed gate needs a person's approval (G16).
- **C1–C5:** normalization is idempotent; the title-prefix regex accepts exactly the words `normalizeCommitType` accepts, and strips them.

## How it is checked

`tests/proofs.antt.test.ts` runs with every `npm test` when AnTT is available. It finds AnTT through `ANTT_BIN` and `ANTT_LIB` (plus `ANTT_CORE_BIN`), or else through the AnTT paths in ADE's own settings; otherwise it is skipped. It runs three checks:

1. `antt check src` of a copy of this folder, with an empty cache. Every declaration must be admitted, with no hole and no axiom.
2. `antt-core` (the proved kernel) re-checks the headline theorems; none may rest on an axiom.
3. A differential test: 400 random operation traces (12,000 steps) run on the real `RunScheduler` and on the model (`antt nf`). After every step, the active set and the waiting order must be equal.

`tests/proofs-model.test.ts` runs the same theorems and the old counterexamples on the TypeScript, and needs no AnTT.

```sh
npm run test:proofs                                  # both files
ANTT_BIN=… ANTT_LIB=… npx vitest run tests/proofs.antt.test.ts
ADE_PROOFS_TRACES=2000 npm run test:proofs           # more random traces
```

There is no `antt-project.json` here, because the library path depends on the machine; the test writes one into its temporary copy. To work on the model by hand, copy `src/` into a folder with a project file like the one `expectedProjectFile` in `server/formal.ts` writes: library name `adeself`, `std` and `native` mounted from the AnTT library, native extension `nat`, no axioms. Then run `antt check --allow-holes src/Scheduler.antt`.

## When you change the code

- A change to `server/scheduler.ts` that the model does not describe fails the differential test. Update `src/Scheduler.antt` to match, re-prove what breaks, and keep `antt check` free of holes.
- Acceptance, green and commit-type changes are not compared automatically; update `src/Gate.antt` / `src/CommitType.antt` together with the code. `tests/proofs-model.test.ts` holds their TypeScript side.
- Renaming or removing a headline theorem: update `HEADLINE_THEOREMS` in `tests/proofs.antt.test.ts`.
- Comments in the `.antt` files cite TypeScript line numbers as of the version that was modeled; they drift.

## Assumptions and what is not modeled

- Each scheduler method is one atomic step (true in single-threaded JavaScript). Run ids and priorities are naturals, and `queuedAt` strings share one ISO format.
- Not modeled:
  - async ordering of promises and abort listeners;
  - which lifecycle phases acquire and release a slot (checked by reading `executeRunLifecycle`);
  - the breaker threshold changing at runtime;
  - `findFileConflicts`, `inferCommitType`, delivery and the secret-file filter (tested in `tests/continuous-extras.test.ts`).
