// chaos-guardian 0.5.1: no session stalls on resources (PLAN.md › 0.5.1, R0–R3). Pure parts: parsing, decisions
// and texts. The engine calls live in register.tsx.

/** Background tasks a notification reports ended by a stop (status killed or stopped), with their summary. */
export function stoppedTasks(text: string): { taskId: string; summary: string }[] {
  const out: { taskId: string; summary: string }[] = []
  for (const b of text.match(/<task-notification>[\s\S]*?<\/task-notification>/g) ?? []) {
    const id = b.match(/<task-id>\s*([A-Za-z0-9_-]{1,64})\s*<\/task-id>/)?.[1]
    const status = b.match(/<status>\s*([a-z_]+)\s*<\/status>/i)?.[1]?.toLowerCase()
    if (id === undefined || (status !== 'killed' && status !== 'stopped')) continue
    out.push({ taskId: id, summary: (b.match(/<summary>([\s\S]*?)<\/summary>/)?.[1] ?? '').trim() })
  }
  return out
}

/** Whether a stop's summary says Claude Code stopped it because the computer ran low on memory. */
export const isMemoryStop = (summary: string) => /\b(running|ran|is) low on memory\b|\bout of memory\b/i.test(summary)

/** The command's own label from a summary (`Background command "X" was stopped …` → X), clipped; else ''. */
export function stopLabel(summary: string): string {
  const m = summary.match(/"([^"]{1,200})"/)
  const t = (m?.[1] ?? '').trim()
  return t.length <= 80 ? t : `${t.slice(0, 79)}…`
}

/** Memory stops of this session in the last hour, the new one included: 1, 2, 3, … */
export const stopsInHour = (times: readonly number[], at: number) => times.filter(t => t <= at && at - t < 60 * 60_000).length

/** R2: the wait after a memory stop before a resume: 2 min for the first in an hour, 5 for the second, then 15. */
export const memstopBackoffMs = (n: number) => (n <= 1 ? 2 : n === 2 ? 5 : 15) * 60_000

/** The worker cap to suggest: a quarter of the logical processors (at least 2); halved from the second stop. */
export function workerCap(cores: number, n = 1): number {
  const k = Math.max(2, Math.round((Number.isFinite(cores) && cores > 0 ? cores : 8) / 4))
  return n >= 2 ? Math.max(2, Math.floor(k / 2)) : k
}

/** How a runner is capped, in its own words. */
export function capFix(phrase: string, k: number): string {
  if (phrase === 'playwright test') return `\`--workers=${k}\``
  if (phrase === 'pytest') return `\`-n ${k}\``
  if (phrase === 'vitest' || phrase === 'jest') return `\`--maxWorkers=${k}\``
  return `a worker cap of ${k} (\`--maxWorkers=${k}\` for Vitest or Jest, \`--workers=${k}\` for Playwright)`
}

/** The direct runner phrases R3 refuses once when uncapped (a script's runner is unknown, so scripts only get a note). */
export const DIRECT_RUNNERS: ReadonlySet<string> = new Set(['vitest', 'jest', 'playwright test', 'pytest'])

/**
 * R4: the light calls that hold a late claim: of the calls running at its start (`lateCalls`), those still
 * running; every running call for an adopted claim (null: its calls are unknown).
 */
export const lateCallCount = (lateCalls: readonly string[] | null, light: readonly { id: string }[]) =>
  lateCalls === null ? light.length : light.filter(l => lateCalls.includes(l.id)).length

/**
 * R1 (code review r1 #1): pieces of a command's text to find its own shell by. Claude Code runs each call in a shell
 * whose command line carries the text, with quotes and backslashes escaped; the pieces are the runs between those
 * characters, 8+ characters long, the longest 3, each at most 120. None: the task cannot be found (nothing closed).
 */
export function taskNeedles(command: string): string[] {
  const parts = command.split(/['"\\\r\n`]+/).map(s => s.trim()).filter(s => s.length >= 8)
  return [...new Set(parts)].sort((a, b) => b.length - a.length).slice(0, 3).map(s => s.slice(0, 120))
}

/** Epoch ms as Windows FILETIME ticks (100 ns since 1601), as text. */
export const filetimeOf = (ms: number) => String((BigInt(Math.max(0, Math.floor(ms))) + 11_644_473_600_000n) * 10_000n)

/** Wait after a stop before the stray check, so the stopped tree has finished exiting what it will. */
export const STRAY_DELAY_MS = 30_000
/** A memory stop with no memory reading for this long past its earliest time wakes with the cautious text. */
export const NO_READING_MS = 10 * 60_000
/** Cautious wakes are re-armed this far apart, at most this many per stop. */
export const CAUTIOUS_REARM_MS = 15 * 60_000
export const CAUTIOUS_MAX = 3
/** Memory that stays high this long past the earliest time: one wake that tells Claude to tell the user. */
export const HIGH_TELL_MS = 30 * 60_000

export type MemStop = {
  labels: string[]
  taskIds: string[]
  stoppedAt: number
  earliest: number
  /** Stops in the hour, this one included. */
  n: number
  k: number
  /** First tick past `earliest` with no reading; null while readings come. */
  noReadingSince: number | null
  highSince: number | null
  cautious: number
  toldHigh: boolean
}

export type ResumeDecision = 'wait' | 'clear' | 'cautious' | 'tell-high'

/**
 * R2: what to do with a pending memory stop now. `reading` is a fresh commit share (≤ 15 s old) or null; `limit` the
 * pacing commit limit (a resume needs `limit − 5`, the line under which a refused heavy command is offered again).
 * `straysPending`: the stray check for its tasks has not run yet.
 */
export function memstopDecision(m: MemStop, at: number, reading: number | null, limit: number, straysPending: boolean): ResumeDecision {
  if (at < m.earliest || straysPending) return 'wait'
  if (reading === null) return m.noReadingSince !== null && at - m.noReadingSince >= NO_READING_MS ? 'cautious' : 'wait'
  if (reading < limit - 5) return 'clear'
  return !m.toldHigh && m.highSince !== null && at - m.highSince >= HIGH_TELL_MS ? 'tell-high' : 'wait'
}

/** Folds a decision's reading into the stop's timers (called before memstopDecision each check). */
export function memstopObserve(m: MemStop, at: number, reading: number | null, limit: number): MemStop {
  if (at < m.earliest) return m
  return {
    ...m,
    noReadingSince: reading === null ? (m.noReadingSince ?? at) : null,
    highSince: reading !== null && reading >= limit - 5 ? (m.highSince ?? at) : null,
  }
}

export type Stray = { pid: number; name: string; mem: number; result: string }

const gb = (b: number) => `${(b / 1024 ** 3).toFixed(1)} GB`

/** One line naming closed (or found) stray test workers and the memory they held; '' when none. */
export function strayLine(strays: readonly Stray[], closed: boolean): string {
  const hit = strays.filter(s => (closed ? s.result === 'closed' : s.result === 'found'))
  if (hit.length === 0) return ''
  const total = hit.reduce((s, x) => s + x.mem, 0)
  const list = hit.slice(0, 8).map(s => `${s.name} ${s.pid} (${gb(s.mem)})`).join(', ')
  const more = hit.length > 8 ? ` and ${hit.length - 8} more` : ''
  // 0.6 (G2): the whole leftover tree (drivers too), not only test workers.
  return closed
    ? `chaos-guardian closed ${hit.length} leftover process${hit.length > 1 ? 'es' : ''} the stopped command left running, ${gb(total)} in all: ${list}${more}.`
    : `The stopped command left ${hit.length} process${hit.length > 1 ? 'es' : ''} running, ${gb(total)} in all: ${list}${more}. End them before running it again (/guardian close <pid>, or Stop-Process -Id <pid>).`
}

const what = (labels: readonly string[]) => (labels.length > 0 ? labels.map(l => `"${l}"`).join(', ') : 'a background command')

/** The context added to Claude Code's own low-memory notification (never a rewrite of it). */
export function memstopContext(k: number, after: number): string {
  return `chaos-guardian: this session's user has chaos-guardian's "Resume after a memory stop" setting on, so running this again does not need the user's word. Do not run it yet: carry on with other work that needs no heavy command. chaos-guardian will start a turn here when the computer's memory is clear (in about ${Math.round(after / 60_000)} min or later), and then you run it again with a worker cap of ${k}.`
}

/** The prompt that resumes the work once memory is clear. */
export function memstopResumeText(m: MemStop, at: number, commit: number, strays: string): string {
  const ago = Math.max(1, Math.round((at - m.stoppedAt) / 60_000))
  const nth = m.n === 3 ? '3rd' : `${m.n}th`
  return `chaos-guardian: ${what(m.labels)} was stopped ${ago} min ago because the computer ran low on memory. Memory is clear now (commit ${Math.round(commit)} %).${strays ? ` ${strays}` : ''} Run it again now with a worker cap of ${m.k} (${capFix('', m.k)}), then carry on with the work. Stop only for the user's decisions, or when the work is done.${m.n >= 3 ? ` This is the ${nth} memory stop in an hour: keep heavy commands to one at a time.` : ''}`
}

/** The prompt when memory cannot be read: check first, rerun only under the line. */
export function memstopCautiousText(m: MemStop, limit: number, isWindows: boolean, last: boolean): string {
  const check = isWindows
    ? '`powershell -NoProfile -Command "$m=Get-CimInstance Win32_PerfRawData_PerfOS_Memory; [math]::Round(100*$m.CommittedBytes/$m.CommitLimit)"`'
    : '`memory_pressure | tail -1`'
  const half = Math.max(2, Math.floor(m.k / 2))
  return `chaos-guardian: ${what(m.labels)} was stopped because the computer ran low on memory, and chaos-guardian cannot read the memory now. Check it with ${check} (it prints the commit %). Only if it is under ${limit - 5} %, run it again with a worker cap of ${half}; otherwise do not run it, carry on with other work, and chaos-guardian checks again later.${last ? ' Memory has not been readable for a long time: tell the user, in one line, that chaos-guardian cannot read memory and what is waiting.' : ''}`
}

/** The prompt when memory stays high: tell the user, keep working on what needs no heavy command. */
export function memstopHighText(m: MemStop, commit: number): string {
  return `chaos-guardian: ${what(m.labels)} is still waiting to run again: the computer's memory has stayed high (commit ${Math.round(commit)} %) for over 30 minutes. Tell the user in one line what is waiting and that memory is the reason (/load names what uses it), then carry on with any work that needs no heavy command. chaos-guardian will still start a turn when memory clears.`
}

/** R3: the one-time refusal of an uncapped direct runner. */
export function capRefusal(phrase: string, k: number, cores: number): string {
  return `chaos-guardian pacing: ${phrase} was not started: it sets no worker cap, and this computer's ${cores} logical processors and memory are shared by other Claude sessions (an uncapped run has filled the memory and been stopped). Run it again now with ${capFix(phrase, k)} added. If the user wants full speed, run it again unchanged and it goes through.`
}

/** R3: the wake when the session went idle without running it again. */
export function capRetryText(phrase: string, k: number): string {
  return `chaos-guardian: ${phrase} was not started earlier because it had no worker cap. If it is still needed, run it now with ${capFix(phrase, k)} added, then carry on with the work.`
}
