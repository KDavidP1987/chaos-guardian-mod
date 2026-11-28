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

function engine(on: any, files: Map<string, string>, calls: Call[], samples: string[]) {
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
    if (script === 'whoami-windows.ps1') stdout = sample(0, '0', '0')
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
    expect(text).toBe('⚙ this session: CPU 5.0% (avg 5.0%) · mem 1.2 GB 7.2% (avg 7.2%) · computer CPU 40% · mem 50%')
    await ui.unmount()
  }
  const slot = JSON.parse(files.get(`${BASE}/sessions/slot-00.json`)!) as Slot
  expect(slot.rootPid).toBe(100)
  expect(slot.tree.length).toBe(3)
  const out = await $.command.run({ command: 'load', args: '' } as any)
  expect(String((out as { text?: string }).text)).toContain('my-project')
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

test('with the guardian off, nothing is ever sent to the closer', { options: { intervalMinutes: 2 } }, async ($, on) => {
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
