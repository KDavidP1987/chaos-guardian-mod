/** One process in a snapshot. `key` is `pid@created`: a pid alone can be reused by a later process. */
export type Proc = {
  pid: number
  ppid: number
  name: string
  /** Creation time as the platform states it (Windows FILETIME ticks; macOS `lstart` text). */
  created: string
  /** The same creation time in epoch ms, for ordering (a child is never older than its parent). */
  createdMs: number
  /** A browser started for automation (--headless, Playwright): never covered by protectedNames. */
  automated?: boolean
  /** CPU time used since the process started, in seconds (user + kernel). */
  cpuSec: number
  /** Share of the whole machine (all cores) over the last interval, 0–100; null on its first sample. */
  cpuPct: number | null
  /** Resident memory in bytes (Windows working set; macOS RSS). */
  mem: number
  /** Bytes read and written since it started (Windows only; null elsewhere). */
  ioRead: number | null
  ioWrite: number | null
  /** Bytes per second over the last interval (Windows only). */
  ioRate: number | null
  /** Since when (epoch ms) it has used no measurable CPU; null while busy or on its first sample. */
  idleSince: number | null
  /** Readings in a row that found it quiet (the first one counts as 1); 0 when busy or unknown. */
  idleCount?: number
}

export type MachinePoint = { at: number; cpu: number | null; mem: number }

/** A process the guardian lists for one live session: idle and heavy. */
export type Flag = { key: string; pid: number; name: string; mem: number; idleSince: number; maybeMcp?: boolean }

/** What the lease holder writes to snapshot.json after each sample. */
export type Snapshot = {
  v: 1
  at: number
  os: 'windows' | 'macos'
  holder: string
  intervalMs: number
  cores: number
  memTotal: number
  memUsed: number
  /** Whole-machine CPU over the interval, 0–100; null on the first sample after a gap. */
  cpu: number | null
  /** Raw counters the next sample needs for the machine CPU delta (Windows). */
  cpuIdleRaw: string | null
  cpuStampRaw: string | null
  procs: Proc[]
  /** The last hour of machine readings, oldest first. */
  history: MachinePoint[]
  /** Idle and heavy processes per live session id. */
  flags: Record<string, Flag[]>
  /** Orphans waiting out their grace: key → first seen (epoch ms), the ended session, consecutive samples seen. */
  orphans: Record<string, { firstSeen: number; from: string; count: number }>
  /** Set while CPU or memory has stayed at or over the threshold for the sustained window. */
  alert: { since: number; cpu: boolean; mem: boolean } | null
  /** The sampler's own cost on this run. */
  cost: { wallMs: number }
}

/** One session's record in the shared folder, one file per slot (session-pulse's pattern). */
export type Slot = {
  v: 1
  sessionId: string
  name: string
  cwd: string
  /** The session's Claude process: pid and creation time, null until found. */
  rootPid: number | null
  rootCreated: string | null
  startedAt: number
  heartbeatAt: number
  endedAt?: number
  /** The keys of every process in its tree at its last reading (orphan detection). */
  tree: string[]
  /** Its share of the machine at the last snapshot it read. */
  load: Load | null
  /**
   * 0.3 (C13 K1): whether the session's main loop is in a turn, and since when that has been so. Absent in older
   * records: read as busy.
   */
  busy?: boolean
  busyAt?: number
}

export type Load = {
  at: number
  cpu: number | null
  mem: number
  memPct: number
  ioRate: number | null
  count: number
  /** 'job': from the session's Windows job (every process it ran, ended ones too); 'tree': sampled processes only. */
  source?: 'job' | 'tree'
}

/** Time-weighted running average since the session started. */
export type Average = { cpuWeighted: number; cpuSeconds: number; memWeighted: number; memSeconds: number; lastAt: number }

/** The sampling lease; `generation` rises on every takeover, and a holder whose generation changed stands down. */
export type Lease = { sessionId: string; renewedAt: number; generation: number }

/**
 * One pacing claim (0.2.0): a heavy command running in the foreground (`fg`) or the background (`bg`), or a
 * refused caller's place in line (`wait`). Never a command line: only the matched phrase.
 */
export type Claim = {
  /** Unique: `<incarnation>-<n>`. */
  id: string
  /** The module incarnation that made it (a reload makes a new one). */
  inc: string
  /** The sub-agent's id; null on the main loop. */
  agent: string | null
  phrase: string
  project: string
  claimAt: number
  kind: 'fg' | 'bg' | 'wait'
  /** fg: when its hold ends without news; wait: when the ticket lapses; bg: unused (0). */
  deadline: number
  /** bg: the engine's background task id. */
  taskId?: string
  /** bg: pid@created of the task's processes, sticky. */
  keys?: string[]
  seenAliveAt?: number | null
  /** bg: since when its liveness is unknown; null or absent while known. */
  unknownSince?: number | null
  convertedAt?: number | null
  /** wait: when the slot was offered to it; its first refusal time is `since`. */
  notifiedAt?: number | null
  since?: number | null
  /** Let through by /pace allow. */
  allowed?: boolean
  /** 0.6 (G3): a small run (a few named test files, ≤ 2 workers; eslint on a few files): weight 0, counted apart. */
  small?: boolean
  /**
   * bg (0.3, C13 Q4): made by a sub-agent whose Bash result said `backgroundEndsWithFinalResponse`: the task ends
   * when that agent finishes, so the agent's end releases it.
   */
  endsWithAgent?: boolean
  /** wait (0.3, C13 R10/W3): the offer of a free slot to this ticket, saved before any wake-up is sent. */
  offerId?: string
  /** `sending`: saved before the wake-up prompt is submitted; `sent`: submitted; `quiet`: told at the next request. */
  offer?: 'sending' | 'sent' | 'quiet'
  /** When the offer was made; any offer ends OFFER_MS after it. */
  offerAt?: number | null
  /** wait (0.5, B1): the limit that refused it last; absent (a 0.4 ticket) reads as `slot`. */
  why?: 'slot' | 'queue' | 'cpu' | 'mem'
  /** wait (0.5, B2): the CPU or commit reading that refused it, 0–100 rounded (cpu/mem only). */
  whyPct?: number
  /** fg (0.5, F3b): a late claim, found by the session's CPU while a light command ran. */
  late?: boolean
  /**
   * bg (0.5.1, R1): pid@created of this task's own processes: its shell (the one direct child of the session root
   * running this command) and that shell's descendants, sticky. Absent when the shell could not be told apart.
   */
  taskKeys?: string[]
}

/** `heavy/slot-NN.json`: every claim of the session holding slot NN; `gen` rises on each takeover. */
export type HeavyFile = { v: 1; sessionId: string; gen: number; claims: Claim[] }

/** A request from an older module incarnation to the current writer (it may not write itself). */
export type PaceSignal =
  | { kind: 'release'; id: string }
  | { kind: 'convert'; id: string; taskId: string | null; at: number; endsWithAgent?: boolean }

/** What the band shows about pacing. */
export type PaceNote = { text: string; at: number; until: number }

declare module 'claude-code' {
  interface PluginState {
    'chaos-guardian': {
      /** 'pending' until the session's Claude process has been looked for; 'none' when it was not found. */
      root: 'pending' | 'found' | 'none'
      load: Load | null
      average: Average | null
      machine: { cpu: number | null; memPct: number; at: number } | null
      alert: Snapshot['alert']
      flags: Flag[]
      others: { name: string; load: Load | null }[]
      /** Pacing: the incarnation allowed to write the heavy file, and requests from older ones (survive reloads). */
      writer: string | null
      signals: PaceSignal[]
      /** Pacing rows for the band (a refusal, a free slot, a storage problem). */
      pace: PaceNote[]
      /** 0.3 (C13 W1): this session's sub-agents that have ended: 24 h, at most 200. */
      endedAgents: { id: string; at: number }[]
      /** 0.3 (C5): the computer's commit share for the band; approx on macOS. */
      commit: { pct: number; approx: boolean } | null
    }
  }
}
