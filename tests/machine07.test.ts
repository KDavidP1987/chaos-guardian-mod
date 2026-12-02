// 0.7: defaults that follow the computer (PLAN.md › 0.7 machine-relative defaults), one test per rule.
import { expect, test } from 'claude-code/testing'

import { defaultSlots } from '../hooks/pacing'
import { GIB, asProfile, autoSizesGB, idleMemBytes, processSizes, sizeSetting } from '../hooks/memguard'

const MIB = 1024 ** 2
const sizes = (w: unknown, c: unknown, ram: number | null) => {
  const r = processSizes(w, c, ram)
  return [r.warnBytes / GIB, r.capMB / 1024]
}

test('0.7 M1 profile: both values must be usable, else none', () => {
  expect(asProfile(24, 128 * GIB)).toEqual({ cores: 24, ramBytes: 128 * GIB })
  expect(asProfile(1, GIB)).toEqual({ cores: 1, ramBytes: GIB })
  for (const [c, m] of [[0, 64 * GIB], [-4, 64 * GIB], [24.5, 64 * GIB], [Number.NaN, 64 * GIB], ['24', 64 * GIB], [24, Number.NaN],
    [24, 0], [24, -1], [24, GIB - 1], [24, undefined], [undefined, 64 * GIB], [24, Number.POSITIVE_INFINITY], [24, '68719476736']] as const) {
    expect(asProfile(c, m)).toBe(null)
  }
})

test('0.7 M2 slots: cores and RAM, 1 to 8; only memory brings it to 1', () => {
  const rows: [number, number, number][] = [
    [4, 8, 1], [8, 16, 1], [8, 64, 2], [16, 32, 2], [24, 64, 3], [24, 127.7, 3], [64, 256, 8], [128, 256, 8], [256, 1024, 8],
    [0, 64, 2], [1, 16, 1], [1, 64, 2], [7, 32, 2], [8, 32, 2], [9, 32, 2], [12, 64, 2], [13, 64, 2], [20, 64, 3], [24, 23.9, 1],
    [24, 24, 2], [32, 36, 3], [16, 8, 1], [64, 16, 1], [24, 15.8, 1], [24, 31.8, 2], [24, 63.7, 3],
  ]
  for (const [cores, gib, want] of rows) expect(`${cores}/${gib}: ${defaultSlots(cores, gib * GIB)}`).toBe(`${cores}/${gib}: ${want}`)
})

test('0.7 M2 slots (code r1 #3): the full grid keeps the rules, and more cores or RAM never mean fewer slots', () => {
  const CORES = [0, 1, 4, 7, 8, 9, 12, 13, 16, 24, 64, 128, 256]
  const RAM = [8, 15.8, 16, 23.9, 24, 31.8, 32, 63.7, 64, 127.7, 128, 256, 1024]
  for (const c of CORES) {
    for (const g of RAM) {
      const n = defaultSlots(c, g * GIB)
      const id = `${c}/${g}`
      expect(`${id} in 1-8: ${n >= 1 && n <= 8}`).toBe(`${id} in 1-8: true`)
      expect(`${id} within RAM: ${n <= Math.max(1, Math.floor(g / 12))}`).toBe(`${id} within RAM: true`)
      expect(`${id} at least 2 from 24 GB: ${g < 24 || n >= 2}`).toBe(`${id} at least 2 from 24 GB: true`)
      expect(`${id} cores rule: ${n === Math.min(8, Math.max(1, Math.min(Math.max(2, Math.round(c / 8)), Math.floor(g / 12))))}`).toBe(`${id} cores rule: true`)
    }
  }
  for (const c of CORES) for (let i = 1; i < RAM.length; i++) expect(defaultSlots(c, RAM[i]! * GIB) >= defaultSlots(c, RAM[i - 1]! * GIB)).toBe(true)
  for (const g of RAM) for (let i = 1; i < CORES.length; i++) expect(defaultSlots(CORES[i]!, g * GIB) >= defaultSlots(CORES[i - 1]!, g * GIB)).toBe(true)
})

test('0.7 M2 slots: no RAM known keeps the 0.4 rule (cores only, 2 to 6)', () => {
  expect(defaultSlots(4)).toBe(2)
  expect(defaultSlots(24, null)).toBe(3)
  expect(defaultSlots(128, null)).toBe(6)
  expect(defaultSlots(24, Number.NaN)).toBe(3)
  expect(defaultSlots(24, 0)).toBe(3)
  expect(defaultSlots(Number.NaN, 64 * GIB)).toBe(2)
})

test('0.7 M3 automatic sizes: 12.5 % and 25 % of RAM, at least 2 and 4 GiB, nearest whole GiB', () => {
  const rows: [number, number, number][] = [
    [8, 2, 4], [15.8, 2, 4], [16, 2, 4], [32, 4, 8], [63.7, 8, 16], [64, 8, 16], [127.7, 16, 32], [256, 32, 64], [8192, 1024, 1024],
  ]
  for (const [gib, w, c] of rows) expect(`${gib}: ${JSON.stringify(autoSizesGB(gib * GIB))}`).toBe(`${gib}: ${JSON.stringify({ warn: w, cap: c })}`)
  expect(autoSizesGB(null)).toEqual({ warn: 8, cap: 16 })
})

test('0.7 M3/M4 (code r2): over the full RAM grid, sizes and the idle flag keep their rules and never shrink with more RAM', () => {
  const RAM = [1, 2, 4, 8, 15.8, 16, 23.9, 24, 31.8, 32, 63.7, 64, 127.7, 128, 256, 512, 1024, 4096, 8192]
  let last = { warn: 0, cap: 0, idle: 0 }
  for (const g of RAM) {
    const a = autoSizesGB(g * GIB)
    const idle = idleMemBytes(-1, g * GIB).bytes / MIB
    const id = `${g} GB`
    expect(`${id} warn: ${a.warn === Math.min(1024, Math.max(2, Math.round(g * 0.125)))}`).toBe(`${id} warn: true`)
    expect(`${id} cap: ${a.cap === Math.min(1024, Math.max(4, Math.round(g * 0.25)))}`).toBe(`${id} cap: true`)
    expect(`${id} cap ≥ warn: ${a.cap >= a.warn}`).toBe(`${id} cap ≥ warn: true`)
    expect(`${id} idle: ${idle === Math.max(300, Math.round(g * 1024 * 0.005))}`).toBe(`${id} idle: true`)
    const s = processSizes(-1, -1, g * GIB)
    expect(`${id} resolved: ${s.warnBytes === a.warn * GIB && s.capMB === a.cap * 1024}`).toBe(`${id} resolved: true`)
    expect(`${id} monotonic: ${a.warn >= last.warn && a.cap >= last.cap && idle >= last.idle}`).toBe(`${id} monotonic: true`)
    last = { warn: a.warn, cap: a.cap, idle }
  }
})

test('0.7 M3 settings: −1/unset/garbage automatic, 0 off, a number fixed, cap never below the warning', () => {
  expect(sizes(-1, -1, 64 * GIB)).toEqual([8, 16])
  expect(sizes(-1, -1, 128 * GIB)).toEqual([16, 32])
  expect(sizes(undefined, null, 16 * GIB)).toEqual([2, 4])
  expect(sizes('x', '', 16 * GIB)).toEqual([2, 4])
  expect(sizes(-7, Number.NaN, 32 * GIB)).toEqual([4, 8])
  expect(sizes(12, -1, 32 * GIB)).toEqual([12, 12])
  expect(sizes(0, -1, 128 * GIB)).toEqual([0, 32])
  expect(sizes(-1, 0, 128 * GIB)).toEqual([16, 0])
  expect(sizes(undefined, 20, 128 * GIB)).toEqual([16, 20])
  expect(sizes(8, 16, 128 * GIB)).toEqual([8, 16])
  expect(sizes(-1, -1, null)).toEqual([8, 16])
  expect(sizes(0.2, 5000, null)).toEqual([1, 1024])
  const r = processSizes(-1, 9, 64 * GIB)
  expect([r.warnAuto, r.capAuto]).toEqual([true, false])
})

test('0.7 sizeSetting: auto, off, fixed (clamped)', () => {
  expect(sizeSetting(undefined, 1, 10)).toEqual({ kind: 'auto' })
  expect(sizeSetting(-1, 1, 10)).toEqual({ kind: 'auto' })
  expect(sizeSetting('nope', 1, 10)).toEqual({ kind: 'auto' })
  expect(sizeSetting(0, 1, 10)).toEqual({ kind: 'off' })
  expect(sizeSetting('0', 1, 10)).toEqual({ kind: 'off' })
  expect(sizeSetting(50, 1, 10)).toEqual({ kind: 'fixed', value: 10 })
  expect(sizeSetting(0.5, 1, 10)).toEqual({ kind: 'fixed', value: 1 })
})

test('0.7 M4 idle flag: max(300 MB, 0.5 % of RAM) automatic; 0 the 50 MB floor; a number fixed', () => {
  expect(idleMemBytes(undefined, null)).toEqual({ bytes: 300 * MIB, auto: true })
  expect(idleMemBytes(-1, 16 * GIB).bytes).toBe(300 * MIB)
  expect(idleMemBytes(-1, 128 * GIB).bytes).toBe(655 * MIB)
  expect(idleMemBytes(-1, 256 * GIB).bytes).toBe(1311 * MIB)
  expect(idleMemBytes(0, 128 * GIB)).toEqual({ bytes: 50 * MIB, auto: false })
  expect(idleMemBytes(1000, 128 * GIB)).toEqual({ bytes: 1000 * MIB, auto: false })
  expect(idleMemBytes(10, null).bytes).toBe(50 * MIB)
  expect(idleMemBytes(1e9, null).bytes).toBe(65_536 * MIB)
})
