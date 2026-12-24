# ADE's own formal model (AnTT)

A model of ADE's run scheduler, gate policy, circuit breaker and commit types, with machine-checked proofs in [AnTT](../docs/antt-spike.md). It found six bugs in the first version of this code (starvation, gate overrides, auto-approval without review, partial `full_auto` results, missed commit-type aliases, a non-idempotent `acquire`). The fixed code was proved again, and a later round found that RPC jobs skipped the gate-policy cap.

| Module | Models | Code |
|---|---|---|
| `src/Scheduler.antt` | `RunScheduler`: slots, waiting order (score = priority + 10 if resumed + passes/2, then queue time, then arrival), pause, abort, forget; also the order of the breaker's pause and the slot release | `server/scheduler.ts`, `server/debate-engine.ts` (`recordOutcome`, `forget`) |
| `src/Gate.antt` | gate policies, how a job's config is built (`prepareJob`), the cap for non-UI jobs, "green" (including quality gates), the final status without a final gate, delivery needing green gates or a person's approval | `server/scheduler.ts` (`gatePolicyConfig`, `capGatePolicy`, `withoutGateFields`), `server/engine/job-intake.ts` (`prepareJob`), `server/debate-engine.ts` (`isRunGreen`, lifecycle), `server/gates/quality-gates.ts` (`gatesOk`, `deliveryAllowed`) |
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
- **G1–G3, G6–G16:**
  - `full_auto` never waits and `manual` always waits.
  - A job's gate fields always equal its policy's (G6), and its gates never time out (G6b).
  - Green means every code task has an approved review (G7, G8) and every enabled quality gate passed (G15: all gates disabled ⇒ green is unchanged).
  - Without a final gate, a run is completed only if all its tasks completed and the gates are green (G9).
  - A commit happens only with green gates or a person's final-gate approval; a failed gate with neither never reaches delivery (G16).
  - Jobs not from the UI never exceed the cap (G10, G10b), including RPC calls without a source (G11).
  - The project, template and job layers never change a job's gate fields; other fields resolve job > template > project > base (G12). The requested policy is job > template > project > default (G13), and a non-UI job stays capped even when its project asks for `full_auto` (G14).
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
- Gate policy, green and commit-type changes are not compared automatically; update `src/Gate.antt` / `src/CommitType.antt` together with the code. `tests/proofs-model.test.ts` holds their TypeScript side.
- Renaming or removing a headline theorem: update `HEADLINE_THEOREMS` in `tests/proofs.antt.test.ts`.
- Comments in the `.antt` files cite TypeScript line numbers as of the version that was modeled; they drift.

## Assumptions and what is not modeled

- Each scheduler method is one atomic step (true in single-threaded JavaScript). Run ids and priorities are naturals, and `queuedAt` strings share one ISO format.
- Not modeled:
  - async ordering of promises and abort listeners;
  - which lifecycle phases acquire and release a slot (checked by reading `executeRunLifecycle`);
  - the breaker threshold changing at runtime;
  - `findFileConflicts`, `inferCommitType`, delivery and the secret-file filter (tested in `tests/continuous-extras.test.ts`);
  - `updateRun` changing gate fields of a finished run.
