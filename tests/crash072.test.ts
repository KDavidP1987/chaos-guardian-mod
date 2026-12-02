import { expect, test } from 'claude-code/testing'

import { lostNote, nextCopy, parseHeader, parseLog, parseLogName, pickCopy, pickOut, headerOf, render } from '../hooks/crashlog'
import type { Copy, Header } from '../hooks/crashlog'
import { asBootMs, parseBootTime, parseWindows } from '../hooks/core'

// 0.7.2: files a power cut zeroed (user report 12-02: every guardian file open for writing at the cut was all NUL).

const T0 = 1_800_000_000_000
const H: Header = { sessionId: 'cut-session', inc: 'aaa1', incarnatedAt: T0, pid: 7, created: '1', cwd: '/w', seq: 1 }
const copy = (name: string, text: string, mtimeMs = T0): Copy => ({ name, text, mtimeMs })
const log = (seq: number, ...lines: string[]) => render({ ...H, seq }, lines)
const NUL = (n: number) => '\0'.repeat(n)

test('P1 names: the second copies parse as the same unit; nothing else is accepted', () => {
  expect(parseLogName('s-1.aaa1.b.log')).toEqual({ sessionId: 's-1', inc: 'aaa1', kind: 'log', copy: 'b' })
  expect(parseLogName('s-1.aaa1.b.out.log')).toEqual({ sessionId: 's-1', inc: 'aaa1', kind: 'out', copy: 'b' })
  expect(parseLogName('s-1.aaa1.out.log')?.copy).toBe('a')
  for (const bad of ['s-1.aaa1.c.log', 's-1.aaa1.b.recovered', 's-1.aaa1.b.b.log', 's-1.b.log.x']) expect(parseLogName(bad)).toBe(null)
})

test('P1 header: the write number round-trips; a header from before 0.7.2 reads as write 0', () => {
  expect(parseHeader(headerOf({ ...H, seq: 42 }))).toEqual({ ...H, seq: 42 })
  const old = `chaos-guardian crash log v1 · session s · inc a1 · incarnated ${new Date(T0).toISOString()} · pid ? - · cwd /w · x`
  expect(parseHeader(old)).toEqual({ sessionId: 's', inc: 'a1', seq: 0, incarnatedAt: T0, pid: null, created: null, cwd: '/w · x' })
})

test('P1 alternation: odd writes go to the first copy, even ones to the second', () => {
  expect([1, 2, 3, 4].map(nextCopy)).toEqual(['a', 'b', 'a', 'b'])
})

test('P1 pick: the higher write number wins whatever the file times; a tie goes to the newer file', () => {
  expect(pickCopy([copy('x.log', log(9), T0), copy('x.b.log', log(8), T0 + 5_000)]).chosen?.name).toBe('x.log')
  expect(pickCopy([copy('x.log', log(4), T0), copy('x.b.log', log(4), T0 + 1)]).chosen?.name).toBe('x.b.log')
})

test('P1 pick: a copy zeroed whole or in part is never chosen; the other one is', () => {
  // Whole: what the 12-02 power cut left.
  expect(pickCopy([copy('x.log', log(3, 'L')), copy('x.b.log', NUL(300))])).toEqual({ chosen: copy('x.log', log(3, 'L')), lost: false })
  // In part: its header reached the disk, a later page did not (the tail read shows NUL).
  const torn = log(9, 'L') + NUL(64)
  expect(pickCopy([copy('x.log', log(3, 'L')), copy('x.b.log', torn)]).chosen?.name).toBe('x.log')
})

test('P1 pick: every copy zeroed is lost; an unreadable copy that is not zeroed is not called lost', () => {
  expect(pickCopy([copy('x.log', NUL(10)), copy('x.b.log', NUL(20))])).toEqual({ chosen: null, lost: true })
  expect(pickCopy([copy('x.log', NUL(10))])).toEqual({ chosen: null, lost: true })
  expect(pickCopy([copy('x.log', 'not a header\n'), copy('x.b.log', NUL(20))])).toEqual({ chosen: null, lost: false })
  expect(pickCopy([])).toEqual({ chosen: null, lost: false })
})

test('P1 output copies: the newest one with no NUL in it', () => {
  expect(pickOut([copy('o.out.log', 'old\n', T0), copy('o.b.out.log', 'new\n', T0 + 1)])?.name).toBe('o.b.out.log')
  expect(pickOut([copy('o.out.log', 'old\n', T0), copy('o.b.out.log', NUL(5), T0 + 1)])?.name).toBe('o.out.log')
  expect(pickOut([copy('o.out.log', '', T0)])).toBe(null)
})

test('P1 reading: a line with a NUL in it is dropped, the rest is kept', () => {
  const got = parseLog(`${headerOf(H)}\n10:00:00.000 RUN 1 Bash ls\n${NUL(8)}\n10:00:01.000 END 1 exit ok 0s\n`)
  expect(got?.lines).toEqual(['10:00:00.000 RUN 1 Bash ls', '10:00:01.000 END 1 exit ok 0s'])
})

test('P4 lost note: names the sessions, says why, and points at the project\'s own records', () => {
  const one = lostNote(['3f2a9c1e-aaaa-bbbb'])
  expect(one).toContain('an earlier session in this folder (3f2a9c1e)')
  expect(one).toContain('its crash log was lost')
  expect(one).toContain('git status')
  const many = lostNote(['aaaaaaaa1', 'bbbbbbbb2', 'cccccccc3', 'dddddddd4'])
  expect(many).toContain('4 earlier sessions in this folder (aaaaaaaa, bbbbbbbb, cccccccc)')
  expect(many).toContain('their crash logs were lost')
})

test('P3 boot time: macOS kern.boottime text and the Windows whoami field; implausible values are none', () => {
  expect(parseBootTime('{ sec = 1796240633, usec = 500000 } Wed Dec  2 14:43:53 2026')).toBe(1_796_240_633_000)
  expect(parseBootTime('')).toBe(null)
  expect(parseBootTime('{ usec = 5 }')).toBe(null)
  const now = 1_796_250_000_000
  expect(asBootMs(1_796_240_633_500, now)).toBe(1_796_240_633_500)
  for (const bad of [null, undefined, '1796240633500', 1.5, 0, -1, now + 1, now - 11 * 365 * 24 * 60 * 60_000]) expect(asBootMs(bad, now)).toBe(null)
  const sample = (boot: unknown) => JSON.stringify({ v: 1, os: 'windows', self: 1, cores: 4, memTotal: 2 ** 34, memFree: 2 ** 33, cpuIdle: '0', cpuStamp: '0', procs: [], ...(boot === undefined ? {} : { boot }) })
  expect(parseWindows(sample(1_796_240_633_500)).bootMs).toBe(1_796_240_633_500)
  expect(parseWindows(sample(undefined)).bootMs).toBe(null)
  expect(parseWindows(sample('x')).bootMs).toBe(null)
})
