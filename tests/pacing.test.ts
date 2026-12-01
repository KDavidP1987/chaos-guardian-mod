import { expect, test } from 'claude-code/testing'

import type { Claim, HeavyFile, Proc } from '../types'
import {
  DEFAULT_HEAVY, OFFER_MS, RESERVATION_MS, keyCreatedMs, UNKNOWN_CAP_MS, asHeavyFile, finishedTasks, heavyPhrase, holders, holds,
  isStandstill, isTaskOver, newDescendants, overByAgentEnd, overByStopList, parseCpuNowMac, parseCpuNowWindows, parseHeavyList,
  precheck, rankOf, refusalText, trackKeys, updateBackground, waiters, bypass, bypassNote, defaultSlots,
  lightExpired, lightOverByAgentEnd, lightOverByNotice, lightOverByStopList,
  clipPhrase, holderLoadText, offerable, offerLabel, PHRASE_MAX, waitedBecause, whyOf, workerHint,
} from '../hooks/pacing'
import type { KeyCheck, PaceConfig, SeenFile } from '../hooks/pacing'
import { keeperMachineCpu, keeperStart, parseKeeper } from '../hooks/core'
import type { KeeperReading } from '../hooks/core'

const LIST = parseHeavyList(DEFAULT_HEAVY)
const heavy = (cmd: string, shell: 'bash' | 'powershell' = 'bash') => heavyPhrase(cmd, shell, LIST)
const MIN = 60_000
const T0 = 1_800_000_000_000
const CFG: PaceConfig = { heavySlots: 1, pacingCpu: 85, backgroundHoldMs: 60 * MIN }
const unknown: KeyCheck = () => 'unknown'

test('heavy: every default phrase is heavy as typed', () => {
  for (const item of DEFAULT_HEAVY.split(',').map(s => s.trim())) expect(heavy(item)).not.toBe(null)
})

test('heavy: prefixes, paths, package-manager options and scripts', () => {
  expect(heavy('npx vitest run')).toBe('vitest')
  expect(heavy('CI=1 FOO=bar npx -y vitest run src/a.test.ts')).toBe('vitest')
  expect(heavy('./node_modules/.bin/vitest run')).toBe('vitest')
  expect(heavy('.\\gradlew test', 'powershell')).toBe('gradlew test')
  expect(heavy('./gradlew build')).toBe('gradlew build')
  expect(heavy('python -m pytest -q')).toBe('pytest')
  expect(heavy('py -m pytest')).toBe('pytest')
  expect(heavy('npm run test:unit')).toBe('npm run test')
  expect(heavy('npm run --silent test')).toBe('npm run test')
  expect(heavy('npm test')).toBe('npm run test')
  expect(heavy('npm t')).toBe('npm run test')
  expect(heavy('pnpm --filter web test')).toBe('pnpm run test')
  expect(heavy('pnpm -r build')).toBe('pnpm run build')
  expect(heavy('yarn workspace x build')).toBe(null)
  expect(heavy('pnpm exec vitest')).toBe('vitest')
  expect(heavy('C:\\Program Files\\nodejs\\npm.cmd test', 'powershell')).toBe(null)
  expect(heavy('& "C:\\Program Files\\nodejs\\npm.cmd" test', 'powershell')).toBe('npm run test')
  expect(heavy('git -C repo push origin main')).toBe('git push')
  expect(heavy('time nice -n 10 cargo test')).toBe('cargo test')
  expect(heavy('env -u CI pytest')).toBe('pytest')
  expect(heavy('time -o timing.txt npm test')).toBe('npm run test')
  expect(heavy('nice --adjustment 5 vitest')).toBe('vitest')
  expect(heavy('sudo -u builduser -g staff cargo test')).toBe('cargo test')
  expect(heavy('env --chdir=web next build')).toBe('next build')
  expect(heavy('npx -p typescript@5.6.3 tsc -p .')).toBe('tsc')
  // 0.6 (G8): light by default; still heavy when a user lists it.
  expect(heavy('codex exec -s read-only - < prompt.txt')).toBe(null)
  expect(heavyPhrase('codex exec -s read-only - < prompt.txt', 'bash', parseHeavyList('codex exec, git push'))).toBe('codex exec')
  expect(heavy('docker compose build web')).toBe('docker compose build')
})

test('heavy: segments, quotes, nested shells and substitutions', () => {
  expect(heavy('cd app && npm run build 2>&1 | tail -5')).toBe('npm run build')
  expect(heavy('echo start; vitest run')).toBe('vitest')
  expect(heavy('bash -c "cd x && vitest run"')).toBe('vitest')
  expect(heavy('pwsh -NoProfile -Command "npx tsc --noEmit"')).toBe('tsc')
  expect(heavy('cmd /c npm test')).toBe('npm run test')
  expect(heavy('powershell.exe -Command "Get-ChildItem; npm run lint"', 'powershell')).toBe('npm run lint')
  expect(heavy('OUT=$(npx vitest run --reporter=json)')).toBe('vitest')
  expect(heavy('echo "result: $(npx tsc)"')).toBe('tsc')
  expect(heavy('(cd web && next build)')).toBe('next build')
  expect(heavy('$job = Start-Job { npm test }', 'powershell')).toBe('npm run test')
})

test('heavy: not heavy — mentions, data, help, light commands', () => {
  expect(heavy('echo vitest')).toBe(null)
  expect(heavy('git log --grep vitest')).toBe(null)
  expect(heavy('git status && git diff')).toBe(null)
  expect(heavy('vitest --version')).toBe(null)
  expect(heavy('tsc --help')).toBe(null)
  expect(heavy('cat jest.config.js')).toBe(null)
  expect(heavy('grep -r "npm test" .')).toBe(null)
  expect(heavy("echo 'a; vitest run'")).toBe(null)
  expect(heavy('echo a\\; vitest run')).toBe(null)
  expect(heavy('# vitest run\nls')).toBe(null)
  expect(heavy('cat <<EOF > x.sh\nnpm test\nvitest run\nEOF\nls')).toBe(null)
  expect(heavy("$s = @'\nnpm test\n'@\nWrite-Output $s", 'powershell')).toBe(null)
  expect(heavy('<# npm test #> Get-ChildItem', 'powershell')).toBe(null)
  expect(heavy('Get-ChildItem -Recurse', 'powershell')).toBe(null)
  expect(heavy('npm install')).toBe(null)
  expect(heavy('npm run dev')).toBe(null)
  expect(heavy('pnpm install')).toBe(null)
  expect(heavy('git pushd')).toBe(null)
  expect(heavy('tscx build')).toBe(null)
  expect(heavy('')).toBe(null)
})

test('heavy: a custom list replaces the default; watch mode stays heavy', () => {
  const list = parseHeavyList('ping, make')
  expect(heavyPhrase('ping -n 20 127.0.0.1', 'powershell', list)).toBe('ping')
  expect(heavyPhrase('vitest run', 'bash', list)).toBe(null)
  expect(heavy('vitest --watch')).toBe('vitest')
  expect(heavy('tsc -w')).toBe('tsc')
})

// ── claims ──────────────────────────────────────────────────────────────────────────────────────────────────────

const claim = (over: Partial<Claim>): Claim => ({
  id: 'inc1-1', inc: 'inc1', agent: null, phrase: 'vitest', project: 'p', claimAt: T0, kind: 'fg', deadline: T0 + 3 * MIN, ...over,
})
const fileOf = (sessionId: string, claims: Claim[], gen = 1): HeavyFile => ({ v: 1, sessionId, gen, claims })
const seen = (slot: number, file: HeavyFile | 'unreadable', isOwnerLive = true, mtimeMs = T0): SeenFile => ({ slot, file, mtimeMs, isOwnerLive, project: `proj${slot}` })

test('heavy file validation: a written file reads back; malformed parts refuse it; no command line field', () => {
  const f = fileOf('s1', [claim({}), claim({ id: 'inc1-2', kind: 'bg', deadline: 0, taskId: 'b12', keys: ['10@123'], unknownSince: null })])
  expect(asHeavyFile(JSON.parse(JSON.stringify(f)), T0 + MIN)).toEqual(f)
  expect(asHeavyFile({ ...f, gen: 0 }, T0)).toBe(null)
  expect(asHeavyFile({ ...f, claims: [{ ...claim({}), kind: 'x' }] }, T0)).toBe(null)
  expect(asHeavyFile({ ...f, claims: [claim({ taskId: 'bad id!' })] }, T0)).toBe(null)
  expect(asHeavyFile({ ...f, claims: [claim({ claimAt: T0 + 10 * MIN })] }, T0)).toBe(null)
  expect(asHeavyFile('nope', T0)).toBe(null)
})

test('holds: foreground until its deadline; past it, held while the owner lives (unknown), never timed out (0.3 Q3)', () => {
  const c = claim({})
  expect(holds(c, false, T0 + 2 * MIN, CFG, unknown, 'windows')).toBe(true)
  expect(holds(c, false, T0 + 4 * MIN, CFG, unknown, 'windows')).toBe(false)
  expect(holds(c, true, T0 + 4 * MIN, CFG, unknown, 'windows')).toBe(true)
  expect(holds(c, true, T0 + 3 * MIN + 61 * MIN, CFG, unknown, 'windows')).toBe(true)
  expect(holds(claim({ kind: 'wait' }), true, T0, CFG, unknown, 'windows')).toBe(false)
})

test('holds: background of an ended owner — alive keys hold forever; dead keys free it (Windows), not on macOS', () => {
  const c = claim({ kind: 'bg', deadline: 0, keys: ['10@1'], convertedAt: T0, seenAliveAt: T0 + MIN })
  const late = T0 + 6 * 60 * MIN
  expect(holds(c, false, late, CFG, () => 'alive', 'windows')).toBe(true)
  expect(holds(c, false, late, CFG, () => 'dead', 'windows')).toBe(false)
  // macOS: dead is not proof; held as unknown, 4 h from the last time it was seen alive.
  expect(holds(c, false, T0 + 3 * 60 * MIN, CFG, () => 'dead', 'macos')).toBe(true)
  expect(holds(c, false, T0 + MIN + UNKNOWN_CAP_MS + 1, CFG, () => 'dead', 'macos')).toBe(false)
  // No fresh table: unknown, held 4 h from the last time seen alive.
  expect(holds(c, false, T0 + 3 * 60 * MIN, CFG, unknown, 'windows')).toBe(true)
  expect(holds(c, false, T0 + MIN + UNKNOWN_CAP_MS + 1, CFG, unknown, 'windows')).toBe(false)
  // Unknown liveness recorded by a live owner: held until evidence or the person (0.3 Q3), not for the hold only;
  // once the owner has ended, the hold counts from then as before.
  const u = { ...c, unknownSince: T0 + 10 * MIN }
  expect(holds(u, true, T0 + 69 * MIN, CFG, () => 'alive', 'windows')).toBe(true)
  expect(holds(u, true, T0 + 5 * 60 * MIN, CFG, () => 'alive', 'windows')).toBe(true)
  expect(holds(u, false, T0 + 69 * MIN, CFG, () => 'alive', 'windows')).toBe(true)
  expect(holds(u, false, T0 + 71 * MIN, CFG, () => 'alive', 'windows')).toBe(false)
})

test('holders: an unreadable file holds every slot — 15 min with a live owner, 4 h without', () => {
  const cfg4 = { ...CFG, heavySlots: 4 }
  const hs = holders([seen(3, 'unreadable', true, T0)], 'me', T0 + 10 * MIN, cfg4, unknown, 'windows')
  expect(hs.reduce((s, h) => s + h.weight, 0)).toBe(4)
  expect(holders([seen(3, 'unreadable', true, T0)], 'me', T0 + 16 * MIN, cfg4, unknown, 'windows').length).toBe(0)
  expect(holders([seen(3, 'unreadable', false, T0)], 'me', T0 + 3 * 60 * MIN, cfg4, unknown, 'windows').length).toBe(1)
  expect(holders([seen(3, 'unreadable', false, T0)], 'me', T0 + 5 * 60 * MIN, cfg4, unknown, 'windows').length).toBe(0)
})

test('precheck: slot full; slot free; older waiter of another session first; two slots', () => {
  const at = T0 + MIN
  const other = seen(1, fileOf('other', [claim({})]))
  expect(precheck([other], 'me', null, at, CFG, unknown, 'windows')).toMatchObject({ ok: false, why: 'slot' })
  expect(precheck([], 'me', null, at, CFG, unknown, 'windows')).toEqual({ ok: true })
  const waiting = seen(1, fileOf('other', [claim({ kind: 'wait', since: T0, deadline: T0 + 15 * MIN, notifiedAt: null })]))
  expect(precheck([waiting], 'me', null, at, CFG, unknown, 'windows')).toMatchObject({ ok: false, why: 'queue', ahead: 1 })
  // This session's own ticket is older: it goes first.
  const mine = seen(2, fileOf('me', [claim({ id: 'm-1', kind: 'wait', since: T0 - MIN, deadline: T0 + 15 * MIN })]))
  expect(precheck([waiting, mine], 'me', null, at, CFG, unknown, 'windows')).toEqual({ ok: true })
  // Two slots, one used, one older waiter: the free slot is that waiter's.
  const cfg2 = { ...CFG, heavySlots: 2 }
  const used = seen(3, fileOf('third', [claim({ id: 't-1' })]))
  expect(precheck([used, waiting], 'me', null, at, cfg2, unknown, 'windows')).toMatchObject({ ok: false, why: 'queue' })
  expect(precheck([used], 'me', null, at, cfg2, unknown, 'windows')).toEqual({ ok: true })
})

test('waiters: a notified ticket blocks for 30 s only; a stale owner never blocks; lapsed tickets end', () => {
  const t = claim({ kind: 'wait', since: T0, deadline: T0 + 15 * MIN, notifiedAt: T0 + MIN })
  expect(waiters([seen(1, fileOf('a', [t]))], T0 + MIN + RESERVATION_MS).length).toBe(1)
  expect(waiters([seen(1, fileOf('a', [t]))], T0 + MIN + RESERVATION_MS + 1).length).toBe(0)
  expect(waiters([seen(1, fileOf('a', [{ ...t, notifiedAt: null }]), false)], T0 + MIN).length).toBe(0)
  expect(waiters([seen(1, fileOf('a', [{ ...t, notifiedAt: null }]))], T0 + 16 * MIN).length).toBe(0)
})

// ── 0.3: no standstill (PLAN.md › C13 and its dispositions) ─────────────────────────────────────────────────────

const idleSeen = (slot: number, file: HeavyFile, idleSince: number | null): SeenFile => ({ ...seen(slot, file), ownerIdleSince: idleSince })

test('line (R7): an idle waiter stops blocking admission after 2 min but is still in the offer view', () => {
  const t = claim({ id: 'w-1', kind: 'wait', since: T0, deadline: T0 + 15 * MIN, notifiedAt: null })
  const idle = idleSeen(1, fileOf('a', [t]), T0)
  expect(waiters([idle], T0 + 2 * MIN, 'admission').length).toBe(1)
  expect(waiters([idle], T0 + 3 * MIN, 'admission').length).toBe(0)
  expect(waiters([idle], T0 + 3 * MIN, 'offer').length).toBe(1)
  // A busy owner (or an older record with no turn state) keeps its place.
  expect(waiters([idleSeen(1, fileOf('a', [t]), null)], T0 + 10 * MIN, 'admission').length).toBe(1)
  // A newcomer is not queued behind the idle ticket.
  expect(precheck([idle], 'me', null, T0 + 3 * MIN, CFG, unknown, 'windows')).toEqual({ ok: true })
})

test('line (W3): an offer reserves the slot for 3 min from when it was made, in any state, then ends', () => {
  for (const offer of ['sending', 'sent', 'quiet'] as const) {
    const t = claim({ id: 'w-1', kind: 'wait', since: T0, deadline: T0 + 15 * MIN, offer, offerId: 'o1', offerAt: T0 + MIN })
    const f = idleSeen(1, fileOf('a', [t]), T0)
    expect(waiters([f], T0 + MIN + OFFER_MS, 'admission').length).toBe(1)
    expect(waiters([f], T0 + MIN + OFFER_MS + 1, 'admission').length).toBe(0)
    expect(waiters([f], T0 + MIN + OFFER_MS + 1, 'offer').length).toBe(0)
  }
})

test('offer fields read back; a bad offer state makes the file unreadable', () => {
  const f = fileOf('s1', [claim({ kind: 'wait', offer: 'sending', offerId: 'inc1-o3', offerAt: T0, endsWithAgent: false })])
  expect(asHeavyFile(JSON.parse(JSON.stringify(f)), T0 + MIN)).toEqual(f)
  expect(asHeavyFile({ ...f, claims: [{ ...f.claims[0], offer: 'maybe' }] }, T0)).toBe(null)
  expect(asHeavyFile({ ...f, claims: [{ ...f.claims[0], endsWithAgent: 'yes' }] }, T0)).toBe(null)
})

test('Stop list (Q4): a claim whose task is not running in it is over; running, newer and listless ones are not', () => {
  const bg = (id: string, over: Partial<Claim>) => claim({ id, kind: 'bg', deadline: 0, convertedAt: T0, unknownSince: T0, keys: [], ...over })
  const claims = [
    bg('a-1', { taskId: 'gone1' }),
    bg('a-2', { taskId: 'run1' }),
    bg('a-3', { taskId: 'done1' }),
    bg('a-4', { taskId: 'new1', convertedAt: T0 + 10 * MIN - 1_000 }),
    bg('a-5', { phrase: 'npm run test' }),
    bg('a-6', { phrase: 'vitest' }),
    claim({ id: 'a-7' }),
  ]
  const tasks = [
    { id: 'run1', type: 'shell', status: 'running', command: 'npm run test' },
    { id: 'done1', type: 'shell', status: 'completed', command: 'x' },
    { id: 'ag1', type: 'subagent', status: 'running' },
  ]
  expect(overByStopList(claims, tasks, T0 + 10 * MIN).sort()).toEqual(['a-1', 'a-3', 'a-6'])
  // The 11-29 case: the main loop's list is empty after the sub-agent ended with its shell.
  expect(overByStopList([bg('rs-4', { taskId: 'bcm0ghe1n', agent: 'ab4ad' })], [], T0 + 10 * MIN)).toEqual(['rs-4'])
  expect(overByStopList(claims, undefined, T0 + 10 * MIN)).toEqual([])
})

test('agent end (V1): only claims flagged to end with that agent are over', () => {
  const claims = [
    claim({ id: 'b-1', kind: 'bg', deadline: 0, agent: 'ag1', endsWithAgent: true }),
    claim({ id: 'b-2', kind: 'bg', deadline: 0, agent: 'ag1' }),
    claim({ id: 'b-3', kind: 'bg', deadline: 0, agent: 'ag2', endsWithAgent: true }),
    claim({ id: 'b-4', kind: 'bg', deadline: 0, agent: null, endsWithAgent: true }),
  ]
  expect(overByAgentEnd(claims, new Set(['ag1']))).toEqual(['b-1'])
  expect(overByAgentEnd(claims, new Set())).toEqual([])
})

test('standstill (K8): every holder a ghost and every waiter idle; not when a holder is seen or a waiter busy', () => {
  const ghost = claim({ id: 'g-1', kind: 'bg', deadline: 0, unknownSince: T0, keys: [] })
  const ticket = claim({ id: 'w-1', kind: 'wait', since: T0, deadline: T0 + 15 * MIN })
  const at = T0 + 10 * MIN
  const files = [seen(1, fileOf('owner', [ghost])), idleSeen(2, fileOf('waiter', [ticket]), T0 + MIN)]
  const hs = holders(files, 'me', at, CFG, unknown, 'windows')
  const line = waiters(files, at, 'offer')
  expect(isStandstill(hs, line, files, at)).toBe(true)
  const busy = [files[0]!, idleSeen(2, fileOf('waiter', [ticket]), null)]
  expect(isStandstill(hs, waiters(busy, at, 'offer'), busy, at)).toBe(false)
  const seenRun = [seen(1, fileOf('owner', [{ ...ghost, keys: ['10@1'] }])), files[1]!]
  expect(isStandstill(holders(seenRun, 'me', at, CFG, unknown, 'windows'), line, seenRun, at)).toBe(false)
  expect(isStandstill([], line, files, at)).toBe(false)
})

test('rank: claimAt, then sessionId, then id; unreadable files rank first', () => {
  const a = seen(1, fileOf('bbb', [claim({ id: 'x-1', claimAt: T0 })]))
  const b = seen(2, fileOf('aaa', [claim({ id: 'y-1', claimAt: T0 })]))
  const hs = holders([a, b], 'me', T0, CFG, unknown, 'windows')
  expect(rankOf(hs, 'aaa', 'y-1')).toBe(0)
  expect(rankOf(hs, 'bbb', 'x-1')).toBe(1)
  const withBad = holders([a, b, seen(3, 'unreadable')], 'me', T0, CFG, unknown, 'windows')
  expect(rankOf(withBad, 'aaa', 'y-1')).toBe(1)
  expect(rankOf(hs, 'aaa', 'nope')).toBe(Infinity)
})

test('refusal text: names the reason, the limit, the override and says not to poll', () => {
  const t = refusalText('vitest', 'Another Claude session (OpExHQ) has run a heavy command (git push) for 4 min', 1)
  expect(t).toContain('vitest was not started')
  expect(t).toContain('only 1 heavy command runs at a time')
  expect(t).toContain('/pace allow')
  expect(t).toContain('do not sleep or poll')
})

// ── background processes ────────────────────────────────────────────────────────────────────────────────────────

const proc = (pid: number, ppid: number, createdMs: number): Proc => ({
  pid, ppid, name: 'x', created: String(createdMs), createdMs, cpuSec: 0, cpuPct: null, mem: 0, ioRead: null, ioWrite: null, ioRate: null, idleSince: null,
})

test('background: the new descendants of the root are captured; older ones are not', () => {
  const procs = [proc(100, 1, T0 - 60 * MIN), proc(200, 100, T0 - 30 * MIN), proc(300, 100, T0 + 1_000), proc(301, 300, T0 + 2_000), proc(400, 5, T0 + 1_000)]
  expect(newDescendants(procs, { pid: 100, created: String(T0 - 60 * MIN) }, T0).sort()).toEqual([`300@${T0 + 1_000}`, `301@${T0 + 2_000}`])
})

test('background: a shell that exits and leaves a grandchild — the grandchild keeps it alive (sticky set)', () => {
  const t1 = trackKeys([`300@${T0}`], [proc(300, 100, T0), proc(301, 300, T0 + 500)])
  expect(t1.isAlive).toBe(true)
  // The shell exits; the grandchild's ppid still names it (Windows does not reparent).
  const t2 = trackKeys(t1.keys, [proc(301, 300, T0 + 500), proc(302, 301, T0 + 900)])
  expect(t2.isAlive).toBe(true)
  expect(t2.keys).toContain(`302@${T0 + 900}`)
  // A reused pid 300 that is younger than... a process older than its recorded parent does not join.
  const t3 = trackKeys([`300@${T0}`], [proc(555, 300, T0 - 10_000)])
  expect(t3.isAlive).toBe(false)
})

test('0.5 S1: a chain started minutes after conversion joins while each link is seen once; an unseen intermediate is the stated gap', () => {
  // Converted at T0 with the push shell (300). 8 min later its hook starts node (310), then Vitest workers (311, 312).
  let t = trackKeys([`300@${T0}`], [proc(300, 100, T0)])
  t = trackKeys(t.keys, [proc(300, 100, T0), proc(310, 300, T0 + 8 * MIN)])
  t = trackKeys(t.keys, [proc(310, 300, T0 + 8 * MIN), proc(311, 310, T0 + 8 * MIN + 5_000), proc(312, 310, T0 + 8 * MIN + 6_000)])
  expect(t.keys).toContain(`311@${T0 + 8 * MIN + 5_000}`)
  expect(t.keys).toContain(`312@${T0 + 8 * MIN + 6_000}`)
  // Every earlier link gone, the workers alone keep it alive.
  t = trackKeys(t.keys, [proc(311, 310, T0 + 8 * MIN + 5_000)])
  expect(t.isAlive).toBe(true)
  // The gap: node (410) started and exited between two ticks, never seen; its workers name a parent never recorded.
  let g = trackKeys([`300@${T0}`], [proc(300, 100, T0)])
  g = trackKeys(g.keys, [proc(411, 410, T0 + 8 * MIN), proc(412, 410, T0 + 8 * MIN)])
  expect(g.keys).toEqual([`300@${T0}`])
  expect(g.isAlive).toBe(false)
})

test('keys date themselves: Windows FILETIME, epoch ms, macOS lstart text; anything else is unknown', () => {
  expect(keyCreatedMs(`5@${String((T0 + 11_644_473_600_000) * 10_000)}`)).toBe(T0)
  expect(keyCreatedMs(`5@${T0}`)).toBe(T0)
  expect(keyCreatedMs('5@Sat Nov 29 16:35:18 2026')).toBe(Date.parse('Nov 29 2026 16:35:18'))
  expect(keyCreatedMs('5@')).toBe(0)
  expect(keyCreatedMs('5@soon')).toBe(0)
})

test('background update: alive → seen; emptied early → unknown; emptied later → released (Windows), unknown (macOS)', () => {
  const c = claim({ kind: 'bg', deadline: 0, keys: [`300@${T0}`], convertedAt: T0, seenAliveAt: T0, unknownSince: null })
  const alive = updateBackground(c, [proc(300, 100, T0)], T0 + 5 * MIN, CFG, 'windows')
  expect(alive?.seenAliveAt).toBe(T0 + 5 * MIN)
  expect(updateBackground(c, [], T0 + 60_000, CFG, 'windows')?.unknownSince).toBe(T0 + 60_000)
  expect(updateBackground(c, [], T0 + 5 * MIN, CFG, 'windows')).toBe(null)
  expect(updateBackground(c, [], T0 + 5 * MIN, CFG, 'macos')?.unknownSince).toBe(T0 + 5 * MIN)
  // Keys gone after a long run on macOS: unknown from when liveness was lost (H2), and the owner keeps it until
  // evidence ends it (0.3 Q3: no time-out while the owner lives).
  const long = updateBackground(c, [], T0 + 3 * 60 * MIN, CFG, 'macos')
  expect(long?.unknownSince).toBe(T0 + 3 * 60 * MIN)
  expect(updateBackground(long!, [], T0 + 3 * 60 * MIN + 59 * MIN, CFG, 'macos')).not.toBe(null)
  expect(updateBackground(long!, [], T0 + 3 * 60 * MIN + 61 * MIN, CFG, 'macos')?.unknownSince).toBe(T0 + 3 * 60 * MIN)
  // The check failed (no table): liveness unknown from now and kept; a later sighting clears it.
  const failed = updateBackground(c, null, T0 + MIN, CFG, 'windows')
  expect(failed?.unknownSince).toBe(T0 + MIN)
  expect(updateBackground(failed!, null, T0 + 30 * MIN, CFG, 'windows')?.unknownSince).toBe(T0 + MIN)
  expect(updateBackground(failed!, null, T0 + 62 * MIN, CFG, 'windows')?.unknownSince).toBe(T0 + MIN)
  expect(updateBackground(failed!, [proc(300, 100, T0)], T0 + 30 * MIN, CFG, 'windows')?.unknownSince).toBe(null)
  // No keys at all: unknown from the conversion.
  expect(updateBackground({ ...c, keys: [] }, [], T0 + MIN, CFG, 'windows')?.unknownSince).toBe(T0)
})

// ── task signals ────────────────────────────────────────────────────────────────────────────────────────────────

test('task notifications: finished ids only; running and malformed ones are ignored', () => {
  const n = (id: string, status: string) => `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n<summary>x</summary>\n</task-notification>`
  expect(finishedTasks(n('b1x2', 'completed'))).toEqual(['b1x2'])
  expect(finishedTasks(`${n('a', 'failed')}\n${n('b', 'running')}\n${n('c', 'killed')}`)).toEqual(['a', 'c'])
  expect(finishedTasks('<task-id>a b</task-id><status>completed</status>')).toEqual([])
  expect(finishedTasks('hello')).toEqual([])
})

test('task results: GetTask status, TaskGet status, and text fallbacks', () => {
  expect(isTaskOver({ status: 'completed' }, undefined)).toBe(true)
  expect(isTaskOver({ status: 'working' }, undefined)).toBe(false)
  expect(isTaskOver({ task: { status: 'in_progress' } }, undefined)).toBe(false)
  expect(isTaskOver(undefined, '<status>running</status>')).toBe(false)
  expect(isTaskOver(undefined, '<status>completed</status> exit code 0')).toBe(true)
  expect(isTaskOver(undefined, 'some output')).toBe(false)
})

// ── CPU now and the keeper ──────────────────────────────────────────────────────────────────────────────────────

test('CPU now: Windows counters and macOS iostat; anything off is null', () => {
  expect(Math.round(parseCpuNowWindows('{"v":1,"idle0":"1000","stamp0":"2000","idle1":"1600","stamp1":"3000"}')! * 1000)).toBe(40_000)
  expect(parseCpuNowWindows('{"v":1,"idle0":"1000","stamp0":"2000","idle1":"900","stamp1":"3000"}')).toBe(null)
  expect(parseCpuNowWindows('garbage')).toBe(null)
  expect(parseCpuNowMac('cpuidle 12\n')).toBe(88)
  expect(parseCpuNowMac('cpuidle \n')).toBe(null)
})

const ft = (ms: number) => String((ms + 11_644_473_600_000) * 10_000)
const kr = (tMs: number, cpu: number, mIdle?: string, mStamp?: string): KeeperReading =>
  parseKeeper(JSON.stringify({ v: 1, t: ft(tMs), cpu: String(cpu), active: 1, members: 1, ws: 1, assigned: 1, failed: 0, pids: [1], mIdle, mStamp })) as KeeperReading

test('keeper: machine counters are read when present; CPU now from the two newest readings, fresh only', () => {
  const a = kr(T0, 0, '1000', '2000')
  const b = kr(T0 + 15_000, 0, '1600', '3000')
  expect(a.mIdle).toBe('1000')
  expect(kr(T0, 0).mIdle).toBe(null)
  expect(Math.round(keeperMachineCpu([a, b], T0 + 15_000, T0 + 20_000)! * 1000)).toBe(40_000)
  expect(keeperMachineCpu([a, b], T0 + 15_000, T0 + 60_000)).toBe(null)
  expect(keeperMachineCpu([a, kr(T0 + 30_000, 0, '1600', '3000')], T0 + 30_000, T0 + 31_000)).toBe(null)
  expect(keeperMachineCpu([b], T0 + 15_000, T0 + 16_000)).toBe(null)
})

test('keeper start (E9): a session that started mid-interval starts from its first reading in it', () => {
  const r1 = kr(T0 + 2 * MIN, 0)
  const r2 = kr(T0 + 4 * MIN, 0)
  expect(keeperStart([r1, r2], T0, T0 + 5 * MIN, 30_000)).toBe(r1)
  const before = kr(T0 - 10_000, 0)
  expect(keeperStart([before, r1, r2], T0, T0 + 5 * MIN, 30_000)).toBe(before)
  expect(keeperStart([], T0, T0 + 5 * MIN, 30_000)).toBe(null)
})

// ── 0.4: keep work moving ──────────────────────────────────────────────────────────────────────────────────────

const LIM = { headroomCpu: 60, maxWaitMs: 10 * MIN, commitLimit: 80, commitWarn: 90 }

test('0.4 bypass: spare CPU runs alongside; a busy computer still refuses; missing CPU never grants headroom', () => {
  expect(bypass(35, 50, null, T0, LIM)).toBe('headroom')
  expect(bypass(60, 50, null, T0, LIM)).toBe(null)
  expect(bypass(90, 50, null, T0, LIM)).toBe(null)
  expect(bypass(null, 50, null, T0, LIM)).toBe(null)
  // Memory at the pacing limit: no headroom.
  expect(bypass(35, 80, null, T0, LIM)).toBe(null)
  expect(bypass(35, null, null, T0, { ...LIM, headroomCpu: 0 })).toBe(null)
})

test('0.4 bypass: after the longest wait it runs at any CPU; only memory at the warning line holds it', () => {
  expect(bypass(95, 50, T0, T0 + 10 * MIN, LIM)).toBe('cap')
  expect(bypass(95, 50, T0, T0 + 10 * MIN - 1, LIM)).toBe(null)
  expect(bypass(95, 85, T0, T0 + 10 * MIN, LIM)).toBe('cap')
  expect(bypass(95, 90, T0, T0 + 30 * MIN, LIM)).toBe(null)
  expect(bypass(95, null, T0, T0 + 10 * MIN, LIM)).toBe('cap')
})

test('0.4 long holds: a claim held 15 min still holds but takes no slot, and ranks no one out', () => {
  const cfg = { ...CFG, longHoldMs: 15 * MIN }
  const push = claim({ id: 'push-1', kind: 'bg', deadline: 0, phrase: 'git push', keys: ['10@1'], convertedAt: T0 })
  const files = [seen(1, fileOf('rel', [push]))]
  const alive: KeyCheck = () => 'alive'
  // Before 15 min it fills the one slot.
  expect(precheck(files, 'me', null, T0 + 14 * MIN, cfg, alive, 'windows')).toMatchObject({ ok: false, why: 'slot' })
  // After: listed, weight 0, so the slot is free.
  const hs = holders(files, 'me', T0 + 15 * MIN, cfg, alive, 'windows')
  expect(hs).toHaveLength(1)
  expect(hs[0]).toMatchObject({ weight: 0, long: true })
  expect(precheck(files, 'me', null, T0 + 15 * MIN, cfg, alive, 'windows')).toEqual({ ok: true })
  const mine = claim({ id: 'm-1', claimAt: T0 + 16 * MIN, deadline: T0 + 20 * MIN })
  const both = holders([...files, seen(2, fileOf('me', [mine]))], 'me', T0 + 16 * MIN, cfg, alive, 'windows')
  expect(rankOf(both, 'me', 'm-1')).toBe(0)
  // Without longHoldMs (0.3 config) nothing changes.
  expect(precheck(files, 'me', null, T0 + 60 * MIN, CFG, alive, 'windows')).toMatchObject({ ok: false, why: 'slot' })
})

test('0.4 three sessions: one long push gate, two others both get to run', () => {
  const cfg = { ...CFG, heavySlots: defaultSlots(24), longHoldMs: 15 * MIN }
  expect(cfg.heavySlots).toBe(3)
  const push = seen(1, fileOf('rel', [claim({ id: 'p', kind: 'bg', deadline: 0, keys: ['10@1'], convertedAt: T0 })]))
  const alive: KeyCheck = () => 'alive'
  const at = T0 + 2 * MIN
  expect(precheck([push], 'web', null, at, cfg, alive, 'windows')).toEqual({ ok: true })
  const web = seen(2, fileOf('web', [claim({ id: 'w', claimAt: at, deadline: at + 3 * MIN })]))
  expect(precheck([push, web], 'ops', null, at, cfg, alive, 'windows')).toEqual({ ok: true })
})

test('0.4 defaultSlots: one per 8 logical processors, 2 to 6', () => {
  expect(defaultSlots(4)).toBe(2)
  expect(defaultSlots(8)).toBe(2)
  expect(defaultSlots(24)).toBe(3)
  expect(defaultSlots(32)).toBe(4)
  expect(defaultSlots(128)).toBe(6)
  expect(defaultSlots(Number.NaN)).toBe(2)
})

test('0.4 texts: the refusal says the longest wait and lists other work; the bypass note says why', () => {
  const t = refusalText('vitest', 'Busy', 3, false, 10 * MIN)
  expect(t).toContain('waits at most 10 min')
  expect(t).toContain('plan or review the next step')
  expect(refusalText('vitest', 'Busy', 3)).not.toContain('waits at most')
  expect(bypassNote('vitest', 'cap', 95, 12 * MIN)).toContain('waited 12 min')
  expect(bypassNote('vitest', 'headroom', 34.6, 0)).toContain('spare CPU (35%)')
})

const LIMITS = { pacingCpu: 85, commitLimit: 80 }

test('0.5 offerable (B1): every limit must pass; the one that refused needs 5 points to spare; unknown passes', () => {
  // A slot waiter: no hysteresis, but the CPU and memory limits still apply (the field bug: offered at 88 %).
  expect(offerable('slot', 70, 50, LIMITS)).toBe(true)
  expect(offerable('slot', 88, 50, LIMITS)).toBe(false)
  expect(offerable('slot', 84, 80, LIMITS)).toBe(false)
  expect(offerable('queue', 84.9, 79.9, LIMITS)).toBe(true)
  // A CPU waiter: under 80.
  expect(offerable('cpu', 82, 50, LIMITS)).toBe(false)
  expect(offerable('cpu', 80, 50, LIMITS)).toBe(false)
  expect(offerable('cpu', 79.9, 50, LIMITS)).toBe(true)
  // A memory waiter: commit under 75, CPU under 85.
  expect(offerable('mem', 50, 77, LIMITS)).toBe(false)
  expect(offerable('mem', 50, 74, LIMITS)).toBe(true)
  expect(offerable('mem', 86, 50, LIMITS)).toBe(false)
  // Missing readings never hold an offer (admit lets the command run without them too).
  expect(offerable('cpu', null, null, LIMITS)).toBe(true)
})

test('0.5 offer texts (B2): the reason the waiter waited, with both figures when known', () => {
  expect(whyOf({})).toBe('slot')
  expect(whyOf({ why: 'cpu' })).toBe('cpu')
  expect(offerLabel('slot')).toBe('heavy slot free')
  expect(offerLabel('queue')).toBe('heavy slot free')
  expect(offerLabel('cpu')).toBe('CPU back under the limit')
  expect(offerLabel('mem')).toBe('memory back under the limit')
  expect(waitedBecause('slot', undefined, null, 0)).toBe('because the heavy slots were full')
  expect(waitedBecause('cpu', 88, 76.4, 85)).toBe("because the computer's CPU was at 88% (limit 85%); it is now 76%")
  expect(waitedBecause('cpu', undefined, null, 85)).toBe("because the computer's CPU was high (limit 85%)")
  expect(waitedBecause('mem', 83, 72, 80)).toBe("because the computer's memory was 83% committed (limit 80%); it is now 72%")
  expect(waitedBecause('slot', 88, 70, 85)).not.toContain('another session')
})

test('0.5 F4 /pace holder load: fresh load shown with its age; stale, missing or null not shown', () => {
  const T = 1_800_000_000_000
  expect(holderLoadText({ at: T - 2 * 60_000, cpu: 91.6 }, T)).toBe(' · its session uses 92% of the computer (2 min ago)')
  expect(holderLoadText({ at: T - 10_000, cpu: 40 }, T)).toBe(' · its session uses 40% of the computer (just now)')
  expect(holderLoadText({ at: T - 15 * 60_000, cpu: 40 }, T)).toContain('15 min ago')
  expect(holderLoadText({ at: T - 15 * 60_000 - 1, cpu: 40 }, T)).toBe('')
  expect(holderLoadText({ at: T, cpu: null }, T)).toBe('')
  expect(holderLoadText(null, T)).toBe('')
  expect(holderLoadText(undefined, T)).toBe('')
})

test('0.5 F4 worker hint: per runner, only without a cap, only on 8+ logical processors', () => {
  const h = (cmd: string, cores = 24) => workerHint(cmd, 'bash', heavy(cmd)!, cores)
  expect(h('npx vitest run')).toContain('add `--maxWorkers=6` to vitest')
  expect(h('npx vitest run', 16)).toContain('--maxWorkers=4')
  expect(h('npx vitest run', 6)).toBe(null)
  expect(h('npx vitest run --maxWorkers=4')).toBe(null)
  expect(h('npx vitest run --maxWorkers 4')).toBe(null)
  expect(h('npx vitest run --poolOptions.threads.maxThreads=3')).toBe(null)
  expect(h('npx vitest run --no-file-parallelism')).toBe(null)
  expect(h('npx jest --runInBand')).toBe(null)
  expect(h('npx jest -w 4')).toBe(null)
  expect(h('npx jest -i')).toBe(null)
  expect(h('npx jest')).toContain('add `--maxWorkers=6` to jest')
  expect(h('npx playwright test')).toContain('add `--workers=6` to playwright test')
  expect(h('npx playwright test --workers=2')).toBe(null)
  expect(h('npx playwright test -j 2')).toBe(null)
  // pytest is one process without -n; only a wide -n gets a hint.
  expect(h('python -m pytest -q')).toBe(null)
  expect(h('pytest -n auto')).toContain('use `-n 6`')
  expect(h('pytest -n 16')).toContain('use `-n 6`')
  expect(h('pytest -n 4')).toBe(null)
  // Package-manager scripts: the cap must be passed after --.
  expect(h('npm test')).toContain('pass `-- --maxWorkers=6`')
  expect(h('pnpm test:unit')).toContain('if this script runs Vitest or Jest')
  expect(h('npm test -- --maxWorkers=3')).toBe(null)
  expect(h('npm test --maxWorkers=3')).toContain('pass `-- --maxWorkers=6`')
  // Exact names only (r2 #10).
  expect(h('npx vitest run --workers-debug')).toContain('--maxWorkers=6')
  expect(h('npx vitest run --poolOptions.threads.isolate=false')).toContain('--maxWorkers=6')
  expect(h('npx vitest run --maxWorkersX=2')).toContain('--maxWorkers=6')
  // Inside a nested shell and after a cd.
  expect(h('cd app && bash -c "npx vitest run"')).toContain('--maxWorkers=6')
  // Not a test runner: no hint.
  expect(workerHint('npx tsc --noEmit', 'bash', 'tsc', 24)).toBe(null)
})

test('0.5 claims: why, whyPct and late read back; bad values make the file unreadable; phrases clip to 80', () => {
  const base = { id: 'a-1', inc: 'a', agent: null, phrase: 'vitest', project: 'p', claimAt: T0, kind: 'wait' as const, deadline: T0 + MIN }
  const ok = asHeavyFile({ v: 1, sessionId: 's', gen: 1, claims: [{ ...base, why: 'cpu', whyPct: 88 }, { ...base, id: 'a-2', kind: 'fg', late: true }] }, T0)
  expect(ok?.claims.map(c => [c.why, c.whyPct, c.late])).toEqual([['cpu', 88, undefined], [undefined, undefined, true]])
  // A 0.4 ticket (none of the new fields) still reads.
  expect(asHeavyFile({ v: 1, sessionId: 's', gen: 1, claims: [base] }, T0)).not.toBe(null)
  expect(asHeavyFile({ v: 1, sessionId: 's', gen: 1, claims: [{ ...base, why: 'disk' }] }, T0)).toBe(null)
  expect(asHeavyFile({ v: 1, sessionId: 's', gen: 1, claims: [{ ...base, whyPct: 140 }] }, T0)).toBe(null)
  expect(asHeavyFile({ v: 1, sessionId: 's', gen: 1, claims: [{ ...base, late: 'yes' }] }, T0)).toBe(null)
  const long = 'x'.repeat(200)
  expect(clipPhrase(long).length).toBe(PHRASE_MAX)
  expect(clipPhrase('vitest')).toBe('vitest')
  expect(asHeavyFile({ v: 1, sessionId: 's', gen: 1, claims: [{ ...base, phrase: clipPhrase(long) }] }, T0)).not.toBe(null)
})

test('0.5 F3b light calls: background ones end by notice, Stop list (with margin), agent end, or 4 h', () => {
  const T = 1_800_000_000_000
  const light = [
    { id: 'a', at: T, agent: null },
    { id: 'b', at: T, agent: null, taskId: 'tb', convertedAt: T },
    { id: 'c', at: T, agent: 'ag1', taskId: 'tc', convertedAt: T, endsWithAgent: true },
    { id: 'd', at: T, agent: 'ag2', taskId: 'td', convertedAt: T + 59_000 },
  ]
  expect(lightOverByNotice(light, ['tb', 'zz'])).toEqual(['b'])
  expect(lightOverByNotice(light, [])).toEqual([])
  // Stop at T+60 s: tb not running → over; tc running; td moved within the 2-s margin → kept.
  expect(lightOverByStopList(light, [{ id: 'tc', type: 'shell', status: 'running' }], T + 60_000)).toEqual(['b'])
  expect(lightOverByStopList(light, undefined, T + 60_000)).toEqual([])
  expect(lightOverByAgentEnd(light, new Set(['ag1', 'ag2']))).toEqual(['c'])
  expect(lightExpired(light, T + 4 * 3600_000)).toEqual([])
  expect(lightExpired(light, T + 4 * 3600_000 + 1)).toEqual(['b', 'c'])
})
