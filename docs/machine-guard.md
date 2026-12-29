# Keeping the machine alive

On 2026-12-27 one Vitest run with 10 workers took about 21 of 30 GB. RAM and swap ran out and the machine hung from 15:34 to
18:17. The kernel killed small programs first; when it reached a test worker, systemd stopped all of Paseo with it
(`OOMPolicy=stop` is the default of a scope). Two layers prevent that.

## 1. ADE holds work back (`server/machine-guard.ts`)

Every agent turn, check command and quality gate of ADE passes one gate first.

| Free memory | What happens |
|---|---|
| over 40% | starts at once |
| 15–40% | starts, 10 s apart |
| under 15%, or everything stood still for memory over 10% of the last 10 s | waits until 22% is free; the job log and "Đang chạy" say so |

- "Free" is that of the machine or of Paseo's own memory cap (layer 2), whichever is tighter.
- After 15 minutes one waiter goes on if the machine is not struggling and over 5% is free, since idle agents may hold the memory.
- Running work is never ended. The queue (`RunScheduler`) is unchanged: a job that waits here keeps its slot.
- Checks and new ADE agents get at most 2 Vitest workers, or 1 when less than two fit (2.5 GB per worker). Vitest 4 reads
  `VITEST_MAX_WORKERS`; Vitest 3 reads only `VITEST_MAX_FORKS` and `VITEST_MAX_THREADS`, so ADE sets all three. A lower number that you
  set in the environment of Paseo stays. A command that passes `--maxWorkers` itself is not limited.
- A check that fails while the kernel kills a process of Paseo for lack of memory runs once more with half the workers.
- Outside Linux nothing is held back.

## 2. The kernel caps Paseo (`scripts/install-memory-limit.sh`)

Layer 1 does not see what an agent starts within a turn, nor agents outside ADE. The script writes a systemd user drop-in for the
scope of the Paseo desktop app: `MemoryMax`, `MemorySwapMax=2G`, `OOMPolicy=continue`. Past the cap the kernel kills a process
inside Paseo, as a rule the biggest, and Paseo goes on. Needs no root; it counts at once and after every start of Paseo.

The cap is worked out when the script runs: the RAM, less what runs outside Paseo at that moment, less 3 GB, within 40–65% of the
RAM. It does not follow later changes by itself: run the script again when much more or less runs beside Paseo.

```sh
scripts/install-memory-limit.sh          # auto; or fixed: scripts/install-memory-limit.sh 18G 1G
scripts/install-memory-limit.sh --remove
systemctl --user show 'app-Paseo-*.scope' -p MemoryMax,MemoryCurrent,OOMPolicy
```
