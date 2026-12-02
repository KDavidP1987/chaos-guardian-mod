import { expect, mock, test } from 'claude-code/testing'

import { parseHeader, slugOf } from '../hooks/crashlog'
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
    READS.push(key(e.path))
    const text = files.get(key(e.path))
    if (text === undefined) throw new Error('ENOENT')
    return { value: text }
  })
  on('fs.write', (_: unknown, e: { path: string; text: string }) => {
    if (writeFails(key(e.path), e.text)) throw new Error('EIO')
    files.set(key(e.path), e.text)
    return { value: undefined }
  })
  on('process.run', (_: unknown, e: { argv: string[]; init?: { stdin?: string } }) => {
    const script = String(e.argv[e.argv.length - 1]).split('/').pop() ?? ''
    runs.push(script)
    if (script === 'stray-windows.ps1') {
      STRAY.inputs.push(String(e.init?.stdin ?? ''))
      return { value: { exitCode: 0, stdout: STRAY.out, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (script === 'whoami-windows.ps1' && WHOAMI.out !== '') {
      return { value: { exitCode: 0, stdout: WHOAMI.out, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (script === 'task-shell-windows.ps1') {
      TASKSHELL.inputs.push(String(e.init?.stdin ?? ''))
      const v = { value: { exitCode: 0, stdout: TASKSHELL.out, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
      return TASKSHELL.hold !== null ? TASKSHELL.hold.then(() => v) : v
    }
    // The delete helper takes its file list as arguments: record every name.
    const rm = e.argv.findIndex(a => String(a).endsWith('rm-files.ps1'))
    if (rm >= 0) runs.push(...e.argv.slice(rm + 1, -1).map(a => String(a).split('/').pop() ?? ''))
    const stdout = script === 'cpu-now-windows.ps1' ? cpuNow() : script === 'mem-now-windows.ps1' ? MEM.now : ''
    return { value: { exitCode: stdout ? 0 : 1, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('ui.toast', (_: unknown, e: unknown) => (onToast(e), { value: undefined }))
  on('prompt.submit', (_: unknown, e: { text: string; context?: readonly string[] }) => {
    if (SUBMIT.fails && e.text.includes('chaos-guardian pacing')) throw new Error('session closing')
    if (SUBMIT.resumeFails > 0 && e.text.startsWith('chaos-guardian:')) {
      SUBMIT.resumeFails--
      throw new Error('session busy')
    }
    SUBMITTED.push(e.text)
    CONTEXTS.push([...(e.context ?? [])])
    return { text: e.text, context: e.context }
  })
  on('turn.start', (_: unknown, e: { turnId: string }) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('classic.Stop', () => ({}))
  on('classic.SubagentStop', () => ({}))
  on('session.end', () => ({ sessionId: 'me-session' }))
}

/** Every path read through fs.read (0.5 F2: a quiet retry reads nothing); cleared by each test that reads it. */
const READS: string[] = []
/** Prompts that reached the engine (the 0.3 wake-up submits one); cleared by each test that reads it. */
const SUBMITTED: string[] = []
/** The context blocks each submitted prompt carried into the engine (0.5.1 R2), in step with SUBMITTED. */
const CONTEXTS: string[][] = []
/** What sampler/stray-windows.ps1 prints (0.5.1 R1), and the requests it was given. */
const STRAY = { out: '[]', inputs: [] as string[] }
/** Set by a test to make the engine reject the wake-up prompt. */
const SUBMIT = { fails: false, resumeFails: 0 }
/** What sampler/task-shell-windows.ps1 prints (0.5.1 R1, a task's own shell tree), and the requests it was given. */
const TASKSHELL = { out: '{"keys":[]}', inputs: [] as string[], hold: null as null | Promise<void> }
/** What sampler/whoami-windows.ps1 prints; '' = the default (no session root found). */
const WHOAMI = { out: '' }
const CLAUDE_EXE = '"C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"'
/** A whoami reading where this session's Claude process is pid 100 and the sampler (900) its child. */
const whoamiWithRoot = () => JSON.stringify({
  v: 1, os: 'windows', self: 900, cores: 24, memTotal: 16 * 1024 ** 3, memFree: 8 * 1024 ** 3, cpuIdle: '0', cpuStamp: '0',
  procs: [
    [100, 50, 'claude.exe', ft(T0 - 60 * MIN), '0', 1, 1, 0, 0, CLAUDE_EXE],
    [900, 100, 'powershell.exe', ft(T0), '0', 1, 1, 0, 0, null],
  ],
})
/** What sampler/mem-now-windows.ps1 prints (0.3 memory guard); empty = the script failed (no reading). */
const MEM = { now: '' }
const memAt = (pct: number) => JSON.stringify({ v: 1, cBytes: String(pct * 1_000_000), cLimit: '100000000' })
/** The crash log files of this session on the fake disk. */
/** 0.7.2 (P1): one entry per log, the copy (`.log` / `.b.log`) with the highest write number, as a reader picks it. */
const logsOf = (files: Map<string, string>) => {
  const all = [...files].filter(([k]) => k.startsWith(`${BASE}/logs/`) && k.endsWith('.log') && !k.endsWith('.out.log'))
  const best = new Map<string, [string, string]>()
  for (const [k, text] of all) {
    const unit = k.replace(/\.b\.log$/, '.log')
    const had = best.get(unit)
    if (had === undefined || (parseHeader(text.split('\n', 1)[0] ?? '')?.seq ?? 0) > (parseHeader(had[1].split('\n', 1)[0] ?? '')?.seq ?? 0)) best.set(unit, [k, text])
  }
  return [...best.values()]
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
  expect(rows).toContain('may run vitest now')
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
  expect(SUBMITTED.filter(t => t.includes('may run vitest now')).length).toBe(1)
  await step(clock, 35_000)
  // Submitted once only; the ticket records it.
  expect(SUBMITTED.filter(t => t.includes('may run vitest now')).length).toBe(1)
  expect(mine(files)!.claims.map(c => [c.kind, c.offer])).toEqual([['wait', 'sent']])
  expect(JSON.stringify(session.appended())).not.toContain('may run vitest now')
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
  expect(SUBMITTED.filter(t => t.includes('may run vitest now'))).toEqual([])
  expect(JSON.stringify(session.appended())).toContain('may run vitest now')
  expect(mine(files)!.claims.map(c => c.offer)).toEqual(['quiet'])
  // The turn ends without another request, so the note would wait unread: the session is woken once instead.
  await $.turn.complete({ reason: 'answer', turnId: 't1', answer: 'waiting', durationMs: 1000, isAborted: false } as any)
  await step(clock, 2_000)
  expect(SUBMITTED.filter(t => t.includes('may run vitest now')).length).toBe(1)
  await $.turn.complete({ reason: 'answer', turnId: 't2', answer: 'ok', durationMs: 1000, isAborted: false } as any)
  await step(clock, 2_000)
  expect(SUBMITTED.filter(t => t.includes('may run vitest now')).length).toBe(1)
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
    expect(JSON.stringify(session.appended())).toContain('may run vitest now')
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
  expect(JSON.stringify(session.appended())).toContain('may run vitest now')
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
  expect(path).toMatch(/\/logs\/my-project-[0-9a-f]{8}\/me-session\.[a-z0-9]+(\.b)?\.log$/)
  expect(text.split('\n')[0]).toMatch(/^chaos-guardian crash log v1 · session me-session · inc [a-z0-9]+ · seq [1-9]\d* · /)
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

// ── 0.7.2: files a power cut zeroed (P1–P4) ──────────────────────────────────────────────────────────────────────

const NULS = (n: number) => '\0'.repeat(n)
const head072 = (id: string, seq: number | null) =>
  `chaos-guardian crash log v1 · session ${id} · inc aaa1${seq === null ? '' : ` · seq ${seq}`} · incarnated ${new Date(T0 - 30 * MIN).toISOString()} · pid ? - · cwd /work/my-project`

test('0.7.2 P1: the log is written to its two copies in turn, each with a higher write number', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, [])
  bash(on, [])
  await start($, clock)
  await settle(clock, call($, { tool: 'Bash', command: 'git status' }))
  await step(clock, 3_000)
  const copies = [...files].filter(([k]) => /\/me-session\.[a-z0-9]+(\.b)?\.log$/.test(k))
  expect(copies.length).toBe(2)
  const seqs = copies.map(([, t]) => parseHeader(t.split('\n', 1)[0]!)!.seq).sort((a, b) => a - b)
  // Consecutive writes: one copy holds the last write, the other the one before it.
  expect(seqs[1]! - seqs[0]!).toBe(1)
  expect(logsOf(files)[0]![1]).toContain('END 1 exit ok')
})

test('0.7.2 P1: a crash whose newer copy was zeroed is recovered from the other copy', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const clock = mock.clock(on, { now: T0 + 20 * MIN })
  const session = mock.session(on)
  engine(on, files, [])
  bash(on, [])
  const dir = `${BASE}/logs/${slugOf('/work/my-project')}`
  files.set(`${dir}/cut-one.aaa1.log`, `${head072('cut-one', 7)}\n10:00:00.000 RUN 3 Bash npx vitest run\n`)
  files.set(`${dir}/cut-one.aaa1.b.log`, NULS(400))
  await start($, clock)
  await step(clock, 5_000)
  const rows = JSON.stringify(session.appended())
  expect(rows).toContain('ended without a clean exit')
  expect(rows).toContain('RUN 3 Bash npx vitest run')
  expect(rows).toContain('cut-one.aaa1.log')
  expect(rows).not.toContain('was lost')
})

test('0.7.2 P1: of two good copies the higher write number wins, not the file name', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const clock = mock.clock(on, { now: T0 + 20 * MIN })
  const session = mock.session(on)
  engine(on, files, [])
  bash(on, [])
  const dir = `${BASE}/logs/${slugOf('/work/my-project')}`
  files.set(`${dir}/two-good.aaa1.log`, `${head072('two-good', 5)}\n10:00:00.000 RUN 1 Bash ls\n`)
  files.set(`${dir}/two-good.aaa1.b.log`, `${head072('two-good', 6)}\n10:00:00.000 RUN 1 Bash ls\n10:00:01.000 RUN 2 Bash npm run build\n`)
  await start($, clock)
  await step(clock, 5_000)
  const rows = JSON.stringify(session.appended())
  expect(rows).toContain('RUN 2 Bash npm run build')
  expect(rows).toContain('two-good.aaa1.b.log')
})

test('0.7.2 P4: a crash whose every copy was zeroed is named once as lost, never silently passed over', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const clock = mock.clock(on, { now: T0 + 20 * MIN })
  const session = mock.session(on)
  engine(on, files, [])
  bash(on, [])
  const dir = `${BASE}/logs/${slugOf('/work/my-project')}`
  // As the 12-02 power cut left them: an old single-copy log, every byte NUL.
  files.set(`${dir}/zeroed-one.aaa1.log`, NULS(125_931))
  await start($, clock)
  await step(clock, 5_000)
  const rows = JSON.stringify(session.appended())
  expect(rows).toContain('crash log was lost')
  expect(rows).toContain('zeroed-o')
  expect(rows).not.toContain('ended without a clean exit')
  expect(JSON.parse(files.get(`${dir}/zeroed-one.aaa1.recovered`)!).lost).toBe(true)
})

test('0.7.2 P4: a lost log already named (its marker is there) is not named again', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const clock = mock.clock(on, { now: T0 + 20 * MIN })
  const session = mock.session(on)
  engine(on, files, [])
  bash(on, [])
  const dir = `${BASE}/logs/${slugOf('/work/my-project')}`
  files.set(`${dir}/zeroed-one.aaa1.log`, NULS(500))
  files.set(`${dir}/zeroed-one.aaa1.recovered`, '{"v":1,"lost":true}')
  await start($, clock)
  await step(clock, 5_000)
  expect(JSON.stringify(session.appended())).not.toContain('was lost')
})

test('0.7.2 P4: a zeroed log is not called lost without evidence the computer stopped since (fresh, no boot time)', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  // Written 5 minutes ago (every fake file has mtime T0), no boot time known: under the 10-minute grace.
  const clock = mock.clock(on, { now: T0 + 5 * MIN })
  const session = mock.session(on)
  engine(on, files, [])
  bash(on, [])
  const dir = `${BASE}/logs/${slugOf('/work/my-project')}`
  files.set(`${dir}/zeroed-one.aaa1.log`, NULS(500))
  await start($, clock)
  await step(clock, 5_000)
  expect(JSON.stringify(session.appended())).not.toContain('was lost')
  expect(files.has(`${dir}/zeroed-one.aaa1.recovered`)).toBe(false)
})

test('0.7.2 P4: a fresh zeroed log written before the last boot is called lost at once', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const clock = mock.clock(on, { now: T0 + 5 * MIN })
  const session = mock.session(on)
  engine(on, files, [])
  bash(on, [])
  const dir = `${BASE}/logs/${slugOf('/work/my-project')}`
  files.set(`${dir}/zeroed-one.aaa1.log`, NULS(500))
  files.set(`${dir}/zeroed-one.aaa1.b.log`, NULS(400))
  WHOAMI.out = whoamiBoot(T0 + 2 * MIN)
  try {
    await start($, clock)
    await step(clock, 5_000)
    expect(JSON.stringify(session.appended())).toContain('crash log was lost')
  } finally {
    WHOAMI.out = ''
  }
})

test('0.7.2 P1 pruning: both copies of an old log go together; the newest ten keep both', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 + 20 * MIN })
  engine(on, files, runs)
  const dir = `${BASE}/logs/${slugOf('/work/my-project')}`
  for (let i = 0; i < 14; i++) {
    const head = `chaos-guardian crash log v1 · session s${i} · inc aaa1 · seq 2 · incarnated ${new Date(T0 - (i + 1) * MIN).toISOString()} · pid ? - · cwd /work/my-project`
    files.set(`${dir}/s${i}.aaa1.log`, `${head.replace('seq 2', 'seq 1')}\n10:00:00.000 RUN 1 Bash ls\n`)
    files.set(`${dir}/s${i}.aaa1.b.log`, `${head}\n10:00:00.000 CLEAN-END prompt_input_exit\n`)
  }
  await start($, clock)
  await step(clock, 5_000)
  for (const n of ['s13.aaa1.log', 's13.aaa1.b.log', 's10.aaa1.log', 's10.aaa1.b.log']) expect(runs).toContain(n)
  expect(runs.some(r => /^s[0-9]\.aaa1\.(b\.)?log$/.test(r))).toBe(false)
})

/** A capped heavy run (an uncapped one meets the worker-cap rule first once the computer's size is known). */
const VITEST6 = 'npx vitest run --maxWorkers=6'
/** A whoami reading with the session root and a boot time (0.7.2, P3). */
const whoamiBoot = (boot: number) => JSON.stringify({ ...JSON.parse(whoamiWithRoot()), boot })

test('0.7.2 P3: a heavy file zeroed by a power cut before the last boot holds nothing; it is said once', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const ran: string[] = []
  // Every fake file has mtime T0; the computer started 10 minutes later.
  const clock = mock.clock(on, { now: T0 + 20 * MIN })
  engine(on, files, [])
  bash(on, ran)
  files.set(`${BASE}/sessions/slot-01.json`, NULS(1634))
  files.set(`${BASE}/heavy/slot-01.json`, NULS(261))
  WHOAMI.out = whoamiBoot(T0 + 10 * MIN)
  try {
    await start($, clock)
    const r = await settle(clock, call($, { tool: 'Bash', command: VITEST6 }))
    expect((r as { deny?: string }).deny).toBe(undefined)
    expect(ran).toEqual([VITEST6])
    // Said once (a band note and a log line), however often the slot is read.
    await settle(clock, call($, { tool: 'Bash', command: VITEST6 }))
    await step(clock, 3_000)
    expect(logsOf(files)[0]![1].split('LOST heavy slot 1').length - 1).toBe(1)
  } finally {
    WHOAMI.out = ''
  }
})

test('0.7.2 P3: once the boot time is known, a slot whose heavy file predates it can be taken again', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const clock = mock.clock(on, { now: T0 + 20 * MIN })
  engine(on, files, [])
  bash(on, [])
  // Slot 0: both files zeroed by the cut. At start the boot time is not read yet, so slot 0 is passed over.
  files.set(`${BASE}/sessions/slot-00.json`, NULS(1634))
  files.set(`${BASE}/heavy/slot-00.json`, NULS(261))
  WHOAMI.out = whoamiBoot(T0 + 10 * MIN)
  try {
    await start($, clock)
    const before = JSON.parse(files.get(`${BASE}/sessions/slot-01.json`)!) as Slot
    expect(before.sessionId).toBe('me-session')
    // Another session takes slot 1: this one claims again, now with the boot time, and slot 0 is free.
    files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(T0 + 20 * MIN)))
    await step(clock, 6 * MIN)
    expect((JSON.parse(files.get(`${BASE}/sessions/slot-00.json`)!) as Slot).sessionId).toBe('me-session')
  } finally {
    WHOAMI.out = ''
  }
})

test('0.7.2 P3: the same zeroed heavy file written since the last boot still blocks (L2 kept)', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 + 20 * MIN })
  engine(on, files, [])
  bash(on, ran)
  files.set(`${BASE}/sessions/slot-01.json`, NULS(1634))
  files.set(`${BASE}/heavy/slot-01.json`, NULS(261))
  WHOAMI.out = whoamiBoot(T0 - 10 * MIN)
  try {
    await start($, clock)
    const r = await settle(clock, call($, { tool: 'Bash', command: VITEST6 }))
    expect(String((r as { deny?: string }).deny)).toContain('cannot be read')
    expect(ran).toEqual([])
  } finally {
    WHOAMI.out = ''
  }
})

test('0.7.2 P3: with no boot time known, a zeroed heavy file blocks as before', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 + 20 * MIN })
  engine(on, files, [])
  bash(on, ran)
  files.set(`${BASE}/sessions/slot-01.json`, NULS(1634))
  files.set(`${BASE}/heavy/slot-01.json`, NULS(261))
  WHOAMI.out = whoamiWithRoot()
  try {
    await start($, clock)
    const r = await settle(clock, call($, { tool: 'Bash', command: VITEST6 }))
    expect(String((r as { deny?: string }).deny)).toContain('cannot be read')
    expect(ran).toEqual([])
  } finally {
    WHOAMI.out = ''
  }
})

test('0.7.2 P2: the keeper is given the four crash log paths to flush', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const clock = mock.clock(on, { now: T0 })
  let keeperArgv: string[] = []
  ;(on as any)('process.spawn', async function* (_: unknown, e: { argv: readonly string[] }) {
    if (e.argv.join(' ').includes('keeper-windows.ps1')) keeperArgv = [...e.argv]
    await new Promise<void>(() => undefined)
  })
  engine(on, files, [])
  bash(on, [])
  WHOAMI.out = whoamiWithRoot()
  try {
    await start($, clock)
    await step(clock, 1_000)
    const paths = String(keeperArgv[keeperArgv.length - 1]).split('|')
    expect(paths.length).toBe(4)
    expect(paths.every(p => /\\logs\\my-project-[0-9a-f]{8}\\me-session\.[a-z0-9]+(\.b)?(\.out)?\.log$/.test(p))).toBe(true)
  } finally {
    WHOAMI.out = ''
  }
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
  // 0.5.2: spare CPU needs a known commit with headroom too (limit 80 − 15).
  MEM.now = memAt(50)
  try {
    await start($, clock)
    await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
    expect(ran).toEqual(['npx vitest run'])
    await step(clock, 1_000)
    expect(JSON.stringify(session.appended())).toContain('spare CPU (30%)')
    await step(clock, 3_000)
    expect(logsOf(files)[0]![1]).toContain('PACE headroom vitest')
  } finally {
    MEM.now = ''
  }
})

test('0.5.2 spare CPU without memory headroom: the slot holder is waited for (12-01)', { options: { heavySlots: 1 } }, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs, CPU_30)
  bash(on, ran)
  files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(T0)))
  files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', [otherClaim()])))
  MEM.now = memAt(70)
  try {
    await start($, clock)
    const r = await settle(clock, call($, { tool: 'Bash', command: 'timeout 900 npx vitest run --maxWorkers=2' }))
    expect(ran).toEqual([])
    expect(String((r as { deny?: string }).deny)).toContain('vitest')
  } finally {
    MEM.now = ''
  }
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

/** What sampler/cpu-now-windows.ps1 prints for a given CPU share (busy = 1 − Δidle / Δstamp). */
const cpuAt = (pct: number) => JSON.stringify({ v: 1, idle0: '1000', stamp0: '2000', idle1: String(1000 + Math.round((100 - pct) * 10)), stamp1: '3000' })

test('0.5 B1 field replay: refused at CPU 95%, not offered at 86% or 82%, offered at 79% with both figures', ONE_SLOT, async ($, on) => {
  SUBMITTED.length = 0
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  const cpu = { pct: 95 }
  engine(on, files, runs, () => cpuAt(cpu.pct))
  bash(on, ran)
  await start($, clock)
  await $.turn.start({ text: 'push it', turnId: 't1' })
  const r = await settle(clock, call($, { tool: 'Bash', command: 'git push origin main' }))
  expect(String((r as { deny?: string }).deny)).toContain('CPU is at 95%')
  expect(mine(files)!.claims.map(c => [c.kind, c.why, c.whyPct])).toEqual([['wait', 'cpu', 95]])
  await $.turn.complete({ reason: 'answer', turnId: 't1', answer: 'waiting', durationMs: 1000, isAborted: false } as any)
  // The slot is free the whole time; 0.4 offered it here. Over the limit, and inside the 5-point margin: no offer.
  cpu.pct = 86
  await step(clock, 35_000)
  cpu.pct = 82
  await step(clock, 35_000)
  expect(SUBMITTED).toEqual([])
  expect(mine(files)!.claims.map(c => c.offer)).toEqual([undefined])
  cpu.pct = 79
  await step(clock, 35_000)
  const woke = SUBMITTED.filter(t => t.includes('may run git push now'))
  expect(woke.length).toBe(1)
  expect(woke[0]).toContain("CPU was at 95% (limit 85%); it is now 79%")
  expect(woke[0]).not.toContain('another session')
})

test('0.5 B1: a slot waiter is not offered while the CPU is over the limit, and is once it is under', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  const session = mock.session(on)
  const cpu = { pct: 40 }
  engine(on, files, runs, () => cpuAt(cpu.pct))
  bash(on, ran)
  files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(T0)))
  files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', [otherClaim()])))
  await start($, clock)
  await $.turn.start({ text: 'run the tests', turnId: 't1' })
  await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  expect(mine(files)!.claims.map(c => c.why)).toEqual(['slot'])
  // The other session ends its run, but the computer is busy.
  files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(T0 + MIN)))
  files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', [])))
  cpu.pct = 90
  await step(clock, 35_000)
  expect(JSON.stringify(session.appended())).not.toContain('may run vitest now')
  // Under the limit (no margin for a slot waiter): offered, worded as a free slot.
  cpu.pct = 84
  await step(clock, 35_000)
  const text = JSON.stringify(session.appended())
  expect(text).toContain('may run vitest now')
  expect(text).toContain('because the heavy slots were full')
})

test('0.5 B1 (r1 #2): a ticket refused again after an offer is offered again when the slot frees', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  const session = mock.session(on)
  engine(on, files, runs)
  bash(on, ran)
  const held = (now: number, claims: Claim[]) => {
    files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(now)))
    files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', claims)))
  }
  held(T0, [otherClaim()])
  await start($, clock)
  await $.turn.start({ text: 'run the tests', turnId: 't1' })
  await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  held(T0 + MIN, [])
  await step(clock, 35_000)
  const notes = () => (JSON.stringify(session.appended()).match(/may run vitest now/g) ?? []).length
  expect(notes()).toBe(1)
  expect(mine(files)!.claims.map(c => c.offer)).toEqual(['quiet'])
  // Another session takes the slot before this one runs; the retry is refused and the offer is cleared.
  held(T0 + 2 * MIN, [otherClaim({ id: 'x-2', claimAt: T0 + MIN, deadline: T0 + 30 * MIN })])
  await step(clock, 1_000)
  const r = await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  expect(String((r as { deny?: string }).deny)).toContain('vitest')
  expect(mine(files)!.claims.map(c => [c.kind, c.offer, c.offerAt])).toEqual([['wait', undefined, undefined]])
  // The slot frees again within the old offer's 3 minutes: offered again, not left reserved to lapse.
  held(T0 + 2 * MIN, [])
  await step(clock, 35_000)
  expect(notes()).toBe(2)
})

test('0.5 B1 (r1 #3): with one free slot, only the oldest waiter in the shared line is offered', ONE_SLOT, async ($, on) => {
  SUBMITTED.length = 0
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  const session = mock.session(on)
  engine(on, files, runs)
  bash(on, ran)
  // Another session waits since 5 minutes ago; the slot is free.
  const theirs = otherClaim({ kind: 'wait', since: T0 - 5 * MIN, claimAt: T0 - 5 * MIN, deadline: T0 + 10 * MIN, notifiedAt: null })
  const keep = (now: number) => {
    files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify({ ...otherSlot(now), busy: true, busyAt: now }))
    files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', [theirs])))
  }
  keep(T0)
  await start($, clock)
  await $.turn.start({ text: 'run the tests', turnId: 't1' })
  const r = await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  expect(String((r as { deny?: string }).deny)).toContain('earlier request is waiting')
  keep(T0 + 30_000)
  await step(clock, 35_000)
  // Ticket 1 is theirs: this session (ticket 2) is not offered the one slot.
  expect(JSON.stringify(session.appended())).not.toContain('may run vitest now')
  expect(SUBMITTED).toEqual([])
})

test('0.5 F2: a repeat within 2 min is refused without a new check; at 2 min 1 s, for another phrase, or after /pace allow it is checked', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  const reads = READS
  engine(on, files, runs, CPU_95)
  bash(on, ran)
  await start($, clock)
  const r1 = await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  expect(String((r1 as { deny?: string }).deny)).toContain('at least 2 minutes')
  // 40 s later, the same command: refused with no CPU reading and no file read.
  await step(clock, 40_000)
  const cpuRuns = runs.filter(s => s === 'cpu-now-windows.ps1').length
  reads.length = 0
  const r2 = await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  expect(String((r2 as { deny?: string }).deny)).toContain('no new check is made within 2 minutes')
  expect(runs.filter(s => s === 'cpu-now-windows.ps1').length).toBe(cpuRuns)
  expect(reads.filter(p => p.includes('/heavy/') || p.includes('/sessions/'))).toEqual([])
  // A different heavy command from the same caller gets the full check (and its own CPU refusal).
  const r3 = await settle(clock, call($, { tool: 'Bash', command: 'npx tsc --noEmit' }))
  expect(String((r3 as { deny?: string }).deny)).toContain('CPU is at 95%')
  // tsc's refusal replaced the caller's ticket: vitest again, still inside its 2 minutes, gets a full check (code r1 #1).
  const r3b = await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  expect(String((r3b as { deny?: string }).deny)).not.toContain('no new check')
  expect(String((r3b as { deny?: string }).deny)).toContain('CPU is at 95%')
  // 60 s later the ticket is vitest's again: the shortcut applies.
  await step(clock, 60_000)
  const r3c = await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  expect(String((r3c as { deny?: string }).deny)).toContain('no new check')
  // 2 min 1 s after vitest's full refusal: checked again (the shortcut never extends its own window).
  await step(clock, 61_000)
  const r4 = await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  expect(String((r4 as { deny?: string }).deny)).not.toContain('no new check')
  // /pace allow always gets through, even inside the window.
  await $.command.run({ command: 'pace', args: 'allow' } as any)
  await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  expect(ran).toEqual(['npx vitest run'])
})

test('0.7.1 (user report 12-02): the small form a refusal offers runs within its 2 minutes; a full run still waits', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs, CPU_95)
  bash(on, ran)
  await start($, clock)
  const r1 = await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  expect(String((r1 as { deny?: string }).deny)).toContain('runs even now')
  // 4 s later, exactly the offered form with four named files: it runs.
  await step(clock, 4_000)
  const small = 'npx vitest run --maxWorkers=2 a.test.ts b.test.ts c.test.ts d.test.ts'
  const r2 = await settle(clock, call($, { tool: 'Bash', command: small }))
  expect(String((r2 as { deny?: string }).deny ?? '')).not.toContain('no new check')
  expect(ran).toEqual([small])
  // The full run still waits: the small run cleared the caller's ticket, so it gets a full check, and the CPU refuses it.
  const r3 = await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  expect(String((r3 as { deny?: string }).deny)).toContain('CPU is at 95%')
  expect(ran).toEqual([small])
})

test('0.5 F1: a CPU refusal names who uses the CPU (Claude sessions, outside programs, unattributed)', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs, CPU_95)
  bash(on, ran)
  const proc = (pid: number, name: string, cpuPct: number) => ({
    pid, ppid: 1, name, created: `c${pid}`, createdMs: T0, cpuSec: 0, cpuPct, mem: 0, ioRead: null, ioWrite: null, ioRate: null, idleSince: null,
  })
  files.set(`${BASE}/snapshot.json`, JSON.stringify({
    v: 1, at: T0, os: 'windows', holder: 'other', intervalMs: 30_000, cores: 24, memTotal: 1, memUsed: 0, cpu: 95, cpuIdleRaw: null, cpuStampRaw: null,
    procs: [proc(4000, 'claude.exe', 5), proc(7, 'OneDrive.Sync.Service', 30), proc(8, 'svchost', 10)],
    history: [], flags: {}, orphans: {}, alert: null, cost: { wallMs: 0 },
  }))
  files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify({
    ...otherSlot(T0), tree: ['4000@c4000'], load: { at: T0, cpu: 20, mem: 0, memPct: 0, ioRate: null, count: 1, source: 'job' },
  }))
  await start($, clock)
  // Capped, so 0.5.1's one-time worker-cap refusal (R3) does not come first.
  const r = await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run --maxWorkers=4' }))
  const deny = String((r as { deny?: string }).deny)
  expect(deny).toContain('CPU is at 95%')
  expect(deny).toContain('Claude sessions 20%; outside Claude: OneDrive.Sync.Service 30%, svchost 10%; 35% not attributed to a readable process')
  expect(deny).toContain('Most of the load is outside')
  expect(ran).toEqual([])
})

test('0.5 F4: an admitted vitest with no worker cap on 24 processors gets one hint; a capped run and a repeat get none', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  const session = mock.session(on)
  engine(on, files, runs, () => cpuAt(30))
  bash(on, ran)
  files.set(`${BASE}/snapshot.json`, JSON.stringify({
    v: 1, at: T0, os: 'windows', holder: 'other', intervalMs: 30_000, cores: 24, memTotal: 1, memUsed: 0, cpu: 30, cpuIdleRaw: null, cpuStampRaw: null,
    procs: [], history: [], flags: {}, orphans: {}, alert: null, cost: { wallMs: 0 },
  }))
  await start($, clock)
  await step(clock, 35_000)
  await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run --maxWorkers=4' }))
  expect(JSON.stringify(session.appended())).not.toContain('logical processors')
  // 0.5.1 (R3): the first uncapped run is refused once, before it runs, with the fix; the rerun unchanged goes
  // through with no hint (the refusal was the hint), and so does a later one.
  const first = await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  expect(String((first as { deny?: string }).deny)).toContain('Run it again now with `--maxWorkers=6` added')
  expect(String((first as { deny?: string }).deny)).toContain('run it again unchanged and it goes through')
  await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run src' }))
  expect(ran).toEqual(['npx vitest run --maxWorkers=4', 'npx vitest run', 'npx vitest run src'])
  expect(JSON.stringify(session.appended())).not.toContain('add `--maxWorkers=6` to vitest')
  // No quiet window and no wait ticket from it: the heavy file holds no wait claim.
  const heavy = [...files.entries()].filter(([k]) => k.startsWith(`${BASE}/heavy/`)).map(([, v]) => v).join('')
  expect(heavy).not.toContain('"kind":"wait"')
})

test('0.5.1 R3: playwright and pytest get their own cap in the refusal; a sub-agent is refused too', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs, () => cpuAt(30))
  bash(on, ran)
  files.set(`${BASE}/snapshot.json`, JSON.stringify({
    v: 1, at: T0, os: 'windows', holder: 'other', intervalMs: 30_000, cores: 24, memTotal: 1, memUsed: 0, cpu: 30, cpuIdleRaw: null, cpuStampRaw: null,
    procs: [], history: [], flags: {}, orphans: {}, alert: null, cost: { wallMs: 0 },
  }))
  await start($, clock)
  await step(clock, 35_000)
  const pw = await settle(clock, call($, { tool: 'Bash', command: 'npx playwright test' }))
  expect(String((pw as { deny?: string }).deny)).toContain('`--workers=6`')
  const py = await settle(clock, call($, { tool: 'Bash', command: 'python -m pytest -n auto' }))
  expect(String((py as { deny?: string }).deny)).toContain('`-n 6`')
  const sub = await settle(clock, call($, { tool: 'Bash', command: 'npx jest', agentId: 'agent-1' }))
  expect(String((sub as { deny?: string }).deny)).toContain('`--maxWorkers=6`')
  expect(ran).toEqual([])
})

test('0.5 F4: /pace shows a holder session\'s last load', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify({
    ...otherSlot(T0), load: { at: T0 - 2 * MIN, cpu: 92, mem: 0, memPct: 0, ioRate: null, count: 3, source: 'job' },
  }))
  files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', [otherClaim()])))
  await start($, clock)
  const r = await $.command.run({ command: 'pace', args: '' } as any)
  expect(JSON.stringify(r)).toContain('git push) for 4 min · its session uses 92% of the computer (2 min ago)')
})

test('0.5 F3a: a script that runs git push is heavy (phrase "git push (script)"); the file is read once while unchanged; a light script runs', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  bash(on, ran)
  let mtime = T0
  on('session.cwd', () => ({ value: '/work/my-project' }))
  on('fs.stat', (_: unknown, e: { path: string }) => {
    const text = files.get(e.path.replace(/\\/g, '/').replace(/^[A-Za-z]:/, ''))
    if (text === undefined) throw new Error('stat failed: ENOENT')
    return { value: { kind: 'file', size: text.length, mtimeMs: mtime, isLink: false } }
  })
  files.set('/work/my-project/push7.sh', '#!/bin/bash\nset -e\ngit add -A\ngit commit -m wip\ngit push origin HEAD\n')
  files.set('/work/my-project/tools/note.sh', '#!/bin/bash\necho "remember: git push later"\n')
  files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(T0)))
  files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', [otherClaim({ phrase: 'vitest' })])))
  await start($, clock)
  READS.length = 0
  const r1 = await settle(clock, call($, { tool: 'Bash', command: 'bash -e push7.sh' }))
  expect(String((r1 as { deny?: string }).deny)).toContain('git push (script)')
  expect(mine(files)!.claims.map(c => c.phrase)).toEqual(['git push (script)'])
  // The script's name stays local: only the phrase is written to the shared folder.
  expect([...files].filter(([k]) => k.startsWith(`${BASE}/heavy/`)).some(([, v]) => v.includes('push7'))).toBe(false)
  await step(clock, 3 * MIN)
  const r2 = await settle(clock, call($, { tool: 'Bash', command: 'bash -e push7.sh' }))
  expect(String((r2 as { deny?: string }).deny)).toContain('git push (script)')
  expect(READS.filter(p => p.endsWith('push7.sh')).length).toBe(1)
  // Changed on disk: read again.
  mtime = T0 + 1
  await step(clock, 3 * MIN)
  await settle(clock, call($, { tool: 'Bash', command: 'bash -e push7.sh' }))
  expect(READS.filter(p => p.endsWith('push7.sh')).length).toBe(2)
  // A script that only mentions git push, after a cd joined by &&: light, runs.
  await settle(clock, call($, { tool: 'Bash', command: 'cd tools && bash note.sh' }))
  expect(ran).toEqual(['cd tools && bash note.sh'])
  expect(READS.some(p => p.endsWith('/work/my-project/tools/note.sh'))).toBe(true)
})

test('0.5 F3a: with "Catch heavy work in scripts" off, the script is not read and runs', { options: { heavySlots: 1, headroomCpu: 0, catchScripts: false } }, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  bash(on, ran)
  on('session.cwd', () => ({ value: '/work/my-project' }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 10, mtimeMs: T0, isLink: false } }))
  files.set('/work/my-project/push7.sh', 'git push origin HEAD\n')
  files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(T0)))
  files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', [otherClaim({ phrase: 'vitest' })])))
  await start($, clock)
  READS.length = 0
  await settle(clock, call($, { tool: 'Bash', command: 'bash push7.sh' }))
  expect(ran).toEqual(['bash push7.sh'])
  expect(READS.some(p => p.endsWith('push7.sh'))).toBe(false)
})

test('0.5 B2 (code r1 #2): waiters refused for different reasons are each told their own', { options: { heavySlots: 2, headroomCpu: 0 } }, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  const session = mock.session(on)
  MEM.now = memAt(50)
  engine(on, files, runs, () => cpuAt(30))
  const wait = (id: string, agent: string, phrase: string, why: 'cpu' | 'mem', whyPct: number): Claim => ({
    id, inc: 'old', agent, phrase, project: 'my-project', claimAt: T0 - MIN, kind: 'wait', deadline: T0 + 10 * MIN, since: T0 - MIN, notifiedAt: null, why, whyPct,
  })
  files.set(`${BASE}/heavy/slot-00.json`, JSON.stringify(heavyOf('me-session', [wait('old-1', 'ag1', 'vitest', 'cpu', 95), wait('old-2', 'ag2', 'git push', 'mem', 88)])))
  await start($, clock)
  await step(clock, 35_000)
  const text = JSON.stringify(session.appended())
  MEM.now = ''
  expect(text).toContain('vitest because the computer')
  expect(text).toContain("CPU was at 95%")
  expect(text).toContain('git push because the computer')
  expect(text).toContain('memory was 88% committed')
})

test('0.5 F2: after an offer, a retry inside the 2-minute window gets the full check and runs', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  mock.session(on)
  engine(on, files, runs)
  bash(on, ran)
  files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(T0)))
  files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', [otherClaim()])))
  await start($, clock)
  await $.turn.start({ text: 'run the tests', turnId: 't1' })
  await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(T0 + 30_000)))
  files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', [])))
  await step(clock, 35_000)
  expect(mine(files)!.claims.map(c => c.offer)).toEqual(['quiet'])
  // Under 2 minutes since the refusal, but offered: it runs.
  await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  expect(ran).toEqual(['npx vitest run'])
})

test('0.7.1 (user report 12-02): a sub-agent refused again after its offer gets no second identical note within 10 min', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  const session = mock.session(on)
  engine(on, files, runs)
  bash(on, ran)
  let t = T0
  const hold = (held: boolean) => {
    files.set(`${BASE}/sessions/slot-01.json`, JSON.stringify(otherSlot(t)))
    files.set(`${BASE}/heavy/slot-01.json`, JSON.stringify(heavyOf('other', held ? [otherClaim()] : [])))
  }
  const tick = async () => { t += 35_000; hold(heldNow); await step(clock, 35_000) }
  let heldNow = true
  hold(true)
  await start($, clock)
  await $.turn.start({ text: 'run the tests', turnId: 't1' })
  const notes = () => JSON.stringify(session.appended()).split('sub-agents of this session may run').length - 1
  // Refused, then the slot frees: one note.
  await settle(clock, call($, { tool: 'Bash', command: 'node --test', agentId: 'sub-1' } as any))
  heldNow = false
  await tick()
  expect(notes()).toBe(1)
  // The other session takes the slot again before the sub-agent retries: refused again, then freed again.
  heldNow = true
  await tick()
  const again = await settle(clock, call($, { tool: 'Bash', command: 'node --test', agentId: 'sub-1' } as any))
  expect(String((again as { deny?: string }).deny)).toMatch(/node --test (was not started|still waits)/)
  heldNow = false
  await tick()
  await tick()
  expect(notes()).toBe(1)
  // Another sub-agent waiting for the same command is told.
  heldNow = true
  await tick()
  await settle(clock, call($, { tool: 'Bash', command: 'node --test', agentId: 'sub-2' } as any))
  heldNow = false
  // sub-1's unused offer reserves the one slot for up to OFFER_MS (3 min); then sub-2 is offered and told.
  for (let i = 0; i < 7; i++) await tick()
  expect(notes()).toBe(2)
  expect(ran).toEqual([])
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

// ── 0.5.1: no stall on resources (PLAN.md › 0.5.1) ────────────────────────────────────────────────────────────────

/** Claude Code's notification that it stopped a background command for low memory (the real 11-30 wording). */
const memStop = (id: string, label = 'Run main suites') => `<task-notification>\n<task-id>${id}</task-id>\n<status>killed</status>\n<summary>Background command "${label}" was stopped because the system is running low on memory</summary>\n<note>This is not a failure of the command. Do not start it again on your own, even if the work seems to need it: memory may still be short. Report what was stopped and why, and start it again only when asked.</note>\n</task-notification>`
const notify = ($: any, text: string) => $.prompt.submit({ text, origin: { kind: 'task-notification' } } as any)
const resumes = () => SUBMITTED.filter(t => t.startsWith('chaos-guardian:') && !t.includes('<task-notification>'))
/** Moves the mocked clock in 5 s steps: for waits of many minutes (ticks are 30 s). */
async function jump(clock: { advance(ms: number): Promise<void> }, ms: number) {
  for (let t = 0; t < ms; t += 5_000) await clock.advance(5_000)
}
const snap24 = (files: Map<string, string>) => files.set(`${BASE}/snapshot.json`, JSON.stringify({
  v: 1, at: T0, os: 'windows', holder: 'other', intervalMs: 30_000, cores: 24, memTotal: 1, memUsed: 0, cpu: 30, cpuIdleRaw: null, cpuStampRaw: null,
  procs: [], history: [], flags: {}, orphans: {}, alert: null, cost: { wallMs: 0 },
}))
const idle = ($: any, id: string) => $.turn.complete({ reason: 'answer', turnId: id, answer: '', durationMs: 1, isAborted: false } as any)

test('0.5.1 R2: a memory stop adds one context block (text unchanged), waits while memory is high, then resumes an idle session once', ONE_SLOT, async ($, on) => {
  SUBMITTED.length = 0
  CONTEXTS.length = 0
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  bash(on, [])
  snap24(files)
  MEM.now = memAt(88)
  try {
    await start($, clock)
    await step(clock, 35_000)
    await $.turn.start({ text: 'go', turnId: 't1' })
    await idle($, 't1')
    const text = memStop('bm1', 'unit suites')
    await notify($, text)
    // Claude Code's text reaches the model unchanged, with one block added.
    expect(SUBMITTED[SUBMITTED.length - 1]).toBe(text)
    const ctx = CONTEXTS[CONTEXTS.length - 1]!
    expect(ctx.length).toBe(1)
    expect(ctx[0]).toContain('"Resume after a memory stop" setting on')
    expect(ctx[0]).toContain('worker cap of 6')
    // Memory high: no resume, however long.
    await jump(clock, 6 * MIN)
    expect(resumes()).toEqual([])
    MEM.now = memAt(60)
    await jump(clock, MIN)
    expect(resumes().length).toBe(1)
    expect(resumes()[0]).toContain('"unit suites" was stopped')
    expect(resumes()[0]).toContain('Memory is clear now (commit 60 %)')
    expect(resumes()[0]).toContain('worker cap of 6')
    await jump(clock, 5 * MIN)
    expect(resumes().length).toBe(1)
  } finally {
    MEM.now = ''
  }
})

test('0.5.1 R2: memory clears while the session is busy: nothing during the turn, one resume when it ends', ONE_SLOT, async ($, on) => {
  SUBMITTED.length = 0
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  bash(on, [])
  snap24(files)
  MEM.now = memAt(50)
  try {
    await start($, clock)
    await $.turn.start({ text: 'go', turnId: 't1' })
    await notify($, memStop('bm2'))
    await jump(clock, 10 * MIN)
    expect(resumes()).toEqual([])
    await idle($, 't1')
    await step(clock, 3_000)
    expect(resumes().length).toBe(1)
    expect(resumes()[0]).toContain('Memory is clear now')
  } finally {
    MEM.now = ''
  }
})

test('0.5.1 R0: a rejected resume prompt is kept and sent again a minute on (code review r1 #2)', ONE_SLOT, async ($, on) => {
  SUBMITTED.length = 0
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  bash(on, [])
  snap24(files)
  MEM.now = memAt(50)
  SUBMIT.resumeFails = 1
  try {
    await start($, clock)
    await notify($, memStop('bmr'))
    await jump(clock, 2 * MIN + 40_000)
    expect(SUBMIT.resumeFails).toBe(0)
    expect(resumes()).toEqual([])
    await jump(clock, 90_000)
    expect(resumes().length).toBe(1)
    expect(resumes()[0]).toContain('Memory is clear now')
    await jump(clock, 5 * MIN)
    expect(resumes().length).toBe(1)
  } finally {
    MEM.now = ''
    SUBMIT.resumeFails = 0
  }
})

test('0.5.1 R3: a rerun refused by a storage failure (no wait ticket) keeps the cap wake (code review r1 #3)', ONE_SLOT, async ($, on) => {
  SUBMITTED.length = 0
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  const broken = { on: false }
  engine(on, files, runs, () => cpuAt(30), () => false, (p: string) => broken.on && p.includes('/heavy/'))
  bash(on, ran)
  snap24(files)
  await start($, clock)
  await step(clock, 35_000)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  broken.on = true
  const r = await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run --maxWorkers=6' }))
  expect((r as { deny?: string }).deny).toBeDefined()
  expect(ran).toEqual([])
  broken.on = false
  await idle($, 't1')
  await step(clock, 3_000)
  expect(resumes().length).toBe(1)
  expect(resumes()[0]).toContain('vitest was not started earlier')
})

test('0.5.1 R2: no memory reading holds it, then a cautious wake 10 min on, re-armed 15 min later, at most 3', ONE_SLOT, async ($, on) => {
  SUBMITTED.length = 0
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  const toasts: string[] = []
  engine(on, files, runs, () => '', () => false, () => false, (e: unknown) => toasts.push(JSON.stringify(e)))
  bash(on, [])
  MEM.now = ''
  await start($, clock)
  await notify($, memStop('bm3'))
  // Earliest 2 min, then 10 min without a reading.
  await jump(clock, 11 * MIN)
  expect(resumes()).toEqual([])
  await jump(clock, 2 * MIN)
  expect(resumes().length).toBe(1)
  expect(resumes()[0]).toContain('cannot read the memory now')
  expect(resumes()[0]).toContain('Only if it is under 75 %')
  await jump(clock, 26 * MIN)
  expect(resumes().length).toBe(2)
  await jump(clock, 26 * MIN)
  expect(resumes().length).toBe(3)
  expect(resumes()[2]).toContain('tell the user')
  expect(toasts.some(t => t.includes('cannot read'))).toBe(true)
  await jump(clock, 30 * MIN)
  expect(resumes().length).toBe(3)
})

test('0.5.1 R2: a 4th memory stop in an hour still resumes, 15 min on, with half the cap', ONE_SLOT, async ($, on) => {
  SUBMITTED.length = 0
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  bash(on, [])
  snap24(files)
  MEM.now = memAt(50)
  try {
    await start($, clock)
    await step(clock, 35_000)
    for (const [i, wait] of [[1, 3], [2, 6], [3, 16]] as const) {
      await notify($, memStop(`b4${i}`))
      await jump(clock, wait * MIN)
      expect(resumes().length).toBe(i)
    }
    await notify($, memStop('b44'))
    await jump(clock, 14 * MIN)
    expect(resumes().length).toBe(3)
    await jump(clock, 2 * MIN)
    expect(resumes().length).toBe(4)
    expect(resumes()[3]).toContain('worker cap of 3')
    expect(resumes()[3]).toContain('4th memory stop in an hour')
  } finally {
    MEM.now = ''
  }
})

test('0.5.1 R2: with "Resume after a memory stop" off, no context and no wake', { options: { heavySlots: 1, headroomCpu: 0, resumeAfterMemoryStop: false } }, async ($, on) => {
  SUBMITTED.length = 0
  CONTEXTS.length = 0
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  bash(on, [])
  MEM.now = memAt(50)
  try {
    await start($, clock)
    await notify($, memStop('bm5'))
    expect(CONTEXTS[CONTEXTS.length - 1]).toEqual([])
    await jump(clock, 10 * MIN)
    expect(resumes()).toEqual([])
  } finally {
    MEM.now = ''
  }
})

test('0.5.1 R3: refused once for no cap, the turn runs past 10 min without a rerun: one cap prompt when it ends; a rerun clears it', ONE_SLOT, async ($, on) => {
  SUBMITTED.length = 0
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs, () => cpuAt(30))
  bash(on, ran)
  snap24(files)
  await start($, clock)
  await step(clock, 35_000)
  await $.turn.start({ text: 'go', turnId: 't1' })
  const r = await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
  expect(String((r as { deny?: string }).deny)).toContain('`--maxWorkers=6`')
  await jump(clock, 11 * MIN)
  expect(resumes()).toEqual([])
  await idle($, 't1')
  await step(clock, 3_000)
  expect(resumes().length).toBe(1)
  expect(resumes()[0]).toContain('vitest was not started earlier because it had no worker cap')
  await jump(clock, 2 * MIN)
  expect(resumes().length).toBe(1)
  // Jest: refused, then run again (capped) before the turn ends: no prompt.
  await $.turn.start({ text: 'go', turnId: 't2' })
  await settle(clock, call($, { tool: 'Bash', command: 'npx jest' }))
  await settle(clock, call($, { tool: 'Bash', command: 'npx jest --maxWorkers=6' }))
  await idle($, 't2')
  await step(clock, 3_000)
  expect(resumes().length).toBe(1)
  expect(ran).toEqual(['npx jest --maxWorkers=6'])
})

test('0.5.1 R1: a killed task\'s recorded processes are checked 30 s on; closed ones are named in the resume; a completed task is never checked', ONE_SLOT, async ($, on) => {
  SUBMITTED.length = 0
  STRAY.inputs.length = 0
  STRAY.out = JSON.stringify([
    { pid: 51, created: '1', name: 'node.exe', mem: 6 * 1024 ** 3, result: 'closed' },
    { pid: 52, created: '2', name: 'node.exe', mem: 2 * 1024 ** 3, result: 'closed' },
  ])
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  const toasts: string[] = []
  engine(on, files, runs, () => '', () => false, () => false, (e: unknown) => toasts.push(JSON.stringify(e)))
  bash(on, [])
  snap24(files)
  // taskKeys: the task's own shell tree; keys: everything the session started meanwhile (other tasks' too).
  const bg = (id: string, taskId: string, taskKeys: string[] | undefined) =>
    otherClaim({ id, inc: 'old', project: 'my-project', phrase: 'vitest', kind: 'bg', deadline: 0, taskId, convertedAt: T0 - MIN, keys: ['51@1', '50@0', '60@0', '70@0'], ...(taskKeys ? { taskKeys } : {}), seenAliveAt: T0, unknownSince: null })
  files.set(`${BASE}/heavy/slot-00.json`, JSON.stringify(heavyOf('me-session', [bg('o-1', 'bk1', ['51@1', '50@0']), bg('o-2', 'bk2', ['60@0']), bg('o-3', 'bk3', undefined)])))
  MEM.now = memAt(50)
  try {
    await start($, clock)
    await step(clock, 3_000)
    await notify($, '<task-notification>\n<task-id>bk2</task-id>\n<status>completed</status>\n</task-notification>')
    await notify($, memStop('bk1', 'db suite'))
    await step(clock, 20_000)
    expect(STRAY.inputs).toEqual([])
    await jump(clock, 45_000)
    // Only the killed task's own processes, once.
    // 0.6 (G2): the protected names go along, so they are never closed.
    expect(STRAY.inputs.map(s => JSON.parse(s))).toEqual([{ mode: 'close', keys: ['51@1', '50@0'], protected: ['code', 'cursor', 'explorer', 'chrome', 'msedge', 'firefox', 'safari', 'finder', 'terminal', 'windowsterminal', 'wt', 'iterm2', 'docker', 'dockerd', 'ollama'] }])
    expect(toasts.some(t => t.includes('closed 2 leftover processes'))).toBe(true)
    await jump(clock, 2 * MIN)
    expect(resumes().length).toBe(1)
    expect(resumes()[0]).toContain('closed 2 leftover processes the stopped command left running, 8.0 GB in all')
    // A killed task whose own shell was never told apart: its session-wide keys are never used; nothing to check,
    // and the resume is not held.
    await notify($, memStop('bk3'))
    await jump(clock, 6 * MIN)
    expect(STRAY.inputs.length).toBe(1)
    expect(resumes().length).toBe(2)
  } finally {
    MEM.now = ''
    STRAY.out = '[]'
  }
})

test('0.5.1 R1: a background run records its own shell tree (bounded by the call\'s return); a later kill closes only that', ONE_SLOT, async ($, on) => {
  SUBMITTED.length = 0
  STRAY.inputs.length = 0
  TASKSHELL.inputs.length = 0
  TASKSHELL.out = '{"matches":1,"keys":["5@1","6@2"]}'
  WHOAMI.out = whoamiWithRoot()
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs, () => cpuAt(30))
  bash(on, [], 'bt1')
  snap24(files)
  MEM.now = memAt(50)
  try {
    await start($, clock)
    await step(clock, 35_000)
    await settle(clock, call($, { tool: 'Bash', command: 'cd "/w/app"; npx vitest run --maxWorkers=4', run_in_background: true } as any))
    await step(clock, 3_000)
    const req = JSON.parse(TASKSHELL.inputs[0]!) as { rootPid: number; since: string; until: string; needles: string[] }
    expect(req.rootPid).toBe(100)
    // '/w/app' is under 8 characters: too common to tell a shell apart by.
    expect(req.needles).toEqual(['; npx vitest run --maxWorkers=4'])
    expect(BigInt(req.until) > BigInt(req.since)).toBe(true)
    // The command text is never saved: only the keys.
    expect(JSON.stringify(mine(files))).not.toContain('npx vitest')
    expect(mine(files)!.claims.map(c => [c.kind, c.taskKeys])).toEqual([['bg', ['5@1', '6@2']]])
    await notify($, memStop('bt1'))
    await jump(clock, 70_000)
    expect(STRAY.inputs.map(s => JSON.parse(s).keys)).toEqual([['5@1', '6@2']])
  } finally {
    MEM.now = ''
    WHOAMI.out = ''
    TASKSHELL.out = '{"keys":[]}'
  }
})

test('0.5.1 R1: a stop seen while the task\'s own shell is being looked up: nothing recorded, nothing closed (code review r2 #1)', ONE_SLOT, async ($, on) => {
  STRAY.inputs.length = 0
  TASKSHELL.inputs.length = 0
  TASKSHELL.out = '{"matches":1,"keys":["5@1"]}'
  let release = () => {}
  TASKSHELL.hold = new Promise<void>(r => { release = r })
  WHOAMI.out = whoamiWithRoot()
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  const heavyWrites: string[] = []
  engine(on, files, runs, () => cpuAt(30), () => false, (p: string, text: string) => (p.includes('/heavy/') && heavyWrites.push(text), false))
  bash(on, [], 'bt2')
  snap24(files)
  MEM.now = memAt(50)
  try {
    await start($, clock)
    await step(clock, 35_000)
    await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run --maxWorkers=4', run_in_background: true } as any))
    await step(clock, 1_000)
    expect(TASKSHELL.inputs.length).toBe(1)
    await notify($, memStop('bt2'))
    release()
    await step(clock, 3_000)
    await jump(clock, 60_000)
    expect(STRAY.inputs).toEqual([])
    // Never recorded, not even for the moment before the release drops the claim.
    expect(heavyWrites.length).toBeGreaterThan(0)
    expect(heavyWrites.some(t => t.includes('5@1'))).toBe(false)
  } finally {
    MEM.now = ''
    WHOAMI.out = ''
    TASKSHELL.out = '{"keys":[]}'
    TASKSHELL.hold = null
  }
})

test('0.5.1 R0: a resource wake and a free-slot offer are never both sent before the first one\'s turn starts (code review r2 #2)', ONE_SLOT, async ($, on) => {
  SUBMITTED.length = 0
  const files = new Map<string, string>()
  const runs: string[] = []
  const ran: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs, () => cpuAt(30))
  bash(on, ran)
  snap24(files)
  MEM.now = memAt(50)
  try {
    await start($, clock)
    await step(clock, 35_000)
    // A cap wake and a memory stop both pending at the turn's end.
    await $.turn.start({ text: 'go', turnId: 't1' })
    await settle(clock, call($, { tool: 'Bash', command: 'npx vitest run' }))
    await notify($, memStop('bw1'))
    await jump(clock, 3 * MIN)
    await idle($, 't1')
    await step(clock, 3_000)
    expect(resumes().length).toBe(1)
    // No turn has started: the other wake waits.
    await jump(clock, 90_000)
    expect(resumes().length).toBe(1)
    // The first wake's turn runs and ends: the other one goes.
    await $.turn.start({ text: 'x', turnId: 't2' })
    await idle($, 't2')
    await step(clock, 3_000)
    expect(resumes().length).toBe(2)
  } finally {
    MEM.now = ''
  }
})

test('0.5.1 R1: with "Close stray test workers" off they are listed, not closed, and named with how to end them', { options: { heavySlots: 1, headroomCpu: 0, closeStrayTests: false } }, async ($, on) => {
  SUBMITTED.length = 0
  STRAY.inputs.length = 0
  STRAY.out = JSON.stringify([{ pid: 51, created: '1', name: 'node.exe', mem: 3 * 1024 ** 3, result: 'found' }])
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, runs)
  bash(on, [])
  files.set(`${BASE}/heavy/slot-00.json`, JSON.stringify(heavyOf('me-session', [otherClaim({ id: 'o-1', inc: 'old', project: 'my-project', phrase: 'vitest', kind: 'bg', deadline: 0, taskId: 'bk1', keys: ['51@1'], taskKeys: ['51@1'], seenAliveAt: T0, unknownSince: null })])))
  MEM.now = memAt(50)
  try {
    await start($, clock)
    await step(clock, 3_000)
    await notify($, memStop('bk1'))
    await jump(clock, 3 * MIN)
    expect(JSON.parse(STRAY.inputs[0]!).mode).toBe('list')
    expect(resumes()[0]).toContain('left 1 process running')
    expect(resumes()[0]).toContain('/guardian close <pid>')
  } finally {
    MEM.now = ''
    STRAY.out = '[]'
  }
})

test('0.6.1 G9: a Playwright install runs unchanged with a note first; a missing-browser failure gets the recovery note', ONE_SLOT, async ($, on) => {
  const files = new Map<string, string>()
  const runs: string[] = []
  const clock = mock.clock(on, { now: T0 })
  const session = mock.session(on)
  engine(on, files, runs)
  const ran: string[] = []
  ;(on as any)('tool.call', (_: unknown, e: { command?: string }) => {
    ran.push(String(e.command))
    return String(e.command).includes('playwright test')
      ? { result: { stdout: '', stderr: '', interrupted: false }, isError: true, text: "Exit code 1\nError: browserType.launch: Executable doesn't exist at C:\\Users\\me\\AppData\\Local\\ms-playwright\\chromium_headless_shell-1255\\chrome-win\\headless_shell.exe" }
      : { result: { stdout: 'ok', stderr: '', interrupted: false }, text: 'ok' }
  })
  await start($, clock)
  const told = () => JSON.stringify(session.appended())
  const got = await settle(clock, call($, { tool: 'Bash', command: 'npx playwright install chromium' }))
  // Warn only: the command reached the engine as it was, and its result is untouched.
  expect(ran).toEqual(['npx playwright install chromium'])
  expect(got.deny).toBe(undefined)
  expect(told()).toContain('PLAYWRIGHT_SKIP_BROWSER_GC=1')
  // Once per 10 minutes; with the variable set, no note at all.
  const before = told()
  await settle(clock, call($, { tool: 'Bash', command: 'npx playwright install webkit' }))
  await settle(clock, call($, { tool: 'Bash', command: 'PLAYWRIGHT_SKIP_BROWSER_GC=1 npx playwright install firefox' }))
  expect(told()).toBe(before)
  expect(ran.length).toBe(3)
  // Another session's cleanup took this checkout's browser: the failed run gets the recovery note.
  await settle(clock, call($, { tool: 'Bash', command: 'npx playwright test --workers=1 e2e/login.spec.ts' }))
  expect(told()).toContain('run `npx playwright install` (with the browsers the tests use) in this checkout')
})
