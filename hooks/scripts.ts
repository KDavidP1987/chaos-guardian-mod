// 0.5 (F3a): heavy work inside a script the command runs. Pure: finding the script, where it is, and what in it
// would run a heavy command. Reading the file is register.tsx's (stat, read, stat again; cached).
import { commandWords, dropHeredocs, heavyPhrase, normExe, segments } from './pacing'
import type { Shell } from './pacing'

/** `pkg` (0.5.2): a package-manager script, read from the package.json at `path`; `name` is the script. */
export type ScriptKind = 'sh' | 'ps1' | 'js' | 'py' | 'pkg'
/** A script a command segment runs: its path as written and the directories it may be relative to. */
export type ScriptRun = { kind: ScriptKind; path: string; dirs: string[]; name?: string }

const PMS = new Set(['npm', 'pnpm', 'yarn', 'bun'])

/** 0.5.2: the package script a segment runs (`npm run db:mutants`, `pnpm e2e`), or null. */
export function pkgScriptName(seg: readonly string[]): string | null {
  const cw = commandWords([...seg])
  if (cw === null || !('words' in cw)) return null
  const [pm, run, name] = cw.words
  return pm !== undefined && PMS.has(pm) && run === 'run' && name !== undefined && !name.startsWith('-') ? name : null
}

/** 0.5.2: script names that are heavy by themselves, whatever they run (mutation tests, end-to-end, benchmarks). */
const HEAVY_SCRIPT_NAME = /(?:^|[:_.\-/])(mutants?|mutation|stryker|e2e|bench(?:mark)?s?)(?:[:_.\-/]|$)/i

/**
 * 0.5.2: what a package.json script would run. `phrase`: a heavy phrase in its text (its `pre` script, then itself,
 * following `npm run <other>` of the same file three levels), or a heavy name. `bodies`: no phrase found; the
 * texts the caller may read for script files. Null when the file or the script is not there.
 */
export function heavyInPackage(text: string, name: string, phrases: string[][]): { phrase: string } | { bodies: string[] } | null {
  let scripts: Record<string, unknown>
  try {
    const j = JSON.parse(text) as { scripts?: unknown }
    if (j === null || typeof j !== 'object' || j.scripts === null || typeof j.scripts !== 'object') return null
    scripts = j.scripts as Record<string, unknown>
  } catch {
    return null
  }
  const look = (n: string): string | null => {
    const v = scripts[n] ?? scripts[Object.keys(scripts).find(k => k.toLowerCase() === n.toLowerCase()) ?? '']
    return typeof v === 'string' ? v : null
  }
  if (look(name) === null) return null
  const bodies: string[] = []
  const seen = new Set<string>()
  const visit = (n: string, depth: number): string | null => {
    if (depth > 3 || seen.has(n.toLowerCase())) return null
    seen.add(n.toLowerCase())
    for (const s of [`pre${n}`, n]) {
      const body = look(s)
      if (body === null) continue
      const hit = heavyPhrase(body, 'bash', phrases)
      if (hit !== null) return hit
      for (const seg of segments(body, 'bash')) {
        const inner = pkgScriptName(seg)
        if (inner !== null) {
          const h = visit(inner, depth + 1)
          if (h !== null) return h
        }
      }
      bodies.push(body)
    }
    // The script's text names no heavy program it runs: a heavy name still counts (read after the text, so the
    // phrase names the real program when there is one).
    const m = HEAVY_SCRIPT_NAME.exec(n)
    return m ? `${m[1]!.toLowerCase()} (script name)` : null
  }
  const hit = visit(name, 0)
  return hit !== null ? { phrase: hit } : { bodies }
}

/** The most of a script that is read. */
export const SCRIPT_MAX_BYTES = 262_144

const isAssign = (w: string) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w)
const JS_EXT = /\.(c|m)?(j|t)s$|\.(mts|cts)$/i
const hasSep = (w: string) => w.includes('/') || w.includes('\\')

const NODE_FLAGS = new Set(['--trace-warnings', '--no-warnings', '--enable-source-maps', '--expose-gc', '--no-deprecation',
  '--trace-deprecation', '--preserve-symlinks', '--inspect', '--inspect-brk', '--watch'])
const NODE_VALUE = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '--env-file', '--title', '-C',
  '--conditions', '--input-type'])
const PY_FLAGS = new Set(['-u', '-B', '-O', '-OO', '-E', '-s', '-S', '-I', '-q', '-v', '-b'])
const PS_FLAGS = new Set(['-noprofile', '-nologo', '-noninteractive', '-noexit', '-sta', '-mta'])
const PS_VALUE = new Set(['-executionpolicy', '-workingdirectory', '-inputformat', '-outputformat'])

/**
 * The script one segment runs (its raw words, quotes removed), or null: `bash|sh|zsh <f>`, `./f.sh` or a path to
 * one, `node|bun|tsx <f>.js…`, `pwsh|powershell … -File <f>.ps1`, a path to a `.ps1`, `python|python3|py <f>.py`.
 * An interpreter option this does not know means it is not read as a script run (a miss, never a wrong file).
 */
export function scriptTarget(seg: readonly string[]): { kind: ScriptKind; path: string } | null {
  let i = 0
  while (i < seg.length && isAssign(seg[i]!)) i++
  if (i >= seg.length) return null
  const raw = seg[i]!
  const exe = normExe(raw)
  const rest = seg.slice(i + 1)
  if (exe === 'bash' || exe === 'sh' || exe === 'zsh') {
    let k = 0
    while (k < rest.length) {
      const w = rest[k]!
      if (w === '-o' || w === '+o') { k += 2; continue }
      if (w === '--login' || w === '--noprofile' || w === '--norc') { k++; continue }
      if (/^-[euxvli]+$/.test(w) && !w.includes('c')) { k++; continue }
      // -euo pipefail: the o takes the next word.
      if (/^-[euxvli]*o$/.test(w)) { k += 2; continue }
      break
    }
    const f = rest[k]
    return f === undefined || f.startsWith('-') || f.startsWith('+') ? null : { kind: 'sh', path: f }
  }
  if (exe === 'node' || exe === 'bun' || exe === 'tsx') {
    let k = 0
    if (exe === 'bun' && rest[0] === 'run' && JS_EXT.test(rest[1] ?? '')) k = 1
    while (k < rest.length && rest[k]!.startsWith('-')) {
      const w = rest[k]!
      if (w === '-e' || w === '-p' || w === '--eval' || w === '--print') return null
      if (w.startsWith('--') && w.includes('=')) { k++; continue }
      if (NODE_FLAGS.has(w)) { k++; continue }
      if (NODE_VALUE.has(w)) { k += 2; continue }
      return null
    }
    const f = rest[k]
    return f !== undefined && JS_EXT.test(f) ? { kind: 'js', path: f } : null
  }
  if (exe === 'python' || exe === 'python3' || exe === 'py') {
    let k = 0
    while (k < rest.length && rest[k]!.startsWith('-')) {
      const w = rest[k]!
      if (w === '-m' || w === '-c') return null
      if (PY_FLAGS.has(w) || (exe === 'py' && /^-\d+(\.\d+)?$/.test(w))) { k++; continue }
      if (w === '-W' || w === '-X') { k += 2; continue }
      return null
    }
    const f = rest[k]
    return f !== undefined && /\.py$/i.test(f) ? { kind: 'py', path: f } : null
  }
  if (exe === 'pwsh' || exe === 'powershell') {
    let k = 0
    while (k < rest.length) {
      const w = rest[k]!.toLowerCase()
      if (w === '-file' || w === '-f') {
        const f = rest[k + 1]
        return f !== undefined && /\.ps1$/i.test(f) ? { kind: 'ps1', path: f } : null
      }
      if (PS_FLAGS.has(w)) { k++; continue }
      if (PS_VALUE.has(w)) { k += 2; continue }
      return null
    }
    return null
  }
  if (/\.sh$/i.test(raw) && hasSep(raw)) return { kind: 'sh', path: raw }
  if (/\.ps1$/i.test(raw) && hasSep(raw)) return { kind: 'ps1', path: raw }
  return null
}

/** Top-level parts of a command with the separator before each (`''` for the first). Quotes respected. */
function parts(command: string): { text: string; sep: string }[] {
  const out: { text: string; sep: string }[] = []
  let cur = ''
  let sep = ''
  let q: string | null = null
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!
    if (q !== null) {
      cur += c
      if (c === q) q = null
      continue
    }
    if (c === "'" || c === '"') { q = c; cur += c; continue }
    const two = command.slice(i, i + 2)
    if (two === '&&' || two === '||') { out.push({ text: cur, sep }); sep = two; cur = ''; i++; continue }
    if (c === ';' || c === '\n' || c === '|' || (c === '&' && command[i - 1] !== '>' && command[i + 1] !== '>')) {
      out.push({ text: cur, sep }); sep = c === '\n' ? ';' : c; cur = ''; continue
    }
    cur += c
  }
  out.push({ text: cur, sep })
  return out.filter(p => p.text.trim() !== '' || p.sep !== '')
}

/** A literal directory change (`cd`, `pushd`, `Set-Location`): its directory, `~` expanded; null otherwise. */
function cdDir(words: readonly string[], home: string): string | null {
  const exe = (words[0] ?? '').toLowerCase()
  if (!['cd', 'pushd', 'set-location', 'sl', 'chdir'].includes(exe)) return null
  let k = 1
  if (/^-(literalpath|path)$/i.test(words[k] ?? '')) k++
  const d = words[k]
  if (d === undefined || words.length > k + 1 || /[$%`*?[]/.test(d) || d === '-') return null
  if (d === '~') return home
  return d.startsWith('~/') || d.startsWith('~\\') ? `${home}${d.slice(1)}` : d
}

/**
 * Every script a command runs at the top level, with the directories it may be relative to: `''` is the session's
 * directory. One literal `cd` in an earlier part is modelled: joined only by `&&`, that directory alone; by `&&` and
 * `;` (or newlines), that directory, then the session's; any `||`, `|` or `&` between them, the session's only.
 * Nested shells and substitutions are not followed for scripts.
 */
export function scriptRuns(command: string, shell: Shell, home: string): ScriptRun[] {
  const out: ScriptRun[] = []
  const ps = parts(command.slice(0, 20_000))
  let cd: { dir: string; at: number } | null = null
  for (let p = 0; p < ps.length; p++) {
    for (const seg of segments(ps[p]!.text, shell)) {
      const dir = cdDir(seg, home)
      if (dir !== null) { cd = { dir, at: p }; continue }
      const pkg = pkgScriptName(seg)
      const t = pkg !== null ? { kind: 'pkg' as const, path: 'package.json', name: pkg } : scriptTarget(seg)
      if (t === null) continue
      let dirs = ['']
      if (cd !== null) {
        // 0.5.2: a pipe after the cd's own list (`cd x && npm ci | tail -2; npm run y`) leaves the directory as
        // the cd set it, as `;` does; only a pipe right after the cd puts the cd itself in a subshell.
        const between = ps.slice(cd.at + 1, p + 1).map((x, k) => (k > 0 && x.sep === '|' ? ';' : x.sep))
        // Code r1 #6: `&&` only → the cd's directory; `&&`/`;` (newline) → it, then the session's; any `||`, `|`
        // or `&` → the cd is ignored (its directory cannot be, or is not known to be, where the script runs).
        dirs = between.every(s => s === '&&') ? [cd.dir]
          : between.every(s => s === '&&' || s === ';') ? [cd.dir, ''] : ['']
      }
      out.push({ ...t, dirs })
    }
  }
  return out
}

const isAbs = (p: string) => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\')
const join = (a: string, b: string) => `${a.replace(/[\\/]+$/, '')}/${b.replace(/^\.[\\/]/, '')}`

/** 0.5.2: on Windows, a Git Bash path (`/c/dev/x`) as the drive path the file system reads (`C:/dev/x`). */
export const msysToWin = (p: string, windows: boolean) =>
  windows ? p.replace(/^\/([A-Za-z])(?=\/|$)/, (_, d: string) => `${d.toUpperCase()}:`) : p

/** The absolute paths to try for a script, in order. */
export function scriptPaths(run: ScriptRun, sessionDir: string, home: string): string[] {
  const win = /^[A-Za-z]:[\\/]/.test(sessionDir)
  let p = msysToWin(run.path, win)
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) p = `${home}${p.slice(1)}`
  if (isAbs(p)) return [p]
  const out: string[] = []
  for (const raw of run.dirs) {
    const d = msysToWin(raw, win)
    const base = d === '' ? sessionDir : isAbs(d) ? d : join(sessionDir, d)
    const full = join(base, p)
    if (!out.includes(full)) out.push(full)
  }
  return out
}

// ── what in a script runs a heavy command ───────────────────────────────────────────────────────────────────────

/**
 * One pass over JS/TS or Python source (code r1 #5): `code` has comments blanked (and Python's triple-quoted
 * strings, which are documentation or data, emptied to `''`); `mask` is `code` with every string's contents blanked
 * too. Both keep the source's length and line breaks, so a match found in `mask` (never inside a string) is read
 * from `code` at the same index.
 */
function lex(src: string, lang: 'js' | 'py'): { code: string; mask: string } {
  const code: string[] = []
  const mask: string[] = []
  const blank = (s: string) => s.replace(/[^\n]/g, ' ')
  const push = (c: string, m: string) => { code.push(c); mask.push(m) }
  let i = 0
  while (i < src.length) {
    const c = src[i]!
    const n = src[i + 1]
    const lineComment = lang === 'js' ? c === '/' && n === '/' : c === '#'
    if (lineComment) {
      let j = i
      while (j < src.length && src[j] !== '\n') j++
      const b = blank(src.slice(i, j))
      push(b, b)
      i = j
      continue
    }
    if (lang === 'js' && c === '/' && n === '*') {
      const j = src.indexOf('*/', i + 2)
      const end = j < 0 ? src.length : j + 2
      const b = blank(src.slice(i, end))
      push(b, b)
      i = end
      continue
    }
    if (lang === 'py' && (src.startsWith("'''", i) || src.startsWith('"""', i))) {
      const q = src.slice(i, i + 3)
      const j = src.indexOf(q, i + 3)
      const end = j < 0 ? src.length : j + 3
      // Code r2 #1: in `code` a one-line triple-quoted string becomes an ordinary one of the same length
      // (`"""x"""` → `"  x  "`), so a command passed that way is read; in `mask` it is blanked, so a call
      // mentioned in a docstring is never matched. A multi-line one stays unreadable as a command.
      const body = src.slice(i + 3, j < 0 ? src.length : j)
      const q1 = q[0]!
      const readable = j >= 0 && !body.includes('\n') && !body.includes(q1)
      const b = `${q1}${blank(src.slice(i + 1, end - 1))}${end - i > 1 ? q1 : ''}`
      push(readable ? `${q1}  ${body}  ${q1}` : b, b)
      i = end
      continue
    }
    if (c === "'" || c === '"' || (lang === 'js' && c === '`')) {
      let j = i + 1
      while (j < src.length && src[j] !== c && (c === '`' || src[j] !== '\n')) { if (src[j] === '\\') j++; j++ }
      const end = Math.min(src.length, j + 1)
      const lit = src.slice(i, end)
      push(lit, `${c}${blank(lit.slice(1, -1))}${lit.length > 1 ? lit.slice(-1) : ''}`)
      i = end
      continue
    }
    push(c, c)
    i++
  }
  return { code: code.join(''), mask: mask.join('') }
}

/** Code r1 #7: at most this many calls are read per script, each over at most this many characters. */
const MAX_CALLS = 200
const MAX_ARGS_CHARS = 4_000

/** The text inside the parentheses that open at `open` (the index of `(`), strings respected; bounded. */
function callArgs(src: string, open: number): string {
  let depth = 0
  const stop = Math.min(src.length, open + MAX_ARGS_CHARS)
  for (let j = open; j < stop; j++) {
    const c = src[j]!
    if (c === "'" || c === '"' || c === '`') {
      let k = j + 1
      while (k < stop && src[k] !== c) { if (src[k] === '\\') k++; k++ }
      j = k
      continue
    }
    if (c === '(') depth++
    else if (c === ')' && --depth === 0) return src.slice(open + 1, j)
  }
  return src.slice(open + 1, stop)
}

/** 0.5.2: the text inside the `[` at `open` and its matching `]`, strings respected; bounded like callArgs. */
function bracketBody(src: string, open: number): string {
  let depth = 0
  const stop = Math.min(src.length, open + MAX_ARGS_CHARS)
  for (let j = open; j < stop; j++) {
    const c = src[j]!
    if (c === "'" || c === '"' || c === '`') {
      let k = j + 1
      while (k < stop && src[k] !== c) { if (src[k] === '\\') k++; k++ }
      j = k
      continue
    }
    if (c === '[') depth++
    else if (c === ']' && --depth === 0) return src.slice(open + 1, j)
  }
  return src.slice(open + 1, stop)
}

/** String literals in `text` (no template with `${`), in order. */
function literals(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`([^`]*)`/g)) {
    const v = m[1] ?? m[2] ?? m[3] ?? ''
    if (m[3] !== undefined && v.includes('${')) continue
    out.push(v)
  }
  return out
}

/** A call's command: its first string literal, then the literals of its first `[...]`, joined with spaces. */
function callCommand(args: string, py = false): string | null {
  // Code r3 #3: Python's constant prefixes (r, u, b, rb, br, any case); an f-string stays unread.
  const first = py
    ? args.match(/^\s*(?:[rRuUbB]|[rR][bB]|[bB][rR])?('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*")/)
    : args.match(/^\s*('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`[^`]*`)/)
  const lead = first ? literals(first[1]!)[0] : undefined
  const arr = args.match(/\[([^\]]*)\]/)
  const list = arr ? literals(arr[1]!) : []
  const words = [...(lead !== undefined ? [lead] : []), ...list]
  return words.length > 0 ? words.join(' ') : null
}

const JS_CALL = /(?:\b[A-Za-z_$][\w$]*\.)?\b(execaCommandSync|execaCommand|execaSync|execa|execFileSync|execFile|execSync|exec|spawnSync|spawn)\s*\(/g
const STEP_KEYS = ['cmd', 'command', 'run', 'script'] as const

function jsCandidates(src: string): string[] {
  const { code, mask } = lex(src, 'js')
  const out: string[] = []
  const calls: { at: number; args: string }[] = []
  for (const m of mask.matchAll(JS_CALL)) {
    if (calls.length >= MAX_CALLS) break
    const open = m.index! + m[0].length - 1
    const args = callArgs(code, open)
    calls.push({ at: m.index!, args })
    const c = callCommand(args)
    if (c !== null) out.push(c)
    // 0.5.2: `spawn(process.execPath, args)` with `const args = [path.join(ROOT, "node_modules/vitest/vitest.mjs"),
    // "run", …]` earlier in the file: an argument naming an array literal is read as that array (12-01 crash). Done
    // whenever the program is not a string literal: an options array (`stdio: ["ignore", "pipe"]`) is no command.
    if (!/^\s*['"`]/.test(args)) {
      for (const id of new Set(args.match(/(?<![\w$.])[A-Za-z_$][\w$]*(?![\w$])/g) ?? [])) {
        // Code r1 #4: the nearest binding before the call (a declaration or a plain reassignment), not the first.
        const esc = id.replace(/\$/g, '\\$')
        // Code r2 #2: only bindings whose block is still open at the call (no `}` between them closes it).
        const inScope = (from: number) => {
          let depth = 0
          for (let k = from; k < m.index!; k++) {
            if (mask[k] === '{') depth++
            else if (mask[k] === '}' && --depth < 0) return false
          }
          return true
        }
        const before = mask.slice(0, m.index!)
        // Code r3 #1: a parameter list naming it (`function b(args) {`, `(args) => {`) and a declaration with no
        // value (`let args;`) shadow an outer array: they count as bindings that are no array.
        const shadows = [
          ...[...before.matchAll(new RegExp(`\\(([^()]*)\\)\\s*(?:=>\\s*)?\\{`, 'g'))]
            // `if (…) {`, `while (…) {` and the like are conditions, not parameter lists (`catch (e) {` binds).
            .filter(x => !/\b(?:if|for|while|switch|with)\s*$/.test(before.slice(Math.max(0, x.index! - 12), x.index!)))
            .filter(x => new RegExp(`(?<![\\w$.])${esc}(?![\\w$])`).test(x[1]!)).map(x => ({ index: x.index!, isArray: false, text: '' })),
          ...[...before.matchAll(new RegExp(`\\b(?:let|var)\\s+${esc}(?![\\w$])(?!\\s*=)`, 'g'))].map(x => ({ index: x.index!, isArray: false, text: '' })),
          // Code r4 #1: an arrow's bare parameter, `args => {`.
          ...[...before.matchAll(new RegExp(`(?<![\\w$.])${esc}\\s*=>\\s*\\{`, 'g'))].map(x => ({ index: x.index!, isArray: false, text: '' })),
        ]
        const assigns = [...before.matchAll(new RegExp(`(?:\\b(?:const|let|var)\\s+|(?<![\\w$.]))${esc}\\s*=(?!=)\\s*(\\[)?`, 'g'))]
          .map(x => ({ index: x.index!, isArray: x[1] !== undefined, text: x[0] }))
        const all = [...assigns, ...shadows].filter(x => inScope(x.index)).sort((a, b) => a.index - b.index)
        const nearest = all[all.length - 1]
        // The nearest binding is no array literal: not read (a value built at run time is not seen).
        if (nearest === undefined || !nearest.isArray) continue
        const words = literals(bracketBody(code, nearest.index + nearest.text.length - 1))
        if (words.length > 0) out.push(words.join(' '))
      }
    }
  }
  // zx: a `$` right before a template literal (found in the mask, read from the code).
  for (const m of mask.matchAll(/\$`/g)) {
    const end = code.indexOf('`', m.index! + 2)
    const body = end < 0 ? '' : code.slice(m.index! + 2, end)
    if (body !== '' && !body.includes('${')) out.push(body)
  }
  // Step tables: values of a key some call reads.
  for (const k of STEP_KEYS) {
    const read = calls.some(c => {
      if (new RegExp(`\\.${k}\\b|\\[\\s*['"]${k}['"]\\s*\\]`).test(c.args)) return true
      // A destructured `{ K }` within 10 lines before a call that passes K itself.
      if (!new RegExp(`(^|[^\\w$.])${k}\\b`).test(c.args)) return false
      const before = code.slice(0, c.at).split('\n').slice(-10).join('\n')
      return new RegExp(`\\{[^{}]*\\b${k}\\b[^{}]*\\}\\s*(?:=|of\\b|in\\b|\\)|,)`).test(before)
    })
    if (!read) continue
    const re = new RegExp(`(?:\\b${k}|['"]${k}['"])\\s*:\\s*('(?:[^'\\\\\\n]|\\\\.)*'|"(?:[^"\\\\\\n]|\\\\.)*"|\`[^\`]*\`)`, 'g')
    // Only a key in code, not one inside a string.
    for (const m of code.matchAll(re)) if (mask[m.index!] === code[m.index!]) out.push(...literals(m[1]!))
  }
  return out
}

function pyCandidates(src: string): string[] {
  const { code, mask } = lex(src, 'py')
  const out: string[] = []
  let n = 0
  for (const m of mask.matchAll(/\b(?:subprocess\.(?:run|call|check_call|check_output|Popen)|os\.system)\s*\(/g)) {
    if (++n > MAX_CALLS) break
    const args = callArgs(code, m.index! + m[0].length - 1)
    const c = callCommand(args, true)
    if (c !== null) out.push(c)
  }
  return out
}

/**
 * Code r2 #2: here-docs (bash) and here-strings and block comments (PowerShell) taken out of the whole file before it
 * is cut into chunks, so a data body that crosses a chunk boundary is never read as commands. Nothing half-open is
 * left for the per-chunk pass: the `<<WORD` opener goes with its body and terminator.
 */
function dropDataWhole(text: string, kind: 'sh' | 'ps1'): string {
  if (kind === 'ps1') return text.replace(/@'[\s\S]*?\n'@/g, ' ').replace(/@"[\s\S]*?\n"@/g, ' ').replace(/<#[\s\S]*?#>/g, ' ')
  return dropHeredocs(text, true)
}

/** The heavy phrase a script's text would run, or null. */
export function heavyInScript(kind: ScriptKind, text: string, phrases: string[][]): string | null {
  if (kind === 'sh' || kind === 'ps1') {
    // heavyPhrase reads 20,000 characters: whole lines, in chunks that size.
    const shell: Shell = kind === 'sh' ? 'bash' : 'powershell'
    let chunk = ''
    for (const line of `${dropDataWhole(text, kind)}\n`.split('\n')) {
      if (chunk.length + line.length + 1 > 19_000 && chunk !== '') {
        const hit = heavyPhrase(chunk, shell, phrases)
        if (hit !== null) return hit
        chunk = ''
      }
      chunk += `${line.slice(0, 19_000)}\n`
    }
    return chunk === '' ? null : heavyPhrase(chunk, shell, phrases)
  }
  const cands = kind === 'js' ? jsCandidates(text) : pyCandidates(text)
  for (const c of cands) {
    const hit = heavyPhrase(c, 'bash', phrases)
    if (hit !== null) return hit
  }
  return null
}
