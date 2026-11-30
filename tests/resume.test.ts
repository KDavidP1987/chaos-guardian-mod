import { expect, test } from 'claude-code/testing'

import {
  capFix, capRefusal, capRetryText, filetimeOf, isMemoryStop, taskNeedles, lateCallCount, memstopBackoffMs, memstopCautiousText, memstopDecision,
  memstopObserve, memstopResumeText, stopLabel, stoppedTasks, stopsInHour, strayLine, workerCap,
} from '../hooks/resume'
import type { MemStop } from '../hooks/resume'

const MIN = 60_000
const T0 = 1_800_000_000_000

/** Claude Code's own notification of a low-memory stop (2026-11-30 wording); ids, path and label replaced. */
export const REAL_MEMSTOP = `<task-notification>
<task-id>bajlny5g1</task-id>
<tool-use-id>toolu_example</tool-use-id>
<output-file>C:\\Users\\me\\AppData\\Local\\Temp\\claude\\x\\tasks\\bajlny5g1.output</output-file>
<status>killed</status>
<summary>Background command "Run main suites, then remove the temp file" was stopped because the system is running low on memory</summary>
<note>This is not a failure of the command. Claude Code stopped it because the system was critically low on memory while the session was idle, which says nothing about the command or its own memory use, so there is nothing in it to debug. Do not start it again on your own, even if the work seems to need it: memory may still be short. Report what was stopped and why, and start it again only when asked. The user can turn this behavior off by starting Claude Code with CLAUDE_CODE_DISABLE_BG_SHELL_PRESSURE_REAP=1 in its environment; setting it from a shell command has no effect.</note>
</task-notification>`

test('0.5.1 R2 parsing: the real 11-30 memory stop; a completed task and a task killed for another reason', () => {
  const s = stoppedTasks(REAL_MEMSTOP)
  expect(s.map(x => x.taskId)).toEqual(['bajlny5g1'])
  expect(isMemoryStop(s[0]!.summary)).toBe(true)
  expect(stopLabel(s[0]!.summary)).toBe('Run main suites, then remove the temp file')
  expect(stoppedTasks('<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>')).toEqual([])
  const other = stoppedTasks('<task-notification>\n<task-id>b2</task-id>\n<status>stopped</status>\n<summary>Background command "x" was stopped</summary>\n</task-notification>')
  expect(other.map(x => x.taskId)).toEqual(['b2'])
  expect(isMemoryStop(other[0]!.summary)).toBe(false)
  // Two blocks in one prompt; plain text with no block is nothing.
  expect(stoppedTasks(REAL_MEMSTOP + REAL_MEMSTOP.replace(/bajlny5g1/g, 'bzz')).map(x => x.taskId)).toEqual(['bajlny5g1', 'bzz'])
  expect(stoppedTasks('<status>killed</status> low on memory')).toEqual([])
  expect(stopLabel('no quotes here')).toBe('')
  expect(stopLabel(`"${'x'.repeat(120)}"`).length).toBe(80)
})

test('0.5.1 R2 backoff and cap: 2, 5, then 15 min; a quarter of the processors, halved from the 2nd stop', () => {
  expect([1, 2, 3, 4, 9].map(memstopBackoffMs)).toEqual([2 * MIN, 5 * MIN, 15 * MIN, 15 * MIN, 15 * MIN])
  expect(workerCap(24)).toBe(6)
  expect(workerCap(24, 2)).toBe(3)
  expect(workerCap(8, 3)).toBe(2)
  expect(workerCap(4)).toBe(2)
  expect(workerCap(0)).toBe(2)
  expect(stopsInHour([T0 - 61 * MIN, T0 - 30 * MIN, T0], T0)).toBe(2)
})

const stop = (over: Partial<MemStop> = {}): MemStop => ({
  labels: ['tests'], taskIds: ['b1'], stoppedAt: T0, earliest: T0 + 2 * MIN, n: 1, k: 6, noReadingSince: null, highSince: null, cautious: 0, toldHigh: false, ...over,
})

test('0.5.1 R2 decision: never before the earliest time or while the stray check is pending; clear only on a fresh reading under limit − 5', () => {
  const at = T0 + 3 * MIN
  expect(memstopDecision(stop(), T0 + MIN, 10, 80, false)).toBe('wait')
  expect(memstopDecision(stop(), at, 10, 80, true)).toBe('wait')
  expect(memstopDecision(stop(), at, 74.9, 80, false)).toBe('clear')
  expect(memstopDecision(stop(), at, 75, 80, false)).toBe('wait')
  // No reading: wait, then the cautious wake 10 min after readings stopped coming.
  const seen = memstopObserve(stop(), at, null, 80)
  expect(seen.noReadingSince).toBe(at)
  expect(memstopDecision(seen, at + 9 * MIN, null, 80, false)).toBe('wait')
  expect(memstopDecision(memstopObserve(seen, at + 10 * MIN, null, 80), at + 10 * MIN, null, 80, false)).toBe('cautious')
  // A reading in between restarts the no-reading clock.
  expect(memstopObserve(seen, at + 5 * MIN, 90, 80).noReadingSince).toBe(null)
  // High for 30 min: one wake to tell the user; once only.
  const high = memstopObserve(stop(), at, 92, 80)
  expect(high.highSince).toBe(at)
  expect(memstopDecision(memstopObserve(high, at + 29 * MIN, 92, 80), at + 29 * MIN, 92, 80, false)).toBe('wait')
  expect(memstopDecision(memstopObserve(high, at + 30 * MIN, 92, 80), at + 30 * MIN, 92, 80, false)).toBe('tell-high')
  expect(memstopDecision({ ...high, toldHigh: true }, at + 40 * MIN, 92, 80, false)).toBe('wait')
  // Before the earliest time nothing is observed.
  expect(memstopObserve(stop(), T0, null, 80).noReadingSince).toBe(null)
})

test('0.5.1 texts: the resume names what, the commit and the cap; cautious reruns only under the line; per-runner caps', () => {
  const r = memstopResumeText(stop({ labels: ['unit tests'] }), T0 + 4 * MIN, 61.4, 'chaos-guardian closed 2 test worker processes.')
  expect(r).toContain('"unit tests" was stopped 4 min ago because the computer ran low on memory')
  expect(r).toContain('commit 61 %')
  expect(r).toContain('closed 2 test worker processes')
  expect(r).toContain('worker cap of 6')
  expect(r).toContain("Stop only for the user's decisions")
  expect(memstopResumeText(stop({ n: 3 }), T0 + 20 * MIN, 50, '')).toContain('3rd memory stop in an hour')
  const c = memstopCautiousText(stop(), 80, true, false)
  expect(c).toContain('Only if it is under 75 %')
  expect(c).toContain('worker cap of 3')
  expect(c).toContain('otherwise do not run it')
  expect(c).not.toContain('tell the user')
  expect(memstopCautiousText(stop(), 80, true, true)).toContain('tell the user')
  expect(capFix('vitest', 6)).toBe('`--maxWorkers=6`')
  expect(capFix('jest', 4)).toBe('`--maxWorkers=4`')
  expect(capFix('playwright test', 6)).toBe('`--workers=6`')
  expect(capFix('pytest', 6)).toBe('`-n 6`')
  expect(capRefusal('vitest', 6, 24)).toContain('Run it again now with `--maxWorkers=6` added')
  expect(capRetryText('playwright test', 6)).toContain('`--workers=6`')
})

test('0.5.1 R1 stray line: closed or found, total memory, at most 8 named', () => {
  const s = (pid: number, result: string) => ({ pid, name: 'node.exe', mem: 4 * 1024 ** 3, result })
  expect(strayLine([], true)).toBe('')
  expect(strayLine([s(1, 'failed: x')], true)).toBe('')
  const closed = strayLine([s(1, 'closed'), s(2, 'closed'), s(3, 'gone')], true)
  expect(closed).toContain('closed 2 test worker processes')
  expect(closed).toContain('8.0 GB in all')
  expect(closed).toContain('node.exe 1 (4.0 GB), node.exe 2 (4.0 GB)')
  const found = strayLine([s(5, 'found')], false)
  expect(found).toContain('left 1 test worker process running')
  expect(found).toContain('/guardian close <pid>')
  expect(strayLine(Array.from({ length: 10 }, (_, i) => s(i, 'closed')), true)).toContain('and 2 more')
})

test('0.5.1 R1 task needles: quote-free runs of the command, longest 3, 8+ chars; FILETIME of epoch ms', () => {
  expect(taskNeedles(`cd "/c/dev/projects/Operational Modeling"; npx vitest run --maxWorkers=4 2>&1 | tail -30`)).toEqual([
    '; npx vitest run --maxWorkers=4 2>&1 | tail -30', '/c/dev/projects/Operational Modeling',
  ])
  expect(taskNeedles(`echo 'hi'`)).toEqual([])
  expect(taskNeedles('npx jest')).toEqual(['npx jest'])
  expect(taskNeedles('x'.repeat(300))[0]!.length).toBe(120)
  expect(taskNeedles('aaaaaaaaaa\nbbbbbbbbbbbb\ncccccccccccccc\ndddddddddddddddd').length).toBe(3)
  // 1970-01-01 is 11644473600 s after 1601-01-01.
  expect(filetimeOf(0)).toBe('116444736000000000')
  expect(filetimeOf(1_000)).toBe('116444736010000000')
})

test('0.5.1 R4 late calls: only the calls running at the start hold it; an adopted claim counts every call', () => {
  const light = [{ id: 'a' }, { id: 'later' }]
  expect(lateCallCount(['a', 'b'], light)).toBe(1)
  expect(lateCallCount(['b'], light)).toBe(0)
  expect(lateCallCount(null, light)).toBe(2)
  expect(lateCallCount([], [])).toBe(0)
})
