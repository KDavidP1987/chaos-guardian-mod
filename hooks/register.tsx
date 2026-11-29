import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Average, Claim, Flag, HeavyFile, Lease, PaceNote, PaceSignal, Proc, Slot, Snapshot } from '../types'
import {
  addToAverage, asSlot, asSnapshot, bandText, bytes, decideLease, findIdle, findOrphans, findRoot, isSlotEnded,
  keeperAt, keeperCpu, keeperMachineCpu, keeperStart, keyOf, loadOf, minutes, nextSnapshot, outsideSessions,
  parseKeeper, parseMac, parseProtected, parseWindows, pct, sessionTree, shortId, sustained, treeOf, withoutNested,
} from './core'
import type { GuardianConfig, KeeperReading, Raw } from './core'
import {
  ALLOW_MS, CLAIM_CAP, DEFAULT_HEAVY, DONT_POLL, FG_DEFAULT_TIMEOUT_MS, FG_MAX_TIMEOUT_MS, FG_SLACK_MS, UNKNOWN_CAP_MS, WAIT_LAPSE_MS,
  asHeavyFile, finishedTasks, heavyPhrase, holderText, holders, holds, isTaskOver, minutesSince, newDescendants,
  parseCpuNowMac, parseCpuNowWindows, parseHeavyList, precheck, rankOf, refusalText, updateBackground, waiters, waits,
} from './pacing'
import type { KeyCheck, PaceConfig, SeenFile, Shell } from './pacing'

type Engine = EngineInterface

const SLOTS = 40
const TICK_MS = 30_000
const SAMPLE_TIMEOUT_MS = 20_000
const JOURNAL_LINES = 500
const KEEPER_EVERY_SEC = 15
/** A keeper reading older than this is not used (the keeper stopped or stalled). */
const KEEPER_STALE_MS = 4 * KEEPER_EVERY_SEC * 1000
/** Readings kept: 20 minutes, more than the longest interval (15) plus a late read. */
const KEEPER_HISTORY = (20 * 60) / KEEPER_EVERY_SEC
/** How far from a snapshot's time a reading may be to stand for it: two keeper periods. */
const KEEPER_MATCH_MS = 2 * KEEPER_EVERY_SEC * 1000

const rootAtom = atom({ plugin: 'chaos-guardian', key: 'root' } as const, 'pending')
const loadAtom = atom({ plugin: 'chaos-guardian', key: 'load' } as const, null)
const averageAtom = atom({ plugin: 'chaos-guardian', key: 'average' } as const, null)
const machineAtom = atom({ plugin: 'chaos-guardian', key: 'machine' } as const, null)
const alertAtom = atom({ plugin: 'chaos-guardian', key: 'alert' } as const, null)
const flagsAtom = atom({ plugin: 'chaos-guardian', key: 'flags' } as const, [])
const othersAtom = atom({ plugin: 'chaos-guardian', key: 'others' } as const, [])
const writerAtom = atom({ plugin: 'chaos-guardian', key: 'writer' } as const, null)
const signalsAtom = atom({ plugin: 'chaos-guardian', key: 'signals' } as const, [])
const paceAtom = atom({ plugin: 'chaos-guardian', key: 'pace' } as const, [])

/** The module's own working state; a reload starts it over, the files and $.state keep the rest. */
const S = {
  dir: undefined as string | null | undefined,
  slot: -1,
  record: null as Slot | null,
  root: null as Proc | null,
  isWindows: true,
  intervalMs: 5 * 60_000,
  showIo: false,
  showOthers: false,
  guardian: false,
  tellClaude: true,
  cfg: { orphanGraceMs: 600_000, idleMs: 1_800_000, idleMemBytes: 300 * 1024 ** 2, threshold: 90, sustainedMs: 600_000, protectedNames: [] } as GuardianConfig,
  generation: 0,
  heldTicks: 0,
  lastSampleAt: 0,
  lastSeenSnapAt: 0,
  lastTickAt: 0,
  isBusy: false,
  told: new Set<string>(),
  lastCost: null as null | { wallMs: number; at: number },
  jobAccounting: true,
  /** The keeper's newest reading and when it arrived; its readings of the last 20 minutes, oldest first. */
  keeper: null as null | { reading: KeeperReading; gotAt: number },
  keeperHistory: [] as KeeperReading[],
  /** Ticks this session has waited for a nested session's figures for the current snapshot. */
  nestedWaits: 0,
  nestedWaitsFor: 0,
  keeperState: 'off' as 'off' | 'starting' | 'running' | 'stopped',
  keeperWhy: '',
  isInteractive: true,
  // ── pacing (0.2.0) ──
  pacing: true,
  /** /pace off for this session. */
  isPaceOff: false,
  pace: { heavySlots: 1, pacingCpu: 85, backgroundHoldMs: 60 * 60_000 } as PaceConfig,
  heavyList: [] as string[][],
  /** This module incarnation's id: only the incarnation named in $.state `writer` writes the heavy file. */
  inc: '',
  claimN: 0,
  /** This session's claims: the truth for its own heavy file (it is the only writer). */
  mine: [] as Claim[],
  /** The heavy file's generation for the current slot; 0 until established (then claims on disk are adopted). */
  heavyGen: 0,
  /** Claims whose call this incarnation is still waiting on. */
  inFlight: new Set<string>(),
  queue: Promise.resolve() as Promise<unknown>,
  /** Admissions wait until this time after a (re)load, so writes of an older incarnation settle first (O1). */
  readyAt: 0,
  cpuCache: null as null | { at: number; cpu: number | null; source: string },
  allowUntil: 0,
  lastRefusal: new Map<string, number>(),
  lastEpisodeAt: 0,
  storageFailed: false,
  bgTick: 0,
  bgCost: null as null | { wallMs: number; at: number },
  /** Heavy files at slots this session moved away from, not yet confirmed empty. */
  pendingClears: new Set<number>(),
  /** A move whose claims are not yet confirmed at the new slot: the session record stays where it was until then. */
  isRecordPending: false,
}

const pad = (n: number) => String(n).padStart(2, '0')
const baseName = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path

async function folder($: Engine) {
  if (S.dir !== undefined) return S.dir
  const config = await $.env.get('CLAUDE_CONFIG_DIR')
  const home = (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE'))
  const root = config ?? (home ? `${home.replace(/[\\/]+$/, '')}/.claude` : null)
  S.dir = root === null ? null : `${root}/chaos-guardian`
  return S.dir
}

async function readJson($: Engine, path: string): Promise<unknown> {
  try {
    return JSON.parse(String(await $.fs.read(path)))
  } catch {
    return null
  }
}

const slotFile = (base: string, n: number) => `${base}/sessions/slot-${pad(n)}.json`

async function readSlots($: Engine, at: number): Promise<(Slot & { slot: number })[]> {
  const base = await folder($)
  if (base === null || !(await $.fs.exists(`${base}/sessions`))) return []
  const names = new Set((await $.fs.list(`${base}/sessions`)).map(e => e.name))
  const out: (Slot & { slot: number })[] = []
  for (let n = 0; n < SLOTS; n++) {
    if (!names.has(`slot-${pad(n)}.json`)) continue
    const s = asSlot(await readJson($, slotFile(base, n)), at)
    if (s !== null) out.push({ ...s, slot: n })
  }
  return out
}

async function writeSlot($: Engine) {
  const base = await folder($)
  // While a move waits for its claims to be confirmed at the new slot, the record is not moved yet (code review r6).
  if (base === null || S.record === null || S.slot < 0 || S.isRecordPending) return
  await $.fs.write(slotFile(base, S.slot), JSON.stringify(S.record)).catch(() => undefined)
}

async function claim($: Engine, at: number) {
  if (S.record === null) return
  const all = await readSlots($, at)
  const held = new Map(all.map(s => [s.slot, s]))
  let pick = all.find(s => s.sessionId === S.record!.sessionId)?.slot ?? -1
  for (let n = 0; pick < 0 && n < SLOTS; n++) {
    const s = held.get(n)
    // A slot is free when nobody holds it, or its session ended long enough ago that its orphans were handled,
    // and its heavy file holds nothing that may still matter (K1).
    if (S.pendingClears.has(n)) continue
    if ((s === undefined || (isSlotEnded(s, at) && at - (s.endedAt ?? s.heartbeatAt) > S.cfg.orphanGraceMs * 3)) && (await heavyReusable($, n, at))) pick = n
  }
  if (pick < 0) return
  if (pick !== S.slot) {
    // Moving with claims: the session record is the handoff pointer (code review r6 #1). The claims are first
    // published and confirmed at the new slot (flush), then the record names the new slot, and only then is the old
    // copy emptied (code review r3 #1). Until the record moves, readers count both copies: overlap, never a gap.
    if (S.slot >= 0 && S.heavyGen > 0) {
      S.pendingClears.add(S.slot)
      if (S.mine.length > 0) S.isRecordPending = true
    }
    S.heavyGen = 0
  }
  S.slot = pick
  if (S.isRecordPending) return
  await writeSlot($)
  if (S.pendingClears.size > 0) await clearPending($)
}

/** After a confirmed write at a new slot: the record moves there, then the old copies are emptied. */
async function finishMove($: Engine) {
  if (!S.isRecordPending) return
  const base = await folder($)
  if (base === null || S.record === null || S.slot < 0) return
  // The record is the pointer readers follow: confirmed by reading it back before any old copy is emptied (r7 #1).
  // On failure the move stays pending; the next write tries again.
  const path = slotFile(base, S.slot)
  await $.fs.write(path, JSON.stringify(S.record)).catch(() => undefined)
  const back = asSlot(await readJson($, path), await $.clock.now())
  if (back === null || back.sessionId !== S.record.sessionId) return
  S.isRecordPending = false
  await clearPending($)
}

/** The plugin's folder, set at session start. */
let $root = '.'

/** The command that runs a sampler script on this platform. */
function argv(script: string): string[] {
  const path = `${$root}/sampler/${script}`
  return S.isWindows
    ? ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path]
    : ['/bin/sh', path]
}

async function runSampler($: Engine, script: string): Promise<{ raw: Raw; wallMs: number } | null> {
  const t0 = await $.clock.now()
  try {
    const r = await $.process.run(argv(script), { timeoutMs: SAMPLE_TIMEOUT_MS })
    if (r.exitCode !== 0 || r.isStdoutTruncated) return null
    const raw = S.isWindows ? parseWindows(r.stdout) : parseMac(r.stdout)
    return { raw, wallMs: (await $.clock.now()) - t0 }
  } catch {
    return null
  }
}

/** Finds this session's Claude process: the nearest one above a sampler run. */
async function discoverRoot($: Engine) {
  const got = await runSampler($, S.isWindows ? 'whoami-windows.ps1' : 'macos.sh')
  const root = got === null ? null : findRoot(got.raw)
  S.root = root
  await update($, rootAtom, () => (root === null ? 'none' : 'found'))
  if (S.record !== null) {
    S.record = { ...S.record, rootPid: root?.pid ?? null, rootCreated: root?.created ?? null }
    await writeSlot($)
  }
}

/**
 * Windows: starts this session's job keeper (sampler/keeper-windows.ps1) for the session's life and keeps its
 * newest reading. It runs once; when it stops, the session falls back to sampled processes (shown as ≈).
 */
function startKeeper($: Engine) {
  if (!S.isWindows || !S.jobAccounting || S.root === null || S.keeperState !== 'off') return
  S.keeperState = 'starting'
  const root = S.root
  void (async () => {
    let buffer = ''
    try {
      const child = $.process.spawn({ argv: [...argv('keeper-windows.ps1'), String(root.pid), root.created, String(KEEPER_EVERY_SEC)] })
      for await (const chunk of child) {
        if (chunk.stream !== 'stdout') continue
        buffer += chunk.text
        if (buffer.length > 1_000_000) buffer = ''
        let nl = buffer.indexOf('\n')
        while (nl >= 0) {
          const got = parseKeeper(buffer.slice(0, nl))
          buffer = buffer.slice(nl + 1)
          nl = buffer.indexOf('\n')
          if (got === null) continue
          if ('error' in got) {
            S.keeperWhy = got.error
            continue
          }
          S.keeper = { reading: got, gotAt: await $.clock.now() }
          S.keeperHistory = [...S.keeperHistory, got].slice(-KEEPER_HISTORY)
          S.keeperState = 'running'
        }
      }
    } catch {
      S.keeperWhy ||= 'the keeper could not start'
    }
    S.keeperState = 'stopped'
    S.keeper = null
    S.keeperHistory = []
  })()
}

/** The keeper's reading when fresh, else null. */
const freshKeeper = (at: number) => (S.keeper !== null && at - S.keeper.gotAt <= KEEPER_STALE_MS ? S.keeper.reading : null)

async function readSnapshot($: Engine, at: number): Promise<Snapshot | null> {
  const base = await folder($)
  return base === null ? null : asSnapshot(await readJson($, `${base}/snapshot.json`), at)
}

async function readLease($: Engine): Promise<Lease | null> {
  const base = await folder($)
  const l = base === null ? null : ((await readJson($, `${base}/lease.json`)) as Lease | null)
  return l && typeof l.sessionId === 'string' && typeof l.renewedAt === 'number' && Number.isInteger(l.generation) ? l : null
}

async function stillHolder($: Engine) {
  const l = await readLease($)
  return l !== null && S.record !== null && l.sessionId === S.record.sessionId && l.generation === S.generation
}

type JournalEntry = { at: number; action: string; name: string; pid: number; mem: number; reason: string; result: string }

/** The holder's journal (orphan closes) and each session's own (closes it confirmed): one writer per file. */
const journalFile = (base: string, own: boolean) => (own ? `${base}/journal/slot-${pad(Math.max(0, S.slot))}.jsonl` : `${base}/journal.jsonl`)

async function readJournal($: Engine, path: string): Promise<JournalEntry[]> {
  try {
    return String(await $.fs.read(path)).split('\n').filter(Boolean).flatMap(l => {
      try {
        return [JSON.parse(l) as JournalEntry]
      } catch {
        return []
      }
    })
  } catch {
    return []
  }
}

async function journal($: Engine, entries: JournalEntry[], own: boolean) {
  const base = await folder($)
  if (base === null || entries.length === 0) return
  const path = journalFile(base, own)
  const old = await readJournal($, path)
  const lines = [...old, ...entries].slice(-JOURNAL_LINES).map(e => JSON.stringify(e))
  await $.fs.write(path, `${lines.join('\n')}\n`).catch(() => undefined)
}

type CloseItem = { pid: number; created: string; name: string }
type CloseResult = { pid: number; created: string; result: string }

/** Runs the closer once: it re-reads the process list itself and checks every rule again before each close. */
async function close($: Engine, mode: 'orphan' | 'own', items: CloseItem[]): Promise<CloseResult[]> {
  if (items.length === 0) return []
  const root = S.root ? { pid: S.root.pid, created: S.root.created } : null
  try {
    if (S.isWindows) {
      const r = await $.process.run(argv('close-windows.ps1'), { stdin: JSON.stringify({ mode, root, items }), timeoutMs: SAMPLE_TIMEOUT_MS })
      const out = JSON.parse(r.stdout.trim() || '[]') as CloseResult[]
      return Array.isArray(out) ? out : []
    }
    const lines = [mode === 'own' && root ? `mode own ${root.pid} ${root.created}` : `mode ${mode}`, ...items.map(i => `item ${i.pid} ${i.created} ${i.name}`)]
    const r = await $.process.run(argv('close-macos.sh'), { stdin: `${lines.join('\n')}\n`, timeoutMs: SAMPLE_TIMEOUT_MS })
    return r.stdout.split('\n').filter(Boolean).map(l => {
      const [pid, ...rest] = l.split(' ')
      return { pid: Number(pid), created: items.find(i => i.pid === Number(pid))?.created ?? '', result: rest.join(' ') }
    })
  } catch {
    return items.map(i => ({ ...i, result: 'failed: closer did not run' }))
  }
}

/**
 * The lease holder's tick: one machine-wide sample, the guardian rules, the shared snapshot. Closes run only when
 * `mayClose`: the lease has been this session's for two ticks in a row at one generation, and the clock did not jump.
 */
async function sample($: Engine, at: number, mayClose: boolean) {
  const got = await runSampler($, S.isWindows ? 'windows.ps1' : 'macos.sh')
  if (got === null || S.record === null) return
  const prev = await readSnapshot($, at)
  const snap = nextSnapshot(got.raw, prev, at, S.record.sessionId, S.intervalMs)
  snap.cost = { wallMs: got.wallMs }
  S.lastCost = { wallMs: got.wallMs, at }
  const slots = await readSlots($, at)
  let due: ReturnType<typeof findOrphans>['due'] = []
  if (S.guardian) {
    const o = findOrphans(snap, slots, got.raw.claude, S.cfg, at)
    snap.orphans = o.orphans
    due = o.due
    for (const s of slots) {
      if (isSlotEnded(s, at) || s.rootPid === null || s.rootCreated === null) continue
      const root = snap.procs.find(p => p.pid === s.rootPid && p.created === s.rootCreated)
      if (!root) continue
      const flags = findIdle(treeOf(snap.procs, root), root, got.raw.claude, S.cfg, at)
      if (flags.length > 0) snap.flags[s.sessionId] = flags
    }
  } else {
    snap.orphans = {}
  }
  const sus = sustained(snap.history, at, S.intervalMs, S.cfg)
  if (sus.cpu || sus.mem) {
    snap.alert = { since: prev?.alert?.since ?? at, cpu: sus.cpu, mem: sus.mem }
    if (!prev?.alert) {
      const what = [sus.cpu ? 'CPU' : '', sus.mem ? 'memory' : ''].filter(Boolean).join(' and ')
      $.ui.toast(`chaos-guardian: computer ${what} has stayed at ${S.cfg.threshold}% or more for ${minutes(S.cfg.sustainedMs)}`)
    }
  }
  if (!(await stillHolder($))) return
  const base = await folder($)
  if (base === null) return
  await $.fs.write(`${base}/snapshot.json`, JSON.stringify(snap)).catch(() => undefined)
  if (mayClose && due.length > 0 && (await stillHolder($))) {
    const results = await close($, 'orphan', due.map(d => ({ pid: d.pid, created: d.created, name: d.name })))
    const entries: JournalEntry[] = []
    for (const r of results) {
      const d = due.find(x => x.pid === r.pid && x.created === r.created)
      if (!d) continue
      entries.push({ at, action: 'close-orphan', name: d.name, pid: d.pid, mem: d.mem, reason: `left by ended session ${d.from.slice(0, 8)}`, result: r.result })
      if (r.result === 'closed') $.ui.toast(`chaos-guardian closed ${d.name} (${bytes(d.mem)}), left by an ended session`)
    }
    // A takeover while the closer ran: the new holder owns the journal now; these entries go to this session's own.
    await journal($, entries, !(await stillHolder($)))
  }
}

/** Every session: reads the newest snapshot and works out its own share. */
async function consume($: Engine, at: number) {
  const snap = await readSnapshot($, at)
  if (snap === null || snap.at <= S.lastSeenSnapAt || S.record === null) return
  S.lastSeenSnapAt = snap.at
  await update($, machineAtom, () => ({ cpu: snap.cpu, memPct: (snap.memUsed / snap.memTotal) * 100, at: snap.at }))
  await update($, alertAtom, () => snap.alert)
  const job = freshKeeper(at)
  const tree = S.root ? sessionTree(snap.procs, S.root, S.record.tree, job?.pids ?? []) : []
  if (S.root && tree.length > 0) {
    // CPU from the job over this snapshot's own interval (its previous reading to its own): every process the
    // session ran in it, ended ones too.
    // Memory and members come from the reading matched to the snapshot's time too, never a later one.
    // Each end of the CPU window is the newest reading at or before that snapshot, so it sits up to one keeper
    // period (15 s) early: work in those seconds counts in the neighbouring interval, never lost from the average.
    const prevAt = snap.history.length >= 2 ? snap.history[snap.history.length - 2]!.at : null
    const end = job !== null ? keeperAt(S.keeperHistory, snap.at, KEEPER_MATCH_MS) : null
    // A session that started inside the interval starts from its first reading in it (E9), not n/a.
    const start = end !== null && prevAt !== null ? keeperStart(S.keeperHistory, prevAt, snap.at, KEEPER_MATCH_MS) : null
    const jobCpu = end !== null && start !== null && start !== end ? keeperCpu(start, end, snap.cores) : null
    // Members at either end of the interval: a process alive at the snapshot that was in the job then is in one.
    const own = loadOf(snap, tree, end !== null ? { cpu: jobCpu, ws: end.ws, members: end.members, pids: [...end.pids, ...(start?.pids ?? [])], unread: end.unread } : null)
    // Sessions started inside this one are counted in it too: their own figures for this same snapshot come off.
    // Every session whose root is anywhere in this tree comes off, each with its own exclusive figures, so deeper
    // nesting adds up (A ⊃ B ⊃ C: B's figures exclude C, and C comes off too).
    // An inner session writes its figures a tick after reading the snapshot, so this one waits up to two ticks.
    // The wait is bounded on purpose: an inner session that has not ticked for a minute is stalled, this interval
    // then counts it in both, and the next snapshot is right again.
    const nested = (await readSlots($, at)).filter(s => s.sessionId !== S.record!.sessionId && !isSlotEnded(s, at) &&
      s.rootPid !== S.root!.pid && tree.some(p => p.pid === s.rootPid && p.created === s.rootCreated))
    const ready = nested.filter(s => s.load !== null && s.load.at === snap.at)
    if (S.nestedWaitsFor !== snap.at) {
      S.nestedWaitsFor = snap.at
      S.nestedWaits = 0
    }
    if (ready.length < nested.length && S.nestedWaits < 2) {
      S.nestedWaits++
      S.lastSeenSnapAt = 0
      return
    }
    S.nestedWaits = 0
    const load = withoutNested(own, ready.map(s => s.load!), snap.memTotal)
    await update($, loadAtom, () => load)
    await update($, averageAtom, (a: Average | null) => addToAverage(a, load, snap.intervalMs))
    S.record = { ...S.record, tree: tree.map(keyOf), load }
  }
  const mine = snap.flags[S.record.sessionId] ?? []
  await update($, flagsAtom, () => mine)
  if (S.tellClaude && S.guardian) {
    const fresh = mine.filter(f => !S.told.has(f.key))
    for (const f of fresh) S.told.add(f.key)
    if (fresh.length > 0) {
      const list = fresh.map(f => `${f.name} (pid ${f.pid}, ${bytes(f.mem)}, idle ${minutes(at - f.idleSince)})`).join('; ')
      await $.session
        .append({ message: { type: 'user', content: [{ type: 'text', text: `chaos-guardian: processes started by this session have been idle and holding memory: ${list}. If they are no longer needed, close them or tell the user they can run /guardian.` }] } })
        .catch(() => undefined)
    }
  }
  const slots = await readSlots($, at)
  const others = slots
    .filter(s => s.sessionId !== S.record!.sessionId && !isSlotEnded(s, at))
    .map(s => ({ name: s.name, load: s.load }))
  await update($, othersAtom, () => others)
}

/** A tick that fails (disk, a refused call) is skipped whole; it never throws out of the timer. */
async function safeTick($: Engine) {
  try {
    await tick($)
  } catch {
    S.isBusy = false
  }
}

async function tick($: Engine) {
  if (S.isBusy || S.record === null) return
  S.isBusy = true
  try {
    const at = await $.clock.now()
    const jumped = S.lastTickAt !== 0 && (at < S.lastTickAt || at - S.lastTickAt > Math.max(3 * S.intervalMs, 5 * 60_000))
    S.lastTickAt = at
    const id = await $.session.id()
    if (id !== S.record.sessionId) S.record = { ...S.record, sessionId: id, startedAt: at, tree: [], load: null }
    // Back from a pause (sleep, a stalled loop): its heavy file may have been taken over meanwhile, so the next write
    // re-reads who owns it, adopting its own claims or standing down (code review r2 #1).
    if (at - S.record.heartbeatAt > 2 * TICK_MS) S.heavyGen = 0
    S.record = { ...S.record, heartbeatAt: at }
    const base = await folder($)
    if (base === null) return
    const onDisk = asSlot(await readJson($, slotFile(base, S.slot)), at)
    if (S.slot < 0 || (onDisk !== null && onDisk.sessionId !== S.record.sessionId)) await claim($, at)
    else await writeSlot($)
    // A move with claims: publish them at the new slot now, not after this tick's sampling (code review r6 #1).
    if (S.isRecordPending && S.pacing) await enqueue(() => save($))

    // A headless session (claude -p) only paces: it never samples or reads the snapshot for a band.
    if (!S.isInteractive) {
      await paceTick($, at)
      return
    }
    const lease = await readLease($)
    const slots = await readSlots($, at)
    const holder = lease ? slots.find(s => s.sessionId === lease.sessionId) : undefined
    const isHolderEnded = lease !== null && lease.sessionId !== S.record.sessionId && holder !== undefined && holder.endedAt !== undefined
    const d = jumped && lease?.sessionId !== S.record.sessionId ? { isMine: false, next: null } : decideLease(lease, S.record.sessionId, at, isHolderEnded)
    if (d.isMine && d.next) {
      // Held across ticks at one generation: a contender that overwrote the lease in between resets this.
      const wasHeld = lease !== null && lease.sessionId === S.record.sessionId && lease.generation === S.generation
      S.heldTicks = wasHeld ? S.heldTicks + 1 : 1
      S.generation = d.next.generation
      await $.fs.write(`${base}/lease.json`, JSON.stringify(d.next)).catch(() => undefined)
      const snap = await readSnapshot($, at)
      const last = Math.max(S.lastSampleAt, snap?.at ?? 0)
      if (at - last >= S.intervalMs - TICK_MS / 2 || last > at) {
        S.lastSampleAt = at
        await sample($, at, S.heldTicks >= 2 && !jumped)
      }
    } else {
      S.heldTicks = 0
    }
    await consume($, at)
    await paceTick($, at)
  } finally {
    S.isBusy = false
  }
}

// ── pacing (0.2.0; PLAN.md › 0.2.0 and its review dispositions) ─────────────────────────────────────────────────

const heavyDir = (base: string) => `${base}/heavy`
const heavyFile = (base: string, n: number) => `${heavyDir(base)}/slot-${pad(n)}.json`
const osName = () => (S.isWindows ? 'windows' : 'macos') as 'windows' | 'macos'
const project = () => S.record?.name ?? ''

/** Runs `fn` after every earlier pacing step of this session: one writer, one step at a time (D2). */
function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const run = S.queue.then(fn, fn)
  S.queue = run.catch(() => undefined)
  return run
}

async function note($: Engine, text: string, at: number, forMs: number) {
  await update($, paceAtom, (all: PaceNote[]) => [...all.filter(n => n.until > at && n.text !== text), { text, at, until: at + forMs }].slice(-4))
}

/** Liveness of process keys for a reader: from the shared snapshot when it is fresh (≤ 2 intervals), else unknown. */
async function keyCheck($: Engine, at: number): Promise<KeyCheck> {
  const snap = await readSnapshot($, at)
  if (snap === null || at - snap.at > 2 * snap.intervalMs) return () => 'unknown'
  const alive = new Set(snap.procs.map(keyOf))
  return keys => (keys.some(k => alive.has(k)) ? 'alive' : 'dead')
}

/** Every slot's heavy file as a reader sees it; this session's own is its in-memory claims (it is the writer). */
async function seenFiles($: Engine, at: number): Promise<SeenFile[]> {
  const base = await folder($)
  if (base === null || !(await $.fs.exists(heavyDir(base)))) return S.record && S.slot >= 0 ? [mineAsSeen()] : []
  const entries = await $.fs.list(heavyDir(base))
  const slots = await readSlots($, at)
  const bySlot = new Map(slots.map(s => [s.slot, s]))
  const out: SeenFile[] = []
  for (const en of entries) {
    const m = en.name.match(/^slot-(\d\d)\.json$/)
    if (!m) continue
    const n = Number(m[1])
    if (n === S.slot) continue
    const parsed = asHeavyFile(await readJson($, heavyFile(base, n)), at)
    let file: HeavyFile | 'unreadable' = parsed ?? 'unreadable'
    if (file === 'unreadable') {
      // A write in progress: read once more (E2).
      await $.clock.sleep(150)
      file = asHeavyFile(await readJson($, heavyFile(base, n)), at) ?? 'unreadable'
    }
    const owner = file === 'unreadable' ? bySlot.get(n) : slots.find(s => s.sessionId === (file as HeavyFile).sessionId)
    if (file !== 'unreadable') {
      // This session's claims are its in-memory ones; a live session's claims are those at its own slot, so a copy
      // left at a slot it moved away from is not counted twice (code review r3 #1).
      if (S.record !== null && file.sessionId === S.record.sessionId) continue
      if (owner !== undefined && owner.slot !== n) continue
    }
    out.push({ slot: n, file, mtimeMs: en.mtimeMs, isOwnerLive: owner !== undefined && !isSlotEnded(owner, at), project: owner?.name ?? '' })
  }
  if (S.record && S.slot >= 0) out.push(mineAsSeen())
  return out
}

const mineAsSeen = (): SeenFile => ({
  slot: S.slot, file: { v: 1, sessionId: S.record!.sessionId, gen: Math.max(1, S.heavyGen), claims: S.mine }, mtimeMs: 0, isOwnerLive: true, project: project(),
})

/**
 * Empties this session's heavy file at slot `n` (left behind by a move) and confirms it: done when the file is gone,
 * unreadable-free and empty, or no longer this session's. Until then the slot stays in S.pendingClears and every
 * tick tries again (code review r4 #1).
 */
async function clearHeavy($: Engine, n: number): Promise<boolean> {
  const base = await folder($)
  if (base === null || S.record === null) return false
  const me = S.record.sessionId
  const isDone = (f: HeavyFile | null) => f !== null && (f.sessionId !== me || f.claims.length === 0)
  const path = heavyFile(base, n)
  for (let t = 0; t < 3; t++) {
    const at = await $.clock.now()
    if (!(await $.fs.exists(path))) return true
    const f = asHeavyFile(await readJson($, path), at)
    if (isDone(f)) return true
    // Unreadable: maybe another session's write in progress. Never overwrite what is not provably this session's
    // (code review r5 #1); try again next tick.
    if (f === null) return false
    if ((await read($, writerAtom)) !== S.inc) return false
    await $.fs.write(path, JSON.stringify({ v: 1, sessionId: me, gen: f.gen, claims: [] } satisfies HeavyFile))
    await $.clock.sleep(250)
    if (isDone(asHeavyFile(await readJson($, path), await $.clock.now()))) return true
  }
  return false
}

/** Retries every pending clear; a confirmed one leaves the set. */
async function clearPending($: Engine) {
  // Not while a move waits for its claims to be confirmed at the new slot: the old copy is the only one (r6 #1).
  if (S.isRecordPending) return
  for (const n of [...S.pendingClears]) {
    // Never dropped only because it is current again (claim() does not pick a pending slot; code review r5 #2).
    if (n === S.slot) continue
    if (await clearHeavy($, n).catch(() => false)) S.pendingClears.delete(n)
  }
}

/**
 * At a (re)load, before a slot is chosen: heavy files naming this session at a slot other than the one its own
 * session record names are copies left by a move that did not finish (code review r5 #3). Their claims are adopted
 * (they may still run: r8 #1), the files become pending clears, and the move is pending: the record is not written
 * until the union is confirmed at the chosen slot, and nothing is emptied before that.
 */
async function findStale($: Engine, at: number) {
  const base = await folder($)
  if (base === null || S.record === null || !(await $.fs.exists(heavyDir(base)))) return
  const me = S.record.sessionId
  const own = (await readSlots($, at)).find(s => s.sessionId === me)?.slot ?? -1
  for (const en of await $.fs.list(heavyDir(base))) {
    const m = en.name.match(/^slot-(\d\d)\.json$/)
    if (!m || Number(m[1]) === own) continue
    const f = asHeavyFile(await readJson($, heavyFile(base, Number(m[1]))), at)
    if (f === null || f.sessionId !== me || f.claims.length === 0) continue
    S.mine = [...S.mine, ...f.claims.filter(c => !S.mine.some(x => x.id === c.id))]
    S.pendingClears.add(Number(m[1]))
    S.isRecordPending = true
  }
}

/** Whether a new session may take slot `n`: its heavy file is missing, this session's, or holds nothing live (K1). */
async function heavyReusable($: Engine, n: number, at: number): Promise<boolean> {
  const base = await folder($)
  if (base === null || !(await $.fs.exists(heavyFile(base, n)))) return true
  const entry = (await $.fs.list(heavyDir(base))).find(e => e.name === `slot-${pad(n)}.json`)
  const f = asHeavyFile(await readJson($, heavyFile(base, n)), at)
  if (f === null) return at - (entry?.mtimeMs ?? 0) > UNKNOWN_CAP_MS
  if (S.record !== null && f.sessionId === S.record.sessionId) return true
  const check = await keyCheck($, at)
  // Its owner is not live (the slot is being reused), so its claims are judged as an ended owner's.
  return !f.claims.some(c => holds(c, false, at, S.pace, check, osName()) || waits(c, false, at))
}

/**
 * Writes this session's claims to its heavy file and confirms them (M1, L1, N1, O1): only the current incarnation
 * writes; the file is re-read 250 ms later; a newer owner makes this session stand down to another slot; a stale
 * write is overwritten again. Up to 3 tries. On the first write for a slot, claims already in the file are adopted.
 */
async function flush($: Engine): Promise<boolean> {
  const base = await folder($)
  if (base === null || S.record === null) return false
  const me = S.record.sessionId
  for (let t = 0; t < 3; t++) {
    const at = await $.clock.now()
    // The session slot is not this session's any more (two sessions picked it at once and the other won): move first,
    // so claims are never published under a slot another session's record names (code review r3 #1).
    const rec = S.slot >= 0 ? asSlot(await readJson($, slotFile(base, S.slot)), at) : null
    if (S.slot < 0 || (rec !== null && rec.sessionId !== me)) await claim($, at)
    if (S.slot < 0) return false
    const path = heavyFile(base, S.slot)
    const cur = asHeavyFile(await readJson($, path), at)
    if (S.heavyGen === 0 && (cur === null || cur.sessionId !== me) && !(await heavyReusable($, S.slot, at))) {
      // Its former owner holds something again (or the file is unreadable): take another slot (code review r1 #4).
      S.slot = -1
      continue
    }
    if (S.heavyGen === 0) {
      if (cur !== null && cur.sessionId === me) {
        S.heavyGen = cur.gen
        // Adopt what an earlier incarnation recorded (N1): this one manages their deadlines and liveness now.
        S.mine = [...cur.claims.filter(c => !S.mine.some(m => m.id === c.id)), ...S.mine]
      } else {
        S.heavyGen = (cur?.gen ?? 0) + 1
      }
    } else if (cur !== null && cur.sessionId !== me && (cur.gen > S.heavyGen || (cur.gen === S.heavyGen && cur.sessionId < me))) {
      S.slot = -1
      S.heavyGen = 0
      continue
    }
    const text = JSON.stringify({ v: 1, sessionId: me, gen: S.heavyGen, claims: S.mine } satisfies HeavyFile)
    if ((await read($, writerAtom)) !== S.inc) return false
    await $.fs.write(path, text)
    await $.clock.sleep(250)
    const now = await $.clock.now()
    const back = asHeavyFile(await readJson($, path), now)
    // Every field must read back as written, not only ids (code review r1 #3); both sides pass the same validator.
    const want = asHeavyFile(JSON.parse(text), now)
    if (back !== null && want !== null && back.sessionId === me && back.gen === S.heavyGen && JSON.stringify(back.claims) === JSON.stringify(want.claims)) {
      await finishMove($)
      return true
    }
    if (back !== null && back.sessionId !== me && (back.gen > S.heavyGen || (back.gen === S.heavyGen && back.sessionId < me))) {
      S.slot = -1
      S.heavyGen = 0
    }
  }
  return false
}

/** Writes, and on failure remembers it for /pace and the band (O3). */
async function save($: Engine): Promise<boolean> {
  const ok = await flush($).catch(() => false)
  const at = await $.clock.now()
  if (!ok && !S.storageFailed) await note($, 'pacing could not write its record (disk?) · /pace', at, 10 * 60_000)
  S.storageFailed = !ok
  return ok
}

const newClaim = (kind: Claim['kind'], phrase: string, agent: string | null, at: number, deadline: number): Claim => ({
  id: `${S.inc}-${++S.claimN}`, inc: S.inc, agent, phrase, project: project(), claimAt: at, kind, deadline,
})

function addWait(phrase: string, agent: string | null, at: number) {
  const w = S.mine.find(c => c.kind === 'wait' && c.agent === agent)
  if (w) {
    S.mine = S.mine.map(c => (c === w ? { ...c, phrase, deadline: at + WAIT_LAPSE_MS, notifiedAt: null } : c))
  } else if (S.mine.length < CLAIM_CAP) {
    // At the cap the caller is still refused, only without a place in line (code review r2 #2).
    S.mine = [...S.mine, { ...newClaim('wait', phrase, agent, at, at + WAIT_LAPSE_MS), since: at, notifiedAt: null }]
  }
}

const dropWait = (agent: string | null) => {
  const had = S.mine.some(c => c.kind === 'wait' && c.agent === agent)
  S.mine = S.mine.filter(c => !(c.kind === 'wait' && c.agent === agent))
  return had
}

/** The computer's CPU now (P4, D7): the keeper's counters when fresh, else a one-second reading; cached 20 s. */
async function cpuNow($: Engine, at: number): Promise<{ cpu: number | null; source: string }> {
  if (S.cpuCache !== null && at - S.cpuCache.at <= 20_000) return S.cpuCache
  let cpu: number | null = null
  let source = 'unknown'
  if (S.isWindows && S.keeperState === 'running') {
    cpu = keeperMachineCpu(S.keeperHistory, S.keeper?.gotAt ?? null, at)
    if (cpu !== null) source = 'keeper'
  }
  for (let t = 0; cpu === null && t < 2; t++) {
    try {
      const r = await $.process.run(argv(S.isWindows ? 'cpu-now-windows.ps1' : 'cpu-now-macos.sh'), { timeoutMs: 10_000 })
      cpu = r.exitCode === 0 ? (S.isWindows ? parseCpuNowWindows(r.stdout) : parseCpuNowMac(r.stdout)) : null
      if (cpu !== null) source = 'measured'
    } catch {
      cpu = null
    }
  }
  S.cpuCache = { at, cpu, source }
  return S.cpuCache
}

/** The refusal the model reads; a repeat for the same agent within 2 minutes is one short line (D8). */
async function refuse($: Engine, phrase: string, agent: string | null, reason: string, at: number): Promise<{ deny: string }> {
  const key = agent ?? 'main'
  const last = S.lastRefusal.get(key) ?? 0
  S.lastRefusal.set(key, at)
  if (at - S.lastEpisodeAt > 10 * 60_000) $.ui.toast(`chaos-guardian paced ${phrase}: ${reason}`)
  S.lastEpisodeAt = at
  await note($, `⏸ paced: ${phrase} waits (${reason}) · /pace`, at, 5 * 60_000)
  if (at - last < 2 * 60_000) return { deny: `chaos-guardian pacing: ${phrase} still waits (${reason}). ${DONT_POLL}` }
  return { deny: refusalText(phrase, reason, S.pace.heavySlots) }
}

type Admission = { id: string } | { deny: string }

/** Decides one heavy call (P2, D5, D7): precheck → claim → confirm and rank → CPU. Runs in the session's queue. */
function admit($: Engine, phrase: string, agent: string | null, timeoutMs: number): Promise<Admission> {
  return enqueue(async () => {
    let at = await $.clock.now()
    if (at < S.readyAt) {
      await $.clock.sleep(S.readyAt - at)
      at = await $.clock.now()
    }
    if (S.record === null) return { id: '' }
    const me = S.record.sessionId
    const deadline = (from: number) => from + Math.min(FG_MAX_TIMEOUT_MS, Math.max(1_000, timeoutMs)) + FG_SLACK_MS
    // A session that was asleep (no heartbeat for 2 ticks) may have lost its slot to a takeover meanwhile: it renews
    // its record and re-reads who owns its heavy file before it admits anything (code review r2 #1).
    if (at - S.record.heartbeatAt > 2 * TICK_MS) {
      S.record = { ...S.record, heartbeatAt: at }
      S.heavyGen = 0
      S.slot = -1
      await claim($, at)
    }
    S.mine = S.mine.filter(c => c.kind !== 'wait' || at <= c.deadline)
    if (S.mine.filter(c => c.kind !== 'wait' || c.agent !== agent).length >= CLAIM_CAP) {
      return refuse($, phrase, agent, `This session already has ${CLAIM_CAP} heavy commands running or waiting`, at)
    }
    if (S.allowUntil >= at) {
      S.allowUntil = 0
      const c = { ...newClaim('fg', phrase, agent, at, deadline(at)), allowed: true }
      S.mine = [...S.mine, c]
      dropWait(agent)
      if (!(await save($))) {
        S.mine = S.mine.filter(x => x.id !== c.id)
        return refuse($, phrase, agent, 'pacing could not record its claim (storage); the user can type /pace off', at)
      }
      return { id: c.id }
    }
    const os = osName()
    let check = await keyCheck($, at)
    const pre = precheck(await seenFiles($, at), me, agent, at, S.pace, check, os)
    if (!pre.ok) {
      addWait(phrase, agent, at)
      await save($)
      const first = pre.why === 'queue'
        ? `${pre.ahead} earlier request${pre.ahead > 1 ? 's are' : ' is'} waiting for the heavy slot`
        : holderText(pre.holders.find(h => !(h.mine && h.claim?.agent === agent && h.claim.kind === 'wait')) ?? pre.holders[0]!, at)
      return refuse($, phrase, agent, first.charAt(0).toUpperCase() + first.slice(1), at)
    }
    const c = newClaim('fg', phrase, agent, at, deadline(at))
    S.mine = [...S.mine, c]
    if (!(await save($))) {
      S.mine = S.mine.filter(x => x.id !== c.id)
      return refuse($, phrase, agent, 'pacing could not record its claim (storage); the user can type /pace off', at)
    }
    const at2 = await $.clock.now()
    check = await keyCheck($, at2)
    const hs = holders(await seenFiles($, at2), me, at2, S.pace, check, os)
    if (rankOf(hs, me, c.id) >= S.pace.heavySlots) {
      S.mine = S.mine.filter(x => x.id !== c.id)
      addWait(phrase, agent, at2)
      await save($)
      const other = hs.filter(h => h.claim?.id !== c.id).sort((a, b) => (a.claim?.claimAt ?? 0) - (b.claim?.claimAt ?? 0))[0]
      const why = other ? holderText(other, at2) : 'another heavy command started at the same moment'
      return refuse($, phrase, agent, why.charAt(0).toUpperCase() + why.slice(1), at2)
    }
    const cpu = await cpuNow($, at2)
    if (cpu.cpu !== null && cpu.cpu >= S.pace.pacingCpu) {
      S.mine = S.mine.filter(x => x.id !== c.id)
      addWait(phrase, agent, at2)
      await save($)
      return refuse($, phrase, agent, `The computer's CPU is at ${Math.round(cpu.cpu)}% (pacing limit ${S.pace.pacingCpu}%)`, at2)
    }
    if (dropWait(agent)) await save($)
    S.lastRefusal.delete(agent ?? 'main')
    return { id: c.id }
  })
}

/** Reads the process table for background checks: a fresh shared snapshot (< 60 s), else one cheap listing. */
async function procTable($: Engine, at: number): Promise<Proc[] | null> {
  const snap = await readSnapshot($, at)
  if (snap !== null && at - snap.at < 60_000) return snap.procs
  const t0 = await $.clock.now()
  const got = await runSampler($, S.isWindows ? 'procs-windows.ps1' : 'macos.sh')
  S.bgCost = { wallMs: (await $.clock.now()) - t0, at }
  return got?.raw.procs ?? null
}

/** A call ended: release its claim, or turn it into a background claim bound to its processes (D3). */
function finishCall($: Engine, id: string, inc: string, taskId: string | null) {
  void (async () => {
    S.inFlight.delete(id)
    const at = await $.clock.now()
    if ((await read($, writerAtom)) !== inc) {
      // An older incarnation may not write (N1): the current writer applies this.
      const signal: PaceSignal = taskId === null ? { kind: 'release', id } : { kind: 'convert', id, taskId, at }
      await update($, signalsAtom, (all: PaceSignal[]) => [...all, signal].slice(-64))
      return
    }
    await enqueue(async () => {
      if (taskId === null) {
        S.mine = S.mine.filter(c => c.id !== id)
      } else {
        const c = S.mine.find(x => x.id === id)
        if (c === undefined) return
        const procs = S.root !== null ? await procTable($, at) : null
        const keys = procs !== null && S.root !== null ? newDescendants(procs, S.root, c.claimAt) : []
        const bg: Claim = { ...c, kind: 'bg', taskId: /^[A-Za-z0-9_-]{1,64}$/.test(taskId) ? taskId : undefined, convertedAt: at, keys, deadline: 0,
          seenAliveAt: keys.length > 0 ? at : null, unknownSince: keys.length > 0 ? null : at }
        S.mine = S.mine.map(x => (x.id === id ? bg : x))
      }
      await save($)
    })
  })().catch(() => undefined)
}

/** Releases this session's background claims whose task the engine reports finished (D3, E4). */
function releaseTasks($: Engine, taskIds: string[]) {
  if (taskIds.length === 0) return
  void enqueue(async () => {
    const before = S.mine.length
    S.mine = S.mine.filter(c => !(c.kind === 'bg' && c.taskId !== undefined && taskIds.includes(c.taskId)))
    if (S.mine.length !== before) await save($)
  }).catch(() => undefined)
}

/** The pacing part of every tick: signals, deadlines, background liveness, wait tickets, notification, heal. */
async function paceTick($: Engine, at: number) {
  if (!S.pacing || S.record === null || at < S.readyAt) return
  await enqueue(async () => {
    // Drained in one update, so a signal appended meanwhile is never cleared unread (code review r1 #6).
    let signals: PaceSignal[] = []
    if ((await read($, signalsAtom)).length > 0) {
      await update($, signalsAtom, (all: PaceSignal[]) => {
        signals = all
        return []
      })
    }
    if (signals.length > 0) {
      for (const s of signals) {
        if (s.kind === 'release') S.mine = S.mine.filter(c => c.id !== s.id)
        else S.mine = S.mine.map(c => (c.id === s.id ? { ...c, kind: 'bg', taskId: s.taskId ?? undefined, convertedAt: s.at, keys: [], deadline: 0, unknownSince: s.at } : c))
      }
    }
    const os = osName()
    // Foreground: a call still in flight here is renewed; one this incarnation does not track is unknown after its
    // deadline (adopted after a reload, or its hook lost): it becomes a background claim of unknown liveness.
    S.mine = S.mine.map(c => {
      if (c.kind !== 'fg') return c
      if (S.inFlight.has(c.id)) return { ...c, deadline: Math.max(c.deadline, at + FG_SLACK_MS) }
      return at > c.deadline ? { ...c, kind: 'bg', convertedAt: c.deadline, keys: [], deadline: 0, unknownSince: c.deadline } : c
    })
    const bg = S.mine.filter(c => c.kind === 'bg')
    if (bg.length > 0) {
      const slow = S.bgCost !== null && S.bgCost.wallMs > 3_000
      S.bgTick++
      const due = S.bgTick % (slow ? 4 : 2) === 0
      const procs = due ? await procTable($, at) : null
      const kept: Claim[] = []
      for (const c of S.mine) {
        if (c.kind !== 'bg') {
          kept.push(c)
          continue
        }
        const next = due ? updateBackground(c, procs, at, S.pace, os) : (c.unknownSince != null && at > c.unknownSince + Math.min(S.pace.backgroundHoldMs, UNKNOWN_CAP_MS) ? null : c)
        if (next !== null) kept.push(next)
        else if (c.unknownSince != null) {
          $.ui.toast(`chaos-guardian: released the heavy slot of ${c.phrase} after ${minutes(at - c.unknownSince)} without proof it ended; heavy work may overlap it`)
          await note($, `heavy slot: released ${c.phrase} without proof it ended`, at, 10 * 60_000)
        }
      }
      S.mine = kept
    }
    // Wait tickets: lapse, then offer the slot to this session's oldest waiter when it is first in line (D5, E6).
    S.mine = S.mine.filter(c => c.kind !== 'wait' || at <= c.deadline)
    const mineWaiting = S.mine.filter(c => c.kind === 'wait' && (c.notifiedAt === null || c.notifiedAt === undefined))
    if (mineWaiting.length > 0) {
      const files = await seenFiles($, at)
      const check = await keyCheck($, at)
      const used = holders(files, S.record!.sessionId, at, S.pace, check, os).reduce((s, h) => s + h.weight, 0)
      const queue = waiters(files, at)
      const free = S.pace.heavySlots - used
      for (const w of queue.slice(0, Math.max(0, free))) {
        if (w.sessionId !== S.record!.sessionId) continue
        S.mine = S.mine.map(c => (c.id === w.claim.id ? { ...c, notifiedAt: at } : c))
        $.ui.toast(`chaos-guardian: the heavy slot is free; ${w.claim.phrase} can run now`)
        await note($, `▶ heavy slot free: ${w.claim.phrase} can run now`, at, 2 * 60_000)
        await $.session
          .append({ message: { type: 'user', content: [{ type: 'text', text: `chaos-guardian pacing: the heavy slot is free now; you may run ${w.claim.phrase} (it was refused earlier).` }] } })
          .catch(() => undefined)
      }
    }
    if (S.pendingClears.size > 0) await clearPending($)
    // A live owner rewrites its claims every tick, so a torn write heals (E2). Nothing to write when there are none
    // and the file was never made.
    if (S.mine.length > 0 || S.heavyGen > 0) await save($)
  })
}

async function paceReport($: Engine, at: number): Promise<string> {
  if (!S.pacing) return 'Pacing is off (settings › pacing).'
  const files = await seenFiles($, at)
  const check = await keyCheck($, at)
  const hs = holders(files, S.record?.sessionId ?? '', at, S.pace, check, osName())
  const queue = waiters(files, at)
  const cpu = S.cpuCache
  const lines = [
    `Pacing: ${S.isPaceOff ? 'OFF for this session (/pace on)' : 'on'} · ${S.pace.heavySlots} heavy command${S.pace.heavySlots > 1 ? 's' : ''} at a time · CPU limit ${S.pace.pacingCpu}%${S.allowUntil >= at ? ' · next heavy command allowed (/pace allow)' : ''}`,
    `CPU: ${cpu ? `${pct(cpu.cpu)} (${cpu.source}, ${minutes(at - cpu.at)} ago)` : 'not read yet'}${S.bgCost ? ` · background check ${(S.bgCost.wallMs / 1000).toFixed(1)} s` : ''}`,
    hs.length === 0 ? 'Heavy slot: free' : 'Heavy slot:',
    ...hs.map(h => `  ${h.mine && h.claim ? h.claim.id.slice(-6).padEnd(7) : '       '}${holderText(h, at)}${h.claim?.unknownSince != null ? ' (not known whether it still runs)' : ''}`),
    ...(queue.length > 0 ? ['Waiting:', ...queue.map(w => `  ${w.project}: ${w.claim.phrase}, since ${minutesSince(at, w.claim.since ?? w.claim.claimAt)} min${w.claim.notifiedAt ? ' (offered the slot)' : ''}`)] : []),
    S.storageFailed ? '⚠ pacing could not write its record; heavy commands are refused until it can (or /pace off).' : '',
    'Commands: /pace allow (next heavy command skips the checks once) · /pace off|on · /pace release <id> (free a hold of this session)',
  ]
  return lines.filter(Boolean).join('\n')
}

async function paceCommand($: Engine, args: string): Promise<string> {
  const at = await $.clock.now()
  const [word, arg] = args.trim().split(/\s+/)
  switch ((word ?? '').toLowerCase()) {
    case 'allow':
      S.allowUntil = at + ALLOW_MS
      return 'The next heavy command of this session (within 10 minutes) skips the pacing checks once. It still counts as running, so others wait for it.'
    case 'off':
      S.isPaceOff = true
      return 'Pacing is off for this session until it ends (/pace on to turn it back on). Other sessions still pace among themselves.'
    case 'on':
      S.isPaceOff = false
      return 'Pacing is on for this session.'
    case 'release': {
      const id = (arg ?? '').trim()
      const c = S.mine.find(x => x.kind !== 'wait' && x.id.endsWith(id) && id.length >= 4)
      if (!c) return `No hold ${id || '(none given)'} in this session. /pace lists the ids; another session's hold is released in that session.`
      await enqueue(async () => {
        S.mine = S.mine.filter(x => x.id !== c.id)
        await save($)
      })
      await journal($, [{ at, action: 'pace-release', name: c.phrase, pid: 0, mem: 0, reason: 'released with /pace release', result: 'released' }], true)
      return `Released the heavy slot held by ${c.phrase} (${minutesSince(at, c.claimAt)} min).`
    }
    default:
      return paceReport($, at)
  }
}

// ── text for /load and /guardian ────────────────────────────────────────────────────────────────────────────────

async function loadReport($: Engine) {
  const at = await $.clock.now()
  const snap = await readSnapshot($, at)
  if (snap === null) return 'chaos-guardian has no reading yet (the first one comes within a minute of start).'
  const slots = (await readSlots($, at)).filter(s => !isSlotEnded(s, at))
  const rows = slots
    .sort((a, b) => (b.load?.cpu ?? 0) - (a.load?.cpu ?? 0))
    .map(s => `  ${s.sessionId === S.record?.sessionId ? '▸' : ' '} ${s.name.padEnd(28).slice(0, 28)} CPU ${`${s.load && s.load.source !== 'job' ? '≈' : ''}${pct(s.load?.cpu ?? null)}`.padStart(6)}  mem ${(s.load ? bytes(s.load.mem) : 'n/a').padStart(7)} ${pct(s.load?.memPct ?? null).padStart(5)}  ${s.load?.count ?? 0} processes`)
  const age = minutes(at - snap.at)
  const cost = snap.cost.wallMs > 0 ? `sampler ${(snap.cost.wallMs / 1000).toFixed(1)} s per run, every ${minutes(snap.intervalMs)}` : ''
  // Only figures for this same check: a session that has not read it yet would subtract another interval's CPU.
  const isCurrent = slots.every(s => s.load === null || s.load.at === snap.at)
  const outside = isCurrent ? outsideSessions(snap.cpu, slots.map(s => s.load)) : null
  const approx = slots.some(s => s.load !== null && s.load.source !== 'job')
  const keeper = !S.isWindows
    ? ''
    : !S.jobAccounting
      ? 'This session: job accounting is off (settings), so its figures are sampled processes only (≈).'
      : S.keeperState === 'running'
        ? ''
        : `This session: job accounting is ${S.keeperState}${S.keeperWhy ? ` (${S.keeperWhy})` : ''}, so its figures are sampled processes only (≈).`
  return [
    `Computer: CPU ${pct(snap.cpu)} · memory ${bytes(snap.memUsed)} of ${bytes(snap.memTotal)} (${pct((snap.memUsed / snap.memTotal) * 100)}) · read ${age} ago · ${cost}`,
    'Sessions (memory is resident; shared pages count in each process, so shares need not add up):',
    ...rows,
    outside !== null
      ? `Outside these sessions: CPU ${pct(outside)} (other programs${approx ? ', and short-lived work of sessions marked ≈' : ''})`
      : isCurrent ? '' : 'Outside these sessions: known once every session has read the latest check (within a minute).',
    approx ? '≈ = sampled processes only: work that started and ended between checks is not in that session’s figure.' : '',
    keeper,
    snap.alert ? `⚠ ${snap.alert.cpu ? 'CPU' : 'memory'} at ${S.cfg.threshold}% or more since ${minutes(at - snap.alert.since)} ago` : '',
    await heavyLine($, at),
  ].filter(Boolean).join('\n')
}

/** One line for /load: who holds the heavy slot. */
async function heavyLine($: Engine, at: number): Promise<string> {
  if (!S.pacing) return ''
  const hs = holders(await seenFiles($, at), S.record?.sessionId ?? '', at, S.pace, await keyCheck($, at), osName())
  if (hs.length === 0) return 'Heavy slot: free (/pace)'
  return `Heavy slot: ${hs.map(h => (h.claim === null ? `${h.project || '?'} (unreadable record)` : `${h.mine ? 'this session' : h.project} (${h.claim.phrase}, ${minutesSince(at, h.claim.claimAt)} min)`)).join('; ')} · /pace`
}

async function guardianReport($: Engine) {
  const flags = await read($, flagsAtom)
  if (!S.guardian) return 'The guardian is off. Turn it on in /plugin › chaos-guardian › settings (guardian).'
  const at = await $.clock.now()
  const base = await folder($)
  const recent = base === null
    ? []
    : [...(await readJournal($, journalFile(base, false))), ...(await readJournal($, journalFile(base, true)))].sort((a, b) => a.at - b.at).slice(-5)
  const lines = flags.length === 0
    ? ['No idle processes in this session.']
    : [
        'Idle processes started by this session (close one with /guardian close <id>):',
        ...flags.map(f => `  ${shortId(S.record?.sessionId ?? '', f.key)}  ${f.name} pid ${f.pid} · ${bytes(f.mem)} · idle ${minutes(at - f.idleSince)}${(f as Flag & { maybeMcp?: boolean }).maybeMcp ? ' · maybe an MCP server' : ''}`),
      ]
  if (recent.length > 0) {
    lines.push('', 'Recent closes:')
    for (const r of recent) lines.push(`  ${new Date(r.at).toLocaleString()} ${r.name} pid ${r.pid} ${bytes(r.mem)}: ${r.result} (${r.reason})`)
  }
  return lines.join('\n')
}

async function closeOne($: Engine, id: string) {
  if (!S.guardian) return 'The guardian is off.'
  if (S.root === null) return "This session's Claude process was not found, so nothing in it can be closed."
  const flags = await read($, flagsAtom)
  const f = flags.find(x => shortId(S.record?.sessionId ?? '', x.key) === id.trim())
  if (!f) return `No candidate ${id.trim() || '(none given)'}. Run /guardian to see the current list; ids change when a process does.`
  const created = f.key.slice(f.key.indexOf('@') + 1)
  const [r] = await close($, 'own', [{ pid: f.pid, created, name: f.name }])
  const result = r?.result ?? 'failed: no answer'
  await journal($, [{ at: await $.clock.now(), action: 'close-confirmed', name: f.name, pid: f.pid, mem: f.mem, reason: 'confirmed with /guardian close', result }], true)
  if (result === 'closed') {
    await update($, flagsAtom, (all: Flag[]) => all.filter(x => x.key !== f.key))
    return `Closed ${f.name} (pid ${f.pid}, ${bytes(f.mem)}).`
  }
  return result === 'gone' ? `${f.name} (pid ${f.pid}) had already ended.` : `Not closed: ${result}.`
}

// ── hooks ───────────────────────────────────────────────────────────────────────────────────────────────────────

export const register: Register = (on, options) => {
  S.intervalMs = Math.min(15, Math.max(2, Number(options.intervalMinutes ?? 5) || 5)) * 60_000
  S.showIo = options.showIO === true
  S.showOthers = options.showOtherSessions === true
  S.guardian = options.guardian === true
  S.tellClaude = options.tellClaude !== false
  S.jobAccounting = options.jobAccounting !== false
  S.cfg = {
    orphanGraceMs: Math.max(2, Number(options.orphanGraceMinutes ?? 10) || 10) * 60_000,
    idleMs: Math.max(10, Number(options.idleMinutes ?? 30) || 30) * 60_000,
    idleMemBytes: Math.max(50, Number(options.idleMemoryMB ?? 300) || 300) * 1024 ** 2,
    threshold: Math.min(100, Math.max(50, Number(options.threshold ?? 90) || 90)),
    sustainedMs: Math.max(2, Number(options.sustainedMinutes ?? 10) || 10) * 60_000,
    protectedNames: parseProtected(String(options.protectedNames ?? '')),
  }
  S.pacing = options.pacing !== false
  S.pace = {
    heavySlots: Math.min(4, Math.max(1, Math.round(Number(options.heavySlots ?? 1) || 1))),
    pacingCpu: Math.min(100, Math.max(50, Number(options.pacingCpu ?? 85) || 85)),
    backgroundHoldMs: Math.min(120, Math.max(5, Number(options.backgroundHoldMinutes ?? 60) || 60)) * 60_000,
  }
  S.heavyList = parseHeavyList(typeof options.heavyCommands === 'string' && options.heavyCommands.trim() ? options.heavyCommands : DEFAULT_HEAVY)

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    $root = $.plugin.root
    S.isWindows = (await $.session.machine()).sysname !== 'Darwin'
    S.isInteractive = e.isInteractive
    const at = await $.clock.now()
    // A new incarnation (start or reload): it alone writes from now on; older code hands its results over (N1).
    S.inc = `${at.toString(36)}${Math.floor(Math.random() * 36 ** 4).toString(36)}`
    S.readyAt = at + 2_000
    await update($, writerAtom, () => S.inc)
    if (!e.isInteractive && !S.pacing) return result
    const sessionId = await $.session.id()
    S.record = { v: 1, sessionId, name: baseName(e.cwd), cwd: e.cwd, rootPid: null, rootCreated: null, startedAt: at, heartbeatAt: at, tree: [], load: null }
    if (e.isInteractive) {
      for (const name of ['load', 'guardian', 'pace']) {
        await $.command.register(
          name === 'load'
            ? { name: 'load', description: 'chaos-guardian: CPU and memory of every open Claude Code session' }
            : name === 'guardian'
              ? { name: 'guardian', description: 'chaos-guardian: idle processes in this session and recent closes', argumentHint: '[close <id>]' }
              : { name: 'pace', description: 'chaos-guardian: who holds the heavy slot; let one heavy command through', argumentHint: '[allow|off|on|release <id>]' },
        )
      }
    }
    if (S.pacing) await findStale($, at).catch(() => undefined)
    await claim($, at)
    // Adopted copies: publish their union at the chosen slot now; the record follows once it is confirmed.
    if (S.isRecordPending) void enqueue(() => save($)).catch(() => undefined)
    if (e.isInteractive) {
      await discoverRoot($)
      startKeeper($)
    } else {
      // A headless session paces only; its root is looked for in the background (background claims need it).
      void discoverRoot($).catch(() => undefined)
    }
    $.clock.after(1_000, () => safeTick($))
    $.clock.every(TICK_MS, () => safeTick($))
    return result
  })

  on('session.end', async ($, e, next) => {
    if (S.record !== null && e.reason !== 'clear') {
      S.record = { ...S.record, endedAt: await $.clock.now() }
      await writeSlot($).catch(() => undefined)
      // Foreground calls and places in line end with the session; background runs may outlive it (D3).
      if (S.mine.some(c => c.kind !== 'bg')) {
        S.mine = S.mine.filter(c => c.kind === 'bg')
        await flush($).catch(() => false)
      }
      await clearPending($).catch(() => undefined)
    }
    return next(e)
  })

  // Pacing (0.2.0): every Bash and PowerShell call of the main loop and of sub-agents passes here.
  on('tool.call', async ($, e, next) => {
    // TaskOutput is the name in older builds; GetTask and TaskStop in this one.
    const tool: string = e.tool
    if (tool === 'GetTask' || tool === 'TaskStop' || tool === 'TaskOutput') {
      const ran = await next(e)
      const input = e as unknown as { taskId?: string; task_id?: string; shell_id?: string }
      const id = input.taskId ?? input.task_id ?? input.shell_id
      if (ran.deny === undefined && typeof id === 'string') {
        const isOver = e.tool === 'TaskStop' ? ran.isError !== true : isTaskOver(ran.result, ran.text)
        if (isOver) releaseTasks($, [id])
      }
      return ran
    }
    if (e.tool !== 'Bash' && e.tool !== 'PowerShell') return next(e)
    if (!S.pacing || S.isPaceOff || S.record === null) return next(e)
    const input = e as unknown as { command?: unknown; timeout?: unknown }
    const command = typeof input.command === 'string' ? input.command : ''
    const phrase = heavyPhrase(command, (e.tool === 'Bash' ? 'bash' : 'powershell') as Shell, S.heavyList)
    if (phrase === null) return next(e)
    const agent = typeof e.agentId === 'string' ? e.agentId : null
    const timeout = typeof input.timeout === 'number' && input.timeout > 0 ? input.timeout : FG_DEFAULT_TIMEOUT_MS
    // A failure before the command runs refuses it, as a storage failure does (O3; code review r1 #2): heavy work
    // never starts unrecorded. /pace off is the way out if pacing itself is broken.
    const got = await admit($, phrase, agent, timeout).catch(
      (): Admission => ({ deny: `chaos-guardian pacing: ${phrase} was not started: pacing failed to check the heavy slot. Carry on with other work and try again later; the user can type /pace allow or /pace off.` }),
    )
    if ('deny' in got) return { deny: got.deny }
    if (got.id === '') return next(e)
    const inc = S.inc
    S.inFlight.add(got.id)
    let ran
    try {
      ran = await next(e)
    } catch (err) {
      finishCall($, got.id, inc, null)
      throw err
    }
    const result = ran.deny === undefined ? (ran.result as { backgroundTaskId?: unknown } | undefined) : undefined
    const taskId = typeof result?.backgroundTaskId === 'string' ? result.backgroundTaskId : null
    finishCall($, got.id, inc, taskId)
    return ran
  }).catch(($, e, next) =>
    // Once the command ran, next(e) replays what that call settled to (nothing runs twice). A failure before it ran
    // refuses it: a Bash/PowerShell call that pacing could not check is not started unrecorded (code review r1 #1, #2).
    next.called || (e.tool !== 'Bash' && e.tool !== 'PowerShell')
      ? next(e)
      : { deny: 'chaos-guardian pacing failed to check this command, so it was not started. Try again later; the user can type /pace off.' },
  )

  // A background task's notification: the claims of the tasks it reports finished end (D3).
  on('prompt.submit', async ($, e, next) => {
    if (e.origin?.kind === 'task-notification' && S.pacing) releaseTasks($, finishedTasks(e.text))
    return next(e)
  })

  on('command.run', { command: 'pace' }, async ($, e) => ({ text: await paceCommand($, e.args) }))

  on('command.run', { command: 'load' }, async $ => ({ text: await loadReport($) }))

  on('command.run', { command: 'guardian' }, async ($, e) => {
    const m = e.args.trim().match(/^close\s+(\S+)$/)
    return { text: m ? await closeOne($, m[1] ?? '') : await guardianReport($) }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const root = await read($, rootAtom)
    if (e.props.hasSurvey || S.record === null) return next(e)
    const load = await read($, loadAtom)
    const average = await read($, averageAtom)
    const machine = await read($, machineAtom)
    const alert = await read($, alertAtom)
    const flags = await read($, flagsAtom)
    const others = await read($, othersAtom)
    const { Box, Text } = $.ui.resolve(e)
    const rows: { text: string; warn: boolean }[] = []
    if (root !== 'pending') rows.push({ text: bandText({ load, average, machine, showIo: S.showIo, isRootKnown: root === 'found' }), warn: false })
    if (alert) {
      const heavy = others.filter(o => o.load?.cpu != null).sort((a, b) => (b.load!.cpu ?? 0) - (a.load!.cpu ?? 0)).slice(0, 2)
      const names = heavy.map(o => `${o.name} ${pct(o.load!.cpu)}`).join(', ')
      rows.push({ text: `⚠ computer ${alert.cpu ? 'CPU' : 'memory'} at ${S.cfg.threshold}%+ for ${minutes((machine?.at ?? alert.since) - alert.since)}${names ? ` · heaviest others: ${names}` : ''} · /load`, warn: true })
    }
    if (flags.length > 0) {
      rows.push({ text: `⚠ ${flags.length} idle process${flags.length > 1 ? 'es' : ''} holding ${bytes(flags.reduce((s, f) => s + f.mem, 0))} · /guardian`, warn: true })
    }
    const now = await $.clock.now()
    for (const n of await read($, paceAtom)) if (n.until > now) rows.push({ text: n.text, warn: n.text.startsWith('⏸') || n.text.startsWith('heavy slot: released') || n.text.startsWith('pacing could not') })
    if (S.showOthers) {
      for (const o of others) rows.push({ text: `  ${o.name}: CPU ${pct(o.load?.cpu ?? null)} · mem ${o.load ? bytes(o.load.mem) : 'n/a'}`, warn: false })
    }
    if (rows.length === 0) return next(e)
    return (
      <Box flexDirection="column">
        {rows.slice(0, Math.max(1, e.props.maxRows)).map(r => (
          <Text dimColor={!r.warn} color={r.warn ? 'warning' : undefined}>
            {r.text}
          </Text>
        ))}
      </Box>
    )
  })
}
