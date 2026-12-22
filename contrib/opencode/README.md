# OpenCode HPC panel

An optional OpenCode plugin (server + TUI parts) that adds an **HPC** section to
the session sidebar: per campus, the occupancy of the selected partition (cores
allocated / capacity, with a block bar), the running jobs grouped by user and
name (QoS, name, time limit, elapsed, cores, nodes, cost spent so far), the
queued jobs with their reason, and a cost line.

```
▾ HPC
  ▾ Yungu · douwj ▾         0%  ░░░░░░░░   0/320
    idle — 0/320 cores
    cost  0c × free  =  ¥0.00  ·  last poll 1m ago
  ▾ Yunqi · douwj ▾        97%  ███████░ 622/640
    hanjiayue ×29  464c  huge  F_01_A10_W40  UNLIMITED  11h41m  ¥0.00  douwj03–10
    shaoyiran ×16  128c  normal  x565_5k_A0B  8h00m  1h20m  ¥0.00  douwj01–04
    pending  anfeng  1c  normal  MATLAB_Job  UNLIMITED  (QOSMaxJobsPerUserLimit)
    cost  622c × free  =  ¥0.00  ·  14 queued  ·  last poll 1m ago
```

## What it needs

- `oathpass` installed (a release; see the top-level README) and
  `~/.config/oathpass/config.json` with one or more profiles, at least one of
  them using `oathpass sockpath` (the multiplexed master).
- On this machine, the optional files `~/.config/opencode/hpc-rates.json`
  (rates, `null` where unknown) and `~/.config/opencode/hpc-default` (per-campus
  default partition, e.g. `{"Yunqi": "douwj", "Yungu": "douwj"}`). Without
  them the panel still works: the rate column says unknown and the partition
  chooser lists whatever the cluster reports.

## Install

Add this directory to the `plugins` list in `~/.config/opencode/opencode.json`:

```json
{
  "plugins": ["~/GitHub/oathpass/contrib/opencode"]
}
```

(an absolute path or a `./`-relative path; the docs' `plugins` array accepts
local directories). Loading it adds both parts — the server that polls and the
TUI that draws.

## How the connection is kept — and why it is cheap

The server part runs once inside the OpenCode background service. At startup it
ensures each campus's **oathpass master** (`oathpass --profile NAME sockpath`):
one ssh connection and **one OTP per campus**, only when no master is alive.
Every 2 min it runs `squeue -p <partition> -t RUNNING,PENDING` over that same
connection with `ssh -S <socket> -o BatchMode=yes` — a new channel on the
existing, authenticated connection, with no login, no OTP and no port probe.
The TUI never runs ssh; it only reads the snapshot the server writes
(`~/.cache/opencode/hpc-usage.json`) every 2 s.

If the master dies, `BatchMode=yes` makes ssh fail instead of prompting; the
panel shows one `disconnected — last snapshot HH:MM` line and reopening the
master (the only action that spends an OTP) waits for the backoff 5 → 15 → 30
minutes, or an explicit **HPC: refresh usage**. The `hpc-refresh` file wakes the
poller at once when the TUI changes the partition.

## Choosing a partition

Click the `campus · partition ▾` label in a subsection, or run the palette
command **HPC: choose partition**. The chooser lists the live partition names
from `scontrol show partition` merged with the local rates file, so any
partition the cluster has is selectable. The choice is remembered in the TUI's
storage (`hpc.partitions`) and written to
`~/.cache/opencode/hpc-selection.json`, which the server reads on its next
cycle. The whole HPC section collapses on the header click, and each campus
subsection on its arrow; both states persist (`hpc.view`).

## Cost

Per running job: `cores × rate × ceil(elapsed hours)` (Slurm bills allocated
cores per started hour); the campus total is the sum. `¥0.00` when the rate is
zero (the group's free `douwj`), `unknown` when the partition has no rate in
`hpc-rates.json`. Queued jobs show no cost until they run. Rates come from
`hpc-rates.json`; nothing is compiled in.

## Layout and tests

| file           | what                                                                                               |
| -------------- | -------------------------------------------------------------------------------------------------- |
| `server.ts`  | OpenCode server part: master ensure, 2 min poller, snapshot cache, selection/refresh watch, backoff |
| `tui.tsx`    | OpenCode TUI part: `sidebar.content` slot, partition dialog, palette commands                    |
| `shared.mjs` | pure commands/parsers/aggregation — no OpenCode or network; tested offline                        |
| `test.mjs`   | `node test.mjs`, or `BUN_BE_BUN=1 opencode test.mjs`                                           |

The plugin is ignored by the C build: `make`, the five release targets and the
CI matrix are unchanged.
