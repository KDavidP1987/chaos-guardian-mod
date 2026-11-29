import { expect, test } from 'claude-code/testing'

import {
  capCommand, commitPct, filetimeMs, isCommitClear, isCommitHigh, isNodePhrase, keeperCommit, parseMemNowMac,
  parseMemNowWindows, warnStep,
} from '../hooks/memguard'

const GB = 1024n ** 3n
const s = (n: bigint) => n.toString()
/** Epoch ms → FILETIME ticks string. */
const ft = (ms: number) => s((BigInt(ms) + 11_644_473_600_000n) * 10_000n)
const T0 = 1_800_000_000_000

test('commit: the 11-29 reading (39.9 of 95.7 GB) is about 42 %', () => {
  const pct = commitPct(s((399n * GB) / 10n), s((957n * GB) / 10n))
  expect(pct !== null && pct > 41.6 && pct < 41.8).toBe(true)
})

test('commit: untrustworthy counters are no reading (R11)', () => {
  expect(commitPct('0', '0')).toBe(null)
  expect(commitPct('100', '0')).toBe(null)
  expect(commitPct(s(300n * GB), s(100n * GB))).toBe(null)
  expect(commitPct('12.5', '100')).toBe(null)
  expect(commitPct('-1', '100')).toBe(null)
  expect(commitPct(12, 100)).toBe(null)
  expect(commitPct(null, '100')).toBe(null)
  expect(commitPct(undefined, undefined)).toBe(null)
})

test('commit: over the limit but under twice it clamps to 100', () => {
  expect(commitPct(s(150n * GB), s(100n * GB))).toBe(100)
})

test('commit: FILETIME converts to epoch ms', () => {
  expect(filetimeMs(ft(T0))).toBe(T0)
  expect(filetimeMs('abc')).toBe(null)
})

test('commit: a keeper reading counts only when fresh by its own time', () => {
  const r = { t: ft(T0), cBytes: s(80n * GB), cLimit: s(100n * GB) }
  expect(keeperCommit(r, T0 + 30_000)).toBe(80)
  expect(keeperCommit(r, T0 + 61_000)).toBe(null)
  expect(keeperCommit({ ...r, t: ft(T0 + 120_000) }, T0)).toBe(null)
  expect(keeperCommit({ t: ft(T0) }, T0)).toBe(null)
  expect(keeperCommit({ t: ft(T0), cBytes: null, cLimit: null }, T0)).toBe(null)
  expect(keeperCommit(null, T0)).toBe(null)
})

test('commit: mem-now-windows line', () => {
  expect(parseMemNowWindows(JSON.stringify({ v: 1, cBytes: s(45n * GB), cLimit: s(90n * GB) }))).toBe(50)
  expect(parseMemNowWindows(JSON.stringify({ v: 2, cBytes: '1', cLimit: '2' }))).toBe(null)
  expect(parseMemNowWindows('not json')).toBe(null)
})

test('commit: macOS free share, and swap three quarters full lifts it to the gate', () => {
  expect(parseMemNowMac('free 63\nswap 100.00 2048.00\n', 80)).toBe(37)
  expect(parseMemNowMac('free 63\nswap 1800.00 2048.00\n', 80)).toBe(80)
  expect(parseMemNowMac('free 10\nswap 1800.00 2048.00\n', 80)).toBe(90)
  expect(parseMemNowMac('free 63\n', 80)).toBe(37)
  expect(parseMemNowMac('free 140\n', 80)).toBe(null)
  expect(parseMemNowMac('', 80)).toBe(null)
})

test('gate: refuses at the limit, not one below; no reading never refuses', () => {
  expect(isCommitHigh(80, 80)).toBe(true)
  expect(isCommitHigh(79.9, 80)).toBe(false)
  expect(isCommitHigh(null, 80)).toBe(false)
})

test('gate: a commit wait clears only five points under the limit', () => {
  expect(isCommitClear(76, 80)).toBe(false)
  expect(isCommitClear(74.9, 80)).toBe(true)
  expect(isCommitClear(null, 80)).toBe(true)
})

test('warning: once per episode, re-armed five points under', () => {
  let armed = true
  const seen: boolean[] = []
  for (const pct of [85, 91, 95, 88, 86, 84.9, 92, null, 93]) {
    const step = warnStep(armed, pct, 90)
    seen.push(step.warn)
    armed = step.armed
  }
  expect(seen).toEqual([false, true, false, false, false, false, true, false, false])
})

test('node cap: only Node phrases', () => {
  for (const p of ['vitest', 'jest', 'npm run test', 'npm test', 'pnpm build', 'yarn run lint', 'tsc', 'next build', 'playwright test']) {
    expect(isNodePhrase(p)).toBe(true)
  }
  for (const p of ['cargo test', 'go test', 'docker build', 'git push', 'codex exec', 'bun test', 'pytest', 'dotnet build']) {
    expect(isNodePhrase(p)).toBe(false)
  }
})

test('node cap: off, non-Node, or already capped leaves the command alone', () => {
  expect(capCommand('npx vitest run', 'bash', 'vitest', 0)).toBe(null)
  expect(capCommand('npx vitest run', 'bash', 'vitest', 512)).toBe(null)
  expect(capCommand('cargo test', 'bash', 'cargo test', 4096)).toBe(null)
  expect(capCommand('node --max-old-space-size=2048 x.js && vitest', 'bash', 'vitest', 4096)).toBe(null)
  expect(capCommand('NODE_OPTIONS=--max_old_space_size=2048 vitest', 'bash', 'vitest', 4096)).toBe(null)
})

test('node cap: Bash exports ahead of the whole chain and keeps an existing value', () => {
  const out = capCommand('npm run build && npx vitest run', 'bash', 'npm run build', 4096)!
  expect(out.endsWith('; npm run build && npx vitest run')).toBe(true)
  expect(out.includes('export NODE_OPTIONS="--max-old-space-size=4096${NODE_OPTIONS:+ $NODE_OPTIONS}"')).toBe(true)
  expect(out.includes('*max_old_space_size*')).toBe(true)
})

test('node cap: PowerShell sets it ahead of the command, which stays last (its exit status is the call\'s)', () => {
  const out = capCommand('npx vitest run', 'powershell', 'vitest', 6144)!
  expect(out.includes('("--max-old-space-size=6144 " + $env:NODE_OPTIONS).Trim()')).toBe(true)
  expect(out.includes("-notmatch 'max[-_]old[-_]space[-_]size'")).toBe(true)
  expect(out.endsWith('}; npx vitest run')).toBe(true)
  expect(out.includes('finally')).toBe(false)
})
