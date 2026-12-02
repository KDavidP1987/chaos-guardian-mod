import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Average, Claim, Flag, HeavyFile, Lease, PaceNote, PaceSignal, Proc, Slot, Snapshot } from '../types'
import {
  addToAverage, asSlot, asSnapshot, bandText, bytes, decideLease, findIdle, findOrphans, findRoot, isSlotEnded,
  breakdownText, cpuBreakdown, keeperIntervals, LATE_COOLDOWN_MS, lateDecision,
  keeperAt, keeperCpu, keeperMachineCpu, keeperStart, keyOf, loadOf, minutes, nextSnapshot, outsideSessions,
  parseKeeper, parseMac, parseProtected, parseWindows, pct, sessionTree, shortId, sustained, treeOf, withoutNested,
  asBootMs,
} from './core'
import type { GuardianConfig, KeeperReading, Raw } from './core'
import {
  ALLOW_MS, CLAIM_CAP, DEFAULT_HEAVY, dontPoll, FG_DEFAULT_TIMEOUT_MS, FG_MAX_TIMEOUT_MS, FG_SLACK_MS, OFFER_MS, UNKNOWN_CAP_MS, WAIT_LAPSE_MS,
  asHeavyFile, finishedTasks, heavyPhrase, holderText, holders, holds, isGhost, isStandstill, isTaskOver, minutesSince, newDescendants,
  overByAgentEnd, overByStopList, parseCpuNowMac, parseCpuNowWindows, parseHeavyList, precheck, rankOf, refusalText, updateBackground,
  waiters, waits, bypass, bypassNote, defaultSlots, HEADROOM_CPU, LONG_HOLD_MS, MAX_WAIT_MS,
  LIGHT_BG_MAX_MS, lightExpired, lightOverByAgentEnd, lightOverByNotice, lightOverByStopList,
  clipPhrase, holderLoadText, offerable, offerLabel, RETRY_QUIET_MS, waitedBecause, whyOf, workerHint,
  blameHolder, fairShare, otherParts, otherPartsText, smallCount, smallRun, SUBAGENT_WAIT,
} from './pacing'
import type { Bypass, Holder, KeyCheck, LightCall, PaceConfig, SeenFile, Shell, StopTask, WaitWhy } from './pacing'
import { heavyInPackage, heavyInScript, SCRIPT_MAX_BYTES, scriptPaths, scriptRuns } from './scripts'
import type { ScriptKind } from './scripts'
import {
  capCommand, exitCodeOf, isCommitClear, isCommitHigh, isSpawnFailure, keeperCommit, parseMemNowMac, parseMemNowWindows, spawnFailureText, topUsers,
  warnStep, bigText, bigToast, bigToTell, oomKind, oomText, processSizes, asProfile, idleMemBytes, GIB,
} from './memguard'
import type { Big, Profile } from './memguard'
import { cacheOpText, isMissingBrowser, missingBrowserText, playwrightCacheOp } from './sharedcache'
import type { CacheOp } from './sharedcache'
import {
  LOG_NAME, NO_PID_GRACE_MS, OUT_LINES, SCAN_UNITS, clip, exitOf, isClean, isCrash, lineOf, lostNote, mask, nextCopy, parseHeader, parseLog,
  parseLogName, pickCopy, pickOut, pruneNames, pushOut, pushRing, recoveryNote, render, slugOf, tagRuns, tailOf,
} from './crashlog'
import type { Alive, Copy, Header, Unit } from './crashlog'
import {
  CAUTIOUS_MAX, CAUTIOUS_REARM_MS, DIRECT_RUNNERS, STRAY_DELAY_MS, capRefusal, capRetryText, isMemoryStop, lateCallCount, memstopBackoffMs,
  memstopCautiousText, memstopContext, memstopDecision, memstopHighText, memstopObserve, memstopResumeText, stopLabel,
  filetimeOf, stoppedTasks, stopsInHour, strayLine, taskNeedles, workerCap,
} from './resume'
import type { MemStop, Stray } from './resume'

type Engine = EngineInterface

const SLOTS = 40
const TICK_MS = 30_000
const SAMPLE_TIMEOUT_MS = 20_000
const JOURNAL_LINES = 500
const KEEPER_EVERY_SEC = 15
/** 0.7.1: one "sub-agents may run now" note per sub-agent and command within this time. */
const SUB_NOTE_QUIET_MS = 10 * 60_000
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
/** 0.3 (C13 W1): sub-agents of this session that have ended, kept in $.state so a reload still knows them. */
const endedAgentsAtom = atom({ plugin: 'chaos-guardian', key: 'endedAgents' } as const, [])
/** 0.3 (C5): the computer's commit share for the band. */
const commitAtom = atom({ plugin: 'chaos-guardian', key: 'commit' } as const, null)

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
  /** 0.6 (G6): close orphans of ended sessions without the guardian. */
  closeOrphans: true,
  /** 0.6 (G1): one process's size that is told (bytes; 0 = off), and the per-process cap on Windows (MB; 0 = off). */
  processWarnBytes: 8 * 1024 ** 3,
  processCapMB: 16 * 1024,
  /** 0.7 (M1): the computer's size (whoami at start, then every valid snapshot); null until known. */
  profile: null as Profile | null,
  /** 0.7.2 (P3): when the computer started (whoami at start); a heavy file older than this holds nothing live. */
  bootMs: null as number | null,
  /** 0.7.2 (P3): heavy slots already reported as lost in a crash (said once each). */
  lostSlots: new Set<number>(),
  /** 0.7: the size settings as the person set them, resolved against `profile` by `applyProfile`. */
  sizeOpts: { warn: undefined as unknown, cap: undefined as unknown, idle: undefined as unknown },
  warnAuto: true,
  capAuto: true,
  idleAuto: true,
  /** 0.7: whether the per-process cap was resolved from a profile before the keeper started (else the fallback). */
  capFromProfile: false,
  /** 0.6 (G1): pids (or sampled keys) already told as too big, forgotten when they leave. */
  bigTold: new Set<string>(),
  /** 0.7.1: `agent|phrase` → when the parent was last told that sub-agent may run it. */
  subToldAt: new Map<string, number>(),
  oomToldAt: 0,
  capErrLogged: false,
  /** 0.6 (G1): the per-process cap the running keeper reports as set, in MB; 0 without one. */
  capActiveMB: 0,
  /** 0.6.1 (G9): when each Playwright cache note and the missing-browser note were last given. */
  cacheToldAt: {} as Partial<Record<CacheOp, number>>,
  missingBrowserToldAt: 0,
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
  pace: { heavySlots: 2, pacingCpu: 85, backgroundHoldMs: 60 * 60_000, longHoldMs: LONG_HOLD_MS, headroomCpu: HEADROOM_CPU, maxWaitMs: MAX_WAIT_MS } as PaceConfig,
  /** 0.4: heavySlots not set by the person, so it follows the core count (defaultSlots) once a snapshot is read. */
  slotsAuto: true,
  /** 0.4: let programs leave the session's job (0.3 behaviour). Off: Git Bash's children stay counted. */
  allowBreakaway: false,
  heavyList: [] as string[][],
  /** 0.5 (F3a): look inside a script a command runs (setting "Catch heavy work in scripts"). */
  catchScripts: true,
  /** 0.5 (F3b): this session's light Bash/PowerShell calls, running or moved to the background. */
  light: [] as LightCall[],
  lightN: 0,
  /** 0.5 (F3b): the id of the late claim this incarnation made; null when none. */
  lateId: null as string | null,
  /** 0.5.1 (R4): the light calls running when the late claim started; null for an adopted claim (calls unknown). */
  lateCalls: null as string[] | null,
  lateCooldownUntil: 0,
  /** 0.5 (F3a): what each script read held, by absolute path; valid while mtimeMs and size are the same. */
  scriptCache: new Map<string, { mtimeMs: number; size: number; phrase: string | null }>(),
  pkgCache: new Map<string, { mtimeMs: number; size: number; got: { phrase: string } | { bodies: string[] } | null }>(),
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
  /** 0.5 (F2): when each `agent|phrase` was last refused by a full check (module-local: a reload means a full check). */
  recentRefusal: new Map<string, number>(),
  /** Logical processors, from the last snapshot read; 0 until one is read. */
  cores: 0,
  /** 0.5 (F4): phrases this session was already given the worker hint for. */
  hinted: new Set<string>(),
  lastEpisodeAt: 0,
  storageFailed: false,
  bgTick: 0,
  bgCost: null as null | { wallMs: number; at: number },
  /** Heavy files at slots this session moved away from, not yet confirmed empty. */
  pendingClears: new Set<number>(),
  /** A move whose claims are not yet confirmed at the new slot: the session record stays where it was until then. */
  isRecordPending: false,
  // ── memory guard (0.3, C5–C8) ──
  /** Refuse heavy commands at or above this commit share (pacingCommit); warn at commitWarn (≥ pacingCommit). */
  commitLimit: 80,
  commitWarn: 90,
  /** Node heap cap in MB for heavy Node commands; 0 = off. */
  nodeCapMB: 0,
  memCache: null as null | { at: number; pct: number | null; source: 'keeper' | 'measured' | 'unknown' },
  /** The warning fires once per episode; re-armed below commitWarn − 5. */
  warnArmed: true,
  /** A heavy command was refused for commit: free slots are not offered until commit is 5 points under the limit. */
  commitHeld: false,
  lastNoReadingAt: 0,
  lastMemLogged: null as number | null,
  // ── no standstill (0.3, C13) ──
  /** Start a turn in this session when the slot it waited for is offered and it is idle (K2). */
  resumeWhenFree: true,
  offerN: 0,
  /** Offers this incarnation is submitting now; a `sending` offer not in it was left by an older one (Q6). */
  sendingNow: new Set<string>(),
  /** Ghost claims of this session already reported to the person (Q3: an alert, never a release). */
  ghostAlerted: new Set<string>(),
  // ── no stall on resources (0.5.1, R0–R3) ──
  /** Setting "Close stray test workers" (R1); off lists them instead. */
  closeStrayTests: true,
  /** Setting "Resume after a memory stop" (R2). */
  resumeAfterMem: true,
  /** When this session's memory stops happened (the last hour's). */
  memStopTimes: [] as number[],
  /** R0: at most one pending wake per kind. Module state: a reload drops it. */
  /** memwarn (0.5.2): the memory warning for an idle session whose background runs are still going. */
  resume: { memstop: null as MemStop | null, cap: null as null | { phrase: string; k: number }, memwarn: null as null | { text: string } },
  /** 0.5.2: when this session last told Claude about a spawn failure (one note per 2 minutes). */
  spawnToldAt: 0,
  /** R1: stray checks of stopped tasks, due 30 s after the stop. */
  strayRuns: [] as { taskIds: string[]; keys: string[]; due: number; done: boolean; results: Stray[] }[],
  /**
   * R1 (code review r2 #1): background task ids whose claim conversion is still running, and those of them a stop
   * was seen for meanwhile: such a task's own shell is never looked up or kept (it may be gone, and another shell
   * with the same text could be found instead), so nothing is closed for it.
   */
  converting: new Set<string>(),
  stoppedConverting: new Set<string>(),
  /** R1: the command text of each heavy call in flight, by claim id, to find its own shell (memory only, never saved). */
  callCmds: new Map<string, string>(),
  /** R3: phrases already refused once for a missing worker cap. */
  capAsked: new Set<string>(),
  resumeBusy: false,
  /**
   * 0.5.1 (code review r2 #2): when a wake prompt (a free-slot offer or a resource wake) was handed to the engine and
   * its turn has not started yet. No other wake is sent meanwhile; cleared when a main-loop turn starts or the
   * submit is rejected, and spent after WAKE_FLIGHT_MS.
   */
  wakeAt: null as number | null,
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

/**
 * 0.5 (F3a): the heavy phrase inside a script the command runs, as `<phrase> (script)`, or null. Stat, read
 * (≤ 256 KB), stat again: cached only when both stats agree; read once more when they differ, then left alone.
 * A missing or unreadable file is not heavy. No process is started.
 */
async function scriptPhrase($: Engine, command: string, shell: Shell): Promise<{ phrase: string; script: string } | null> {
  const home = ((await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE')) ?? '').replace(/[\\/]+$/, '')
  const runs = scriptRuns(command, shell, home)
  if (runs.length === 0) return null
  const cwd = await $.session.cwd()
  for (const run of runs.slice(0, 4)) {
    for (const path of scriptPaths(run, cwd, home)) {
      if (run.kind === 'pkg') {
        // 0.5.2: `npm run db:mutants` → package.json › scripts › db:mutants, and one level into a script file its
        // text runs (`node scripts/policy-mutants.mjs`), relative to the package's folder.
        const got = await packageFile($, path, run.name ?? '')
        if (got === 'missing') continue
        if (got === null) break
        if ('phrase' in got) return { phrase: clipPhrase(`${got.phrase} (script)`), script: `package.json › ${run.name}` }
        const dir = path.replace(/[\\/]package\.json$/i, '')
        for (const body of got.bodies.slice(0, 4)) {
          for (const inner of scriptRuns(body, 'bash', home).filter(r => r.kind !== 'pkg').slice(0, 4)) {
            for (const p of scriptPaths(inner, dir, home)) {
              const hit = await scriptFile($, p, inner.kind)
              if (hit === 'missing') continue
              if (hit !== null) return { phrase: clipPhrase(`${hit} (script)`), script: `package.json › ${run.name} › ${baseName(p)}` }
              break
            }
          }
        }
        break
      }
      const hit = await scriptFile($, path, run.kind)
      if (hit === 'missing') continue
      if (hit !== null) return { phrase: clipPhrase(`${hit} (script)`), script: baseName(path) }
      break
    }
  }
  return null
}

/** 0.5.2: a package script's heavy phrase or texts, cached by file, size, mtime and script name. */
async function packageFile($: Engine, path: string, name: string): Promise<{ phrase: string } | { bodies: string[] } | null | 'missing'> {
  const a = await $.fs.stat(path).catch(() => null)
  if (a === null || a.kind !== 'file') return 'missing'
  const key = `${path}#${name}`
  const cached = S.pkgCache.get(key)
  if (cached && cached.mtimeMs === a.mtimeMs && cached.size === a.size) return cached.got
  const text = await $.fs.read(path, { length: SCRIPT_MAX_BYTES }).then(String, () => null)
  if (text === null) return null
  const got = heavyInPackage(text, name, S.heavyList)
  if (S.pkgCache.size > 200) S.pkgCache.clear()
  S.pkgCache.set(key, { mtimeMs: a.mtimeMs, size: a.size, got })
  return got
}

async function scriptFile($: Engine, path: string, kind: ScriptKind): Promise<string | null | 'missing'> {
  if (kind === 'pkg') return null
  const stat = async () => $.fs.stat(path).catch(() => null)
  let a = await stat()
  if (a === null || a.kind !== 'file') return 'missing'
  const cached = S.scriptCache.get(path)
  if (cached && cached.mtimeMs === a.mtimeMs && cached.size === a.size) return cached.phrase
  for (let attempt = 0; attempt < 2; attempt++) {
    const text = await $.fs.read(path, { length: SCRIPT_MAX_BYTES }).then(String, () => null)
    if (text === null) return null
    const b = await stat()
    if (b === null) return null
    if (b.mtimeMs === a.mtimeMs && b.size === a.size) {
      const phrase = heavyInScript(kind, text, S.heavyList)
      if (S.scriptCache.size > 200) S.scriptCache.clear()
      S.scriptCache.set(path, { mtimeMs: a.mtimeMs, size: a.size, phrase })
      return phrase
    }
    a = b
  }
  return null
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
  // 0.7 (M1, p2 #1/#3): the computer's size before the keeper starts, so its cap follows the RAM.
  if (got !== null) applyProfile(asProfile(got.raw.cores, got.raw.memTotal))
  if (got !== null) S.bootMs = asBootMs(got.raw.bootMs, await $.clock.now()) ?? S.bootMs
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
      // 0.6 (G1): the per-process cap and the warning size, in MB (0 = off).
      const warnMB = String(Math.round(S.processWarnBytes / 1024 ** 2))
      // 0.7.2 (P2): the crash log's files, flushed to disk by the keeper once a second.
      const flushPaths = C.on && C.path !== '' ? [C.path, C.pathB, C.outPath, C.outPathB].map(p => p.replace(/\//g, '\\')).join('|') : ''
      const child = $.process.spawn({ argv: [...argv('keeper-windows.ps1'), String(root.pid), root.created, String(KEEPER_EVERY_SEC), S.allowBreakaway ? '1' : '0', String(S.processCapMB), warnMB, flushPaths] })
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
          // The cap the job really has (Codex r3 #3): 0 when the keeper could not set it.
          S.capActiveMB = got.capErr ? 0 : (got.cap ?? 0)
          if (got.capErr && !S.capErrLogged) {
            S.capErrLogged = true
            logLine($, `MEM per-process cap: ${got.capErr}`)
          }
          const bigs = (got.big ?? []).filter(b => b.pid !== S.root?.pid)
          void bigCheck($, bigs.map(b => ({ key: String(b.pid), pid: b.pid, bytes: b.commit })), new Set(got.pids.map(String))).catch(() => undefined)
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

/** 0.6 (G1): the per-process cap in force now, in MB: only what a running keeper reports it set (Codex r3 #3). */
const capNow = () => (S.isWindows && S.keeperState === 'running' ? S.capActiveMB : 0)

/**
 * 0.6 (G1): one process of this session too big. Each is told once while it lives: a toast for the person and a note
 * for this session's Claude naming it and the run it belongs to; an idle session with that run in the background is
 * woken (the memory-warning wake). `live` is every key still present, so a process that left can be told again.
 */
async function bigCheck($: Engine, bigs: Big[], live: Set<string>) {
  const step = bigToTell(bigs, live, S.bigTold, S.processWarnBytes)
  S.bigTold = step.told
  if (step.tell.length === 0) return
  const at = await $.clock.now()
  const procs = (await procTable($, at).catch(() => null)) ?? []
  for (const b of step.tell.slice(0, 2)) {
    const p = procs.find(x => x.pid === b.pid)
    const name = p?.name ?? null
    // The run it belongs to: a heavy claim whose recorded processes include it.
    const owner = S.mine.find(c => c.kind !== 'wait' && [...(c.keys ?? []), ...(c.taskKeys ?? [])].some(k => k.startsWith(`${b.pid}@`)))
    const what = owner ? `${owner.kind === 'bg' ? 'the background run' : 'the run'} \`${owner.phrase}\`` : null
    logLine($, `MEM big ${name ?? '?'} pid ${b.pid} ${Math.round(b.bytes / 1024 ** 2)} MB${owner ? ` (${owner.phrase})` : ''}`)
    if (S.isInteractive) $.ui.toast(bigToast(b, name))
    if (!S.tellClaude) continue
    const text = bigText(b, name, what, capNow(), S.isWindows)
    if (owner?.kind === 'bg' && S.resumeWhenFree && S.isInteractive && S.record?.busy === false) {
      S.resume.memwarn = { text: S.resume.memwarn ? `${S.resume.memwarn.text}\n\n${text}` : text }
      continue
    }
    await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } }).catch(() => undefined)
  }
}

/** The keeper's reading when fresh, else null. */
const freshKeeper = (at: number) => (S.keeper !== null && at - S.keeper.gotAt <= KEEPER_STALE_MS ? S.keeper.reading : null)

async function readSnapshot($: Engine, at: number): Promise<Snapshot | null> {
  const base = await folder($)
  const snap = base === null ? null : asSnapshot(await readJson($, `${base}/snapshot.json`), at)
  // 0.4: with Heavy commands at once unset, the slots follow the computer (0.7: its cores and RAM).
  // Code r1 #3: a snapshot with an unusable core count never replaces a good one.
  if (snap !== null && Number.isInteger(snap.cores) && snap.cores >= 1) S.cores = snap.cores
  if (snap !== null) applyProfile(asProfile(snap.cores, snap.memTotal))
  if (snap !== null && S.slotsAuto && S.profile === null) S.pace = { ...S.pace, heavySlots: defaultSlots(snap.cores) }
  return snap
}

/**
 * 0.7 (M1-M4, p2 #1-#3): resolves the automatic values against a new valid profile. A null profile never replaces a
 * good one. Slots, the warning size and the idle flag follow every valid profile; fixed settings never change; the
 * per-process cap is resolved only until the keeper has started (it is a job limit fixed at keeper start).
 */
function applyProfile(p: Profile | null) {
  if (p === null) return
  S.profile = p
  if (S.cores === 0) S.cores = p.cores
  if (S.slotsAuto) S.pace = { ...S.pace, heavySlots: defaultSlots(p.cores, p.ramBytes) }
  const sizes = processSizes(S.sizeOpts.warn, S.sizeOpts.cap, p.ramBytes)
  S.processWarnBytes = sizes.warnBytes
  if (S.keeperState === 'off') {
    S.processCapMB = sizes.capMB
    S.capFromProfile = true
  }
  S.cfg = { ...S.cfg, idleMemBytes: idleMemBytes(S.sizeOpts.idle, p.ramBytes).bytes }
}

/** 0.7 (M5): one line on the computer's size and what follows from it, for `/load` and `/pace`. */
function profileLine(): string {
  const p = S.profile
  const gb = (bytes: number) => `${Math.round(bytes / GIB)} GB`
  // Code r1 #1: with no profile an automatic value is the fixed fallback, and says so.
  const how = (auto: boolean) => (!auto ? 'setting' : p === null ? 'default until the size is read' : 'automatic')
  const machine = p === null ? 'This computer: size not read yet' : `This computer: ${p.cores} threads, ${gb(p.ramBytes)} RAM`
  const slots = `${S.pace.heavySlots} heavy at once (${how(S.slotsAuto)})`
  // Code r1 #2: 0 is only ever a setting.
  const warn = S.processWarnBytes > 0 ? `big-process warning ${gb(S.processWarnBytes)} (${how(S.warnAuto)})` : 'big-process warning off (setting)'
  // The cap is fixed at keeper start: automatic only if the size was known by then.
  const capHow = S.capAuto && !S.capFromProfile ? 'default: the size was not read before the session started' : how(S.capAuto)
  const cap = !S.isWindows ? '' : S.processCapMB > 0 ? `, cap ${Math.round(S.processCapMB / 1024)} GB (${capHow})` : ', cap off (setting)'
  const idle = `idle flag ${Math.round(S.cfg.idleMemBytes / 1024 ** 2)} MB (${how(S.idleAuto)})`
  return `${machine} → ${slots}, ${warn}${cap}, ${idle}`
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
  // 0.6 (G6): orphans of ended sessions are closed by default (closeOrphans); idle flags stay with the guardian.
  if (S.guardian || S.closeOrphans) {
    const o = findOrphans(snap, slots, got.raw.claude, S.cfg, at)
    snap.orphans = o.orphans
    due = o.due
  } else {
    snap.orphans = {}
  }
  if (S.guardian) {
    for (const s of slots) {
      if (isSlotEnded(s, at) || s.rootPid === null || s.rootCreated === null) continue
      const root = snap.procs.find(p => p.pid === s.rootPid && p.created === s.rootCreated)
      if (!root) continue
      const flags = findIdle(treeOf(snap.procs, root), root, got.raw.claude, S.cfg, at)
      if (flags.length > 0) snap.flags[s.sessionId] = flags
    }
  }
  const sus = sustained(snap.history, at, S.intervalMs, S.cfg)
  if (sus.cpu || sus.mem) {
    snap.alert = { since: prev?.alert?.since ?? at, cpu: sus.cpu, mem: sus.mem }
    if (!prev?.alert) {
      const what = [sus.cpu ? 'CPU' : '', sus.mem ? 'memory' : ''].filter(Boolean).join(' and ')
      // 0.5 (F1): name the top programs outside the Claude sessions (the full breakdown is in /load).
      const top = sus.cpu ? (cpuBreakdown(snap, slots, at)?.outside ?? []).map(o => `${o.name} ${pct(o.pct)}`).join(', ') : ''
      $.ui.toast(`chaos-guardian: computer ${what} has stayed at ${S.cfg.threshold}% or more for ${minutes(S.cfg.sustainedMs)}${top ? ` · outside Claude: ${top}` : ''} · /load`)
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
    // 0.6 (G1): without a running keeper (macOS, or the keeper off), one too-big process is found here, at each
    // sample, from its resident size.
    if (!(S.isWindows && S.keeperState === 'running')) {
      const kids = tree.filter(p => p.pid !== S.root?.pid)
      void bigCheck($, kids.map(p => ({ key: keyOf(p), pid: p.pid, bytes: p.mem })), new Set(kids.map(keyOf))).catch(() => undefined)
    }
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
    // 0.3 (C5, C7): the commit reading for the band and the crash log, and the early warning.
    await commitWarning($, at).catch(() => undefined)
    // 0.5.1 (R1, R0): left-over test workers of stopped tasks, then any pending wake of an idle session.
    await strayStep($, at).catch(() => undefined)
    await resumeStep($).catch(() => undefined)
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
    // 0.7.2 (P3): written before the computer last started, so every process it names is gone: it holds nothing.
    // Unreadable as well (a power cut zeroed it): said once, so a reset slot is never a mystery.
    if (S.bootMs !== null && en.mtimeMs < S.bootMs) {
      if (parsed === null && !S.lostSlots.has(n)) {
        S.lostSlots.add(n)
        logLine($, `LOST heavy slot ${n}`)
        await note($, `heavy slot ${n}: its file was lost in a crash (before the computer last started); it counts as free`, at, 10 * 60_000)
      }
      continue
    }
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
    out.push({ slot: n, file, mtimeMs: en.mtimeMs, isOwnerLive: owner !== undefined && !isSlotEnded(owner, at), project: owner?.name ?? '', ownerIdleSince: idleSince(owner) })
  }
  if (S.record && S.slot >= 0) out.push(mineAsSeen())
  return out
}

/** The main loop entered or left a turn (0.3, C13 K1): recorded and written at once, not at the next tick. */
async function setBusy($: Engine, busy: boolean) {
  if (busy) S.wakeAt = null
  if (S.record === null || S.record.busy === busy) return
  S.record = { ...S.record, busy, busyAt: await $.clock.now() }
  await writeSlot($).catch(() => undefined)
}

/** Since when a session's main loop has been idle (0.3, C13 K1); null while busy or unknown (older records). */
const idleSince = (s: Slot | undefined | null): number | null =>
  s !== undefined && s !== null && s.busy === false ? (typeof s.busyAt === 'number' ? s.busyAt : s.heartbeatAt) : null

const mineAsSeen = (): SeenFile => ({
  slot: S.slot, file: { v: 1, sessionId: S.record!.sessionId, gen: Math.max(1, S.heavyGen), claims: S.mine }, mtimeMs: 0, isOwnerLive: true, project: project(),
  ownerIdleSince: idleSince(S.record),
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
  // 0.7.2 (P3): a file from before the computer last started holds nothing live.
  if (S.bootMs !== null && entry !== undefined && entry.mtimeMs < S.bootMs) return true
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
  id: `${S.inc}-${++S.claimN}`, inc: S.inc, agent, phrase: clipPhrase(phrase), project: project(), claimAt: at, kind, deadline,
})

/**
 * Records (or renews) the caller's place in line with why it waits (0.5, B1). A renewed refusal clears any earlier
 * offer, so the ticket can be offered again (0.5 r1 #2: it used to stay reserved and lapse unoffered).
 */
function addWait(phrase: string, agent: string | null, at: number, why: WaitWhy, whyPct?: number) {
  const reason = { why, ...(whyPct !== undefined && Number.isFinite(whyPct) ? { whyPct: Math.min(100, Math.max(0, Math.round(whyPct))) } : {}) }
  const w = S.mine.find(c => c.kind === 'wait' && c.agent === agent)
  if (w) {
    S.mine = S.mine.map(c => {
      if (c !== w) return c
      const { offer: _o, offerId: _i, offerAt: _a, whyPct: _p, ...rest } = c
      return { ...rest, phrase: clipPhrase(phrase), deadline: at + WAIT_LAPSE_MS, notifiedAt: null, ...reason }
    })
  } else if (S.mine.length < CLAIM_CAP) {
    // At the cap the caller is still refused, only without a place in line (code review r2 #2).
    S.mine = [...S.mine, { ...newClaim('wait', phrase, agent, at, at + WAIT_LAPSE_MS), since: at, notifiedAt: null, ...reason }]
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

/**
 * The computer's commit share now (0.3, C5, R11): the keeper's counters when fresh by their own time, else one
 * mem-now script reading; cached 15 s. Null when neither can be had (the gate then lets the command run, C6).
 */
async function memNow($: Engine, at: number, maxAgeMs = 15_000): Promise<number | null> {
  if (S.memCache !== null && at - S.memCache.at <= maxAgeMs && S.memCache.at <= at) return S.memCache.pct
  let pct: number | null = null
  let source: 'keeper' | 'measured' | 'unknown' = 'unknown'
  if (S.isWindows && S.keeperState === 'running') {
    pct = keeperCommit(S.keeper?.reading ?? null, at)
    if (pct !== null) source = 'keeper'
  }
  // One script run per refresh; a failed one is cached like a good one (code review r1 #3).
  if (pct === null) {
    try {
      const r = await $.process.run(argv(S.isWindows ? 'mem-now-windows.ps1' : 'mem-now-macos.sh'), { timeoutMs: 10_000 })
      pct = r.exitCode === 0 ? (S.isWindows ? parseMemNowWindows(r.stdout) : parseMemNowMac(r.stdout, S.commitLimit)) : null
      if (pct !== null) source = 'measured'
    } catch {
      pct = null
    }
  }
  S.memCache = { at, pct, source }
  await update($, commitAtom, () => (pct === null ? null : { pct, approx: !S.isWindows }))
  return pct
}

/**
 * The early warning (0.3, C7), once per episode: a toast to the person and one note to this session's own Claude
 * (tellClaude), naming the biggest memory users. Never closes anything.
 */
async function commitWarning($: Engine, at: number) {
  // Interactive sessions only: a headless one has no person to warn (code review r1 #4).
  if (!S.isInteractive) return
  // The keeper's counters cost nothing; without it a script reading is taken at most every 2 minutes here.
  const isKeeper = S.isWindows && S.keeperState === 'running'
  const pct = await memNow($, at, isKeeper ? 15_000 : 2 * 60_000)
  // A MEM line when commit moved 5 points since the last one (C1).
  if (pct !== null && (S.lastMemLogged === null || Math.abs(pct - S.lastMemLogged) >= 5)) {
    S.lastMemLogged = pct
    logLine($, `MEM commit ${Math.round(pct)}%`)
  }
  const step = warnStep(S.warnArmed, pct, S.commitWarn)
  S.warnArmed = step.armed
  if (!step.warn || pct === null) return
  logLine($, `MEM commit ${Math.round(pct)}% (warning at ${S.commitWarn}%)`)
  const procs = (await procTable($, at).catch(() => null)) ?? []
  const mineKeys = new Set(S.record?.tree ?? [])
  // 0.5.2: each big process with the session that owns it, so a session can tell whether the pressure is its own.
  const slots = await readSlots($, at).catch(() => [])
  const owners = new Map<string, string>()
  for (const s of slots) for (const k of s.tree ?? []) owners.set(k, s.sessionId === S.record?.sessionId ? 'this session' : (s.name || 'another session'))
  const names = topUsers(procs, 3, p => owners.get(keyOf(p)) ?? null, p => `${p.name} ${bytes(p.mem)}`)
  $.ui.toast(`chaos-guardian: memory is ${Math.round(pct)}% committed (RAM + page file). New heavy commands are held${names ? `; biggest users: ${names}` : ''}.`)
  await note($, `⚠ memory ${Math.round(pct)}% committed · heavy commands held`, at, 10 * 60_000)
  if (!S.tellClaude) return
  const own = topUsers(procs.filter(p => mineKeys.has(keyOf(p))), 3, () => null, p => `${p.name} (pid ${p.pid}) ${bytes(p.mem)}`)
  const ownText = own !== '' ? ` This session's biggest processes: ${own}; /guardian lists their close handles, but ask the user before closing any.` : ''
  const allText = names !== '' ? ` Biggest users on the computer: ${names}.` : ''
  // 0.5.2: this session's background runs, which keep growing while it is idle (12-01: two mutation runs).
  const bgRuns = [...S.mine.filter(c => c.kind === 'bg').map(c => c.phrase), ...S.light.filter(l => l.taskId != null).map(() => 'a background command')]
  const bgText = bgRuns.length > 0 ? ` This session has background runs still going (${[...new Set(bgRuns)].join(', ')}): check them now and stop (TaskStop) any you do not need this minute; rerun later with fewer workers.` : ''
  const text = `chaos-guardian: the computer's memory is ${Math.round(pct)}% committed (RAM + page file; warning at ${S.commitWarn}%). Do not start heavy commands (tests, builds, installs) until it falls; prefer light work, and finish or stop background runs you no longer need.${allText}${bgText}${ownText}`
  // An idle session would read the note only at its next turn: with background runs going, it is woken instead.
  if (bgRuns.length > 0 && S.resumeWhenFree && S.isInteractive && S.record?.busy === false) {
    S.resume.memwarn = { text }
    return
  }
  await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } }).catch(() => undefined)
}

/**
 * 0.5.2: a command that could not start a process (exit 66 or a no-memory status, nothing printed) gets one note,
 * at most every 2 minutes, so Claude stops instead of retrying in another shell (12-01). Windows only; never
 * changes the result.
 */
async function spawnFailureNote($: Engine, ran: { deny?: unknown; text?: unknown }, isBash: boolean) {
  if (!S.isWindows || !S.tellClaude || ran.deny !== undefined || typeof ran.text !== 'string' || !isSpawnFailure(ran.text)) return
  const at = await $.clock.now()
  if (at - S.spawnToldAt < 2 * 60_000) return
  S.spawnToldAt = at
  const pct = await memNow($, at, 15_000).catch(() => null)
  logLine($, `MEM spawn failure exit ${exitCodeOf(ran.text)}${pct === null ? '' : ` at commit ${Math.round(pct)}%`}`)
  await $.session
    .append({ message: { type: 'user', content: [{ type: 'text', text: spawnFailureText(exitCodeOf(ran.text), pct, S.commitLimit, isBash) }] } })
    .catch(() => undefined)
}

/**
 * 0.6 (G1): a command whose output shows a process running out of memory gets one note, at most every 2 minutes, so
 * Claude does not rerun it unchanged. Never changes the result.
 */
/** A command that ran and failed: an error result, or an `Exit code` line other than 0. */
const ranFailed = (ran: { deny?: unknown; text?: unknown; isError?: unknown }): ran is { text: string } =>
  ran.deny === undefined && typeof ran.text === 'string' && (ran.isError === true || /^Exit code (?!0\b)-?\d+/m.test(ran.text))

/** 0.6.1 (G9): the note before a Playwright install/uninstall; once per kind of change every 10 minutes. */
async function cacheOpNote($: Engine, command: string, shell: Shell) {
  if (!S.tellClaude) return
  const op = playwrightCacheOp(command, shell)
  if (op === null) return
  const at = await $.clock.now()
  if (at - (S.cacheToldAt[op] ?? 0) < 10 * 60_000) return
  S.cacheToldAt = { ...S.cacheToldAt, [op]: at }
  logLine($, `NOTE playwright ${op}`)
  await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: cacheOpText(op) }] } }).catch(() => undefined)
}

/** 0.6.1 (G9): a run that failed for a browser missing from Playwright's cache; at most every 10 minutes. */
async function missingBrowserNote($: Engine, ran: { deny?: unknown; text?: unknown; isError?: unknown }) {
  if (!S.tellClaude || !ranFailed(ran) || !isMissingBrowser(ran.text.slice(-200_000))) return
  const at = await $.clock.now()
  if (at - S.missingBrowserToldAt < 10 * 60_000) return
  S.missingBrowserToldAt = at
  logLine($, 'NOTE playwright browser missing')
  await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: missingBrowserText }] } }).catch(() => undefined)
}

async function oomNote($: Engine, ran: { deny?: unknown; text?: unknown; isError?: unknown }) {
  // Only a failed command: a grep through old logs that prints these words is not one.
  if (!S.tellClaude || !ranFailed(ran)) return
  const kind = oomKind(ran.text.slice(-200_000))
  if (kind === null) return
  const at = await $.clock.now()
  if (at - S.oomToldAt < 2 * 60_000) return
  S.oomToldAt = at
  logLine($, `MEM out of memory (${kind})`)
  await $.session
    .append({ message: { type: 'user', content: [{ type: 'text', text: oomText(kind, capNow(), S.isWindows) }] } })
    .catch(() => undefined)
}

/** The refusal the model reads; a repeat for the same agent within 2 minutes is one short line (D8). */
async function refuse($: Engine, phrase: string, agent: string | null, reason: string, at: number, detail?: string, smallGoes = true): Promise<{ deny: string }> {
  const key = agent ?? 'main'
  const last = S.lastRefusal.get(key) ?? 0
  S.lastRefusal.set(key, at)
  S.recentRefusal.set(`${key}|${phrase}`, at)
  logLine($, `PACE refused ${phrase}${agent ? ` [agent ${agent.slice(0, 8)}]` : ''}: ${reason}`)
  if (at - S.lastEpisodeAt > 10 * 60_000) $.ui.toast(`chaos-guardian paced ${phrase}: ${reason}`)
  S.lastEpisodeAt = at
  await note($, `⏸ paced: ${phrase} waits (${reason}) · /pace`, at, 5 * 60_000)
  // Only the main loop is woken (K2); a sub-agent's refusal does not promise it.
  const resumes = S.resumeWhenFree && S.isInteractive && agent === null
  // 0.5 (F1): who uses the CPU, in the text Claude reads only (not the toast, band or log).
  const more = detail ? ` ${detail}` : ''
  // 0.6 (G4): a sub-agent is never told the slot is free (its parent is): it must return instead of polling.
  const sub = agent !== null ? ` ${SUBAGENT_WAIT}` : ''
  if (at - last < 2 * 60_000) return { deny: `chaos-guardian pacing: ${phrase} still waits (${reason}).${more} ${dontPoll(resumes)}${sub}` }
  return { deny: `${refusalText(phrase, reason, S.pace.heavySlots, resumes, S.pace.maxWaitMs, smallGoes)}${more}${sub}` }
}

type Admission = { id: string; note?: string } | { deny: string }

/** Decides one heavy call (P2, D5, D7): precheck → claim → confirm and rank → CPU. Runs in the session's queue. */
function admit($: Engine, phrase: string, agent: string | null, timeoutMs: number, small = false): Promise<Admission> {
  return enqueue(async () => {
    let at = await $.clock.now()
    if (at < S.readyAt) {
      await $.clock.sleep(S.readyAt - at)
      at = await $.clock.now()
    }
    if (S.record === null) return { id: '' }
    // 0.5 (F2): the same command from the same caller, refused under 2 min ago and not offered since, is refused
    // again before any read or renewal. /pace allow, an offer (persisted on the ticket) and the wait cap always get
    // the full check; a different phrase does too. 0.7.1 (user report 12-02): a small run is never refused this way: it
    // is the form the refusal itself offers, and only memory may hold it (checked below).
    if (S.allowUntil < at && !small) {
      const key = `${agent ?? 'main'}|${phrase}`
      const last = S.recentRefusal.get(key)
      // The ticket must still be this phrase's: one ticket per caller, and a later refusal replaces its phrase.
      const w = S.mine.find(c => c.kind === 'wait' && c.agent === agent && c.phrase === phrase)
      if (last !== undefined && at - last < RETRY_QUIET_MS && w !== undefined && w.offerAt == null && w.notifiedAt == null
        && at - (w.since ?? w.claimAt) < (S.pace.maxWaitMs ?? Infinity)) {
        logLine($, `PACE refused-repeat ${phrase}${agent ? ` [agent ${agent.slice(0, 8)}]` : ''}`)
        const resumes = S.resumeWhenFree && S.isInteractive && agent === null
        return { deny: `chaos-guardian pacing: ${phrase} still waits (refused ${Math.max(1, Math.round((at - last) / 1000))} s ago; no new check is made within 2 minutes). ${dontPoll(resumes)}${agent !== null ? ` ${SUBAGENT_WAIT}` : ''}` }
      }
    }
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
    // 0.6 (G3): a small run (a few named test files with ≤ 2 workers, eslint on a few files) takes a weight-0 claim:
    // no slot, no CPU limit. Only memory at the pacing limit holds it (with a wait ticket, like any memory refusal),
    // and at most `heavySlots` small runs go at once on the computer; past that it is admitted like any heavy run.
    if (small && S.allowUntil < at) {
      const commit = await memNow($, at)
      if (isCommitHigh(commit, S.commitLimit)) {
        addWait(phrase, agent, at, 'mem', commit!)
        S.commitHeld = true
        await save($)
        return refuse($, phrase, agent, `The computer's memory is ${Math.round(commit!)}% committed (pacing limit ${S.commitLimit}%; RAM + page file). Small runs wait too until it falls`, at, undefined, false)
      }
      const os0 = osName()
      const seen = async (t: number) => holders(await seenFiles($, t), me, t, S.pace, await keyCheck($, t), os0)
      const before = await seen(at)
      if (!before.some(h => h.claim === null) && smallCount(before) < S.pace.heavySlots) {
        const c: Claim = { ...newClaim('fg', phrase, agent, at, deadline(at)), small: true }
        S.mine = [...S.mine, c]
        if (!(await save($))) {
          S.mine = S.mine.filter(x => x.id !== c.id)
          return refuse($, phrase, agent, 'pacing could not record its claim (storage); the user can type /pace off', at)
        }
        // Two sessions may have counted at the same moment: the oldest `heavySlots` small claims keep theirs.
        const at2 = await $.clock.now()
        const smalls = (await seen(at2)).filter(h => h.claim?.small === true && h.claim.kind !== 'wait')
          .sort((a, b) => a.claim!.claimAt - b.claim!.claimAt || a.sessionId.localeCompare(b.sessionId) || a.claim!.id.localeCompare(b.claim!.id))
        // A claim missing from the re-read (a read or merge failure) is never confirmed (Codex r3 #2).
        const place = smalls.findIndex(h => h.mine && h.claim!.id === c.id)
        if (place >= 0 && place < S.pace.heavySlots) {
          if (dropWait(agent)) await save($)
          S.lastRefusal.delete(agent ?? 'main')
          S.recentRefusal.delete(`${agent ?? 'main'}|${phrase}`)
          logLine($, `PACE small ${phrase}${agent ? ` [agent ${agent.slice(0, 8)}]` : ''}`)
          return { id: c.id }
        }
        S.mine = S.mine.filter(x => x.id !== c.id)
        await save($)
      }
      logLine($, `PACE small-full ${phrase}`)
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
    // 0.4: when the slots (or the CPU limit) would refuse, spare CPU or a long enough wait lets the command run.
    const waitedSince = () => {
      const w = S.mine.find(x => x.kind === 'wait' && x.agent === agent)
      return w ? (w.since ?? w.claimAt) : null
    }
    // 0.5.2: `hs` gives this session's slot-taking holds (its fair share); without it only the wait cap applies.
    const tryBypass = async (t: number, hs?: readonly Holder[]): Promise<Bypass> =>
      bypass((await cpuNow($, t)).cpu, await memNow($, t), waitedSince(), t, {
        headroomCpu: S.pace.headroomCpu ?? 0, maxWaitMs: S.pace.maxWaitMs ?? Infinity, commitLimit: S.commitLimit, commitWarn: S.commitWarn,
      }, { held: hs === undefined ? Infinity : hs.filter(h => h.mine && h.claim?.kind !== 'wait').reduce((s, h) => s + h.weight, 0), fair: fairShare(S.pace.heavySlots) })
    let by: Bypass = null
    const waitedFrom = waitedSince()
    const pre = precheck(await seenFiles($, at), me, agent, at, S.pace, check, os, phrase)
    // An unreadable heavy file holds every slot (L2) and is never bypassed: the cross-session state is not known
    // (Codex code r2). It lapses on its own (15 min with a live owner), so this cannot stall for ever.
    const isUnreadable = (hs: readonly { claim: unknown }[]) => hs.some(h => h.claim === null)
    if (!pre.ok && !isUnreadable(pre.holders)) by = await tryBypass(at, pre.holders)
    if (!pre.ok && by === null) {
      addWait(phrase, agent, at, pre.why)
      await save($)
      const blamed = blameHolder(pre.holders, agent)
      const first = pre.why === 'queue'
        ? `${pre.ahead} earlier request${pre.ahead > 1 ? 's are' : ' is'} waiting for the heavy slot`
        : blamed !== null ? holderText(blamed, at) : 'the heavy slots are full'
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
    if (isUnreadable(hs)) by = null
    // A headroom pass is re-checked here too (Codex code r3): CPU may have risen since the precheck. Only the wait
    // cap, once reached, is kept.
    if (by !== 'cap' && !isUnreadable(hs) && rankOf(hs, me, c.id) >= S.pace.heavySlots) by = await tryBypass(at2, hs.filter(h => h.claim?.id !== c.id))
    if (by === null && rankOf(hs, me, c.id) >= S.pace.heavySlots) {
      S.mine = S.mine.filter(x => x.id !== c.id)
      addWait(phrase, agent, at2, 'slot')
      await save($)
      const rest = hs.filter(h => h.claim?.id !== c.id).sort((a, b) => (a.claim?.claimAt ?? 0) - (b.claim?.claimAt ?? 0))
      const other = rest.find(h => h.weight > 0) ?? rest[0]
      const why = other ? holderText(other, at2) : 'another heavy command started at the same moment'
      return refuse($, phrase, agent, why.charAt(0).toUpperCase() + why.slice(1), at2)
    }
    const cpu = await cpuNow($, at2)
    // The CPU limit holds too, except for a command that has waited its full time (the wait cap).
    if (by !== 'cap' && cpu.cpu !== null && cpu.cpu >= S.pace.pacingCpu && (await tryBypass(at2)) === 'cap') by = 'cap'
    if (by !== 'cap' && cpu.cpu !== null && cpu.cpu >= S.pace.pacingCpu) {
      S.mine = S.mine.filter(x => x.id !== c.id)
      addWait(phrase, agent, at2, 'cpu', cpu.cpu)
      await save($)
      const bd = cpuBreakdown(await readSnapshot($, at2), await readSlots($, at2), at2, S.record?.sessionId)
      return refuse($, phrase, agent, `The computer's CPU is at ${Math.round(cpu.cpu)}% (pacing limit ${S.pace.pacingCpu}%)`, at2, bd ? breakdownText(bd, at2) : undefined)
    }
    // 0.3 (C6): commit memory. A missing reading lets the command run (missing data is not a broken state).
    const commit = await memNow($, at2)
    if (commit === null && at2 - S.lastNoReadingAt > 10 * 60_000) {
      S.lastNoReadingAt = at2
      logLine($, 'PACE no-commit-reading')
    }
    // After the wait cap, memory stops it only at the warning line (C7), where a crash is near. A waiter that met
    // no other limit reaches the cap here (Codex code r1: free slot, CPU under the limit, commit 80–89 %).
    if (by !== 'cap' && isCommitHigh(commit, S.commitLimit) && (await tryBypass(at2)) === 'cap') by = 'cap'
    const memLimit = by === 'cap' ? S.commitWarn : S.commitLimit
    if (isCommitHigh(commit, memLimit)) {
      S.mine = S.mine.filter(x => x.id !== c.id)
      addWait(phrase, agent, at2, 'mem', commit!)
      S.commitHeld = true
      await save($)
      return refuse($, phrase, agent, `The computer's memory is ${Math.round(commit!)}% committed (pacing limit ${memLimit}%; RAM + page file). Smaller runs wait too until it falls; when it runs, use fewer workers`, at2, undefined, false)
    }
    if (dropWait(agent)) await save($)
    S.lastRefusal.delete(agent ?? 'main')
    S.recentRefusal.delete(`${agent ?? 'main'}|${phrase}`)
    if (by !== null) {
      const text = bypassNote(phrase, by, cpu.cpu, waitedFrom === null ? 0 : at2 - waitedFrom)
      logLine($, `PACE ${by} ${phrase}${agent ? ` [agent ${agent.slice(0, 8)}]` : ''}`)
      await note($, by === 'cap' ? `▶ ${phrase} runs after its ${Math.round((S.pace.maxWaitMs ?? 0) / 60_000)} min wait` : `▶ ${phrase} runs on spare CPU`, at2, 5 * 60_000)
      return { id: c.id, note: text }
    }
    return { id: c.id }
  })
}

/** Reads the process table for background checks: a fresh shared snapshot (< 60 s), else one cheap listing. */
async function procTable($: Engine, at: number, notBefore = 0): Promise<Proc[] | null> {
  const snap = await readSnapshot($, at)
  // 0.5.1: a snapshot taken before the call started cannot hold its processes (a converted claim kept no keys).
  if (snap !== null && at - snap.at < 60_000 && snap.at >= notBefore) return snap.procs
  const t0 = await $.clock.now()
  const got = await runSampler($, S.isWindows ? 'procs-windows.ps1' : 'macos.sh')
  S.bgCost = { wallMs: (await $.clock.now()) - t0, at }
  return got?.raw.procs ?? null
}

/** This session's sub-agents that have ended (0.3, C13 W1), from $.state so a reload still knows them. */
async function endedAgents($: Engine): Promise<Set<string>> {
  return new Set(((await read($, endedAgentsAtom)) as { id: string; at: number }[]).map(a => a.id))
}

/**
 * A sub-agent's loop ended (0.3, C13 V1, W1): remembered in $.state, and its background claims that end with it
 * (`endsWithAgent`) are released. Runs in the pacing queue, as conversion does, so either order ends with no claim.
 */
function agentEnded($: Engine, agentId: string) {
  void enqueue(async () => {
    const at = await $.clock.now()
    await update($, endedAgentsAtom, (all: { id: string; at: number }[]) =>
      [...all.filter(a => a.id !== agentId && at - a.at < 24 * 60 * 60_000), { id: agentId, at }].slice(-200))
    const over = overByAgentEnd(S.mine, new Set([agentId]))
    if (over.length === 0) return
    S.mine = S.mine.filter(c => !over.includes(c.id))
    await save($)
  }).catch(() => undefined)
}

/**
 * 0.5 (F3b): a light call is tracked while it runs, and after it while its background task may run, so a session
 * whose light command turns heavy can be noticed by its CPU. Tracking never changes the call.
 */
async function lightCall<T>($: Engine, e: { agentId?: unknown }, logged: (sent: any) => Promise<T>): Promise<T> {
  const id = `${S.inc}-L${++S.lightN}`
  const agent = typeof e.agentId === 'string' ? e.agentId : null
  S.light = [...S.light, { id, at: await $.clock.now(), agent }]
  let ran: T | undefined
  try {
    ran = await logged(e)
    return ran
  } finally {
    const r = ran as { deny?: unknown; result?: { backgroundTaskId?: unknown; backgroundEndsWithFinalResponse?: unknown } } | undefined
    const taskId = r?.deny === undefined && typeof r?.result?.backgroundTaskId === 'string' ? r.result.backgroundTaskId : null
    if (taskId === null) S.light = S.light.filter(l => l.id !== id)
    else {
      const at = await $.clock.now().catch(() => Date.now())
      const ends = agent !== null && r?.result?.backgroundEndsWithFinalResponse === true
      S.light = S.light.map(l => (l.id === id ? { ...l, taskId, convertedAt: at, ...(ends ? { endsWithAgent: true } : {}) } : l))
    }
  }
}

/** The main loop stopped (0.3, C13 Q4): background claims its Stop list proves over are released. */
function stopListed($: Engine, tasks: StopTask[] | undefined, stopAt: number) {
  if (Array.isArray(tasks)) {
    const over = lightOverByStopList(S.light, tasks, stopAt)
    if (over.length > 0) S.light = S.light.filter(l => !over.includes(l.id))
  }
  if (!Array.isArray(tasks)) return
  void enqueue(async () => {
    const over = overByStopList(S.mine, tasks, stopAt)
    if (over.length === 0) return
    S.mine = S.mine.filter(c => !over.includes(c.id))
    await save($)
  }).catch(() => undefined)
}

/** A call ended: release its claim, or turn it into a background claim bound to its processes (D3). */
function finishCall($: Engine, id: string, inc: string, taskId: string | null, endsWithAgent = false) {
  void (async () => {
    S.inFlight.delete(id)
    const command = S.callCmds.get(id) ?? ''
    S.callCmds.delete(id)
    if (taskId !== null) S.converting.add(taskId)
    try {
      await convertCall($, id, inc, taskId, endsWithAgent, command)
    } finally {
      if (taskId !== null) {
        S.converting.delete(taskId)
        S.stoppedConverting.delete(taskId)
      }
    }
  })().catch(() => undefined)
}

async function convertCall($: Engine, id: string, inc: string, taskId: string | null, endsWithAgent: boolean, command: string) {
  {
    const at = await $.clock.now()
    if ((await read($, writerAtom)) !== inc) {
      // An older incarnation may not write (N1): the current writer applies this.
      const signal: PaceSignal = taskId === null ? { kind: 'release', id } : { kind: 'convert', id, taskId, at, endsWithAgent }
      await update($, signalsAtom, (all: PaceSignal[]) => [...all, signal].slice(-64))
      return
    }
    await enqueue(async () => {
      if (taskId === null) {
        S.mine = S.mine.filter(c => c.id !== id)
      } else {
        const c = S.mine.find(x => x.id === id)
        if (c === undefined) return
        // Its agent already ended, and the task ended with it (V1): no claim at all.
        if (endsWithAgent && c.agent !== null && (await endedAgents($)).has(c.agent)) {
          S.mine = S.mine.filter(x => x.id !== id)
        } else {
          const procs = S.root !== null ? await procTable($, at, c.claimAt) : null
          const keys = procs !== null && S.root !== null ? newDescendants(procs, S.root, c.claimAt) : []
          // Looked up only while no stop has been seen, bounded by the call's return (`at`), and dropped if a stop
          // came during the lookup (code review r2 #1).
          const found = S.stoppedConverting.has(taskId) ? [] : await taskShellKeys($, command, c.claimAt, at)
          const taskKeys = S.stoppedConverting.has(taskId) ? [] : found
          if (found.length > 0 && taskKeys.length === 0) logLine($, `PACE ${taskId}: stopped while its processes were being found; none recorded`)
          const bg: Claim = { ...c, kind: 'bg', taskId: /^[A-Za-z0-9_-]{1,64}$/.test(taskId) ? taskId : undefined, convertedAt: at, keys, deadline: 0,
            ...(taskKeys.length > 0 ? { taskKeys } : {}),
            seenAliveAt: keys.length > 0 ? at : null, unknownSince: keys.length > 0 ? null : at, ...(endsWithAgent && c.agent !== null ? { endsWithAgent: true } : {}) }
          S.mine = S.mine.map(x => (x.id === id ? bg : x))
        }
      }
      await save($)
    })
  }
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

// ── no standstill: release requests and offers (0.3, C13 R9, K2, Q5, Q6, W3) ───────────────────────────────────

// One file per request, `release-<owner session>-<claim id>.json`, written once by the asking session (no shared
// read-modify-write, so two askers never lose each other's request; code review r1 #4). The owner honours a fresh
// one and empties it ($.fs has no delete).
type ReleaseAsk = { v: 1; id: string; at: number }
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/
const releasePrefix = (sessionId: string) => `release-${sessionId}-`
const RELEASE_ASK_MS = 60 * 60_000

function asReleaseAsk(v: unknown, at: number): ReleaseAsk | null {
  if (typeof v !== 'object' || v === null) return null
  const a = v as ReleaseAsk
  if (a.v !== 1 || typeof a.id !== 'string' || !SAFE_ID.test(a.id) || typeof a.at !== 'number') return null
  return at - a.at < RELEASE_ASK_MS && a.at <= at + 60_000 ? a : null
}

/** Claim ids another session asked this one to release within the last hour, with their files. */
async function releaseRequests($: Engine, at: number): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const base = await folder($)
  // Built into a path: a session id that is not a plain id is never used (code review r1 #5).
  if (base === null || S.record === null || !SAFE_ID.test(S.record.sessionId) || !(await $.fs.exists(heavyDir(base)))) return out
  const prefix = releasePrefix(S.record.sessionId)
  for (const en of await $.fs.list(heavyDir(base))) {
    if (!en.name.startsWith(prefix) || !en.name.endsWith('.json')) continue
    const path = `${heavyDir(base)}/${en.name}`
    const ask = asReleaseAsk(await readJson($, path), at)
    if (ask !== null && en.name === `${prefix}${ask.id}.json`) out.set(ask.id, path)
  }
  return out
}

/** Asks the session that owns a claim to release it (only the owner writes its heavy file). */
async function askRelease($: Engine, owner: string, claimId: string, at: number): Promise<boolean> {
  const base = await folder($)
  if (base === null || !SAFE_ID.test(owner) || !SAFE_ID.test(claimId)) return false
  const path = `${heavyDir(base)}/${releasePrefix(owner)}${claimId}.json`
  await $.fs.write(path, JSON.stringify({ v: 1, id: claimId, at } satisfies ReleaseAsk))
  return asReleaseAsk(await readJson($, path), at)?.id === claimId
}

/** Tells this session's Claude, at its next request, that the slot is free for commands refused earlier. */
async function appendFree($: Engine, waiting0: Claim[], fromAgents = false) {
  // 0.7.1 (user report 12-02): the parent gets one note per sub-agent and command within SUB_NOTE_QUIET_MS. A
  // sub-agent refused again after its offer (the slot was taken first) is offered again, but the parent learns
  // nothing new from the same text; the offer itself is unchanged.
  let waiting = waiting0
  if (fromAgents) {
    const t = await $.clock.now()
    for (const [k, at] of S.subToldAt) if (t - at > SUB_NOTE_QUIET_MS) S.subToldAt.delete(k)
    waiting = waiting0.filter(c => !S.subToldAt.has(`${c.agent}|${c.phrase}`))
    for (const c of waiting) S.subToldAt.set(`${c.agent}|${c.phrase}`, t)
    if (waiting.length === 0) {
      logLine($, `PACE free note skipped (told under ${SUB_NOTE_QUIET_MS / 60_000} min ago): ${waiting0.map(c => c.phrase).join(', ')}`)
      return
    }
  }
  const list = [...new Set(waiting.map(c => c.phrase))].join(', ')
  // 0.5 (B2): worded by why they waited; one label when they share a reason, else the slot's.
  const whys = [...new Set(waiting.map(whyOf))]
  const label = whys.length === 1 ? offerLabel(whys[0]!) : 'heavy slot free'
  // Code r1 #2: each waiter with its own reason; one sentence when they share it.
  const now = await $.clock.now()
  const groups = new Map<string, string[]>()
  for (const c of waiting) {
    const r = reasonOf(c, now)
    const ps = groups.get(r) ?? []
    if (!ps.includes(c.phrase)) ps.push(c.phrase)
    groups.set(r, ps)
  }
  const because = groups.size <= 1
    ? `${waiting.length > 1 || fromAgents ? 'they were' : 'it was'} refused earlier ${[...groups.keys()][0] ?? ''}`
    : `they were refused earlier: ${[...groups].map(([r, ps]) => `${ps.join(', ')} ${r}`).join('; ')}`
  $.ui.toast(`chaos-guardian: ${label}; ${list} can run now`)
  await note($, `▶ ${label}: ${list} can run now`, now, 2 * 60_000)
  const text = fromAgents
    ? `chaos-guardian pacing: sub-agents of this session may run ${list} now; ${because}. If that work still matters, decide what to run next; do not rerun their commands yourself just because of this note.`
    : `chaos-guardian pacing: you may run ${list} now; ${because}.`
  await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } }).catch(() => undefined)
}

/** 0.5 (B2): "because …" for a waiter, with the current reading of the limit that refused it. */
function reasonOf(c: Claim, at: number): string {
  const why = whyOf(c)
  // Code r1 #10: "it is now N %" only from a reading under a minute old.
  const fresh = <T extends { at: number }>(r: T | null | undefined) => (r && at - r.at <= 60_000 ? r : null)
  if (why === 'cpu') return waitedBecause(why, c.whyPct, fresh(S.cpuCache)?.cpu ?? null, S.pace.pacingCpu)
  if (why === 'mem') return waitedBecause(why, c.whyPct, fresh(S.memCache)?.pct ?? null, S.commitLimit)
  return waitedBecause(why, undefined, null, 0)
}

/**
 * Offers the free slot to this session's tickets first in line (K2). An idle main loop is woken with a turn of its
 * own when resumeWhenFree is on; the offer is saved as `sending` (verified) before the prompt is submitted, so a
 * reload never submits it twice (Q5, Q6). Everything else gets the note at its next request (`quiet`). At most one
 * submit per tick; every offer reserves the slot for OFFER_MS from when it was made (W3).
 */
async function offerSlot($: Engine, offered: Claim[], at: number) {
  const main = offered.find(c => c.agent === null)
  const wake = main !== undefined && S.resumeWhenFree && S.isInteractive && S.record?.busy === false ? main : undefined
  const quiet = offered.filter(c => c !== wake)
  const ids = new Map(offered.map(c => [c.id, `${S.inc}-o${++S.offerN}`]))
  S.mine = S.mine.map(c => (quiet.some(q => q.id === c.id) ? { ...c, offer: 'quiet', offerId: ids.get(c.id), offerAt: at } : c))
  const quietMain = quiet.filter(c => c.agent === null)
  const quietSubs = quiet.filter(c => c.agent !== null)
  if (quietMain.length > 0) await appendFree($, quietMain)
  if (quietSubs.length > 0) await appendFree($, quietSubs, true)
  if (wake === undefined) return
  S.mine = S.mine.map(c => (c.id === wake.id ? { ...c, offer: 'sending', offerId: ids.get(c.id), offerAt: at } : c))
  await submitWake($, wake, at)
}

/**
 * The main loop went idle (C13 K2): a `quiet` offer it has not acted on, still within OFFER_MS, becomes a wake-up,
 * since its note waits for a request that an ended turn never makes.
 */
const WAKE_FLIGHT_MS = 2 * 60_000
const wakeInFlight = (at: number) => S.wakeAt !== null && at - S.wakeAt < WAKE_FLIGHT_MS

function wakeIfOffered($: Engine) {
  if (!S.pacing || !S.resumeWhenFree || !S.isInteractive) return
  void enqueue(async () => {
    const at = await $.clock.now()
    const c = S.mine.find(x => x.kind === 'wait' && x.agent === null && x.offer === 'quiet' && x.offerAt != null && at - x.offerAt <= OFFER_MS)
    if (c === undefined || S.record?.busy !== false || wakeInFlight(at)) return
    S.mine = S.mine.map(x => (x.id === c.id ? { ...x, offer: 'sending' } : x))
    await submitWake($, c, at)
  }).catch(() => undefined)
}

/** Saves a `sending` offer (verified), then submits the wake-up prompt; an unsaved offer is never submitted (Q5). */
async function submitWake($: Engine, wake: Claim, at: number) {
  S.sendingNow.add(wake.id)
  if (!(await save($))) {
    // Not recorded: no turn is started on an unsaved offer; the note reaches the next request instead.
    S.sendingNow.delete(wake.id)
    S.mine = S.mine.map(c => (c.id === wake.id ? { ...c, offer: 'quiet' } : c))
    await appendFree($, [wake])
    return
  }
  const label = offerLabel(whyOf(wake))
  $.ui.toast(`chaos-guardian: ${label}; resuming this session to run ${wake.phrase}`)
  await note($, `▶ ${label}: resumed to run ${wake.phrase}`, at, 2 * 60_000)
  const text = `chaos-guardian pacing: you may run ${wake.phrase} now; it was refused earlier ${reasonOf(wake, at)}. Carry on with the work it belonged to.`
  // Not awaited inside the pacing queue: the submitted turn's own heavy command must be able to enter it.
  // A rejected submit is no wake-up: the offer turns quiet and the note is appended instead (code review r1 #3).
  // A reload meanwhile hands the record to the new incarnation, which settles `sending` itself (code review r2 #1).
  const inc = S.inc
  S.wakeAt = at
  void $.prompt
    .submit({ text })
    .then(
      () => true,
      () => {
        if (S.wakeAt === at) S.wakeAt = null
        return false
      },
    )
    .then(isSent =>
      enqueue(async () => {
        if (S.inc !== inc || (await read($, writerAtom)) !== inc) return
        S.sendingNow.delete(wake.id)
        S.mine = S.mine.map(c => (c.id === wake.id && c.offer === 'sending' ? { ...c, offer: isSent ? 'sent' : 'quiet' } : c))
        if (!isSent) await appendFree($, [wake])
        await save($)
      }),
    )
    .catch(() => undefined)
}

/** The pacing part of every tick: signals, deadlines, background liveness, wait tickets, notification, heal. */
/** The phrase of a late claim: the session's CPU, never one command (r1 #15). */
const LATE_PHRASE = 'heavy work found by CPU'

/**
 * 0.5 (F3b): one late claim per session, from its job's CPU while a light call runs (Windows, keeper running).
 * Runs in the tick before the fg→bg step: adopted late claims (an older incarnation's) are removed, the current
 * one renewed, light calls' end evidence applied, then start or end decided.
 */
async function lateStep($: Engine, at: number) {
  // Code r1 #4: a late claim adopted after a reload is taken over, not dropped: the light calls behind it are not
  // known to this incarnation, so an `adopted` light entry stands for them until the claim ends (CPU under one
  // core for 2 min, a heavy claim, no keeper, or 4 h). Any further late claim is dropped (one per session).
  if (S.lateId === null) {
    const adopted = S.mine.find(c => c.late === true)
    if (adopted !== undefined) {
      S.lateId = adopted.id
      S.lateCalls = null
      S.light = [...S.light, { id: `adopted-${adopted.id}`, at, agent: null, adopted: true }]
      logLine($, `PACE late adopted ${adopted.id.slice(-6)}`)
    }
  }
  S.mine = S.mine.filter(c => c.late !== true || c.id === S.lateId)
  if (S.lateId !== null && !S.mine.some(c => c.id === S.lateId)) S.lateId = null
  S.light = S.light.filter(l => !l.adopted || (S.lateId !== null && at - l.at <= LIGHT_BG_MAX_MS))
  S.mine = S.mine.map(c => (c.id === S.lateId ? { ...c, deadline: at + FG_SLACK_MS } : c))
  const gone = new Set([...lightOverByAgentEnd(S.light, await endedAgents($)), ...lightExpired(S.light, at)])
  if (gone.size > 0) S.light = S.light.filter(l => !gone.has(l.id))
  const able = S.catchScripts && S.isWindows && S.keeperState === 'running'
  // Logical processors from the last snapshot read; none yet means no decision (lateDecision ends a late claim).
  const cores = S.cores
  // Just after a reload the keeper and the processor count may not be back yet: an adopted claim waits 2 min for them.
  if ((!able || !(cores > 0)) && S.light.some(l => l.adopted && at - l.at < 120_000)) return
  // 0.5.1 (R4): a late claim of this incarnation ends when the calls running at its start have ended, whatever
  // later light calls (a sub-agent's Playwright, a tsc) still run; an adopted one keeps counting every light call.
  const own = S.lateId !== null ? lateCallCount(S.lateCalls, S.light) : S.light.length
  const d = !able
    ? (S.lateId !== null ? 'end-light' : null)
    : lateDecision({
      hasLate: S.lateId !== null,
      hasHeavy: S.mine.some(c => (c.kind === 'fg' || c.kind === 'bg') && c.late !== true),
      lightCount: own,
      intervals: keeperIntervals(S.keeperHistory, cores),
      cores, at, cooldownUntil: S.lateCooldownUntil,
    })
  if (d === 'start') {
    const c: Claim = { ...newClaim('fg', LATE_PHRASE, null, at, at + FG_SLACK_MS), late: true }
    S.mine = [...S.mine, c]
    S.lateId = c.id
    S.lateCalls = S.light.filter(l => !l.adopted).map(l => l.id)
    logLine($, `PACE late start: ${S.light.length} light call(s) and 2+ cores' worth on average for 60 s`)
  } else if (d !== null) {
    S.mine = S.mine.filter(c => c.id !== S.lateId)
    S.lateId = null
    S.lateCalls = null
    S.light = S.light.filter(l => !l.adopted)
    if (d === 'end-low') S.lateCooldownUntil = at + LATE_COOLDOWN_MS
    logLine($, `PACE late end ${d.slice(4)}`)
  }
}

// ── no stall on resources (0.5.1, PLAN.md › 0.5.1 R0–R3) ───────────────────────────────────────────────────────

/**
 * R1: background tasks of this session ended by a stop (killed or stopped). Their heavy claims' recorded processes
 * are copied now, before the release drops the claims, and checked for left-over test workers 30 s later
 * (Windows; a claim with no recorded processes gives nothing to check).
 */
function tasksStopped(taskIds: string[], at: number) {
  for (const t of taskIds) if (S.converting.has(t)) S.stoppedConverting.add(t)
  if (taskIds.length === 0 || !S.isWindows) return
  // Only the task's own shell tree (taskKeys), never the session-wide `keys`: another background task's workers
  // are descendants of the same Claude process (code review r1 #1).
  const keys = S.mine.filter(c => c.kind === 'bg' && c.taskId !== undefined && taskIds.includes(c.taskId)).flatMap(c => c.taskKeys ?? [])
  S.strayRuns = [...S.strayRuns.filter(r => !r.done || at - r.due < 60 * 60_000).slice(-7),
    { taskIds, keys: [...new Set(keys)].slice(-400), due: at + STRAY_DELAY_MS, done: keys.length === 0, results: [] }]
}

/**
 * R1: the processes of one background task: its own shell (the one direct child of this session's Claude process,
 * started since the claim, whose command line carries the command's text) and that shell's descendants. [] when
 * the shell cannot be told apart (none or several match) or anything fails: then nothing is ever closed for it.
 */
async function taskShellKeys($: Engine, command: string, claimAt: number, returnedAt: number): Promise<string[]> {
  const needles = taskNeedles(command)
  if (!S.isWindows || S.root === null || needles.length === 0) return []
  try {
    // The shell started between the claim and the call's return; one started later is another call's.
    const stdin = JSON.stringify({ rootPid: S.root.pid, rootCreated: S.root.created, since: filetimeOf(claimAt - 2_000), until: filetimeOf(returnedAt + 1_000), needles })
    const r = await $.process.run(argv('task-shell-windows.ps1'), { stdin, timeoutMs: SAMPLE_TIMEOUT_MS })
    const out = JSON.parse(r.stdout.trim() || '{}') as { keys?: unknown }
    return Array.isArray(out.keys) ? out.keys.filter((k): k is string => typeof k === 'string' && /^\d{1,10}@\d{1,24}$/.test(k)).slice(0, 400) : []
  } catch {
    return []
  }
}

/** R1: the stray-check script, closing (or listing) the stopped task's left-over test workers. */
async function strayCheck($: Engine, keys: string[]): Promise<Stray[]> {
  try {
    // 0.6 (G2): the whole leftover tree, parents first, in up to 3 rounds; protected names are never closed.
    const r = await $.process.run(argv('stray-windows.ps1'), { stdin: JSON.stringify({ mode: S.closeStrayTests ? 'close' : 'list', keys, protected: S.cfg.protectedNames }), timeoutMs: 30_000 })
    const out = JSON.parse(r.stdout.trim() || '[]') as unknown
    return Array.isArray(out)
      ? out.filter((x): x is Stray => typeof x?.pid === 'number' && typeof x?.name === 'string' && typeof x?.mem === 'number' && typeof x?.result === 'string')
      : []
  } catch {
    return []
  }
}

/** R1: runs the stray checks that are due; their results go into the resume text, or into a note of their own. */
async function strayStep($: Engine, at: number) {
  for (const run of S.strayRuns.filter(r => !r.done && at >= r.due)) {
    run.results = await strayCheck($, run.keys)
    run.done = true
    const hit = run.results.filter(s => s.result === 'closed' || s.result === 'found')
    if (hit.length === 0) continue
    logLine($, `STRAY ${run.taskIds.join(',')}: ${hit.map(s => `${s.name} ${s.pid} ${s.result}`).join(', ')}`)
    await journal($, run.results.map(s => ({ at, action: 'close-stray', name: s.name, pid: s.pid, mem: s.mem, reason: `left by stopped task ${run.taskIds.join(',')}`, result: s.result })), true)
    const line = strayLine(run.results, S.closeStrayTests)
    if (S.closeStrayTests && line) $.ui.toast(line)
    // A memory stop of these tasks names them in its resume text; any other stop gets the line as a note.
    const toResume = S.resume.memstop !== null && S.resume.memstop.taskIds.some(id => run.taskIds.includes(id))
    if (!toResume && line && S.tellClaude) {
      void $.session.append({ message: { type: 'user', content: [{ type: 'text', text: line }] } }).catch(() => undefined)
    }
  }
}

/** R2: a notification of a memory stop: the pending wake, and the context block for Claude Code's own note. */
async function memoryStopped(stops: { taskId: string; summary: string }[], at: number): Promise<string | null> {
  if (stops.length === 0 || !S.resumeAfterMem || !S.resumeWhenFree || !S.isInteractive) return null
  S.memStopTimes = [...S.memStopTimes.filter(t => at - t < 60 * 60_000), at]
  const n = stopsInHour(S.memStopTimes, at)
  const k = workerCap(S.cores, n)
  const after = memstopBackoffMs(n)
  const prev = S.resume.memstop
  S.resume.memstop = {
    labels: [...new Set([...(prev?.labels ?? []), ...stops.map(s => stopLabel(s.summary)).filter(Boolean)])].slice(-4),
    taskIds: [...new Set([...(prev?.taskIds ?? []), ...stops.map(s => s.taskId)])].slice(-8),
    stoppedAt: at, earliest: at + after, n, k, noReadingSince: null, highSince: null, cautious: 0, toldHigh: false,
  }
  return memstopContext(k, after)
}

/**
 * R0: starts the turn for a pending wake (the main loop is idle). A rejected submit is no wake: `restore` puts the
 * entry back (unless a newer one of that kind came meanwhile), retried a minute on (code review r1 #2).
 */
function submitResume($: Engine, text: string, label: string, at: number, restore: () => void) {
  logLine($, `RESUME ${label}`)
  S.wakeAt = at
  void $.prompt.submit({ text }).then(
    () => {
      $.ui.toast(`chaos-guardian: ${label}; resuming this session`)
      void note($, `▶ ${label}: resumed`, at, 2 * 60_000).catch(() => undefined)
    },
    () => {
      logLine($, `RESUME ${label}: submit rejected, kept for retry`)
      if (S.wakeAt === at) S.wakeAt = null
      restore()
    },
  )
}

/** R0: puts back a memory-stop wake whose submit was rejected, a minute on, unless a newer stop replaced it. */
const restoreMem = (m: MemStop, at: number) => () => {
  if (S.resume.memstop === null || S.resume.memstop.stoppedAt <= m.stoppedAt) S.resume.memstop = { ...m, earliest: at + 60_000 }
}

/**
 * R0: the pending wakes, from every tick and from the main loop's turn end. A wake is submitted only to an idle main
 * loop and only when no free-slot offer is being sent; a busy loop is reached by the `turn.complete` call. One
 * submit per call; an entry is removed (or re-armed) before its prompt goes, so it is never sent twice.
 */
async function resumeStep($: Engine) {
  if (!S.resumeWhenFree || !S.isInteractive || S.resumeBusy || S.record === null) return
  if (S.resume.memstop === null && S.resume.cap === null && S.resume.memwarn === null) return
  S.resumeBusy = true
  try {
    const at = await $.clock.now()
    // 0.5.2: a memory warning for an idle session with background runs: sent as soon as nothing else is in flight.
    // A session that turned busy meanwhile gets it as a note instead (turn.start).
    const w = S.resume.memwarn
    if (w !== null && S.record?.busy === false && !wakeInFlight(at)) {
      S.resume.memwarn = null
      return submitResume($, w.text, 'memory warning', at, () => {
        if (S.resume.memwarn === null) S.resume.memwarn = w
      })
    }
    if (S.record?.busy !== false || S.mine.some(c => c.offer === 'sending') || wakeInFlight(at)) return
    const m = S.resume.memstop
    if (m !== null) {
      const pending = S.strayRuns.some(r => !r.done && r.taskIds.some(id => m.taskIds.includes(id)))
      const reading = at >= m.earliest && !pending ? await memNow($, at) : null
      const seen = memstopObserve(m, at, reading, S.commitLimit)
      S.resume.memstop = seen
      const d = memstopDecision(seen, at, reading, S.commitLimit, pending)
      if (d === 'clear') {
        const strays = S.strayRuns.filter(r => r.taskIds.some(id => m.taskIds.includes(id))).flatMap(r => r.results)
        S.resume.memstop = null
        return submitResume($, memstopResumeText(seen, at, reading!, strayLine(strays, S.closeStrayTests)), 'memory is clear again', at, restoreMem(seen, at))
      }
      if (d === 'cautious') {
        const last = seen.cautious + 1 >= CAUTIOUS_MAX
        const next = { ...seen, cautious: seen.cautious + 1, earliest: at + CAUTIOUS_REARM_MS, noReadingSince: null }
        S.resume.memstop = last ? null : next
        if (last) $.ui.toast('chaos-guardian cannot read the computer\'s memory; a command stopped for low memory is still waiting')
        // Rejected: the same wake again a minute on (its count not spent).
        return submitResume($, memstopCautiousText(seen, S.commitLimit, S.isWindows, last), 'memory cannot be read', at, restoreMem(seen, at))
      }
      if (d === 'tell-high') {
        S.resume.memstop = { ...seen, toldHigh: true }
        return submitResume($, memstopHighText(seen, reading!), 'memory still high', at, restoreMem(seen, at))
      }
    }
    const c = S.resume.cap
    if (c !== null) {
      S.resume.cap = null
      return submitResume($, capRetryText(c.phrase, c.k), `${c.phrase} with a worker cap`, at, () => {
        if (S.resume.cap === null) S.resume.cap = c
      })
    }
  } finally {
    S.resumeBusy = false
  }
}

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
        else {
          const flag = s.endsWithAgent === true ? { endsWithAgent: true } : {}
          S.mine = S.mine.map(c => (c.id === s.id ? { ...c, kind: 'bg', taskId: s.taskId ?? undefined, convertedAt: s.at, keys: [], deadline: 0, unknownSince: s.at, ...flag } : c))
        }
      }
      // A converted claim whose agent ended before the signal was applied (V1, W1).
      const over = overByAgentEnd(S.mine, await endedAgents($))
      if (over.length > 0) S.mine = S.mine.filter(c => !over.includes(c.id))
    }
    // /pace release <id> typed in another session (0.3, C13 R9): the owner honours it.
    const asked = await releaseRequests($, at).catch(() => new Map<string, string>())
    for (const [id, path] of asked) {
      const c = S.mine.find(x => x.kind !== 'wait' && x.id === id)
      if (c !== undefined) {
        S.mine = S.mine.filter(x => x.id !== id)
        $.ui.toast(`chaos-guardian: ${c.phrase}'s heavy slot was released from another session (/pace release)`)
        await journal($, [{ at, action: 'pace-release', name: c.phrase, pid: 0, mem: 0, reason: 'released with /pace release from another session', result: 'released' }], true)
      }
      // Emptied once read, honoured or not (a claim already gone): it is never read as fresh again.
      await $.fs.write(path, '{}').catch(() => undefined)
    }
    const os = osName()
    // Foreground: a call still in flight here is renewed; one this incarnation does not track is unknown after its
    // deadline (adopted after a reload, or its hook lost): it becomes a background claim of unknown liveness.
    await lateStep($, at)
    S.mine = S.mine.map(c => {
      // 0.5 (F3b, r4 #2): a late claim is never turned into a background hold; lateStep renews or removes it.
      if (c.kind !== 'fg' || c.late === true) return c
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
        // Released only on evidence (0.3, C13 Q3): processes seen and then gone, the Stop list, the agent's end,
        // or /pace release. Unknown liveness past the hold is reported once, never released on time.
        const next = due ? updateBackground(c, procs, at, S.pace, os) : c
        if (next === null) continue
        kept.push(next)
        if (next.unknownSince != null && at - next.unknownSince > S.pace.backgroundHoldMs && !S.ghostAlerted.has(next.id)) {
          S.ghostAlerted.add(next.id)
          const id = next.id.slice(-6)
          $.ui.toast(`chaos-guardian: ${next.phrase} has held the heavy slot ${minutes(at - next.unknownSince)} and it is not known whether it still runs; if it has ended, type /pace release ${id}`)
          await note($, `heavy slot: ${next.phrase} may have ended · /pace release ${id}`, at, 30 * 60_000)
        }
      }
      S.mine = kept
    }
    // Wait tickets: lapse (a ticket with an offer ends OFFER_MS after it), then offer the slot to this session's
    // waiters first in line (D5, E6; 0.3 C13 K2, R7, W3).
    S.mine = S.mine.filter(c => c.kind !== 'wait' || (c.offerAt != null ? at - c.offerAt <= OFFER_MS : at <= c.deadline))
    // An offer left `sending` by an older incarnation may already have started a turn: never submitted again (Q6).
    for (const c of S.mine.filter(x => x.kind === 'wait' && x.offer === 'sending' && !S.sendingNow.has(x.id))) {
      S.mine = S.mine.map(x => (x.id === c.id ? { ...x, offer: 'sent' } : x))
      await appendFree($, [c])
    }
    const mineWaiting = S.mine.filter(c => c.kind === 'wait' && c.offerAt == null && c.notifiedAt == null)
    // The /pace line "offers held" (C6); the offers themselves follow offerable() below.
    if (S.commitHeld && isCommitClear(await memNow($, at), S.commitLimit)) S.commitHeld = false
    if (mineWaiting.length > 0) {
      const files = await seenFiles($, at)
      const check = await keyCheck($, at)
      const used = holders(files, S.record!.sessionId, at, S.pace, check, os).reduce((s, h) => s + h.weight, 0)
      const queue = waiters(files, at, 'offer')
      const free = S.pace.heavySlots - used
      // 0.5 (B1): an offer only when every limit admit applies would pass now, the one that refused the waiter with
      // 5 points to spare; offering on a free slot alone woke sessions for a refusal (field reports 11-30).
      const cpu = (await cpuNow($, at)).cpu
      const commit = await memNow($, at)
      const canOffer = (c: Claim) => offerable(whyOf(c), cpu, commit, { pacingCpu: S.pace.pacingCpu, commitLimit: S.commitLimit })
      const ids = new Set(mineWaiting.map(c => c.id))
      const offered = queue.slice(0, Math.max(0, free)).filter(w => w.sessionId === S.record!.sessionId && ids.has(w.claim.id))
        .map(w => mineWaiting.find(c => c.id === w.claim.id)!).filter(canOffer)
      // 0.4: with spare CPU, this session's first waiter is offered a turn although the slots are full.
      if (offered.length === 0 && cpu !== null && cpu < (S.pace.headroomCpu ?? 0)) {
        const first = mineWaiting.find(canOffer)
        if (first !== undefined) offered.push(first)
      }
      if (offered.length > 0) await offerSlot($, offered, at)
    }
    // 0.4: a waiter that has waited its full time is offered a turn whatever the slots, unless memory is at the
    // warning line; it then runs past the slots (admit's wait cap), so no session waits for ever.
    const overdue = S.mine.filter(c => c.kind === 'wait' && c.offerAt == null && c.notifiedAt == null && at - (c.since ?? c.claimAt) >= (S.pace.maxWaitMs ?? Infinity))
    if (overdue.length > 0) {
      const commit = await memNow($, at)
      if (!(commit !== null && commit >= S.commitWarn)) await offerSlot($, overdue, at)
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
  const queue = waiters(files, at, 'offer')
  const cpu = S.cpuCache
  const stuck = isStandstill(hs, queue, files, at)
  const ghost = hs.find(h => h.claim !== null && isGhost(h.claim))
  // 0.5 (F4): each holder session's last load, from its record.
  const loads = new Map((await readSlots($, at)).filter(s => !isSlotEnded(s, at)).map(s => [s.sessionId, s.load] as const))
  const lines = [
    `Pacing: ${S.isPaceOff ? 'OFF for this session (/pace on)' : 'on'} · ${S.pace.heavySlots} heavy command${S.pace.heavySlots > 1 ? 's' : ''} at a time · CPU limit ${S.pace.pacingCpu}% · more run alongside while CPU < ${S.pace.headroomCpu ?? 0}% · no wait over ${Math.round((S.pace.maxWaitMs ?? 0) / 60_000)} min · holds over ${Math.round((S.pace.longHoldMs ?? 0) / 60_000)} min take no slot${S.allowUntil >= at ? ' · next heavy command allowed (/pace allow)' : ''}`,
    profileLine(),
    `CPU: ${cpu ? `${pct(cpu.cpu)} (${cpu.source}, ${minutes(at - cpu.at)} ago)` : 'not read yet'}${S.bgCost ? ` · background check ${(S.bgCost.wallMs / 1000).toFixed(1)} s` : ''}`,
    `Memory (commit, RAM + page file): ${S.memCache?.pct != null ? `${pct(S.memCache.pct)} (${S.memCache.source}, ${minutes(at - S.memCache.at)} ago)` : 'not read yet'} · limit ${S.commitLimit}% · warning ${S.commitWarn}%${S.commitHeld ? ' · commands refused for memory are offered again only 5 points under the limit' : ''}${S.nodeCapMB > 0 ? ` · Node cap ${S.nodeCapMB} MB` : ''}`,
    hs.length === 0 ? 'Heavy slot: free' : 'Heavy slot:',
    ...hs.map(h => `  ${h.claim ? h.claim.id.slice(-6).padEnd(7) : '       '}${holderText(h, at)}${h.claim?.unknownSince != null ? ' (not known whether it still runs)' : ''}${h.long ? ' (long-running: takes no slot)' : ''}${h.claim ? holderLoadText(loads.get(h.sessionId), at) : ''}`),
    ...(queue.length > 0 ? ['Waiting:', ...queue.map(w => `  ${w.project}: ${w.claim.phrase}, since ${minutesSince(at, w.claim.since ?? w.claim.claimAt)} min${w.claim.notifiedAt || w.claim.offerAt ? ' (offered the slot)' : ''}`)] : []),
    stuck && ghost?.claim
      ? `⚠ Possible standstill: the only hold is ${ghost.claim.phrase}, not known to still run, and every waiting session is idle. If it has ended, type /pace release ${ghost.claim.id.slice(-6)} (works from any session).`
      : '',
    S.storageFailed ? '⚠ pacing could not write its record; heavy commands are refused until it can (or /pace off).' : '',
    'Commands: /pace allow (next heavy command skips the checks once) · /pace off|on · /pace release <id> (free a hold; another session\'s too)',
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
      if (!c) {
        // Another session's hold (0.3, C13 R9): only its owner writes its file, so it is asked to release it.
        const files = id.length >= 4 ? await seenFiles($, at) : []
        for (const s of files) {
          if (s.file === 'unreadable' || s.file.sessionId === S.record?.sessionId) continue
          const other = s.file.claims.find(x => x.kind !== 'wait' && x.id.endsWith(id))
          if (other === undefined) continue
          if (!s.isOwnerLive) return `${other.phrase} belongs to a session that has ended (${s.project || 'unknown'}); its hold ends by itself once its processes are gone (at most ${minutes(UNKNOWN_CAP_MS)}). Meanwhile /pace allow lets one heavy command through.`
          if (!(await askRelease($, s.file.sessionId, other.id, at).catch(() => false))) return `Could not ask ${s.project || 'the other session'} to release ${other.phrase} (its request file could not be written).`
          await journal($, [{ at, action: 'pace-release', name: other.phrase, pid: 0, mem: 0, reason: `asked ${s.project || 'another session'} to release it with /pace release`, result: 'requested' }], true)
          return `Asked ${s.project || 'the other session'} to release the heavy slot held by ${other.phrase}; it does so at its next check (about ${Math.round(TICK_MS / 1000)} s).`
        }
        return `No hold ${id || '(none given)'} found. /pace lists the ids (the first column).`
      }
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
    profileLine(),
    'Sessions (memory is resident; shared pages count in each process, so shares need not add up):',
    ...rows,
    outside !== null
      ? `Outside these sessions: CPU ${pct(outside)} (other programs${approx ? ', and short-lived work of sessions marked ≈' : ''})`
      : isCurrent ? '' : 'Outside these sessions: known once every session has read the latest check (within a minute).',
    approx ? '≈ = sampled processes only: work that started and ended between checks is not in that session’s figure.' : '',
    // 0.5 (F1): who uses the CPU, by name.
    (() => { const bd = cpuBreakdown(snap, slots, at); return bd ? `Who uses the CPU. ${breakdownText(bd, at)}` : '' })(),
    // 0.4: why the figures look small, and why Task Manager reads higher.
    `CPU shares are of all ${snap.cores} logical processors, averaged over the check: one busy core is ${pct(100 / snap.cores)}.${S.isWindows ? ' Task Manager shows “Processor Utility”, which adds turbo speed and reads higher than this figure (time busy).' : ''}`,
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
  const orphanNote = S.closeOrphans ? ' Processes left by ended sessions are still closed (setting closeOrphans).' : ''
  if (!S.guardian) return `The guardian is off: idle processes are not flagged. Turn it on in /plugin › chaos-guardian › settings (guardian).${orphanNote}`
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

// ── crash log (0.3, PLAN.md › C1–C3 and dispositions) ───────────────────────────────────────────────────────────

/**
 * The crash log's working state. Each module incarnation writes only its own file `<sessionId>.<inc>.log` (Q2);
 * lines logged before the folder is known stay in memory and go out with the first write.
 */
const C = {
  on: true,
  detail: 'commands' as 'commands' | 'full',
  cap: 1000,
  dir: '',
  path: '',
  outPath: '',
  /** 0.7.2 (P1): the second copies; writes alternate (`seq` odd → `path`, even → `pathB`), so one survives a cut. */
  pathB: '',
  outPathB: '',
  seq: 0,
  outSeq: 0,
  header: null as Header | null,
  lines: [] as string[],
  out: [] as string[],
  isOutDirty: false,
  runN: 0,
  isTimerSet: false,
  chain: Promise.resolve() as Promise<unknown>,
  fails: 0,
  /** Writes that failed or timed out since the last good one: shown as one LOGFAIL line (R1, Q1). */
  gap: 0,
  /** Files of older incarnations of this same process, seeded and then removed after the first write (Q2, Y1). */
  seededFrom: [] as string[],
}

/** One line of the log (nothing here ever enters Claude's context); flushed at most every 2 s, trailing edge. */
function logLine($: Engine, text: string) {
  if (!C.on) return
  C.lines = pushRing(C.lines, lineOf(Date.now(), text), C.cap)
  if (C.isTimerSet) return
  C.isTimerSet = true
  $.clock.after(2_000, () => {
    C.isTimerSet = false
    void logWrite($)
  })
}

/** Writes the whole file, one write at a time in the log's own chain; a failure never reaches a caller. */
function logWrite($: Engine): Promise<boolean> {
    const run = C.chain.then(async () => {
      if (!C.on || C.path === '' || C.header === null) return false
      if (C.gap > 0) {
        C.lines = pushRing(C.lines, lineOf(Date.now(), `LOGFAIL ${C.gap}`), C.cap)
        C.gap = 0
      }
      const seq = ++C.seq
      const header = { ...C.header, seq, pid: S.root?.pid ?? null, created: S.root?.created ?? null }
      try {
        await $.fs.write(nextCopy(seq) === 'a' ? C.path : C.pathB, render(header, C.lines))
        if (C.isOutDirty && C.detail === 'full') {
          const outSeq = ++C.outSeq
          await $.fs.write(nextCopy(outSeq) === 'a' ? C.outPath : C.outPathB, C.out.join('\n') + '\n')
          C.isOutDirty = false
        }
        C.fails = 0
        return true
      } catch {
        C.gap++
        if (++C.fails >= 3) {
          C.on = false
          $.ui.toast('chaos-guardian: the crash log could not be written three times; it is off for this session')
        }
        return false
      }
    })
    C.chain = run.catch(() => undefined)
    return run.catch(() => false)
}

/** A RUN line, on disk before the command starts unless the write fails or takes over 2 s (R1, Q1). */
async function logRun($: Engine, text: string): Promise<number> {
  const n = ++C.runN
  if (!C.on) return n
  C.lines = pushRing(C.lines, lineOf(Date.now(), `RUN ${n} ${text}`), C.cap)
  let isDone = false
  const wrote = logWrite($).then(ok => {
    isDone = true
    return ok
  })
  const ok = await Promise.race([wrote, $.clock.sleep(2_000).then(() => 'late' as const)])
  if (ok === 'late' && !isDone) C.gap++
  return n
}

/** The END line of a call, and its output block with detail "full". */
function logEnd($: Engine, n: number, command: string, ran: { deny?: unknown; text?: unknown; isError?: unknown; result?: unknown }, secs: number) {
  if (!C.on) return
  if (ran.deny !== undefined) return logLine($, `END ${n} refused`)
  const result = ran.result as { backgroundTaskId?: unknown } | undefined
  const text = typeof ran.text === 'string' ? ran.text : ''
  if (typeof result?.backgroundTaskId === 'string') return logLine($, `END ${n} started bg ${result.backgroundTaskId}`)
  const full = C.detail === 'full' && text !== '' ? ` | ${tailOf(text, 5, 200)}` : ''
  logLine($, `END ${n} ${exitOf(text, ran.isError === true)} ${secs}s${full}`)
  if (C.detail === 'full' && text !== '') {
    const lines = text.split(/\r?\n/).slice(-OUT_LINES).map(l => mask(l))
    C.out = pushOut(C.out, [`── ${n} ${clip(mask(command), 120)} ──`, ...lines].join('\n'))
    C.isOutDirty = true
  }
}

/** The logs folder for this session's working directory. */
async function logsDir($: Engine, cwd: string): Promise<string | null> {
  const base = await folder($)
  return base === null ? null : `${base}/logs/${slugOf(cwd)}`
}

/** Liveness of a logged process from one listing (R3); unknown when none could be had. */
async function aliveCheck($: Engine, at: number): Promise<Alive> {
  const procs = await procTable($, at).catch(() => null)
  if (procs === null) return () => 'unknown'
  return (pid, created) => procs.some(p => p.pid === pid && (created === null || p.created === created))
}

type LogEntry = { name: string; mtimeMs: number; size: number }
/**
 * One incarnation's files. `log` is the copy to trust (0.7.2, P1: of `.log` / `.b.log`, by pickCopy), or with `lost`
 * the newest copy, every copy having been damaged by a power cut. `logs` and `outs` are every copy there.
 */
type Found = {
  sessionId: string; inc: string; files: string[]; log?: LogEntry; logs: LogEntry[]; outs: LogEntry[]; hasMarker: boolean
  header?: Header; last?: string; lost?: boolean
}

/** The log folder as units, one per incarnation, newest first, headers and last lines read (Q7, V4). */
/** `limit`: how many of the newest logs are read (recovery: SCAN_UNITS; pruning: all, code review r1 #2). */
async function scanLogs($: Engine, limit: number): Promise<Found[]> {
  if (C.dir === '' || !(await $.fs.exists(C.dir))) return []
  const units = new Map<string, Found>()
  for (const en of await $.fs.list(C.dir)) {
    const p = parseLogName(en.name)
    if (p === null) continue
    const key = `${p.sessionId}.${p.inc}`
    const u = units.get(key) ?? { sessionId: p.sessionId, inc: p.inc, files: [], logs: [], outs: [], hasMarker: false }
    u.files.push(en.name)
    const entry = { name: en.name, mtimeMs: en.mtimeMs, size: en.size }
    if (p.kind === 'log') u.logs.push(entry)
    if (p.kind === 'out') u.outs.push(entry)
    if (p.kind === 'marker') u.hasMarker = true
    units.set(key, u)
  }
  const newestOf = (u: Found) => Math.max(...u.logs.map(l => l.mtimeMs))
  const withLog = [...units.values()].filter(u => u.logs.length > 0).sort((a, b) => newestOf(b) - newestOf(a)).slice(0, limit)
  for (const u of withLog) {
    // Each copy's head and tail: the header comes from the head; a NUL in either marks the copy damaged (P1).
    const copies: (Copy & { entry: LogEntry; tail: string })[] = []
    let unread = 0
    for (const l of u.logs) {
      try {
        const head = String(await $.fs.read(`${C.dir}/${l.name}`, { offset: 0, length: 1024 }))
        const tail = String(await $.fs.read(`${C.dir}/${l.name}`, { offset: Math.max(0, l.size - 1024), length: 1024 }))
        copies.push({ name: l.name, text: head + tail, mtimeMs: l.mtimeMs, entry: l, tail })
      } catch {
        // A copy that cannot be read is left out; the other may still be read. It is not known to be damaged, so
        // the unit is never called lost while one is unread (Codex 0.7.2 r1).
        unread++
      }
    }
    const { chosen, lost } = pickCopy(copies)
    const picked = copies.find(c => c === chosen)
    if (picked !== undefined) {
      u.log = picked.entry
      u.header = parseHeader(picked.text.split('\n', 1)[0] ?? '') ?? undefined
      const complete = picked.tail.slice(0, picked.tail.lastIndexOf('\n'))
      u.last = complete.split('\n').pop() ?? ''
    } else {
      // No copy to trust: the newest stands for the unit (sorting, pruning); `lost` when a power cut zeroed them all.
      u.log = [...u.logs].sort((a, b) => b.mtimeMs - a.mtimeMs)[0]
      if (lost && unread === 0) u.lost = true
    }
  }
  // Units without a log (a stray marker or out file) are kept for pruning only.
  return [...withLog, ...[...units.values()].filter(u => u.logs.length === 0)]
}

/**
 * At session start (C3, W2): classify every earlier incarnation; report the newest crash once (a note for Claude, a
 * marker beside that file); then seed this incarnation from an earlier one of the same live process (a reload, Y1).
 */
/**
 * In session.start, before it returns (code review r1 #1): the log's path and header, and its first write, so the
 * first command's RUN line already has a file to go to. Recovery and pruning follow in the background.
 */
async function crashInit($: Engine, cwd: string, sessionId: string, startedAt: number) {
  if (!C.on) return
  const dir = await logsDir($, cwd)
  if (dir === null) return
  C.dir = dir
  C.path = `${dir}/${sessionId}.${S.inc}.log`
  C.outPath = `${dir}/${sessionId}.${S.inc}.out.log`
  C.pathB = `${dir}/${sessionId}.${S.inc}.b.log`
  C.outPathB = `${dir}/${sessionId}.${S.inc}.b.out.log`
  C.header = { sessionId, inc: S.inc, incarnatedAt: startedAt, pid: null, created: null, cwd, seq: 0 }
  await Promise.race([logWrite($), $.clock.sleep(2_000)]).catch(() => undefined)
}

async function crashStart($: Engine, cwd: string, sessionId: string, startedAt: number) {
  if (!C.on || C.dir === '') return
  const dir = C.dir
  if (!S.isWindows) await $.process.run(['/bin/chmod', '700', dir.replace(/\/[^/]+$/, ''), dir], { timeoutMs: 5_000 }).catch(() => undefined)
  const at = await $.clock.now()
  const units = (await scanLogs($, SCAN_UNITS).catch(() => [] as Found[])).filter(u => !(u.sessionId === sessionId && u.inc === S.inc))
  const alive = await aliveCheck($, at)
  const crashed = units
    // An earlier incarnation of this session without a pid is a reload, not a crash we can tell apart.
    .filter(u => !(u.sessionId === sessionId && u.header?.pid == null))
    .filter(u => u.header !== undefined && u.last !== undefined && isCrash(u.header, [u.last], u.hasMarker, u.log!.mtimeMs, at, alive))
    .sort((a, b) => b.header!.incarnatedAt - a.header!.incarnatedAt)[0]
  if (crashed !== undefined) {
    const path = `${dir}/${crashed.log!.name}`
    const got = parseLog(String(await $.fs.read(path).catch(() => '')))
    if (got !== null) {
      const note = recoveryNote({ header: got.header, lines: got.lines, endedAt: crashed.log!.mtimeMs, startedAt, path })
      await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: note }] } }).catch(() => undefined)
      await $.fs.write(`${dir}/${crashed.sessionId}.${crashed.inc}.recovered`, JSON.stringify({ v: 1, by: sessionId, at })).catch(() => undefined)
      if (S.isInteractive) $.ui.toast('chaos-guardian: the last session here crashed; Claude has the log')
    }
  }
  // 0.7.2 (P4): logs a power cut zeroed (every copy) are named once, not passed over in silence. Another session's
  // only (a reload of this one continues its own log), and only with evidence the computer stopped since it was
  // written: it predates the last boot, or with no boot time known it is older than NO_PID_GRACE_MS (Codex r1).
  const stoppedSince = (u: Found) => (S.bootMs !== null ? u.log!.mtimeMs < S.bootMs : at - u.log!.mtimeMs > NO_PID_GRACE_MS)
  // Duplicates across sessions starting together are possible (no atomic create in the file API), as for crash notes.
  const lostUnits = units.filter(u => u.lost === true && !u.hasMarker && u.sessionId !== sessionId && stoppedSince(u)).slice(0, 5)
  if (lostUnits.length > 0) {
    // The markers only once the note is in: a failed append is tried again by the next session (Codex r2).
    const told = await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: lostNote(lostUnits.map(u => u.sessionId)) }] } }).then(() => true, () => false)
    if (told) for (const u of lostUnits) await $.fs.write(`${dir}/${u.sessionId}.${u.inc}.recovered`, JSON.stringify({ v: 1, by: sessionId, at, lost: true })).catch(() => undefined)
    logLine($, `LOST ${lostUnits.map(u => `${u.sessionId.slice(0, 8)}.${u.inc}`).join(' ')}`)
  }
  // A reload of this same process: continue its log (Y1). A new process starts an empty body.
  const root = S.root
  const same = root === null ? [] : units.filter(u => u.sessionId === sessionId && u.header?.pid === root.pid && u.header?.created === root.created)
  const newest = same.sort((a, b) => b.header!.incarnatedAt - a.header!.incarnatedAt)[0]
  if (newest !== undefined) {
    const got = parseLog(String(await $.fs.read(`${dir}/${newest.log!.name}`).catch(() => '')))
    if (got !== null) {
      // Older lines first, their ids tagged; this incarnation's numbering is untouched (code review r2 #1).
      C.lines = [...tagRuns(got.lines, got.header.inc), ...C.lines].slice(-C.cap)
      // Its output file (detail "full") comes along before it goes (code review r4 #1).
      // 0.7.2 (P1): of its two output copies, the newest undamaged one.
      const outCopies: Copy[] = []
      for (const o of newest.outs) outCopies.push({ name: o.name, text: String(await $.fs.read(`${dir}/${o.name}`).catch(() => '')), mtimeMs: o.mtimeMs })
      const outPick = pickOut(outCopies)
      const outName = outPick?.name
      const oldOut = outPick === null ? '' : outPick.text.trimEnd()
      if (oldOut !== '') {
        C.out = [oldOut, ...C.out]
        C.isOutDirty = true
      }
      // Only the copied unit goes; any other incarnation is left to normal pruning (code review r3 #1). An output
      // file that could not be read stays for normal pruning too.
      C.seededFrom = newest.files.filter(f => f !== outName || (oldOut !== '' && C.detail === 'full'))
    }
  }
  // The seeded files go only once their lines are safely in this incarnation's file.
  if (!(await logWrite($))) C.seededFrom = []
  await prune($).catch(() => undefined)
}

/** After recovery (C2, Q7): removes old units beyond the newest 10 and the seeded files, in one process. */
async function prune($: Engine) {
  const at = await $.clock.now()
  const units = await scanLogs($, Number.MAX_SAFE_INTEGER)
  const alive = await aliveCheck($, at)
  const seeded = new Set(C.seededFrom)
  const own = `${C.header?.sessionId}.${S.inc}`
  const list: Unit[] = units
    .filter(u => `${u.sessionId}.${u.inc}` !== own && !u.files.some(f => seeded.has(f)))
    .map(u => ({
      sessionId: u.sessionId, inc: u.inc, files: u.files, incarnatedAt: u.header?.incarnatedAt ?? u.log?.mtimeMs ?? 0,
      isLive: u.header?.pid != null && alive(u.header.pid, u.header.created ?? null) !== false,
      isUnrecoveredCrash: u.header !== undefined && u.last !== undefined && !u.hasMarker && !isClean([u.last]),
    }))
  const mine = new Set([`${own}.log`, `${own}.out.log`, `${own}.b.log`, `${own}.b.out.log`])
  const names = [...pruneNames(list, at), ...C.seededFrom].filter(n => LOG_NAME.test(n) && !mine.has(n))
  if (names.length === 0) return
  const paths = names.map(n => `${C.dir}/${n}`)
  // Paths go as arguments (each name checked against LOG_NAME, and the script checks again); ~60 at most.
  await $.process.run(S.isWindows ? [...argv('rm-files.ps1'), ...paths] : ['/bin/rm', '-f', '--', ...paths], { timeoutMs: 20_000 })
  C.seededFrom = []
}

const MOUSE_HELP = (root: string, isWindows: boolean) => [
  'If the terminal fills with junk text like [<35;80;20M, the terminal still has mouse reporting on: a Claude session',
  'in fullscreen mode turned it on and ended (or froze) without turning it off. Every mouse move then types codes.',
  '',
  '1. Move the mouse off the terminal window first (stops the flood).',
  '2. In that tab, run:',
  isWindows ? `   powershell -NoProfile -File "${root}/sampler/mouse-off.ps1"` : `   sh "${root}/sampler/mouse-off.sh"`,
  '   or, with no file:',
  isWindows
    ? '   Write-Host -NoNewline "`e[?1000l`e[?1002l`e[?1003l`e[?1006l`e[?1015l`e[?1049l`e[?25h"'
    : "   printf '\\033[?1000l\\033[?1002l\\033[?1003l\\033[?1006l\\033[?1015l\\033[?1049l\\033[?25h'",
  '3. Still garbled: type reset (macOS/Linux) or close the tab.',
  '',
  'It happens most when the computer runs out of memory: see the commit figure on the band and /pace.',
].join('\n')

// ── hooks ───────────────────────────────────────────────────────────────────────────────────────────────────────

export const register: Register = (on, options) => {
  S.intervalMs = Math.min(15, Math.max(2, Number(options.intervalMinutes ?? 5) || 5)) * 60_000
  S.showIo = options.showIO === true
  S.showOthers = options.showOtherSessions === true
  S.guardian = options.guardian === true
  S.tellClaude = options.tellClaude !== false
  S.jobAccounting = options.jobAccounting !== false
  S.allowBreakaway = options.allowBreakaway === true
  S.cfg = {
    orphanGraceMs: Math.max(2, Number(options.orphanGraceMinutes ?? 10) || 10) * 60_000,
    idleMs: Math.max(10, Number(options.idleMinutes ?? 30) || 30) * 60_000,
    // 0.7 (M4): automatic (−1/unset) until a profile is known: 300 MB.
    idleMemBytes: idleMemBytes(options.idleMemoryMB, null).bytes,
    threshold: Math.min(100, Math.max(50, Number(options.threshold ?? 90) || 90)),
    sustainedMs: Math.max(2, Number(options.sustainedMinutes ?? 10) || 10) * 60_000,
    protectedNames: parseProtected(String(options.protectedNames ?? '')),
  }
  S.pacing = options.pacing !== false
  // 0 or unset = automatic: 0.7 follows cores and RAM once known (defaultSlots), else one per 8 processors, 2 to 6.
  const slots = Math.round(Number(options.heavySlots ?? 0) || 0)
  S.slotsAuto = slots <= 0
  const pacingCpu = Math.min(100, Math.max(50, Number(options.pacingCpu ?? 85) || 85))
  S.pace = {
    heavySlots: S.slotsAuto ? 2 : Math.min(8, Math.max(1, slots)),
    pacingCpu,
    backgroundHoldMs: Math.min(120, Math.max(5, Number(options.backgroundHoldMinutes ?? 60) || 60)) * 60_000,
    longHoldMs: Math.min(120, Math.max(5, Number(options.longHoldMinutes ?? 15) || 15)) * 60_000,
    headroomCpu: Math.min(pacingCpu, Math.max(0, Number(options.headroomCpu ?? HEADROOM_CPU) || 0)),
    maxWaitMs: Math.min(60, Math.max(2, Number(options.maxWaitMinutes ?? 10) || 10)) * 60_000,
  }
  S.resumeWhenFree = options.resumeWhenFree !== false
  S.closeStrayTests = options.closeStrayTests !== false
  S.resumeAfterMem = options.resumeAfterMemoryStop !== false
  S.heavyList = parseHeavyList(typeof options.heavyCommands === 'string' && options.heavyCommands.trim() ? options.heavyCommands : DEFAULT_HEAVY)
  S.catchScripts = options.catchScripts !== false
  // 0.3: memory guard (C6–C8) and the crash log (C1).
  S.commitLimit = Math.min(95, Math.max(50, Math.round(Number(options.pacingCommit ?? 80) || 80)))
  S.commitWarn = Math.min(99, Math.max(60, S.commitLimit, Math.round(Number(options.commitWarn ?? 90) || 90)))
  const cap = Math.round(Number(options.nodeMemoryCapMB ?? 0) || 0)
  S.nodeCapMB = cap <= 0 ? 0 : Math.min(65_536, Math.max(1024, cap))
  // 0.6 (G1, G6): one process's size (warn, cap) and orphans without the guardian. 0 turns a size off.
  S.closeOrphans = options.closeOrphans !== false
  // 0.7 (M3/M4): −1 or unset follows the RAM once `applyProfile` knows it; until then the 0.6 fixed sizes.
  S.sizeOpts = { warn: options.processWarnGB, cap: options.processCapGB, idle: options.idleMemoryMB }
  const sizes = processSizes(options.processWarnGB, options.processCapGB)
  S.processWarnBytes = sizes.warnBytes
  S.processCapMB = sizes.capMB
  S.warnAuto = sizes.warnAuto
  S.capAuto = sizes.capAuto
  S.idleAuto = idleMemBytes(options.idleMemoryMB, null).auto
  C.on = options.crashLog !== false
  C.detail = options.crashLogDetail === 'full' ? 'full' : 'commands'
  C.cap = Math.min(1000, Math.max(250, Math.round(Number(options.crashLogLines ?? 1000) || 1000)))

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
    const sessionId = await $.session.id()
    await crashInit($, e.cwd, sessionId, at).catch(() => undefined)
    if (!e.isInteractive && !S.pacing) {
      // A headless session without pacing still keeps its crash log.
      void (async () => {
        await discoverRoot($).catch(() => undefined)
        await crashStart($, e.cwd, sessionId, at)
      })().catch(() => undefined)
      return result
    }
    S.record = { v: 1, sessionId, name: baseName(e.cwd), cwd: e.cwd, rootPid: null, rootCreated: null, startedAt: at, heartbeatAt: at, tree: [], load: null, busy: false, busyAt: at }
    if (e.isInteractive) {
      for (const name of ['load', 'guardian', 'pace']) {
        await $.command.register(
          name === 'load'
            ? { name: 'load', description: 'chaos-guardian: CPU and memory of every open Claude Code session' }
            : name === 'guardian'
              ? { name: 'guardian', description: 'chaos-guardian: idle processes in this session and recent closes', argumentHint: '[close <id>|mouse]' }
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
      // The crash log (C3): recovery and pruning in the background, so start is not held up by a folder scan.
      void crashStart($, e.cwd, sessionId, at).catch(() => undefined)
    } else {
      // A headless session paces only; its root is looked for in the background (background claims need it).
      void (async () => {
        await discoverRoot($).catch(() => undefined)
        await crashStart($, e.cwd, sessionId, at)
      })().catch(() => undefined)
    }
    $.clock.after(1_000, () => safeTick($))
    $.clock.every(TICK_MS, () => safeTick($))
    return result
  })

  on('session.end', async ($, e, next) => {
    // A clean end (C1): the log is written once more, awaited, ending in CLEAN-END. /clear keeps the session.
    if (e.reason !== 'clear' && C.on && C.path !== '') {
      C.lines = pushRing(C.lines, lineOf(Date.now(), `CLEAN-END ${e.reason ?? 'exit'}`), C.cap)
      await Promise.race([logWrite($), $.clock.sleep(2_000)]).catch(() => undefined)
    }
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
        // 0.5.1 (R1): a task Claude stopped may leave test workers too.
        if (isOver && e.tool === 'TaskStop') tasksStopped([id], await $.clock.now())
        // 0.6 (G5): the crash note lists background runs that never got this line.
        if (isOver) logLine($, `BGEND ${id} ${e.tool === 'TaskStop' ? 'stopped' : 'done'}`)
        if (isOver) releaseTasks($, [id])
      }
      return ran
    }
    if (tool === 'Write' || tool === 'Edit' || tool === 'NotebookEdit') {
      const ran = await next(e)
      const p = e as unknown as { file_path?: unknown; notebook_path?: unknown }
      const path = typeof p.file_path === 'string' ? p.file_path : typeof p.notebook_path === 'string' ? p.notebook_path : '?'
      logLine($, `EDIT ${tool} ${clip(path, 160)} ${ran.deny !== undefined ? 'refused' : ran.isError === true ? 'error' : 'ok'}`)
      return ran
    }
    if (e.tool !== 'Bash' && e.tool !== 'PowerShell') return next(e)
    const input = e as unknown as { command?: unknown; timeout?: unknown; run_in_background?: unknown }
    const command = typeof input.command === 'string' ? input.command : ''
    const shell = (e.tool === 'Bash' ? 'bash' : 'powershell') as Shell
    const who = typeof e.agentId === 'string' ? ` [agent ${e.agentId.slice(0, 8)}]` : ''
    const bg = input.run_in_background === true ? ' [bg]' : ''
    // 0.6.1 (G9): a Playwright install/uninstall can delete browsers other checkouts use: a note, never a hold.
    await cacheOpNote($, command, shell).catch(() => undefined)
    /** RUN on disk before the command starts (C1), END after; a log failure never touches the call. */
    const logged = async (sent: typeof e, capNote = '') => {
      const n = await logRun($, `${e.tool}${who}${bg}${capNote} ${command}`).catch(() => 0)
      const t0 = Date.now()
      try {
        const ran = await next(sent)
        logEnd($, n, command, ran, Math.round((Date.now() - t0) / 1000))
        await spawnFailureNote($, ran, shell === 'bash').catch(() => undefined)
        await oomNote($, ran).catch(() => undefined)
        await missingBrowserNote($, ran).catch(() => undefined)
        return ran
      } catch (err) {
        logLine($, `END ${n} failed`)
        throw err
      }
    }
    if (!S.pacing || S.isPaceOff || S.record === null) return logged(e)
    let phrase = heavyPhrase(command, shell, S.heavyList)
    // 0.6 (G3): every heavy part is small (named test files with ≤ 2 workers, eslint on a few files).
    let small = phrase !== null && smallRun(command, shell, S.heavyList)
    let fromScript = false
    // 0.5 (F3a): heavy work inside a script the command runs. A failure to look is not heavy. 0.6: a small run's
    // other parts are looked at too; heavy work in a script makes it a normal heavy run.
    if ((phrase === null || small) && S.catchScripts) {
      const found = await scriptPhrase($, command, shell).catch(() => null)
      if (found !== null) {
        phrase = found.phrase
        small = false
        fromScript = true
        logLine($, `PACE script ${found.script}: ${found.phrase}`)
      }
    }
    if (phrase === null) return S.catchScripts && S.isWindows ? lightCall($, e, logged) : logged(e)
    const agent = typeof e.agentId === 'string' ? e.agentId : null
    // 0.6 (G4): a refused command did not run at all; its other parts (an edit, a git add) did not either.
    const parts = fromScript ? '' : otherPartsText(otherParts(command, shell, S.heavyList))
    const denied = (deny: string) => ({ deny: `${deny}${parts}` })
    // 0.5.1 (R3): an uncapped test runner is refused once, before it runs, with the runner's own fix; the next call
    // with that phrase goes through either way. No wait ticket, no quiet window; an idle main loop that never ran it
    // again gets one prompt (R0).
    if (S.tellClaude && DIRECT_RUNNERS.has(phrase) && !S.capAsked.has(phrase) && workerHint(command, shell, phrase, S.cores) !== null) {
      S.capAsked.add(phrase)
      S.hinted.add(phrase)
      const k = workerCap(S.cores)
      if (agent === null) S.resume.cap = { phrase, k }
      logLine($, `PACE cap asked: ${phrase}`)
      return denied(capRefusal(phrase, k, S.cores))
    }
    const timeout = typeof input.timeout === 'number' && input.timeout > 0 ? input.timeout : FG_DEFAULT_TIMEOUT_MS
    // A failure before the command runs refuses it, as a storage failure does (O3; code review r1 #2): heavy work
    // never starts unrecorded. /pace off is the way out if pacing itself is broken.
    const got = await admit($, phrase, agent, timeout, small).catch(
      (): Admission => ({ deny: `chaos-guardian pacing: ${phrase} was not started: pacing failed to check the heavy slot. Carry on with other work and try again later; the user can type /pace allow or /pace off.${agent !== null ? ` ${SUBAGENT_WAIT}` : ''}` }),
    )
    // 0.5.1 (R3): run again after the cap refusal. Admitted, it needs no wake; refused with a wait ticket, the pacing
    // offer resumes it; refused with no ticket (a storage or check failure), the cap wake stays (code review r1 #3).
    if (S.resume.cap?.phrase === phrase && (!('deny' in got) || S.mine.some(c => c.kind === 'wait' && c.phrase === phrase && c.agent === agent))) {
      S.resume.cap = null
    }
    if ('deny' in got) return denied(got.deny)
    // 0.4: let Claude know why it ran past full slots (spare CPU or its wait cap). Never delays the command.
    if (got.note !== undefined && S.tellClaude) {
      void $.session.append({ message: { type: 'user', content: [{ type: 'text', text: got.note }] } }).catch(() => undefined)
    }
    // 0.5 (F4): a test runner with no worker cap on a computer shared by other sessions: one hint per phrase.
    if (S.tellClaude && !S.hinted.has(phrase)) {
      const hint = workerHint(command, shell, phrase, S.cores)
      if (hint !== null) {
        S.hinted.add(phrase)
        void $.session.append({ message: { type: 'user', content: [{ type: 'text', text: hint }] } }).catch(() => undefined)
      }
    }
    // 0.3 (C8): an opt-in heap cap for heavy Node commands.
    const capped = S.nodeCapMB > 0 ? capCommand(command, shell, phrase, S.nodeCapMB) : null
    const sent = capped !== null ? ({ ...e, command: capped } as typeof e) : e
    const capNote = capped !== null ? ` [node cap ${S.nodeCapMB} MB]` : ''
    if (got.id === '') return logged(sent, capNote)
    const inc = S.inc
    S.inFlight.add(got.id)
    if (S.isWindows) S.callCmds.set(got.id, command)
    let ran
    try {
      ran = await logged(sent, capNote)
    } catch (err) {
      finishCall($, got.id, inc, null)
      throw err
    }
    const result = ran.deny === undefined ? (ran.result as { backgroundTaskId?: unknown; backgroundEndsWithFinalResponse?: unknown } | undefined) : undefined
    const taskId = typeof result?.backgroundTaskId === 'string' ? result.backgroundTaskId : null
    // 0.3 (C13 V1): a foreground sub-agent's background shell ends with the agent, and no notification comes.
    finishCall($, got.id, inc, taskId, agent !== null && result?.backgroundEndsWithFinalResponse === true)
    return ran
  }).catch(($, e, next) =>
    // Once the command ran, next(e) replays what that call settled to (nothing runs twice). A failure before it ran
    // refuses it: a Bash/PowerShell call that pacing could not check is not started unrecorded (code review r1 #1, #2).
    next.called || (e.tool !== 'Bash' && e.tool !== 'PowerShell')
      ? next(e)
      : { deny: 'chaos-guardian pacing failed to check this command, so it was not started. Try again later; the user can type /pace off.' },
  )

  // 0.3 (C13 K1): whether the main loop is in a turn, for the record other sessions read (an idle waiter does not
  // block the line, and an idle session can be woken when its slot frees). A sub-agent's end releases its claims.
  on('turn.start', async ($, e, next) => {
    if (e.agentId == null) await setBusy($, true)
    // 0.5.2: a memory warning still waiting for an idle moment reaches the turn that started instead.
    const w = e.agentId == null ? S.resume.memwarn : null
    if (w !== null) {
      S.resume.memwarn = null
      // Awaited, so the note is in the conversation before this turn reads it (Codex code r1 #1); a failed append
      // keeps it for the next idle wake or turn (r2 #1).
      await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: w.text }] } }).catch(() => {
        if (S.resume.memwarn === null) S.resume.memwarn = w
      })
    }
    return next(e)
  })

  // An aborted turn ends here too (the engine: "a hook that heard a turn's start hears its end after it, an aborted
  // run's too"); idle is recorded even when a later hook fails (code review r1 #1).
  on('turn.complete', async ($, e, next) => {
    try {
      return await next(e)
    } finally {
      if (e.agentId == null) {
        logLine($, `TURN-END${e.isAborted ? ' aborted' : ''}`)
        await setBusy($, false)
        wakeIfOffered($)
        // 0.5.1 (R0): a wake that came due while the turn ran goes now; after the offer, which it never overlaps.
        void enqueue(async () => undefined).then(() => resumeStep($)).catch(() => undefined)
      } else if (S.pacing) agentEnded($, e.agentId)
    }
  })

  on('classic.SubagentStop', async ($, e, next) => {
    const result = await next(e)
    if (S.pacing && typeof e.agent_id === 'string') agentEnded($, e.agent_id)
    return result
  })

  // The main loop's Stop lists every background task still running in the session (S5): claims missing from it end.
  on('classic.Stop', async ($, e, next) => {
    // The list's time is when it reached this hook, not when the queued release runs (code review r1 #2).
    const stopAt = await $.clock.now()
    const result = await next(e)
    if (S.pacing) stopListed($, e.background_tasks as StopTask[] | undefined, stopAt)
    return result
  })

  // A background task's notification: the claims of the tasks it reports finished end (D3).
  on('prompt.submit', async ($, e, next) => {
    if (e.origin?.kind === 'task-notification') {
      // 0.5.1 (R1, R2): a stop. Its processes are copied before the release below drops its claim; a memory stop
      // adds one context block (Claude Code's own text is never changed) and a pending wake.
      const stops = stoppedTasks(e.text)
      if (stops.length > 0) {
        const at = await $.clock.now()
        tasksStopped(stops.map(s => s.taskId), at)
        const block = await memoryStopped(stops.filter(s => isMemoryStop(s.summary)), at)
        if (block !== null) {
          logLine($, `MEMSTOP ${stops.map(s => s.taskId).join(',')}`)
          e = { ...e, context: [...(e.context ?? []), block] }
        }
      }
      // 0.6 (G5): finished and stopped tasks end in the crash log whether or not pacing is on.
      const done = finishedTasks(e.text)
      for (const id of new Set([...done, ...stops.map(s => s.taskId)])) logLine($, `BGEND ${id} ${stops.some(s => s.taskId === id) ? 'stopped' : 'done'}`)
      if (S.pacing) {
        const over = lightOverByNotice(S.light, done)
        if (over.length > 0) S.light = S.light.filter(l => !over.includes(l.id))
        releaseTasks($, done)
      }
    }
    // PROMPT is a marker only; its first 80 characters with detail "full" (R6).
    const kind = e.origin?.kind ?? 'user'
    logLine($, `PROMPT ${kind}${C.detail === 'full' && typeof e.text === 'string' ? ` ${clip(e.text, 80)}` : ''}`)
    return next(e)
  })

  on('command.run', { command: 'pace' }, async ($, e) => ({ text: await paceCommand($, e.args) }))

  on('command.run', { command: 'load' }, async $ => ({ text: await loadReport($) }))

  on('command.run', { command: 'guardian' }, async ($, e) => {
    if (e.args.trim() === 'mouse') return { text: MOUSE_HELP($.plugin.root, S.isWindows) }
    const m = e.args.trim().match(/^close\s+(\S+)$/)
    return { text: m ? await closeOne($, m[1] ?? '') : await guardianReport($) }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const root = await read($, rootAtom)
    if (e.props.hasSurvey || S.record === null) return next(e)
    const load = await read($, loadAtom)
    const average = await read($, averageAtom)
    const machine = await read($, machineAtom)
    const commit = await read($, commitAtom)
    const alert = await read($, alertAtom)
    const flags = await read($, flagsAtom)
    const others = await read($, othersAtom)
    const { Box, Text } = $.ui.resolve(e)
    const rows: { text: string; warn: boolean }[] = []
    if (root !== 'pending') rows.push({ text: bandText({ load, average, machine, commit, showIo: S.showIo, isRootKnown: root === 'found' }), warn: false })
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
