# OpenCode HPC panel

An optional OpenCode plugin (server + TUI parts) that adds an **HPC** section to
the session sidebar: per campus, the occupancy of the selected partition (cores
allocated / capacity, with a cell-painted bar: full cells use the bar colour as background, the boundary cell blends the bar colour toward the shadow track, and empty cells use the shadow track — every cell is the same full height), the running jobs grouped by user and
name (QoS, name, time limit, elapsed, cores, nodes, cost spent so far), the
queued jobs with their reason, and a cost line.

```
HPC                      last poll 10s ago ↻
  ▾ Yungu·douwj▾   30% ██▍      96/320
    ×2 xiamingyu H     16c douwj11
       run_A42.sh  7m  2h00m ¥0.00
    cost  32c × free  =  ¥0.00
  ▾ Yunqi·douwj▾   13% █        80/640
       anfeng     N     30c douwj01,03–04
       MATLAB_Job 4d21h   ∞  ¥0.00
       ³⁵ 韩嘉月  H    560c douwj01–10
       F_A10_800 5h26m  ∞  ¥0.00
    cost  33c × free  =  ¥0.00  ·  5 queued
```

Each running group is two aligned lines: **line 1** count badge / user / QoS / cores / nodes (`H` = huge in amber, `N` = normal in green; others are initials), **line 2** script (job name) / elapsed / time limit (`∞` = unlimited) / spent cost.  The count badge sits in the 2-column indent left of the owner column — the owner column does not move — with `×N` for a single digit and superscript digits (`³⁵`) for two digits.  Pending groups use line 1 count badge / user / QoS / cores / reason and line 2 script / limit / `queued`.
Columns are padded to the widest entry among the displayed groups so they line
up in the narrow sidebar; node ranges compress their prefix (`douwj01,03–04`).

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

## Names column (optional local aliases)

The first column is the job owner.  If a local, untracked file
`~/.config/opencode/hpc-names.json` maps an HPC username to a Chinese name
(`{"someone": "某人"}`), that alias is shown instead; usernames without an entry
fall back to the HPC username.  The column is exactly 8 terminal columns wide
(at most four CJK characters; longer entries are truncated with `…`).  The file
is machine-local — like the key — and is not part of the repository.

Clicking the `↻` at the right of the `last poll … ago` timestamp asks for an
immediate poll (the same thing as the palette command **HPC: refresh usage**).

## How the connection is kept — and why it is cheap

The server part runs once inside the OpenCode background service. At startup it
ensures each campus's **oathpass master** (`oathpass --profile NAME sockpath`):
one ssh connection and **one OTP per campus**, only when no master is alive.
Every 30 s it runs `squeue -p <partition> -t RUNNING,PENDING` over that same
connection with `ssh -S <socket> -o BatchMode=yes` — a new channel on the
existing, authenticated connection, with no login, no OTP and no port probe.
The TUI never runs ssh; it only reads the snapshot the server writes
(`~/.cache/opencode/hpc-usage.json`) every 2 s.

The campus profile may list several equivalent login ports. The working port is
remembered and tried first; if its master dies **or its login node answers but
the query fails** (for example Slurm not on `PATH` on that node), the plugin
rotates through the other configured ports until one works and then stays on
that port. An unreachable port costs only a TCP probe (no OTP); an
authentication failure stops the rotation and starts the 5 → 15 → 30 minute
backoff, so failover can never become an OTP retry loop. While every port is
unreachable the panel shows the single `disconnected — last snapshot HH:MM`
line, keeps the last snapshot and partition list, and tries again on the next
30 s poll. The `hpc-refresh` file wakes the poller at once when the TUI changes
the partition.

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
| `server.ts`  | OpenCode server part: master ensure, 30 s poller, snapshot cache, selection/refresh watch, backoff |
| `tui.tsx`    | OpenCode TUI part: `sidebar.content` slot, partition dialog, palette commands                    |
| `shared.mjs` | pure commands/parsers/aggregation — no OpenCode or network; tested offline                        |
| `test.mjs`   | `node test.mjs`, or `BUN_BE_BUN=1 opencode test.mjs`                                           |

The plugin is ignored by the C build: `make`, the five release targets and the
CI matrix are unchanged.
