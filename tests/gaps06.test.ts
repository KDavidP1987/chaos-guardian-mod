// 0.6: the remaining 12-01 gaps and the peers' asks (PLAN.md › 0.6.0), one test per rule.
import { expect, test } from 'claude-code/testing'

import type { Claim, HeavyFile } from '../types'
import {
  DEFAULT_HEAVY, SMALL_FORM, SUBAGENT_WAIT, heavyPhrase, holders, isPush, otherParts, otherPartsText, parseHeavyList, precheck,
  refusalText, smallCount, smallRun, waiters,
} from '../hooks/pacing'
import type { KeyCheck, PaceConfig, SeenFile } from '../hooks/pacing'
import { bigText, bigToTell, oomKind, oomText, processSizes } from '../hooks/memguard'
import { bgInFlight, recoveryNote } from '../hooks/crashlog'
import { parseKeeper } from '../hooks/core'

const LIST = parseHeavyList(DEFAULT_HEAVY)
const small = (cmd: string, shell: 'bash' | 'powershell' = 'bash') => smallRun(cmd, shell, LIST)
const MIN = 60_000
const T0 = 1_800_000_000_000
const unknown: KeyCheck = () => 'unknown'
const claim = (over: Partial<Claim>): Claim => ({
  id: 'inc1-1', inc: 'inc1', agent: null, phrase: 'vitest', project: 'p', claimAt: T0, kind: 'fg', deadline: T0 + 3 * MIN, ...over,
})
const fileOf = (sessionId: string, claims: Claim[]): HeavyFile => ({ v: 1, sessionId, gen: 1, claims })
const seen = (slot: number, file: HeavyFile): SeenFile => ({ slot, file, mtimeMs: T0, isOwnerLive: true, project: `proj${slot}` })

// ── G3 small runs ───────────────────────────────────────────────────────────────────────────────────────────────

test('0.6 G3: one or a few named test files with at most 2 workers are small', () => {
  expect(small('npx vitest run --maxWorkers=2 src/a.test.ts')).toBe(true)
  expect(small('npx vitest run src/a.test.ts --maxWorkers 1 -u')).toBe(true)
  expect(small('npx vitest run --no-file-parallelism a.spec.tsx b.test.mjs')).toBe(true)
  expect(small('cd web && npx vitest run --maxWorkers=2 -t "saves a draft" src/a.test.ts 2>&1 | tail -20')).toBe(true)
  expect(small('npx jest -w 2 a.test.js')).toBe(true)
  expect(small('npx jest --runInBand a.test.js')).toBe(true)
  expect(small('npx playwright test --workers=1 e2e/login.spec.ts')).toBe(true)
  expect(small('npx vitest run --maxWorkers=2 a.test.ts b.test.ts c.test.ts d.test.ts e.test.ts')).toBe(true)
  // Redirections are not files.
  expect(small('npx vitest run --maxWorkers=2 src/a.test.ts 2>&1 | tail -20')).toBe(true)
  expect(small('npx vitest run --maxWorkers=2 src/a.test.ts > out.txt 2> err.txt')).toBe(true)
  expect(small('npx vitest run --maxWorkers=2 src/a.test.ts *>$null', 'powershell')).toBe(true)
  expect(small('npx eslint a.ts >lint.txt')).toBe(true)
})

test('0.6 G3: not small: no worker cap, more workers, six files, a directory, a glob, a filter word, a heavy other part', () => {
  expect(small('npx vitest run src/a.test.ts')).toBe(false)
  expect(small('npx vitest run --maxWorkers=4 src/a.test.ts')).toBe(false)
  expect(small('npx vitest run --maxWorkers=50% src/a.test.ts')).toBe(false)
  expect(small('npx vitest run --maxWorkers=2 a.test.ts b.test.ts c.test.ts d.test.ts e.test.ts f.test.ts')).toBe(false)
  expect(small('npx vitest run --maxWorkers=2 src/')).toBe(false)
  expect(small('npx vitest run --maxWorkers=2 "src/**/*.test.ts"')).toBe(false)
  expect(small('npx vitest run --maxWorkers=2 db')).toBe(false)
  expect(small('npx vitest run --maxWorkers=2')).toBe(false)
  // vitest's -w is --watch, not workers.
  expect(small('npx vitest -w 2 a.test.ts')).toBe(false)
  expect(small('npx vitest run --maxWorkers=2 a.test.ts && npm run build')).toBe(false)
  expect(small('npm test -- a.test.ts')).toBe(false)
  expect(small('ls -la')).toBe(false)
})

test('0.6 G3: eslint on up to 20 named files is small; `.`, a directory, a glob or 21 files are not', () => {
  expect(small('npx eslint src/a.ts src/b.tsx --max-warnings 0')).toBe(true)
  expect(small(`npx eslint ${Array.from({ length: 20 }, (_, i) => `f${i}.ts`).join(' ')}`)).toBe(true)
  expect(small(`npx eslint ${Array.from({ length: 21 }, (_, i) => `f${i}.ts`).join(' ')}`)).toBe(false)
  expect(small('npx eslint .')).toBe(false)
  expect(small('npx eslint src')).toBe(false)
  expect(small('npx eslint src/')).toBe(false)
  expect(small('npx eslint "src/**/*.ts"')).toBe(false)
  expect(small('npx eslint fixtures.d')).toBe(false)
  expect(small('npx eslint src/App.vue a.mjs b.cts')).toBe(true)
  expect(small('npx tsc --noEmit')).toBe(false)
})

test('0.6 G3: a small claim weighs nothing and is counted apart; wait tickets never count', () => {
  const cfg: PaceConfig = { heavySlots: 2, pacingCpu: 85, backgroundHoldMs: 60 * MIN }
  const files = [
    seen(1, fileOf('a', [claim({ id: 'a-1', small: true }), claim({ id: 'a-2' })])),
    seen(2, fileOf('b', [claim({ id: 'b-1', small: true }), claim({ id: 'b-2', kind: 'wait', small: true, since: T0, deadline: T0 + 15 * MIN })])),
  ]
  const hs = holders(files, 'me', T0 + 1000, cfg, unknown, 'windows')
  expect(hs.reduce((s, h) => s + h.weight, 0)).toBe(1)
  expect(smallCount(hs)).toBe(2)
  // Two small runs do not fill two slots: a heavy run still finds a free slot.
  expect(precheck(files.slice(0, 1), 'me', null, T0 + 1000, cfg, unknown, 'windows').ok).toBe(true)
})

test('0.6 G3: the refusal names the small form only where the small form goes through', () => {
  expect(refusalText('vitest', 'Another Claude session has run a heavy command', 2, false, undefined, true)).toContain(SMALL_FORM)
  expect(refusalText('vitest', "The computer's memory is 85% committed", 2, false, undefined, false)).not.toContain(SMALL_FORM)
})

// ── G4 texts ────────────────────────────────────────────────────────────────────────────────────────────────────

test('0.6 G4: the other parts of a refused command are named; setup words are left out', () => {
  const parts = otherParts(`cd web && sed -i 's/a/b/' src/x.ts && npx tsc --noEmit && git add src/x.ts`, 'bash', LIST)
  expect(parts).toEqual([`sed -i s/a/b/ src/x.ts`, 'git add src/x.ts'])
  expect(otherPartsText(parts)).toContain('Nothing in this command ran, including `sed -i s/a/b/ src/x.ts`, `git add src/x.ts`; run those on their own now.')
  expect(otherParts('npx vitest run', 'bash', LIST)).toEqual([])
  expect(otherPartsText([])).toBe('')
  expect(otherParts(`echo start; ${'x'.repeat(80)} --flag; npx tsc`, 'bash', LIST)[0]!.length).toBe(60)
})

test('0.6 G4: a sub-agent is told to return instead of polling', () => {
  expect(SUBAGENT_WAIT).toContain('do not sleep, poll or loop')
  expect(SUBAGENT_WAIT).toContain('return to your parent')
})

// ── G7 push first ───────────────────────────────────────────────────────────────────────────────────────────────

test('0.6 G7: a waiting git push goes first in the line; a ticketless push waits behind pushes only', () => {
  const cfg: PaceConfig = { heavySlots: 1, pacingCpu: 85, backgroundHoldMs: 60 * MIN }
  const wait = (id: string, phrase: string, since: number): Claim => claim({ id, phrase, kind: 'wait', since, claimAt: since, deadline: since + 15 * MIN })
  const files = [seen(1, fileOf('a', [wait('a-1', 'vitest', T0 - 5 * MIN)])), seen(2, fileOf('b', [wait('b-1', 'git push', T0 - MIN)]))]
  expect(waiters(files, T0).map(w => w.claim.phrase)).toEqual(['git push', 'vitest'])
  expect(isPush('git push')).toBe(1)
  expect(isPush('vitest')).toBe(0)
  // No holder: one slot free. A new vitest is behind both waiters; a new push only behind the waiting push.
  const pre = (phrase: string) => precheck(files, 'me', null, T0, cfg, unknown, 'windows', phrase)
  expect(pre('vitest')).toEqual({ ok: false, why: 'queue', holders: [], ahead: 2 })
  expect(pre('git push')).toEqual({ ok: false, why: 'queue', holders: [], ahead: 1 })
  const onlyVitest = [files[0]!]
  expect(precheck(onlyVitest, 'me', null, T0, cfg, unknown, 'windows', 'git push')).toEqual({ ok: true })
})

test('0.6 G8: codex exec is light by default', () => {
  expect(heavyPhrase('codex exec --sandbox read-only - < p.txt', 'bash', LIST)).toBe(null)
  expect(DEFAULT_HEAVY).not.toContain('codex')
})

// ── G1 one process too big ──────────────────────────────────────────────────────────────────────────────────────

test('0.6 G1: sizes: defaults 8 and 16 GB (0.7: with no RAM known), 0 turns off, the cap never below the warning', () => {
  const ps = (w: unknown, c: unknown) => { const r = processSizes(w, c); return { warnBytes: r.warnBytes, capMB: r.capMB } }
  expect(ps(undefined, undefined)).toEqual({ warnBytes: 8 * 1024 ** 3, capMB: 16 * 1024 })
  expect(ps(0, 0)).toEqual({ warnBytes: 0, capMB: 0 })
  expect(ps(12, 10)).toEqual({ warnBytes: 12 * 1024 ** 3, capMB: 12 * 1024 })
  expect(ps('x', -3)).toEqual({ warnBytes: 8 * 1024 ** 3, capMB: 16 * 1024 })
  expect(ps(0, 4)).toEqual({ warnBytes: 0, capMB: 4 * 1024 })
})

test('0.6 G1: each big process is told once while it lives; one that left can be told again', () => {
  const GB = 1024 ** 3
  const a = { key: '10', pid: 10, bytes: 9 * GB }
  const b = { key: '11', pid: 11, bytes: 7 * GB }
  const s1 = bigToTell([a, b], new Set(['10', '11']), new Set(), 8 * GB)
  expect(s1.tell.map(x => x.pid)).toEqual([10])
  const s2 = bigToTell([a, { ...b, bytes: 12 * GB }], new Set(['10', '11']), s1.told, 8 * GB)
  expect(s2.tell.map(x => x.pid)).toEqual([11])
  const s3 = bigToTell([], new Set(['11']), s2.told, 8 * GB)
  expect([...s3.told]).toEqual(['11'])
  expect(bigToTell([a], new Set(['10']), s3.told, 8 * GB).tell.length).toBe(1)
  expect(bigToTell([a], new Set(['10']), new Set(), 0).tell).toEqual([])
})

test('0.6 G1: the big-process note names it, its run, the cap on Windows, and what to do', () => {
  const t = bigText({ key: '10', pid: 10, bytes: 20 * 1024 ** 3 }, 'node.exe', 'the background run `vitest`', 16 * 1024, true)
  expect(t).toContain('node.exe (pid 10), part of the background run `vitest`, started by this session holds 20.0 GB')
  expect(t).toContain('per-process cap is 16.0 GB')
  expect(t).toContain('TaskStop')
  expect(bigText({ key: '10', pid: 10, bytes: 9 * 1024 ** 3 }, null, null, 16 * 1024, false)).not.toContain('per-process cap')
})

test('0.6 G1: out-of-memory output: a refused allocation (the cap) or Node\'s heap limit', () => {
  expect(oomKind('RangeError: Array buffer allocation failed\n    at new ArrayBuffer')).toBe('alloc')
  expect(oomKind('RangeError: WebAssembly.Memory.grow(): Unable to grow instance memory')).toBe('alloc')
  expect(oomKind('FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory')).toBe('heap')
  expect(oomKind('Traceback ...\nMemoryError')).toBe('alloc')
  expect(oomKind('all 61 tests passed')).toBe(null)
  expect(oomText('alloc', 16 * 1024, true)).toContain("chaos-guardian's per-process cap (16.0 GB)")
  expect(oomText('heap', 16 * 1024, true)).toContain("Node's heap limit")
  expect(oomText('heap', 16 * 1024, true)).not.toContain('processCapGB')
  expect(oomText('alloc', 0, true)).not.toContain('cap')
})

test('0.6 G1: the keeper line carries big members and the cap; older lines and bad entries still parse', () => {
  const base = { v: 1, t: '133900000000000000', cpu: '100', active: 1, members: 1, ws: 1, assigned: 1, failed: 0, pids: [5] }
  const r = parseKeeper(JSON.stringify({ ...base, big: [{ pid: 5, commit: 9e9 }, { pid: -1, commit: 1 }, null], cap: 16384, capErr: 'cap not set (5)' }))
  expect(r !== null && !('error' in r) ? [r.big, r.cap, r.capErr] : null).toEqual([[{ pid: 5, commit: 9e9 }], 16384, 'cap not set (5)'])
  const old = parseKeeper(JSON.stringify(base))
  expect(old !== null && !('error' in old) ? [old.big, old.cap, old.capErr] : null).toEqual([[], 0, null])
})

// ── G5 crash note ───────────────────────────────────────────────────────────────────────────────────────────────

test('0.6 G5: background runs still going are listed; a BGEND closes only what started before it', () => {
  const L = (t: string, body: string) => `${t} ${body}`
  const lines = [
    L('10:00:00.000', 'RUN 1 Bash [bg] npm run db:mutants'),
    L('10:00:00.500', 'END 1 started bg t1'),
    L('10:01:00.000', 'RUN 2 Bash [bg] npx next build'),
    L('10:01:00.500', 'END 2 started bg t2'),
    L('10:02:00.000', 'BGEND t2 done'),
    L('10:03:00.000', 'RUN 3 Bash [bg] npx next build'),
    L('10:03:00.500', 'END 3 started bg t2'),
    L('10:04:00.000', 'RUN 4 Bash git status'),
    L('10:04:01.000', 'END 4 exit ok 1s'),
  ]
  expect(bgInFlight(lines).map(l => l.slice(13))).toEqual(['RUN 1 Bash [bg] npm run db:mutants', 'RUN 3 Bash [bg] npx next build'])
  // Tagged lines (RUN inc:n) from a merged log read the same.
  const tagged = lines.map(l => l.replace(/^(.{13})(RUN|END) (\d+)/, '$1$2 abc:$3'))
  expect(bgInFlight(tagged).length).toBe(2)
  expect(bgInFlight([...lines, L('10:05:00.000', 'BGEND t1 stopped'), L('10:05:00.100', 'BGEND t2 done')])).toEqual([])
  const note = recoveryNote({ header: { sessionId: '3f2a9c1e-aaaa', inc: 'x', incarnatedAt: T0, pid: 1, created: '1', cwd: '/w', seq: 1 }, lines, endedAt: T0, startedAt: T0 + MIN, path: '/l.log' })
  expect(note).toContain('Background runs still going then (their output may be cut off; rerun them if they matter): 10:00:00.000 RUN 1 Bash [bg] npm run db:mutants | 10:03:00.000 RUN 3 Bash [bg] npx next build.')
})
