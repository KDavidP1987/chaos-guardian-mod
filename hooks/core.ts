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
}

export const IDLE_CPU_CORE_PCT = 0.1
export const IDLE_IO_BPS = 1024
/** Quiet readings in a row before a process counts as idle (the first reading has no delta, so 3 = 2 quiet intervals + start). */
export const IDLE_MIN_SAMPLES = 3
export const HISTORY_MS = 60 * 60_000
export const STALE_SLOT_MS = 3 * 60_000
export const LEASE_TAKEOVER_MS = 90_000
export const MCP_WINDOW_MS = 60_000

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
    cpuIdle: string; cpuStamp: string; procs: unknown[]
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
  const vm: Record<string, number> = {}
  const procs: Proc[] = []
  const args = new Map<number, string>()
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('self ')) self = Number(line.slice(5))
    else if (line.startsWith('cores ')) cores = Number(line.slice(6))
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
  return { os: 'macos', self, cores, memTotal, memUsed: Math.min(used, memTotal), cpuIdleRaw: cpuIdle, cpuStampRaw: null, procs, claude }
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
    if (old === undefined || !usable) return { ...p }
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

export function loadOf(snap: Snapshot, tree: Proc[]): Load {
  const known = tree.filter(p => p.cpuPct !== null)
  const mem = tree.reduce((s, p) => s + p.mem, 0)
  const rates = tree.filter(p => p.ioRate !== null)
  return {
    at: snap.at,
    cpu: tree.length > 0 && known.length > 0 ? known.reduce((s, p) => s + (p.cpuPct ?? 0), 0) : null,
    mem,
    memPct: (mem / snap.memTotal) * 100,
    ioRate: rates.length > 0 ? rates.reduce((s, p) => s + (p.ioRate ?? 0), 0) : null,
    count: tree.length,
  }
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
    Number.isInteger(l.count) && l.count >= 0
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
}

/** The row above the prompt. */
export function bandText(b: BandInput) {
  if (!b.isRootKnown) return '⚙ this session: n/a (its Claude process was not found)'
  if (b.load === null) return '⚙ this session: measuring…'
  const avgCpu = averageCpu(b.average)
  const avgMem = averageMem(b.average)
  const parts = [
    `CPU ${pct(b.load.cpu)}${avgCpu !== null ? ` (avg ${pct(avgCpu)})` : ''}`,
    `mem ${bytes(b.load.mem)} ${pct(b.load.memPct)}${avgMem !== null ? ` (avg ${pct(avgMem)})` : ''}`,
  ]
  if (b.showIo) parts.push(`I/O ${rate(b.load.ioRate)}`)
  const machine = b.machine ? ` · computer CPU ${pct(b.machine.cpu)} · mem ${pct(b.machine.memPct)}` : ''
  return `⚙ this session: ${parts.join(' · ')}${machine}`
}
