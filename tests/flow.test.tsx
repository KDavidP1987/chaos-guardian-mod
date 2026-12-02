import { expect, mock, test } from 'claude-code/testing'

import type { Slot } from '../types'

// The whole flow through the engine kit: session start finds the root, the lease holder samples, every session reads
// the snapshot, the band and /load show it, and the guardian sends exactly the due orphans to the closer.
const BASE = '/home/me/.claude/chaos-guardian'
const MIN = 60_000
const T0 = 1_800_000_000_000
const ft = (ms: number) => String((ms + 11_644_473_600_000) * 10_000)
const CLAUDE = '"C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"'

type Row = [number, number, string, string, string, number, number, number, number, string | null]
const row = (pid: number, ppid: number, name: string, createdMs: number, cpuSec: number, ws: number, cmd: string | null = null): Row =>
  [pid, ppid, name, ft(createdMs), String(cpuSec * 1e7), ws, ws, 0, 0, cmd]

const sample = (devServerCpu: number, idle: string, stamp: string, withOrphan = true) =>
  JSON.stringify({
    v: 1, os: 'windows', self: 900, cores: 4, memTotal: 16 * 1024 ** 3, memFree: 8 * 1024 ** 3, cpuIdle: idle, cpuStamp: stamp,
    procs: [
      row(100, 50, 'claude.exe', T0 - 60 * MIN, 30, 500 * 1024 ** 2, CLAUDE),
      row(310, 100, 'node.exe', T0 - 50 * MIN, devServerCpu, 600 * 1024 ** 2, 'node vite --token=abc'),
      row(900, 100, 'powershell.exe', T0, 1, 80 * 1024 ** 2),
      ...(withOrphan ? [row(700, 1, 'python.exe', T0 - 40 * MIN, 5, 900 * 1024 ** 2)] : []),
    ],
  })

const BAND = {
  plugin: 'chaos-guardian',
  component: 'AbovePrompt',
  requestId: 'band',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 6, bodyColumns: 120, scroll: { offset: 0, bodyRows: 6 }, view: {} },
} as const

type Call = { script: string; stdin?: string }

function engine(on: any, files: Map<string, string>, calls: Call[], samples: string[], whoami = sample(0, '0', '0')) {
  on('env.get', (_: unknown, e: { name: string }) => ({ value: e.name === 'HOME' ? '/home/me' : undefined }))
  on('session.id', () => ({ value: 'me-session' }))
  on('session.machine', () => ({ value: { sysname: 'Windows_NT', release: '10', machine: 'x86_64', runtimes: [] } }))
  on('command.register', (_: unknown, e: { name: string }) => ({ value: { command: e.name } }))
  const key = (p: string) => p.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')
  on('fs.exists', (_: unknown, e: { path: string }) => ({ value: [...files.keys()].some(f => f === key(e.path) || f.startsWith(`${key(e.path)}/`)) }))
  on('fs.list', (_: unknown, e: { path: string }) => ({
    value: [...files.keys()].filter(f => f.startsWith(`${key(e.path)}/`)).map(p => ({ name: p.split('/').pop(), kind: 'file', size: 1, mtimeMs: 0, isLink: false })),
  }))
  on('fs.read', (_: unknown, e: { path: string }) => {
    const text = files.get(key(e.path))
    if (text === undefined) throw new Error('ENOENT')
    return { value: text }
  })
  on('fs.write', (_: unknown, e: { path: string; text: string }) => {
    files.set(key(e.path), e.text)
    return { value: undefined }
  })
  on('process.run', (_: unknown, e: { argv: string[]; init?: { stdin?: string } }) => {
    const script = String(e.argv[e.argv.length - 1]).split('/').pop() ?? ''
    calls.push({ script, stdin: e.init?.stdin })
    let stdout = ''
    if (script === 'whoami-windows.ps1') stdout = whoami
    else if (script === 'windows.ps1') stdout = samples.shift() ?? ''
    else if (script === 'close-windows.ps1') {
      const req = JSON.parse(e.init?.stdin ?? '{}') as { items: { pid: number; created: string }[] }
      stdout = JSON.stringify(req.items.map(i => ({ ...i, result: 'closed' })))
    }
    return { value: { exitCode: stdout ? 0 : 1, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
}

test('the band shows this session’s share after two samples; /load lists it; no command line reaches disk', { options: { intervalMinutes: 5 } }, async ($, on) => {
  const files = new Map<string, string>()
  const calls: Call[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, calls, [sample(100, '1000', '2000', false), sample(160, '1600', '3000', false)])
  await $.session.start({ cwd: '/work/my-project', surface: 'terminal', isInteractive: true } as any)
  expect(calls[0]?.script).toBe('whoami-windows.ps1')
  await clock.advance(1_000)
  expect(calls.filter(c => c.script === 'windows.ps1').length).toBe(1)
  expect(JSON.parse(files.get(`${BASE}/lease.json`)!).sessionId).toBe('me-session')
  await clock.advance(5 * MIN)
  expect(calls.filter(c => c.script === 'windows.ps1').length).toBe(2)
  const snap = files.get(`${BASE}/snapshot.json`)!
  expect(snap.includes('vite')).toBe(false)
  expect(snap.includes('token')).toBe(false)
  expect(snap.includes('anthropic')).toBe(false)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    // Samples at T0+1 s and T0+300 s: node 310 used 60 s of CPU over 299 s on 4 cores = 5.02 %;
    // machine CPU 100 × (1 − 600/1000) = 40 %; memory 500 + 600 + 80 MB = 1.2 GB of 16 GB = 7.2 %.
    const text = (await ui.find({ type: 'Text', text: /this session/ }))?.text ?? ''
    // No job keeper in this test (its spawn fails), so the figure is sampled processes only: marked ≈.
    expect(text).toBe('⚙ this session: CPU ≈5.0% (avg 5.0%) · mem 1.2 GB 7.2% (avg 7.2%) · computer CPU 40% · mem 50%')
    await ui.unmount()
  }
  const slot = JSON.parse(files.get(`${BASE}/sessions/slot-00.json`)!) as Slot
  expect(slot.rootPid).toBe(100)
  expect(slot.tree.length).toBe(3)
  const out = await $.command.run({ command: 'load', args: '' } as any)
  expect(String((out as { text?: string }).text)).toContain('my-project')
})

test('job keeper: the band counts the job’s CPU, ended processes included, and its members’ memory', { options: { intervalMinutes: 5 } }, async ($, on) => {
  const files = new Map<string, string>()
  const calls: Call[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, calls, [sample(100, '1000', '2000', false), sample(100, '1600', '3000', false)])
  // The keeper's stream: lines the test releases one at a time.
  const lines: string[] = []
  let wake: (() => void) | null = null
  const push = (line: string) => {
    lines.push(`${line}\n`)
    wake?.()
  }
  const spawned: string[][] = []
  on('process.spawn', async function* (_: unknown, e: { argv: readonly string[] }) {
    spawned.push([...e.argv])
    for (;;) {
      while (lines.length > 0) yield { stream: 'stdout', text: lines.shift()! }
      await new Promise<void>(r => { wake = r })
    }
  })
  const keeper = (cpuSec: number, tMs: number) =>
    JSON.stringify({ v: 1, t: ft(tMs), cpu: String(cpuSec * 1e7), active: 6, members: 6, ws: 2 * 1024 ** 3, assigned: 4, failed: 0, pids: [100, 310, 900, 777] })
  push(keeper(100, T0))
  await $.session.start({ cwd: '/work/my-project', surface: 'terminal', isInteractive: true } as any)
  const args = spawned[0] ?? []
  expect(String(args[args.length - 8]).endsWith('keeper-windows.ps1')).toBe(true)
  // 0.4: the fifth argument is AllowBreakaway, off by default (Git Bash's children stay in the job). 0.6 (G1): then
  // the per-process cap and the warning size, in MB. 0.7 (M3): automatic from whoami's 16 GB: 25 % → 4 GB, 12.5 % → 2 GB.
  // 0.7.2 (P2): last, the crash log files the keeper flushes.
  expect(args.slice(-7, -1)).toEqual(['100', ft(T0 - 60 * MIN), '15', '0', '4096', '2048'])
  expect(String(args[args.length - 1]).split('|').length).toBe(4)
  await clock.advance(1_000)
  await clock.advance(4 * MIN + 30_000)
  // Between the two samples the dev server (310) used no CPU, but the job counted 90 s: short commands that ended.
  push(keeper(190, T0 + 5 * MIN))
  // A reading 25 s after the snapshot (a 6 GB process started since) must not stand for the snapshot.
  push(keeper(400, T0 + 5 * MIN + 25_000).replace(String(2 * 1024 ** 3), String(6 * 1024 ** 3)))
  await clock.advance(30_000)
  expect(calls.filter(c => c.script === 'windows.ps1').length).toBe(2)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  // 90 s over 300 s on 4 cores = 7.5 %; memory = the job's 2 GB of 16 GB = 12.5 %.
  const text = (await ui.find({ type: 'Text', text: /this session/ }))?.text ?? ''
  expect(text).toBe('⚙ this session: CPU 7.5% (avg 7.5%) · mem 2.0 GB 13% (avg 13%) · computer CPU 40% · mem 50%')
  await ui.unmount()
  // The slot file is written at the start of the next tick.
  await clock.advance(30_000)
  const slot = JSON.parse(files.get(`${BASE}/sessions/slot-00.json`)!) as Slot
  expect(slot.load?.source).toBe('job')
  expect(slot.tree.length).toBe(3)
  // Every session's figures are for the latest check now: 40 % − 7.5 % = 32.5 % outside.
  const report = String(((await $.command.run({ command: 'load', args: '' } as any)) as { text?: string }).text)
  expect(report).toContain('Outside these sessions: CPU 33%')
  // A session whose figures are from an earlier check: outside is not computed from mixed intervals.
  files.set(`${BASE}/sessions/slot-09.json`, JSON.stringify({ ...slot, sessionId: 'other', name: 'other', rootPid: 4242, load: { ...slot.load!, at: T0 + 1_000 } }))
  const mixed = String(((await $.command.run({ command: 'load', args: '' } as any)) as { text?: string }).text)
  expect(mixed).toContain('known once every session has read the latest check')
})

test('a session started inside this one: its figures for the same snapshot come off, after waiting for them', { options: { intervalMinutes: 5 } }, async ($, on) => {
  const files = new Map<string, string>()
  const calls: Call[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, calls, [sample(100, '1000', '2000', false), sample(100, '1600', '3000', false)])
  const lines: string[] = []
  let wake: (() => void) | null = null
  const push = (line: string) => {
    lines.push(`${line}\n`)
    wake?.()
  }
  on('process.spawn', async function* () {
    for (;;) {
      while (lines.length > 0) yield { stream: 'stdout', text: lines.shift()! }
      await new Promise<void>(r => { wake = r })
    }
  })
  const keeper = (cpuSec: number, tMs: number) =>
    JSON.stringify({ v: 1, t: ft(tMs), cpu: String(cpuSec * 1e7), active: 6, members: 6, ws: 2 * 1024 ** 3, assigned: 4, failed: 0, pids: [100, 310, 900] })
  // The inner session's Claude process is pid 310 inside this session's tree.
  const inner = (loadAt: number, beat: number): Slot => ({
    v: 1, sessionId: 'inner-session', name: 'inner', cwd: '/w/inner', rootPid: 310, rootCreated: ft(T0 - 50 * MIN),
    startedAt: T0 - 50 * MIN, heartbeatAt: beat, tree: [], load: { at: loadAt, cpu: 2.5, mem: 512 * 1024 ** 2, memPct: 3.125, ioRate: null, count: 1, source: 'job' },
  })
  // A third level: a session inside the inner one (pid 900, also in this session's tree). The inner session's
  // figures already exclude it, so this one subtracts both: inner-exclusive + innermost = inner-inclusive.
  const innermost = (loadAt: number, beat: number): Slot => ({
    v: 1, sessionId: 'innermost-session', name: 'innermost', cwd: '/w/innermost', rootPid: 900, rootCreated: ft(T0),
    startedAt: T0, heartbeatAt: beat, tree: [], load: { at: loadAt, cpu: 1, mem: 256 * 1024 ** 2, memPct: 1.5625, ioRate: null, count: 1, source: 'job' },
  })
  push(keeper(100, T0))
  await $.session.start({ cwd: '/work/my-project', surface: 'terminal', isInteractive: true } as any)
  await clock.advance(1_000)
  await clock.advance(4 * MIN + 30_000)
  push(keeper(190, T0 + 5 * MIN))
  // Its figures are still for the previous snapshot when this session reads the new one.
  files.set(`${BASE}/sessions/slot-07.json`, JSON.stringify(inner(T0 + 1_000, T0 + 4 * MIN + 30_000)))
  files.set(`${BASE}/sessions/slot-08.json`, JSON.stringify(innermost(T0 + 5 * MIN, T0 + 4 * MIN + 30_000)))
  await clock.advance(30_000)
  expect(calls.filter(c => c.script === 'windows.ps1').length).toBe(2)
  files.set(`${BASE}/sessions/slot-07.json`, JSON.stringify(inner(T0 + 5 * MIN, T0 + 5 * MIN + 10_000)))
  await clock.advance(30_000)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  // 7.5 % − 2.5 % − 1 % = 4.0 %; 2 GB − 0.5 GB − 0.25 GB = 1.25 GB of 16 GB = 7.8 %.
  const text = (await ui.find({ type: 'Text', text: /this session/ }))?.text ?? ''
  expect(text).toBe('⚙ this session: CPU 4.0% (avg 4.0%) · mem 1.3 GB 7.8% (avg 7.8%) · computer CPU 40% · mem 50%')
  await ui.unmount()
})

test('job accounting off: no keeper is started', { options: { intervalMinutes: 5, jobAccounting: false } }, async ($, on) => {
  const files = new Map<string, string>()
  const calls: Call[] = []
  mock.clock(on, { now: T0 })
  engine(on, files, calls, [])
  let spawned = 0
  on('process.spawn', async function* () {
    spawned++
  })
  await $.session.start({ cwd: '/work/my-project', surface: 'terminal', isInteractive: true } as any)
  expect(spawned).toBe(0)
})

test('guardian: an ended session’s leftover is closed after the grace, never before; live processes are not sent', { options: { intervalMinutes: 2, guardian: true, orphanGraceMinutes: 4 } }, async ($, on) => {
  const files = new Map<string, string>()
  const calls: Call[] = []
  const clock = mock.clock(on, { now: T0 })
  const ended: Slot = {
    v: 1, sessionId: 'old-session', name: 'old', cwd: '/w/old', rootPid: 600, rootCreated: ft(T0 - 90 * MIN),
    startedAt: T0 - 90 * MIN, heartbeatAt: T0 - 30 * MIN, endedAt: T0 - 30 * MIN, tree: [`600@${ft(T0 - 90 * MIN)}`, `700@${ft(T0 - 40 * MIN)}`], load: null,
  }
  files.set(`${BASE}/sessions/slot-05.json`, JSON.stringify(ended))
  const samples = Array.from({ length: 6 }, (_, i) => sample(100 + i, String(1000 + i * 100), String(2000 + i * 1000)))
  engine(on, files, calls, samples)
  await $.session.start({ cwd: '/work/my-project', surface: 'terminal', isInteractive: true } as any)
  // Samples at T0+1 s (orphan first seen), T0+120 s and T0+240 s (239 s: grace of 240 s not passed), T0+360 s (due).
  await clock.advance(1_000)
  await clock.advance(4 * MIN)
  expect(calls.filter(c => c.script === 'windows.ps1').length).toBe(3)
  expect(calls.some(c => c.script === 'close-windows.ps1')).toBe(false)
  await clock.advance(2 * MIN)
  const closes = calls.filter(c => c.script === 'close-windows.ps1')
  expect(closes.length).toBe(1)
  const req = JSON.parse(closes[0]!.stdin!) as { mode: string; items: { pid: number }[] }
  expect(req.mode).toBe('orphan')
  expect(req.items.map(i => i.pid)).toEqual([700])
  const journal = files.get(`${BASE}/journal.jsonl`) ?? ''
  expect(journal).toContain('"name":"python.exe"')
  expect(journal).toContain('"result":"closed"')
})

test('with the guardian off and closeOrphans off, nothing is ever sent to the closer', { options: { intervalMinutes: 2, closeOrphans: false } }, async ($, on) => {
  const files = new Map<string, string>()
  const calls: Call[] = []
  const clock = mock.clock(on, { now: T0 })
  files.set(`${BASE}/sessions/slot-05.json`, JSON.stringify({
    v: 1, sessionId: 'old-session', name: 'old', cwd: '/w/old', rootPid: 600, rootCreated: ft(T0 - 90 * MIN),
    startedAt: T0 - 90 * MIN, heartbeatAt: T0 - 30 * MIN, endedAt: T0 - 30 * MIN, tree: [`700@${ft(T0 - 40 * MIN)}`], load: null,
  }))
  engine(on, files, calls, Array.from({ length: 8 }, (_, i) => sample(100, String(1000 + i), String(2000 + i * 10))))
  await $.session.start({ cwd: '/work/my-project', surface: 'terminal', isInteractive: true } as any)
  await clock.advance(20 * MIN)
  expect(calls.filter(c => c.script === 'windows.ps1').length).toBeGreaterThan(3)
  expect(calls.some(c => c.script === 'close-windows.ps1')).toBe(false)
})

// ── 0.5 F3b: heavy work found by CPU ────────────────────────────────────────────────────────────────────────────

/** The keeper stream (as in the job keeper test) and a Bash call that returns only when the test lets it. */
function lateHarness(on: any) {
  const lines: string[] = []
  let wake: (() => void) | null = null
  const push = (line: string) => { lines.push(`${line}\n`); wake?.() }
  on('process.spawn', async function* () {
    for (;;) {
      while (lines.length > 0) yield { stream: 'stdout', text: lines.shift()! }
      await new Promise<void>(r => { wake = r })
    }
  })
  const keeper = (cpuSec: number, tMs: number) =>
    JSON.stringify({ v: 1, t: ft(tMs), cpu: String(Math.round(cpuSec * 1e7)), active: 3, members: 3, ws: 1024 ** 3, assigned: 3, failed: 0, pids: [100, 900] })
  let release: () => void = () => {}
  const gate = new Promise<void>(r => { release = r })
  on('tool.call', async () => {
    await gate
    return { result: { stdout: 'ok', stderr: '', interrupted: false }, text: 'ok' }
  })
  return { push, keeper, release: () => release() }
}

const lateClaims = (files: Map<string, string>) =>
  [...files].filter(([k]) => k.startsWith(`${BASE}/heavy/`)).flatMap(([, v]) => {
    try { return (JSON.parse(v) as { claims?: { phrase: string; late?: boolean; kind: string }[] }).claims ?? [] } catch { return [] }
  }).filter(c => c.late === true)

test('0.5 F3b: a light call while the session uses 2+ cores for 60 s makes one late claim; it ends when the call returns', { options: { intervalMinutes: 5 } }, async ($, on) => {
  const files = new Map<string, string>()
  const calls: Call[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, calls, [sample(100, '1000', '2000', false), sample(100, '1600', '3000', false)])
  const h = lateHarness(on)
  h.push(h.keeper(0, T0))
  await $.session.start({ cwd: '/work/my-project', surface: 'terminal', isInteractive: true } as any)
  await clock.advance(3_000)
  const running = $.tool.call({ tool: 'Bash', command: 'node tools/chain.cjs' } as any)
  // 4 cores: 2 cores' worth is 50 %. Each 15-s interval at 60 %: 36 s of CPU.
  for (let i = 1; i <= 6; i++) {
    h.push(h.keeper(i * 36, T0 + 3_000 + i * 15_000))
    await clock.advance(15_000)
  }
  const late = lateClaims(files)
  expect(late.map(c => [c.phrase, c.kind])).toEqual([['heavy work found by CPU', 'fg']])
  // Still busy: still one claim, never turned into a background hold.
  for (let i = 7; i <= 12; i++) {
    h.push(h.keeper(i * 36, T0 + 3_000 + i * 15_000))
    await clock.advance(15_000)
  }
  expect(lateClaims(files).map(c => c.kind)).toEqual(['fg'])
  h.release()
  await running
  await clock.advance(31_000)
  expect(lateClaims(files)).toEqual([])
})

test('0.5 F3b (code r1 #4): after a reload, an adopted late claim is kept while the session stays busy, never as a background hold, and ends once it is quiet', { options: { intervalMinutes: 5 } }, async ($, on) => {
  const files = new Map<string, string>()
  const calls: Call[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, calls, [sample(100, '1000', '2000', false), sample(100, '1600', '3000', false)])
  const h = lateHarness(on)
  files.set(`${BASE}/heavy/slot-00.json`, JSON.stringify({ v: 1, sessionId: 'me-session', gen: 3, claims: [
    { id: 'old-1', inc: 'old', agent: null, phrase: 'heavy work found by CPU', project: 'my-project', claimAt: T0 - 60_000, kind: 'fg', deadline: T0 + 60_000, late: true },
  ] }))
  h.push(h.keeper(0, T0))
  await $.session.start({ cwd: '/work/my-project', surface: 'terminal', isInteractive: true } as any)
  // No light call this incarnation knows of; the work goes on at 60 % of 4 cores for 4 minutes.
  let cpu = 0
  for (let i = 1; i <= 16; i++) {
    cpu += 36
    h.push(h.keeper(cpu, T0 + i * 15_000))
    await clock.advance(15_000)
  }
  expect(lateClaims(files).map(c => [c.phrase, c.kind])).toEqual([['heavy work found by CPU', 'fg']])
  // It ends: under one core's worth (25 %) for 2 minutes.
  for (let i = 17; i <= 26; i++) {
    cpu += 3
    h.push(h.keeper(cpu, T0 + i * 15_000))
    await clock.advance(15_000)
  }
  expect(lateClaims(files)).toEqual([])
  const all = [...files].filter(([k]) => k.startsWith(`${BASE}/heavy/`)).flatMap(([, v]) => (JSON.parse(v) as { claims: { kind: string }[] }).claims)
  expect(all.filter(c => c.kind === 'bg')).toEqual([])
})

test('0.5 F3b: a quiet session with a light call makes no late claim; an adopted late claim ends once the session is quiet', { options: { intervalMinutes: 5 } }, async ($, on) => {
  const files = new Map<string, string>()
  const calls: Call[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, calls, [sample(100, '1000', '2000', false), sample(100, '1600', '3000', false)])
  const h = lateHarness(on)
  // An older incarnation's late claim, adopted with this session's heavy file.
  files.set(`${BASE}/heavy/slot-00.json`, JSON.stringify({ v: 1, sessionId: 'me-session', gen: 3, claims: [
    { id: 'old-1', inc: 'old', agent: null, phrase: 'heavy work found by CPU', project: 'my-project', claimAt: T0 - 60_000, kind: 'fg', deadline: T0 + 60_000, late: true },
  ] }))
  h.push(h.keeper(0, T0))
  await $.session.start({ cwd: '/work/my-project', surface: 'terminal', isInteractive: true } as any)
  await clock.advance(3_000)
  const running = $.tool.call({ tool: 'Bash', command: 'node tools/chain.cjs' } as any)
  // 10 % of 4 cores: well under 2 cores' worth, and under one core's for 2 minutes.
  for (let i = 1; i <= 9; i++) {
    h.push(h.keeper(i * 6, T0 + 3_000 + i * 15_000))
    await clock.advance(15_000)
  }
  expect(lateClaims(files)).toEqual([])
  const all = [...files].filter(([k]) => k.startsWith(`${BASE}/heavy/`)).flatMap(([, v]) => (JSON.parse(v) as { claims: { kind: string }[] }).claims)
  expect(all.filter(c => c.kind === 'bg')).toEqual([])
  h.release()
  await running
})

// ── 0.7 machine-relative defaults (M1-M5) ──────────────────────────────────────────────────────────────────────

const GB = 1024 ** 3
const withRam = (s: string, gib: number) => s.replace(`"memTotal":${16 * GB}`, `"memTotal":${gib * GB}`)

test('0.7 M1-M5: the keeper cap follows whoami\'s RAM and stays; slots, warning and idle flag follow later snapshots', { options: { intervalMinutes: 5 } }, async ($, on) => {
  const files = new Map<string, string>()
  const calls: Call[] = []
  const clock = mock.clock(on, { now: T0 })
  engine(on, files, calls, [withRam(sample(100, '1000', '2000', false), 64), withRam(sample(100, '1600', '3000', false), 64)])
  const spawned: string[][] = []
  on('process.spawn', async function* (_: unknown, e: { argv: readonly string[] }) {
    spawned.push([...e.argv])
    await new Promise<void>(() => undefined)
  })
  await $.session.start({ cwd: '/work/my-project', surface: 'terminal', isInteractive: true } as any)
  // whoami: 4 threads, 16 GB → cap 4 GB, warning 2 GB; memory alone brings the slots to 1.
  expect((spawned[0] ?? []).slice(-3, -1)).toEqual(['4096', '2048'])
  const before = String(((await $.command.run({ command: 'pace', args: '' } as any)) as { text?: string }).text)
  expect(before).toContain('This computer: 4 threads, 16 GB RAM → 1 heavy at once (automatic), big-process warning 2 GB (automatic), cap 4 GB (automatic), idle flag 300 MB (automatic)')
  // The snapshots report 64 GB (a different reading): slots and warning follow, the running keeper's cap does not.
  await clock.advance(1_000)
  const after = String(((await $.command.run({ command: 'load', args: '' } as any)) as { text?: string }).text)
  expect(after).toContain('This computer: 4 threads, 64 GB RAM → 2 heavy at once (automatic), big-process warning 8 GB (automatic), cap 4 GB (automatic), idle flag 328 MB (automatic)')
  expect(spawned.length).toBe(1)
})

test('0.7 M3/M5: sizes and slots set by the person stay as set, whatever the RAM', { options: { intervalMinutes: 5, processWarnGB: 8, processCapGB: 16, heavySlots: 5 } }, async ($, on) => {
  const files = new Map<string, string>()
  const calls: Call[] = []
  mock.clock(on, { now: T0 })
  engine(on, files, calls, [sample(100, '1000', '2000', false)])
  const spawned: string[][] = []
  on('process.spawn', async function* (_: unknown, e: { argv: readonly string[] }) {
    spawned.push([...e.argv])
    await new Promise<void>(() => undefined)
  })
  await $.session.start({ cwd: '/work/my-project', surface: 'terminal', isInteractive: true } as any)
  expect((spawned[0] ?? []).slice(-3, -1)).toEqual(['16384', '8192'])
  const text =String(((await $.command.run({ command: 'pace', args: '' } as any)) as { text?: string }).text)
  expect(text).toContain('This computer: 4 threads, 16 GB RAM → 5 heavy at once (setting), big-process warning 8 GB (setting), cap 16 GB (setting)')
})

test('0.7 (code r1 #1/#3): no usable size → the 0.6 values, labelled as defaults; a later bad reading never replaces a good one', { options: { intervalMinutes: 5 } }, async ($, on) => {
  const files = new Map<string, string>()
  const calls: Call[] = []
  const clock = mock.clock(on, { now: T0 })
  // whoami reports 0.5 GB (no profile); the snapshots then report 64 GB, then 0.5 GB again.
  const half = (s: string) => s.replace(`"memTotal":${16 * GB}`, `"memTotal":${GB / 2}`).replace(`"memFree":${8 * GB}`, `"memFree":${GB / 4}`)
  engine(on, files, calls, [withRam(sample(100, '1000', '2000', false), 128), half(sample(100, '1600', '3000', false))], half(sample(0, '0', '0')))
  const spawned: string[][] = []
  on('process.spawn', async function* (_: unknown, e: { argv: readonly string[] }) {
    spawned.push([...e.argv])
    await new Promise<void>(() => undefined)
  })
  await $.session.start({ cwd: '/work/my-project', surface: 'terminal', isInteractive: true } as any)
  expect((spawned[0] ?? []).slice(-3, -1)).toEqual(['16384', '8192'])
  const none =String(((await $.command.run({ command: 'pace', args: '' } as any)) as { text?: string }).text)
  expect(none).toContain('This computer: size not read yet → 2 heavy at once (default until the size is read), big-process warning 8 GB (default until the size is read), cap 16 GB (default: the size was not read before the session started)')
  await clock.advance(1_000)
  // 128 GB: the warning follows (16 GB), the running keeper's cap stays the fallback and is labelled so.
  const good = String(((await $.command.run({ command: 'load', args: '' } as any)) as { text?: string }).text)
  expect(good).toContain('This computer: 4 threads, 128 GB RAM → 2 heavy at once (automatic), big-process warning 16 GB (automatic), cap 16 GB (default: the size was not read before the session started)')
  await clock.advance(5 * MIN)
  expect(calls.filter(c => c.script === 'windows.ps1').length).toBe(2)
  const kept = String(((await $.command.run({ command: 'load', args: '' } as any)) as { text?: string }).text)
  expect(kept).toContain('This computer: 4 threads, 128 GB RAM')
})

test('0.7 (code r1 #2): 0 turns a size off and says it is a setting', { options: { intervalMinutes: 5, processWarnGB: 0, processCapGB: 0, idleMemoryMB: 0 } }, async ($, on) => {
  const files = new Map<string, string>()
  const calls: Call[] = []
  mock.clock(on, { now: T0 })
  engine(on, files, calls, [sample(100, '1000', '2000', false)])
  on('process.spawn', async function* () {
    await new Promise<void>(() => undefined)
  })
  await $.session.start({ cwd: '/work/my-project', surface: 'terminal', isInteractive: true } as any)
  const text = String(((await $.command.run({ command: 'pace', args: '' } as any)) as { text?: string }).text)
  expect(text).toContain('big-process warning off (setting), cap off (setting), idle flag 50 MB (setting)')
})
