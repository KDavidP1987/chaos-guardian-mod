import { expect, test } from 'claude-code/testing'

import {
  addToAverage, asSlot, breakdownText, clippedMean, cpuBreakdown, keeperIntervals, lateDecision, lateWindow, asSnapshot, averageCpu, bandText, decideLease, fileTimeToMs, findIdle, findOrphans, findRoot,
  isRateGap, keeperAt, keeperCpu, keyOf, loadOf, nextSnapshot, outsideSessions, parseCpuTime, parseKeeper, parseMac,
  parseProtected, parseWindows, sessionTree, shortId, sustained, treeOf, windowsCpu, withoutNested,
} from '../hooks/core'
import type { GuardianConfig, Raw } from '../hooks/core'
import type { Proc, Slot, Snapshot } from '../types'

/** The kit's expect has no toBeCloseTo. */
const near = (actual: number | null | undefined, want: number) => expect(actual != null && Math.abs(actual - want) < 1e-6).toBe(true)

const MIN = 60_000
const T0 = 1_800_000_000_000
const IV = 5 * MIN
// FILETIME ticks for an epoch ms.
const ft = (ms: number) => String((ms + 11_644_473_600_000) * 10_000)

type Row = [number, number, string, string, string, number, number, number, number, string | null]
const row = (pid: number, ppid: number, name: string, createdMs: number, cpuSec = 0, ws = 100 * 1024 ** 2, cmd: string | null = null, io = 0): Row =>
  [pid, ppid, name, ft(createdMs), String(cpuSec * 1e7), ws, ws, io, 0, cmd]

const winSample = (rows: Row[], self = 900, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ v: 1, os: 'windows', self, cores: 4, memTotal: 16 * 1024 ** 3, memFree: 8 * 1024 ** 3, cpuIdle: '1000', cpuStamp: '2000', procs: rows, ...extra })

const CLAUDE_CMD = '"C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" --resume secret-token-here'

/** Session A: claude 100 → cmd 200 → node 300 (an MCP server) and node 310 (a dev server, started later). */
const baseRows = (cpu = { n300: 10, n310: 20 }): Row[] => [
  row(4, 0, 'System', T0 - 9_000_000),
  row(100, 50, 'claude.exe', T0, 50, 500 * 1024 ** 2, CLAUDE_CMD),
  row(200, 100, 'cmd.exe', T0 + 1_000, 0, 5 * 1024 ** 2),
  row(300, 100, 'node.exe', T0 + 5_000, cpu.n300, 400 * 1024 ** 2, 'node mcp-server.js'),
  row(310, 200, 'node.exe', T0 + 10 * MIN, cpu.n310, 600 * 1024 ** 2, 'node vite'),
  row(900, 100, 'powershell.exe', T0 + 20 * MIN, 1, 80 * 1024 ** 2),
]

const cfg: GuardianConfig = {
  orphanGraceMs: 10 * MIN, idleMs: 30 * MIN, idleMemBytes: 300 * 1024 ** 2, threshold: 90, sustainedMs: 10 * MIN,
  protectedNames: parseProtected('code, chrome.exe ,Docker'),
}

const slot = (over: Partial<Slot>): Slot => ({
  v: 1, sessionId: 'sess-a', name: 'proj', cwd: '/w/proj', rootPid: 100, rootCreated: ft(T0), startedAt: T0,
  heartbeatAt: T0, tree: [], load: null, ...over,
})

test('Windows parse: command lines are dropped, Claude processes are recognised', () => {
  const raw = parseWindows(winSample(baseRows()))
  expect(raw.procs.length).toBe(6)
  expect(raw.claude.has(100)).toBe(true)
  expect(raw.claude.has(300)).toBe(false)
  expect(JSON.stringify(raw.procs).includes('secret-token-here')).toBe(false)
  expect(JSON.stringify(raw.procs).includes('mcp-server')).toBe(false)
  expect(raw.procs[1]!.createdMs).toBe(T0)
  expect(raw.memUsed).toBe(8 * 1024 ** 3)
  expect(fileTimeToMs(ft(T0))).toBe(T0)
})

test('Windows parse: node is Claude only when its command line says claude-code', () => {
  const raw = parseWindows(winSample([row(7, 1, 'node.exe', T0, 0, 1, 'C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js'), row(8, 1, 'node.exe', T0, 0, 1, 'node server.js')]))
  expect(raw.claude.has(7)).toBe(true)
  expect(raw.claude.has(8)).toBe(false)
})

test('Windows parse: automated browsers are marked; malformed samples throw', () => {
  const raw = parseWindows(winSample([row(5, 1, 'chrome.exe', T0, 0, 1, 'automated')]))
  expect(raw.procs[0]!.automated).toBe(true)
  expect(() => parseWindows('not json')).toThrow()
  expect(() => parseWindows(JSON.stringify({ v: 2, os: 'windows', procs: [] }))).toThrow()
})

test('macOS parse: ps rows, vm_stat memory, args kept out of the result', () => {
  const text = [
    'self 900',
    'cores 8',
    'memtotal 17179869184',
    'pagesize 16384',
    'vm free: 100000',
    'vm active: 300000',
    'vm wired down: 100000',
    'vm occupied by compressor: 50000',
    'P   100     1 512000   1:02.50 Sat Nov 28 09:00:00 2026 /Users/me/.local/bin/claude',
    'P   300   100 409600   0:10.00 Sat Nov 28 09:00:05 2026 node',
    'P   900   100   2048   0:00.01 Sat Nov 28 09:20:00 2026 /bin/sh',
    'A 100 /Users/me/.local/bin/claude --resume secret-token-here',
    'A 300 node /x/mcp.js',
  ].join('\n')
  const raw = parseMac(text)
  expect(raw.cores).toBe(8)
  expect(raw.memUsed).toBe((300000 + 100000 + 50000) * 16384)
  expect(raw.procs[0]!.cpuSec).toBe(62.5)
  expect(raw.procs[0]!.name).toBe('claude')
  expect(raw.claude.has(100)).toBe(true)
  expect(raw.claude.has(300)).toBe(false)
  expect(JSON.stringify(raw.procs).includes('secret')).toBe(false)
  expect(findRoot(raw)?.pid).toBe(100)
  expect(parseCpuTime('1-02:03:04')).toBe(86400 + 7384)
})

test('root: nearest Claude ancestor; a reused parent pid breaks the chain', () => {
  const raw = parseWindows(winSample(baseRows()))
  expect(findRoot(raw)?.pid).toBe(100)
  // pid 100 now belongs to a claude.exe started AFTER the sampler: not its parent.
  const reused = parseWindows(winSample([row(100, 50, 'claude.exe', T0 + 30 * MIN), row(900, 100, 'powershell.exe', T0 + 20 * MIN)]))
  expect(findRoot(reused)).toBe(null)
  expect(findRoot(parseWindows(winSample([row(900, 77, 'powershell.exe', T0)])))).toBe(null)
})

test('tree: descendants only, a younger process with a reused parent pid is left out', () => {
  const rows = [...baseRows(), row(400, 310, 'esbuild.exe', T0 + 11 * MIN), row(500, 300, 'stray.exe', T0 - MIN)]
  const raw = parseWindows(winSample(rows))
  const root = raw.procs.find(p => p.pid === 100)!
  const pids = treeOf(raw.procs, root).map(p => p.pid).sort((a, b) => a - b)
  expect(pids).toEqual([100, 200, 300, 310, 400, 900])
  expect(treeOf(raw.procs, { pid: 100, created: 'other' })).toEqual([])
})

const snapAt = (rows: Row[], at: number, prev: Snapshot | null, extra: Record<string, unknown> = {}) =>
  nextSnapshot(parseWindows(winSample(rows, 900, extra)), prev, at, 'sess-a', IV)

test('CPU %: delta over wall time over cores; first sample, pid reuse and odd gaps give null', () => {
  const s1 = snapAt(baseRows(), T0 + 30 * MIN, null)
  expect(s1.procs.every(p => p.cpuPct === null)).toBe(true)
  expect(s1.cpu).toBe(null)
  // 5 min later node 310 used 60 s more CPU: 60 / 300 / 4 cores = 5 %.
  const s2 = snapAt(baseRows({ n300: 10, n310: 80 }), T0 + 35 * MIN, s1, { cpuIdle: '1600', cpuStamp: '3000' })
  near(s2.procs.find(p => p.pid === 310)!.cpuPct, 5)
  near(s2.cpu, 40)
  // pid 310 reused by a new process: no delta against the old one; its own CPU (30 s, all in this interval) counts.
  const reused = baseRows({ n300: 10, n310: 0 }).map(r => (r[0] === 310 ? row(310, 200, 'node.exe', T0 + 34 * MIN, 30) : r))
  near(snapAt(reused, T0 + 35 * MIN, s1).procs.find(p => p.pid === 310)!.cpuPct, 2.5)
  // A gap of 20 min (> 3 intervals) is not a rate.
  expect(snapAt(baseRows(), T0 + 50 * MIN, s1).procs.every(p => p.cpuPct === null)).toBe(true)
  expect(isRateGap(IV, IV)).toBe(true)
  expect(isRateGap(IV / 5, IV)).toBe(false)
  expect(windowsCpu('5', '10', '4', '20')).toBe(null)
})

test('CPU %: a process started since the previous reading counts all its CPU; one only missed by it does not', () => {
  const s1 = snapAt(baseRows(), T0 + 30 * MIN, null)
  // node 320 started 2 min ago and has used 120 s: 120 / 300 / 4 = 10 %.
  const rows = [...baseRows(), row(320, 100, 'node.exe', T0 + 33 * MIN, 120)]
  const s2 = snapAt(rows, T0 + 35 * MIN, s1)
  near(s2.procs.find(p => p.pid === 320)!.cpuPct, 10)
  // A process older than the previous reading that it did not list: its CPU may predate the interval, so unknown.
  const old = [...baseRows(), row(330, 100, 'node.exe', T0 + 20 * MIN, 120)]
  expect(snapAt(old, T0 + 35 * MIN, s1).procs.find(p => p.pid === 330)!.cpuPct).toBe(null)
  // No usable previous reading: still unknown.
  expect(snapAt(rows, T0 + 35 * MIN, null).procs.find(p => p.pid === 320)!.cpuPct).toBe(null)
  // Started while the listing ran, just after the snapshot's time (11-29: status-line scripts): new, so counted.
  const late = [...baseRows(), row(340, 100, 'bash.exe', T0 + 35 * MIN + 50, 3)]
  near(snapAt(late, T0 + 35 * MIN, s1).procs.find(p => p.pid === 340)!.cpuPct, 0.25)
})

test('session tree: keeps a detached chain it saw before, adds job members, never an older reused pid', () => {
  // claude 100 → bash 400 → node 410 (dev server); then bash 400 exits: node 410 has a dead parent.
  const withShell = [...baseRows(), row(400, 100, 'bash.exe', T0 + 15 * MIN), row(410, 400, 'node.exe', T0 + 16 * MIN), row(420, 410, 'node.exe', T0 + 17 * MIN)]
  const s1 = snapAt(withShell, T0 + 30 * MIN, null)
  const root = { pid: 100, created: ft(T0) }
  const before = sessionTree(s1.procs, root, []).map(keyOf)
  expect(before.includes(`410@${ft(T0 + 16 * MIN)}`)).toBe(true)
  const detached = withShell.filter(r => r[0] !== 400)
  // A later child of the detached node (430) comes along as a descendant.
  const s2 = snapAt([...detached, row(430, 410, 'node.exe', T0 + 32 * MIN)], T0 + 35 * MIN, s1)
  expect(treeOf(s2.procs, root).some(p => p.pid === 410)).toBe(false)
  const kept = sessionTree(s2.procs, root, before).map(p => p.pid)
  expect([410, 420, 430].every(pid => kept.includes(pid))).toBe(true)
  // A job member the walk cannot reach counts; a pid older than the root (a reused pid) does not.
  const s3 = snapAt([...baseRows(), row(500, 9999, 'node.exe', T0 + 25 * MIN), row(510, 9999, 'node.exe', T0 - MIN)], T0 + 35 * MIN, s1)
  const viaJob = sessionTree(s3.procs, root, [], [500, 510]).map(p => p.pid)
  expect(viaJob.includes(500)).toBe(true)
  expect(viaJob.includes(510)).toBe(false)
  // No root, no tree.
  expect(sessionTree(s3.procs, { pid: 100, created: 'other' }, before, [500])).toEqual([])
})

test('job keeper: lines parse strictly, CPU is Δ job time over Δ wall over cores, a reset is unknown', () => {
  const line = (cpuSec: number, tMs: number, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ v: 1, t: ft(tMs), cpu: String(cpuSec * 1e7), active: 3, members: 3, ws: 2 * 1024 ** 3, assigned: 4, failed: 1, pids: [100, 300], ...extra })
  const a = parseKeeper(line(100, T0))
  const b = parseKeeper(line(400, T0 + IV))
  if (a === null || b === null || 'error' in a || 'error' in b) throw new Error('keeper lines did not parse')
  // 300 s of CPU over 300 s on 4 cores = 25 %.
  near(keeperCpu(a, b, 4), 25)
  expect(keeperCpu(null, b, 4)).toBe(null)
  expect(keeperCpu(b, a, 4)).toBe(null)
  const reset = parseKeeper(line(5, T0 + 2 * IV))
  expect(reset !== null && !('error' in reset) && keeperCpu(b, reset, 4) === null).toBe(true)
  expect(parseKeeper('{"v":1,"error":"root not assigned"}')).toEqual({ error: 'root not assigned' })
  expect(parseKeeper(line(1, T0, { cpu: -5 }))).toBe(null)
  expect(parseKeeper(line(1, T0, { pids: ['x'] }))).toBe(null)
  expect(parseKeeper(line(1, T0, { unread: [0] }))).toBe(null)
  const withUnread = parseKeeper(line(1, T0, { unread: [300] }))
  expect(withUnread !== null && !('error' in withUnread) && withUnread.unread[0] === 300).toBe(true)
  expect(a.unread).toEqual([])
  expect(parseKeeper('not json')).toBe(null)
  // Readings are matched to a snapshot's time: the newest at or before it within the tolerance, else none.
  const history = [a, b, reset]
  expect(keeperAt(history, T0 + IV + 10_000, 30_000)).toBe(b)
  expect(keeperAt(history, T0 + IV / 2, 30_000)).toBe(null)
  // A reading 5 s after the snapshot never stands for it, even when it is the closest.
  const after = parseKeeper(line(500, T0 + IV + 5_000))
  const before = parseKeeper(line(390, T0 + IV - 20_000))
  if (after === null || before === null || 'error' in after || 'error' in before) throw new Error('keeper lines did not parse')
  expect(keeperAt([before, after], T0 + IV, 30_000)).toBe(before)
  expect(keeperAt([after], T0 + IV, 30_000)).toBe(null)
  expect(keeperAt([], T0, 30_000)).toBe(null)
})

test('load from the job: covers ended work, memory of every member, never below what the tree saw', () => {
  const s1 = snapAt(baseRows(), T0 + 30 * MIN, null)
  const s2 = snapAt(baseRows({ n300: 10, n310: 80 }), T0 + 35 * MIN, s1)
  const tree = treeOf(s2.procs, { pid: 100, created: ft(T0) })
  const fromTree = loadOf(s2, tree)
  expect(fromTree.source).toBe('tree')
  const everyone = tree.map(p => p.pid)
  const fromJob = loadOf(s2, tree, { cpu: 30, ws: 8 * 1024 ** 3, members: 12, pids: everyone })
  expect(fromJob.source).toBe('job')
  near(fromJob.cpu, 30)
  expect(fromJob.mem).toBe(8 * 1024 ** 3)
  expect(fromJob.count).toBe(12)
  // Partial overlap: 310 (600 MB, 5 % CPU) and 900 (80 MB) would not join; members are not counted twice.
  const partial = loadOf(s2, tree, { cpu: 1, ws: 2 * 1024 ** 3, members: 3, pids: [100, 200, 300] })
  near(partial.cpu, 6)
  expect(partial.mem).toBe(2 * 1024 ** 3 + (600 + 80) * 1024 ** 2)
  expect(partial.count).toBe(5)
  expect(partial.source).toBe('job')
  // A process outside the job whose CPU is unknown (no delta yet): the figure is a lower bound, marked ≈.
  const unknown = loadOf(s2, tree.map(p => (p.pid === 310 ? { ...p, cpuPct: null } : p)), { cpu: 1, ws: 1, members: 3, pids: [100, 200, 300] })
  expect(unknown.source).toBe('tree')
  // A member whose memory the keeper could not read (300: 400 MB) is counted from the sample, not as zero.
  const unread = loadOf(s2, tree, { cpu: 1, ws: 2 * 1024 ** 3, members: 3, pids: [100, 200, 300], unread: [300] })
  expect(unread.mem).toBe(2 * 1024 ** 3 + (600 + 80 + 400) * 1024 ** 2)
  near(unread.cpu, 6)
  // A job without a CPU delta yet (one reading so far) still gives memory; CPU then comes from the tree (≈).
  const firstReading = loadOf(s2, tree, { cpu: null, ws: 8 * 1024 ** 3, members: 12, pids: everyone })
  expect(firstReading.source).toBe('tree')
  expect(firstReading.mem).toBe(8 * 1024 ** 3)
  near(firstReading.cpu, 5)
  // A session started inside this one comes off this one's figures, never below zero.
  const inner = { ...fromTree, cpu: 10, mem: 3 * 1024 ** 3 }
  const outer = withoutNested(fromJob, [inner], s2.memTotal)
  near(outer.cpu, 20)
  expect(outer.mem).toBe(5 * 1024 ** 3)
  near(outer.memPct, (5 / 16) * 100)
  expect(withoutNested(fromJob, [{ ...inner, cpu: 99, mem: 99 * 1024 ** 3 }], s2.memTotal).cpu).toBe(0)
  expect(withoutNested(fromJob, [], s2.memTotal)).toEqual(fromJob)
  // An inner figure that is approximate (or unknown) makes the outer one approximate.
  expect(withoutNested(fromJob, [{ ...inner, source: 'job' }], s2.memTotal).source).toBe('job')
  expect(withoutNested(fromJob, [{ ...inner, source: 'tree' }], s2.memTotal).source).toBe('tree')
  expect(withoutNested(fromJob, [{ ...inner, source: 'job', cpu: null }], s2.memTotal).source).toBe('tree')
  near(outsideSessions(82, [{ ...fromJob, cpu: 30 }, { ...fromTree, cpu: 12 }, null]), 40)
  expect(outsideSessions(null, [fromJob])).toBe(null)
  expect(outsideSessions(10, [{ ...fromJob, cpu: 30 }])).toBe(0)
})

test('orphans: a process a live session counts as its own is never an ended session’s orphan', () => {
  const rows = [row(4, 0, 'System', T0 - 9_000_000), row(700, 9999, 'node.exe', T0 + 5 * MIN, 0, 900 * 1024 ** 2)]
  const key = `700@${ft(T0 + 5 * MIN)}`
  const ended = slot({ sessionId: 'gone', rootPid: 600, rootCreated: ft(T0), endedAt: T0 + 6 * MIN, heartbeatAt: T0 + 6 * MIN, tree: [key] })
  const live = slot({ sessionId: 'alive', heartbeatAt: T0 + 60 * MIN, startedAt: T0 + 50 * MIN, tree: [key] })
  let snap = snapAt(rows, T0 + 40 * MIN, null)
  for (let t = 40; t <= 55; t += 5) {
    const next = snapAt(rows, T0 + t * MIN, t === 40 ? null : snap)
    next.orphans = findOrphans(next, [ended], new Set(), cfg, T0 + t * MIN).orphans
    snap = next
  }
  const last = snapAt(rows, T0 + 60 * MIN, snap)
  expect(findOrphans(last, [ended], new Set(), cfg, T0 + 60 * MIN).due.length).toBe(1)
  expect(findOrphans(last, [ended, live], new Set(), cfg, T0 + 60 * MIN).due.length).toBe(0)
})

test('idle: quiet in every sample sets idleSince; any CPU resets it', () => {
  const s1 = snapAt(baseRows(), T0 + 30 * MIN, null)
  const s2 = snapAt(baseRows(), T0 + 35 * MIN, s1)
  expect(s2.procs.find(p => p.pid === 310)!.idleSince).toBe(T0 + 30 * MIN)
  const s3 = snapAt(baseRows(), T0 + 40 * MIN, s2)
  expect(s3.procs.find(p => p.pid === 310)!.idleSince).toBe(T0 + 30 * MIN)
  const s4 = snapAt(baseRows({ n300: 10, n310: 30 }), T0 + 45 * MIN, s3)
  expect(s4.procs.find(p => p.pid === 310)!.idleSince).toBe(null)
})

test('load and average: tree sums; the average counts each snapshot once and skips long gaps', () => {
  const s1 = snapAt(baseRows(), T0 + 30 * MIN, null)
  const s2 = snapAt(baseRows({ n300: 10, n310: 80 }), T0 + 35 * MIN, s1)
  const root = s2.procs.find(p => p.pid === 100)!
  const load = loadOf(s2, treeOf(s2.procs, root))
  expect(load.count).toBe(5)
  near(load.cpu, 5)
  expect(load.mem).toBe((500 + 5 + 400 + 600 + 80) * 1024 ** 2)
  let avg = addToAverage(null, { ...load, cpu: 2 }, IV)
  avg = addToAverage(avg, { ...load, at: load.at + IV, cpu: 4 }, IV)
  expect(addToAverage(avg, { ...load, at: load.at + IV, cpu: 99 }, IV)).toEqual(avg)
  avg = addToAverage(avg, { ...load, at: load.at + 2 * IV, cpu: 8 }, IV)
  near(averageCpu(avg), 6)
  const gap = addToAverage(avg, { ...load, at: load.at + 10 * IV, cpu: 100 }, IV)
  near(averageCpu(gap), 6)
})

test('lease: kept by its holder, taken when stale or ended, generation rises', () => {
  expect(decideLease(null, 'a', T0, false)).toEqual({ isMine: true, next: { sessionId: 'a', renewedAt: T0, generation: 1 } })
  const l = { sessionId: 'b', renewedAt: T0, generation: 4 }
  expect(decideLease(l, 'a', T0 + 60_000, false).isMine).toBe(false)
  expect(decideLease(l, 'a', T0 + 91_000, false).next?.generation).toBe(5)
  expect(decideLease(l, 'a', T0 + 1_000, true).isMine).toBe(true)
  // A clock that ran backwards is not expiry.
  expect(decideLease(l, 'a', T0 - 10 * MIN, false).isMine).toBe(false)
  expect(decideLease(l, 'b', T0 + 30_000, false).next).toEqual({ ...l, renewedAt: T0 + 30_000 })
})

test('files from other sessions are validated', () => {
  expect(asSlot(slot({}), T0)).not.toBe(null)
  expect(asSlot({ ...slot({}), v: 2 }, T0)).toBe(null)
  expect(asSlot(slot({ heartbeatAt: T0 + 10 * MIN }), T0)).toBe(null)
  expect(asSlot(slot({ tree: ['not a key'] }), T0)).toBe(null)
  expect(asSlot('garbage', T0)).toBe(null)
  expect(asSnapshot({ v: 1, at: T0, procs: [], cores: 0, memTotal: 1, history: [] }, T0)).toBe(null)
})

/** An ended session A whose dev server (310) and its child (400) survived; session B (claude 600) is live. */
function orphanWorld(at: number, prev: Snapshot | null, rootAlive = false) {
  const rows: Row[] = [
    ...(rootAlive ? [row(100, 50, 'claude.exe', T0, 0, 1, CLAUDE_CMD)] : []),
    row(310, 200, 'node.exe', T0 + 10 * MIN, 20, 600 * 1024 ** 2),
    row(400, 310, 'esbuild.exe', T0 + 11 * MIN, 1, 50 * 1024 ** 2),
    row(450, 1, 'Code.exe', T0 + 12 * MIN),
    row(460, 1, 'chrome.exe', T0 + 12 * MIN, 0, 1, 'automated'),
    row(600, 50, 'claude.exe', T0, 0, 1, CLAUDE_CMD),
    row(610, 600, 'node.exe', T0 + MIN),
  ]
  const raw = parseWindows(winSample(rows))
  return { raw, snap: nextSnapshot(raw, prev, at, 'sess-b', IV) }
}

const endedA = (tree: string[]) => slot({ endedAt: T0 + 40 * MIN, heartbeatAt: T0 + 40 * MIN, tree })
const k = (pid: number, ms: number) => `${pid}@${ft(ms)}`
const TREE_A = [k(100, T0), k(310, T0 + 10 * MIN), k(400, T0 + 11 * MIN), k(450, T0 + 12 * MIN), k(460, T0 + 12 * MIN), k(610, T0 + MIN)]

test('orphans: due only after the grace and two snapshots; protected names, live trees and Claude are never due', () => {
  const t1 = T0 + 45 * MIN
  const w1 = orphanWorld(t1, null)
  const r1 = findOrphans(w1.snap, [endedA(TREE_A)], w1.raw.claude, cfg, t1)
  expect(Object.keys(r1.orphans).sort()).toEqual([k(310, T0 + 10 * MIN), k(400, T0 + 11 * MIN), k(460, T0 + 12 * MIN)].sort())
  expect(r1.due).toEqual([])
  // 5 min later: grace (10 min) not passed.
  const t2 = t1 + 5 * MIN
  const w2 = orphanWorld(t2, { ...w1.snap, orphans: r1.orphans })
  const r2 = findOrphans(w2.snap, [endedA(TREE_A)], w2.raw.claude, cfg, t2)
  expect(r2.due).toEqual([])
  const t3 = t1 + 10 * MIN
  const w3 = orphanWorld(t3, { ...w2.snap, orphans: r2.orphans })
  const r3 = findOrphans(w3.snap, [endedA(TREE_A)], w3.raw.claude, cfg, t3)
  expect(r3.due.map(d => d.pid).sort()).toEqual([310, 400, 460])
  // Code.exe (protected), node 610 (inside live session B's tree) and claude are never listed.
  expect(r3.due.some(d => d.pid === 450 || d.pid === 610 || d.pid === 600)).toBe(false)
})

test('orphans: nothing when the session is live, its root still runs, or a pid was reused', () => {
  const t = T0 + 60 * MIN
  const prevOrphans = { [k(310, T0 + 10 * MIN)]: { firstSeen: T0 + 30 * MIN, from: 'sess-a', count: 6 } }
  const w = orphanWorld(t, null)
  const snap = { ...w.snap, orphans: prevOrphans }
  // Live (fresh heartbeat, no endedAt).
  expect(findOrphans(snap, [slot({ heartbeatAt: t - MIN, tree: TREE_A })], w.raw.claude, cfg, t).due).toEqual([])
  // Root still running with the same creation time.
  const alive = orphanWorld(t, null, true)
  expect(findOrphans({ ...alive.snap, orphans: prevOrphans }, [endedA(TREE_A)], alive.raw.claude, cfg, t).due).toEqual([])
  // The slot recorded 310 with another creation time: a different process now has that pid.
  expect(findOrphans(snap, [endedA([k(310, T0 + 2 * MIN)])], w.raw.claude, cfg, t).due).toEqual([])
  // No root recorded: never.
  expect(findOrphans(snap, [slot({ endedAt: t - 20 * MIN, rootPid: null, rootCreated: null, tree: TREE_A })], w.raw.claude, cfg, t).due).toEqual([])
  // A firstSeen in the future (clock ran back) restarts the grace.
  expect(findOrphans({ ...w.snap, orphans: { [k(310, T0 + 10 * MIN)]: { firstSeen: t + 5 * MIN, from: 'sess-a', count: 6 } } }, [endedA(TREE_A)], w.raw.claude, cfg, t).due).toEqual([])
  // With the evidence in place, the same world IS due (so the cases above fail for their own reason).
  expect(findOrphans(snap, [endedA(TREE_A)], w.raw.claude, cfg, t).due.map(d => d.pid)).toEqual([310])
})

test('orphans: a forward clock jump never shortens the grace; a stale previous snapshot resets the evidence', () => {
  // Seen once at t1; the clock then jumps 2 h. The wall-clock span is met, the sample count (3 at 5-min intervals
  // for a 10-min grace) is not.
  const t1 = T0 + 45 * MIN
  const w1 = orphanWorld(t1, null)
  const r1 = findOrphans(w1.snap, [endedA(TREE_A)], w1.raw.claude, cfg, t1)
  const t2 = t1 + 120 * MIN
  expect(findOrphans({ ...w1.snap, at: t2, orphans: r1.orphans }, [endedA(TREE_A)], w1.raw.claude, cfg, t2).due).toEqual([])
  // nextSnapshot drops evidence carried from a snapshot older than 3 intervals.
  const w2 = orphanWorld(t2, { ...w1.snap, orphans: r1.orphans })
  expect(w2.snap.orphans).toEqual({})
  // ... and keeps it from one within the interval.
  const w3 = orphanWorld(t1 + IV, { ...w1.snap, orphans: r1.orphans })
  expect(Object.keys(w3.snap.orphans).length).toBe(3)
})

test('idle flags: heavy, quiet long enough and in 3 readings; never the root; early root children are maybe-MCP', () => {
  const at = T0 + 90 * MIN
  const procs: Proc[] = parseWindows(winSample(baseRows())).procs.map(p => ({ ...p, idleSince: T0 + 30 * MIN, idleCount: 3 }))
  const root = procs.find(p => p.pid === 100)!
  const flags = findIdle(treeOf(procs, root), root, new Set([100]), cfg, at)
  expect(flags.map(f => f.pid).sort()).toEqual([300, 310])
  expect(flags.find(f => f.pid === 300)!.maybeMcp).toBe(true)
  expect(flags.find(f => f.pid === 310)!.maybeMcp).toBe(false)
  expect(findIdle(treeOf(procs, root), root, new Set([100]), cfg, T0 + 50 * MIN)).toEqual([])
  // Two readings are not enough, however long apart.
  const two = procs.map(p => ({ ...p, idleCount: 2 }))
  expect(findIdle(treeOf(two, root), root, new Set([100]), cfg, at)).toEqual([])
})

test('idle: an I/O counter that went backwards is unknown, not quiet', () => {
  const s1 = snapAt(baseRows(), T0 + 30 * MIN, null)
  // The previous reading had 10 000 bytes read; this one has 0.
  const s2 = snapAt(baseRows(), T0 + 35 * MIN, {
    ...s1, procs: s1.procs.map(p => (p.pid === 310 ? { ...p, ioRead: 10_000 } : p)),
  })
  const p = s2.procs.find(q => q.pid === 310)!
  expect(p.ioRate).toBe(null)
  expect(p.idleSince).toBe(null)
  expect(p.idleCount).toBe(0)
})

test('macOS: the sampler’s own CPU reading is the machine CPU', () => {
  const text = ['self 9', 'cores 8', 'memtotal 1000', 'cpuidle 63', 'P 9 1 10 0:00.01 Sat Nov 28 09:20:00 2026 sh'].join('\n')
  const raw = parseMac(text)
  expect(nextSnapshot(raw, null, T0, 'x', IV).cpu).toBe(37)
  expect(parseMac(text.replace('cpuidle 63', 'cpuidle ')).cpuIdleRaw).toBe(null)
})

test('slot validation: a bad endedAt, a root without its time, a non-string name are refused', () => {
  expect(asSlot({ ...slot({}), endedAt: 'yesterday' }, T0)).toBe(null)
  expect(asSlot({ ...slot({}), endedAt: T0 + 10 * MIN }, T0)).toBe(null)
  expect(asSlot({ ...slot({}), rootCreated: null }, T0)).toBe(null)
  expect(asSlot({ ...slot({}), name: 5 }, T0)).toBe(null)
  expect(asSlot(slot({ tree: ['300@Sat Nov 28 09:00:05 2026'] }), T0)).not.toBe(null)
  expect(asSlot({ ...slot({}), load: { at: T0, cpu: 'x', mem: 1, memPct: 1, ioRate: null, count: 1 } }, T0)).toBe(null)
})

test('snapshot validation: a written snapshot reads back; any malformed part refuses the whole', () => {
  const s1 = snapAt(baseRows(), T0 + 30 * MIN, null)
  const s2 = snapAt(baseRows(), T0 + 35 * MIN, s1)
  const at = T0 + 36 * MIN
  const good = JSON.parse(JSON.stringify({ ...s2, orphans: { [k(310, T0 + 10 * MIN)]: { firstSeen: T0 + 30 * MIN, from: 'a', count: 2 } } }))
  expect(asSnapshot(good, at)).not.toBe(null)
  expect(asSnapshot({ ...good, history: [{ at: T0, cpu: 'high', mem: 3 }] }, at)).toBe(null)
  expect(asSnapshot({ ...good, flags: { a: [{ key: 'x', pid: 1 }] } }, at)).toBe(null)
  expect(asSnapshot({ ...good, orphans: { [k(310, T0 + 10 * MIN)]: { firstSeen: T0, from: 'a', count: 0 } } }, at)).toBe(null)
  expect(asSnapshot({ ...good, alert: { since: T0, cpu: 'yes', mem: false } }, at)).toBe(null)
  expect(asSnapshot({ ...good, procs: [{ ...good.procs[0], ioRead: 'lots' }] }, at)).toBe(null)
  expect(asSnapshot({ ...good, cost: {} }, at)).toBe(null)
  expect(asSnapshot({ ...good, intervalMs: '120000' }, at)).toBe(null)
  expect(asSnapshot({ ...good, memTotal: Infinity }, at)).toBe(null)
  expect(asSnapshot({ ...good, cpu: -3 }, at)).toBe(null)
  const sl = slot({})
  expect(asSlot({ ...sl, load: { at: T0 + 10 * MIN, cpu: 1, mem: 1, memPct: 1, ioRate: null, count: 1 } }, T0)).toBe(null)
  expect(asSlot({ ...sl, load: { at: T0, cpu: -1, mem: 1, memPct: 1, ioRate: null, count: 1 } }, T0)).toBe(null)
  expect(asSlot({ ...sl, load: { at: T0, cpu: 1, mem: 1, memPct: 1, ioRate: -5, count: 1 } }, T0)).toBe(null)
  expect(asSlot({ ...sl, load: { at: T0, cpu: 1, mem: 1, memPct: 1, ioRate: 5, count: 1 } }, T0)).not.toBe(null)
})

test('orphans: evidence does not carry across a gap of two intervals (a 4-minute jump at a 2-minute interval)', () => {
  const iv2 = 2 * MIN
  const raw = (at: number) => orphanWorld(at, null).raw
  const s1 = nextSnapshot(raw(T0 + 45 * MIN), null, T0 + 45 * MIN, 'b', iv2)
  const r1 = findOrphans(s1, [endedA(TREE_A)], raw(0).claude, { ...cfg, orphanGraceMs: iv2 }, T0 + 45 * MIN)
  const s2 = nextSnapshot(raw(0), { ...s1, orphans: r1.orphans }, T0 + 49 * MIN, 'b', iv2)
  expect(s2.orphans).toEqual({})
  expect(findOrphans(s2, [endedA(TREE_A)], raw(0).claude, { ...cfg, orphanGraceMs: iv2 }, T0 + 49 * MIN).due).toEqual([])
  // One interval later instead: due.
  const s3 = nextSnapshot(raw(0), { ...s1, orphans: r1.orphans }, T0 + 47 * MIN, 'b', iv2)
  expect(findOrphans(s3, [endedA(TREE_A)], raw(0).claude, { ...cfg, orphanGraceMs: iv2 }, T0 + 47 * MIN).due.length).toBe(3)
})

test('sustained: every reading over the threshold across the window, two readings at least', () => {
  const pts = (vals: (number | null)[], mem = 50) => vals.map((cpu, i) => ({ at: T0 + i * IV, cpu, mem }))
  const at = T0 + 2 * IV
  expect(sustained(pts([95, 92, 97]), at, IV, cfg)).toEqual({ cpu: true, mem: false })
  expect(sustained(pts([95, 80, 97]), at, IV, cfg).cpu).toBe(false)
  expect(sustained(pts([95, null, 97]), at, IV, cfg).cpu).toBe(false)
  expect(sustained(pts([97]), T0, IV, cfg).cpu).toBe(false)
  expect(sustained(pts([10, 10, 10], 93), at, IV, cfg)).toEqual({ cpu: false, mem: true })
})

test('confirmation ids: stable for one identity, different for another', () => {
  expect(shortId('s', '310@1')).toBe(shortId('s', '310@1'))
  expect(shortId('s', '310@1')).not.toBe(shortId('s', '310@2'))
  expect(shortId('s', '310@1')).toMatch(/^g[0-9a-z]{1,4}$/)
})

test('band text', () => {
  const load = { at: T0, cpu: 3.21, mem: 1.4 * 1024 ** 3, memPct: 2.2, ioRate: 2048, count: 4 }
  expect(bandText({ load: null, average: null, machine: null, showIo: false, isRootKnown: true })).toBe('⚙ this session: measuring…')
  expect(bandText({ load, average: null, machine: null, showIo: false, isRootKnown: false })).toContain('n/a')
  const text = bandText({ load, average: { cpuWeighted: 630, cpuSeconds: 300, memWeighted: 570, memSeconds: 300, lastAt: T0 }, machine: { cpu: 41.4, memPct: 53.8 }, showIo: true, isRootKnown: true })
  expect(text).toBe('⚙ this session: CPU ≈3.2% (avg 2.1%) · mem 1.4 GB 2.2% (avg 1.9%) · I/O 2 KB/s · computer CPU 41% · mem 54%')
  const exact = bandText({ load: { ...load, source: 'job' }, average: null, machine: null, showIo: false, isRootKnown: true })
  expect(exact).toBe('⚙ this session: CPU 3.2% · mem 1.4 GB 2.2%')
  expect(keyOf({ pid: 1, created: 'x' })).toBe('1@x')
})

// ── 0.5 F1: who uses the CPU ────────────────────────────────────────────────────────────────────────────────────

const bp = (pid: number, name: string, cpuPct: number | null): Proc => ({
  pid, ppid: 1, name, created: `c${pid}`, createdMs: T0, cpuSec: 0, cpuPct, mem: 0, ioRead: null, ioWrite: null, ioRate: null, idleSince: null,
})
const bsnap = (cpu: number | null, procs: Proc[], at = T0): Snapshot => ({
  v: 1, at, os: 'windows', holder: 'h', intervalMs: 30_000, cores: 24, memTotal: 1, memUsed: 0, cpu, cpuIdleRaw: null, cpuStampRaw: null,
  procs, history: [], flags: {}, orphans: {}, alert: null, cost: { wallMs: 0 },
})
const brec = (id: string, root: number, tree: number[], cpu: number | null, source: 'job' | 'tree' = 'job', loadAt = T0): Slot =>
  slot({ sessionId: id, rootPid: root, rootCreated: `c${root}`, heartbeatAt: T0, tree: tree.map(p => `${p}@c${p}`),
    load: cpu === null ? null : { at: loadAt, cpu, mem: 0, memPct: 0, ioRate: null, count: tree.length, source } })

test('0.5 F1 breakdown: job figures above readable processes (11-30 case), outside top 3, unattributed', () => {
  // Session A's job says 30.8 % while its readable processes sum to 8 %: exited Vitest workers count.
  const s = bsnap(90, [bp(100, 'claude.exe', 3), bp(101, 'node.exe', 5), bp(4, 'System', 3), bp(7, 'OneDrive.Sync.Service', 4),
    bp(8, 'svchost', 4), bp(9, 'MsMpEng', 0.5), bp(10, 'idle?', null)])
  const b = cpuBreakdown(s, [brec('a', 100, [100, 101], 30.8)], T0 + 3 * MIN)!
  near(b.claude, 30.8)
  expect(b.approx).toBe(false)
  expect(b.outside.map(o => o.name)).toEqual(['OneDrive.Sync.Service', 'svchost', 'System'])
  near(b.outsideAll, 11.5)
  near(b.unattributed, 90 - 30.8 - 11.5)
  const t = breakdownText(b, T0 + 3 * MIN)
  expect(t).toContain('As of 3 min ago: Claude sessions 31%; outside Claude: OneDrive.Sync.Service 4.0%, svchost 4.0%, System 3.0%; 48% not attributed to a readable process (system or elevated processes')
  expect(t).toContain('Most of the load is outside')
  expect(t).not.toContain('about')
})

test('0.5 F1 breakdown: nested and overlapping records are approximate; a record without a matched load adds its exclusive processes', () => {
  const procs = [bp(100, 'claude.exe', 10), bp(200, 'claude.exe', 20), bp(201, 'node.exe', 5), bp(300, 'claude.exe', 6), bp(301, 'node.exe', 4)]
  // Job parent (includes child 200 in its tree) + job child: overlap → approximate, even under the total.
  let b = cpuBreakdown(bsnap(95, procs), [brec('p', 100, [100, 200, 201], 35), brec('c', 200, [200, 201], 25)], T0)!
  expect(b.approx).toBe(true)
  expect(b.unattributed).toBe(null)
  expect(breakdownText(b, T0)).toContain('Claude sessions about 60%')
  // Job parent + tree-source child: also approximate.
  b = cpuBreakdown(bsnap(95, procs), [brec('p', 100, [100, 200, 201], 35), brec('c', 200, [200, 201], 25, 'tree')], T0)!
  expect(b.approx).toBe(true)
  // Two overlapping tree-source records (a shared helper process).
  b = cpuBreakdown(bsnap(95, procs), [brec('a', 100, [100, 201], 15, 'tree'), brec('b', 300, [300, 301, 201], 15, 'tree')], T0)!
  expect(b.approx).toBe(true)
  // A child published after the parent's bounded wait: parts exceed the total → capped at it.
  b = cpuBreakdown(bsnap(50, procs), [brec('p', 100, [100, 200, 201], 35), brec('c', 200, [200, 201], 25)], T0)!
  expect(b.approx).toBe(true)
  expect(b.claude).toBe(50)
  // Disjoint records: exact. A record with no matched load (stale load) adds only processes in no matched tree.
  b = cpuBreakdown(bsnap(95, procs), [brec('a', 100, [100], 12), brec('b', 300, [300, 301, 100], 99, 'job', T0 - IV)], T0)!
  expect(b.approx).toBe(false)
  near(b.claude, 12 + 6 + 4)
  // Outside is everything in no record's tree.
  expect(b.outside.map(o => o.name)).toEqual(['claude.exe', 'node.exe'])
})

test('0.5 F1 breakdown: stale records and old snapshots; parts over the total; small unattributed hidden', () => {
  const procs = [bp(100, 'claude.exe', 10), bp(7, 'Teams', 2)]
  // A record whose heartbeat stopped is not a session: its processes count as outside.
  const stale = brec('a', 100, [100], 10)
  stale.heartbeatAt = T0 - 10 * MIN
  let b = cpuBreakdown(bsnap(20, procs), [stale], T0)!
  expect(b.claude).toBe(0)
  expect(b.outside.map(o => o.name)).toEqual(['claude.exe', 'Teams'])
  // No CPU figure, or a snapshot older than 15 min: no breakdown.
  expect(cpuBreakdown(bsnap(null, procs), [], T0)).toBe(null)
  expect(cpuBreakdown(bsnap(50, procs, T0 - 16 * MIN), [], T0)).toBe(null)
  expect(cpuBreakdown(bsnap(50, procs, T0 - 15 * MIN), [], T0)).not.toBe(null)
  // Disjoint, but job figure + outside exceed the total by more than 2 points: approximate.
  b = cpuBreakdown(bsnap(10, procs), [brec('a', 100, [100], 11)], T0)!
  expect(b.approx).toBe(true)
  near(b.claude, 10)
  // Within 2 points: exact; unattributed 0 and not shown.
  b = cpuBreakdown(bsnap(12, procs), [brec('a', 100, [100], 11)], T0)!
  expect(b.approx).toBe(false)
  expect(b.unattributed).toBe(0)
  const t = breakdownText(b, T0)
  expect(t).toBe('As of less than a minute ago: Claude sessions 11%; outside Claude: Teams 2.0%.')
})

test('0.7 M6 breakdown: the asking session sees its own share, only when it has a figure for this snapshot', () => {
  const procs = [bp(100, 'claude.exe', 10), bp(300, 'claude.exe', 6), bp(7, 'Teams', 2)]
  const recs = () => [brec('me', 100, [100], 30), brec('other', 300, [300], 50)]
  let b = cpuBreakdown(bsnap(88, procs), recs(), T0, 'me')!
  expect(b.own).toBe(30)
  expect(breakdownText(b, T0)).toContain('Claude sessions 80% (this session 30%)')
  // No ownId (as before 0.7), an unknown id, or a stale own load: no own figure, text unchanged.
  b = cpuBreakdown(bsnap(88, procs), recs(), T0)!
  expect(b.own).toBe(null)
  expect(breakdownText(b, T0)).not.toContain('this session')
  expect(cpuBreakdown(bsnap(88, procs), recs(), T0, 'nobody')!.own).toBe(null)
  b = cpuBreakdown(bsnap(88, procs), [brec('me', 100, [100], 30, 'job', T0 - IV), brec('other', 300, [300], 50)], T0, 'me')!
  expect(b.own).toBe(null)
  expect(breakdownText(b, T0)).not.toContain('this session')
  // An idle own session still shows 0 %.
  b = cpuBreakdown(bsnap(88, procs), [brec('me', 100, [100], 0), brec('other', 300, [300], 50)], T0, 'me')!
  expect(breakdownText(b, T0)).toContain('(this session 0')
})

// ── 0.5 F3b: heavy work found by CPU ────────────────────────────────────────────────────────────────────────────

/** Keeper readings every `stepMs` from T0, each interval at the given share of a 24-core machine. */
const keeperRun = (shares: number[], stepMs = 15_000, cores = 24) => {
  let cpu = 0n
  const out = [{ t: ft(T0), cpu: '0', active: 1, members: 1, ws: 0, assigned: 1, failed: 0, pids: [1], unread: [] }]
  shares.forEach((pct, i) => {
    cpu += BigInt(Math.round((pct / 100) * cores * stepMs * 10_000))
    out.push({ t: ft(T0 + (i + 1) * stepMs), cpu: String(cpu), active: 1, members: 1, ws: 0, assigned: 1, failed: 0, pids: [1], unread: [] })
  })
  return out
}

test('0.5 F3b keeper intervals and window: gaps over 45 s skipped; too little data means no decision', () => {
  const iv = keeperIntervals(keeperRun([10, 20, 30]), 24)
  expect(iv.length).toBe(3)
  near(iv[1]!.pct, 20)
  // A 60-s gap between readings is not an interval.
  const gap = keeperRun([10, 10], 60_000)
  expect(keeperIntervals(gap, 24).length).toBe(0)
  const at = T0 + 45_000
  expect(lateWindow(iv, at, 60_000, 3, 45_000)!.length).toBe(3)
  expect(lateWindow(iv, at, 60_000, 4, 45_000)).toBe(null)
  expect(lateWindow(iv.slice(1), at, 60_000, 2, 45_000)).toBe(null)
})

test('0.5.1 R5 clipped mean: an interval straddling the window counts only its part inside; too little data is null', () => {
  const s = 1_000
  const iv = [{ at: T0 + 15 * s, ms: 15 * s, pct: 100 }, { at: T0 + 30 * s, ms: 15 * s, pct: 0 }, { at: T0 + 45 * s, ms: 15 * s, pct: 0 }, { at: T0 + 60 * s, ms: 15 * s, pct: 0 }]
  // Window [7.5 s, 67.5 s]: the first interval counts 7.5 s of its 15; cover 52.5 s; mean 750 / 52.5.
  near(clippedMean(iv, T0 + 67.5 * s, 60 * s, 3, 45 * s), (100 * 7.5) / 52.5)
  // Unclipped it would be 25 %: clipping matters.
  near(clippedMean(iv, T0 + 60 * s, 60 * s, 3, 45 * s), 25)
  // Under 45 s covered, or under 3 intervals: no decision.
  expect(clippedMean(iv, T0 + 100 * s, 60 * s, 3, 45 * s)).toBe(null)
  expect(clippedMean(iv.slice(0, 2), T0 + 30 * s, 60 * s, 3, 0)).toBe(null)
  // An interval ending after `at` counts only up to `at`.
  near(clippedMean([{ at: T0 + 70 * s, ms: 70 * s, pct: 50 }, ...iv.slice(1)], T0 + 60 * s, 60 * s, 3, 45 * s), (50 * 60 + 0) / (60 + 45))
})

test('0.5 F3b late decision: start on 2 cores for 60 s with a light call; end on no light call, a heavy claim, or 120 s under 1 core', () => {
  const base = { hasLate: false, hasHeavy: false, lightCount: 1, cores: 24, cooldownUntil: 0 }
  const busy = keeperIntervals(keeperRun([9, 10, 12, 15]), 24)
  const at = T0 + 60_000
  expect(lateDecision({ ...base, intervals: busy, at })).toBe('start')
  // 0.5.1 (R5): one interval under 2 cores' worth (8.33 %) no longer blocks it; the mean (11 %) starts it.
  expect(lateDecision({ ...base, intervals: keeperIntervals(keeperRun([9, 8, 12, 15]), 24), at })).toBe('start')
  // A mean under 2 cores' worth (8 %, one interval at 14 %): no start.
  expect(lateDecision({ ...base, intervals: keeperIntervals(keeperRun([5, 6, 7, 14]), 24), at })).toBe(null)
  expect(lateDecision({ ...base, lightCount: 0, intervals: busy, at })).toBe(null)
  expect(lateDecision({ ...base, hasHeavy: true, intervals: busy, at })).toBe(null)
  expect(lateDecision({ ...base, cooldownUntil: at + 1, intervals: busy, at })).toBe(null)
  expect(lateDecision({ ...base, intervals: busy.slice(0, 2), at })).toBe(null)
  // Ends.
  const late = { ...base, hasLate: true }
  expect(lateDecision({ ...late, lightCount: 0, intervals: busy, at })).toBe('end-light')
  expect(lateDecision({ ...late, hasHeavy: true, intervals: busy, at })).toBe('end-heavy')
  const quiet = keeperIntervals(keeperRun([3, 2, 1, 1, 2, 3, 1, 2]), 24)
  expect(lateDecision({ ...late, intervals: quiet, at: T0 + 120_000 })).toBe('end-low')
  // 1 core's worth is 4.17 %: one interval at 5 % keeps it.
  const mixed = keeperIntervals(keeperRun([3, 2, 5, 1, 2, 3, 1, 2]), 24)
  expect(lateDecision({ ...late, intervals: mixed, at: T0 + 120_000 })).toBe(null)
  // Too little data: keeps it.
  expect(lateDecision({ ...late, intervals: quiet.slice(0, 4), at: T0 + 120_000 })).toBe(null)
})
