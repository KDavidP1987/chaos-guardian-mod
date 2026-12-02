// chaos-guardian core: pure functions over samples, snapshots and slots. No engine calls here, so every rule is
// tested directly (tests/core.test.ts). Command lines are read only to find Claude processes and are dropped here.
import type { Average, Flag, Lease, Load, MachinePoint, Proc, Slot, Snapshot } from '../types'

/** A raw reading before CPU deltas: what one sampler run saw. */
export type Raw = {
  os: 'windows' | 'macos'
  /** The sampler's own pid (its ancestry leads to the session's Claude process). */
  self: number
  cores: number
  memTotal: number
  memUsed: number
  cpuIdleRaw: string | null
  cpuStampRaw: string | null
  procs: Proc[]
  /** pid → is a Claude process (from the command line, which is not kept). */
  claude: Set<number>
  /** 0.7.2 (P3): when the computer started, epoch ms; absent or null when the sampler did not say. */
  bootMs?: number | null
}

/** 0.7.2 (P3): a boot time only when plausible: a whole number of ms, in the past, within ten years. */
export function asBootMs(v: unknown, now: number): number | null {
  if (typeof v !== 'number' || !Number.isInteger(v)) return null
  return v > 0 && v <= now && now - v < 10 * 365 * 24 * 60 * 60_000 ? v : null
}

/** macOS `kern.boottime` text (`{ sec = 1796240633, usec = 500000 } Wed Dec  2 …`) → epoch ms, or null. */
export function parseBootTime(text: string): number | null {
  const m = text.match(/\bsec\s*=\s*(\d{1,12})\b/)
  return m ? Number(m[1]) * 1000 : null
}

export const IDLE_CPU_CORE_PCT = 0.1
export const IDLE_IO_BPS = 1024
/** Quiet readings in a row before a process counts as idle (the first reading has no delta, so 3 = 2 quiet intervals + start). */
export const IDLE_MIN_SAMPLES = 3
export const HISTORY_MS = 60 * 60_000
export const STALE_SLOT_MS = 3 * 60_000
export const LEASE_TAKEOVER_MS = 90_000
export const MCP_WINDOW_MS = 60_000
/** A process started up to this long after a snapshot's time (while the listing ran) still counts as new in it. */
export const LISTING_SLACK_MS = 60_000

export const keyOf = (p: { pid: number; created: string }) => `${p.pid}@${p.created}`

const CLAUDE_NAME = /^claude(\.exe)?$/i
const RUNTIME_NAME = /^(node|bun)(\.exe)?$/i
const CLAUDE_CMD = /claude-code|@anthropic-ai[\\/]claude/i

export const isClaudeName = (name: string, cmd: string | null) =>
  CLAUDE_NAME.test(name) || (RUNTIME_NAME.test(name) && cmd !== null && CLAUDE_CMD.test(cmd))

const baseName = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path

// ── parsing ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** Windows FILETIME ticks (100 ns since 1601) as epoch ms. */
export const fileTimeToMs = (ticks: string) => {
  const n = Number(ticks)
  return Number.isFinite(n) && n > 0 ? Math.round(n / 10_000 - 11_644_473_600_000) : 0
}

/** One line of sampler/windows.ps1 output. Throws on anything malformed (the tick is then skipped). */
export function parseWindows(text: string): Raw {
  const o = JSON.parse(text.trim()) as {
    v: number; os: string; self: number; cores: number; memTotal: number; memFree: number
    cpuIdle: string; cpuStamp: string; procs: unknown[]; boot?: unknown
  }
  if (o.v !== 1 || o.os !== 'windows' || !Array.isArray(o.procs) || !(o.cores > 0) || !(o.memTotal > 0)) {
    throw new Error('not a chaos-guardian windows sample')
  }
  const procs: Proc[] = []
  const claude = new Set<number>()
  for (const row of o.procs) {
    if (!Array.isArray(row) || row.length < 10) continue
    const [pid, ppid, name, created, cpu, ws, , rd, wr, cmd] = row as [number, number, string, string, string, number, number, number, number, string | null]
    if (!Number.isInteger(pid) || pid <= 0) continue
    const nm = String(name ?? '')
    if (isClaudeName(nm, typeof cmd === 'string' ? cmd : null)) claude.add(pid)
    procs.push({
      pid, ppid: Number(ppid) || 0, name: nm, created: String(created), createdMs: fileTimeToMs(String(created)),
      ...(cmd === 'automated' ? { automated: true } : {}),
      cpuSec: Number(cpu) / 1e7, cpuPct: null, mem: Number(ws) || 0,
      ioRead: Number(rd) || 0, ioWrite: Number(wr) || 0, ioRate: null, idleSince: null,
    })
  }
  return {
    os: 'windows', self: Number(o.self), cores: o.cores, memTotal: o.memTotal,
    memUsed: Math.max(0, o.memTotal - (Number(o.memFree) || 0)),
    cpuIdleRaw: String(o.cpuIdle), cpuStampRaw: String(o.cpuStamp), procs, claude,
    bootMs: typeof o.boot === 'number' ? o.boot : null,
  }
}

/** `ps` cputime: `[[dd-]hh:]mm:ss[.cc]` → seconds. */
export function parseCpuTime(s: string): number {
  const m = s.trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/)
  if (!m) return NaN
  return (Number(m[1] ?? 0) * 86400) + (Number(m[2] ?? 0) * 3600) + Number(m[3]) * 60 + Number(m[4])
}

/** sampler/macos.sh output → Raw. */
export function parseMac(text: string): Raw {
  let self = 0
  let cores = 0
  let memTotal = 0
  let page = 4096
  let cpuIdle: string | null = null
  let bootMs: number | null = null
  const vm: Record<string, number> = {}
  const procs: Proc[] = []
  const args = new Map<number, string>()
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('self ')) self = Number(line.slice(5))
    else if (line.startsWith('cores ')) cores = Number(line.slice(6))
    else if (line.startsWith('boot ')) bootMs = parseBootTime(line.slice(5))
    else if (line.startsWith('memtotal ')) memTotal = Number(line.slice(9))
    else if (line.startsWith('pagesize ')) page = Number(line.slice(9)) || page
    else if (line.startsWith('cpuidle ')) cpuIdle = Number.isFinite(Number(line.slice(8))) && line.slice(8).trim() !== '' ? line.slice(8).trim() : null
    else if (line.startsWith('vm ')) {
      const m = line.match(/^vm (.+): (\d+)$/)
      if (m && m[1]) vm[m[1]] = Number(m[2])
    } else if (line.startsWith('P ')) {
      const t = line.slice(2).trim().split(/\s+/)
      if (t.length < 10) continue
      const [pid, ppid, rss, cpu, dow, mon, day, hms, year, ...comm] = t
      const created = `${dow} ${mon} ${day} ${hms} ${year}`
      const cpuSec = parseCpuTime(cpu ?? '')
      if (!Number(pid) || !Number.isFinite(cpuSec)) continue
      procs.push({
        pid: Number(pid), ppid: Number(ppid), name: baseName(comm.join(' ')), created,
        createdMs: Date.parse(`${mon} ${day} ${year} ${hms}`) || 0,
        cpuSec, cpuPct: null, mem: Number(rss) * 1024, ioRead: null, ioWrite: null, ioRate: null, idleSince: null,
      })
    } else if (line.startsWith('A ')) {
      const m = line.slice(2).trim().match(/^(\d+)\s+(.*)$/)
      if (m) args.set(Number(m[1]), m[2] ?? '')
    }
  }
  if (!(cores > 0) || !(memTotal > 0) || procs.length === 0) throw new Error('not a chaos-guardian macos sample')
  const claude = new Set<number>()
  for (const p of procs) {
    const a = args.get(p.pid) ?? null
    if (a === 'automated') p.automated = true
    else if (isClaudeName(p.name, a)) claude.add(p.pid)
  }
  const used = ((vm['active'] ?? 0) + (vm['wired down'] ?? 0) + (vm['occupied by compressor'] ?? 0)) * page
  return { os: 'macos', self, cores, memTotal, memUsed: Math.min(used, memTotal), cpuIdleRaw: cpuIdle, cpuStampRaw: null, procs, claude, bootMs }
}

// ── trees ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** A parent counts only when it is no younger than the child: a dead parent's pid can be reused later. */
const isParentOf = (parent: Proc, child: Proc) =>
  parent.pid === child.ppid && parent.pid !== child.pid && (parent.createdMs === 0 || child.createdMs === 0 || parent.createdMs <= child.createdMs)

export function byPid(procs: Proc[]) {
  return new Map(procs.map(p => [p.pid, p]))
}

/** The nearest Claude process above `pid` (the sampler), or null when none or the chain is broken. */
export function findRoot(raw: Raw, pid = raw.self): Proc | null {
  const map = byPid(raw.procs)
  let cur = map.get(pid)
  for (let i = 0; cur !== undefined && i < 40; i++) {
    const parent = map.get(cur.ppid)
    if (parent === undefined || !isParentOf(parent, cur)) return null
    if (raw.claude.has(parent.pid)) return parent
    cur = parent
  }
  return null
}

/** The root and every process descended from it (each link checked by creation time). */
export function treeOf(procs: Proc[], root: { pid: number; created: string }): Proc[] {
  const map = byPid(procs)
  const top = map.get(root.pid)
  if (top === undefined || top.created !== root.created) return []
  const kids = new Map<number, Proc[]>()
  for (const p of procs) {
    const list = kids.get(p.ppid)
    if (list) list.push(p)
    else kids.set(p.ppid, [p])
  }
  const out: Proc[] = [top]
  const seen = new Set([top.pid])
  for (let i = 0; i < out.length; i++) {
    const parent = out[i]!
    for (const c of kids.get(parent.pid) ?? []) {
      if (!seen.has(c.pid) && isParentOf(parent, c)) {
        seen.add(c.pid)
        out.push(c)
      }
    }
  }
  return out
}

/**
 * A session's processes: its tree, plus what was the session's before and still runs (same pid and creation time),
 * plus the Windows job's members, plus every descendant of those. Windows never reparents, so a process whose
 * shell exited falls out of the tree walk; these keep it counted.
 */
export function sessionTree(procs: Proc[], root: { pid: number; created: string }, previous: Iterable<string>, jobPids: Iterable<number> = []): Proc[] {
  const base = treeOf(procs, root)
  const top = base[0]
  if (top === undefined) return []
  const out = [...base]
  const seen = new Set(base.map(keyOf))
  const add = (p: Proc) => {
    if (seen.has(keyOf(p))) return
    seen.add(keyOf(p))
    out.push(p)
  }
  const byKey = new Map(procs.map(p => [keyOf(p), p]))
  for (const key of previous) {
    const p = byKey.get(key)
    if (p !== undefined) add(p)
  }
  const map = byPid(procs)
  for (const pid of jobPids) {
    const p = map.get(pid)
    // A job member is never older than the session's root (a reused pid would be).
    if (p !== undefined && (top.createdMs === 0 || p.createdMs === 0 || p.createdMs >= top.createdMs)) add(p)
  }
  const kids = new Map<number, Proc[]>()
  for (const p of procs) {
    const list = kids.get(p.ppid)
    if (list) list.push(p)
    else kids.set(p.ppid, [p])
  }
  for (let i = base.length; i < out.length; i++) {
    const parent = out[i]!
    for (const c of kids.get(parent.pid) ?? []) if (isParentOf(parent, c)) add(c)
  }
  return out
}

// ── the Windows job keeper ──────────────────────────────────────────────────────────────────────────────────────

/** One line of sampler/keeper-windows.ps1: the job's totals at `t` (FILETIME ticks). */
export type KeeperReading = {
  t: string; cpu: string; active: number; members: number; ws: number; assigned: number; failed: number; pids: number[]
  /** Members whose working set could not be read (not in `ws`). */
  unread: number[]
  /** The computer's raw CPU counters at this reading (0.2.0 keepers); null when absent or unread. */
  mIdle?: string | null
  mStamp?: string | null
  /** The computer's committed bytes and commit limit (0.3 keepers, C5); null when absent or unread. */
  cBytes?: string | null
  cLimit?: string | null
  /** 0.6 (G1): members at or over the warning size (private commit, bytes), the cap set in MB, and why it failed. */
  big?: { pid: number; commit: number }[]
  cap?: number
  capErr?: string | null
}

/** A keeper line, `{ error }` when it says why it stopped, or null for anything else. */
export function parseKeeper(line: string): KeeperReading | { error: string } | null {
  try {
    const o = JSON.parse(line.trim()) as Record<string, unknown>
    if (o.v !== 1) return null
    if (typeof o.error === 'string') return { error: o.error.slice(0, 120) }
    const isTicks = (s: unknown): s is string => typeof s === 'string' && /^\d{1,20}$/.test(s)
    const isCount = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 0
    if (!isTicks(o.t) || !isTicks(o.cpu) || !isCount(o.active) || !isCount(o.members) || !isNonNeg(o.ws) || !isCount(o.assigned) || !isCount(o.failed)) return null
    const isPids = (a: unknown): a is number[] => Array.isArray(a) && a.length <= 8192 && a.every(p => Number.isInteger(p) && p > 0)
    if (!isPids(o.pids)) return null
    // `unread` is absent from older keepers: none.
    const unread = o.unread === undefined ? [] : o.unread
    if (!isPids(unread)) return null
    const counter = (x: unknown) => (isTicks(x) ? x : null)
    // 0.6 (G1): big members and the cap; absent from older keepers. A malformed entry is dropped, not the line.
    const big = Array.isArray(o.big)
      ? (o.big as unknown[]).slice(0, 8).flatMap(b => {
          const e = b as { pid?: unknown; commit?: unknown } | null
          return e !== null && typeof e === 'object' && Number.isInteger(e.pid) && (e.pid as number) > 0 && isNonNeg(e.commit) ? [{ pid: e.pid as number, commit: e.commit as number }] : []
        })
      : []
    return {
      t: o.t, cpu: o.cpu, active: o.active, members: o.members, ws: o.ws as number, assigned: o.assigned, failed: o.failed, pids: o.pids, unread,
      mIdle: counter(o.mIdle), mStamp: counter(o.mStamp), cBytes: counter(o.cBytes), cLimit: counter(o.cLimit),
      big, cap: isCount(o.cap) ? o.cap : 0, capErr: typeof o.capErr === 'string' ? o.capErr.slice(0, 120) : null,
    }
  } catch {
    return null
  }
}

/**
 * The session's share of the whole machine between two keeper readings: Δ job CPU time / Δ wall time / cores.
 * Null when it cannot be known: no earlier reading, time not moving forward, or a counter that went backwards
 * (a new job after a reload).
 */
export function keeperCpu(prev: KeeperReading | null, cur: KeeperReading, cores: number): number | null {
  if (prev === null || !(cores > 0)) return null
  try {
    const dCpu = Number(BigInt(cur.cpu) - BigInt(prev.cpu))
    const dT = Number(BigInt(cur.t) - BigInt(prev.t))
    if (!(dT > 0) || dCpu < 0) return null
    return clamp((dCpu / dT / cores) * 100)
  } catch {
    return null
  }
}

/**
 * The newest keeper reading taken at or before `atMs` (epoch ms), if one is within `toleranceMs`: session CPU is
 * measured between the readings at the two ends of the snapshot's own interval, so it covers the same period as
 * the computer's figure, however late the session reads the snapshot; nothing after the snapshot stands for it.
 */
export function keeperAt(readings: readonly KeeperReading[], atMs: number, toleranceMs: number): KeeperReading | null {
  let best: KeeperReading | null = null
  let bestGap = Infinity
  for (const r of readings) {
    const gap = atMs - fileTimeToMs(r.t)
    if (gap >= 0 && gap <= toleranceMs && gap < bestGap) {
      best = r
      bestGap = gap
    }
  }
  return best
}

/**
 * The keeper reading that starts a snapshot's interval: the newest at or before `startMs` (within tolerance), or,
 * for a session that started inside the interval, its first reading after `startMs` and before `endMs` (E9), so
 * its first snapshot shows the part of the interval it was there for instead of n/a.
 */
export function keeperStart(readings: readonly KeeperReading[], startMs: number, endMs: number, toleranceMs: number): KeeperReading | null {
  const before = keeperAt(readings, startMs, toleranceMs)
  if (before !== null) return before
  let first: KeeperReading | null = null
  for (const r of readings) {
    const t = fileTimeToMs(r.t)
    if (t > startMs && t < endMs && (first === null || t < fileTimeToMs(first.t))) first = r
  }
  return first
}

/**
 * The computer's CPU now from the keeper's two newest readings (P4): at most 20 s apart, the newest at most 40 s
 * old (by `gotAt`). Null when they are missing or too far apart.
 */
export function keeperMachineCpu(readings: readonly KeeperReading[], newestGotAt: number | null, at: number): number | null {
  if (readings.length < 2 || newestGotAt === null || at - newestGotAt > 40_000) return null
  const a = readings[readings.length - 2]!
  const b = readings[readings.length - 1]!
  if (fileTimeToMs(b.t) - fileTimeToMs(a.t) > 20_000) return null
  return windowsCpu(a.mIdle ?? null, a.mStamp ?? null, b.mIdle ?? null, b.mStamp ?? null)
}

/** Computer CPU not used by any open Claude session (other programs, and on macOS short-lived session work). */
export function outsideSessions(machineCpu: number | null, loads: (Load | null)[]): number | null {
  if (machineCpu === null) return null
  const known = loads.filter((l): l is Load => l !== null && l.cpu !== null)
  return clamp(machineCpu - known.reduce((s, l) => s + (l.cpu ?? 0), 0))
}

// ── heavy work found by CPU (0.5, F3b) ──────────────────────────────────────────────────────────────────────────

/** One keeper interval: the session's CPU share between two consecutive readings, and when it ended. */
export type CpuInterval = { at: number; ms: number; pct: number }

/** Intervals between consecutive keeper readings at most `maxGapMs` apart (both valid, time moving forward). */
export function keeperIntervals(history: readonly KeeperReading[], cores: number, maxGapMs = 45_000): CpuInterval[] {
  const out: CpuInterval[] = []
  for (let i = 1; i < history.length; i++) {
    const a = history[i - 1]!
    const b = history[i]!
    const ms = fileTimeToMs(b.t) - fileTimeToMs(a.t)
    if (!(ms > 0) || ms > maxGapMs) continue
    const pct = keeperCpu(a, b, cores)
    if (pct !== null) out.push({ at: fileTimeToMs(b.t), ms, pct })
  }
  return out
}

/**
 * The intervals ending within the last `spanMs` when there are at least `minIntervals` of them covering at least
 * `minCoverMs` together; null otherwise (not enough data: nothing changes).
 */
export function lateWindow(intervals: readonly CpuInterval[], at: number, spanMs: number, minIntervals: number, minCoverMs: number): CpuInterval[] | null {
  const recent = intervals.filter(v => v.at <= at && v.at > at - spanMs)
  return recent.length >= minIntervals && recent.reduce((s, v) => s + v.ms, 0) >= minCoverMs ? recent : null
}

/**
 * 0.5.1 (R5): the CPU mean of the last `spanMs`, each interval clipped to the window and weighted by its clipped
 * length; null unless at least `minIntervals` intervals overlap it and cover at least `minCoverMs` together.
 */
export function clippedMean(intervals: readonly CpuInterval[], at: number, spanMs: number, minIntervals: number, minCoverMs: number): number | null {
  const from = at - spanMs
  let n = 0
  let cover = 0
  let sum = 0
  for (const v of intervals) {
    const ov = Math.min(v.at, at) - Math.max(v.at - v.ms, from)
    if (!(ov > 0)) continue
    n++
    cover += ov
    sum += v.pct * ov
  }
  return n >= minIntervals && cover >= minCoverMs ? sum / cover : null
}

/** After a late claim ends on low CPU, no new one starts for this long. */
export const LATE_COOLDOWN_MS = 5 * 60_000

/**
 * 0.5 (F3b): whether the session's one late claim starts, ends, or nothing changes. Start: no fg/bg claim at all,
 * a light call running, and the last 60 s (≥ 3 intervals, ≥ 45 s, clipped) averaging at or over 2 cores' worth
 * (0.5.1 R5: the mean, not every interval). End: none of its light calls left (`lightCount`: 0.5.1 R4 counts only
 * the calls running at its start), a heavy claim of its own, or the last 120 s (≥ 6 intervals, ≥ 90 s) all under
 * 1 core's worth.
 */
export function lateDecision(s: {
  hasLate: boolean; hasHeavy: boolean; lightCount: number; intervals: readonly CpuInterval[]; cores: number; at: number; cooldownUntil: number
}): 'start' | 'end-light' | 'end-heavy' | 'end-low' | null {
  if (!(s.cores > 0)) return s.hasLate ? 'end-light' : null
  if (s.hasLate) {
    if (s.lightCount === 0) return 'end-light'
    if (s.hasHeavy) return 'end-heavy'
    const w = lateWindow(s.intervals, s.at, 120_000, 6, 90_000)
    return w !== null && w.every(v => v.pct < 100 / s.cores) ? 'end-low' : null
  }
  if (s.hasHeavy || s.lightCount === 0 || s.at < s.cooldownUntil) return null
  const mean = clippedMean(s.intervals, s.at, 60_000, 3, 45_000)
  return mean !== null && mean >= 200 / s.cores ? 'start' : null
}

// ── who uses the CPU (0.5, F1) ──────────────────────────────────────────────────────────────────────────────────

export const BREAKDOWN_MAX_AGE_MS = 15 * 60_000

export type CpuBreakdown = {
  /** The snapshot's whole-machine CPU and when it was taken. */
  total: number
  at: number
  /** The open Claude sessions' share (capped at `total` when approximate). */
  claude: number
  /** The parts may overlap or exceed the total: shown as "about", with no unattributed figure. */
  approx: boolean
  /** Up to 3 programs outside every session tree, ≥ 1 %, highest first. */
  outside: { name: string; pct: number }[]
  /** Σ CPU of every process outside the session trees. */
  outsideAll: number
  /** CPU no readable process accounts for; null when approximate. */
  unattributed: number | null
  /** 0.7 (M6): the asking session's own share at this snapshot; null when it has no figure for it. */
  own?: number | null
}

/**
 * 0.5 (F1): split the snapshot's CPU into the open Claude sessions, the top programs outside them, and what no
 * readable process accounts for. Null without a usable snapshot (no CPU figure, or older than 15 min).
 */
export function cpuBreakdown(snap: Snapshot | null, records: readonly Slot[], at: number, ownId?: string): CpuBreakdown | null {
  if (snap === null || snap.cpu === null || at - snap.at > BREAKDOWN_MAX_AGE_MS) return null
  const live = records.filter(r => !isSlotEnded(r, at))
  const union = new Set<string>()
  for (const r of live) for (const k of r.tree) union.add(k)
  const matched = live.filter(r => r.load !== null && r.load.at === snap.at && r.load.cpu !== null)
  let claude = matched.reduce((s, r) => s + (r.load!.cpu ?? 0), 0)
  // Overlap between matched records: a nested session may be counted in its parent's figure too.
  let overlap = false
  const trees = matched.map(r => new Set(r.tree))
  for (let i = 0; i < matched.length && !overlap; i++) {
    for (let j = 0; j < matched.length && !overlap; j++) {
      if (i === j) continue
      const a = matched[i]!
      const rootKey = a.rootPid !== null && a.rootCreated !== null ? `${a.rootPid}@${a.rootCreated}` : null
      if (rootKey !== null && trees[j]!.has(rootKey)) overlap = true
      else if (j > i && a.tree.some(k => trees[j]!.has(k))) overlap = true
    }
  }
  // Records with no figure for this snapshot: their processes in no matched tree, each counted once.
  const covered = new Set<string>()
  for (const t of trees) for (const k of t) covered.add(k)
  const procs = new Map(snap.procs.map(p => [keyOf(p), p] as const))
  for (const r of live) {
    if (matched.includes(r)) continue
    for (const k of r.tree) {
      if (covered.has(k)) continue
      covered.add(k)
      claude += procs.get(k)?.cpuPct ?? 0
    }
  }
  const others = snap.procs.filter(p => !union.has(keyOf(p)) && p.cpuPct !== null)
  const outsideAll = others.reduce((s, p) => s + (p.cpuPct ?? 0), 0)
  const outside = others
    .filter(p => (p.cpuPct ?? 0) >= 1)
    .sort((a, b) => (b.cpuPct ?? 0) - (a.cpuPct ?? 0))
    .slice(0, 3)
    .map(p => ({ name: p.name, pct: p.cpuPct! }))
  const total = snap.cpu
  const approx = overlap || claude + outsideAll > total + 2
  return {
    own: ownId === undefined ? null : (matched.find(r => r.sessionId === ownId)?.load?.cpu ?? null),
    total, at: snap.at, approx, outside, outsideAll,
    claude: approx ? Math.min(claude, total) : claude,
    unattributed: approx ? null : Math.max(0, total - claude - outsideAll),
  }
}

/** 0.5 (F1): the breakdown as one or two sentences for a refusal, `/load` or the overload warning. */
export function breakdownText(b: CpuBreakdown, at: number): string {
  const ageMin = Math.round((at - b.at) / 60_000)
  const age = ageMin < 1 ? 'As of less than a minute ago' : `As of ${ageMin} min ago`
  const parts = [`Claude sessions ${b.approx ? 'about ' : ''}${pct(b.claude)}${b.own !== undefined && b.own !== null ? ` (this session ${pct(b.own)})` : ''}`]
  if (b.outside.length > 0) parts.push(`outside Claude: ${b.outside.map(o => `${o.name} ${pct(o.pct)}`).join(', ')}`)
  if (b.unattributed !== null && b.unattributed >= 5) {
    parts.push(`${pct(b.unattributed)} not attributed to a readable process (system or elevated processes this user cannot read, short-lived processes, or timing)`)
  }
  let text = `${age}: ${parts.join('; ')}.`
  const away = b.outsideAll + (b.unattributed ?? 0)
  if (away > b.total / 2) {
    text += " Most of the load is outside the Claude sessions' readable processes or unattributed; if the named programs are not needed now, tell the user, who may pause them."
  }
  return text
}

// ── deltas ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** Whether two samples are close enough apart for rates: a quarter to three times the interval. */
export const isRateGap = (gapMs: number, intervalMs: number) => gapMs >= intervalMs / 4 && gapMs <= intervalMs * 3

/** Windows `_Total` % Processor Time (PERF_100NSEC_TIMER_INV): 100 × (1 − Δidle / Δstamp). */
export function windowsCpu(prevIdle: string | null, prevStamp: string | null, idle: string | null, stamp: string | null): number | null {
  if (prevIdle === null || prevStamp === null || idle === null || stamp === null) return null
  try {
    const dI = Number(BigInt(idle) - BigInt(prevIdle))
    const dS = Number(BigInt(stamp) - BigInt(prevStamp))
    if (!(dS > 0) || dI < 0) return null
    return clamp(100 * (1 - dI / dS))
  } catch {
    return null
  }
}

const clamp = (n: number) => Math.min(100, Math.max(0, n))

/**
 * Builds the next snapshot from a raw reading and the previous snapshot. CPU % per process is
 * Δcpu / Δwall / cores, matched by pid + creation time; anything that cannot be computed is null, never zero.
 */
export function nextSnapshot(raw: Raw, prev: Snapshot | null, at: number, holder: string, intervalMs: number): Snapshot {
  const usable = prev !== null && prev.os === raw.os && prev.cores === raw.cores && isRateGap(at - prev.at, intervalMs)
  const gapSec = usable ? (at - prev!.at) / 1000 : 0
  const before = usable ? new Map(prev!.procs.map(p => [keyOf(p), p])) : new Map<string, Proc>()
  let machineFromProcs = 0
  let matched = 0
  const procs = raw.procs.map(p => {
    const old = before.get(keyOf(p))
    if (!usable) return { ...p }
    if (old === undefined) {
      // Started since the previous reading: all the CPU time it has used fell inside this interval. `at` is taken
      // when the listing starts, so a process started while it ran (often: status-line scripts) comes after `at`;
      // its CPU is new all the same (measured 11-29: all 35 unknown-CPU processes of one snapshot, ≤ 0.1 s late).
      if (!(p.createdMs > prev!.at && p.createdMs <= at + LISTING_SLACK_MS)) return { ...p }
      const cpuPct = clamp((p.cpuSec / gapSec / raw.cores) * 100)
      machineFromProcs += cpuPct
      matched++
      return { ...p, cpuPct }
    }
    const dCpu = p.cpuSec - old.cpuSec
    if (dCpu < 0) return { ...p }
    const cpuPct = clamp((dCpu / gapSec / raw.cores) * 100)
    machineFromProcs += cpuPct
    matched++
    const hasIo = p.ioRead !== null && old.ioRead !== null && p.ioWrite !== null && old.ioWrite !== null
    const dIo = hasIo ? p.ioRead! - old.ioRead! + p.ioWrite! - old.ioWrite! : 0
    // An I/O counter that went backwards is unknown, never "no activity".
    const ioRate = hasIo && dIo >= 0 ? dIo / gapSec : null
    const ioKnownQuiet = raw.os === 'windows' ? ioRate !== null && ioRate < IDLE_IO_BPS : true
    const quiet = cpuPct * raw.cores <= IDLE_CPU_CORE_PCT && ioKnownQuiet
    return {
      ...p, cpuPct, ioRate,
      idleSince: quiet ? (old.idleSince ?? prev!.at) : null,
      idleCount: quiet ? (old.idleCount ?? 1) + 1 : 0,
    }
  })
  // macOS: the sampler's own 1-second CPU reading (iostat), since per-process sums miss processes that exited.
  const macCpu = raw.os === 'macos' && raw.cpuIdleRaw !== null && Number.isFinite(Number(raw.cpuIdleRaw)) ? clamp(100 - Number(raw.cpuIdleRaw)) : null
  const cpu = raw.os === 'macos'
    ? macCpu ?? (usable && matched > 0 ? clamp(machineFromProcs) : null)
    : usable ? windowsCpu(prev!.cpuIdleRaw, prev!.cpuStampRaw, raw.cpuIdleRaw, raw.cpuStampRaw) : null
  const point: MachinePoint = { at, cpu, mem: (raw.memUsed / raw.memTotal) * 100 }
  const history = [...(prev?.history ?? []).filter(h => h.at < at && at - h.at <= HISTORY_MS), point]
  return {
    v: 1, at, os: raw.os, holder, intervalMs, cores: raw.cores, memTotal: raw.memTotal, memUsed: raw.memUsed, cpu,
    cpuIdleRaw: raw.cpuIdleRaw, cpuStampRaw: raw.cpuStampRaw, procs, history,
    // Orphan evidence carries over only from the snapshot one interval back (at most 1.5 intervals), so each counted
    // sample stands for about one interval of real time and a clock jump starts the evidence again.
    flags: {}, orphans: usable && at - prev!.at <= intervalMs * 1.5 ? prev!.orphans : {}, alert: null, cost: { wallMs: 0 },
  }
}

// ── per-session load and its average ────────────────────────────────────────────────────────────────────────────

/**
 * A session's load at one snapshot. With a job reading (`job`), CPU covers every process the session ran in the
 * interval, ended ones included, and memory every live member; without one, the tree's processes as sampled.
 */
/** `unread`: members whose memory the keeper could not read; their sampled memory is used instead. */
export type JobFigures = { cpu: number | null; ws: number; members: number; pids: Iterable<number>; unread?: Iterable<number> }

export function loadOf(snap: Snapshot, tree: Proc[], job: JobFigures | null = null): Load {
  const sum = (ps: Proc[]) => {
    const known = ps.filter(p => p.cpuPct !== null)
    return { cpu: known.length > 0 ? known.reduce((s, p) => s + (p.cpuPct ?? 0), 0) : null, mem: ps.reduce((s, p) => s + p.mem, 0) }
  }
  const rates = tree.filter(p => p.ioRate !== null)
  const all = sum(tree)
  // With a job: its totals, plus the tree's processes that are not members (they would not join, or left with
  // breakaway); members are never counted twice. CPU and memory are taken from the job independently: memory
  // needs one reading, CPU two.
  const members = job !== null ? new Set(job.pids) : null
  const outside = members !== null ? tree.filter(p => !members.has(p.pid)) : tree
  const extra = sum(outside)
  const isJobCpu = job !== null && job.cpu !== null
  const unread = new Set(job?.unread ?? [])
  const unreadMem = members !== null ? tree.filter(p => members.has(p.pid) && unread.has(p.pid)).reduce((s, p) => s + p.mem, 0) : 0
  const mem = job !== null ? job.ws + extra.mem + unreadMem : all.mem
  const cpu = isJobCpu ? job.cpu! + (extra.cpu ?? 0) : tree.length > 0 ? all.cpu : null
  return {
    at: snap.at,
    cpu: cpu === null ? null : clamp(cpu),
    mem,
    memPct: Math.min(100, (mem / snap.memTotal) * 100),
    ioRate: rates.length > 0 ? rates.reduce((s, p) => s + (p.ioRate ?? 0), 0) : null,
    count: job !== null ? job.members + outside.length : tree.length,
    // Exact only when nothing outside the job has unknown CPU; otherwise the figure is a lower bound (≈).
    source: isJobCpu && outside.every(p => p.cpuPct !== null) ? 'job' : 'tree',
  }
}

/**
 * A session started inside this one (its Claude process is in this session's tree or job) is counted in both:
 * its own figures come off this one's, never below zero.
 */
export function withoutNested(load: Load, inner: Load[], memTotal: number): Load {
  if (inner.length === 0) return load
  const cpu = load.cpu === null ? null : Math.max(0, load.cpu - inner.reduce((s, l) => s + (l.cpu ?? 0), 0))
  const mem = Math.max(0, load.mem - inner.reduce((s, l) => s + l.mem, 0))
  // An inner figure that is not exact makes the difference not exact either.
  const isExact = load.source === 'job' && inner.every(l => l.source === 'job' && l.cpu !== null)
  return { ...load, cpu, mem, memPct: Math.min(100, (mem / memTotal) * 100), source: isExact ? 'job' : 'tree' }
}

/** Adds one snapshot's load to the running average, once per snapshot; a gap over 3 intervals is not covered. */
export function addToAverage(avg: Average | null, load: Load, intervalMs: number): Average {
  if (avg === null) return { cpuWeighted: 0, cpuSeconds: 0, memWeighted: 0, memSeconds: 0, lastAt: load.at }
  if (load.at <= avg.lastAt) return avg
  const gap = load.at - avg.lastAt
  const sec = gap <= intervalMs * 3 ? gap / 1000 : 0
  return {
    cpuWeighted: avg.cpuWeighted + (load.cpu !== null ? load.cpu * sec : 0),
    cpuSeconds: avg.cpuSeconds + (load.cpu !== null ? sec : 0),
    memWeighted: avg.memWeighted + load.memPct * sec,
    memSeconds: avg.memSeconds + sec,
    lastAt: load.at,
  }
}

export const averageCpu = (a: Average | null) => (a && a.cpuSeconds > 0 ? a.cpuWeighted / a.cpuSeconds : null)
export const averageMem = (a: Average | null) => (a && a.memSeconds > 0 ? a.memWeighted / a.memSeconds : null)

// ── lease ───────────────────────────────────────────────────────────────────────────────────────────────────────

export type LeaseDecision = { isMine: boolean; next: Lease | null }

/** Keep or take the sampling lease. A clock that ran backwards never counts as expiry. */
export function decideLease(lease: Lease | null, me: string, at: number, isHolderEnded: boolean): LeaseDecision {
  if (lease === null) return { isMine: true, next: { sessionId: me, renewedAt: at, generation: 1 } }
  if (lease.sessionId === me) return { isMine: true, next: { ...lease, renewedAt: at } }
  const age = at - lease.renewedAt
  if (isHolderEnded || age > LEASE_TAKEOVER_MS) {
    return { isMine: true, next: { sessionId: me, renewedAt: at, generation: lease.generation + 1 } }
  }
  return { isMine: false, next: null }
}

// ── validation of what other sessions wrote ─────────────────────────────────────────────────────────────────────

const isTime = (n: unknown, at: number): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= at + 60_000
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const KEY = /^\d+@[^@\s]+( [^@]+)*$/

/** A slot another session wrote, or null when anything in it is off (the guardian then ignores it: fail closed). */
export function asSlot(value: unknown, at: number): Slot | null {
  if (!isObj(value)) return null
  const s = value as unknown as Slot
  if (s.v !== 1 || typeof s.sessionId !== 'string' || !s.sessionId || typeof s.name !== 'string' || typeof s.cwd !== 'string') return null
  if (!isTime(s.startedAt, at) || !isTime(s.heartbeatAt, at) || s.heartbeatAt < s.startedAt) return null
  if (s.endedAt !== undefined && (!isTime(s.endedAt, at) || s.endedAt < s.startedAt)) return null
  const hasRoot = s.rootPid !== null
  if (hasRoot !== (s.rootCreated !== null)) return null
  if (hasRoot && (!Number.isInteger(s.rootPid) || (s.rootPid as number) <= 0 || typeof s.rootCreated !== 'string' || !s.rootCreated)) return null
  if (!Array.isArray(s.tree) || s.tree.length > 5000 || !s.tree.every(k => typeof k === 'string' && KEY.test(k))) return null
  if (s.load !== null && !isLoad(s.load, at)) return null
  // 0.3 (C13 K1): turn state; absent in older records.
  if (s.busy !== undefined && typeof s.busy !== 'boolean') return null
  if (s.busyAt !== undefined && !isTime(s.busyAt, at)) return null
  return s
}

const isNum = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)
const isNumOrNull = (n: unknown) => n === null || isNum(n)
const isNonNeg = (n: unknown) => isNum(n) && n >= 0

const isPctOrNull = (n: unknown) => n === null || (isNum(n) && n >= 0 && n <= 100)

const isLoad = (v: unknown, at: number): boolean => {
  if (!isObj(v)) return false
  const l = v as unknown as Load
  return isTime(l.at, at) && isPctOrNull(l.cpu) && isNonNeg(l.mem) && isNonNeg(l.memPct) && (l.ioRate === null || isNonNeg(l.ioRate)) &&
    Number.isInteger(l.count) && l.count >= 0 && (l.source === undefined || l.source === 'job' || l.source === 'tree')
}

const isProc = (p: unknown): boolean => {
  if (!isObj(p)) return false
  const q = p as unknown as Proc
  return Number.isInteger(q.pid) && q.pid > 0 && Number.isInteger(q.ppid) && q.ppid >= 0 && typeof q.name === 'string' &&
    typeof q.created === 'string' && q.created !== '' && isNonNeg(q.createdMs) && isNonNeg(q.cpuSec) && isNonNeg(q.mem) &&
    isNumOrNull(q.cpuPct) && isNumOrNull(q.ioRead) && isNumOrNull(q.ioWrite) && isNumOrNull(q.ioRate) && isNumOrNull(q.idleSince) &&
    (q.idleCount === undefined || (Number.isInteger(q.idleCount) && q.idleCount >= 0)) &&
    (q.automated === undefined || typeof q.automated === 'boolean')
}

const isFlag = (f: unknown): boolean => {
  if (!isObj(f)) return false
  const g = f as unknown as Flag
  return typeof g.key === 'string' && KEY.test(g.key) && Number.isInteger(g.pid) && g.pid > 0 && typeof g.name === 'string' &&
    isNonNeg(g.mem) && isNum(g.idleSince) && (g.maybeMcp === undefined || typeof g.maybeMcp === 'boolean')
}

/** The shared snapshot, or null when anything in it is off. */
export function asSnapshot(value: unknown, at: number): Snapshot | null {
  if (!isObj(value)) return null
  const s = value as unknown as Snapshot
  if (s.v !== 1 || (s.os !== 'windows' && s.os !== 'macos') || !isTime(s.at, at) || typeof s.holder !== 'string') return null
  if (!isNum(s.intervalMs) || s.intervalMs <= 0 || !Number.isInteger(s.cores) || s.cores <= 0) return null
  if (!isNum(s.memTotal) || s.memTotal <= 0 || !isNonNeg(s.memUsed)) return null
  if (!isPctOrNull(s.cpu) || (s.cpuIdleRaw !== null && typeof s.cpuIdleRaw !== 'string') || (s.cpuStampRaw !== null && typeof s.cpuStampRaw !== 'string')) return null
  if (!Array.isArray(s.procs) || !s.procs.every(isProc) || !Array.isArray(s.history) || !isObj(s.flags) || !isObj(s.orphans)) return null
  if (!s.history.every(h => isObj(h) && isTime(h.at, at) && isNumOrNull(h.cpu) && isNonNeg(h.mem))) return null
  if (!Object.values(s.flags).every(list => Array.isArray(list) && list.every(isFlag))) return null
  for (const [key, o] of Object.entries(s.orphans)) {
    if (!KEY.test(key) || !isObj(o) || !isTime(o.firstSeen, at) || typeof o.from !== 'string' || !Number.isInteger(o.count) || (o.count as number) < 1) return null
  }
  if (s.alert !== null && !(isObj(s.alert) && isTime(s.alert.since, at) && typeof s.alert.cpu === 'boolean' && typeof s.alert.mem === 'boolean')) return null
  if (!isObj(s.cost) || !isNonNeg(s.cost.wallMs)) return null
  return s
}

export const isSlotEnded = (s: Slot, at: number) => s.endedAt !== undefined || at - s.heartbeatAt > STALE_SLOT_MS

// ── guardian rules ──────────────────────────────────────────────────────────────────────────────────────────────

export type GuardianConfig = {
  orphanGraceMs: number
  idleMs: number
  idleMemBytes: number
  threshold: number
  sustainedMs: number
  protectedNames: string[]
}

export const parseProtected = (text: string) =>
  text.split(',').map(s => s.trim().toLowerCase().replace(/\.exe$/, '')).filter(Boolean)

const isProtected = (p: Proc, names: string[]) => !p.automated && names.includes(p.name.toLowerCase().replace(/\.exe$/, ''))

/** Keys of every process inside a live Claude tree (any running Claude process, known to a slot or not). */
export function liveTreeKeys(snap: Snapshot, claude: Set<number>): Set<string> {
  const keys = new Set<string>()
  for (const p of snap.procs) {
    if (!claude.has(p.pid)) continue
    for (const q of treeOf(snap.procs, p)) keys.add(keyOf(q))
  }
  return keys
}

export type OrphanResult = { orphans: Snapshot['orphans']; due: { key: string; pid: number; created: string; name: string; mem: number; from: string }[] }

/**
 * Orphans of ended sessions: the slot ended (or went stale) and its recorded root is gone; the process is in that
 * slot's recorded tree, alive with the same creation time, outside every live Claude tree, not a Claude process
 * and not protected. Due only when both the wall clock and the count of consecutive samples span the grace (so a
 * clock jump never shortens it), and at least two samples saw it.
 */
export function findOrphans(snap: Snapshot, slots: Slot[], claude: Set<number>, cfg: GuardianConfig, at: number): OrphanResult {
  const needed = Math.max(2, Math.ceil(cfg.orphanGraceMs / snap.intervalMs - 0.25) + 1)
  const byKey = new Map(snap.procs.map(p => [keyOf(p), p]))
  const live = liveTreeKeys(snap, claude)
  // What a live session counts as its own (a detached process included) is never another session's orphan.
  for (const s of slots) if (!isSlotEnded(s, at)) for (const key of s.tree) live.add(key)
  const orphans: Snapshot['orphans'] = {}
  const due: OrphanResult['due'] = []
  for (const s of slots) {
    if (!isSlotEnded(s, at) || s.rootPid === null || s.rootCreated === null) continue
    if (byKey.has(`${s.rootPid}@${s.rootCreated}`)) continue
    for (const key of s.tree) {
      const p = byKey.get(key)
      if (p === undefined || live.has(key) || claude.has(p.pid) || isProtected(p, cfg.protectedNames)) continue
      const seen = snap.orphans[key]
      const carried = seen !== undefined && seen.from === s.sessionId && seen.firstSeen < at
      const firstSeen = carried ? seen.firstSeen : at
      const count = carried ? seen.count + 1 : 1
      orphans[key] = { firstSeen, from: s.sessionId, count }
      if (count >= needed && at - firstSeen >= cfg.orphanGraceMs) {
        due.push({ key, pid: p.pid, created: p.created, name: p.name, mem: p.mem, from: s.sessionId })
      }
    }
  }
  return { orphans, due }
}

/** Idle and heavy processes in one live session's tree (never its root, never a Claude process). */
export function findIdle(tree: Proc[], root: Proc, claude: Set<number>, cfg: GuardianConfig, at: number): (Flag & { maybeMcp: boolean })[] {
  return tree
    .filter(p => p !== root && !claude.has(p.pid) && p.idleSince !== null && (p.idleCount ?? 0) >= IDLE_MIN_SAMPLES &&
      at - p.idleSince >= cfg.idleMs && p.mem >= cfg.idleMemBytes)
    .map(p => ({
      key: keyOf(p), pid: p.pid, name: p.name, mem: p.mem, idleSince: p.idleSince!,
      maybeMcp: p.ppid === root.pid && p.createdMs > 0 && root.createdMs > 0 && p.createdMs - root.createdMs <= MCP_WINDOW_MS,
    }))
}

/** CPU / memory at or over the threshold in every reading across the sustained window (two readings at least). */
export function sustained(history: MachinePoint[], at: number, intervalMs: number, cfg: GuardianConfig) {
  const win = Math.max(cfg.sustainedMs, intervalMs)
  const slack = intervalMs * 0.25
  const pts = history.filter(h => h.at <= at && h.at >= at - win - slack)
  const first = pts[0]
  const last = pts[pts.length - 1]
  if (pts.length < 2 || !first || !last || last.at - first.at < win - slack) return { cpu: false, mem: false }
  return {
    cpu: pts.every(h => h.cpu !== null && h.cpu >= cfg.threshold),
    mem: pts.every(h => h.mem >= cfg.threshold),
  }
}

/** A short id for a candidate, stable for one identity: the confirmation the owner types. */
export function shortId(sessionId: string, key: string) {
  let h = 2166136261
  for (const ch of `${sessionId}|${key}`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0
  return `g${h.toString(36).slice(-4)}`
}

// ── text ────────────────────────────────────────────────────────────────────────────────────────────────────────

export const pct = (n: number | null) => (n === null ? 'n/a' : n < 10 ? `${n.toFixed(1)}%` : `${Math.round(n)}%`)

export function bytes(n: number) {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`
  return `${Math.round(n / 1024)} KB`
}

export const rate = (n: number | null) => (n === null ? 'n/a' : `${bytes(n)}/s`)

export function minutes(ms: number) {
  const m = Math.round(ms / 60_000)
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`
}

export type BandInput = {
  load: Load | null
  average: Average | null
  machine: { cpu: number | null; memPct: number } | null
  showIo: boolean
  isRootKnown: boolean
  /** 0.3 (C5): the computer's commit share (RAM + page file); `approx` on macOS, which has no commit limit. */
  commit?: { pct: number; approx: boolean } | null
}

/** The row above the prompt. */
export function bandText(b: BandInput) {
  if (!b.isRootKnown) return '⚙ this session: n/a (its Claude process was not found)'
  if (b.load === null) return '⚙ this session: measuring…'
  const avgCpu = averageCpu(b.average)
  const avgMem = averageMem(b.average)
  // ≈: counted from sampled processes only (no job), so work that started and ended between checks is missing.
  const approx = b.load.source === 'job' ? '' : '≈'
  const parts = [
    `CPU ${approx}${pct(b.load.cpu)}${avgCpu !== null ? ` (avg ${pct(avgCpu)})` : ''}`,
    `mem ${bytes(b.load.mem)} ${pct(b.load.memPct)}${avgMem !== null ? ` (avg ${pct(avgMem)})` : ''}`,
  ]
  if (b.showIo) parts.push(`I/O ${rate(b.load.ioRate)}`)
  const machine = b.machine ? ` · computer CPU ${pct(b.machine.cpu)} · mem ${pct(b.machine.memPct)}` : ''
  const commit = b.commit ? ` · commit ${b.commit.approx ? '≈' : ''}${pct(b.commit.pct)}` : ''
  return `⚙ this session: ${parts.join(' · ')}${machine}${commit}`
}
