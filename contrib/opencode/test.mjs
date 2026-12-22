// Offline tests for shared.mjs.  Run with the bundled Bun when node is absent:
//   BUN_BE_BUN=1 opencode contrib/opencode/test.mjs
import assert from "node:assert/strict"
import {
  BACKOFF_MS, BAR_CELLS, BLOCKS, POLL_MS, SQUEUE_FORMAT, TIME_PART_WIDTH,
  capacityCommand, choosePartition, classifyNodes, compressNodes, countBadge, displayWidth, fitDisplay, formatCompactTime, formatCost, formatElapsed, formatLimitToken, formatTimeToken, nodeCells, nodeRuns,
  formatLimit, knownPartitions, loginShell, panelPaths, parseConfig, parseDefaults,
  parseElapsed, parseNodeCpus, parsePartitionList, parseSelection, parseSqueue,
  mixColor, rateFor, resolveAlias, safePartition, shellQuote, shortQos, splitBar, squeueCommand, scontrolCommand, summarize,
} from "./shared.mjs"

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`  ok   ${name}`)
}

check("constants", () => {
  assert.equal(POLL_MS, 30_000)
  assert.equal(BAR_CELLS, 8)
  assert.deepEqual(BACKOFF_MS, [300_000, 900_000, 1_800_000])
  assert.ok(!SQUEUE_FORMAT.includes("."), "squeue format must use minimum widths, never truncation")
  assert.ok(SQUEUE_FORMAT.includes("%20j"))
})

check("panelPaths", () => {
  const p = panelPaths("/home/u")
  assert.equal(p.config, "/home/u/.config/oathpass/config.json")
  assert.equal(p.cache, "/home/u/.cache/opencode/hpc-usage.json")
})

check("parseConfig: default campus first, flag order otherwise", () => {
  const cfg = parseConfig({
    oathpass: {
      default: "Yungu",
      profiles: {
        Yunqi: { host: "172.16.78.132", user: "xiamingyu", ports: ["10011", 10013] },
        Yungu: { host: "10.28.1.66", user: "xiamingyu", ports: [10002] },
      },
    },
  })
  assert.equal(cfg.defaultCampus, "Yungu")
  assert.deepEqual(cfg.campuses.map((c) => c.name), ["Yungu", "Yunqi"])
  assert.deepEqual(cfg.campuses.map((c) => c.ports), [[10002], [10011, 10013]])
})

check("parseConfig: legacy flat config is one campus", () => {
  const cfg = parseConfig({ oathpass: { host: "h", user: "u" } })
  assert.deepEqual(cfg.campuses, [{ name: "default", host: "h", user: "u", ports: [] }])
  assert.equal(cfg.defaultCampus, "default")
})

check("selection / defaults", () => {
  assert.deepEqual(parseSelection('{"Yunqi":"douwj"}'), { Yunqi: "douwj" })
  assert.deepEqual(parseSelection("not json"), {})
  assert.deepEqual(parseDefaults('{"Yunqi":"douwj","Yungu":"test"}'), { Yunqi: "douwj", Yungu: "test" })
  assert.deepEqual(parseDefaults("douwj\n"), { "*": "douwj" })
  assert.deepEqual(parseDefaults(""), {})
})

check("partitions and rates", () => {
  const rates = {
    profiles: {
      Yunqi: { partitions: { douwj: { rate: 0 }, test: { rate: null } } },
      Yungu: { partitions: { douwj: { rate: 0 } } },
    },
  }
  assert.deepEqual(knownPartitions(rates, "Yunqi"), ["douwj", "test"])
  assert.equal(rateFor(rates, "Yunqi", "douwj"), 0)
  assert.equal(rateFor(rates, "Yunqi", "test"), null)
  assert.equal(rateFor(rates, "Yungu", "test"), null)
  assert.equal(choosePartition("Yunqi", rates, {}, {}), "douwj")
  assert.equal(choosePartition("Yunqi", rates, { Yunqi: "test" }, { Yunqi: "douwj" }), "test")
  assert.equal(choosePartition("Yunqi", rates, {}, { "*": "test" }), "test")
})

check("shell quoting and login shell", () => {
  assert.equal(shellQuote("a b"), "'a b'")
  assert.equal(shellQuote("it's"), "'it'\\''s'")
  assert.equal(loginShell("echo 'x'"), "bash -lc 'echo '\\''x'\\'''")
})

check("commands pass through bash -lc and validate the partition", () => {
  const sq = squeueCommand("douwj")
  assert.ok(sq.startsWith("bash -lc 'squeue -p douwj -t RUNNING,PENDING -h -o \""))
  assert.ok(sq.includes(SQUEUE_FORMAT))
  assert.ok(scontrolCommand().startsWith("bash -lc 'scontrol show partition -o'"))
  assert.ok(capacityCommand("test-intel").includes('sinfo -p test-intel -h -N -o "%N|%c"'))
  assert.throws(() => safePartition("a; rm -rf ~"))
  assert.throws(() => squeueCommand("a' b"))
})

check("parseElapsed / formatElapsed / formatLimit", () => {
  assert.equal(parseElapsed("10:50:13"), 10 * 3600 + 50 * 60 + 13)
  assert.equal(parseElapsed("4-09:18:05"), 4 * 86400 + 9 * 3600 + 18 * 60 + 5)
  assert.equal(parseElapsed("UNLIMITED"), null)
  assert.equal(parseElapsed(""), null)
  assert.equal(formatElapsed(10 * 3600 + 50 * 60), "10h50m")
  assert.equal(formatElapsed(4 * 86400 + 9 * 3600), "4d09h")
  assert.equal(formatElapsed(2 * 60 + 42), "2m")
  assert.equal(formatElapsed(42), "42s")
  assert.equal(formatLimit(null), "UNLIMITED")
  assert.equal(formatLimit(4 * 3600), "4h00m")
})

check("parseSqueue", () => {
  const sample = [
    "    15840873|anfeng    |douwj         |           MATLAB_Job|  RUNNING|  4-09:18:05|  UNLIMITED|   1|     1|     10G|  normal|douwj     |douwj01|None|2026-12-17T17:15:34",
    "    16110430_1|hanjiayue |douwj         |   F_01_A10_W40|  RUNNING|    10:50:13|  UNLIMITED|   1|    16|     16G|    huge|douwj     |douwj03,03|None|2026-12-21T15:43:26",
    "    16036993_30|shaoyiran |douwj         |  x565_5k_A0B|  RUNNING|        5:39|    8:00:00|   1|     8|      8G|  normal|douwj     |douwj03|None|2026-12-22T02:28:00",
    "    99999999|xiaoming  |test          | long_name_with_|_pipe|  PENDING|       0:00|   1:00:00|   1|     8|       8G|  normal|acct      |(null)|Priority|N/A",
  ].join("\n")
  const rows = parseSqueue(sample)
  assert.equal(rows.length, 4)
  assert.equal(rows[0].user, "anfeng")
  assert.equal(rows[0].name, "MATLAB_Job")
  assert.equal(rows[0].elapsed, "4-09:18:05")
  assert.equal(rows[0].limit, "UNLIMITED")
  assert.equal(rows[0].cores, 1)
  assert.equal(rows[0].qos, "normal")
  assert.equal(rows[0].nodelist, "douwj01")
  assert.equal(rows[0].reason, "")
  assert.equal(rows[1].jobid, "16110430_1")
  assert.equal(rows[1].cores, 16)
  assert.equal(rows[1].qos, "huge")
  assert.equal(rows[3].state, "PENDING")
  assert.equal(rows[3].name, "long_name_with_|_pipe")
  assert.equal(rows[3].nodelist, "")
  assert.equal(rows[3].reason, "Priority")
  assert.equal(rows[3].start, "N/A")
})

check("parsePartitionList / parseNodeCpus", () => {
  const partition = "PartitionName=douwj AllowGroups=douwenjie,hpc AllowQos=normal,huge TotalCPUs=640 State=UP PartitionName=test AllowGroups=hpc"
  assert.deepEqual(parsePartitionList(partition), ["douwj", "test"])
  assert.deepEqual(parseNodeCpus("64\n64\n64\n64\n64\n"), { capacity: 320, nodes: 5, nodeNames: [] })
  assert.deepEqual(parseNodeCpus("douwj01|64\ndouwj02|64\n"), {
    capacity: 128,
    nodes: 2,
    nodeNames: ["douwj01", "douwj02"],
  })
  assert.deepEqual(parseNodeCpus(""), { capacity: 0, nodes: 0, nodeNames: [] })
})

check("compressNodes", () => {
  assert.equal(compressNodes(["douwj01", "douwj02", "douwj03", "douwj05"]), "douwj01–03,05")
  assert.equal(compressNodes(["douwj03"]), "douwj03")
  assert.equal(compressNodes(["douwj10", "douwj09", "douwj01"]), "douwj01,09–10")
  assert.equal(compressNodes([]), "")
})

check("summarize: occupancy, grouping, pending, cost", () => {
  const rows = [
    { user: "hanjiayue", name: "F_01_A10_W40", state: "RUNNING", elapsed: "10:50:13", limit: "UNLIMITED", cores: 16, qos: "huge", nodelist: "douwj03" },
    { user: "hanjiayue", name: "F_01_A10_W40", state: "RUNNING", elapsed: "10:50:13", limit: "UNLIMITED", cores: 16, qos: "huge", nodelist: "douwj04" },
    { user: "anfeng", name: "MATLAB_Job", state: "RUNNING", elapsed: "4-09:18:05", limit: "UNLIMITED", cores: 1, qos: "normal", nodelist: "douwj01" },
    { user: "xiamingyu", name: "run.sh", state: "PENDING", elapsed: "0:00", limit: "4:00:00", cores: 64, qos: "huge", nodelist: "", reason: "Priority" },
  ]
  const free = summarize(rows, 320, 0, 1000)
  assert.equal(free.runningCount, 3)
  assert.equal(free.runningCores, 33)
  assert.equal(free.pendingCount, 1)
  assert.equal(free.pendingCores, 64)
  assert.equal(free.percent, 10) // 33/320
  assert.equal(free.groups.length, 2)
  const hj = free.groups.find((g) => g.user === "hanjiayue")
  assert.equal(hj.count, 2)
  assert.equal(hj.cores, 32)
  assert.equal(hj.qos, "huge")
  assert.equal(hj.limit, "UNLIMITED")
  assert.equal(hj.elapsed, "10h50m")
  assert.equal(hj.nodes, "douwj03–04")
  assert.equal(hj.cost, 0)
  assert.equal(free.cost, 0)
  assert.equal(free.groups[0].cores >= free.groups[1].cores, true)
  assert.equal(free.pendingGroups.length, 1)
  assert.equal(free.pendingGroups[0].user, "xiamingyu")
  assert.equal(free.pendingGroups[0].reason, "Priority")
  assert.equal(free.pendingGroups[0].limit, "4h00m")

  // priced: 16 cores, 10:50:13 -> 11 billed hours each
  const priced = summarize(rows.slice(0, 2), 320, 0.02, 1000)
  const g = priced.groups[0]
  assert.equal(g.cost, 2 * (16 * 0.02 * 11))
  assert.equal(Number(priced.cost.toFixed(2)), Number(g.cost.toFixed(2)))

  // unpriced partition
  const unknown = summarize(rows, 320, null, 1000)
  assert.equal(unknown.cost, null)
  assert.equal(unknown.groups[0].cost, null)

  // unknown capacity
  const noCap = summarize(rows, null, 0, 1000)
  assert.equal(noCap.percent, null)
})

check("splitBar and formatCost", () => {
  assert.equal(BLOCKS.length, 9)
  assert.deepEqual(splitBar(97), { full: 7, fraction: 6, emptyCells: 0 })
  assert.deepEqual(splitBar(100), { full: 8, fraction: 0, emptyCells: 0 })
  assert.deepEqual(splitBar(50), { full: 4, fraction: 0, emptyCells: 4 })
  assert.deepEqual(splitBar(5), { full: 0, fraction: 3, emptyCells: 7 })
  assert.deepEqual(splitBar(0), { full: 0, fraction: 0, emptyCells: 8 })
  assert.deepEqual(splitBar(null), { full: 0, fraction: 0, emptyCells: 8 })
  for (const pct of [0, 1, 5, 10, 13, 50, 97, 99, 100]) {
    const bar = splitBar(pct)
    assert.equal(bar.full + (bar.fraction ? 1 : 0) + bar.emptyCells, 8)
  }
  assert.equal(formatCost(0), "¥0.00")
  assert.equal(formatCost(null), "unknown")
  assert.equal(formatCost(1.5), "¥1.50")
})

check("mixColor", () => {
  assert.equal(mixColor("#000000", "#ffffff", 0), "#000000")
  assert.equal(mixColor("#000000", "#ffffff", 1), "#ffffff")
  assert.equal(mixColor("#000000", "#ffffff", 0.5), "#808080")
  assert.equal(mixColor("rgb(10, 20, 30)", "rgb(10, 20, 30)", 0.5), "#0a141e")
  assert.equal(mixColor("not-a-colour", "#ffffff", 0.5), null)
  assert.equal(mixColor({ buffer: { 0: 0, 1: 0, 2: 0, 3: 255 } }, { buffer: { 0: 255, 1: 255, 2: 255, 3: 255 } }, 0.5), "#808080")
})

check("display width, fitting and aliases", () => {
  assert.equal(displayWidth("abc"), 3)
  assert.equal(displayWidth("夏明宇"), 6)
  assert.equal(displayWidth("a夏b"), 4)
  assert.equal(displayWidth("韩嘉月"), 6)
  assert.equal(fitDisplay("夏明宇", 8), "夏明宇  ")
  assert.equal(displayWidth(fitDisplay("夏明宇", 8)), 8)
  assert.equal(fitDisplay("xiamingyu", 8), "xiaming…")
  assert.equal(displayWidth(fitDisplay("xiamingyu", 8)), 8)
  assert.equal(fitDisplay("四个汉字", 8), "四个汉字")
  assert.equal(fitDisplay("五个汉字名", 8), "五个汉… ")
  assert.equal(displayWidth(fitDisplay("五个汉字名", 8)), 8)
  assert.equal(fitDisplay("ab", 8), "ab      ")
  assert.equal(fitDisplay("run_A-base_line_46.s", 10), "run_A-bas…")
  assert.equal(displayWidth(fitDisplay("run_A-base_line_46.s", 10)), 10)
  const names = { xiamingyu: "夏明宇", anfeng: "安丰", vahid: "  " }
  assert.equal(resolveAlias(names, "xiamingyu"), "夏明宇")
  assert.equal(resolveAlias(names, "anfeng"), "安丰")
  assert.equal(resolveAlias(names, "someone"), "someone")
  assert.equal(resolveAlias(names, "vahid"), "vahid")
  assert.equal(resolveAlias(null, "xiamingyu"), "xiamingyu")
})

check("shortQos", () => {
  assert.equal(shortQos("normal"), "N")
  assert.equal(shortQos("huge"), "H")
  assert.equal(shortQos("hmem"), "M")
  assert.equal(shortQos("fast"), "F")
  assert.equal(shortQos("gpu-huge"), "GH")
  assert.equal(shortQos("normal/huge"), "N/H")
  assert.equal(shortQos(""), "?")
})

check("countBadge", () => {
  assert.equal(countBadge(1), "  ")
  assert.equal(countBadge(6), "×6")
  assert.equal(countBadge(9), "×9")
  assert.equal(countBadge(35), "³⁵")
  assert.equal(countBadge(99), "⁹⁹")
  assert.equal(displayWidth(countBadge(35)), 2)
})

check("nodeCells", () => {
  assert.equal(nodeCells("douwj01–10"), "01020304050607080910")
  assert.equal(nodeCells("douwj01,03–04"), "010304")
  assert.equal(nodeCells("intel004,006–007,010"), "04060710")
  assert.equal(nodeCells(""), "")
})

check("formatCompactTime", () => {
  assert.equal(formatCompactTime(null), "∞")
  assert.equal(formatCompactTime(45 * 60), "45m")
  assert.equal(formatCompactTime(47 * 60 + 20), "47m")
  assert.equal(formatCompactTime(12.1 * 3600), "12₁h")
  assert.equal(formatCompactTime(5.5 * 3600), "5₅h")
  assert.equal(formatCompactTime(8 * 3600), "8₀h")
  assert.equal(formatCompactTime(23.1 * 86400), "23₁d")
  assert.equal(formatCompactTime(24 * 3600), "1₀d")
  assert.equal(formatCompactTime(120 * 3600), "5₀d")
})

check("formatTimeToken / formatLimitToken", () => {
  // elapsed right-aligned, limit left-aligned: 4 + "/" + 4, slash at column 5
  assert.equal(formatTimeToken(45 * 60, null), " 45m/∞   ")
  assert.equal(formatTimeToken(12.1 * 3600, 5.5 * 3600), "12₁h/5₅h ")
  assert.equal(formatTimeToken(10.5 * 3600, 8 * 3600), "10₅h/8₀h ")
  assert.equal(formatTimeToken(null, 23.1 * 86400), "   ∞/23₁d")
  for (const [elapsed, limit] of [
    [45 * 60, null],
    [12.1 * 3600, 5.5 * 3600],
    [10.5 * 3600, 8 * 3600],
    [null, 24 * 3600],
  ]) {
    const token = formatTimeToken(elapsed, limit)
    assert.equal(token.indexOf("/"), TIME_PART_WIDTH, "slash must sit in one column")
    assert.equal(displayWidth(token), 9)
  }
  // queued rows have no elapsed side; their limit starts where a running limit starts
  assert.equal(formatLimitToken(8 * 3600), "     8₀h ")
  assert.equal(formatLimitToken(8 * 3600).indexOf("8"), TIME_PART_WIDTH + 1)
})

check("classifyNodes / nodeRuns", () => {
  const partition = Array.from({ length: 10 }, (_, i) => `douwj${String(i + 1).padStart(2, "0")}`)
  const cells = classifyNodes(partition, "douwj01,03–04")
  assert.equal(cells.length, 10)
  assert.deepEqual(
    cells.map((c) => (c.used ? "1" : "0")).join(""),
    "1011000000",
  )
  assert.deepEqual(nodeRuns(cells), [
    { text: "01", used: true },
    { text: "02", used: false },
    { text: "0304", used: true },
    { text: "050607080910", used: false },
  ])
  // no partition list: only used nodes, all marked used
  const fallback = classifyNodes(null, "douwj01,03")
  assert.deepEqual(fallback, [
    { cell: "01", used: true },
    { cell: "03", used: true },
  ])
})

console.log(`\n${passed} checks passed`)
