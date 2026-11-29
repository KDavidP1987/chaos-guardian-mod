import { expect, mock, test } from 'claude-code/testing'

import { slugOf } from '../hooks/crashlog'
import type { Claim, HeavyFile, Slot } from '../types'

// Pacing through the engine kit: the real tool.call hook, the heavy files on a fake disk, the mocked clock.
const BASE = '/home/me/.claude/chaos-guardian'
const MIN = 60_000
const T0 = 1_800_000_000_000
/** 0.3 slot rules, pinned: one slot and no run-alongside on spare CPU (0.4 defaults are 2–6 slots and 60%). */
const ONE_SLOT = { options: { heavySlots: 1, headroomCpu: 0 } }
const ft = (ms: number) => String((ms + 11_644_473_600_000) * 10_000)
// Loosely typed: the tool union is too large for a literal Bash input to check quickly.
const call = ($: any, input: Record<string, unknown>): Promise<any> => $.tool.call(input)

function engine(on: any, files: Map<string, string>, runs: string[], cpuNow: () => string = () => '', listFails = (_: string) => false, writeFails = (_: string, _text: string) => false, onToast = (_: unknown) => {}) {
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
    // The delete helper takes its file list as arguments: record every name.
    const rm = e.argv.findIndex(a => String(a).endsWith('rm-files.ps1'))
    if (rm >= 0) runs.push(...e.argv.slice(rm + 1, -1).map(a => String(a).split('/').pop() ?? ''))
    const stdout = script === 'cpu-now-windows.ps1' ? cpuNow() : script === 'mem-now-windows.ps1' ? MEM.now : ''
    return { value: { exitCode: stdout ? 0 : 1, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('ui.toast', (_: unknown, e: unknown) => (onToast(e), { value: undefined }))
  on('prompt.submit', (_: unknown, e: { text: string }) => {
    if (SUBMIT.fails && e.text.includes('chaos-guardian pacing')) throw new Error('session closing')
    SUBMITTED.push(e.text)
    return { text: e.text }
  })
  on('turn.start', (_: unknown, e: { turnId: string }) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('classic.Stop', () => ({}))
  on('classic.SubagentStop', () => ({}))
  on('session.end', () => ({ sessionId: 'me-session' }))
}

/** Prompts that reached the engine (the 0.3 wake-up submits one); cleared by each test that reads it. */
const SUBMITTED: string[] = []
/** Set by a test to make the engine reject the wake-up prompt. */
const SUBMIT = { fails: false }
/** What sampler/mem-now-windows.ps1 prints (0.3 memory guard); empty = the script failed (no reading). */
const MEM = { now: '' }
const memAt = (pct: number) => JSON.stringify({ v: 1, cBytes: String(pct * 1_000_000), cLimit: '100000000' })
/** The crash log files of this session on the fake disk. */
const logsOf = (files: Map<string, string>) => [...files].filter(([k]) => k.startsWith(`${BASE}/logs/`) && k.endsWith('.log') && !k.endsWith('.out.log'))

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

test('another session holds the heavy slot: the heavy command is refused with the reason; a light one runs', ONE_SLOT, async ($, on) => {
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

test('a free slot: the command runs, holds the slot while it runs, and releases it after', ONE_SLOT, async ($, on) => {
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

test('CPU over the limit: refused with the figure; /pace allow lets the next one through once', ONE_SLOT, async ($, on) => {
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

test('sub-agents: two heavy commands of one session do not run together; the second is refused', ONE_SLOT, async ($, on) => {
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

test('background run: the claim stays after the call returns and ends with the task notification', ONE_SLOT, async ($, on) => {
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

test('many waiting sub-agents: places in line stop at the cap; the record stays valid and every caller is refused', ONE_SLOT, async ($, on) => {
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

test('two sessions picked one slot: the loser moves with its running claim and leaves no copy behind', ONE_SLOT, async ($, on) => {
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

test('a move whose clear of the old file fails: retried each tick until confirmed empty', ONE_SLOT, async ($, on) => {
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

test('a move whose publish at the new slot fails: the old copy stays and the record does not move until it succeeds', ONE_SLOT, async ($, on) => {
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

test('a move whose new session record cannot be written: the old copy stays until the record reads back', ONE_SLOT, async ($, on) => {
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

test('after a reload: a copy of this session’s claims left at another slot is found and cleared; another’s unreadable file is left alone', ONE_SLOT, async ($, on) => {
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

test('reload mid-move (copies at 00 and 02, no record, 01 free): the claims are adopted and published at 01 before any copy is emptied', ONE_SLOT, async ($, on) => {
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

test('an ended session’s foreground claim does not block after its deadline', ONE_SLOT, async ($, on) => {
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

test('pacing cannot read the heavy files: the heavy command is refused, never run unrecorded; /pace off lets it run', ONE_SLOT, async ($, on) => {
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

// ── 0.3: no standstill (PLAN.md › C13) ──────────────────────────────────────────────────────────────────────────

test('11-29 replay: a sub-agent’s background run that ends with the agent is released when the agent ends, not held for an hour', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  ;(on as any)('tool.call', () => ({
    result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'bcm0ghe1n', backgroundEndsWithFinalResponse: true }, text: 'started',
  }))
  await start($, clock)
  await settle(clock, call($, { tool: 'Bash', command: 'npm run test', run_in_background: true, agentId: 'ab4ad' } as any))
  await step(clock, 2_000)
  expect(mine(files)!.claims.map(c => [c.kind, c.taskId, c.endsWithAgent])).toEqual([['bg', 'bcm0ghe1n', true]])
  // The sub-agent finishes; its shell ends with it and no notification ever comes.
  await $.turn.complete({ reason: 'answer', turnId: 't-agent', answer: 'done', durationMs: 1000, isAborted: false, agentId: 'ab4ad' } as any)
  await step(clock, 2_000)
  expect(mine(files)!.claims).toEqual([])
})

test('Stop list: a background claim whose task is not running in the main loop’s Stop list is released; a running one stays', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  bash(on, ran, 'b1')
  await start($, clock)
  await settle(clock, call($, { tool: 'Bash', command: 'npx playwright test', run_in_background: true } as any))
  await step(clock, 5_000)
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [{ id: 'b1', type: 'shell', status: 'running', description: 'e2e', command: 'npx playwright test' }] } as any)
  await step(clock, 2_000)
  expect(mine(files)!.claims.map(c => c.taskId)).toEqual(['b1'])
  // Two hours later it is still held while the session lives (no time-out), until the list proves it over.
  await step(clock, 2 * 60 * MIN)
  expect(mine(files)!.claims.map(c => c.taskId)).toEqual(['b1'])
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as any)
  await step(clock, 2_000)
  expect(mine(files)!.claims).toEqual([])
})

test('wake-up: an idle session refused earlier gets a turn of its own when the slot frees; a busy one gets a note only', ONE_SLOT, async ($, on) => {
  SUBMITTED.length = 0
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  const session = mock.session(on)
  engine(on, files, runs)
  bash(on, ran)
  files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(T0)))
  files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', [otherClaim()])))
  await start($, clock)
  await $.turn.start({ text: 'run the tests', turnId: 't1' })
  const r = await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  const why = String((r as { deny?: string }).deny)
  expect(why).toContain('vitest was not started')
  expect(why).toContain('resumed automatically')
  await $.turn.complete({ reason: 'answer', turnId: 't1', answer: 'waiting for the heavy slot', durationMs: 1000, isAborted: false } as any)
  // The other session finishes (and keeps its heartbeat).
  files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(T0 + MIN)))
  files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', [])))
  await step(clock, 35_000)
  expect(SUBMITTED.filter(t => t.includes('the heavy slot is free now')).length).toBe(1)
  await step(clock, 35_000)
  // Submitted once only; the ticket records it.
  expect(SUBMITTED.filter(t => t.includes('the heavy slot is free now')).length).toBe(1)
  expect(mine(files)!.claims.map(c => [c.kind, c.offer])).toEqual([['wait', 'sent']])
  expect(JSON.stringify(session.appended())).not.toContain('the heavy slot is free now')
})

test('wake-up off for a busy session: the slot is offered with a note at its next request, no new turn', ONE_SLOT, async ($, on) => {
  SUBMITTED.length = 0
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  const session = mock.session(on)
  engine(on, files, runs)
  bash(on, ran)
  files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(T0)))
  files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', [otherClaim()])))
  await start($, clock)
  await $.turn.start({ text: 'run the tests', turnId: 't1' })
  await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(T0 + MIN)))
  files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', [])))
  await step(clock, 35_000)
  expect(SUBMITTED.filter(t => t.includes('the heavy slot is free now'))).toEqual([])
  expect(JSON.stringify(session.appended())).toContain('the heavy slot is free now')
  expect(mine(files)!.claims.map(c => c.offer)).toEqual(['quiet'])
  // The turn ends without another request, so the note would wait unread: the session is woken once instead.
  await $.turn.complete({ reason: 'answer', turnId: 't1', answer: 'waiting', durationMs: 1000, isAborted: false } as any)
  await step(clock, 2_000)
  expect(SUBMITTED.filter(t => t.includes('the heavy slot is free now')).length).toBe(1)
  await $.turn.complete({ reason: 'answer', turnId: 't2', answer: 'ok', durationMs: 1000, isAborted: false } as any)
  await step(clock, 2_000)
  expect(SUBMITTED.filter(t => t.includes('the heavy slot is free now')).length).toBe(1)
})

test('/pace release from another session: the owner is asked through its request file and honours it', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  bash(on, ran, 'b7')
  files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(T0)))
  const ghost = (id: string) => otherClaim({ id, kind: 'bg', deadline: 0, unknownSince: T0 - MIN, keys: [] })
  files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', [ghost('x-ghost1'), ghost('x-ghost2')])))
  await start($, clock)
  // Asking: one request file per claim, so two requests never overwrite each other (code review r1 #4).
  const out = await $.command.run({ command: 'pace', args: 'release ghost1' } as any)
  expect(String((out as { text?: string }).text)).toContain('Asked OpExHQ to release')
  await $.command.run({ command: 'pace', args: 'release ghost2' } as any)
  expect(JSON.parse(files.get(`${BASE}/heavy/release-other-x-ghost1.json`)!).id).toBe('x-ghost1')
  expect(JSON.parse(files.get(`${BASE}/heavy/release-other-x-ghost2.json`)!).id).toBe('x-ghost2')
  // Honouring: a request naming this session's own claim releases it at the next check.
  files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', [])))
  await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run', run_in_background: true } as any))
  await step(clock, 2_000)
  const id = mine(files)!.claims[0]!.id
  // A request with a mismatched name or an unsafe id is ignored.
  files.set(`${BASE}/heavy/release-me-session-zzz.json`, JSON.stringify({ v: 1, id, at: T0 + 10_000 }))
  files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(T0 + 10_000)))
  await step(clock, 35_000)
  expect(mine(files)!.claims.map(c => c.id)).toEqual([id])
  files.set(`${BASE}/heavy/release-me-session-${id}.json`, JSON.stringify({ v: 1, id, at: T0 + 40_000 }))
  files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(T0 + 40_000)))
  await step(clock, 35_000)
  expect(mine(files)!.claims).toEqual([])
  // Emptied once honoured.
  expect(files.get(`${BASE}/heavy/release-me-session-${id}.json`)).toBe('{}')
})

test('an aborted turn records the session idle at once (no tick needed)', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  bash(on, [])
  await start($, clock)
  const record = () => {
    for (const [k, v] of files) if (k.startsWith(`${BASE}/sessions/`)) { const s = JSON.parse(v) as Slot; if (s.sessionId === 'me-session') return s }
    return null
  }
  await $.turn.start({ text: 'go', turnId: 't1' })
  expect(record()?.busy).toBe(true)
  await $.turn.complete({ reason: 'aborted', turnId: 't1', answer: '', durationMs: 10, isAborted: true } as any)
  expect(record()?.busy).toBe(false)
})

test('a rejected wake-up is not recorded as sent: the offer turns quiet and the note is appended', ONE_SLOT, async ($, on) => {
  SUBMITTED.length = 0
  SUBMIT.fails = true
  try {
    const files = new Map<string, string>()
    const runs: string[] = []
    const clock = mock.clock(on, { now: T0 })
    const session = mock.session(on)
    engine(on, files, runs)
    bash(on, [])
    files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(T0)))
    files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', [otherClaim()])))
    await start($, clock)
    await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
    files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(T0 + MIN)))
    files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', [])))
    await step(clock, 35_000)
    expect(mine(files)!.claims.map(c => c.offer)).toEqual(['quiet'])
    expect(JSON.stringify(session.appended())).toContain('the heavy slot is free now')
  } finally {
    SUBMIT.fails = false
  }
})

test('after a reload: an offer left `sending` is never submitted again; the note is appended and it ends after 3 min', ONE_SLOT, async ($, on) => {
  SUBMITTED.length = 0
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  const session = mock.session(on)
  engine(on, files, runs)
  bash(on, [])
  const ticket = otherClaim({ id: 'old-w', inc: 'old', project: 'my-project', phrase: 'vitest', kind: 'wait', since: T0 - 5 * MIN, deadline: T0 + 10 * MIN, offer: 'sending', offerId: 'old-o1', offerAt: T0 - 10_000 })
  files.set(`${BASE}/heavy/slot-00.json`, JSON.stringify(heavyOf('me-session', [ticket])))
  await start($, clock)
  await step(clock, 31_000)
  expect(SUBMITTED.filter(t => t.includes('chaos-guardian pacing'))).toEqual([])
  expect(JSON.stringify(session.appended())).toContain('the heavy slot is free now')
  // Adopted and published at a new slot; the old copy at 00 is emptied, so every copy is read.
  const offers = () => [...files].filter(([k]) => k.startsWith(`${BASE}/heavy/slot-`)).flatMap(([, v]) => (JSON.parse(v) as HeavyFile).claims.map(c => c.offer))
  expect(offers()).toEqual(['sent'])
  await step(clock, 3 * MIN)
  expect(offers()).toEqual([])
})

test('a sub-agent that ends before its background run is converted leaves no claim (agent end first)', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  ;(on as any)('tool.call', async () => {
    // The agent's end is heard while its Bash call is still returning.
    await $.turn.complete({ reason: 'answer', turnId: 't-a', answer: '', durationMs: 1, isAborted: false, agentId: 'ag7' } as any)
    return { result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b9', backgroundEndsWithFinalResponse: true }, text: 'started' }
  })
  await start($, clock)
  await settle(clock, call($, { tool: 'Bash', command: 'npm run build', run_in_background: true, agentId: 'ag7' } as any))
  await step(clock, 3_000)
  expect(mine(files)!.claims).toEqual([])
})

test('Stop list taken just after a conversion: the claim is kept (it may be newer than the list)', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  bash(on, [], 'b5')
  await start($, clock)
  await settle(clock, call($, { tool: 'Bash', command: 'npx playwright test', run_in_background: true } as any))
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as any)
  await step(clock, 3_000)
  expect(mine(files)!.claims.map(c => c.taskId)).toEqual(['b5'])
})

// ── 0.3: memory guard (C5–C8) ──

test('commit over the limit: heavy refused with the figure, light runs; /pace allow passes; the band shows commit', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  bash(on, ran)
  MEM.now = memAt(85)
  try {
    await start($, clock)
    const r = await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
    const why = String((r as { deny?: string }).deny)
    expect(why).toContain("memory is 85% committed (pacing limit 80%; RAM + page file)")
    expect(why).toContain('smaller part')
    expect(ran).toEqual([])
    expect(mine(files)!.claims.map(c => c.kind)).toEqual(['wait'])
    await settle(clock, call($, { tool: 'Bash', command: 'git status' }))
    expect(ran).toEqual(['git status'])
    await $.command.run({ command: 'pace', args: 'allow' } as any)
    await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
    expect(ran).toEqual(['git status', 'npx vitest run'])
    // The crash log has the refusal.
    await step(clock, 3_000)
    expect(logsOf(files)[0]![1]).toContain('PACE refused vitest')
  } finally {
    MEM.now = ''
  }
})

test('commit: no reading lets the command run; 79% runs; the wait is not offered until commit is 5 under', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  const session = mock.session(on)
  engine(on, files, runs)
  bash(on, ran)
  try {
    await start($, clock)
    await settle(clock, call($, { tool: 'Bash', command: 'npm run build' }))
    expect(ran).toEqual(['npm run build'])
    MEM.now = memAt(79)
    await clock.advance(20_000)
    await settle(clock, call($, { tool: 'Bash', command: 'npm run build' }))
    expect(ran.length).toBe(2)
    MEM.now = memAt(82)
    await clock.advance(20_000)
    await settle(clock, call($, { tool: 'Bash', command: 'npm run build' }))
    expect(ran.length).toBe(2)
    // 77 % is under the limit but not 5 under: no offer (a note, or a wake-up for this idle session).
    SUBMITTED.length = 0
    const told = () => JSON.stringify(session.appended()) + SUBMITTED.join('\n')
    MEM.now = memAt(77)
    await step(clock, 65_000)
    expect(told()).not.toContain('npm run build')
    MEM.now = memAt(74)
    await step(clock, 65_000)
    expect(told()).toContain('npm run build')
    SUBMITTED.length = 0
  } finally {
    MEM.now = ''
  }
})

test('commit warning: one toast and one note for Claude per episode; re-armed 5 under', { options: { commitWarn: 90 } }, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  const session = mock.session(on)
  const toasts: string[] = []
  engine(on, files, runs, () => '', () => false, () => false, (e: unknown) => toasts.push(JSON.stringify(e)))
  const notes = () => JSON.stringify(session.appended()).split("memory is 9").length - 1
  try {
    MEM.now = memAt(92)
    await start($, clock)
    await step(clock, 3 * 60_000)
    expect(notes()).toBe(1)
    expect(toasts.filter(t => t.includes('committed')).length).toBe(1)
    MEM.now = memAt(86)
    await step(clock, 3 * 60_000)
    MEM.now = memAt(93)
    await step(clock, 3 * 60_000)
    expect(notes()).toBe(1)
    MEM.now = memAt(84)
    await step(clock, 3 * 60_000)
    MEM.now = memAt(91)
    await step(clock, 3 * 60_000)
    expect(notes()).toBe(2)
  } finally {
    MEM.now = ''
  }
})

test('Node cap: a heavy Node command runs with the cap; a light one and an already-capped one are unchanged', { options: { nodeMemoryCapMB: 4096 } }, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  bash(on, ran)
  await start($, clock)
  await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  expect(ran[0]).toContain('--max-old-space-size=4096')
  expect(ran[0]!.endsWith('; npx vitest run')).toBe(true)
  await settle(clock, call($, { tool: 'Bash', command: 'git status' }))
  expect(ran[1]).toBe('git status')
  await clock.advance(20_000)
  await settle(clock, call($, { tool: 'Bash', command: 'NODE_OPTIONS=--max-old-space-size=2048 npx vitest run' }))
  expect(ran[2]).toBe('NODE_OPTIONS=--max-old-space-size=2048 npx vitest run')
  await step(clock, 3_000)
  expect(logsOf(files)[0]![1]).toContain('[node cap 4096 MB] npx vitest run')
})

// ── 0.3: crash log (C1–C3) ──

test('crash log: RUN is on disk before the command runs; END, EDIT, TURN-END, CLEAN-END; secrets masked', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  let seen = ''
  ;(on as any)('tool.call', (_: unknown, e: { tool: string; command?: string }) => {
    if (e.tool === 'Bash') seen = logsOf(files)[0]?.[1] ?? ''
    return e.tool === 'Bash'
      ? { result: { stdout: '', stderr: '', interrupted: false }, text: 'Exit code 2\nFAIL', isError: true }
      : { result: {}, text: 'ok' }
  })
  await start($, clock)
  await settle(clock, call($, { tool: 'Bash', command: 'OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwx npx vitest run' }))
  expect(seen).toMatch(/RUN 1 Bash OPENAI_API_KEY=\*\*\* npx vitest run/)
  expect(seen).not.toContain('END 1')
  await settle(clock, call($, { tool: 'Write', file_path: '/work/my-project/a.ts', content: 'x' } as any))
  await $.turn.start({ turnId: 't1' } as any)
  await $.turn.complete({ turnId: 't1', answer: '', durationMs: 5, isAborted: false } as any)
  await step(clock, 3_000)
  const [path, text] = logsOf(files)[0]!
  expect(path).toMatch(/\/logs\/my-project-[0-9a-f]{8}\/me-session\.[a-z0-9]+\.log$/)
  expect(text.split('\n')[0]).toMatch(/^chaos-guardian crash log v1 · session me-session · inc /)
  expect(text).toMatch(/END 1 exit 2 \d+s/)
  expect(text).toContain('EDIT Write /work/my-project/a.ts ok')
  expect(text).toContain('TURN-END')
  expect(text).not.toContain('sk-abcdef')
  expect(text).not.toContain('CLEAN-END')
  await $.session.end({ reason: 'prompt_input_exit' } as any)
  expect(logsOf(files)[0]![1].trimEnd().split('\n').pop()).toContain('CLEAN-END prompt_input_exit')
})

test('crash log: the next session reports an earlier crash once, with what was running; a clean log is not reported', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  // 20 minutes after the old logs were last written (their pid is unknown, so older than 10 minutes counts).
  const clock = mock.clock(on, { now: T0 + 20 * MIN })
  const session = mock.session(on)
  engine(on, files, runs)
  bash(on, [])
  const dir = `${BASE}/logs/${slugOf('/work/my-project')}`
  const head = (id: string) => `chaos-guardian crash log v1 · session ${id} · inc aaa1 · incarnated ${new Date(T0 - 30 * MIN).toISOString()} · pid ? - · cwd /work/my-project`
  files.set(`${dir}/crashed-one.aaa1.log`, `${head('crashed-one')}\n10:00:00.000 RUN 3 Bash npx vitest run\n10:00:01.000 MEM commit 97%\n`)
  files.set(`${dir}/clean-one.aaa1.log`, `${head('clean-one')}\n10:00:00.000 RUN 1 Bash ls\n10:00:00.100 END 1 exit ok 0s\n10:00:02.000 CLEAN-END prompt_input_exit\n`)
  files.set(`${dir}/done-one.aaa1.log`, `${head('done-one')}\n10:00:00.000 RUN 1 Bash npm run build\n`)
  files.set(`${dir}/done-one.aaa1.recovered`, '{}')
  await start($, clock)
  await step(clock, 5_000)
  const rows = JSON.stringify(session.appended())
  expect(rows).toContain('ended without a clean exit')
  expect(rows).toContain('RUN 3 Bash npx vitest run')
  expect(rows).toContain('crashed-one.aaa1.log')
  expect(rows).not.toContain('clean-one')
  expect(rows).not.toContain('done-one')
  expect(rows.split('ended without a clean exit').length - 1).toBe(1)
  expect(files.has(`${dir}/crashed-one.aaa1.recovered`)).toBe(true)
})

test('crash log: a command right after session.start already finds its RUN line on disk (code review r1 #1)', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, [])
  let seen = ''
  ;(on as any)('tool.call', () => {
    seen = logsOf(files)[0]?.[1] ?? ''
    return { result: { stdout: '', stderr: '', interrupted: false }, text: 'ok' }
  })
  await $.session.start({ cwd: '/work/my-project', surface: 'terminal', isInteractive: true } as any)
  await settle(clock, call($, { tool: 'Bash', command: 'git status' }))
  expect(seen).toContain('RUN 1 Bash git status')
})

test('crash log pruning: with 60 old clean logs, all beyond the newest 10 are removed; the current one never (r1 #2)', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 + 20 * MIN })
  engine(on, files, runs)
  const dir = `${BASE}/logs/${slugOf('/work/my-project')}`
  for (let i = 0; i < 60; i++) {
    const head = `chaos-guardian crash log v1 · session s${i} · inc aaa1 · incarnated ${new Date(T0 - (i + 1) * MIN).toISOString()} · pid ? - · cwd /work/my-project`
    files.set(`${dir}/s${i}.aaa1.log`, `${head}\n10:00:00.000 CLEAN-END prompt_input_exit\n`)
  }
  await start($, clock)
  await step(clock, 5_000)
  // The delete process got the file names as its last arguments: s10..s59 (the oldest is s59).
  expect(runs).toContain('s59.aaa1.log')
  expect(runs).toContain('s10.aaa1.log')
  expect(runs.some(r => /^s[0-9]\.aaa1\.log$/.test(r) || r.startsWith('me-session.'))).toBe(false)
})

test('/guardian mouse prints the reset steps with the real script path', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, [])
  await start($, clock)
  const out = String(((await $.command.run({ command: 'guardian', args: 'mouse' } as any)) as { text?: string }).text)
  expect(out).toContain('mouse-off.ps1')
  expect(out).toContain('Move the mouse off')
})

// ── 0.4: keep work moving ──────────────────────────────────────────────────────────────────────────────────────

const CPU_30 = () => '{"v":1,"idle0":"1000","stamp0":"2000","idle1":"1700","stamp1":"3000"}'
const CPU_95 = () => '{"v":1,"idle0":"1000","stamp0":"2000","idle1":"1050","stamp1":"3000"}'

test('0.4 spare CPU: with the one slot held by another session, a heavy command runs alongside and Claude is told why', { options: { heavySlots: 1 } }, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  const session = mock.session(on)
  engine(on, files, runs, CPU_30)
  bash(on, ran)
  files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(T0)))
  files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', [otherClaim()])))
  await start($, clock)
  await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  expect(ran).toEqual(['npx vitest run'])
  await step(clock, 1_000)
  expect(JSON.stringify(session.appended())).toContain('spare CPU (30%)')
  await step(clock, 3_000)
  expect(logsOf(files)[0]![1]).toContain('PACE headroom vitest')
})

test('0.4 spare CPU never overrides an unreadable heavy file of a live session (L2, Codex r2)', async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs, CPU_30)
  bash(on, ran)
  files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(T0)))
  files.set(`${BASE}/heavy/slot-01.json`, '{"v":1,"sessionId":"other","gen":1,"claims":[{"torn')
  await start($, clock)
  const r = await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  expect(String((r as { deny?: string }).deny)).toContain('cannot be read')
  expect(ran).toEqual([])
})

test('0.4 busy computer: the slot is still enforced; after 10 minutes of waiting the command runs anyway', { options: { heavySlots: 1 } }, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  const session = mock.session(on)
  engine(on, files, runs, CPU_95)
  bash(on, ran)
  // A long-lived fg hold of another live session (claimed just before, deadline far ahead); its heartbeat is renewed
  // to the current time so the owner stays live. Every time stays in the past or near future, so the file validates.
  const hold = (now: number) => {
    files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(now)))
    files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', [otherClaim({ claimAt: T0 - MIN, deadline: T0 + 120 * MIN })])))
  }
  hold(T0)
  await start($, clock)
  const r = await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  expect(String((r as { deny?: string }).deny)).toContain('waits at most 10 min')
  expect(ran).toEqual([])
  await step(clock, 5 * MIN)
  hold(T0 + 5 * MIN)
  const r2 = await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  expect(String((r2 as { deny?: string }).deny)).toContain('vitest')
  expect(ran).toEqual([])
  await step(clock, 5 * MIN + 30_000)
  hold(T0 + 10 * MIN)
  const r3 = await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  expect(String((r3 as { deny?: string }).deny ?? 'ran')).toBe('ran')
  expect(ran).toEqual(['npx vitest run'])
  await step(clock, 1_000)
  expect(JSON.stringify(session.appended())).toContain('because it has waited 11 min')
})

test('0.4 wait cap and memory (Codex r1): free slot, CPU 70%, commit 85% — refused at first, runs after 10 minutes', { options: { heavySlots: 1 } }, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs, () => '{"v":1,"idle0":"1000","stamp0":"2000","idle1":"1300","stamp1":"3000"}')
  bash(on, ran)
  MEM.now = memAt(85)
  try {
    await start($, clock)
    const r = await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
    expect(String((r as { deny?: string }).deny)).toContain('85% committed')
    expect(ran).toEqual([])
    await step(clock, 5 * MIN)
    await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
    expect(ran).toEqual([])
    await step(clock, 5 * MIN + 30_000)
    await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
    expect(ran).toEqual(['npx vitest run'])
  } finally {
    MEM.now = ''
  }
})

test('0.4 wait cap and memory: at the warning line (90%) even a 10-minute waiter is held', { options: { heavySlots: 1 } }, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs, CPU_95)
  bash(on, ran)
  MEM.now = memAt(92)
  try {
    await start($, clock)
    await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
    await step(clock, 11 * MIN)
    const r = await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
    // Refused (by the CPU limit, which the cap would lift if memory allowed).
    expect(String((r as { deny?: string }).deny)).toContain('vitest was not started')
    expect(ran).toEqual([])
  } finally {
    MEM.now = ''
  }
})
