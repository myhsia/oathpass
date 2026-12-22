# OpenCode HPC panel

An optional OpenCode plugin (server + TUI parts) that adds an **HPC** section to
the session sidebar: per campus, the occupancy of the selected partition (cores
allocated / capacity, with a cell-painted bar: full cells use the bar colour as background, the boundary cell blends the bar colour toward the shadow track, and empty cells use the shadow track — every cell is the same full height), the running jobs grouped by user and
name (count, owner, QoS, cores, nodes, script, elapsed, time limit), and the
queued jobs with their reason.

```
HPC                      last poll 10s ago ↻
  ▾ Yungu·douwj▾   30% ██▍      96/320
    ×2 xiamingyu H   16c  0102030405060708
       run_A42.sh 1₆h/2₀h  0910
  ▾ Yunqi·douwj▾   97%          620/640
    ³⁵ 韩嘉月    H  560c  0102030405060708
       F_A10_8…  6₃h/∞      0910
    ×4 邵奕然    N   32c  010304
       bc565_B3  5₉h/1₀d
```

Each running group is two aligned lines. **Line 1**: count badge / owner (8
columns) / QoS (`H` amber, `N` green; others initials) / cores right-aligned in
5 / node cells. **Line 2**: script (job name truncated to 8 columns with `…`) /
`elapsed/limit` time token / node cells continuing from line 1 at the same
column. Node cells are the partition's nodes as two-digit numbers (`douwj01–10` →
`01 02 … 10`): cells used by this job group are bright on the background
shadow track (`background.raised.high`), the partition's unoccupied cells are
faded (`theme.text.muted`); when more than 8 remain for line 2 they end with
`…`. Time: under 1 h integer minutes (`45m`),
under 1 d one-decimal hours with a subscript tenth (`12₁h`), otherwise
one-decimal days (`23₁d`); `∞` is unlimited. The time token is 4 + `/` + 4
columns: the elapsed part is right-aligned and the limit left-aligned, so the
`/` sits in the same column on every row. Pending groups use line 1 count /
owner / QoS / cores / reason and line 2 script / limit / `queued`; the limit is
padded on the left so it starts in the column where a running row's limit
starts. The count badge sits in the 2-column indent left of the owner (`×N`, or
superscript digits `³⁵` for two digits).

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
cycle. The HPC header is always open; each campus subsection collapses on its
arrow and remembers its state (`hpc.view.collapsed`).

## Layout and tests

| file           | what                                                                                               |
| -------------- | -------------------------------------------------------------------------------------------------- |
| `server.ts`  | OpenCode server part: master ensure, 30 s poller, snapshot cache, selection/refresh watch, backoff |
| `tui.tsx`    | OpenCode TUI part: `sidebar.content` slot, partition dialog, palette commands                    |
| `shared.mjs` | pure commands/parsers/aggregation — no OpenCode or network; tested offline                        |
| `test.mjs`   | `node test.mjs`, or `BUN_BE_BUN=1 opencode test.mjs`                                           |

The plugin is ignored by the C build: `make`, the five release targets and the
CI matrix are unchanged.
