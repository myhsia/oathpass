// Pure helpers shared by the server and TUI halves of the HPC panel plugin.
//
// Nothing here talks to OpenCode, the network or the filesystem beyond path
// strings: every command is built as a string and every response is parsed from
// text, so the whole layer is testable offline (see test.mjs).

import { join } from "node:path"

export const POLL_MS = 30_000
export const BAR_CELLS = 8
// Backoff before a reconnect that would spend an OTP: 5, 15, 30 minutes, capped.
export const BACKOFF_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000]

// squeue field widths are minimum widths (no dot): a long job name is never cut.
export const SQUEUE_FORMAT =
  "%12i|%10u|%14P|%20j|%9T|%12M|%12l|%4D|%6C|%8m|%8q|%10a|%N|%R|%20S"

export function panelPaths(home) {
  return {
    config: join(home, ".config/oathpass/config.json"),
    rates: join(home, ".config/opencode/hpc-rates.json"),
    defaults: join(home, ".config/opencode/hpc-default"),
    names: join(home, ".config/opencode/hpc-names.json"),
    cache: join(home, ".cache/opencode/hpc-usage.json"),
    selection: join(home, ".cache/opencode/hpc-selection.json"),
    refresh: join(home, ".cache/opencode/hpc-refresh"),
  }
}


// Count badge for the first line left of the owner column.  Only two terminal
// columns are available before the alias (the name column must not move), so a
// single digit is "×N" and a two-digit count uses superscript digits
// (35 -> "³⁵"); count 1 has no badge.
export function countBadge(count) {
  if (!(count > 1)) return "  "
  if (count < 10) return `×${count}`
  const sup = "⁰¹²³⁴⁵⁶⁷⁸⁹"
  return [...String(count)].map((d) => sup[Number(d)] ?? d).join("")
}

// ------------------------------------------------------------- display width
// A CJK character takes two terminal columns; the alias column is 8 columns
// wide (at most four CJK characters).

function charWidth(ch) {
  const cp = ch.codePointAt(0)
  if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return 0
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe20 && cp <= 0xfe2f)
  )
    return 0
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  )
    return 2
  return 1
}

export function displayWidth(text) {
  let width = 0
  for (const ch of String(text ?? "")) width += charWidth(ch)
  return width
}

// Fit to exactly `width` terminal columns: pad with spaces, or truncate at a
// character boundary with an ellipsis when too long.
export function fitDisplay(text, width) {
  const raw = String(text ?? "")
  const current = displayWidth(raw)
  if (current <= width) return raw + " ".repeat(width - current)
  const limit = width - 1
  let out = ""
  let used = 0
  for (const ch of raw) {
    const w = charWidth(ch)
    if (used + w > limit) break
    out += ch
    used += w
  }
  out += "…"
  used += 1
  return out + " ".repeat(Math.max(0, width - used))
}

// The local alias list (hpc-names.json) maps username -> Chinese name; anyone
// not in it keeps the HPC username.
export function resolveAlias(names, username) {
  const alias = names && typeof names === "object" ? names[username] : null
  if (typeof alias === "string" && alias.trim()) return alias.trim()
  return username
}

// ---------------------------------------------------------------- config files

// The oathpass config: {default, profiles: {NAME: {host, user, ...}}}, or the
// older flat {host, user, ...} which counts as one campus named "default".
// The default campus comes first so the panel lists it first.
export function parseConfig(config) {
  const doc = config?.oathpass ?? config ?? {}
  const profiles = doc.profiles && typeof doc.profiles === "object" ? doc.profiles : null
  const entries = []
  const portsOf = (p) => {
    if (!p || !Array.isArray(p.ports)) return []
    return p.ports.map(Number).filter((n) => Number.isInteger(n) && n > 0)
  }
  if (profiles) {
    for (const [name, p] of Object.entries(profiles)) {
      if (p && typeof p === "object" && p.host && p.user)
        entries.push({ name, host: p.host, user: p.user, ports: portsOf(p) })
    }
  } else if (doc.host && doc.user) {
    entries.push({ name: "default", host: doc.host, user: doc.user, ports: portsOf(doc) })
  }
  const def = typeof doc.default === "string" ? doc.default : entries.length === 1 ? entries[0].name : null
  entries.sort((a, b) => (a.name === def ? -1 : b.name === def ? 1 : 0))
  return { defaultCampus: def, campuses: entries }
}

// One selection per campus: {campus: partition}.
export function parseSelection(text) {
  try {
    const value = JSON.parse(text)
    return value && typeof value === "object" && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

// ~/.config/opencode/hpc-default: a JSON object, or (older) a bare name.
export function parseDefaults(text) {
  const trimmed = String(text ?? "").trim()
  if (!trimmed) return {}
  if (trimmed.startsWith("{")) {
    try {
      const value = JSON.parse(trimmed)
      return value && typeof value === "object" ? value : {}
    } catch {
      return {}
    }
  }
  return { "*": trimmed }
}

export function profileOf(rates, campus) {
  if (!rates) return null
  if (rates.profiles) return rates.profiles[campus] ?? null
  return rates
}

export function knownPartitions(rates, campus) {
  const profile = profileOf(rates, campus)
  return profile && profile.partitions ? Object.keys(profile.partitions) : []
}

// The applicable rate per core-hour, or null when the partition is unpriced.
export function rateFor(rates, campus, partition) {
  const profile = profileOf(rates, campus)
  const spec = profile?.partitions?.[partition]
  if (!spec || spec.rate == null) return null
  const rate = Number(spec.rate)
  return Number.isFinite(rate) ? rate : null
}

export function choosePartition(name, rates, selection, defaults) {
  const fromSelection = selection?.[name]
  if (typeof fromSelection === "string" && fromSelection) return fromSelection
  const fromDefaults = defaults?.[name] ?? defaults?.["*"]
  if (typeof fromDefaults === "string" && fromDefaults) return fromDefaults
  const known = knownPartitions(rates, name)
  return known.length ? known[0] : null
}

// ------------------------------------------------------------------ shell / ssh

// Quote for a POSIX shell: ' -> '\''.
export function shellQuote(text) {
  return "'" + String(text).replaceAll("'", "'\\''") + "'"
}

// Slurm lives under /soft and is only on PATH in a login shell (see the
// hpc-cluster skill): every remote command goes through bash -lc.
export function loginShell(command) {
  return "bash -lc " + shellQuote(command)
}

export function safePartition(partition) {
  if (typeof partition !== "string" || !/^[A-Za-z0-9_.-]+$/.test(partition)) {
    throw new Error(`invalid partition name: ${JSON.stringify(partition)}`)
  }
  return partition
}

export function squeueCommand(partition) {
  safePartition(partition)
  return loginShell(`squeue -p ${partition} -t RUNNING,PENDING -h -o "${SQUEUE_FORMAT}"`)
}

export function scontrolCommand() {
  return loginShell("scontrol show partition -o")
}

export function capacityCommand(partition) {
  safePartition(partition)
  return loginShell(`sinfo -p ${partition} -h -N -o "%N|%c"`)
}

// --------------------------------------------------------------------- parsing

export function parseElapsed(text) {
  const raw = String(text ?? "").trim()
  if (!raw || raw === "UNLIMITED" || raw === "N/A") return null
  let days = 0
  let rest = raw
  const dm = /^(\d+)-(.+)$/.exec(raw)
  if (dm) {
    days = Number(dm[1])
    rest = dm[2]
  }
  const parts = rest.split(":").map(Number)
  if (parts.some((n) => !Number.isFinite(n))) return null
  let h = 0
  let m = 0
  let s = 0
  if (parts.length === 3) [h, m, s] = parts
  else if (parts.length === 2) [m, s] = parts
  else if (parts.length === 1) [s] = parts
  else return null
  return days * 86_400 + h * 3600 + m * 60 + s
}

export function formatElapsed(seconds) {
  if (seconds == null) return "?"
  const d = Math.floor(seconds / 86_400)
  const h = Math.floor((seconds % 86_400) / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  if (d > 0) return `${d}d${String(h).padStart(2, "0")}h`
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}m`
  if (m > 0) return `${m}m`
  return `${seconds}s`
}

export function formatLimit(seconds) {
  return seconds == null ? "UNLIMITED" : formatElapsed(seconds)
}

export function parseSqueue(text) {
  const rows = []
  for (const raw of String(text ?? "").split("\n")) {
    if (!raw.trim()) continue
    const cells = raw.split("|").map((s) => s.trim())
    // jobid, user, partition | name | state, elapsed, limit, nodes, cores, mem, qos, account | N, R, S
    if (cells.length < 15) continue
    const [jobid, user, partition] = cells.slice(0, 3)
    const [nodelist, reason, start] = cells.slice(-3)
    const middle = cells.slice(3, -3)
    if (middle.length < 9) continue
    const name = middle.slice(0, middle.length - 8).join("|")
    const [state, elapsed, limit, nodes, cores, mem, qos, account] = middle.slice(-8)
    rows.push({
      jobid,
      user,
      partition,
      name,
      state,
      elapsed,
      limit,
      nodes: Number(nodes) || 0,
      cores: Number(cores) || 0,
      mem,
      qos,
      account,
      nodelist: nodelist === "(null)" || nodelist === "None" ? "" : nodelist,
      reason: reason === "None" ? "" : reason,
      start,
    })
  }
  return rows
}

export function parsePartitionList(text) {
  const names = new Set()
  for (const m of String(text ?? "").matchAll(/PartitionName=([^\s]+)/g)) names.add(m[1])
  return [...names]
}

// Lines of "name|cpus" (the capacityCommand format), or bare cpus numbers in
// older captures.  Returns the total capacity, the node count, and the node
// names in the order the cluster lists them.
export function parseNodeCpus(text) {
  let capacity = 0
  const nodeNames = []
  let bareCount = 0
  for (const rawLine of String(text ?? "").split("\n")) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.includes("|")) {
      const [name, cpus] = line.split("|").map((cell) => cell.trim())
      const n = Number(cpus)
      if (Number.isFinite(n) && n > 0) {
        capacity += n
        if (name) nodeNames.push(name)
      }
    } else {
      for (const token of line.split(/\s+/)) {
        const n = Number(token)
        if (Number.isFinite(n) && n > 0) {
          capacity += n
          bareCount += 1
        }
      }
    }
  }
  return { capacity, nodes: nodeNames.length || bareCount, nodeNames }
}

// douwj01,douwj02,douwj03,douwj05 -> "douwj01–03,05"
export function compressNodes(nodes) {
  const unique = [...new Set((nodes ?? []).map((n) => String(n).trim()).filter(Boolean))].sort()
  const groups = new Map()
  for (const node of unique) {
    const m = /^(.*?)(\d+)$/.exec(node)
    if (!m) {
      groups.set(`\u0000${node}`, null)
      continue
    }
    const pad = m[2].length
    const key = `${m[1]}\u0000${pad}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(Number(m[2]))
  }
  const rendered = []
  for (const [key, values] of groups) {
    if (values === null) {
      rendered.push(key.slice(1))
      continue
    }
    const [prefix, padText] = key.split("\u0000")
    const pad = Number(padText)
    values.sort((a, b) => a - b)
    const fmt = (v) => String(v).padStart(pad, "0")
    const segments = []
    let i = 0
    while (i < values.length) {
      let j = i
      while (j + 1 < values.length && values[j + 1] === values[j] + 1) j++
      segments.push(j > i ? `${fmt(values[i])}–${fmt(values[j])}` : fmt(values[i]))
      i = j + 1
    }
    rendered.push(`${prefix}${segments.join(",")}`)
  }
  return rendered.join(",")
}

function joinUnique(values) {
  return [...new Set(values.filter((v) => v !== undefined && v !== null && v !== ""))].join("/")
}

function limitOf(rows) {
  // A group whose members differ (rare: same name, different --time) shows the
  // largest limit; if any member has no limit, the group has none.
  let max = 0
  for (const row of rows) {
    const seconds = parseElapsed(row.limit)
    if (seconds == null) return null
    if (seconds > max) max = seconds
  }
  return max
}

// Roll the raw squeue rows into what the panel draws.
export function summarize(rows, capacity, rate, now) {
  const runningRows = rows.filter((r) => r.state === "RUNNING" || r.state === "COMPLETING" || r.state === "CONFIGURING")
  const pendingRows = rows.filter((r) => r.state === "PENDING")

  const runningMap = new Map()
  for (const row of runningRows) {
    const key = `${row.user}\u0000${row.name}`
    if (!runningMap.has(key)) runningMap.set(key, [])
    runningMap.get(key).push(row)
  }
  const groups = []
  for (const list of runningMap.values()) {
    const first = list[0]
    const elapsedSeconds = Math.max(...list.map((r) => parseElapsed(r.elapsed) ?? 0))
    const cores = list.reduce((sum, r) => sum + r.cores, 0)
    let cost = null
    if (rate != null) {
      cost = 0
      for (const r of list) {
        const seconds = parseElapsed(r.elapsed) ?? 0
        const billedHours = Math.max(1, Math.ceil(seconds / 3600))
        cost += r.cores * rate * billedHours
      }
    }
    groups.push({
      user: first.user,
      name: first.name,
      count: list.length,
      cores,
      qos: joinUnique(list.map((r) => r.qos)),
      limit: formatLimit(limitOf(list)),
      limitSeconds: limitOf(list),
      elapsed: formatElapsed(elapsedSeconds),
      elapsedSeconds,
      nodes: compressNodes(list.map((r) => r.nodelist)),
      cost,
    })
  }
  groups.sort((a, b) => b.cores - a.cores || a.user.localeCompare(b.user) || a.name.localeCompare(b.name))

  const pendingMap = new Map()
  for (const row of pendingRows) {
    const key = `${row.user}\u0000${row.name}`
    if (!pendingMap.has(key)) pendingMap.set(key, [])
    pendingMap.get(key).push(row)
  }
  const pendingGroups = []
  for (const list of pendingMap.values()) {
    const first = list[0]
    pendingGroups.push({
      user: first.user,
      name: first.name,
      count: list.length,
      cores: list.reduce((sum, r) => sum + r.cores, 0),
      qos: joinUnique(list.map((r) => r.qos)),
      limit: formatLimit(limitOf(list)),
      limitSeconds: limitOf(list),
      reason: joinUnique(list.map((r) => r.reason)),
    })
  }

  const runningCores = runningRows.reduce((sum, r) => sum + r.cores, 0)
  const pendingCores = pendingRows.reduce((sum, r) => sum + r.cores, 0)
  const percent =
    capacity != null && capacity > 0
      ? Math.min(100, Math.round((runningCores / capacity) * 100))
      : null
  let cost = null
  if (rate != null) cost = groups.reduce((sum, g) => sum + (g.cost ?? 0), 0)

  return {
    updatedAt: now,
    capacity: capacity ?? null,
    rate: rate ?? null,
    partition: rows.length ? rows[0].partition : null,
    runningCount: runningRows.length,
    runningCores,
    pendingCount: pendingRows.length,
    pendingCores,
    percent,
    cost,
    groups,
    pendingGroups,
  }
}

export const BLOCKS = [" ", "▏", "▎", "▍", "▌", "▋", "▊", "▉", "█"]

export function splitBar(percent, cells = BAR_CELLS) {
  const clamped = percent == null ? 0 : Math.max(0, Math.min(100, percent))
  const eighths = Math.round((clamped / 100) * cells * 8)
  const full = Math.floor(eighths / 8)
  const fraction = eighths % 8
  return { full, fraction, emptyCells: cells - full - (fraction ? 1 : 0) }
}

function parseColor(text) {
  // OpenCode theme tokens arrive as { buffer: { 0: r, 1: g, 2: b, 3: a } }.
  if (text && typeof text === "object" && text.buffer) {
    const b = text.buffer
    if (b[0] != null && b[1] != null && b[2] != null) return [Number(b[0]), Number(b[1]), Number(b[2])]
    return null
  }
  if (typeof text !== "string") return null
  const value = text.trim()
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(value)
  if (hex) {
    let digits = hex[1]
    if (digits.length === 3) digits = [...digits].map((c) => c + c).join("")
    return [0, 2, 4].map((i) => parseInt(digits.slice(i, i + 2), 16))
  }
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(value)
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])]
  return null
}

// Blend two theme colours: t=0 gives a, t=1 gives b.  Returns null if either
// colour is not parseable, so the caller can choose a fallback.
export function mixColor(a, b, t) {
  const ca = parseColor(a)
  const cb = parseColor(b)
  if (!ca || !cb) return null
  const k = Math.max(0, Math.min(1, t))
  const out = ca.map((v, i) => Math.round(v + (cb[i] - v) * k))
  return "#" + out.map((v) => v.toString(16).padStart(2, "0")).join("")
}

// Turn the compressed node list back into two-digit node cells, e.g.
// "douwj01–10" -> "01020304050607080910"; a bare number after a comma inherits
// the previous prefix.
export function nodeCells(compressed) {
  const out = []
  let prefix = ""
  for (const piece of String(compressed ?? "").split(",")) {
    const token = piece.trim()
    if (!token) continue
    const match = /^(.*?)(\d+)(?:–(\d+))?$/.exec(token)
    if (!match) continue
    if (match[1]) prefix = match[1]
    const start = Number(match[2])
    const end = match[3] != null ? Number(match[3]) : start
    for (let n = start; n <= end; n++) out.push(String(n).padStart(2, "0").slice(-2))
  }
  return out.join("")
}

function splitCells(cells) {
  const out = []
  for (let i = 0; i < cells.length; i += 2) out.push(cells.slice(i, i + 2))
  return out
}

// Partition node names + the compressed node list this job group uses ->
// [{ cell, used }].  Without partition names (old snapshot), only the used
// nodes are listed.  Cells are the two-digit node numbers in partition order.
export function classifyNodes(partitionNames, usedCompressed) {
  const used = new Set(splitCells(nodeCells(usedCompressed ?? "")))
  if (!Array.isArray(partitionNames) || partitionNames.length === 0) {
    return [...used].map((cell) => ({ cell, used: true }))
  }
  return partitionNames.map((name) => {
    const cell = nodeCells(String(name)).slice(-2)
    return { cell, used: used.has(cell) }
  })
}

// Group adjacent cells with the same used flag into render runs.
export function nodeRuns(cells) {
  const runs = []
  for (const { cell, used } of cells) {
    const last = runs[runs.length - 1]
    if (last && last.used === used) last.text += cell
    else runs.push({ text: cell, used })
  }
  return runs
}

const SUBSCRIPT_DIGITS = "₀₁₂₃₄₅₆₇₈₉"

function decimalUnit(tenths, unit) {
  const whole = Math.floor(tenths / 10)
  const digit = tenths % 10
  return `${whole}${SUBSCRIPT_DIGITS[digit]}${unit}`
}

// Compact elapsed/limit token: under 1 h -> integer minutes ("45m"); under 1 d
// -> one decimal hour with a subscript tenth ("12₁h"); otherwise one decimal
// day ("23₁d"); null -> "∞".
export function formatCompactTime(seconds) {
  if (seconds == null) return "∞"
  const secs = Math.max(0, Number(seconds))
  if (!Number.isFinite(secs)) return "∞"
  if (secs < 3600) return `${Math.round(secs / 60)}m`
  const hours = Math.round((secs / 3600) * 10)
  if (secs < 86400 && hours < 240) return decimalUnit(hours, "h")
  return decimalUnit(Math.round((secs / 86400) * 10), "d")
}

// The `elapsed/limit` pair with the slash in a fixed column: the elapsed part
// is right-aligned in TIME_PART_WIDTH columns and the limit left-aligned in the
// same width, so every row puts "/" at column TIME_PART_WIDTH + 1 ("xxxx/xxxx").
export const TIME_PART_WIDTH = 4

export function formatTimeToken(elapsedSeconds, limitSeconds) {
  const elapsed = formatCompactTime(elapsedSeconds).padStart(TIME_PART_WIDTH)
  const limit = formatCompactTime(limitSeconds).padEnd(TIME_PART_WIDTH)
  return `${elapsed}/${limit}`
}

// Pending groups have no elapsed side: the limit starts where a running limit
// starts, leaving the elapsed half blank.
export function formatLimitToken(limitSeconds) {
  return " ".repeat(TIME_PART_WIDTH + 1) + formatCompactTime(limitSeconds).padEnd(TIME_PART_WIDTH)
}

// Short QoS label for the narrow sidebar: normal -> N, huge -> H, hmem -> M;
// other names use their word initials (gpu-huge -> GH); slash-joined mixed
// values map part by part.
export function shortQos(qos) {
  if (!qos) return "?"
  return String(qos)
    .split("/")
    .map((part) => {
      const value = part.trim()
      if (!value) return "?"
      if (value === "normal") return "N"
      if (value === "huge") return "H"
      if (value === "hmem") return "M"
      const initials = value
        .split(/[-_]/)
        .filter(Boolean)
        .map((word) => word[0].toUpperCase())
        .join("")
      return initials || "?"
    })
    .join("/")
}

export function formatCost(value) {
  if (value == null) return "unknown"
  return `¥${Number(value).toFixed(2)}`
}
