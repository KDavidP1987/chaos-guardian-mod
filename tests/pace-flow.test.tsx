import { expect, mock, test } from 'claude-code/testing'

import type { Claim, HeavyFile, Slot } from '../types'

// Pacing through the engine kit: the real tool.call hook, the heavy files on a fake disk, the mocked clock.
const BASE = '/home/me/.claude/chaos-guardian'
const MIN = 60_000
const T0 = 1_800_000_000_000
const ft = (ms: number) => String((ms + 11_644_473_600_000) * 10_000)
// Loosely typed: the tool union is too large for a literal Bash input to check quickly.
const call = ($: any, input: Record<string, unknown>): Promise<any> => $.tool.call(input)

function engine(on: any, files: Map<string, string>, runs: string[], cpuNow: () => string = () => '', listFails = (_: string) => false, writeFails = (_: string, _text: string) => false) {
  on('env.get', (_: unknown, e: { name: string }) => ({ value: e.name === 'HOME' ? '/home/me' : undefined }))
  on('session.id', () => ({ value: 'me-session' }))
  on('session.machine', () => ({ value: { sysname: 'Windows_NT', release: '10', machine: 'x86_64', runtimes: [] } }))
  on('command.register', (_: unknown, e: { name: string }) => ({ value: { command: e.name } }))
  const key = (p: string) => p.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')
  on('fs.exists', (_: unknown, e: { path: string }) => ({ value: [...files.keys()].some(f => f === key(e.path) || f.startsWith(`${key(e.path)}/`)) }))
  on('fs.list', (_: unknown, e: { path: string }) => {
    const dir = key(e.path)
    if (listFails(dir)) throw new Error('EIO')
    return {
      value: [...files.keys()].filter(f => f.startsWith(`${dir}/`) && !f.slice(dir.length + 1).includes('/'))
        .map(p => ({ name: p.split('/').pop(), kind: 'file', size: 1, mtimeMs: T0, isLink: false })),
    }
  })
  on('fs.read', (_: unknown, e: { path: string }) => {
    const text = files.get(key(e.path))
    if (text === undefined) throw new Error('ENOENT')
    return { value: text }
  })
  on('fs.write', (_: unknown, e: { path: string; text: string }) => {
    if (writeFails(key(e.path), e.text)) throw new Error('EIO')
    files.set(key(e.path), e.text)
    return { value: undefined }
  })
  on('process.run', (_: unknown, e: { argv: string[] }) => {
    const script = String(e.argv[e.argv.length - 1]).split('/').pop() ?? ''
    runs.push(script)
    const stdout = script === 'cpu-now-windows.ps1' ? cpuNow() : ''
    return { value: { exitCode: stdout ? 0 : 1, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('ui.toast', () => ({ value: undefined }))
  on('prompt.submit', (_: unknown, e: { text: string }) => ({ text: e.text }))
}

/** The engine's own Bash: answers every call that reaches it, and counts them. */
function bash(on: any, ran: string[], taskId: string | null = null) {
  on('tool.call', (_: unknown, e: { tool: string; command?: string }) => {
    ran.push(String(e.command))
    return { result: { stdout: 'ok', stderr: '', interrupted: false, ...(taskId ? { backgroundTaskId: taskId } : {}) }, text: 'ok' }
  })
}

/** Runs `p` while the mocked clock moves in small steps (pacing sleeps 250 ms to confirm each write). */
async function settle<T>(clock: { advance(ms: number): Promise<void> }, p: Promise<T>): Promise<T> {
  let done = false
  let value: T
  p.then(v => { done = true; value = v }, () => { done = true })
  for (let i = 0; i < 200 && !done; i++) await clock.advance(100)
  expect(done).toBe(true)
  return value!
}

/** Moves the mocked clock in 100 ms steps, so sleeps started along the way (confirming writes) wake too. */
async function step(clock: { advance(ms: number): Promise<void> }, ms: number) {
  for (let t = 0; t < ms; t += 100) await clock.advance(100)
}

const otherSlot = (beat: number): Slot => ({
  v: 1, sessionId: 'other', name: 'OpExHQ', cwd: '/w/opexhq', rootPid: 4000, rootCreated: ft(T0 - 90 * MIN),
  startedAt: T0 - 90 * MIN, heartbeatAt: beat, tree: [], load: null,
})
const otherClaim = (over: Partial<Claim> = {}): Claim => ({
  id: 'x-1', inc: 'x', agent: null, phrase: 'git push', project: 'OpExHQ', claimAt: T0 - 4 * MIN, kind: 'fg', deadline: T0 + 10 * MIN, ...over,
})
const heavyOf = (sessionId: string, claims: Claim[]): HeavyFile => ({ v: 1, sessionId, gen: 1, claims })
const mine = (files: Map<string, string>): HeavyFile | null => {
  for (const [k, v] of files) if (k.startsWith(`${BASE}/heavy/`)) { const f = JSON.parse(v) as HeavyFile; if (f.sessionId === 'me-session') return f }
  return null
}

async function start($: any, clock: { advance(ms: number): Promise<void> }) {
  await $.session.start({ cwd: '/work/my-project', surface: 'terminal', isInteractive: true } as any)
  // Past the 2-second settle after a (re)load (O1).
  await clock.advance(2_500)
}

test('another session holds the heavy slot: the heavy command is refused with the reason; a light one runs', async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  bash(on, ran)
  files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(T0)))
  files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', [otherClaim()])))
  await start($, clock)
  const r = await settle(clock, call($,{ tool: 'Bash', command: 'cd app && npx vitest run' }))
  expect(ran).toEqual([])
  const why = String((r as { deny?: string; text?: string }).deny ?? (r as { text?: string }).text)
  expect(why).toContain('vitest was not started')
  expect(why).toContain('OpExHQ')
  expect(why).toContain('git push')
  expect(why).toContain('do not sleep or poll')
  // Its place in line is recorded, without the command line.
  const f = mine(files)!
  expect(f.claims.map(c => c.kind)).toEqual(['wait'])
  expect(JSON.stringify(f).includes('cd app')).toBe(false)
  await settle(clock, call($,{ tool: 'Bash', command: 'git status' }))
  expect(ran).toEqual(['git status'])
  // A repeat within 2 minutes is one short line.
  const again = await settle(clock, call($,{ tool: 'Bash', command: 'npx vitest run' }))
  expect(String((again as { deny?: string; text?: string }).deny ?? (again as { text?: string }).text)).toContain('still waits')
})

test('a free slot: the command runs, holds the slot while it runs, and releases it after', async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  let seenDuring: HeavyFile | null = null
  ;(on as any)('tool.call', (_: unknown, e: { command?: string }) => {
    seenDuring = mine(files)
    ran.push(String(e.command))
    return { result: { stdout: 'ok', stderr: '', interrupted: false }, text: 'ok' }
  })
  await start($, clock)
  await settle(clock, call($,{ tool: 'Bash', command: 'npm test' }))
  expect(ran).toEqual(['npm test'])
  expect(seenDuring!.claims.map(c => [c.kind, c.phrase])).toEqual([['fg', 'npm run test']])
  // Released after the call (asynchronously, with its confirming write).
  await clock.advance(2_000)
  expect(mine(files)!.claims).toEqual([])
  // The CPU was read (no keeper here: the one-second script, which failed, so unknown → allowed).
  expect(runs.filter(s => s === 'cpu-now-windows.ps1').length).toBe(2)
})

test('CPU over the limit: refused with the figure; /pace allow lets the next one through once', async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  // 95 % busy.
  engine(on, files, runs, () => '{"v":1,"idle0":"1000","stamp0":"2000","idle1":"1050","stamp1":"3000"}')
  bash(on, ran)
  await start($, clock)
  const r = await settle(clock, call($,{ tool: 'Bash', command: 'npx tsc --noEmit' }))
  expect(String((r as { deny?: string; text?: string }).deny ?? (r as { text?: string }).text)).toContain("CPU is at 95%")
  expect(ran).toEqual([])
  const out = await $.command.run({ command: 'pace', args: 'allow' } as any)
  expect(String((out as { text?: string }).text)).toContain('skips the pacing checks once')
  await settle(clock, call($,{ tool: 'Bash', command: 'npx tsc --noEmit' }))
  expect(ran).toEqual(['npx tsc --noEmit'])
  // Only once.
  await clock.advance(30_000)
  await settle(clock, call($,{ tool: 'Bash', command: 'npx tsc --noEmit' }))
  expect(ran.length).toBe(1)
})

test('sub-agents: two heavy commands of one session do not run together; the second is refused', async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  const session = mock.session(on)
  engine(on, files, runs)
  let release: (() => void) | null = null
  const ran: string[] = []
  ;(on as any)('tool.call', async (_: unknown, e: { command?: string }) => {
    ran.push(String(e.command))
    if (ran.length === 1) await new Promise<void>(r => { release = r })
    return { result: { stdout: 'ok', stderr: '', interrupted: false }, text: 'ok' }
  })
  await start($, clock)
  const first = call($,{ tool: 'Bash', command: 'npm run build', agentId: 'a1' } as any)
  for (let i = 0; i < 20 && ran.length === 0; i++) await clock.advance(100)
  expect(ran).toEqual(['npm run build'])
  const second = await settle(clock, call($,{ tool: 'Bash', command: 'vitest run', agentId: 'a2' } as any))
  const why = String((second as { deny?: string; text?: string }).deny ?? (second as { text?: string }).text)
  expect(why).toContain('vitest was not started')
  expect(why).toContain('this session')
  release!()
  await settle(clock, first)
  // The slot is free now: the waiting sub-agent is told (a row for the model, never a new turn).
  await clock.advance(35_000)
  const rows = JSON.stringify(session.appended())
  expect(rows).toContain('the heavy slot is free now')
})

test('background run: the claim stays after the call returns and ends with the task notification', async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  bash(on, ran, 'bq7x2')
  await start($, clock)
  await settle(clock, call($,{ tool: 'Bash', command: 'npx playwright test', run_in_background: true } as any))
  await clock.advance(2_000)
  const f = mine(files)!
  expect(f.claims.map(c => [c.kind, c.taskId])).toEqual([['bg', 'bq7x2']])
  await $.prompt.submit({ text: '<task-notification>\n<task-id>bq7x2</task-id>\n<status>completed</status>\n</task-notification>', origin: { kind: 'task-notification' } } as any)
  await clock.advance(2_000)
  expect(mine(files)!.claims).toEqual([])
})

test('many waiting sub-agents: places in line stop at the cap; the record stays valid and every caller is refused', async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  bash(on, ran)
  files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(T0)))
  files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', [otherClaim({ deadline: T0 + 60 * MIN })])))
  await start($, clock)
  for (let k = 0; k < 20; k++) {
    const r = await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run', agentId: `agent-${k}` }))
    expect(String(r.deny ?? r.text)).toContain('vitest')
  }
  expect(ran).toEqual([])
  const f = mine(files)!
  expect(f.claims.length).toBe(16)
  expect(f.claims.every(c => c.kind === 'wait')).toBe(true)
})

test('two sessions picked one slot: the loser moves with its running claim and leaves no copy behind', async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  let release: (() => void) | null = null
  const ran: string[] = []
  ;(on as any)('tool.call', async (_: unknown, e: { command?: string }) => {
    ran.push(String(e.command))
    await new Promise<void>(r => { release = r })
    return { result: { stdout: 'ok', stderr: '', interrupted: false }, text: 'ok' }
  })
  await start($, clock)
  const running = call($, { tool: 'Bash', command: 'npm run build' })
  for (let i = 0; i < 30 && ran.length === 0; i++) await clock.advance(100)
  expect(ran).toEqual(['npm run build'])
  const heavy = (n: number) => JSON.parse(files.get(`${BASE}/heavy/slot-0${n}.json`) ?? 'null') as HeavyFile | null
  expect(heavy(0)?.claims.map(c => c.kind)).toEqual(['fg'])
  // Another session's record now holds session slot 00 (it won the race).
  files.set(`${BASE}/sessions/slot-00.json`, JSON.stringify({ ...otherSlot(T0 + 3_000), sessionId: 'winner', name: 'winner', rootPid: 4100 }))
  await step(clock, 31_000)
  // Moved: its claim is at slot 01; slot 00 keeps no copy of it.
  expect(heavy(1)?.sessionId).toBe('me-session')
  expect(heavy(1)?.claims.map(c => c.kind)).toEqual(['fg'])
  expect(heavy(0)?.claims ?? []).toEqual([])
  release!()
  await settle(clock, running)
  await clock.advance(2_000)
  expect(heavy(1)?.claims).toEqual([])
  expect(heavy(0)?.claims ?? []).toEqual([])
})

test('a move whose clear of the old file fails: retried each tick until confirmed empty', async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  // Emptying heavy/slot-00 fails until the test allows it.
  let isDiskBad = true
  engine(on, files, runs, () => '', () => false, (path, text) => isDiskBad && path.endsWith('/heavy/slot-00.json') && text.includes('"claims":[]'))
  let release: (() => void) | null = null
  const ran: string[] = []
  ;(on as any)('tool.call', async (_: unknown, e: { command?: string }) => {
    ran.push(String(e.command))
    await new Promise<void>(r => { release = r })
    return { result: { stdout: 'ok', stderr: '', interrupted: false }, text: 'ok' }
  })
  await start($, clock)
  const running = call($, { tool: 'Bash', command: 'npm run build' })
  for (let i = 0; i < 30 && ran.length === 0; i++) await clock.advance(100)
  const heavy = (n: number) => JSON.parse(files.get(`${BASE}/heavy/slot-0${n}.json`) ?? 'null') as HeavyFile | null
  files.set(`${BASE}/sessions/slot-00.json`, JSON.stringify({ ...otherSlot(T0 + 3_000), sessionId: 'winner', name: 'winner', rootPid: 4100 }))
  await step(clock, 31_000)
  // The clear failed: the old copy is still there, the claim is also at slot 01.
  expect(heavy(0)?.claims.length).toBe(1)
  expect(heavy(1)?.claims.length).toBe(1)
  isDiskBad = false
  await step(clock, 31_000)
  expect(heavy(0)?.claims).toEqual([])
  expect(heavy(1)?.claims.length).toBe(1)
  release!()
  await settle(clock, running)
})

test('a move whose publish at the new slot fails: the old copy stays and the record does not move until it succeeds', async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  let isDiskBad = true
  engine(on, files, runs, () => '', () => false, path => isDiskBad && path.endsWith('/heavy/slot-01.json'))
  let release: (() => void) | null = null
  const ran: string[] = []
  ;(on as any)('tool.call', async (_: unknown, e: { command?: string }) => {
    ran.push(String(e.command))
    await new Promise<void>(r => { release = r })
    return { result: { stdout: 'ok', stderr: '', interrupted: false }, text: 'ok' }
  })
  await start($, clock)
  const running = call($, { tool: 'Bash', command: 'npm run build' })
  for (let i = 0; i < 30 && ran.length === 0; i++) await clock.advance(100)
  const heavy = (n: number) => JSON.parse(files.get(`${BASE}/heavy/slot-0${n}.json`) ?? 'null') as HeavyFile | null
  const record = (n: number) => JSON.parse(files.get(`${BASE}/sessions/slot-0${n}.json`) ?? 'null') as Slot | null
  files.set(`${BASE}/sessions/slot-00.json`, JSON.stringify({ ...otherSlot(T0 + 3_000), sessionId: 'winner', name: 'winner', rootPid: 4100 }))
  await step(clock, 31_000)
  // Nothing confirmed at slot 01: the old copy is still counted (no record of this session names another slot).
  expect(heavy(0)?.claims.length).toBe(1)
  expect(heavy(1)).toBe(null)
  expect(record(1)).toBe(null)
  isDiskBad = false
  await step(clock, 31_000)
  expect(heavy(1)?.claims.length).toBe(1)
  expect(record(1)?.sessionId).toBe('me-session')
  expect(heavy(0)?.claims).toEqual([])
  release!()
  await settle(clock, running)
})

test('a move whose new session record cannot be written: the old copy stays until the record reads back', async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  let isDiskBad = true
  engine(on, files, runs, () => '', () => false, path => isDiskBad && path.endsWith('/sessions/slot-01.json'))
  let release: (() => void) | null = null
  const ran: string[] = []
  ;(on as any)('tool.call', async (_: unknown, e: { command?: string }) => {
    ran.push(String(e.command))
    await new Promise<void>(r => { release = r })
    return { result: { stdout: 'ok', stderr: '', interrupted: false }, text: 'ok' }
  })
  await start($, clock)
  const running = call($, { tool: 'Bash', command: 'npm run build' })
  for (let i = 0; i < 30 && ran.length === 0; i++) await clock.advance(100)
  const heavy = (n: number) => JSON.parse(files.get(`${BASE}/heavy/slot-0${n}.json`) ?? 'null') as HeavyFile | null
  const record = (n: number) => JSON.parse(files.get(`${BASE}/sessions/slot-0${n}.json`) ?? 'null') as Slot | null
  files.set(`${BASE}/sessions/slot-00.json`, JSON.stringify({ ...otherSlot(T0 + 3_000), sessionId: 'winner', name: 'winner', rootPid: 4100 }))
  await step(clock, 31_000)
  expect(heavy(1)?.claims.length).toBe(1)
  expect(record(1)).toBe(null)
  expect(heavy(0)?.claims.length).toBe(1)
  isDiskBad = false
  await step(clock, 31_000)
  expect(record(1)?.sessionId).toBe('me-session')
  expect(heavy(0)?.claims).toEqual([])
  release!()
  await settle(clock, running)
})

test('after a reload: a copy of this session’s claims left at another slot is found and cleared; another’s unreadable file is left alone', async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  bash(on, [])
  // Left by the previous incarnation: its claims at slot 02 (a move whose clear never finished).
  files.set(`${BASE}/heavy/slot-02.json`, JSON.stringify(heavyOf('me-session', [otherClaim({ id: 'old-1', inc: 'old', project: 'my-project' })])))
  // Another slot's file is mid-write (unreadable): never touched.
  files.set(`${BASE}/heavy/slot-03.json`, '{"v":1,"sessionId":"oth')
  await start($, clock)
  await step(clock, 31_000)
  expect((JSON.parse(files.get(`${BASE}/heavy/slot-02.json`)!) as HeavyFile).claims).toEqual([])
  expect(files.get(`${BASE}/heavy/slot-03.json`)).toBe('{"v":1,"sessionId":"oth')
})

test('reload mid-move (copies at 00 and 02, no record, 01 free): the claims are adopted and published at 01 before any copy is emptied', async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  bash(on, [])
  const run1 = otherClaim({ id: 'old-1', inc: 'old', project: 'my-project', phrase: 'npm run build', deadline: T0 + 8 * MIN })
  files.set(`${BASE}/heavy/slot-00.json`, JSON.stringify(heavyOf('me-session', [run1])))
  files.set(`${BASE}/heavy/slot-02.json`, JSON.stringify(heavyOf('me-session', [run1])))
  const heavy = (n: number) => JSON.parse(files.get(`${BASE}/heavy/slot-0${n}.json`) ?? 'null') as HeavyFile | null
  await $.session.start({ cwd: '/work/my-project', surface: 'terminal', isInteractive: true } as any)
  await step(clock, 3_000)
  expect(heavy(1)?.sessionId).toBe('me-session')
  expect(heavy(1)?.claims.map(c => c.id)).toEqual(['old-1'])
  expect((JSON.parse(files.get(`${BASE}/sessions/slot-01.json`)!) as Slot).sessionId).toBe('me-session')
  expect(heavy(0)?.claims).toEqual([])
  expect(heavy(2)?.claims).toEqual([])
})

test('pacing off in settings: heavy commands are never checked', { options: { pacing: false } }, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  bash(on, ran)
  files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(T0)))
  files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', [otherClaim()])))
  await start($, clock)
  await settle(clock, call($,{ tool: 'Bash', command: 'npx vitest run' }))
  expect(ran).toEqual(['npx vitest run'])
  expect(runs.includes('cpu-now-windows.ps1')).toBe(false)
})

test('an ended session’s foreground claim does not block after its deadline', async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  bash(on, ran)
  files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify({ ...otherSlot(T0 - 30 * MIN), endedAt: T0 - 30 * MIN }))
  files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', [otherClaim({ deadline: T0 - 20 * MIN, claimAt: T0 - 40 * MIN })])))
  await start($, clock)
  await settle(clock, call($,{ tool: 'Bash', command: 'npx vitest run' }))
  expect(ran).toEqual(['npx vitest run'])
})

test('pacing cannot read the heavy files: the heavy command is refused, never run unrecorded; /pace off lets it run', async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  // Listing the heavy folder fails (a disk error); everything else works.
  engine(on, files, runs, () => '', dir => dir.endsWith('/heavy'))
  bash(on, ran)
  files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(T0)))
  files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', [])))
  await start($, clock)
  const r = await settle(clock, call($,{ tool: 'Bash', command: 'npx vitest run' }))
  expect(ran).toEqual([])
  expect(String((r as { deny?: string; text?: string }).deny ?? (r as { text?: string }).text)).toContain('/pace off')
  await settle(clock, call($,{ tool: 'Bash', command: 'git status' }))
  expect(ran).toEqual(['git status'])
  await $.command.run({ command: 'pace', args: 'off' } as any)
  await settle(clock, call($,{ tool: 'Bash', command: 'npx vitest run' }))
  expect(ran).toEqual(['git status', 'npx vitest run'])
})
