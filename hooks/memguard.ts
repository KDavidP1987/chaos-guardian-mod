// chaos-guardian 0.3: commit memory, the commit gate, the early warning and the Node memory cap.
// Pure functions only; register.tsx runs the scripts and keeps the state (PLAN.md › C5–C8, R11, R12).

/** How far below a limit commit must fall before a held wait clears or a warning re-arms (C6, C7). */
export const COMMIT_HYSTERESIS = 5
/** A commit reading older than this is no reading (R11). */
export const COMMIT_STALE_MS = 60_000

const DECIMAL = /^\d{1,20}$/

/** Windows FILETIME ticks (100 ns since 1601) to epoch ms; null when not a decimal string. */
export function filetimeMs(t: unknown): number | null {
  if (typeof t !== 'string' || !DECIMAL.test(t)) return null
  return Math.round(Number(BigInt(t) / 10_000n) - 11_644_473_600_000)
}

/**
 * Committed share of the commit limit (RAM + page file) in percent, or null when the counters cannot be trusted
 * (R11): both decimal strings, a limit above zero, committed no more than twice the limit; clamped to 0–100.
 */
export function commitPct(committed: unknown, limit: unknown): number | null {
  if (typeof committed !== 'string' || typeof limit !== 'string' || !DECIMAL.test(committed) || !DECIMAL.test(limit)) return null
  const c = BigInt(committed)
  const l = BigInt(limit)
  if (l <= 0n || c > 2n * l) return null
  // Basis points in BigInt first, so 20-digit counters keep their precision.
  const bp = Number((c * 10_000n) / l) / 100
  return Math.min(100, Math.max(0, bp))
}

/** The commit share from a keeper reading, null when absent (older keepers), invalid, or stale by its own time. */
export function keeperCommit(reading: { t: string; cBytes?: string | null; cLimit?: string | null } | null, at: number): number | null {
  if (reading === null) return null
  const when = filetimeMs(reading.t)
  if (when === null || at - when > COMMIT_STALE_MS || when - at > COMMIT_STALE_MS) return null
  return commitPct(reading.cBytes, reading.cLimit)
}

/** sampler/mem-now-windows.ps1: one JSON line `{ v: 1, cBytes, cLimit }`. */
export function parseMemNowWindows(text: string): number | null {
  try {
    const o = JSON.parse(text.trim()) as Record<string, unknown>
    return o.v === 1 ? commitPct(o.cBytes, o.cLimit) : null
  } catch {
    return null
  }
}

/**
 * sampler/mem-now-macos.sh: `free <percent>` (memory_pressure's system-wide free share) and
 * `swap <usedMB> <totalMB>`. macOS has no commit limit: the share is 100 − free, and swap above three quarters
 * full counts as at least `floor` (the gate), so a machine deep in swap is held (C5). Approximate.
 */
export function parseMemNowMac(text: string, floor: number): number | null {
  const free = text.match(/^free\s+(\d+(?:\.\d+)?)\s*$/m)
  if (!free) return null
  const f = Number(free[1])
  if (!Number.isFinite(f) || f < 0 || f > 100) return null
  let pct = 100 - f
  const swap = text.match(/^swap\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s*$/m)
  if (swap) {
    const used = Number(swap[1])
    const total = Number(swap[2])
    if (total > 0 && used / total > 0.75) pct = Math.max(pct, floor)
  }
  return Math.min(100, Math.max(0, pct))
}

/** The commit gate (C6): refuse a heavy command at or above the limit; a missing reading never refuses. */
export const isCommitHigh = (pct: number | null, limit: number) => pct !== null && pct >= limit

/** A commit wait clears once commit is the hysteresis below the limit (C6). */
export const isCommitClear = (pct: number | null, limit: number) => pct === null || pct < limit - COMMIT_HYSTERESIS

/**
 * The early warning (C7): fires once on crossing `warnAt`, re-arms below `warnAt − 5`. Returns whether to warn now
 * and the new armed state; a missing reading changes nothing.
 */
export function warnStep(isArmed: boolean, pct: number | null, warnAt: number): { warn: boolean; armed: boolean } {
  if (pct === null) return { warn: false, armed: isArmed }
  if (isArmed && pct >= warnAt) return { warn: true, armed: false }
  if (!isArmed && pct < warnAt - COMMIT_HYSTERESIS) return { warn: false, armed: true }
  return { warn: false, armed: isArmed }
}

/**
 * Heavy phrases that run Node, which the memory cap applies to (C8). Others (cargo, go, docker…) never; Bun is
 * left out because it does not read NODE_OPTIONS.
 */
const NODE_PHRASE = /^(vitest|jest|mocha|playwright test|stryker|node --test|next build|vite build|tsc|webpack|eslint|(npm|pnpm|yarn)( run)? [\w:.-]+)$/

/**
 * 0.5.2: exit codes Windows gives a process that could not start for lack of memory: Git Bash's fork failure (66),
 * STATUS_NO_MEMORY (0xC0000017) and STATUS_DLL_INIT_FAILED (0xC0000142), signed or not.
 */
const SPAWN_FAIL = new Set(['66', '-1073741801', '3221225495', '-1073741502', '3221225794'])

/**
 * 0.5.2: whether a tool result reads as "the shell could not start a process": one of those codes and no other
 * output (12-01: every Bash call, even `echo`, exited 66 with nothing printed at 93% commit).
 */
export function isSpawnFailure(text: string): boolean {
  const m = /^Exit code (-?\d+)\s*([\s\S]*)$/.exec(text.trim())
  return m !== null && SPAWN_FAIL.has(m[1]!) && m[2]!.trim() === ''
}

/** 0.5.2: what Claude reads after such a failure; `pct` is the commit reading, if any. */
export function spawnFailureText(code: string, pct: number | null, limit: number, isBash: boolean): string {
  const now = pct === null ? 'the memory reading is not available' : `memory is ${Math.round(pct)}% committed (limit ${limit}%)`
  return `chaos-guardian: this command ended with exit ${code} and printed nothing. On Windows that means a new process could not start, almost always because the computer's memory (RAM + page file) is exhausted; ${now}. It is not a broken ${isBash ? 'Bash' : 'shell'}: do not retry it and do not switch to ${isBash ? 'PowerShell' : 'another shell'}, which needs memory too. Stop starting commands, stop background runs you do not need (TaskStop), and tell the user; chaos-guardian notes here when memory is back under the limit.`
}

/** 0.5.2: the code of a result `isSpawnFailure` accepted. */
export const exitCodeOf = (text: string) => /^Exit code (-?\d+)/.exec(text.trim())?.[1] ?? '?'

/**
 * 0.5.2: the memory warning's biggest-process line: processes with a size (a 0-byte row is a listing that gave no
 * size, not a process using none), each with the session that owns it when one does.
 */
export function topUsers<P extends { mem: number }>(procs: readonly P[], n: number, ownerOf: (p: P) => string | null, fmt: (p: P) => string): string {
  return [...procs].filter(p => p.mem > 0).sort((a, b) => b.mem - a.mem).slice(0, n)
    .map(p => { const o = ownerOf(p); return o === null ? fmt(p) : `${fmt(p)} [${o}]` }).join(', ')
}

export const isNodePhrase = (phrase: string) => NODE_PHRASE.test(phrase)

// ── one process too big (0.6, G1) ───────────────────────────────────────────────────────────────────────────────

// ── the computer's own size (0.7, M1-M4) ────────────────────────────────────────────────────────────────────────

export const GIB = 1024 ** 3

/** The computer the session runs on: logical processors and visible physical RAM in bytes. */
export type Profile = { cores: number; ramBytes: number }

/**
 * 0.7 (M1, p2 #2): a profile only when both values are usable: `cores` an integer ≥ 1 and `memTotal` a finite
 * number of at least 1 GiB. Anything else is no profile, and the fixed fallbacks apply.
 */
export function asProfile(cores: unknown, memTotal: unknown): Profile | null {
  if (typeof cores !== 'number' || !Number.isInteger(cores) || cores < 1) return null
  if (typeof memTotal !== 'number' || !Number.isFinite(memTotal) || memTotal < GIB) return null
  return { cores, ramBytes: memTotal }
}

/** A size setting as the person set it: automatic (unset, −1, any negative or unreadable value), off (0), or fixed. */
export type SizeSetting = { kind: 'auto' } | { kind: 'off' } | { kind: 'fixed'; value: number }

/** 0.7: reads a size setting; a fixed value is clamped to `min`–`max`. No `||` fallback: 0 must stay off. */
export function sizeSetting(v: unknown, min: number, max: number): SizeSetting {
  if (v === undefined || v === null || v === '') return { kind: 'auto' }
  const n = Number(v)
  if (!Number.isFinite(n) || n < 0) return { kind: 'auto' }
  if (n === 0) return { kind: 'off' }
  return { kind: 'fixed', value: Math.min(max, Math.max(min, n)) }
}

/** Fixed fallbacks when the computer's size is not known (the 0.6 defaults). */
export const FALLBACK_WARN_GB = 8
export const FALLBACK_CAP_GB = 16
export const FALLBACK_IDLE_MB = 300

/** 0.7 (M3): automatic sizes from the RAM: warning 12.5 % (≥ 2 GiB), cap 25 % (≥ 4 GiB), whole GiB, nearest. */
export function autoSizesGB(ramBytes: number | null): { warn: number; cap: number } {
  if (ramBytes === null) return { warn: FALLBACK_WARN_GB, cap: FALLBACK_CAP_GB }
  const gib = ramBytes / GIB
  return { warn: Math.min(1024, Math.max(2, Math.round(gib * 0.125))), cap: Math.min(1024, Math.max(4, Math.round(gib * 0.25))) }
}

/**
 * The settings `processWarnGB` and `processCapGB` as bytes and MB. Automatic (the 0.7 default, −1) follows the RAM
 * (`autoSizesGB`), or 8 / 16 GB with no profile. 0 turns either off; a fixed value is clamped to 1–1024 GB; a cap is
 * never below the warning size.
 */
export function processSizes(warnGB: unknown, capGB: unknown, ramBytes: number | null = null): {
  warnBytes: number; capMB: number; warnAuto: boolean; capAuto: boolean
} {
  const auto = autoSizesGB(ramBytes)
  const pick = (s: SizeSetting, d: number) => (s.kind === 'auto' ? d : s.kind === 'off' ? 0 : s.value)
  const ws = sizeSetting(warnGB, 1, 1024)
  const cs = sizeSetting(capGB, 1, 1024)
  const warn = pick(ws, auto.warn)
  let cap = pick(cs, auto.cap)
  if (cap > 0 && warn > 0 && cap < warn) cap = warn
  return { warnBytes: Math.round(warn * GIB), capMB: Math.round(cap * 1024), warnAuto: ws.kind === 'auto', capAuto: cs.kind === 'auto' }
}

/**
 * 0.7 (M4): the idle flag's memory floor in bytes. Automatic: max(300 MB, 0.5 % of RAM), or 300 MB with no profile.
 * 0 → the 50 MB floor (as before 0.7); a fixed value is clamped to 50 MB–64 GB.
 */
export function idleMemBytes(setting: unknown, ramBytes: number | null): { bytes: number; auto: boolean } {
  const s = sizeSetting(setting, 50, 65_536)
  const mb = s.kind === 'auto'
    ? (ramBytes === null ? FALLBACK_IDLE_MB : Math.max(FALLBACK_IDLE_MB, Math.round((ramBytes * 0.005) / 1024 ** 2)))
    : s.kind === 'off' ? 50 : s.value
  return { bytes: Math.round(mb * 1024 ** 2), auto: s.kind === 'auto' }
}

/** One big process a reading or a snapshot reports: its key (pid, or pid@created) and its size in bytes. */
export type Big = { key: string; pid: number; bytes: number }

/**
 * Which big processes to tell about now: at or over `warnBytes`, not told before while they lived. `told` comes back
 * keeping only the keys still present (a process that left can be told again if its key returns, e.g. pid reuse).
 */
export function bigToTell(bigs: readonly Big[], live: ReadonlySet<string>, told: ReadonlySet<string>, warnBytes: number): { tell: Big[]; told: Set<string> } {
  const kept = new Set([...told].filter(k => live.has(k)))
  if (!(warnBytes > 0)) return { tell: [], told: kept }
  const tell = bigs.filter(b => b.bytes >= warnBytes && !kept.has(b.key)).sort((a, b) => b.bytes - a.bytes)
  for (const b of tell) kept.add(b.key)
  return { tell, told: kept }
}

const gbText = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`

/** What Claude reads about a big process of its own session. `name` and `what` (the run it belongs to) when known. */
export function bigText(b: Big, name: string | null, what: string | null, capMB: number, isWindows: boolean): string {
  const who = `${name ?? 'a process'} (pid ${b.pid})${what ? `, part of ${what},` : ''}`
  const cap = isWindows && capMB > 0
    ? ` chaos-guardian's per-process cap is ${gbText(capMB * 1024 ** 2)}: past it the process's next allocation fails and it ends with an out-of-memory error, while the rest of the computer stays up.`
    : ''
  return `chaos-guardian: ${who} started by this session holds ${gbText(b.bytes)} of memory, far more than a normal test or build process. That is usually a leak: databases, browsers or servers a test opens and never closes (in-memory and wasm databases are outside the Node heap, so a heap cap does not stop them), caches that never empty, or growing arrays.${cap} Stop the run that owns it now (TaskStop for a background run) unless the user wants it, then find the leak or rerun with fewer workers. Tell the user what you found.`
}

/** The toast for the person. */
export const bigToast = (b: Big, name: string | null) => `chaos-guardian: ${name ?? 'a process'} (pid ${b.pid}) in this session holds ${gbText(b.bytes)} of memory`

/** An allocation the operating system refused (what a per-process cap causes), in Node, wasm, C++ or Python. */
const OOM_ALLOC = /Array buffer allocation failed|Unable to grow instance memory|Fatal process out of memory|ERR_MEMORY_ALLOCATION_FAILED|std::bad_alloc|\bMemoryError\b|WebAssembly\.Memory\(\): could not allocate/
/** Node's own heap limit (V8's old space), which no cap of chaos-guardian sets unless nodeMemoryCapMB is on. */
const OOM_HEAP = /JavaScript heap out of memory|Reached heap limit/

/** 'alloc' (a refused allocation), 'heap' (Node's heap limit) or null. */
export const oomKind = (text: string): 'alloc' | 'heap' | null => (OOM_ALLOC.test(text) ? 'alloc' : OOM_HEAP.test(text) ? 'heap' : null)

/** What Claude reads after a command whose output shows a process running out of memory. */
export function oomText(kind: 'alloc' | 'heap', capMB: number, isWindows: boolean): string {
  const where = kind === 'heap'
    ? " at Node's heap limit (its default, or --max-old-space-size)"
    : isWindows && capMB > 0
      ? `, most likely at chaos-guardian's per-process cap (${gbText(capMB * 1024 ** 2)}), which stops one runaway process before it fills the computer's memory`
      : ''
  const raise = kind === 'alloc' && isWindows && capMB > 0
    ? ' If the user needs more for this one run, they can raise processCapGB in /plugin › chaos-guardian settings (it applies at the next session start).'
    : ''
  return `chaos-guardian: a process in this command ran out of memory${where}. Running it again unchanged will fail the same way. Look for what grows without bound (databases, browsers or servers a test opens and never closes, caches, large arrays) and fix that, or run a smaller part.${raise}`
}

const CAPPED = /max[-_]old[-_]space[-_]size/

/**
 * The command with a Node heap cap of `mb` for every Node process it starts (C8, R12), or null to leave it as it
 * is: cap off, not a Node phrase, or a cap already in the command.
 * Bash and PowerShell alike: a statement ahead of the command that sets NODE_OPTIONS (neither tool keeps shell
 * state between calls, so nothing outlives the call). No wrapper: a `try/finally` would make the restore the last
 * statement and could turn a failed run into a success (Codex r3 #2). Measured 11-29: with the prefix a failing
 * `node` still fails exactly as without it. An existing NODE_OPTIONS is kept after the cap; one that already caps
 * is left alone at run time.
 */
export function capCommand(command: string, shell: 'bash' | 'powershell', phrase: string, mb: number): string | null {
  if (!(mb >= 1024) || !isNodePhrase(phrase) || CAPPED.test(command)) return null
  const flag = `--max-old-space-size=${Math.round(mb)}`
  if (shell === 'bash') {
    return `case "\${NODE_OPTIONS:-}" in *max-old-space-size*|*max_old_space_size*) ;; *) export NODE_OPTIONS="${flag}\${NODE_OPTIONS:+ \$NODE_OPTIONS}" ;; esac; ${command}`
  }
  return `if ("$env:NODE_OPTIONS" -notmatch 'max[-_]old[-_]space[-_]size') { $env:NODE_OPTIONS = ("${flag} " + $env:NODE_OPTIONS).Trim() }; ${command}`
}
