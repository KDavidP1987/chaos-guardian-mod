// Parses a real macOS sample with the mod's own code; finds the session root; measures twice for CPU.
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
const dir = process.argv[2]
const core = await import(`${dir}/hooks/core.ts`)
let fails = 0
const check = (name: string, ok: boolean, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`); if (!ok) fails++ }
const raw = core.parseMac(readFileSync(process.argv[3], 'utf8'))
check('parse', raw.procs.length > 20, `${raw.procs.length} procs, ${raw.cores} cores, ${(raw.memTotal / 2 ** 30).toFixed(1)} GiB`)
const root = core.findRoot(raw)
check('root found through the ancestry', !!root && root.name === 'claude', root ? `root ${root.name}` : 'none')
check('root is the stand-in claude', !!root && root.pid === Number(process.env.CLAUDE_PID), `${root?.pid} vs ${process.env.CLAUDE_PID}`)
// independent memory reading: vm_stat used pages vs sysctl
const pct = (100 * raw.memUsed) / raw.memTotal
check('memory used is a sane share', pct > 5 && pct < 100, `${pct.toFixed(1)}%`)
// two samples 20 s apart, as the mod's tick would see them
const sample = () => core.parseMac(execFileSync('/bin/sh', [`${dir}/sampler/macos.sh`], { encoding: 'utf8', maxBuffer: 64 << 20 }))
const s1 = core.nextSnapshot(sample(), null, Date.now(), 'me', 20_000)
await new Promise((r) => setTimeout(r, 20_000))
const r2 = sample()
const s2 = core.nextSnapshot(r2, s1, Date.now(), 'me', 20_000)
check('machine CPU over the interval', s2.cpu !== null && s2.cpu >= 0 && s2.cpu <= 100, String(s2.cpu))
const root2 = core.findRoot(r2)
const tree = root2 ? core.treeOf(s2.procs, root2) : []
const load = core.loadOf(s2, tree)
check('session tree and load', tree.length >= 2 && load.mem > 0, `${tree.length} procs, cpu ${load.cpu?.toFixed?.(2)}%, mem ${(load.mem / 2 ** 20).toFixed(0)} MiB`)
// 0.2.0 pacing on a real Mac: CPU now, a background run's processes, and their keys' dates.
const pacing = await import(`${dir}/hooks/pacing.ts`)
const cpuNow = pacing.parseCpuNowMac(execFileSync('/bin/sh', [`${dir}/sampler/cpu-now-macos.sh`], { encoding: 'utf8' }))
check('CPU now (iostat)', cpuNow !== null && cpuNow >= 0 && cpuNow <= 100, String(cpuNow))
const since = Date.now() - 2_000
// A shell that starts a grandchild and exits at once: the grandchild is reparented to launchd.
execFileSync('/bin/sh', ['-c', 'sh -c "sleep 45 >/dev/null 2>&1 &" ; exit 0'])
await new Promise((r) => setTimeout(r, 1_000))
const r3 = core.parseMac(execFileSync('/bin/sh', [`${dir}/sampler/macos.sh`], { encoding: 'utf8', maxBuffer: 64 << 20 }))
const sleeper = r3.procs.filter((p: { name: string; createdMs: number }) => p.name === 'sleep' && p.createdMs >= since - 1_000)
check('background grandchild seen with its start time', sleeper.length >= 1, sleeper.map((p: { pid: number; ppid: number }) => `${p.pid}<-${p.ppid}`).join(' '))
if (sleeper.length > 0) {
  const k = `${sleeper[0].pid}@${sleeper[0].created}`
  const ms = pacing.keyCreatedMs(k)
  check('a key dates itself (lstart text)', Math.abs(ms - sleeper[0].createdMs) < 2_000, `${ms} vs ${sleeper[0].createdMs}`)
  check('a reparented process keeps its key alive', pacing.trackKeys([k], r3.procs).isAlive === true)
}
console.log(`band: ${core.bandText({ load, average: null, machine: { cpu: s2.cpu, memPct: (100 * s2.memUsed) / s2.memTotal, at: Date.now() }, showIo: false, isRootKnown: !!root2 })}`)
process.exit(fails)
