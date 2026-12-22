// TUI half of the HPC sidebar panel.
//
// Adds an "HPC" section to the session sidebar (slot: sidebar.content).  It
// reads the snapshot the server half writes (~/.cache/opencode/hpc-usage.json)
// every two seconds — no ssh, no OTP from the TUI — and renders, per campus,
// the chosen partition's occupancy bar and the running/queued jobs.  The
// partition is chosen with a dialog and remembered in the TUI's own storage
// and in ~/.cache/opencode/hpc-selection.json, which the server half polls.

import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname } from "node:path"
import {
  BAR_CELLS, BLOCKS, classifyNodes, countBadge, fitDisplay, formatLimitToken, formatTimeToken, mixColor, nodeRuns, panelPaths, parseSelection, resolveAlias, shortQos, splitBar,
} from "./shared.mjs"

const paths = panelPaths(homedir())
const MAX_RUNNING = 6
const MAX_PENDING = 4

type CampusSnapshot = {
  name: string
  status: "ok" | "disconnected"
  error: string | null
  partition: string | null
  partitions: string[]
  nodeNames?: string[]
  capacity: number | null
  rate: number | null
  runningCount: number
  runningCores: number
  pendingCount: number
  pendingCores: number
  percent: number | null
  cost: number | null
  groups: Array<{
    user: string
    name: string
    count: number
    cores: number
    qos: string
    limit: string
    limitSeconds?: number | null
    elapsed: string
    elapsedSeconds?: number
    nodes: string
    cost: number | null
  }>
  pendingGroups: Array<{
    user: string
    name: string
    count: number
    cores: number
    qos: string
    limit: string
    limitSeconds?: number | null
    reason: string
  }>
  lastOkAt: number | null
  lastPollAt: number | null
}

function readSnapshot(): { updatedAt: number; campuses: Record<string, CampusSnapshot> } | null {
  try {
    const value = JSON.parse(readFileSync(paths.cache, "utf8"))
    return value && typeof value === "object" ? value : null
  } catch {
    return null
  }
}

function readAliases(): Record<string, string> {
  try {
    const value = JSON.parse(readFileSync(paths.names, "utf8"))
    if (value && typeof value === "object" && !Array.isArray(value)) return value
  } catch {
    // no local alias list: usernames are shown unchanged
  }
  return {}
}

async function writeSelection(campus: string, partition: string): Promise<void> {
  let current: Record<string, string> = {}
  try {
    current = parseSelection(await readFile(paths.selection, "utf8"))
  } catch {
    current = {}
  }
  await mkdir(dirname(paths.selection), { recursive: true })
  const next = { ...current, [campus]: partition }
  const temporary = `${paths.selection}.${process.pid}.tmp`
  await writeFile(temporary, JSON.stringify(next) + "\n")
  await rename(temporary, paths.selection)
}

async function touchRefresh(): Promise<void> {
  await mkdir(dirname(paths.refresh), { recursive: true })
  await writeFile(paths.refresh, String(Date.now()) + "\n")
}

function joinedUser(user: string, count: number): string {
  return count > 1 ? `${user} ×${count}` : user
}

function maxLen(values: string[]): number {
  return values.reduce((max, value) => Math.max(max, value.length), 0)
}

function limitText(limit: string): string {
  return limit === "UNLIMITED" ? "∞" : limit
}

// Two aligned lines per group.  Line 1 is who runs what on which nodes (user,
// qos, cores, nodes); line 2 is the script/job name, elapsed, limit and spent
// cost.  Columns are padded to the widest entry among the groups shown, so they
// line up in the narrow sidebar.
const OWNER_COLS = 8
const CORES_WIDTH = 5
const TIME_WIDTH = 9 // 4 + "/" + 4: formatTimeToken keeps the slash in one column
const CELLS_PER_LINE = 8 // two-digit node cells per line (16 columns)

function layoutRunning(
  groups: CampusSnapshot["groups"],
  aliases: Record<string, string>,
  partitionNodes: string[] = [],
) {
  const users = groups.map((g) => fitDisplay(resolveAlias(aliases, g.user), 8))
  const qoses = groups.map((g) => shortQos(g.qos ?? ""))
  const cores = groups.map((g) => `${g.cores}c`)
  const names = groups.map((g) => fitDisplay(g.name, 8))
  const counts = groups.map((g) => countBadge(g.count))
  const times = groups.map(
    (g) => formatTimeToken(g.elapsedSeconds ?? null, g.limitSeconds ?? null),
  )
  return groups.map((_, i) => {
    const cells = classifyNodes(partitionNodes, groups[i].nodes ?? "")
    const first = nodeRuns(cells.slice(0, CELLS_PER_LINE))
    let restCells = cells.slice(CELLS_PER_LINE, CELLS_PER_LINE * 2)
    if (cells.length > CELLS_PER_LINE * 2) {
      restCells = restCells.slice(0, CELLS_PER_LINE - 1)
      restCells.push({ cell: "…", used: false })
    }
    const second = nodeRuns(restCells)
    const afterCores = `  ${cores[i].padStart(CORES_WIDTH)}  `
    const line2Prefix = `${names[i]} ${times[i].padEnd(TIME_WIDTH)} `
    return {
      count: counts[i],
      before: `${users[i]} `,
      qos: qoses[i],
      rawQos: qoses[i],
      after: first.length ? afterCores : afterCores.trimEnd(),
      nodes1: first,
      line2Before: second.length ? line2Prefix : line2Prefix.trimEnd(),
      nodes2: second,
    }
  })
}

function layoutPending(groups: CampusSnapshot["pendingGroups"], aliases: Record<string, string>) {
  const users = groups.map((g) => fitDisplay(resolveAlias(aliases, g.user), 8))
  const qoses = groups.map((g) => shortQos(g.qos ?? ""))
  const cores = groups.map((g) => `${g.cores}c`)
  const reasons = groups.map((g) => g.reason ?? "")
  const names = groups.map((g) => fitDisplay(g.name, 8))
  const counts = groups.map((g) => countBadge(g.count))
  const times = groups.map((g) => formatLimitToken(g.limitSeconds ?? null))
  return groups.map((_, i) => ({
    count: counts[i],
    before: `${users[i]} `,
    qos: qoses[i],
    rawQos: qoses[i],
    after: `  ${cores[i].padStart(CORES_WIDTH)}  ${reasons[i]}`.trimEnd(),
    line2: `${names[i]} ${times[i].padEnd(TIME_WIDTH)} queued`,
  }))
}

function clockOf(ms: number | null): string {
  if (!ms) return "never"
  return new Date(ms).toTimeString().slice(0, 5)
}

export default Plugin.define({
  id: "oathpass.hpc.tui",
  setup(context) {
    const [saved, setSaved] = context.storage.store("hpc.partitions", { initial: {} as Record<string, string> })
    const [view, setView] = context.storage.store("hpc.view", {
      initial: { collapsed: {} as Record<string, boolean> },
    })

    const applySelection = async (campus: string, partition: string): Promise<void> => {
      await setSaved((draft: Record<string, string>) => {
        draft[campus] = partition
      })
      await writeSelection(campus, partition)
      await touchRefresh()
    }

    const choosePartition = async (campus: string): Promise<void> => {
      const snapshot = readSnapshot()
      const meta = snapshot?.campuses?.[campus]
      const partitions = meta?.partitions ?? []
      if (partitions.length === 0) {
        const message =
          meta && meta.status !== "ok"
            ? `${campus} is disconnected — still trying to connect`
            : `No partitions known for ${campus} yet`
        context.ui.toast.show({ message, variant: "warning" })
        return
      }
      const picked = (await context.ui.dialog.select({
        title: `HPC partition — ${campus}`,
        current: meta?.partition ?? undefined,
        options: partitions.map((partition: string) => ({ title: partition, value: partition })),
        search: (query: string, options: Array<{ title: string; value: string }>) =>
          options.filter((option) => String(option.title).toLowerCase().includes(query.toLowerCase())),
      })) as string | undefined
      if (!picked) return
      await applySelection(campus, picked)
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "oathpass.hpc.partition",
          title: "HPC: choose partition",
          group: "HPC",
          palette: true,
          run: async () => {
            const names = Object.keys(readSnapshot()?.campuses ?? {})
            if (names.length === 0) {
              context.ui.toast.show({ message: "No oathpass campus configured", variant: "warning" })
              return
            }
            let campus = names[0]
            if (names.length > 1) {
              const picked = (await context.ui.dialog.select({
                title: "HPC campus",
                options: names.map((name) => ({ title: name, value: name })),
              })) as string | undefined
              if (!picked) return
              campus = picked
            }
            await choosePartition(campus)
          },
        },
        {
          id: "oathpass.hpc.refresh",
          title: "HPC: refresh usage",
          group: "HPC",
          palette: true,
          run: async () => {
            await touchRefresh()
            context.ui.toast.show({ message: "HPC usage refresh requested", variant: "info" })
          },
        },
      ],
    }))

    function HpcPanel(props: {
      saved: Record<string, string>
      applySelection: (campus: string, partition: string) => Promise<void>
      choosePartition: (campus: string) => Promise<void>
      view: { collapsed: Record<string, boolean> }
      setView: (update: (draft: { collapsed: Record<string, boolean> }) => void) => Promise<void>
    }) {
      const ctx = usePlugin()
      const theme = ctx.theme
      try { writeFileSync("/private/var/folders/x6/j5n4d2x16kvfbpw_fg2d6wn00000gn/T/opencode/theme.json", JSON.stringify({ theme })) } catch {}
      const [snapshot, setSnapshot] = createSignal(readSnapshot())
      const [aliases, setAliases] = createSignal(readAliases())
      const [clock, setClock] = createSignal(Date.now())

      const timer = setInterval(() => {
        setClock(Date.now())
        const next = readSnapshot()
        if (next && next.updatedAt !== snapshot()?.updatedAt) setSnapshot(next)
        else if (!snapshot() && next) setSnapshot(next)
        const nextAliases = readAliases()
        if (JSON.stringify(nextAliases) !== JSON.stringify(aliases())) setAliases(nextAliases)
      }, 2000)
      onCleanup(() => clearInterval(timer))

      onMount(() => {
        const snap = readSnapshot()
        if (!snap) return
        for (const [campus, partition] of Object.entries(props.saved ?? {})) {
          const current = snap.campuses?.[campus]?.partition
          if (partition && current && partition !== current) void props.applySelection(campus, partition)
        }
      })

      const campuses = createMemo(() =>
        Object.entries(snapshot()?.campuses ?? {}) as Array<[string, CampusSnapshot]>,
      )
      const lastPollAt = () => {
        const snap = snapshot()
        if (!snap) return null
        const latest = Math.max(0, ...Object.values(snap.campuses ?? {}).map((c) => c.lastPollAt ?? 0))
        return latest || snap.updatedAt || null
      }
      const sinceLastPoll = () => {
        const at = lastPollAt()
        return at ? Math.max(0, Math.round((clock() - at) / 1000)) : null
      }

      const toggleCampus = (campus: string) => {
        void props.setView((draft) => {
          draft.collapsed = draft.collapsed ?? {}
          draft.collapsed[campus] = !draft.collapsed[campus]
        })
      }

      return (
        <box flexDirection="column" gap={1} flexShrink={0}>
          <box flexDirection="row" gap={1}>
            <text fg={theme.text.base}>
              <b>HPC</b>
            </text>
            <box flexGrow={1} />
            <text fg={theme.text.muted}>
              {sinceLastPoll() == null ? "last poll —" : `last poll ${sinceLastPoll()}s ago`}
            </text>
            <text fg={theme.text.muted} onMouseUp={() => void touchRefresh()}>
              ↻
            </text>
          </box>

          <Show
            when={campuses().length > 0}
            fallback={<text fg={theme.text.muted}>no oathpass campuses configured</text>}
          >
              <For each={campuses()}>
                {([name, meta]) => {
                  const collapsed = () => props.view.collapsed?.[name] === true
                  const bar = () => splitBar(meta.percent)
                  const trackColor = theme.background.raised.high
                  const barColor = () => {
                    if (meta.percent == null) return theme.text.muted
                    if (meta.percent >= 90) return theme.text.feedback.error.base
                    if (meta.percent >= 60) return theme.text.feedback.warning.base
                    return theme.text.feedback.success.base
                  }
                  const qosColor = (qos: string) => {
                    if (qos.includes("H")) return theme.text.feedback.warning.base
                    if (qos.includes("N")) return theme.text.feedback.success.base
                    return theme.text.base
                  }
                  const boundaryBg = () => {
                    const b = bar()
                    if (!b.fraction) return null
                    return mixColor(trackColor, barColor(), b.fraction / 8)
                  }
                  const shownRunning = () =>
                    layoutRunning((meta.groups ?? []).slice(0, MAX_RUNNING), aliases(), meta.nodeNames ?? [])
                  const shownPending = () =>
                    layoutPending((meta.pendingGroups ?? []).slice(0, MAX_PENDING), aliases())
                  return (
                    <box flexDirection="column">
                      <box flexDirection="row" gap={1}>
                        <text fg={theme.text.base} onMouseDown={() => toggleCampus(name)}>
                          <b>{collapsed() ? "▸" : "▾"}</b>
                        </text>
                        <text fg={theme.text.base} onMouseUp={() => void props.choosePartition(name)}>
                          <b>{`${name}·${meta.partition ?? "?"}▾`}</b>
                        </text>
                        <box flexGrow={1} />
                        <box flexDirection="row" width={4} justifyContent="flex-end" flexShrink={0}>
                          <text fg={barColor()}>
                            {`${meta.percent == null ? "?" : meta.percent}%`}
                          </text>
                        </box>
                        <box flexDirection="row" gap={0} width={BAR_CELLS} flexShrink={0}>
                          <Show when={bar().full > 0}>
                            <text bg={barColor()}>{" ".repeat(bar().full)}</text>
                          </Show>
                          <Show when={bar().fraction > 0}>
                            <text fg={barColor()} bg={boundaryBg() ?? trackColor}>
                              {boundaryBg() ? " " : BLOCKS[bar().fraction]}
                            </text>
                          </Show>
                          <Show when={bar().emptyCells > 0}>
                            <text bg={trackColor}>{" ".repeat(bar().emptyCells)}</text>
                          </Show>
                        </box>
                        <text fg={theme.text.muted}>
                          {`${String(meta.runningCores ?? 0).padStart(
                            String(meta.capacity ?? "?").length,
                            " ",
                          )}/${meta.capacity ?? "?"}`}
                        </text>
                      </box>

                      <Show when={!collapsed()}>
                        <box flexDirection="column" paddingLeft={2}>
                          <Show when={meta.status !== "ok"}>
                            <text fg={theme.text.feedback.warning.base}>
                              {`disconnected${meta.error ? ` — ${meta.error}` : ""} · last snapshot ${clockOf(meta.lastOkAt)}`}
                            </text>
                          </Show>

                          <For each={shownRunning()}>
                            {(row) => (
                              <box flexDirection="column" marginBottom={1}>
                                <box flexDirection="row" gap={0} marginLeft={-2}>
                                  <text fg={theme.text.muted}>{row.count}</text>
                                  <text fg={theme.text.base}>{row.before}</text>
                                  <text fg={qosColor(row.rawQos)}>{row.qos}</text>
                                  <text fg={theme.text.base}>{row.after}</text>
                                  <For each={row.nodes1}>
                                    {(run) => (
                                      <text
                                        fg={run.used ? theme.text.base : theme.text.muted}
                                        bg={run.used ? trackColor : undefined}
                                      >
                                        {run.text}
                                      </text>
                                    )}
                                  </For>
                                </box>
                                <box flexDirection="row" gap={0}>
                                  <text fg={theme.text.base}>{row.line2Before}</text>
                                  <For each={row.nodes2}>
                                    {(run) => (
                                      <text
                                        fg={run.used ? theme.text.base : theme.text.muted}
                                        bg={run.used ? trackColor : undefined}
                                      >
                                        {run.text}
                                      </text>
                                    )}
                                  </For>
                                </box>
                              </box>
                            )}
                          </For>
                          <Show when={(meta.groups?.length ?? 0) > MAX_RUNNING}>
                            <text fg={theme.text.muted}>
                              {`… ${(meta.groups?.length ?? 0) - MAX_RUNNING} more running`}
                            </text>
                          </Show>
                          <For each={shownPending()}>
                            {(row) => (
                              <box flexDirection="column" marginBottom={1}>
                                <box flexDirection="row" gap={0} marginLeft={-2}>
                                  <text fg={theme.text.muted}>{row.count}</text>
                                  <text fg={theme.text.muted}>{row.before}</text>
                                  <text fg={qosColor(row.rawQos)}>{row.qos}</text>
                                  <text fg={theme.text.muted}>{row.after}</text>
                                </box>
                                <text fg={theme.text.muted}>{row.line2}</text>
                              </box>
                            )}
                          </For>
                          <Show when={(meta.pendingGroups?.length ?? 0) > MAX_PENDING}>
                            <text fg={theme.text.muted}>
                              {`… ${(meta.pendingGroups?.length ?? 0) - MAX_PENDING} more queued`}
                            </text>
                          </Show>

                          <Show when={(meta.runningCount ?? 0) === 0 && (meta.pendingCount ?? 0) === 0}>
                            <text fg={theme.text.muted}>
                              {`idle — 0/${meta.capacity ?? "?"} cores`}
                            </text>
                          </Show>

                        </box>
                      </Show>
                    </box>
                  )
                }}
              </For>
          </Show>
        </box>
      )
    }

    return context.ui.slot({
      append: "sidebar.content",
      render: () => (
        <HpcPanel
          saved={saved}
          applySelection={applySelection}
          choosePartition={choosePartition}
          view={view}
          setView={setView}
        />
      ),
    })
  },
})
