# Formal models of past ADE runs

Each ADE run with formal verification writes its AnTT model to `formal/` in its own worktree:
`antt-project.json`, `src/*.antt` and `conformance/task-N.json`. Every run uses the same file
names, so models collide when runs are merged. Each model is kept here, unchanged, in a
folder named after its run:

| Folder | Run |
|---|---|
| `ade-mxybt6c6-0razr/` | Phase 2: Kanban, per-project config, memory registry |
| `ade-mxyo3lkr-0vwjr/` | Quality gates: deslop, e2e, AnTT spec gate, setup agent |
| `ade-mxyo5wvt-dampt/` | 6 run slots, ordered linked jobs, quota fallback |
| `ade-mxzjy5gg-vuu6k/` | MEM-1: Graphify `/mcp` URL, per-project Hindsight bank |

Code comments, docs and tests written by these runs still say `formal/src/Lib.antt` or
`formal/conformance/task-N.json`. Those paths mean the files in the run's folder above.

ADE checks and hashes only `formal/src` of the run in progress, so these folders do not affect
new runs. To check one again:

```sh
cd formal/runs/ade-mxyo5wvt-dampt && antt check src
```
