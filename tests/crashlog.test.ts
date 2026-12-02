import { expect, test } from 'claude-code/testing'

import {
  CRASH_KEEP_MS, KEEP_UNITS, LINE_MAX, NOTE_MAX, NO_PID_GRACE_MS, clip, exitOf, fnv1a, headerOf, inFlight, isClean, isCrash,
  lineOf, mask, parseHeader, parseLog, parseLogName, pruneNames, pushOut, pushRing, recoveryNote, render, slugOf, tagRuns, tailOf,
} from '../hooks/crashlog'
import type { Header, Unit } from '../hooks/crashlog'

const T0 = 1_800_000_000_000
const MIN = 60_000
const H: Header = { sessionId: '3f2a9c1e-aaaa-bbbb-cccc-1234567890ab', inc: 'mbx1k2', incarnatedAt: T0, pid: 4242, created: '133900000000000000', cwd: 'C:\\dev\\projects\\OpExHQ', seq: 3 }
const L = (s: string) => lineOf(T0, s)

test('slug: basename + hash; two folders with one name stay apart; odd characters sanitized', () => {
  expect(slugOf('C:\\dev\\a\\web')).toMatch(/^web-[0-9a-f]{8}$/)
  expect(slugOf('C:\\dev\\a\\web')).not.toBe(slugOf('C:\\dev\\b\\web'))
  expect(slugOf('/Users/k/My Project (old)/')).toMatch(/^My-Project-old-[0-9a-f]{8}$/)
  expect(fnv1a('')).toBe('811c9dc5')
})

test('names: only the three kinds of a unit parse; anything else is never touched', () => {
  expect(parseLogName('3f2a-x.mbx1k2.log')).toEqual({ sessionId: '3f2a-x', inc: 'mbx1k2', kind: 'log', copy: 'a' })
  expect(parseLogName('3f2a-x.mbx1k2.out.log')?.kind).toBe('out')
  expect(parseLogName('3f2a-x.mbx1k2.recovered')?.kind).toBe('marker')
  for (const bad of ['../x.a.log', 'x.a.txt', 'x.log', 'x y.a.log', 'x.A.log']) expect(parseLogName(bad)).toBe(null)
})

test('lines: newlines become ⏎, clipped to the line limit with the time prefix', () => {
  expect(clip('a\nb\r\nc')).toBe('a⏎b⏎c')
  const long = lineOf(T0, `RUN 1 Bash ${'x'.repeat(600)}`)
  expect(long.length).toBe(LINE_MAX)
  expect(long).toMatch(/^\d\d:\d\d:\d\d\.\d{3} RUN 1 Bash x+…$/)
})

test('masking: secrets go; ordinary values stay', () => {
  const cases: [string, string][] = [
    ['curl -H "Authorization: Bearer abcdef123456789"', 'curl -H "Authorization: ***"'],
    ['export OPENAI_API_KEY=sk-abcdefghijklmnopqrstuv', 'export OPENAI_API_KEY=***'],
    ['$env:GH_TOKEN = "ghp_aaaaaaaaaaaaaaaaaaaaaaaa"', '$env:GH_TOKEN = ***'],
    ['psql postgres://admin:hunter2@db:5432/x', 'psql postgres://***@db:5432/x'],
    ['tool --password s3cret --token=abc', 'tool --password *** --token=***'],
    ['echo AKIAABCDEFGHIJKLMNOP done', 'echo *** done'],
    ['x eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2QT4f', 'x ***'],
    ['SECRET_VALUE="a b" npm test', 'SECRET_VALUE=*** npm test'],
    ['npx mcp-server-supabase --access-token abcdef0123456789', 'npx mcp-server-supabase --access-token ***'],
    ['echo sbp_0123456789abcdef0123456789abcdef', 'echo ***'],
    ['gh api --github-token=xyz', 'gh api --github-token=***'],
  ]
  for (const [raw, want] of cases) expect(mask(raw)).toBe(want)
  for (const keep of ['NODE_ENV=test npx vitest run', 'npm run dev -- --port 3000', 'mkdir -p src/a', 'git push origin main']) expect(mask(keep)).toBe(keep)
})

test('ring keeps the newest N; the out ring keeps the newest blocks under its size', () => {
  let r: string[] = []
  for (let i = 1; i <= 12; i++) r = pushRing(r, `l${i}`, 10)
  expect(r).toEqual(['l3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9', 'l10', 'l11', 'l12'])
  let o: string[] = []
  for (let i = 0; i < 5; i++) o = pushOut(o, 'x'.repeat(40), 100)
  expect(o.length).toBe(2)
})

test('exit and output tail', () => {
  expect(exitOf('Exit code 2\nFAIL src/a.test.ts', true)).toBe('exit 2')
  expect(exitOf('ok', false)).toBe('exit ok')
  expect(exitOf('boom', true)).toBe('exit error')
  expect(tailOf('a\n\nb\nc\nd\ne\nf\n', 5, 200)).toBe('b⏎c⏎d⏎e⏎f')
})

test('header round-trips, with and without a process id; a torn last line is dropped', () => {
  expect(parseHeader(headerOf(H))).toEqual(H)
  const noPid = { ...H, pid: null, created: null }
  expect(parseHeader(headerOf(noPid))).toEqual(noPid)
  const text = render(H, [L('RUN 1 Bash npm test'), L('END 1 exit ok 3s')])
  expect(parseLog(text)?.lines.length).toBe(2)
  expect(parseLog(`${text}12:00:00.000 RUN 2 Ba`)?.lines.length).toBe(2)
  expect(parseLog('garbage\n')).toBe(null)
})

test('in flight: RUN lines with no END; clean end; a seeded body keeps its own ids (code review r2 #1)', () => {
  const lines = [L('RUN 1 Bash git status'), L('END 1 exit ok 0s'), L('RUN 2 Bash npx vitest run'), L('EDIT Write a.ts ok'), L('RUN 3 PowerShell npm run build')]
  expect(inFlight(lines).map(l => l.slice(13))).toEqual(['RUN 2 Bash npx vitest run', 'RUN 3 PowerShell npm run build'])
  // A reload seeds the older body while this incarnation's RUN 1 is running; its END 1 arrives after.
  const seeded = [...tagRuns([L('RUN 1 Bash ls'), L('END 1 exit ok 0s'), L('RUN 2 Bash npm test')], 'aaa1'), L('RUN 1 Bash npx tsc'), L('END 1 exit ok 9s')]
  expect(seeded[0]!.slice(13)).toBe('RUN aaa1:1 Bash ls')
  expect(inFlight(seeded).map(l => l.slice(13))).toEqual(['RUN aaa1:2 Bash npm test'])
  expect(isClean([...lines, L('CLEAN-END exit')])).toBe(true)
  expect(isClean(lines)).toBe(false)
})

test('crash: clean, recovered, alive, dead, unknown liveness, no pid young and old', () => {
  const lines = [L('RUN 1 Bash sleep 120')]
  const dead = () => false
  expect(isCrash(H, lines, false, T0, T0 + MIN, dead)).toBe(true)
  expect(isCrash(H, [...lines, L('CLEAN-END exit')], false, T0, T0 + MIN, dead)).toBe(false)
  expect(isCrash(H, lines, true, T0, T0 + MIN, dead)).toBe(false)
  expect(isCrash(H, lines, false, T0, T0 + MIN, () => true)).toBe(false)
  expect(isCrash(H, lines, false, T0, T0 + MIN, () => 'unknown')).toBe(false)
  const noPid = { ...H, pid: null, created: null }
  expect(isCrash(noPid, lines, false, T0, T0 + NO_PID_GRACE_MS - 1, dead)).toBe(false)
  expect(isCrash(noPid, lines, false, T0, T0 + NO_PID_GRACE_MS + 1, dead)).toBe(true)
})

test('note: names what was running and the path; stays under the limit with long lines', () => {
  const lines = [L(`RUN 7 Bash ${'npx vitest run '.repeat(30)}`), ...Array.from({ length: 12 }, (_, i) => L(`EDIT Write src/${'deep/'.repeat(40)}f${i}.ts ok`)), L('MEM commit 91%')]
  const note = recoveryNote({ header: H, lines, endedAt: T0, startedAt: T0 + 5 * MIN, path: 'C:/Users/k/.claude/chaos-guardian/logs/x/a.b.log' })
  expect(note.length).toBeLessThanOrEqual(NOTE_MAX)
  expect(note).toContain('Still running when it stopped: ')
  expect(note).toContain('RUN 7 Bash')
  expect(note).toContain('a.b.log')
  expect(note).toContain('/guardian mouse')
  expect(note).toContain('5 min before')
  expect(recoveryNote({ header: H, lines: [L('RUN 1 Bash ls'), L('END 1 exit ok 0s')], endedAt: T0, startedAt: T0, path: 'p' })).toContain('stopped: nothing')
})

test('pruning: newest units kept, live and recent crashes kept, old crashes go, whole units only', () => {
  const unit = (i: number, over: Partial<Unit> = {}): Unit => ({
    sessionId: `s${i}`, inc: 'a', files: [`s${i}.a.log`, `s${i}.a.out.log`, `s${i}.a.recovered`], incarnatedAt: T0 - i * MIN, isUnrecoveredCrash: false, isLive: false, ...over,
  })
  const units = [...Array.from({ length: KEEP_UNITS + 3 }, (_, i) => unit(i)), unit(20, { isLive: true }), unit(21, { isUnrecoveredCrash: true }), unit(22, { isUnrecoveredCrash: true, incarnatedAt: T0 - CRASH_KEEP_MS - 1 })]
  const gone = pruneNames(units, T0)
  expect(gone).toContain('s10.a.log')
  expect(gone).toContain('s10.a.recovered')
  expect(gone).toContain('s22.a.log')
  expect(gone.some(n => n.startsWith('s20.') || n.startsWith('s21.') || n.startsWith('s9.'))).toBe(false)
})
