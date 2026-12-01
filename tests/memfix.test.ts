// 0.5.2: what let the 12-01 memory exhaustion through, one test per gap (commands as they ran, names neutral).
import { expect, test } from 'claude-code/testing'

import type { Claim } from '../types'
import { DEFAULT_HEAVY, HEADROOM_COMMIT_MARGIN, blameHolder, bypass, fairShare, heavyPhrase, nodeModulesBin, parseHeavyList } from '../hooks/pacing'
import type { Holder } from '../hooks/pacing'
import { heavyInPackage, heavyInScript, msysToWin, pkgScriptName, scriptPaths, scriptRuns } from '../hooks/scripts'
import { segments } from '../hooks/pacing'

const LIST = parseHeavyList(DEFAULT_HEAVY)
const heavy = (cmd: string, shell: 'bash' | 'powershell' = 'bash') => heavyPhrase(cmd, shell, LIST)

test('0.5.2 wrappers: timeout, cross-env and stdbuf run the rest; `command -v` only looks a name up', () => {
  expect(heavy('cd C:/dev/wt/apps/web && date -u +%T && timeout 900 npx next build > build.out 2>&1; echo "build exit $?"')).toBe('next build')
  expect(heavy('timeout -k 10 5m npx vitest run')).toBe('vitest')
  expect(heavy('timeout --signal=KILL 60 npm run build')).toBe('npm run build')
  expect(heavy('timeout 30 ls')).toBe(null)
  expect(heavy('cross-env NODE_ENV=test jest')).toBe('jest')
  expect(heavy('stdbuf -oL npx tsc --noEmit')).toBe('tsc')
  expect(heavy('command -v tsc')).toBe(null)
  expect(heavy('command -V eslint >/dev/null && echo ok')).toBe(null)
  expect(heavy('command tsc --noEmit')).toBe('tsc')
})

test('0.5.2 node_modules programs: a path to a package binary is that program', () => {
  expect(nodeModulesBin('node_modules/vitest/vitest.mjs')).toBe('vitest')
  expect(nodeModulesBin('C:\\w\\node_modules\\.bin\\vitest.cmd')).toBe('vitest')
  expect(nodeModulesBin('./node_modules/typescript/bin/tsc')).toBe('tsc')
  expect(nodeModulesBin('node_modules/@playwright/test/cli.js')).toBe('playwright')
  expect(nodeModulesBin('node_modules/next/dist/bin/next')).toBe('next')
  expect(nodeModulesBin('node_modules/jest/bin/jest.js')).toBe('jest')
  expect(nodeModulesBin('node_modules/some-lib/index.js')).toBe('some-lib')
  expect(nodeModulesBin('scripts/run.mjs')).toBe(null)
  expect(heavy('node node_modules/vitest/vitest.mjs run src/db')).toBe('vitest')
  expect(heavy('node --max-old-space-size=4096 ./node_modules/typescript/bin/tsc -p .')).toBe('tsc')
  expect(heavy('node -r dotenv/config node_modules/.bin/jest')).toBe('jest')
  expect(heavy('node node_modules/@playwright/test/cli.js test')).toBe('playwright test')
  expect(heavy('node scripts/report.mjs')).toBe(null)
})

test('0.5.2 node --test is heavy wherever the flag sits among node options', () => {
  expect(heavy('node --test')).toBe('node --test')
  expect(heavy('node --experimental-transform-types --test apps/web/components/a.test.ts')).toBe('node --test')
  expect(heavy('node --experimental-transform-types apps/web/components/a.test.ts')).toBe(null)
  expect(heavy('node --test --help')).toBe(null)
})

const PKG = JSON.stringify({
  scripts: {
    'db:mutants': 'node scripts/policy-mutants.mjs',
    'test:e2e': 'playwright test',
    'check': 'npm run lint:all',
    'lint:all': 'eslint .',
    'mutants:ui': 'node scripts/x.mjs',
    'bench': 'node b.js',
    'pretypes': 'tsc -p .',
    'types': 'echo done',
    'report': 'node scripts/report.mjs',
    'hello': 'echo hi',
  },
})

test('0.5.2 package scripts: `npm run <name>` reads the script, its pre-script, scripts it runs, and heavy names', () => {
  expect(pkgScriptName(segments('npm run db:mutants > out.log 2>&1', 'bash')[0]!)).toBe('db:mutants')
  expect(pkgScriptName(segments('pnpm check', 'bash')[0]!)).toBe('check')
  expect(pkgScriptName(segments('npm ci --silent', 'bash')[0]!)).toBe(null)
  expect(heavyInPackage(PKG, 'test:e2e', LIST)).toEqual({ phrase: 'playwright test' })
  // `npm run lint:all` is itself on the list (`npm run lint` and its `:` variants).
  expect(heavyInPackage(PKG, 'check', LIST)).toEqual({ phrase: 'npm run lint' })
  expect(heavyInPackage(JSON.stringify({ scripts: { check: 'npm run all', all: 'eslint .' } }), 'check', LIST)).toEqual({ phrase: 'eslint' })
  expect(heavyInPackage(PKG, 'types', LIST)).toEqual({ phrase: 'tsc' })
  expect(heavyInPackage(PKG, 'mutants:ui', LIST)).toEqual({ phrase: 'mutants (script name)' })
  expect(heavyInPackage(PKG, 'db:mutants', LIST)).toEqual({ phrase: 'mutants (script name)' })
  expect(heavyInPackage(PKG, 'bench', LIST)).toEqual({ phrase: 'bench (script name)' })
  expect(heavyInPackage(PKG, 'report', LIST)).toEqual({ bodies: ['node scripts/report.mjs'] })
  expect(heavyInPackage(PKG, 'hello', LIST)).toEqual({ bodies: ['echo hi'] })
  expect(heavyInPackage(PKG, 'missing', LIST)).toBe(null)
  expect(heavyInPackage('{not json', 'x', LIST)).toBe(null)
  // A loop of scripts ends.
  expect(heavyInPackage(JSON.stringify({ scripts: { a: 'npm run b', b: 'npm run a' } }), 'a', LIST)).toEqual({ bodies: ['npm run a', 'npm run b'] })
})

test('0.5.2 the 12-01 background command: npm run in a Git Bash cd is found, with the drive path', () => {
  const cmd = 'cd /c/dev/projects/app && npm ci --silent 2>&1 | tail -2; npx next typegen >/dev/null 2>&1; npm run db:mutants > docs/db-mutants.log 2>&1; echo "mutants exit $?"'
  expect(heavy(cmd)).toBe(null)
  const runs = scriptRuns(cmd, 'bash', 'C:/Users/u').filter(r => r.kind === 'pkg')
  expect(runs.map(r => r.name)).toEqual(['db:mutants'])
  expect(scriptPaths(runs[0]!, 'C:/dev/projects/other', 'C:/Users/u')).toEqual(['C:/dev/projects/app/package.json', 'C:/dev/projects/other/package.json'])
  expect(msysToWin('/c/dev/x', true)).toBe('C:/dev/x')
  expect(msysToWin('/c/dev/x', false)).toBe('/c/dev/x')
  expect(msysToWin('/usr/bin', true)).toBe('/usr/bin')
})

test('0.5.2 a runner that spawns vitest through an array variable is read', () => {
  const src = [
    'import { spawn } from "node:child_process";',
    'async function run(only1) {',
    '  const args = [path.join(ROOT, "node_modules/vitest/vitest.mjs"), "run", only1 ?? "src/db", "--reporter=json", `--outputFile=${reportFile}`, "--retry=0", ...excludes.flatMap((e) => ["--exclude", e])];',
    '  const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });',
    '}',
  ].join('\n')
  expect(heavyInScript('js', src, LIST)).toBe('vitest')
  // A named array that runs nothing heavy stays light; a variable that is no array is not read.
  expect(heavyInScript('js', 'const a = ["node", "x.js"]; spawn(process.execPath, a)', LIST)).toBe(null)
  expect(heavyInScript('js', 'const a = build(); spawn(process.execPath, a)', LIST)).toBe(null)
  // A literal command still wins: the variable is not looked up.
  expect(heavyInScript('js', 'const a = ["vitest"]; spawn("git", a)', LIST)).toBe(null)
})

const MIN = 60_000
const T0 = 1_800_000_000_000
const LIM = { headroomCpu: 60, maxWaitMs: 10 * MIN, commitLimit: 80, commitWarn: 90 }

test('0.5.2 spare CPU is not spare memory: a run past full slots needs commit headroom and a fair share left', () => {
  const head = LIM.commitLimit - HEADROOM_COMMIT_MARGIN
  expect(bypass(35, head - 1, null, T0, LIM)).toBe('headroom')
  expect(bypass(35, head, null, T0, LIM)).toBe(null)
  expect(bypass(35, 70, null, T0, LIM)).toBe(null)
  // An unknown commit never grants headroom.
  expect(bypass(35, null, null, T0, LIM)).toBe(null)
  expect(fairShare(2)).toBe(1)
  expect(fairShare(4)).toBe(2)
  expect(fairShare(5)).toBe(3)
  expect(bypass(35, 40, null, T0, LIM, { held: 1, fair: 2 })).toBe('headroom')
  expect(bypass(35, 40, null, T0, LIM, { held: 2, fair: 2 })).toBe(null)
  // The wait cap is not a share: it still runs (memory permitting).
  expect(bypass(95, 50, T0, T0 + 10 * MIN, LIM, { held: 9, fair: 2 })).toBe('cap')
})

const claim = (id: string, kind: Claim['kind'] = 'fg', agent: string | null = null): Claim =>
  ({ id, kind, phrase: 'x', agent, claimAt: T0, deadline: T0 + MIN } as unknown as Claim)
const holder = (sessionId: string, c: Claim, weight: number, mine = false): Holder => ({ sessionId, mine, project: sessionId, claim: c, weight })

test('0.5.2 a refusal names a slot-taking holder, not a long hold', () => {
  const push = holder('push-session', claim('p', 'bg'), 0)
  const run = holder('test-session', claim('r'), 1)
  expect(blameHolder([push, run], null)).toBe(run)
  expect(blameHolder([push], null)).toBe(push)
  const myWait = holder('me', claim('w', 'wait'), 0, true)
  expect(blameHolder([myWait, push], null)).toBe(push)
  expect(blameHolder([], null)).toBe(null)
})

import { isSpawnFailure, spawnFailureText, topUsers } from '../hooks/memguard'

test('0.5.2 a command that could not start: exit 66 or a no-memory status with nothing printed', () => {
  expect(isSpawnFailure('Exit code 66')).toBe(true)
  expect(isSpawnFailure('Exit code 66\n\n')).toBe(true)
  expect(isSpawnFailure('Exit code -1073741801')).toBe(true)
  expect(isSpawnFailure('Exit code 3221225794')).toBe(true)
  expect(isSpawnFailure('Exit code 66\nsysexits: cannot create output file')).toBe(false)
  expect(isSpawnFailure('Exit code 1')).toBe(false)
  expect(isSpawnFailure('')).toBe(false)
  const t = spawnFailureText('66', 93, 80, true)
  expect(t).toContain('93% committed (limit 80%)')
  expect(t).toContain('do not switch to PowerShell')
  expect(spawnFailureText('66', null, 80, false)).toContain('not available')
})

test('0.5.2 the warning names sized processes only, with their owning session', () => {
  const procs = [{ name: 'node.exe', mem: 9 }, { name: 'idle.exe', mem: 0 }, { name: 'claude.exe', mem: 3 }, { name: 'x.exe', mem: 5 }, { name: 'y.exe', mem: 1 }]
  const owner = (p: { name: string }) => (p.name === 'node.exe' ? 'Operational Modeling' : null)
  expect(topUsers(procs, 3, owner, p => `${p.name} ${p.mem}`)).toBe('node.exe 9 [Operational Modeling], x.exe 5, claude.exe 3')
  expect(topUsers([{ name: 'a', mem: 0 }], 3, () => null, p => p.name)).toBe('')
})

test('0.5.2 (Codex code r1 #2-#4): test-runner options with values, wrapper --help, the nearest array binding', () => {
  expect(heavy('node --test-reporter spec --test test/a.js')).toBe('node --test')
  expect(heavy('node --test-name-pattern "x y" --test-shard 1/2 --test')).toBe('node --test')
  expect(heavy('timeout --help npx next build')).toBe(null)
  expect(heavy('timeout --version npx vitest')).toBe(null)
  expect(heavy('cross-env --help jest')).toBe(null)
  expect(heavyInScript('js', 'const args = ["vitest"]; function f() { const args = ["x.js"]; spawn(process.execPath, args) }', LIST)).toBe(null)
  expect(heavyInScript('js', 'let args = ["x.js"]; args = ["vitest", "run"]; spawn(process.execPath, args)', LIST)).toBe('vitest')
  expect(heavyInScript('js', 'let args = ["vitest"]; args = build(); spawn(process.execPath, args)', LIST)).toBe(null)
  expect(heavyInScript('js', 'const args = ["vitest"]; if (args === null) {}; spawn(process.execPath, args)', LIST)).toBe('vitest')
})

test('0.5.2 (Codex code r2 #2): a binding in a block closed before the call is out of scope', () => {
  expect(heavyInScript('js', 'function a() { const args = ["vitest"] } function b() { spawn(process.execPath, args) }', LIST)).toBe(null)
  expect(heavyInScript('js', '{ const args = ["vitest"] } spawn(process.execPath, args)', LIST)).toBe(null)
  expect(heavyInScript('js', 'const args = ["vitest"]; function b() { if (x) { spawn(process.execPath, args) } }', LIST)).toBe('vitest')
  expect(heavyInScript('js', 'const args = ["vitest", "}"]; spawn(process.execPath, args)', LIST)).toBe('vitest')
})

test('0.5.2 (Codex code r3 #1): a parameter or a declaration with no value shadows an outer array', () => {
  expect(heavyInScript('js', 'const args = ["vitest"]; function b(args) { spawn(process.execPath, args) }', LIST)).toBe(null)
  expect(heavyInScript('js', 'const args = ["vitest"]; const b = (x, args) => { spawn(process.execPath, args) }', LIST)).toBe(null)
  expect(heavyInScript('js', 'const args = ["vitest"]; function b() { let args; spawn(process.execPath, args) }', LIST)).toBe(null)
  expect(heavyInScript('js', 'const args = ["vitest"]; function b(other) { spawn(process.execPath, args) }', LIST)).toBe('vitest')
  expect(heavyInScript('js', 'function b(args) { args = ["vitest"]; spawn(process.execPath, args) }', LIST)).toBe('vitest')
})

test('0.5.2: a condition naming the array is no parameter list', () => {
  expect(heavyInScript('js', 'const args = ["vitest"]; while (args.length > 9) { spawn(process.execPath, args) }', LIST)).toBe('vitest')
  expect(heavyInScript('js', 'const args = ["vitest"]; try {} catch (args) { spawn(process.execPath, args) }', LIST)).toBe(null)
})

test('0.5.2 (Codex code r4 #1): a bare arrow parameter shadows too', () => {
  expect(heavyInScript('js', 'const args = ["vitest"]; const b = args => { spawn(process.execPath, args) }', LIST)).toBe(null)
  expect(heavyInScript('js', 'const args = ["vitest"]; const b = x => { spawn(process.execPath, args) }', LIST)).toBe('vitest')
})
