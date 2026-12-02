// 0.7.1: feedback fixes from the 12-02 sessions (PLAN.md › 0.7.1), one test per rule.
import { expect, test } from 'claude-code/testing'

import { DEFAULT_HEAVY, clipWords, heavyPhrase, otherParts, parseHeavyList, segments } from '../hooks/pacing'

const LIST = parseHeavyList(DEFAULT_HEAVY)

test('0.7.1 segments: inside bash double quotes a backslash stays unless it escapes $ ` " \\ or a newline', () => {
  expect(segments('grep -E "^\\s+[-+]" f', 'bash')).toEqual([['grep', '-E', '^\\s+[-+]', 'f']])
  expect(segments('echo "a\\"b \\$x \\\\ \\`c"', 'bash')).toEqual([['echo', 'a"b $x \\ `c']])
  // Outside quotes a backslash escapes any character (bash), and PowerShell's backtick is unchanged.
  expect(segments('echo \\s\\ x', 'bash')).toEqual([['echo', 's x']])
  expect(segments('Write-Output "a`"b"', 'powershell')).toEqual([['Write-Output', 'a"b']])
})

test('0.7.1 (user report 12-02): the parts a refusal lists keep their quoting', () => {
  expect(otherParts('cd x && npx vitest run | grep -E "^\\s+[-+]" f | head -60', 'bash', LIST)).toEqual(["grep -E '^\\s+[-+]' f", 'head -60'])
  expect(otherParts("npx vitest run; echo ok; git commit -m 'it'\\''s done'", 'bash', LIST)).toEqual(["git commit -m 'it'\\''s done'"])
  expect(otherParts("npx vitest run; Select-String -Pattern 'a b' -Path x.txt", 'powershell', LIST)).toEqual(["Select-String -Pattern 'a b' -Path x.txt"])
  expect(otherParts("npx vitest run; git commit -m \"it's\"", 'powershell', LIST)).toEqual(["git commit -m 'it''s'"])
  // Plain words stay plain; the 60-character cut stays.
  expect(otherParts('npx vitest run && git add a.ts', 'bash', LIST)).toEqual(['git add a.ts'])
  const long = otherParts(`npx vitest run && git commit -m "${'x'.repeat(80)}"`, 'bash', LIST)[0]!
  expect(long.length).toBe(60)
  expect(long.endsWith('…')).toBe(true)
})

test('0.7.1 (code r1 #1): a part cut at 60 characters keeps its quotes balanced', () => {
  const cases: [string, 'bash' | 'powershell'][] = [
    [`npx vitest run && git commit -m "fix: ${'a b '.repeat(30)}"`, 'bash'],
    [`npx vitest run && git commit -m "it's ${'x'.repeat(70)}"`, 'bash'],
    [`npx vitest run; git commit -m "it's ${'y '.repeat(40)}"`, 'powershell'],
    [`npx vitest run && echo ok && git tag -a v1 -m "${'z'.repeat(100)}" && git log -1 --format="%H %s"`, 'bash'],
  ]
  for (const [cmd, shell] of cases) {
    for (const part of otherParts(cmd, shell, LIST)) {
      expect(`${part.length <= 60}: ${part}`).toBe(`true: ${part}`)
      // Balanced: every quote opened is closed (bash '\'' and PowerShell '' count as pairs).
      const stripped = shell === 'bash' ? part.replace(/'\\''/g, '') : part.replace(/''/g, '')
      expect(`${(stripped.match(/'/g) ?? []).length % 2}: ${part}`).toBe(`0: ${part}`)
    }
  }
  // Code r2 #1: a cut between words never runs past the limit.
  for (let n = 1; n <= 14; n++) {
    const words = ['git', 'commit', '-m', 'x'.repeat(n), 'y'.repeat(30), 'z'.repeat(30)]
    expect(Array.from(clipWords(words, 'bash', 60)).length <= 60).toBe(true)
  }
  expect(clipWords(['a'.repeat(58), 'bbbb'], 'bash', 60)).toBe(`${'a'.repeat(58)} …`)
  // Code r2 #2: an emoji is never split.
  const emoji = clipWords(['echo', `${'x'.repeat(50)}😀😀😀😀😀😀😀😀😀😀`], 'bash', 60)
  expect(emoji.includes('\uFFFD') || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(emoji)).toBe(false)
  // Code r2 #3: PowerShell quotes `,` and `@`, and a quoted command word is called with `&`.
  expect(clipWords(['Write-Output', 'a,b', '@x'], 'powershell', 60)).toBe("Write-Output 'a,b' '@x'")
  expect(clipWords(['C:\\My Tools\\run.ps1', '-x'], 'powershell', 60)).toBe("& 'C:\\My Tools\\run.ps1' -x")
  expect(clipWords(['a,b'], 'bash', 60)).toBe('a,b')
  // A cut inside a quoted word ends `…'`.
  expect(otherParts(`npx vitest run && git commit -m "fix: ${'a b '.repeat(30)}"`, 'bash', LIST)[0]!.endsWith("…'")).toBe(true)
})

test('0.7.1: a backslash in a quoted argument changes no heavy phrase', () => {
  for (const [cmd, want] of [
    ['npx vitest run -t "a\\sb"', 'vitest'], ['grep "x\\y" f', null], ['npx tsc -p "a\\b"', 'tsc'], ['echo "npx vitest\\ run"', null],
    ['git push origin "main\\x"', 'git push'],
  ] as const) {
    expect(`${cmd} → ${heavyPhrase(cmd, 'bash', LIST)}`).toBe(`${cmd} → ${want}`)
  }
})
