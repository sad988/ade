# Forum Mode — live-app verification checklist

This checklist covers the behaviour that automated tests cannot prove on their own: a real Paseo app, a real provider, and a real run. It is a manual procedure. Every item is delivered as **PENDING** and must be executed and recorded by a person before it can be marked PASS or FAIL.

Scope and claims are taken from the **Forum Mode** section of `OVERVIEW.md` and from the ADE Forum Mode hardening specification. Automated coverage is referenced by test name; those tests live in `tests/forum-scaling.test.ts`, `tests/forum-pipeline.test.ts`, and `tests/forum.test.ts`.

## 1. Preconditions

All of the following must hold before any item is run. If one does not hold, every item that depends on it is **BLOCKED** with the reason written in the result column.

- **Paseo ≥ 0.21.5** is installed and running on the host daemon (`@getpaseo/plugin` 0.21.5 is the plugin API version this build targets).
- **ADE plugin reloaded** from the build under test (the commit that contains Forum Mode hardening), so the running app does not use an older bundle.
- **At least one enabled provider with a selectable model** on the host daemon. Check it in Paseo settings before starting a run.
- **A scratch git workspace**: a throwaway repository, initialised with at least one commit, used only for the smoke run. Do not use a repository with uncommitted work of your own.
- **Paseo daemon home** located, so `ade-runs.json` can be read for evidence. Read it only; never edit it.

## 2. Smoke-run setup

Use this exact setup for items 1–5 so that the results are comparable.

1. Create a new run in ADE with the scratch git workspace as its target (role `full`, primary).
2. Goal: any small, self-contained change, for example "add two independent files `a.txt` and `b.txt`". The two tasks must not depend on each other.
3. Settings: `scalingMode` = `auto`; `maxAutoConcurrency` ≥ 2 (default `6` is fine); `maxReviewCycles` = `1`; `autoCreateWorktree` on.
4. **Plan check before approval.** At the plan gate, confirm the proposed plan has exactly:
   - 2 tasks (call them task A and task B),
   - each task split into 2 parts (`parts` = 2),
   - no dependency between task A and task B.

   The plan view may not show parts. If it does not, record "parts not visible at plan gate" and verify the part ids on the task-thread posts after execution starts (each task must show two distinct `partId` values).
   - If the plan does not match, do **not** approve. Send revision feedback at the plan gate (OVERVIEW.md: the plan gate accepts revision feedback) describing the required 2 × 2 independent shape.
   - If it still does not match after one revision, cancel the run and start a new smoke run. Do not proceed with a different shape, because the items below assume it.
5. Approve the plan and let the run proceed to the final gate. Do not change settings during the run.
6. Open the **Forum** tab in run details and keep it visible for the whole run. Take screenshots where indicated in the items; record their paths.

Record the `runId` immediately. Every evidence row below uses that same `runId`.

## 3. Result definitions

| Result | Meaning | What is required |
| --- | --- | --- |
| **PASS** | The behaviour was observed exactly as the item states. | Every evidence field in the item's table filled, or marked `n/a` with a reason. |
| **FAIL** | The behaviour was observed and does not match the item. | The same evidence as PASS, plus a short description of the mismatch. A FAIL must be raised as a bug. |
| **BLOCKED** | The item cannot be run because the app, a provider, a client for the required RPC, or a required legacy run is unavailable. | A written reason naming the missing precondition. |
| **PENDING** | The item has not been run. | Nothing. This is the only valid result for an item that has not been executed. |

Rules:

- PASS and FAIL **require evidence**. An observation not backed by the evidence fields is recorded as PENDING, not PASS.
- BLOCKED must name the missing precondition, for example "no provider with a model enabled", "no pre-d987926 run exists in the Paseo daemon home", or "no Paseo plugin RPC client available to invoke `ade.forum.post`".
- Items are independent. A BLOCKED item does not block the others unless its preconditions are shared.

## 4. Evidence fields

Field sources are the stored shapes in this build: `AdeRun` (run record, in `ade-runs.json`), `ForumThread`, and `ForumPost` (`shared/forum.ts`, `shared/contracts.ts`). **Forum posts have no `updatedAt`.** The `updatedAt` field is therefore taken from the run record.

| Field | Source | Notes |
| --- | --- | --- |
| `runId` | run record (`id`) | Required for every item. |
| `threadId` | post `threadId` (or thread `id`) | `Debate & specification`, a task thread, or `Run coordination`. |
| `postId` | post `id` | `n/a` when the item produces no post (items 5 and 6). |
| `status` | post `status` | `running` / `completed` / `failed`. For run-level rows (items 5, 6) record the run `status` and label it `run status`. |
| `verdict` | post `verdict` | e.g. `APPROVED`, `CHANGES_REQUESTED`, `ERROR`; `n/a` when the post has no verdict. |
| `createdAt` | post `createdAt` (run-level rows: run `createdAt`) | As stored. |
| `finishedAt` | post `finishedAt` | Set when the post completes or fails; `n/a` while running. |
| `updatedAt` | run record `updatedAt` | Always the run record's value, read before and after the step. |
| `consumedAt` | post `consumedAt` | Human replies only (item 4); `n/a` otherwise. |
| `screenshotPath` | optional | Local path to a screenshot of the item's key view. Write `none` if not taken. |

## 5. Checklist

| # | Item | Result | Mapped automated tests |
| --- | --- | --- | --- |
| 1 | Live running → completed posts | PENDING | `forum-pipeline: posts transition running to completed`; `forum-pipeline: parallel tasks run concurrently` |
| 2 | The part-1 review overlaps executor part 2 | PENDING | `forum-pipeline: part review overlaps next executor part` |
| 3 | Run coordination shows peak posts plus one drained post | PENDING | `forum-scaling: posts once per new peak and once on drain`; `forum-scaling: dependency fan-out announces each new peak`; `forum-scaling: diamond does not announce shrink`; `forum-scaling: fixed mode posts nothing`; `forum-scaling: cancel during last in-flight turn has no drain post`; `forum-scaling: drain counts completed and failed from fresh state`; `forum-pipeline: parallel tasks run concurrently` (peak of 2 running tasks) |
| 4 | Human reply during part 1 is picked up by part 2; reply after last part start is not guaranteed | PENDING | `forum-pipeline: human reply injected exactly once` |
| 5 | Reply is rejected on a finished run | PENDING | `forum-pipeline: replies rejected on terminal run` |
| 6 | A run from before Forum Mode opens with an empty forum | PENDING | `defaults forum for legacy runs and keeps thread roots when trimming` (`tests/forum.test.ts`) |

Mapping notes:

- The `forum-scaling:` and `forum-pipeline:` tests are added by the sibling task (`tests/forum-scaling.test.ts`, `tests/forum-pipeline.test.ts`). They do not exist in this worktree yet; re-check each name against those files once that task is merged.
- The legacy test name was verified in `tests/forum.test.ts` at `HEAD`.

### Item 1 — Live running → completed posts

**Steps**

1. Start the smoke run (section 2). Open the **Forum** tab.
2. For task A part 1 and task B part 1, find the executor post while it is executing. It must show `đang soạn…` (status `running`).
3. When each turn finishes, the same post must change to `completed` with a summary and a body.

**Pass criterion**: for both tasks, the part-1 executor post is `running` while executing and `completed` afterwards, with `finishedAt` set and not earlier than `createdAt`. Additionally, the task A and task B part-1 executor posts must overlap in time: each one's `createdAt` is earlier than the other's `finishedAt` (`forum-pipeline: parallel tasks run concurrently`).

| threadId | postId | status (running) | status (after) | createdAt | finishedAt | updatedAt (run) | verdict | screenshotPath |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| task A thread | | | | | | | | |
| task B thread | | | | | | | | |

`runId`: ______

**Result**: PENDING

### Item 2 — The part-1 review overlaps executor part 2

**Steps**

1. In task A's thread, locate the executor **part 2** post and note its `createdAt` and `finishedAt`.
2. Locate the **part-1 reviewer** post for task A (its critique replies to the part-1 executor post).
3. Compare the two.

**Pass criterion**: the part-1 reviewer post's `createdAt` is earlier than the executor part-2 post's `finishedAt`, and the reviewer post is not `running` after the executor part-2 post has finished. This shows the review ran while part 2 was executing.

| threadId | postId | status | verdict | createdAt | finishedAt | updatedAt (run) | screenshotPath |
| --- | --- | --- | --- | --- | --- | --- | --- |
| task A thread (executor part 2) | | | n/a | | | | |
| task A thread (reviewer part 1) | | | | | | | |

`runId`: ______

**Result**: PENDING

### Item 3 — Run coordination shows peak posts plus one drained post

**Steps**

1. Open the **Run coordination** thread.
2. Confirm that a status post appears each time the worker pool reaches a new peak. Each must read `Auto-scaled worker pool to N (started: …; queued ready: Q; running=R, cap=C).`
3. Confirm there is no extra post when the pool shrinks or returns to a level at or below its peak.
4. After the last task finishes, confirm exactly one post: `Worker pool drained: X completed, Y failed (peak N).` X + Y must equal the number of tasks (2).

**Pass criterion**: one post per new peak, no shrink posts, and exactly one drained post with X + Y = 2 and N equal to the peak in the last peak post.

| threadId | postId | status | verdict | createdAt | finishedAt | updatedAt (run) | screenshotPath |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Run coordination (peak post 1) | | | n/a | | | | |
| Run coordination (peak post 2, if any) | | | n/a | | | | |
| Run coordination (drained post) | | | n/a | | | | |

Observed values: peak N = ____; X = ____; Y = ____.

`runId`: ______

**Result**: PENDING

### Item 4 — Human reply during part 1 is picked up by part 2; a reply after the last part is not guaranteed

**Steps**

1. Wait until task A's part-1 executor post shows `đang soạn…`.
2. While it is still running, post a reply to **task A's thread** using the **Reply** action in the Forum tab. That action calls `ade.forum.post` on an active run. The body must contain a unique token, for example `REPLY-<runId>-A1`.
3. Wait for executor part 2 of task A to start and finish.
4. Read the reply's stored `consumedAt` from `ade-runs.json`.
5. Separately, after executor part 2 of task A has started, post a second reply to task A's thread (token `REPLY-<runId>-A2`). Record it as a note only: pickup by a later turn is **not guaranteed**. Do not mark this step PASS or FAIL on pickup.

**Pass criterion** (for reply 1 only). The reply is stored with `consumedAt` set, and the timestamps place the pickup between the two executor turns:

- reply 1 `createdAt` is between task A part-1 executor `createdAt` and `finishedAt` (posted while part 1 was running);
- task A part-1 executor `finishedAt` ≤ reply 1 `consumedAt` ≤ task A part-2 executor `createdAt`.

Consumption is recorded when the next turn's prompt is built, immediately before that turn's post is created, so `consumedAt` falls just before part-2 `createdAt`. A `consumedAt` after part-2 `createdAt`, or unset, is a FAIL for reply 1.

| threadId | postId | status | verdict | createdAt | finishedAt | consumedAt | updatedAt (run) | screenshotPath |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| task A (part-1 executor) | | | | | | n/a | | |
| task A (reply 1, `REPLY-…-A1`) | | n/a | n/a | | n/a | | | |
| task A (part-2 executor) | | | | | | n/a | | |
| task A (reply 2, `REPLY-…-A2`, note only) | | n/a | n/a | | n/a | | | |

`runId`: ______. Note for reply 2 (record `consumedAt` as observed, no PASS/FAIL): ______

**Result**: PENDING

### Item 5 — Reply is rejected on a finished run

**Steps**

1. Wait for the smoke run to reach a terminal state (`completed`, `failed`, or `canceled`).
2. The **Reply** action is hidden on terminal runs (`ForumView` `canReply` is false). Send the request directly as a call to the `ade.forum.post` RPC, with input `{ runId, threadId, body }`, using a Paseo plugin RPC client on the test host, targeting any thread of the finished run. If no such client is available, this item is **BLOCKED** with the reason "no Paseo plugin RPC client available to invoke `ade.forum.post`".
3. Confirm the call returns an error and that no new post appears in the thread.

**Pass criterion**: the call returns an error naming the terminal status, and the thread's post count and the run `updatedAt` are unchanged.

| threadId | postId | status (run status) | verdict | createdAt | finishedAt | updatedAt (run, before) | updatedAt (run, after) | screenshotPath |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| target thread | n/a (rejected) | | n/a | n/a | n/a | | | |

Error text returned: ______. Thread post count before/after: ______ / ______.

`runId`: ______

**Result**: PENDING

### Item 6 — A run from before Forum Mode opens with an empty forum

**Preconditions**: a run that was created before commit `d987926` must already exist in the Paseo daemon home. If no such run exists, this item is **BLOCKED** with the reason "no pre-d987926 run exists in the Paseo daemon home". Do not create one by editing `ade-runs.json`, and do not fabricate one.

**Steps**

1. Open the existing pre-d987926 run from the run list.
2. Open the **Forum** tab.
3. Confirm the forum shows no posts and that the legacy **Debate** and **Execution** tabs remain available.

**Pass criterion**: zero posts and zero threads are shown in the Forum tab, and the legacy tabs are present.

| threadId | postId | status (run status) | verdict | createdAt (run) | finishedAt | updatedAt (run) | screenshotPath |
| --- | --- | --- | --- | --- | --- | --- | --- |
| none expected | n/a (0 posts) | | n/a | | n/a | | |

`runId` of the legacy run: ______

**Result**: PENDING

If, when this item is run, no pre-d987926 run exists, record the result as BLOCKED with the reason above (see section 3).
