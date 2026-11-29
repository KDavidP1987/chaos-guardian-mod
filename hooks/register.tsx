import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Average, Flag, Lease, Proc, Slot, Snapshot } from '../types'
import {
  addToAverage, asSlot, asSnapshot, bandText, bytes, decideLease, findIdle, findOrphans, findRoot, isSlotEnded,
  keeperAt, keeperCpu, keyOf, loadOf, minutes, nextSnapshot, outsideSessions, parseKeeper, parseMac, parseProtected,
  parseWindows, pct, sessionTree, shortId, sustained, treeOf, withoutNested,
} from './core'
import type { GuardianConfig, KeeperReading, Raw } from './core'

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
  if (base === null || S.record === null || S.slot < 0) return
  await $.fs.write(slotFile(base, S.slot), JSON.stringify(S.record)).catch(() => undefined)
}

async function claim($: Engine, at: number) {
  if (S.record === null) return
  const all = await readSlots($, at)
  const held = new Map(all.map(s => [s.slot, s]))
  let pick = all.find(s => s.sessionId === S.record!.sessionId)?.slot ?? -1
  for (let n = 0; pick < 0 && n < SLOTS; n++) {
    const s = held.get(n)
    // A slot is free when nobody holds it, or its session ended long enough ago that its orphans were handled.
    if (s === undefined || (isSlotEnded(s, at) && at - (s.endedAt ?? s.heartbeatAt) > S.cfg.orphanGraceMs * 3)) pick = n
  }
  if (pick < 0) return
  S.slot = pick
  await writeSlot($)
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
    const start = end !== null && prevAt !== null ? keeperAt(S.keeperHistory, prevAt, KEEPER_MATCH_MS) : null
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
    S.record = { ...S.record, heartbeatAt: at }
    const base = await folder($)
    if (base === null) return
    const onDisk = asSlot(await readJson($, slotFile(base, S.slot)), at)
    if (S.slot < 0 || (onDisk !== null && onDisk.sessionId !== S.record.sessionId)) await claim($, at)
    else await writeSlot($)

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
  } finally {
    S.isBusy = false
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
  ].filter(Boolean).join('\n')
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

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    if (!e.isInteractive) return result
    $root = $.plugin.root
    S.isWindows = (await $.session.machine()).sysname !== 'Darwin'
    const at = await $.clock.now()
    const sessionId = await $.session.id()
    S.record = { v: 1, sessionId, name: baseName(e.cwd), cwd: e.cwd, rootPid: null, rootCreated: null, startedAt: at, heartbeatAt: at, tree: [], load: null }
    for (const name of ['load', 'guardian']) {
      await $.command.register(
        name === 'load'
          ? { name: 'load', description: 'chaos-guardian: CPU and memory of every open Claude Code session' }
          : { name: 'guardian', description: 'chaos-guardian: idle processes in this session and recent closes', argumentHint: '[close <id>]' },
      )
    }
    await claim($, at)
    await discoverRoot($)
    startKeeper($)
    $.clock.after(1_000, () => safeTick($))
    $.clock.every(TICK_MS, () => safeTick($))
    return result
  })

  on('session.end', async ($, e, next) => {
    if (S.record !== null && e.reason !== 'clear') {
      S.record = { ...S.record, endedAt: await $.clock.now() }
      await writeSlot($).catch(() => undefined)
    }
    return next(e)
  })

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
