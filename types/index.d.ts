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
    }
  }
}
