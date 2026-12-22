# Spike: can a read-only (plan-mode) agent call ADE plugin tools?

Date: 2026-12-22. Run `ade-mxyo3lkr-0vwjr`, Paseo 0.21.x, provider `claude/claude-sonnet-5-5`.

This spike decides whether the AnTT **spec gate** formalizer — a read-only agent in
`plan` mode with `cwd` = the primary workspace — can call the plugin tools
`ade_antt_check` and the planned `ade_spec_write`. If it cannot, or the provider has
no plan mode, the spec gate is skipped with a notice and the natural-language formal
properties are kept.

## Setup

A standalone agent was created through the Paseo agent API with:

- `provider: claude/claude-sonnet-5-5`, `settings.modeId: "plan"` (Claude's read-only
  Plan Mode — the same mode `pickModeForRole` prefers for proposer/critic/synthesizer/reviewer);
- `cwd` = the run's primary workspace (this worktree);
- labels `ade/tools=true`, `ade/role=formalizer`, `ade/run=ade-mxyo3lkr-0vwjr`,
  `ade/formal=true`, `ade/memory=false` — exactly what the spec gate will set;
- a prompt instructing it to call `ade_read_doc` and `ade_antt_check {"command":"check"}`
  and report the results, with no file edits.

The ADE `agent.open.before` hook attached the tools (`ade_read_doc`, and
`ade_antt_check` because the run has a formal model and `formalizer` is not in the
debate-role exclusion list). Both tools were deferred behind ToolSearch, as usual.

## Result: PASS — plugin tools are callable from plan mode

| Tool | Called | Permission prompt | Result |
|---|---|---|---|
| `ade_read_doc` (`package.json`) | yes | yes (`kind: "tool"`, `mcp__paseo__ade_read_doc`) | succeeded, full file content returned |
| `ade_antt_check` (`{"command":"check"}`) | yes | yes (`kind: "tool"`, `mcp__paseo__ade_antt_check`) | call executed; returned "This ADE run has no formal model" (see below) |

Two findings matter for the implementation:

1. **Plan mode does not block plugin tool calls.** Every plugin tool call surfaced a
   normal `kind: "tool"` permission request. In a real run the ADE
   `agent.permission.before` hook auto-approves these for registered run agents
   (non-file-mutating tool, no out-of-scope path), so the formalizer will not stall —
   **but only if `findRunByAgentId` resolves it**. The spike agent was not registered
   in the run's executions/debate messages, so the hook did not fire and the prompts
   had to be approved by hand. The spec-gate implementation must therefore record the
   formalizer's agent id where `findRunByAgentId` (or an equivalent lookup used by the
   permission hook and the `ade_spec_write`/`ade_antt_check` tools) can find it.
2. **`ade_antt_check` resolves the run via `findRunByAgentId(agent.id)`**, not via the
   `ade/run` label, so it answered "no formal model" for the unregistered spike agent.
   `ade_spec_write` must use the same registration (or the label) consistently.

No files were created or modified by the agent (verified: `git status` unchanged).
Two probe agents were used; the first (detached) was killed because permission
responses require a parent/descendant relation.

## Decision

**Run the spec gate** for providers with a plan mode (Claude `plan`, Antigravity
`plan`, Devin `plan` all exist on this host). Providers without a plan mode, or where
the formalizer cannot call the tools, skip the gate with a notice and keep the
natural-language `FP-*` statements.
