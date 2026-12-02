// chaos-guardian 0.3: the crash log (PLAN.md › C1–C3 and dispositions R1–R6, Q1, Q2, Q7, V3, V4, W2, X1, Y1).
// Pure functions only; register.tsx keeps the ring, writes the files and runs recovery.

/** A line of the log is clipped to this many characters (C1). */
export const LINE_MAX = 300
/** The recovery note is clipped to this many characters (C3). */
export const NOTE_MAX = 1_200
/** A header without a process id counts as crashed only when its file is older than this (R3–R5). */
export const NO_PID_GRACE_MS = 10 * 60_000
/** Pruning keeps this many units (one incarnation file with its siblings), plus unrecovered crashes (Q7). */
export const KEEP_UNITS = 10
/** An unrecovered crash is kept for this long, then pruned like any other unit (Q7). */
export const CRASH_KEEP_MS = 30 * 24 * 60 * 60_000
/** At most this many units are looked at for recovery (Q7). */
export const SCAN_UNITS = 50
/** Detail "full": each command's output in `.out.log` keeps its last lines, and the file this much text (C1). */
export const OUT_LINES = 200
export const OUT_MAX_CHARS = 2 * 1024 * 1024

/** File names a log folder may hold; anything else is never read, pruned or built into a path (C2). */
// 0.7.2 (P1): `.b.log` and `.b.out.log` are the second copy of each, written in turn with the first, so a power cut
// that zeroes the file being written leaves the other.
export const LOG_NAME = /^([A-Za-z0-9_-]{1,64})\.([a-z0-9]{1,16})(\.b\.out\.log|\.out\.log|\.b\.log|\.log|\.recovered)$/

// ── names ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** FNV-1a, 32 bits, as 8 hex digits. */
export function fnv1a(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

/** The folder name for a working directory: its basename, sanitized, + the hash of the whole path (C1). */
export function slugOf(cwd: string): string {
  const base = cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
  const clean = base.replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'folder'
  return `${clean}-${fnv1a(cwd)}`
}

/** One log folder entry, from its name: the session id, the incarnation and which file of the unit it is. */
export function parseLogName(name: string): { sessionId: string; inc: string; kind: 'log' | 'out' | 'marker'; copy: 'a' | 'b' } | null {
  const m = name.match(LOG_NAME)
  if (!m) return null
  const ext = m[3]!
  const kind = ext.endsWith('.out.log') ? 'out' : ext.endsWith('.log') ? 'log' : 'marker'
  return { sessionId: m[1]!, inc: m[2]!, kind, copy: ext.startsWith('.b.') ? 'b' : 'a' }
}

// ── copies (0.7.2, P1) ──────────────────────────────────────────────────────────────────────────────────────────

/** The copy (`a` = `.log`, `b` = `.b.log`) the next write goes to: the one the last write did not use. */
export const nextCopy = (seq: number): 'a' | 'b' => (seq % 2 === 1 ? 'a' : 'b')

/** One copy of a log as read back: its text (or a head of it), and when it was written. */
export type Copy = { name: string; text: string; mtimeMs: number }

/** A copy with any NUL in it was cut by a power loss (a log line never holds one): whole or partly zeroed. */
export const isDamaged = (text: string) => text.includes('\0')

/**
 * Which copy to trust (P1): the one with a parsing header and the highest write number, the newer file on a tie.
 * A copy with a NUL in what was read (`text`: its head and tail), or whose header does not parse, is never chosen.
 * `lost` when no copy can be chosen and every copy there is damaged.
 */
export function pickCopy(copies: readonly Copy[]): { chosen: Copy | null; lost: boolean } {
  let best: { c: Copy; seq: number } | null = null
  for (const c of copies) {
    if (isDamaged(c.text)) continue
    const h = parseHeader(c.text.split('\n', 1)[0] ?? '')
    if (h === null) continue
    if (best === null || h.seq > best.seq || (h.seq === best.seq && c.mtimeMs > best.c.mtimeMs)) best = { c, seq: h.seq }
  }
  return { chosen: best?.c ?? null, lost: best === null && copies.length > 0 && copies.every(c => isDamaged(c.text)) }
}

/** The newest output file (`.out.log` / `.b.out.log`) with no NUL in it; these have no header. */
export function pickOut(copies: readonly Copy[]): Copy | null {
  return [...copies].filter(c => c.text !== '' && !isDamaged(c.text)).sort((a, b) => b.mtimeMs - a.mtimeMs)[0] ?? null
}

/** The note for a crash whose log was lost (P4): said once, so a power cut is never silent. */
export function lostNote(sessionIds: readonly string[]): string {
  const ids = sessionIds.slice(0, 3).map(s => s.slice(0, 8)).join(', ')
  const n = sessionIds.length
  return `chaos-guardian: ${n === 1 ? 'an earlier session' : `${n} earlier sessions`} in this folder (${ids}) stopped without a clean exit, and ${n === 1 ? 'its crash log was' : 'their crash logs were'} lost: the computer stopped (a power cut or hard reset) before the file reached the disk, so it was left as zero bytes. There is nothing to recover from ${n === 1 ? 'it' : 'them'}; check the project's own state (git status, handoff notes) instead.`
}

// ── lines ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** `HH:MM:SS.mmm`, local time. */
export function clockOf(ms: number): string {
  const d = new Date(ms)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`
}

/** Newlines become ⏎, other control characters a space; clipped to `max` characters. */
export function clip(text: string, max = LINE_MAX): string {
  const flat = text.replace(/\r?\n/g, '⏎').replace(/[\u0000-\u001f\u007f]/g, ' ')
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

const SECRET_NAME = '[A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL)[A-Za-z0-9_]*'

/**
 * Best-effort masking of secrets before anything is stored (C1, R6): authorization headers, secret-looking flags,
 * `NAME=value` with a secret-looking name, credentials in URLs, and known token shapes. Not a guarantee.
 */
export function mask(text: string): string {
  return text
    .replace(/\b(Authorization\s*[:=]\s*)(?:Bearer\s+|Basic\s+|Token\s+)?[^\s'"]+/gi, '$1***')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/g, '$1***')
    // Long flags only: `-p` means a password to some tools but `mkdir -p dir` to most.
    .replace(/(--[a-z0-9-]*(?:password|passwd|token|secret|api[-_]?key|auth|access[-_]?key)(?:=|\s+))("[^"]*"|'[^']*'|[^\s'"]+)/gi, '$1***')
    .replace(/\bsbp_[A-Za-z0-9]{20,}/g, '***')
    .replace(new RegExp(`\\b(${SECRET_NAME}\\s*=\\s*)("[^"]*"|'[^']*'|[^\\s'";&|]+)`, 'gi'), '$1***')
    .replace(new RegExp(`(\\$env:${SECRET_NAME}\\s*=\\s*)("[^"]*"|'[^']*'|[^\\s;]+)`, 'gi'), '$1***')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s:/@]+:[^\s@/]+@/gi, '$1***@')
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, '***')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, '***')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '***')
    .replace(/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '***')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '***')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '***')
}

/** One stored line: time, then the text masked and clipped (masking runs before clipping, R6). */
export function lineOf(at: number, text: string): string {
  return `${clockOf(at)} ${clip(mask(text), LINE_MAX - 13)}`
}

/** The ring: the newest `cap` lines. */
export function pushRing(lines: readonly string[], line: string, cap: number): string[] {
  const out = [...lines, line]
  return out.length > cap ? out.slice(out.length - cap) : out
}

/** The exit of a call from what the model read: `exit <n>` when the text says so, else ok / error. */
export function exitOf(text: string, isError: boolean): string {
  const m = text.match(/^Exit code (-?\d+)/m)
  return m ? `exit ${m[1]}` : isError ? 'exit error' : 'exit ok'
}

/** The last `n` non-empty lines of an output, joined by ⏎ and clipped (detail "full"). */
export function tailOf(text: string, n: number, max: number): string {
  const lines = text.split(/\r?\n/).filter(l => l.trim() !== '')
  return clip(mask(lines.slice(-n).join('\n')), max)
}

/** The `.out.log` ring: blocks appended, the oldest dropped while the text is over `maxChars`. */
export function pushOut(blocks: readonly string[], block: string, maxChars = OUT_MAX_CHARS): string[] {
  const out = [...blocks, block]
  let size = out.reduce((s, b) => s + b.length + 1, 0)
  while (out.length > 1 && size > maxChars) size -= out.shift()!.length + 1
  return out
}

// ── header ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** `seq`: the write's number (0.7.2, P1), counting from 1; 0 in logs written before 0.7.2. */
export type Header = { sessionId: string; inc: string; incarnatedAt: number; pid: number | null; created: string | null; cwd: string; seq: number }

/** `chaos-guardian crash log v1 · session <id> · inc <inc> · seq <n> · incarnated <ISO ms> · pid <pid|?> <created> · cwd <cwd>` (V3, P1). */
export function headerOf(h: Header): string {
  const proc = h.pid === null ? 'pid ? -' : `pid ${h.pid} ${(h.created ?? '-').replace(/\s+/g, '_')}`
  return `chaos-guardian crash log v1 · session ${h.sessionId} · inc ${h.inc} · seq ${h.seq} · incarnated ${new Date(h.incarnatedAt).toISOString()} · ${proc} · cwd ${clip(h.cwd, 400)}`
}

/** Reads a header; one without `seq` (before 0.7.2) is seq 0. */
export function parseHeader(line: string): Header | null {
  const m = line.match(/^chaos-guardian crash log v1 · session ([A-Za-z0-9_-]{1,64}) · inc ([a-z0-9]{1,16})(?: · seq (\d{1,15}))? · incarnated (\S+) · pid (\?|\d+) (\S+) · cwd (.*)$/)
  if (!m) return null
  const at = Date.parse(m[4]!)
  if (!Number.isFinite(at)) return null
  const pid = m[5] === '?' ? null : Number(m[5])
  return { sessionId: m[1]!, inc: m[2]!, seq: m[3] === undefined ? 0 : Number(m[3]), incarnatedAt: at, pid, created: pid === null || m[6] === '-' ? null : m[6]!.replace(/_/g, ' '), cwd: m[7]! }
}

/** The whole file: header, then the ring, each line ending in a newline. */
export function render(header: Header, lines: readonly string[]): string {
  return `${headerOf(header)}\n${lines.map(l => `${l}\n`).join('')}`
}

/** A file read back: complete lines only (a torn write ends mid-line, R2); null when the header does not parse. */
export function parseLog(text: string): { header: Header; lines: string[] } | null {
  const end = text.lastIndexOf('\n')
  if (end < 0) return null
  const all = text.slice(0, end).split('\n')
  const header = parseHeader(all[0] ?? '')
  // 0.7.2 (P1): a line a power cut zeroed (any NUL in it) is dropped, not shown.
  return header === null ? null : { header, lines: all.slice(1).filter(l => !l.includes('\0')) }
}

const kindOf = (line: string) => line.slice(13).split(' ', 1)[0] ?? ''

/** A log that ended cleanly: its last line is CLEAN-END. */
export const isClean = (lines: readonly string[]) => lines.length > 0 && kindOf(lines[lines.length - 1]!) === 'CLEAN-END'

/**
 * A seeded body's RUN/END ids, tagged with its incarnation (`RUN 3` → `RUN aaa1:3`), so they never collide with
 * this incarnation's numbers, which a running command already holds (Y1; code review r2 #1). Already-tagged ids stay.
 */
export function tagRuns(lines: readonly string[], inc: string): string[] {
  return lines.map(l => l.slice(0, 13) + l.slice(13).replace(/^(RUN|END) (\d+) /, (_, k: string, n: string) => `${k} ${inc}:${n} `))
}

/** RUN lines with no END of the same id: what was running when the log stopped (V4). */
export function inFlight(lines: readonly string[]): string[] {
  const ended = new Set<string>()
  for (const l of lines) {
    const m = l.slice(13).match(/^END (\S+) /)
    if (m) ended.add(m[1]!)
  }
  return lines.filter(l => {
    const m = l.slice(13).match(/^RUN (\S+) /)
    return m !== null && !ended.has(m[1]!)
  })
}

/**
 * 0.6 (G5): background runs still going when the log stopped: the RUN line of each `END <n> started bg <task>` with
 * no later `BGEND <task>`. A background start's END comes at once, so `inFlight` never lists it.
 */
export function bgInFlight(lines: readonly string[]): string[] {
  // In order: a start opens its task id, a later BGEND closes what is open then; a start after it opens again.
  const runs = new Map<string, string>()
  const open = new Map<string, string[]>()
  for (const l of lines) {
    const body = l.slice(13)
    const r = body.match(/^RUN (\S+) /)
    if (r) runs.set(r[1]!, l)
    const e = body.match(/^END (\S+) started bg (\S+)/)
    if (e) open.set(e[2]!, [...(open.get(e[2]!) ?? []), runs.get(e[1]!) ?? l])
    const b = body.match(/^BGEND (\S+)/)
    if (b) open.delete(b[1]!)
  }
  return [...open.values()].flat()
}

// ── recovery ────────────────────────────────────────────────────────────────────────────────────────────────────

/** Whether a process (pid + creation time) is alive now; `unknown` when no listing could be had. */
export type Alive = (pid: number, created: string | null) => boolean | 'unknown'

/**
 * Whether one incarnation's log is a crash (R3–R5, W2, X1): not cleanly ended, not already recovered, and its
 * process is gone. A header without a pid counts only once the file is older than NO_PID_GRACE_MS. When liveness
 * cannot be known, it is not called a crash (a live session is never reported).
 */
export function isCrash(header: Header, lines: readonly string[], hasMarker: boolean, mtimeMs: number, at: number, alive: Alive): boolean {
  if (hasMarker || isClean(lines)) return false
  if (header.pid === null) return at - mtimeMs > NO_PID_GRACE_MS
  return alive(header.pid, header.created) === false
}

/** The note for the next session (C3): when it stopped, what was running, the last steps; ≤ NOTE_MAX chars. */
export function recoveryNote(o: { header: Header; lines: readonly string[]; endedAt: number; startedAt: number; path: string }): string {
  const running = inFlight(o.lines)
  const steps = o.lines.slice(-10).map(l => clip(l, 160))
  const mem = [...o.lines].reverse().find(l => kindOf(l) === 'MEM')
  const ago = Math.max(0, Math.round((o.startedAt - o.endedAt) / 60_000))
  const head = `chaos-guardian: the previous session in this folder (${o.header.sessionId.slice(0, 8)}) ended without a clean exit at ${clockOf(o.endedAt).slice(0, 8)} (${ago} min before this one started).`
  const bg = bgInFlight(o.lines)
  const run = ` Still running when it stopped: ${running.length > 0 ? running.slice(-3).map(l => clip(l, 200)).join(' | ') : 'nothing'}.` +
    (bg.length > 0 ? ` Background runs still going then (their output may be cut off; rerun them if they matter): ${bg.slice(-3).map(l => clip(l, 160)).join(' | ')}.` : '')
  const tail = `${mem ? ` Memory at the end: ${clip(mem.slice(13), 40)}.` : ''} Full log: ${o.path}. If the terminal filled with junk text, that was mouse reporting left on: see /guardian mouse.`
  let body = ` Last steps: ${steps.join(' | ')}.`
  // The steps give way first, so the running command, the path and the mouse hint always fit.
  while (head.length + run.length + body.length + tail.length > NOTE_MAX && steps.length > 0) {
    steps.shift()
    body = steps.length > 0 ? ` Last steps: ${steps.join(' | ')}.` : ''
  }
  return clip(head + run + body + tail, NOTE_MAX)
}

// ── pruning ─────────────────────────────────────────────────────────────────────────────────────────────────────

export type Unit = { sessionId: string; inc: string; files: string[]; incarnatedAt: number; isUnrecoveredCrash: boolean; isLive: boolean }

/** File names to delete (Q7, X1): beyond the newest KEEP_UNITS units, never a live one, and crashes up to 30 days. */
export function pruneNames(units: readonly Unit[], at: number): string[] {
  const sorted = [...units].sort((a, b) => b.incarnatedAt - a.incarnatedAt)
  const out: string[] = []
  sorted.forEach((u, i) => {
    if (i < KEEP_UNITS || u.isLive) return
    if (u.isUnrecoveredCrash && at - u.incarnatedAt < CRASH_KEEP_MS) return
    out.push(...u.files)
  })
  return out.filter(n => LOG_NAME.test(n))
}
