// Server half of the HPC sidebar panel.
//
// Runs once inside the OpenCode server: it keeps each campus's oathpass master
// connection, polls the chosen partition every 5 min over that already
// authenticated connection, and writes one snapshot for the TUI half to read.
//
// The master is the only thing that ever authenticates (one OTP per campus when
// no master is alive).  Polls are `ssh -S <socket>` channels with BatchMode=yes,
// so a dead master fails silently instead of prompting, and a lost master is
// only reopened after a backoff (5, 15, 30 min) so a flaky network can never
// turn into a stream of OTP attempts.

import { Plugin } from "@opencode/plugin"
import { execFile } from "node:child_process"
import { access, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname } from "node:path"
import { promisify } from "node:util"
import {
  BACKOFF_MS,
  POLL_MS,
  choosePartition,
  capacityCommand,
  knownPartitions,
  panelPaths,
  parseConfig,
  parseDefaults,
  parseNodeCpus,
  parsePartitionList,
  parseSelection,
  parseSqueue,
  rateFor,
  scontrolCommand,
  squeueCommand,
  summarize,
} from "./shared.mjs"

const exec = promisify(execFile)
const home = homedir()
const paths = panelPaths(home)

type CampusDef = { name: string; host: string; user: string }

type Runtime = {
  def: CampusDef
  socket: string | null
  port: number | null
  partition: string | null
  partitions: string[] | null
  partitionsAt: number
  capacity: { partition: string; value: number | null; nodes: number; at: number } | null
  status: "ok" | "disconnected"
  error: string | null
  last: any
  lastOkAt: number | null
  lastPollAt: number | null
  failures: number
  nextConnectAt: number
  logged: string
}

const runtimes = new Map<string, Runtime>()
let stopped = false
let generation = 0
let wake: (() => void) | null = null
let wakeTimer: ReturnType<typeof setTimeout> | null = null
let watchTimer: ReturnType<typeof setInterval> | null = null
let loopPromise: Promise<void> | null = null
let oathpassBin = ""
let sshBin = "ssh"

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function resolveBins(): Promise<void> {
  const candidates = [process.env.OATHPASS_BIN, `${home}/.local/bin/oathpass`, "oathpass"].filter(Boolean) as string[]
  oathpassBin = "oathpass"
  for (const candidate of candidates) {
    if (candidate === "oathpass" || (await exists(candidate))) {
      if (candidate === "oathpass" && !candidate.startsWith("/")) {
        try {
          const { stdout } = await exec("/usr/bin/which", ["oathpass"], { encoding: "utf8" })
          if (stdout.trim()) {
            oathpassBin = stdout.trim()
            break
          }
        } catch {
          continue
        }
      } else {
        oathpassBin = candidate
        break
      }
    }
  }
  sshBin = (await exists("/usr/bin/ssh")) ? "/usr/bin/ssh" : "ssh"
}

async function run(bin: string, args: string[], timeout = 20_000) {
  try {
    const { stdout } = await exec(bin, args, {
      timeout,
      maxBuffer: 16 * 1024 * 1024,
      encoding: "utf8",
    })
    return { ok: true as const, stdout, stderr: "" }
  } catch (error: any) {
    return {
      ok: false as const,
      stdout: String(error?.stdout ?? ""),
      stderr: String(error?.stderr ?? error?.message ?? error),
    }
  }
}

function firstLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.split("\n").map((line) => line.trim()).filter(Boolean)[0] ?? "error"
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8")
  } catch {
    return null
  }
}

async function readJson(path: string): Promise<any> {
  const text = await readText(path)
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

async function writeAtomic(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, text)
  await rename(temporary, path)
}

async function readCampuses(): Promise<{ defaultCampus: string | null; campuses: CampusDef[] }> {
  const text = await readText(paths.config)
  if (!text) return { defaultCampus: null, campuses: [] }
  try {
    return parseConfig(JSON.parse(text))
  } catch {
    return { defaultCampus: null, campuses: [] }
  }
}

async function readRates(): Promise<any> {
  return readJson(paths.rates)
}

// `oathpass --profile NAME sockpath` returns the master socket, creating the
// master only when none is alive (that is the one call that may spend an OTP).
async function ensureSocket(c: Runtime): Promise<void> {
  const result = await run(oathpassBin, ["--profile", c.def.name, "sockpath"], 60_000)
  if (!result.ok) throw new Error(firstLine(result.stderr || result.stdout || "oathpass sockpath failed"))
  const socket = result.stdout.trim().split("\n").filter(Boolean).pop() ?? ""
  const match = /-(\d+)$/.exec(socket)
  if (!socket || !match) throw new Error(`oathpass sockpath returned no socket (got ${JSON.stringify(socket)})`)
  c.socket = socket
  c.port = Number(match[1])
}

async function masterAlive(c: Runtime): Promise<boolean> {
  if (!c.socket || !c.port) return false
  const result = await run(
    sshBin,
    ["-O", "check", "-S", c.socket, "-p", String(c.port), "-o", "BatchMode=yes", `${c.def.user}@${c.def.host}`],
    5_000,
  )
  return result.ok
}

// One channel on the existing connection: no authentication, no prompt.
async function remote(c: Runtime, command: string): Promise<string> {
  if (!c.socket || !c.port) throw new Error("no master connection")
  const result = await run(
    sshBin,
    [
      "-o", "BatchMode=yes",
      "-o", "ConnectTimeout=5",
      "-S", c.socket,
      "-p", String(c.port),
      "-T",
      `${c.def.user}@${c.def.host}`,
      command,
    ],
    30_000,
  )
  if (!result.ok) throw new Error(firstLine(result.stderr || result.stdout || "ssh failed"))
  return result.stdout
}

function logTransition(c: Runtime): void {
  const state = `${c.status}:${c.error ?? ""}`
  if (c.logged === state) return
  c.logged = state
  if (c.status === "ok") console.log(`[hpc-panel] ${c.def.name}: connected (${c.partition})`)
  else console.log(`[hpc-panel] ${c.def.name}: disconnected${c.error ? ` (${c.error})` : ""}`)
}

async function pollCampus(c: Runtime): Promise<void> {
  const now = Date.now()

  let alive = await masterAlive(c)
  if (!alive) {
    c.socket = null
    c.port = null
    if (now < c.nextConnectAt) {
      c.status = "disconnected"
      if (!c.error) c.error = "waiting to reconnect"
      logTransition(c)
      return
    }
    try {
      await ensureSocket(c)
      c.failures = 0
      c.nextConnectAt = 0
    } catch (error) {
      c.failures += 1
      c.nextConnectAt = Date.now() + BACKOFF_MS[Math.min(c.failures - 1, BACKOFF_MS.length - 1)]
      c.status = "disconnected"
      c.error = firstLine(error)
      c.lastPollAt = Date.now()
      logTransition(c)
      return
    }
  }

  try {
    const selection = parseSelection((await readText(paths.selection)) ?? "")
    const defaults = parseDefaults((await readText(paths.defaults)) ?? "")
    const rates = await readRates()
    const partition = choosePartition(c.def.name, rates, selection, defaults)
    if (!partition) throw new Error("no partition selected")
    c.partition = partition

    if (!c.partitions || Date.now() - c.partitionsAt > 600_000) {
      const live = parsePartitionList(await remote(c, scontrolCommand()))
      const known = knownPartitions(rates, c.def.name)
      const merged = [...new Set([...live, ...known])].sort()
      if (merged.length > 0) {
        c.partitions = merged
        c.partitionsAt = Date.now()
      }
    }

    if (!c.capacity || c.capacity.partition !== partition || Date.now() - c.capacity.at > 600_000) {
      const parsed = parseNodeCpus(await remote(c, capacityCommand(partition)))
      if (parsed.capacity > 0) {
        c.capacity = { partition, value: parsed.capacity, nodes: parsed.nodes, at: Date.now() }
      }
    }

    const rows = parseSqueue(await remote(c, squeueCommand(partition)))
    const rate = rateFor(rates, c.def.name, partition)
    const summary = summarize(rows, c.capacity?.value ?? null, rate, Date.now())
    c.last = { ...summary, partition, partitions: c.partitions ?? knownPartitions(rates, c.def.name) }
    c.status = "ok"
    c.error = null
    c.lastOkAt = c.last.updatedAt
    c.lastPollAt = Date.now()
    logTransition(c)
  } catch (error) {
    const still = await masterAlive(c)
    if (!still) {
      c.socket = null
      c.port = null
      c.failures += 1
      c.nextConnectAt = Date.now() + BACKOFF_MS[0]
    }
    c.status = "disconnected"
    c.error = firstLine(error)
    c.lastPollAt = Date.now()
    logTransition(c)
  }
}

function campusSnapshot(c: Runtime): any {
  const base = c.last ?? {
    updatedAt: null,
    capacity: null,
    rate: null,
    runningCount: 0,
    runningCores: 0,
    pendingCount: 0,
    pendingCores: 0,
    percent: null,
    cost: null,
    groups: [],
    pendingGroups: [],
  }
  return {
    ...base,
    name: c.def.name,
    status: c.status,
    error: c.error,
    partition: c.partition ?? base.partition ?? null,
    partitions: c.partitions ?? base.partitions ?? [],
    nodes: c.capacity?.nodes ?? null,
    lastOkAt: c.lastOkAt,
    lastPollAt: c.lastPollAt,
  }
}

function reconcile(campuses: CampusDef[]): Runtime[] {
  const names = new Set(campuses.map((c) => c.name))
  for (const name of [...runtimes.keys()]) if (!names.has(name)) runtimes.delete(name)
  const list: Runtime[] = []
  for (const def of campuses) {
    let runtime = runtimes.get(def.name)
    if (!runtime) {
      runtime = {
        def,
        socket: null,
        port: null,
        partition: null,
        partitions: null,
        partitionsAt: 0,
        capacity: null,
        status: "disconnected",
        error: null,
        last: null,
        lastOkAt: null,
        lastPollAt: null,
        failures: 0,
        nextConnectAt: 0,
        logged: "",
      }
      runtimes.set(def.name, runtime)
    } else {
      runtime.def = def
    }
    list.push(runtime)
  }
  return list
}

async function cycle(): Promise<void> {
  const config = await readCampuses()
  const list = reconcile(config.campuses)
  await Promise.all(list.map((c) => pollCampus(c)))
  const campuses: Record<string, any> = {}
  for (const c of list) campuses[c.def.name] = campusSnapshot(c)
  await writeAtomic(paths.cache, JSON.stringify({ updatedAt: Date.now(), campuses }, null, 2) + "\n")
}

function scheduleWake(ms: number): void {
  if (wakeTimer) clearTimeout(wakeTimer)
  wakeTimer = setTimeout(() => {
    wakeTimer = null
    if (wake) {
      const resolve = wake
      wake = null
      resolve()
    }
  }, ms)
}

// Resolve early when `pulse()` is called (selection changed or refresh asked).
function pulse(): void {
  if (wakeTimer) {
    clearTimeout(wakeTimer)
    wakeTimer = null
  }
  if (wake) {
    const resolve = wake
    wake = null
    resolve()
  }
}

async function startLoop(myGeneration: number): Promise<void> {
  const alive = () => !stopped && generation === myGeneration
  let lastSelection = -1
  let lastRefresh = -1
  const mtime = async (path: string): Promise<number> => {
    try {
      return (await stat(path)).mtimeMs
    } catch {
      return 0
    }
  }
  lastSelection = await mtime(paths.selection)
  lastRefresh = await mtime(paths.refresh)

  watchTimer = setInterval(async () => {
    if (!alive()) return
    const selection = await mtime(paths.selection)
    const refresh = await mtime(paths.refresh)
    if (selection !== lastSelection) {
      lastSelection = selection
      pulse()
    }
    if (refresh !== lastRefresh && refresh !== 0) {
      lastRefresh = refresh
      for (const c of runtimes.values()) c.nextConnectAt = 0
      pulse()
    }
  }, 1000)

  loopPromise = (async () => {
    while (alive()) {
      try {
        await cycle()
      } catch (error) {
        console.log(`[hpc-panel] cycle failed: ${firstLine(error)}`)
      }
      if (!alive()) break
      await new Promise<void>((resolve) => {
        wake = resolve
        scheduleWake(POLL_MS)
      })
    }
  })()
}

export default Plugin.define({
  id: "oathpass.hpc",
  async setup() {
    // A reload disposes the previous setup then calls setup again on the same
    // module: stop whatever was running (and let a half-finished loop notice
    // through the generation) before starting a fresh one.
    generation += 1
    const myGeneration = generation
    stopped = true
    if (watchTimer) clearInterval(watchTimer)
    if (wakeTimer) clearTimeout(wakeTimer)
    pulse()
    stopped = false
    try {
      await resolveBins()
    } catch {
      oathpassBin = "oathpass"
    }
    void startLoop(myGeneration)
    return () => {
      if (generation !== myGeneration) return
      stopped = true
      if (watchTimer) clearInterval(watchTimer)
      if (wakeTimer) clearTimeout(wakeTimer)
      pulse()
      void loopPromise
    }
  },
})
