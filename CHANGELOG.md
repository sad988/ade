# Changelog

Notable changes to the ADE plugin. Versions follow [Semantic Versioning](https://semver.org/);
while the version is below 1.0.0, a minor bump may change behavior or settings. How to cut a
release: [docs/releasing.md](docs/releasing.md).

## [Unreleased]

## [0.1.0] - 2026-12-25

First numbered version. Settings schema: v10. Requires Paseo 0.21.5 or later.

### Added

- Debate loop (proposer, critic, synthesizer), plan and final approval gates, and execution in git worktrees.
- Forum Mode: per-part review and an auto-scaling worker pool.
- Continuous Mode: run queue, job intake (UI, agent tool, inbox folder, JSON/CSV/Markdown import), runs that
  resume after a restart, local commits and a daily digest.
- Ordered linked jobs, up to six runs at once by default, and model fallback when a provider quota runs out.
- Formal verification with AnTT, and a proved model of ADE's own scheduler and gates (`proofs/`).
- Quality gates: deslop, e2e and the AnTT spec gate, with an installer agent for their tools.
- Kanban board with drag and drop, per-project settings, and a Vietnamese interface.
- Mobile interface: bottom navigation, sheets and the mobile Kanban.
- `npm run lint`: `deslop-please` on this repository. Existing debt is listed in `deslop.allow`; new debt fails.
- `npm run check`: typecheck, lint and tests in one command.

### Changed

- `server/debate-engine.ts` is split for the first time: agent turns, run config, job intake, the inbox poller,
  delivery, run dependencies and run workspaces now live in `server/engine/`. Behavior is unchanged.

### Fixed

- Long agent turns are no longer cut off while the agent is still working.
- Claude's named usage limits are recognized as an exhausted quota.
- A final-gate revision runs unfinished tasks again.
- Local commits work when a run renamed or deleted files with git, and include the run's own ADE worktree.
- Hindsight banks are looked up in the host's project table, never guessed from a directory name.
