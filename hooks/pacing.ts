// chaos-guardian pacing: pure rules (PLAN.md › 0.2.0 and its review dispositions). No engine calls here, so every
// rule is tested directly (tests/pacing.test.ts). Command lines are read here to find heavy commands and are never
// kept: a claim records only the matched phrase.
import type { Claim, HeavyFile, Proc } from '../types'

// ── what counts as heavy (P1, D6) ───────────────────────────────────────────────────────────────────────────────

export const DEFAULT_HEAVY = [
  // tests
  'vitest', 'jest', 'mocha', 'pytest', 'playwright test', 'npm test', 'npm run test', 'pnpm test', 'yarn test',
  'bun test', 'cargo test', 'go test', 'dotnet test', 'mvn test', 'gradle test', 'gradlew test', 'stryker', 'node --test',
  // builds and checks
  'npm run build', 'pnpm build', 'yarn build', 'next build', 'vite build', 'tsc', 'webpack', 'cargo build',
  'dotnet build', 'mvn package', 'gradle build', 'gradlew build', 'docker build', 'docker buildx build',
  'docker compose build', 'eslint', 'npm run lint',
  // others (0.6, G8: `codex exec` is light by default; it mostly waits on the network)
  'git push',
].join(', ')

export type Shell = 'bash' | 'powershell'

const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun'])
/** Package-manager built-ins that are not scripts (`pnpm install` is no script called install). */
const PM_BUILTINS = new Set(['install', 'i', 'ci', 'add', 'remove', 'rm', 'uninstall', 'update', 'up', 'upgrade', 'outdated', 'ls', 'list', 'why',
  'init', 'create', 'publish', 'pack', 'link', 'unlink', 'config', 'set', 'get', 'login', 'logout', 'whoami', 'info', 'view', 'audit', 'dedupe',
  'prune', 'store', 'cache', 'version', 'help', 'exec', 'dlx', 'x', 'start', 'stop', 'restart', 'outdated', 'fund', 'doctor', 'env', 'root', 'bin'])
/** Options that take a value, per program family, so the value is not read as the subcommand. */
const VALUE_OPTS: Record<string, Set<string>> = {
  pm: new Set(['--filter', '-F', '-C', '--dir', '--prefix', '--workspace', '-w', '--cwd', '--config', '--userconfig']),
  git: new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']),
  docker: new Set(['-H', '--host', '--context', '-c', '--config', '--log-level']),
  cargo: new Set(['-C', '--config', '-Z']),
}

/** 0.5.2: package binaries whose entry file has a generic name, by package. */
const PKG_BIN: Record<string, string> = { '@playwright/test': 'playwright', 'playwright': 'playwright', 'typescript': 'tsc' }
const GENERIC_ENTRY = new Set(['cli', 'index', 'main', 'bin', 'run', 'start'])

/**
 * 0.5.2: the program a path inside `node_modules` stands for: `node_modules/.bin/vitest(.cmd)` → `vitest`,
 * `node_modules/vitest/vitest.mjs` → `vitest`, `node_modules/typescript/bin/tsc` → `tsc`,
 * `node_modules/@playwright/test/cli.js` → `playwright`. Null for any other path.
 */
export function nodeModulesBin(word: string): string | null {
  const p = word.toLowerCase().replace(/\\/g, '/')
  const k = p.lastIndexOf('node_modules/')
  if (k < 0) return null
  const rest = p.slice(k + 'node_modules/'.length).split('/').filter(Boolean)
  if (rest.length < 2) return null
  if (rest[0] === '.bin') return rest[1]!.replace(/\.(exe|cmd|bat|ps1|sh|js|mjs|cjs)$/, '')
  const scoped = rest[0]!.startsWith('@')
  const pkg = scoped ? `${rest[0]}/${rest[1] ?? ''}` : rest[0]!
  if (scoped && rest.length < 3) return null
  const base = rest[rest.length - 1]!.replace(/\.(js|mjs|cjs|ts|mts|cts)$/, '')
  if (PKG_BIN[pkg] !== undefined && (GENERIC_ENTRY.has(base) || base === pkg)) return PKG_BIN[pkg]!
  if (GENERIC_ENTRY.has(base)) return scoped ? null : pkg
  return base
}

/** `C:\x\npm.cmd` → `npm`; `./gradlew` → `gradlew`; a `node_modules` binary path → its program (0.5.2). */
export function normExe(word: string): string {
  return nodeModulesBin(word) ?? word.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.(exe|cmd|bat|ps1|sh)$/, '')
}

type Segment = string[]

/** One here-doc operator on a line: its terminator word, whether `<<-` strips tabs, and where it is. */
export type HeredocOp = { word: string; tabs: boolean; start: number; end: number }

/**
 * Every here-doc operator (`<<WORD`, `<<-WORD`, `<<'WORD'`, `<<"WORD"`) on a bash line, outside quotes and
 * comments, in order (0.5 code r3 #1, #2). `<<<` here-strings and `$((1<<2))` are not operators.
 */
export function heredocOps(line: string): HeredocOp[] {
  const out: HeredocOp[] = []
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!
    if (c === '\\') { i++; continue }
    if (c === "'") { const j = line.indexOf("'", i + 1); if (j < 0) break; i = j; continue }
    if (c === '"') {
      let j = i + 1
      while (j < line.length && line[j] !== '"') { if (line[j] === '\\') j++; j++ }
      if (j >= line.length) break
      i = j
      continue
    }
    if (c === '#' && (i === 0 || /[\s;|&(]/.test(line[i - 1]!))) break
    // Code r4 #2: `((…))` and `$((…))` are arithmetic; a `<<` inside is a shift.
    if (c === '(' && line[i + 1] === '(') {
      let depth = 0
      let j = i
      for (; j < line.length; j++) {
        if (line[j] === '(') depth++
        else if (line[j] === ')' && --depth === 0) break
      }
      if (j >= line.length) break
      i = j
      continue
    }
    if (c === '<' && line[i + 1] === '<' && line[i + 2] !== '<' && line[i - 1] !== '<') {
      // Code r4 #3: `<<\EOF` too. Only a plain word is a delimiter (README › limits).
      // Code r5 #1: the word must end the token (`<<EOF-X` is another delimiter: not understood, not dropped).
      const m = line.slice(i).match(/^<<(-?)[ \t]*\\?(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2(?=$|[\s;|&<>()])/)
      if (m) {
        out.push({ word: m[3]!, tabs: m[1] === '-', start: i, end: i + m[0].length })
        i += m[0].length - 1
        continue
      }
      i++
    }
  }
  return out
}

/**
 * Bash lines with here-doc bodies and terminators dropped; every operator on an opener line is honoured, bodies in
 * order. `strip` also takes the operators off the opener line (so a later pass finds nothing half-open).
 */
export function dropHeredocs(text: string, strip = false): string {
  const out: string[] = []
  const pending: { word: string; tabs: boolean }[] = []
  for (const line of text.split('\n')) {
    if (pending.length > 0) {
      const end = pending[0]!
      // Code r4 #1: the terminator matches exactly (a CRLF's CR aside); `<<-` strips leading tabs only.
      const l = line.replace(/\r$/, '')
      if ((end.tabs ? l.replace(/^\t+/, '') : l) === end.word) pending.shift()
      continue
    }
    const ops = heredocOps(line)
    pending.push(...ops)
    if (!strip || ops.length === 0) { out.push(line); continue }
    let kept = ''
    let from = 0
    for (const o of ops) { kept += `${line.slice(from, o.start)} `; from = o.end }
    out.push(kept + line.slice(from))
  }
  return out.join('\n')
}

/** Drops here-doc bodies (bash) and here-strings / block comments (PowerShell): they are data, not commands. */
function dropData(text: string, shell: Shell): string {
  if (shell === 'powershell') {
    return text.replace(/@'[\s\S]*?\n'@/g, ' ').replace(/@"[\s\S]*?\n"@/g, ' ').replace(/<#[\s\S]*?#>/g, ' ')
  }
  return dropHeredocs(text)
}

/**
 * Splits a command into segments of words, the way the shell would run them: separators (`&&`, `||`, `;`, `|`,
 * `&`, newline, and the brackets of subshells, substitutions and script blocks) end a segment outside quotes;
 * quotes are removed; `#` comments are dropped; an escaped separator does not split.
 */
export function segments(command: string, shell: Shell): Segment[] {
  const text = dropData(command, shell)
  const esc = shell === 'bash' ? '\\' : '`'
  const out: Segment[] = []
  let seg: string[] = []
  let word = ''
  let hasWord = false
  const endWord = () => {
    if (hasWord) seg.push(word)
    word = ''
    hasWord = false
  }
  const endSeg = () => {
    endWord()
    if (seg.length > 0) out.push(seg)
    seg = []
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (c === esc && i + 1 < text.length) {
      const n = text[i + 1]!
      if (n !== '\n') {
        word += n
        hasWord = true
      }
      i++
      continue
    }
    if (c === "'") {
      const j = text.indexOf("'", i + 1)
      const stop = j < 0 ? text.length : j
      word += text.slice(i + 1, stop)
      hasWord = true
      i = stop
      continue
    }
    if (c === '"') {
      // Inside double quotes a substitution still runs: its text is inspected as a command of its own.
      let j = i + 1
      let body = ''
      while (j < text.length && text[j] !== '"') {
        if (text[j] === esc && j + 1 < text.length) {
          // 0.7.1: in bash double quotes a backslash escapes only $ ` " \ and a newline; before anything else it
          // stays (`"^\s+"` is `^\s+`). A PowerShell backtick escapes any character.
          const n = text[j + 1]!
          if (shell === 'bash' && !'$`"\\\n'.includes(n)) body += esc + n
          else if (n !== '\n') body += n
          j += 2
          continue
        }
        body += text[j]
        j++
      }
      for (const m of body.matchAll(/\$\(([^)]*)\)/g)) out.push(...segments(m[1] ?? '', shell))
      word += body
      hasWord = true
      i = j
      continue
    }
    if (c === '#' && !hasWord) {
      const j = text.indexOf('\n', i)
      i = j < 0 ? text.length : j - 1
      continue
    }
    if (c === '\n' || c === ';' || c === '|' || c === '&' || c === '(' || c === ')' || c === '{' || c === '}' || (shell === 'bash' && c === '`')) {
      // `$(` and `${`: the `$` belongs to the bracket, not a word.
      if ((c === '(' || c === '{') && word.endsWith('$')) {
        word = word.slice(0, -1)
        hasWord = word !== ''
      }
      // `2>&1` and `&>` are redirections, not separators.
      if (c === '&' && (text[i - 1] === '>' || text[i + 1] === '>')) {
        word += c
        hasWord = true
        continue
      }
      endSeg()
      continue
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      endWord()
      continue
    }
    word += c
    hasWord = true
  }
  endSeg()
  return out
}

const isAssign = (w: string) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w)
/** Wrappers that run the rest of the segment as the command. */
/** Claims one session keeps at most (its file holds up to 64): beyond this, requests are refused unrecorded. */
export const CLAIM_CAP = 16

// 0.5.2: `timeout 900 npx next build` (the 12-01 crash) and `cross-env`/`stdbuf` prefixes run the rest too.
const WRAPPERS = new Set(['env', 'time', 'nice', 'nohup', 'sudo', 'call', 'npx', 'bunx', 'pnpx', 'command', 'exec', 'timeout', 'cross-env', 'stdbuf'])
/** Node options whose next word is their value (0.5.2: `node -r x node_modules/vitest/vitest.mjs`). */
const NODE_VALUE_OPTS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '--env-file', '--title', '-C', '--conditions', '--input-type',
  // Code r1 #2: the test runner's own options with a value.
  '--test-reporter', '--test-reporter-destination', '--test-name-pattern', '--test-skip-pattern', '--test-shard', '--test-concurrency', '--test-timeout',
  '--test-coverage-include', '--test-coverage-exclude', '--test-isolation'])
/** Code r1 #3: options with which a wrapper prints and runs nothing. */
const INFO_ONLY = new Set(['--help', '--version'])
/** Wrapper options whose next word is their value, not the command. */
const WRAPPER_VALUE_OPTS: Record<string, Set<string>> = {
  env: new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']),
  time: new Set(['-o', '--output', '-f', '--format']),
  nice: new Set(['-n', '--adjustment']),
  sudo: new Set(['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt', '-C', '--close-from', '-D', '--chdir', '-r', '--role', '-t', '--type', '-U', '--other-user']),
  npx: new Set(['-p', '--package']),
  pnpx: new Set(['-p', '--package']),
  exec: new Set(['-a']),
  timeout: new Set(['-s', '--signal', '-k', '--kill-after']),
}

/**
 * The segment's words from the command position on, wrappers and prefixes removed, normalised for matching:
 * `npm`/`pnpm`/`yarn`/`bun` scripts become `<pm> run <script>`, `python -m X` becomes `X`, and the program name is
 * normalised (path and extension removed). A nested shell (`bash -c "..."`, `pwsh -Command ...`, `cmd /c ...`)
 * returns the inner text to inspect instead.
 */
export function commandWords(seg: Segment): { words: string[] } | { inner: string; shell: Shell } | null {
  let i = 0
  const w = seg
  for (let guard = 0; guard < 20 && i < w.length; guard++) {
    const raw = w[i]!
    const exe = normExe(raw)
    if (isAssign(raw)) {
      i++
      continue
    }
    // 0.5.2: `command -v tsc` / `command -V tsc` only looks the name up.
    if (exe === 'command' && /^-[vV]$/.test(w[i + 1] ?? '')) return null
    if (WRAPPERS.has(exe)) {
      i++
      // Their own options (`nice -n 5`, `npx -y`, `env -u CI`, `sudo -u bob`): skip flags, the value of an option
      // that takes one, and a number after any (code review r2 #3). `--opt=value` is one word.
      const vals = WRAPPER_VALUE_OPTS[exe] ?? new Set<string>()
      while (i < w.length && w[i]!.startsWith('-')) {
        const opt = w[i]!
        i++
        if (opt === '--') break
        // `timeout --help npx next build` prints help; nothing after it runs (Codex code r1 #3).
        if (INFO_ONLY.has(opt)) return null
        if (i < w.length && (vals.has(opt) || /^\d+$/.test(w[i]!))) i++
      }
      // `timeout [opts] DURATION cmd`: the duration is not the command.
      if (exe === 'timeout' && /^\d+(\.\d+)?[smhd]?$/i.test(w[i] ?? '')) i++
      continue
    }
    // 0.5.2: `node [opts] <path in node_modules> …` runs that package's program (`node node_modules/vitest/vitest.mjs
    // run`), and `node --test` is the built-in test runner, wherever the flag sits among node's own options.
    if (exe === 'node' || exe === 'bun') {
      let j = i + 1
      let isTest = false
      while (j < w.length && w[j]!.startsWith('-')) {
        if (w[j] === '--test') isTest = true
        j += NODE_VALUE_OPTS.has(w[j]!) ? 2 : 1
      }
      if (exe === 'node' && isTest) return { words: ['node', '--test', ...w.slice(i + 1).filter(x => x !== '--test')] }
      if (j < w.length && nodeModulesBin(w[j]!) !== null) {
        i = j
        continue
      }
      break
    }
    if ((exe === 'pnpm' || exe === 'yarn' || exe === 'npm' || exe === 'bun') && ['exec', 'dlx', 'x'].includes((w[i + 1] ?? '').toLowerCase())) {
      i += 2
      while (i < w.length && w[i]!.startsWith('-')) i++
      if (w[i] === '--') i++
      continue
    }
    if (exe === 'cmd' && /^\/[cks]$/i.test(w[i + 1] ?? '')) return { inner: w.slice(i + 2).join(' '), shell: 'bash' }
    if ((exe === 'bash' || exe === 'sh' || exe === 'zsh') && (w[i + 1] === '-c' || w[i + 1] === '-lc')) return { inner: w[i + 2] ?? '', shell: 'bash' }
    if (exe === 'powershell' || exe === 'pwsh') {
      let j = i + 1
      while (j < w.length && w[j]!.startsWith('-') && !/^-(c|command)$/i.test(w[j]!)) j++
      if (/^-(c|command)$/i.test(w[j] ?? '')) return { inner: w.slice(j + 1).join(' '), shell: 'powershell' }
      return { words: [exe, ...w.slice(i + 1)] }
    }
    if ((exe === 'python' || exe === 'python3' || exe === 'py') && w[i + 1] === '-m' && w[i + 2]) {
      return { words: [normExe(w[i + 2]!), ...w.slice(i + 3)] }
    }
    break
  }
  if (i >= w.length) return null
  const exe = normExe(w[i]!)
  const rest = w.slice(i + 1)
  const skipOpts = (family: string, words: string[]) => {
    const vals = VALUE_OPTS[family] ?? new Set<string>()
    const out: string[] = []
    for (let k = 0; k < words.length; k++) {
      const x = words[k]!
      if (out.length === 0 && x.startsWith('-')) {
        if (vals.has(x)) k++
        continue
      }
      out.push(x)
    }
    return out
  }
  if (PACKAGE_MANAGERS.has(exe)) {
    const r = skipOpts('pm', rest)
    const sub = (r[0] ?? '').toLowerCase()
    if (sub === 'run' || sub === 'run-script' || sub === 'rum' || sub === 'urn') {
      const after = skipOpts('pm', r.slice(1))
      return after[0] ? { words: [exe, 'run', after[0].toLowerCase(), ...after.slice(1)] } : null
    }
    if (sub === 'test' || sub === 't' || sub === 'tst') return { words: [exe, 'run', 'test', ...r.slice(1)] }
    // pnpm, yarn and bun run a script by its bare name; npm does not.
    if (exe !== 'npm' && sub && !PM_BUILTINS.has(sub)) return { words: [exe, 'run', sub, ...r.slice(1)] }
    return { words: [exe, ...r] }
  }
  if (exe === 'git' || exe === 'docker' || exe === 'cargo') return { words: [exe, ...skipOpts(exe, rest).map((x, k) => (k === 0 ? x.toLowerCase() : x))] }
  return { words: [exe, ...rest] }
}

/** The heavy list as phrases of normalised words (each phrase run through the same rules as a command). */
export function parseHeavyList(text: string): string[][] {
  const out: string[][] = []
  for (const item of text.split(',')) {
    const t = item.trim()
    if (!t) continue
    const segs = segments(t, 'bash')
    const cw = segs[0] ? commandWords(segs[0]) : null
    if (cw && 'words' in cw && cw.words.length > 0) out.push(cw.words.map(x => x.toLowerCase()))
  }
  return out
}

const ONLY_INFO = new Set(['--help', '-h', '--version', '-v', '-V', 'help', '--list', '--listtests', '--list-tests'])

/** Whether word `t` stands for phrase word `p`: equal, or (last word only) `test:unit`, `test-e2e`, `build/x`. */
const wordMatches = (t: string, p: string, isLast: boolean) =>
  t === p || (isLast && t.startsWith(p) && /[:\-/]/.test(t.charAt(p.length)))

function matchWords(words: string[], phrases: string[][]): string | null {
  const lower = words.map(x => x.toLowerCase())
  for (const p of phrases) {
    if (p.length > lower.length) continue
    if (!p.every((pw, k) => wordMatches(lower[k]!, pw, k === p.length - 1))) continue
    const after = words.slice(p.length)
    if (after.length === 1 && ONLY_INFO.has(after[0]!)) continue
    return p.join(' ')
  }
  return null
}

/** The heavy phrase a command runs, or null. Nested shells are followed three levels deep. */
export function heavyPhrase(command: string, shell: Shell, phrases: string[][], depth = 0): string | null {
  if (depth > 3 || typeof command !== 'string' || command.length === 0) return null
  for (const seg of segments(command.slice(0, 20_000), shell)) {
    const cw = commandWords(seg)
    if (cw === null) continue
    const hit = 'inner' in cw ? heavyPhrase(cw.inner, cw.shell, phrases, depth + 1) : matchWords(cw.words, phrases)
    if (hit !== null) return hit
  }
  return null
}

// ── one job that takes every core (0.5, F4) ─────────────────────────────────────────────────────────────────────

/** Options that already cap a runner's workers, exact names only (0.5 r2 #10). `v`: takes a value. */
const WORKER_OPTS: Record<'vitest' | 'jest' | 'playwright' | 'pytest', { long: string[]; flags: string[]; short: string[] }> = {
  vitest: {
    long: ['--maxWorkers', '--poolOptions.threads.maxThreads', '--poolOptions.forks.maxForks', '--poolOptions.threads.singleThread', '--poolOptions.forks.singleFork'],
    flags: ['--no-file-parallelism', '--poolOptions.threads.singleThread', '--poolOptions.forks.singleFork'], short: [],
  },
  jest: { long: ['--maxWorkers', '--max-workers'], flags: ['--runInBand', '-i'], short: ['-w'] },
  playwright: { long: ['--workers'], flags: [], short: ['-j'] },
  pytest: { long: [], flags: [], short: ['-n'] },
}

/** Whether `words` set a worker option of `runner`: `--x=v`, `--x v`, a flag, or `-w n`. */
export function hasWorkerOption(words: readonly string[], runner: keyof typeof WORKER_OPTS): boolean {
  const o = WORKER_OPTS[runner]
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!
    if (o.flags.includes(w)) return true
    const eq = w.indexOf('=')
    const name = eq > 0 ? w.slice(0, eq) : w
    if (o.long.includes(name) && (eq > 0 || i + 1 < words.length)) return true
    if (o.short.includes(w) && i + 1 < words.length) return true
  }
  return false
}

/** The value of pytest's `-n` (`auto` or a number), or null. */
function pytestN(words: readonly string[]): number | 'auto' | null {
  for (let i = 0; i < words.length; i++) {
    const v = words[i] === '-n' ? words[i + 1] : words[i]!.startsWith('-n') && words[i]!.length > 2 ? words[i]!.slice(2).replace(/^=/, '') : undefined
    if (v === undefined) continue
    if (v === 'auto' || v === 'logical') return 'auto'
    const n = Number(v)
    return Number.isInteger(n) && n > 0 ? n : null
  }
  return null
}

/**
 * 0.5 (F4): the one-line hint for a heavy test runner that sets no worker cap on a computer with 8+ logical
 * processors, worded for the runner; null when none applies. A hint only: the command is never rewritten.
 */
export function workerHint(command: string, shell: Shell, phrase: string, cores: number): string | null {
  if (!Number.isFinite(cores) || cores < 8) return null
  const k = Math.max(2, Math.round(cores / 4))
  const p = phrase.split(' ')
  let words: string[] | null = null
  const find = (text: string, sh: Shell, depth: number): void => {
    if (depth > 3 || words !== null) return
    for (const seg of segments(text.slice(0, 20_000), sh)) {
      const cw = commandWords(seg)
      if (cw === null) continue
      if ('inner' in cw) find(cw.inner, cw.shell, depth + 1)
      else if (matchWords(cw.words, [p]) !== null) words = cw.words.slice(p.length)
      if (words !== null) return
    }
  }
  find(command, shell, 0)
  if (words === null) return null
  const after = words as string[]
  const open = `chaos-guardian pacing: this computer has ${cores} logical processors shared by other Claude sessions; unless the user wants full speed,`
  if (phrase === 'vitest' || phrase === 'jest') {
    return hasWorkerOption(after, phrase) ? null : `${open} add \`--maxWorkers=${k}\` to ${phrase}.`
  }
  if (phrase === 'playwright test') return hasWorkerOption(after, 'playwright') ? null : `${open} add \`--workers=${k}\` to playwright test.`
  if (phrase === 'pytest') {
    const n = pytestN(after)
    return n === 'auto' || (typeof n === 'number' && n > k) ? `${open} use \`-n ${k}\` for pytest.` : null
  }
  if (/^(npm|pnpm|yarn|bun) run test/.test(phrase)) {
    const dd = after.indexOf('--')
    const passed = dd >= 0 ? after.slice(dd + 1) : []
    return hasWorkerOption(passed, 'vitest') || hasWorkerOption(passed, 'jest') ? null : `${open} if this script runs Vitest or Jest, pass \`-- --maxWorkers=${k}\`.`
  }
  return null
}

// ── small runs (0.6, G3) ────────────────────────────────────────────────────────────────────────────────────────

/** An explicit test file: `.test.` or `.spec.` before a JS/TS extension. */
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/i
const GLOB_CHARS = /[*?[\]{}]/
/** At most this many test files, or lint files, make a small run. */
export const SMALL_TEST_FILES = 5
export const SMALL_LINT_FILES = 20
/** Runner options whose value is the next word (so it is not read as a file). Unknown options count as flags. */
const RUNNER_VALUE_OPTS = new Set([
  '-t', '--testNamePattern', '--reporter', '--project', '--config', '-c', '--grep', '-g', '--grep-invert', '--pool',
  '--environment', '--testTimeout', '--timeout', '--outputFile', '--root', '-r', '--dir', '--mode', '--shard',
  '--retries', '--repeat-each', '--max-failures', '--rootDir', '--browser',
])
const LINT_VALUE_OPTS = new Set([
  '-c', '--config', '--max-warnings', '-f', '--format', '--rule', '--ext', '-o', '--output-file', '--cache-location',
  '--ignore-path', '--parser', '--parser-options', '--plugin', '--resolve-plugins-relative-to', '--env', '--global',
  '--rulesdir', '--ignore-pattern', '--stdin-filename', '--cache-strategy',
])
const ONE_WORKER_FLAGS = new Set(['--runInBand', '-i', '--no-file-parallelism', '--poolOptions.threads.singleThread', '--poolOptions.forks.singleFork'])
const WORKER_VALUE_OPTS = new Set(['--maxWorkers', '--max-workers', '--workers', '--poolOptions.threads.maxThreads', '--poolOptions.forks.maxForks', '-w', '-j'])

/**
 * The words without redirections, which the segmenter keeps: `2>&1`, `>out.txt`, `*>$null` go alone; a bare `>`,
 * `2>>` or `<` takes the next word (its target) with it.
 */
export function withoutRedirects(words: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!
    if (/^(\d|&|\*)?(>>?|<)$/.test(w)) {
      i++
      continue
    }
    if (/^(\d|&|\*)?(>>?|<)\S/.test(w)) continue
    out.push(w)
  }
  return out
}

/** A test runner's words (after its phrase) are small: 1–5 explicit test files and a worker cap of at most 2. */
function smallTestRun(after: readonly string[], phrase: string): boolean {
  let files = 0
  let workers: number | null = null
  let first = true
  for (let i = 0; i < after.length; i++) {
    const w = after[i]!
    if (w === '--') continue
    if (w.startsWith('-')) {
      const eq = w.indexOf('=')
      const name = eq > 0 ? w.slice(0, eq) : w
      // `-w` is jest's worker count but vitest's --watch; `-j` is playwright's only; `-i` is jest's run-in-band.
      const isShortFor = (short: string, runner: string) => name !== short || phrase === runner
      if (ONE_WORKER_FLAGS.has(name) && eq < 0 && isShortFor('-i', 'jest')) workers = 1
      else if (WORKER_VALUE_OPTS.has(name) && isShortFor('-w', 'jest') && isShortFor('-j', 'playwright test')) {
        const v = eq > 0 ? w.slice(eq + 1) : after[++i]
        const n = /^\d+$/.test(v ?? '') ? Number(v) : NaN
        workers = Number.isInteger(n) && n >= 1 ? n : Infinity
      } else if (RUNNER_VALUE_OPTS.has(name) && eq < 0) i++
      continue
    }
    // `vitest run a.test.ts`: the subcommand is not a file.
    if (first && phrase === 'vitest' && w === 'run') {
      first = false
      continue
    }
    first = false
    if (!TEST_FILE.test(w) || GLOB_CHARS.test(w)) return false
    files++
  }
  return files >= 1 && files <= SMALL_TEST_FILES && workers !== null && workers <= 2
}

const LINT_FILE = /[^\\/.]\.(?:[cm]?[jt]sx?|vue|svelte|astro|json|jsonc|md|mdx|ya?ml|html|css)$/i

/** eslint's words (after its phrase) are small: 1–20 explicit files with an extension, no `.`, directory or glob. */
function smallLint(after: readonly string[]): boolean {
  let files = 0
  for (let i = 0; i < after.length; i++) {
    const w = after[i]!
    if (w === '--') continue
    if (w.startsWith('-')) {
      if (LINT_VALUE_OPTS.has(w)) i++
      continue
    }
    // Only a source file name: a known extension after a real name (Codex r3 #6: `fixtures.d` may be a directory).
    if (GLOB_CHARS.test(w) || /[\\/]$/.test(w) || !LINT_FILE.test(w)) return false
    files++
  }
  return files >= 1 && files <= SMALL_LINT_FILES
}

/**
 * 0.6 (G3): a command whose every heavy part is small (one or a few named test files with ≤ 2 workers, or eslint on a
 * short file list). It then skips the slots and the CPU limit; only memory can hold it. False when nothing is heavy.
 */
export function smallRun(command: string, shell: Shell, phrases: string[][], depth = 0): boolean {
  if (depth > 3 || typeof command !== 'string' || command.length === 0) return false
  let heavyParts = 0
  for (const seg of segments(command.slice(0, 20_000), shell)) {
    const cw = commandWords(seg)
    if (cw === null) continue
    if ('inner' in cw) {
      if (heavyPhrase(cw.inner, cw.shell, phrases, depth + 1) === null) continue
      if (!smallRun(cw.inner, cw.shell, phrases, depth + 1)) return false
      heavyParts++
      continue
    }
    const p = matchWords(cw.words, phrases)
    if (p === null) continue
    const after = withoutRedirects(cw.words.slice(p.split(' ').length))
    const ok = p === 'vitest' || p === 'jest' || p === 'playwright test' ? smallTestRun(after, p) : p === 'eslint' ? smallLint(after) : false
    if (!ok) return false
    heavyParts++
  }
  return heavyParts > 0
}

/** 0.6 (G4): the parts of a command other than its heavy ones, as short texts (setup like `cd` and `echo` left out). */
export function otherParts(command: string, shell: Shell, phrases: string[][], max = 3): string[] {
  const out: string[] = []
  for (const seg of segments(command.slice(0, 20_000), shell)) {
    const cw = commandWords(seg)
    if (cw === null) continue
    const heavy = 'inner' in cw ? heavyPhrase(cw.inner, cw.shell, phrases, 1) !== null : matchWords(cw.words, phrases) !== null
    if (heavy || seg.length === 0 || /^(cd|pushd|popd|echo|printf|true|:|set|export|Set-Location|Write-Host|Write-Output)$/i.test(seg[0]!)) continue
    // 0.7.1 (user report 12-02): each word as it could be typed again, quoted when it needs it. Cut at 60 characters
    // between words, or inside the last word before its quote is closed, so quotes stay balanced (code r1 #1).
    out.push(clipWords(seg, shell, 60))
    if (out.length >= max) break
  }
  return out
}

/**
 * 0.7.1: a word in single quotes when it holds a space, a quote, a backslash or a character the shell treats
 * specially; plain words as they are. An inner single quote is `'\''` in bash and `''` in PowerShell.
 */
export function shellQuote(word: string, shell: Shell): string {
  // Code r2 #3: PowerShell also splits on `,` and reads `@` (arrays, splatting).
  const special = shell === 'bash' ? /[\s'"\\$`|&;<>(){}*?[\]#~!]/ : /[\s'"\\$`|&;<>(){}*?[\]#~!,@]/
  if (word !== '' && !special.test(word)) return word
  return shell === 'bash' ? `'${word.replace(/'/g, "'\\''")}'` : `'${word.replace(/'/g, "''")}'`
}

/**
 * 0.7.1: words joined and quoted, at most `max` characters (counted in code points). A cut word ends in `…` inside
 * its own quotes; a cut between words ends ` …`. In PowerShell a quoted command word gets `& ` so it still runs.
 */
export function clipWords(words: readonly string[], shell: Shell, max: number): string {
  const len = (s: string) => Array.from(s).length
  const quote = (w: string, i: number) => {
    const q = shellQuote(w, shell)
    return shell === 'powershell' && i === 0 && q !== w ? `& ${q}` : q
  }
  let text = ''
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!
    const q = quote(w, i)
    const sep = text === '' ? '' : ' '
    // Code r2 #1: a word that is not the last leaves room for ` …` after it.
    const limit = i === words.length - 1 ? max : max - 2
    if (len(text) + len(sep) + len(q) <= limit) {
      text += sep + q
      continue
    }
    const room = max - len(text) - len(sep)
    // The longest start of the word (code r2 #2: whole code points) that, with `…`, still fits once quoted.
    const cps = Array.from(w)
    let k = Math.min(cps.length, room)
    while (k > 0 && len(quote(`${cps.slice(0, k).join('')}…`, i)) > room) k--
    if (k > 0) return `${text}${sep}${quote(`${cps.slice(0, k).join('')}…`, i)}`
    return text === '' ? '…' : `${text} …`
  }
  return text
}

/** 0.6 (G4): what the refusal adds when the command had other parts, which did not run either. */
export function otherPartsText(parts: readonly string[]): string {
  return parts.length === 0 ? '' : ` Nothing in this command ran, including ${parts.map(p => `\`${p}\``).join(', ')}; run those on their own now.`
}

/** 0.6 (G4): a sub-agent's refusal: the free-slot notice reaches its parent, never the sub-agent. */
export const SUBAGENT_WAIT = 'You are a sub-agent: do not sleep, poll or loop until it can run. Finish what needs no heavy command, then return to your parent and say this step waits for a heavy slot; the parent session is told when it is free.'

// ── claims (P2, K1–K3, O2) ──────────────────────────────────────────────────────────────────────────────────────

export const TICK_MS = 30_000
export const UNREADABLE_LIVE_OWNER_MS = 15 * 60_000
export const UNKNOWN_CAP_MS = 4 * 60 * 60_000
export const WAIT_LAPSE_MS = 15 * 60_000
export const RESERVATION_MS = 30_000
export const ALLOW_MS = 10 * 60_000
/** A set that empties this soon after the conversion means attribution is unknown, not that the task ended. */
export const EARLY_EMPTY_MS = 90_000
export const FG_DEFAULT_TIMEOUT_MS = 120_000
export const FG_MAX_TIMEOUT_MS = 600_000
export const FG_SLACK_MS = 60_000 + 2 * TICK_MS
/** 0.3 (C13 W3): any offer of a free slot ends this long after it was made. */
export const OFFER_MS = 3 * 60_000
/** 0.3 (C13 R7): a waiting ticket whose session has been idle this long no longer blocks others' admission. */
export const IDLE_WAITER_MS = 2 * 60_000
/** 0.3 (C13 Q4): a claim converted this close to a Stop may be missing from its list; it is not released by it. */
export const STOP_MARGIN_MS = 2_000

/**
 * 0.4: `longHoldMs` — a fg/bg claim held this long still runs but no longer takes a slot (a 40-minute push gate
 * must not stop every other session). `headroomCpu` — under this CPU a heavy command starts even with the slots
 * full. `maxWaitMs` — a waiter refused for this long starts anyway (memory permitting). Optional: older callers and
 * tests keep 0.3 behaviour.
 */
export type PaceConfig = { heavySlots: number; pacingCpu: number; backgroundHoldMs: number; longHoldMs?: number; headroomCpu?: number; maxWaitMs?: number }

/** 0.4 defaults. */
export const LONG_HOLD_MS = 15 * 60_000
export const HEADROOM_CPU = 60
export const MAX_WAIT_MS = 10 * 60_000

/**
 * The default number of heavy slots for a computer.
 * - 0.7 (M2), RAM known: one per 8 logical processors (at least 2), but no more than one per 12 GiB of RAM, 1 to 8.
 *   Only memory can bring it to 1 (under 24 GiB).
 * - RAM not known: the 0.4 rule, one per 8 logical processors, 2 to 6.
 */
export function defaultSlots(cores: number, ramBytes: number | null = null): number {
  const c = Number.isFinite(cores) ? cores : 0
  if (ramBytes === null || !Number.isFinite(ramBytes) || ramBytes <= 0) return Math.min(6, Math.max(2, Math.round(c / 8)))
  const byCores = Math.max(2, Math.round(c / 8))
  const byRam = Math.floor(ramBytes / 1024 ** 3 / 12)
  return Math.min(8, Math.max(1, Math.min(byCores, byRam)))
}

/** Why a refused-by-slots command may run anyway (0.4): spare CPU, or it has waited long enough. */
export type Bypass = 'headroom' | 'cap' | null

/**
 * 0.4: whether a heavy command the slots would refuse may start. `headroom`: CPU known and under `headroomCpu`, and
 * commit under its pacing limit. `cap`: its wait ticket is `maxWaitMs` old; it then runs at any CPU, and memory
 * only stops it at the warning line (the point where a crash is near). Missing readings never grant headroom.
 */
export function bypass(
  cpu: number | null, commit: number | null, waitedSince: number | null, at: number,
  cfg: { headroomCpu: number; maxWaitMs: number; commitLimit: number; commitWarn: number },
  share?: { held: number; fair: number },
): Bypass {
  if (waitedSince !== null && at - waitedSince >= cfg.maxWaitMs && !(commit !== null && commit >= cfg.commitWarn)) return 'cap'
  // 0.5.2: spare CPU is not spare memory. A heavy run past full slots also needs memory headroom (a known commit
  // HEADROOM_COMMIT_MARGIN under the limit: one test run can grow by several GB after it starts), and a session
  // already holding its fair share of the slots gets no extra run on spare CPU (12-01: one session's sub-agents
  // and background runs took every core and the memory with it).
  if (share !== undefined && share.held >= share.fair) return null
  if (cpu !== null && cpu < cfg.headroomCpu && commit !== null && commit < cfg.commitLimit - HEADROOM_COMMIT_MARGIN) return 'headroom'
  return null
}

/** 0.5.2: points under the commit limit that a run past full slots needs. */
export const HEADROOM_COMMIT_MARGIN = 15

/** 0.5.2: the slots one session may hold before it gets no run past full slots: half of them, at least one. */
export const fairShare = (heavySlots: number) => Math.max(1, Math.ceil(heavySlots / 2))

/**
 * 0.5.2: the holder a refusal names. A long hold (weight 0) takes no slot, so it is never blamed while a slot-taking
 * holder exists (12-01: a 26-min push gate was named instead of the runs that held the slots). The caller's own
 * wait ticket is never named.
 */
export function blameHolder(hs: readonly Holder[], agent: string | null): Holder | null {
  const others = hs.filter(h => !(h.mine && h.claim?.agent === agent && h.claim.kind === 'wait'))
  return others.find(h => h.weight > 0) ?? others[0] ?? hs[0] ?? null
}

// ── offers that hold (0.5, B1, B2) ──────────────────────────────────────────────────────────────────────────────

/** Why a wait ticket waits (0.5): the limit that refused it last. */
export type WaitWhy = 'slot' | 'queue' | 'cpu' | 'mem'

/** A ticket's reason; a 0.4 ticket has none and reads as `slot`. */
export const whyOf = (c: Pick<Claim, 'why'>): WaitWhy => c.why ?? 'slot'

/** Points under a limit that a reading must be, for the limit that refused the waiter (memory's rule since 0.3). */
export const OFFER_HYSTERESIS = 5

/**
 * 0.5 (B1): whether a waiter may be offered the slot now: every limit admit would apply passes, and the one that
 * refused this waiter passes with OFFER_HYSTERESIS to spare. An unknown reading passes, as it does in admit.
 */
export function offerable(why: WaitWhy, cpu: number | null, commit: number | null, cfg: { pacingCpu: number; commitLimit: number }): boolean {
  if (cpu !== null && cpu >= cfg.pacingCpu - (why === 'cpu' ? OFFER_HYSTERESIS : 0)) return false
  if (commit !== null && commit >= cfg.commitLimit - (why === 'mem' ? OFFER_HYSTERESIS : 0)) return false
  return true
}

/** 0.5 (B2): the band row and toast word for an offer, by the reason the waiter waited. */
export const offerLabel = (why: WaitWhy) =>
  why === 'cpu' ? 'CPU back under the limit' : why === 'mem' ? 'memory back under the limit' : 'heavy slot free'

/**
 * 0.5 (B2): why it waited, for the text Claude reads when offered: "because …". `now` is the current reading of the
 * limit that refused it; `limit` that limit.
 */
export function waitedBecause(why: WaitWhy, whyPct: number | undefined, now: number | null, limit: number): string {
  const nowText = now === null ? '' : `; it is now ${Math.round(now)}%`
  if (why === 'cpu') return `because the computer's CPU was ${whyPct === undefined ? 'high' : `at ${whyPct}%`} (limit ${limit}%)${nowText}`
  if (why === 'mem') return `because the computer's memory was ${whyPct === undefined ? 'high' : `${whyPct}%`} committed (limit ${limit}%)${nowText}`
  return 'because the heavy slots were full'
}

/** Every phrase written to the shared folder is at most this long (asClaim rejects longer, 0.5 r1 #11). */
export const PHRASE_MAX = 80
export const clipPhrase = (p: string) => (p.length <= PHRASE_MAX ? p : `${p.slice(0, PHRASE_MAX - 1)}…`)

/** What a reader knows about one slot's heavy file. */
export type SeenFile = {
  slot: number
  /** The parsed file, or 'unreadable' (exists, but did not parse or validate). */
  file: HeavyFile | 'unreadable'
  mtimeMs: number
  /** The owning session's slot is live (heartbeat fresh, not ended). */
  isOwnerLive: boolean
  /** The owner's project name, for refusal texts. */
  project: string
  /** 0.3 (C13 K1): since when the owner's main loop has been idle; null while busy or not known (older records). */
  ownerIdleSince?: number | null
}

/** Process liveness from a fresh process table: 'alive' | 'dead', or 'unknown' with no fresh table. */
export type KeyCheck = (keys: readonly string[]) => 'alive' | 'dead' | 'unknown'

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isTime = (n: unknown, at: number): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= at + 60_000
const ID = /^[A-Za-z0-9_.:-]{1,80}$/
const TASK = /^[A-Za-z0-9_-]{1,64}$/
const KEY = /^\d+@[^@\s]+( [^@]+)*$/

function asClaim(v: unknown, at: number): Claim | null {
  if (!isObj(v)) return null
  const c = v as unknown as Claim
  if (typeof c.id !== 'string' || !ID.test(c.id) || typeof c.inc !== 'string' || !ID.test(c.inc)) return null
  if (c.agent !== null && (typeof c.agent !== 'string' || c.agent.length > 80)) return null
  if (typeof c.phrase !== 'string' || c.phrase.length > 80 || typeof c.project !== 'string' || c.project.length > 200) return null
  if (c.kind !== 'fg' && c.kind !== 'bg' && c.kind !== 'wait') return null
  if (!isTime(c.claimAt, at) || typeof c.deadline !== 'number' || !Number.isFinite(c.deadline)) return null
  if (c.taskId !== undefined && (typeof c.taskId !== 'string' || !TASK.test(c.taskId))) return null
  if (c.keys !== undefined && (!Array.isArray(c.keys) || c.keys.length > 400 || !c.keys.every(k => typeof k === 'string' && KEY.test(k)))) return null
  for (const f of ['seenAliveAt', 'unknownSince', 'convertedAt', 'notifiedAt', 'since'] as const) {
    const x = c[f]
    if (x !== undefined && x !== null && !isTime(x, at)) return null
  }
  if (c.allowed !== undefined && typeof c.allowed !== 'boolean') return null
  if (c.small !== undefined && typeof c.small !== 'boolean') return null
  if (c.endsWithAgent !== undefined && typeof c.endsWithAgent !== 'boolean') return null
  if (c.offerId !== undefined && (typeof c.offerId !== 'string' || !ID.test(c.offerId))) return null
  if (c.offer !== undefined && c.offer !== 'sending' && c.offer !== 'sent' && c.offer !== 'quiet') return null
  if (c.offerAt !== undefined && c.offerAt !== null && !isTime(c.offerAt, at)) return null
  if (c.why !== undefined && c.why !== 'slot' && c.why !== 'queue' && c.why !== 'cpu' && c.why !== 'mem') return null
  if (c.whyPct !== undefined && (typeof c.whyPct !== 'number' || !Number.isFinite(c.whyPct) || c.whyPct < 0 || c.whyPct > 100)) return null
  if (c.late !== undefined && typeof c.late !== 'boolean') return null
  if (c.taskKeys !== undefined && (!Array.isArray(c.taskKeys) || c.taskKeys.length > 400 || !c.taskKeys.every(k => typeof k === 'string' && KEY.test(k)))) return null
  return c
}

/** A heavy file another session wrote, or null when anything in it is off (then it counts as unreadable). */
export function asHeavyFile(value: unknown, at: number): HeavyFile | null {
  if (!isObj(value)) return null
  const f = value as unknown as HeavyFile
  if (f.v !== 1 || typeof f.sessionId !== 'string' || !f.sessionId || !Number.isInteger(f.gen) || f.gen < 1) return null
  if (!Array.isArray(f.claims) || f.claims.length > 64) return null
  const claims: Claim[] = []
  for (const c of f.claims) {
    const ok = asClaim(c, at)
    if (ok === null) return null
    claims.push(ok)
  }
  return { v: 1, sessionId: f.sessionId, gen: f.gen, claims }
}

/** Whether a fg/bg claim still holds a slot, as any reader sees it. `os` decides what an emptied set means. */
export function holds(c: Claim, isOwnerLive: boolean, at: number, cfg: PaceConfig, check: KeyCheck, os: 'windows' | 'macos'): boolean {
  if (c.kind === 'wait') return false
  if (c.kind === 'fg') {
    if (at <= c.deadline) return true
    // A live owner always removes or converts its claims: one past its deadline is of unknown liveness (O2). 0.3
    // (C13 Q3): it is not expired on time while the owner lives; evidence or the person releases it.
    return isOwnerLive
  }
  // Background. The owner keeps it current while it lives; it can still be wrong for a tick, so readers check too.
  // 0.3 (C13 Q3): a live owner's claim of unknown liveness holds until evidence (its Stop list, its agent's end, its
  // processes gone) or the person releases it; a time-out could let a long build overlap a new heavy command.
  if (isOwnerLive) return true
  const unknownHold = (since: number) => at <= since + Math.min(cfg.backgroundHoldMs, UNKNOWN_CAP_MS)
  if (c.unknownSince !== undefined && c.unknownSince !== null) return unknownHold(c.unknownSince)
  const keys = c.keys ?? []
  if (keys.length === 0) return unknownHold(c.convertedAt ?? c.claimAt)
  const state = check(keys)
  if (state === 'alive') return true
  // No fresh table: unknown, held from the last time it was seen alive (K2).
  if (state === 'unknown') return at <= (c.seenAliveAt ?? c.convertedAt ?? c.claimAt) + UNKNOWN_CAP_MS
  // Dead in a fresh table. On macOS an emptied set is never proof (reparenting, G3): when liveness was lost is not
  // known to a reader, so it is held as unknown from the last time it was seen alive, up to the cap.
  return os === 'macos' ? at <= (c.seenAliveAt ?? c.convertedAt ?? c.claimAt) + UNKNOWN_CAP_MS : false
}

/**
 * Which line a ticket is read for (0.3, C13 R7): `admission` decides whether a newcomer must queue, so a ticket whose
 * session has been idle for IDLE_WAITER_MS does not block it; `offer` decides whom the free slot is offered to and
 * who is woken, so it keeps idle tickets (waking them is the point).
 */
export type LineView = 'admission' | 'offer'

/** Whether a wait ticket still queues ahead of others (D5, E6; 0.3 C13 R7, W3). */
export function waits(c: Claim, isOwnerLive: boolean, at: number, view: LineView = 'admission', ownerIdleSince: number | null = null): boolean {
  if (c.kind !== 'wait' || !isOwnerLive) return false
  // An offer of the slot (0.3) reserves it for OFFER_MS from when it was made, whatever its state; then the ticket
  // is done and the next waiter is offered.
  if (c.offerAt !== undefined && c.offerAt !== null) return at - c.offerAt <= OFFER_MS
  if (c.notifiedAt !== undefined && c.notifiedAt !== null) return at - c.notifiedAt <= RESERVATION_MS
  if (at > c.deadline) return false
  return view === 'offer' || ownerIdleSince === null || at - ownerIdleSince <= IDLE_WAITER_MS
}

/** `long` (0.4): held past longHoldMs; still listed, weight 0, so it takes no slot. */
export type Holder = { sessionId: string; mine: boolean; project: string; claim: Claim | null; weight: number; long?: boolean }

/** 0.4: a running claim held at least longHoldMs (from when it started) no longer takes a slot. */
export const isLongHold = (c: Claim, at: number, cfg: PaceConfig) =>
  c.kind !== 'wait' && cfg.longHoldMs !== undefined && cfg.longHoldMs > 0 && at - c.claimAt >= cfg.longHoldMs

/** Every claim that holds a slot now; an unreadable file holds them all (L2). */
export function holders(files: SeenFile[], me: string, at: number, cfg: PaceConfig, check: KeyCheck, os: 'windows' | 'macos'): Holder[] {
  const out: Holder[] = []
  for (const s of files) {
    if (s.file === 'unreadable') {
      const window = s.isOwnerLive ? UNREADABLE_LIVE_OWNER_MS : UNKNOWN_CAP_MS
      if (at - s.mtimeMs <= window) out.push({ sessionId: '?', mine: false, project: s.project, claim: null, weight: cfg.heavySlots })
      continue
    }
    for (const c of s.file.claims) {
      if (!holds(c, s.isOwnerLive, at, cfg, check, os)) continue
      const long = isLongHold(c, at, cfg)
      // 0.6 (G3): a small run never fills a slot; smallCount bounds how many run at once.
      out.push({ sessionId: s.file.sessionId, mine: s.file.sessionId === me, project: s.project, claim: c, weight: long || c.small === true ? 0 : 1, ...(long ? { long } : {}) })
    }
  }
  return out
}

/** 0.6 (G3): small runs holding now, across every session (wait tickets never count). */
export const smallCount = (hs: readonly Holder[]) => hs.filter(h => h.claim !== null && h.claim.small === true && h.claim.kind !== 'wait').length

/** Live wait tickets of other sessions, and of other agents of this one, oldest first, for one view of the line. */
export function waiters(files: SeenFile[], at: number, view: LineView = 'admission'): { sessionId: string; project: string; claim: Claim }[] {
  const out: { sessionId: string; project: string; claim: Claim }[] = []
  for (const s of files) {
    if (s.file === 'unreadable') continue
    for (const c of s.file.claims) if (waits(c, s.isOwnerLive, at, view, s.ownerIdleSince ?? null)) out.push({ sessionId: s.file.sessionId, project: s.project, claim: c })
  }
  // 0.6 (G7): a waiting git push goes first (a pre-push gate holds a whole lane), then the oldest.
  return out.sort((a, b) => isPush(b.claim.phrase) - isPush(a.claim.phrase) || (a.claim.since ?? a.claim.claimAt) - (b.claim.since ?? b.claim.claimAt) || a.sessionId.localeCompare(b.sessionId) || a.claim.id.localeCompare(b.claim.id))
}

/** 0.6 (G7): 1 for the phrase that goes first in the line. */
export const isPush = (phrase: string) => (phrase === 'git push' ? 1 : 0)

/** The order in which claims hold the slots: claimAt, then sessionId, then id (P2 step 4). */
export function rankOf(hs: Holder[], sessionId: string, id: string): number {
  // Long holds (0.4) take no slot, so they rank no one out; the caller's own claim is always ranked.
  const ranked = hs
    .filter(h => h.claim !== null && (h.weight > 0 || (h.sessionId === sessionId && h.claim.id === id)))
    .sort((a, b) => a.claim!.claimAt - b.claim!.claimAt || a.sessionId.localeCompare(b.sessionId) || a.claim!.id.localeCompare(b.claim!.id))
  const unreadable = hs.filter(h => h.claim === null).reduce((s, h) => s + h.weight, 0)
  const k = ranked.findIndex(h => h.sessionId === sessionId && h.claim!.id === id)
  return k < 0 ? Infinity : k + unreadable
}

export type Precheck = { ok: true } | { ok: false; why: 'slot' | 'queue'; holders: Holder[]; ahead: number }

/** Files only, before any claim is written: the slots are full, or an older waiter of someone else is in line. */
export function precheck(files: SeenFile[], me: string, agent: string | null, at: number, cfg: PaceConfig, check: KeyCheck, os: 'windows' | 'macos', phrase = ''): Precheck {
  const hs = holders(files, me, at, cfg, check, os)
  const used = hs.reduce((s, h) => s + h.weight, 0)
  if (used >= cfg.heavySlots) return { ok: false, why: 'slot', holders: hs, ahead: 0 }
  const queue = waiters(files, at)
  const mineAt = queue.findIndex(w => w.sessionId === me && w.claim.agent === agent)
  // 0.6 (G7): a push with no ticket yet stands behind the waiting pushes only.
  const pushTicketless = isPush(phrase) === 1 && (mineAt < 0 || isPush(queue[mineAt]!.claim.phrase) === 0)
  const ahead = pushTicketless ? queue.filter(w => isPush(w.claim.phrase) === 1).length : mineAt < 0 ? queue.length : mineAt
  // Free slots go to the oldest waiters first: only as many as are ahead of this caller can be taken by them.
  if (ahead > 0 && ahead >= cfg.heavySlots - used) return { ok: false, why: 'queue', holders: hs, ahead }
  return { ok: true }
}

// ── texts (P5, D8) ──────────────────────────────────────────────────────────────────────────────────────────────

export const minutesSince = (at: number, t: number) => Math.max(0, Math.round((at - t) / 60_000))

export function holderText(h: Holder, at: number): string {
  if (h.claim === null) return `a heavy command record of ${h.project || 'another session'} that cannot be read`
  const who = h.mine ? (h.claim.agent ? 'a sub-agent of this session' : 'this session') : `another Claude session (${h.project})`
  const how = h.claim.kind === 'bg' ? ' in the background' : ''
  return `${who} has run a heavy command (${h.claim.phrase})${how} for ${minutesSince(at, h.claim.claimAt)} min`
}

/**
 * 0.5 (F4, r3 #10): for /pace, the holder session's share of the computer at its last load, when that load is at
 * most 15 min old; '' otherwise. `load` is the holder's record's `load`.
 */
export function holderLoadText(load: { at: number; cpu: number | null } | null | undefined, at: number): string {
  if (!load || load.cpu === null || at - load.at > 15 * 60_000 || at < load.at - 60_000) return ''
  const mins = Math.max(0, Math.round((at - load.at) / 60_000))
  return ` · its session uses ${Math.round(load.cpu)}% of the computer (${mins < 1 ? 'just now' : `${mins} min ago`})`
}

/** 0.5 (F2): a retry of the same command by the same caller within this long is refused without a new check. */
export const RETRY_QUIET_MS = 2 * 60_000

export const DONT_POLL = 'Do not try it again for at least 2 minutes (a retry sooner is refused without a new check), and do not sleep or poll for it. Keep working on what needs no heavy command: plan or review the next step, read and edit code, write docs or tests, run one test file directly, prepare the commit. chaos-guardian adds a note here when you may run it. End your turn only when none of that is left, and tell the user you are waiting for the heavy slot.'

/** 0.3 (C13 K7): with resumeWhenFree on, an idle main loop is started again when the slot is offered to it. */
export const RESUMES = ' If you end your turn, this session is resumed automatically when the slot is free.'

/** The text after a refusal: never poll; with `resumes`, it also says the session will be woken (K7). */
export const dontPoll = (resumes: boolean) => DONT_POLL + (resumes ? RESUMES : '')

/** 0.6 (G3): the small form that goes through the slots and the CPU limit (only memory holds it). */
export const SMALL_FORM = 'One or a few named test files with at most 2 workers (for example `npx vitest run --maxWorkers=2 path/to/x.test.ts`), or eslint on up to 20 named files, runs even now.'

export function refusalText(phrase: string, reason: string, heavySlots: number, resumes = false, maxWaitMs?: number, smallGoes = false): string {
  const limit = heavySlots === 1 ? 'only 1 heavy command runs at a time on this computer' : `only ${heavySlots} heavy commands run at once on this computer`
  const cap = maxWaitMs !== undefined && maxWaitMs > 0 ? ` It waits at most ${Math.round(maxWaitMs / 60_000)} min, unless memory is near full; then it may run.` : ''
  const smaller = smallGoes ? ` ${SMALL_FORM}` : ' You can also run a smaller part (one test file) later.'
  return `chaos-guardian pacing: ${phrase} was not started. ${reason}, and ${limit}.${cap}${smaller} If it cannot wait, tell the user; they can type /pace allow to let your next heavy command through. ${dontPoll(resumes)}`
}

/** 0.4: the note Claude reads when a command ran past full slots, so it knows why it was let through. */
export function bypassNote(phrase: string, by: Exclude<Bypass, null>, cpu: number | null, waitedMs: number): string {
  return by === 'cap'
    ? `chaos-guardian pacing: ${phrase} runs although the heavy slots are full, because it has waited ${Math.round(waitedMs / 60_000)} min (the most a command waits). Keep it as small as the task allows.`
    : `chaos-guardian pacing: ${phrase} runs alongside other heavy commands because the computer has spare CPU (${cpu === null ? '?' : Math.round(cpu)}%).`
}

// ── background processes (D3, E3, G3, H2) ───────────────────────────────────────────────────────────────────────

const pidOfKey = (k: string) => Number(k.slice(0, k.indexOf('@')))

/**
 * A key's creation time in epoch ms, read from the key itself, so a process that has exited still dates its
 * children: Windows FILETIME ticks (≥ 15 digits), epoch ms (shorter digits), or macOS `lstart` text. 0: unknown.
 */
export function keyCreatedMs(k: string): number {
  const c = k.slice(k.indexOf('@') + 1)
  if (/^\d{15,}$/.test(c)) {
    const n = Number(c)
    return Math.round(n / 10_000 - 11_644_473_600_000)
  }
  if (/^\d+$/.test(c)) return Number(c)
  const t = c.trim().split(/\s+/)
  if (t.length === 5) return Date.parse(`${t[1]} ${t[2]} ${t[4]} ${t[3]}`) || 0
  return 0
}

/** The root's descendants created at or after `sinceMs` (a parent no younger than its child): a background task's. */
export function newDescendants(procs: Proc[], root: { pid: number; created: string }, sinceMs: number): string[] {
  const kids = new Map<number, Proc[]>()
  for (const p of procs) {
    const list = kids.get(p.ppid)
    if (list) list.push(p)
    else kids.set(p.ppid, [p])
  }
  const start = procs.find(p => p.pid === root.pid && p.created === root.created)
  if (!start) return []
  const out: string[] = []
  const queue = [start]
  const seen = new Set<number>([start.pid])
  while (queue.length > 0) {
    const p = queue.shift()!
    for (const c of kids.get(p.pid) ?? []) {
      if (seen.has(c.pid) || (p.createdMs > 0 && c.createdMs > 0 && c.createdMs < p.createdMs)) continue
      seen.add(c.pid)
      queue.push(c)
      if (c.createdMs >= sinceMs - 2_000) out.push(`${c.pid}@${c.created}`)
    }
  }
  return out
}

/**
 * The sticky set: recorded keys stay (so a grandchild of an exited shell is still found by its parent pid), and every
 * process whose parent is a recorded key, no older than it, joins. Returns the new set and whether any is alive.
 */
export function trackKeys(keys: readonly string[], procs: Proc[]): { keys: string[]; isAlive: boolean } {
  const alive = new Set(procs.map(p => `${p.pid}@${p.created}`))
  const set = new Set(keys)
  const createdOf = new Map<number, number>()
  for (const k of keys) {
    const p = procs.find(q => `${q.pid}@${q.created}` === k)
    createdOf.set(pidOfKey(k), p?.createdMs || keyCreatedMs(k))
  }
  let grew = true
  for (let guard = 0; grew && guard < 20 && set.size < 400; guard++) {
    grew = false
    for (const p of procs) {
      const k = `${p.pid}@${p.created}`
      if (set.has(k) || !createdOf.has(p.ppid)) continue
      const parentMs = createdOf.get(p.ppid)!
      if (parentMs > 0 && p.createdMs > 0 && p.createdMs < parentMs) continue
      set.add(k)
      createdOf.set(p.pid, p.createdMs)
      grew = true
    }
  }
  const out = [...set].slice(-400)
  return { keys: out, isAlive: out.some(k => alive.has(k)) }
}

/**
 * The owner's update of one background claim from a fresh process table: alive → seen now; emptied → released on
 * Windows after the first 90 s, unknown otherwise (H2). Returns the new claim, or null when it ends.
 */
export function updateBackground(c: Claim, procs: Proc[] | null, at: number, cfg: PaceConfig, os: 'windows' | 'macos'): Claim | null {
  if (c.kind !== 'bg') return c
  // The owner runs this, so the owner is live: unknown liveness is kept, never timed out (0.3, C13 Q3). Evidence
  // releases it: the processes seen and then gone (below), the Stop list, the agent's end, or /pace release.
  void cfg
  const unknown = (since: number): Claim => ({ ...c, unknownSince: since })
  // The check failed: liveness is unknown from now (a later check that sees it alive clears this).
  if (procs === null) return unknown(c.unknownSince ?? at)
  const keys = c.keys ?? []
  if (keys.length === 0) return unknown(c.unknownSince ?? c.convertedAt ?? at)
  const t = trackKeys(keys, procs)
  if (t.isAlive) return { ...c, keys: t.keys, seenAliveAt: at, unknownSince: null }
  if (c.unknownSince != null) return unknown(c.unknownSince)
  const isEarly = at - (c.convertedAt ?? c.claimAt) <= EARLY_EMPTY_MS
  if (os === 'windows' && !isEarly) return null
  return unknown(at)
}

// ── evidence a background claim is over (0.3, C13 Q4, V1) ───────────────────────────────────────────────────────

/** One entry of a Stop hook's `background_tasks` (the engine's BackgroundTaskSummary), as far as pacing reads it. */
export type StopTask = { id: string; type: string; status: string; command?: string }

const isRunning = (t: StopTask) => /^(running|pending)$/i.test(t.status)

/**
 * The background claims a main-loop Stop's `background_tasks` list proves over (Q4). The list is session-wide (S5),
 * so a claim whose task is not running in it has ended. A claim with no task id (an expired foreground call) ends when
 * no running shell's command contains its phrase. Claims converted within STOP_MARGIN_MS of the Stop may be newer
 * than the list and are kept. A missing list (an older engine) proves nothing.
 */
export function overByStopList(claims: readonly Claim[], tasks: readonly StopTask[] | undefined, stopAt: number): string[] {
  if (!Array.isArray(tasks)) return []
  const running = tasks.filter(isRunning)
  const ids = new Set(running.map(t => t.id))
  const out: string[] = []
  for (const c of claims) {
    if (c.kind !== 'bg' || (c.convertedAt ?? c.claimAt) > stopAt - STOP_MARGIN_MS) continue
    const isOver = c.taskId !== undefined
      ? !ids.has(c.taskId)
      : !running.some(t => t.type === 'shell' && typeof t.command === 'string' && t.command.includes(c.phrase))
    if (isOver) out.push(c.id)
  }
  return out
}

/** Background claims that end with their sub-agent (`endsWithAgent`) whose agent has ended (V1, W1). */
export function overByAgentEnd(claims: readonly Claim[], endedAgents: ReadonlySet<string>): string[] {
  return claims.filter(c => c.kind === 'bg' && c.endsWithAgent === true && c.agent !== null && endedAgents.has(c.agent)).map(c => c.id)
}

// ── light calls (0.5, F3b) ──────────────────────────────────────────────────────────────────────────────────────

/** A light Bash/PowerShell call of this session: running (no taskId), or moved to the background (taskId). */
export type LightCall = {
  id: string; at: number; agent: string | null; taskId?: string; endsWithAgent?: boolean; convertedAt?: number
  /** Code r1 #4: stands for the unknown work behind a late claim adopted after a reload; ends with that claim. */
  adopted?: boolean
}

/** A background light call is dropped this long after it moved to the background, whatever else is known. */
export const LIGHT_BG_MAX_MS = 4 * 60 * 60_000

/** Background light calls a task notification says finished. */
export const lightOverByNotice = (light: readonly LightCall[], finished: readonly string[]) =>
  light.filter(l => l.taskId !== undefined && finished.includes(l.taskId)).map(l => l.id)

/** Background light calls the main loop's Stop list no longer shows running (kept when moved within the margin). */
export function lightOverByStopList(light: readonly LightCall[], tasks: readonly StopTask[] | undefined, stopAt: number): string[] {
  if (!Array.isArray(tasks)) return []
  const ids = new Set(tasks.filter(isRunning).map(t => t.id))
  return light.filter(l => l.taskId !== undefined && (l.convertedAt ?? l.at) <= stopAt - STOP_MARGIN_MS && !ids.has(l.taskId)).map(l => l.id)
}

/** Background light calls that end with their sub-agent, whose sub-agent ended. */
export const lightOverByAgentEnd = (light: readonly LightCall[], endedAgents: ReadonlySet<string>) =>
  light.filter(l => l.taskId !== undefined && l.endsWithAgent === true && l.agent !== null && endedAgents.has(l.agent)).map(l => l.id)

/** Background light calls past LIGHT_BG_MAX_MS. */
export const lightExpired = (light: readonly LightCall[], at: number) =>
  light.filter(l => l.taskId !== undefined && at - (l.convertedAt ?? l.at) > LIGHT_BG_MAX_MS).map(l => l.id)

/** A claim no evidence can settle on its own: background, liveness unknown, no processes seen (K8). */
export const isGhost = (c: Claim) => c.kind === 'bg' && c.unknownSince != null && (c.keys ?? []).length === 0

/**
 * Whether the line looks stuck (K8): something holds the slot, every holder is a ghost, and every waiter's session is
 * idle. Reported by /pace with the way out; never acted on by itself.
 */
export function isStandstill(hs: readonly Holder[], line: readonly { claim: Claim }[], files: readonly SeenFile[], at: number): boolean {
  if (hs.length === 0 || line.length === 0 || !hs.every(h => h.claim !== null && isGhost(h.claim))) return false
  const idleOf = new Map(files.flatMap(s => (s.file === 'unreadable' ? [] : s.file.claims.map(c => [c.id, s.ownerIdleSince ?? null] as const))))
  return line.every(w => {
    const since = idleOf.get(w.claim.id) ?? null
    return since !== null && at - since > IDLE_WAITER_MS
  })
}

// ── task signals (D3, E4) ───────────────────────────────────────────────────────────────────────────────────────

/** Task ids a background-task notification reports as finished (completed, failed, killed, stopped). */
export function finishedTasks(text: string): string[] {
  const out: string[] = []
  const blocks = text.match(/<task-notification>[\s\S]*?<\/task-notification>/g) ?? [text]
  for (const b of blocks) {
    const id = b.match(/<task-id>\s*([A-Za-z0-9_-]{1,64})\s*<\/task-id>/)?.[1]
    const status = b.match(/<status>\s*([a-z_]+)\s*<\/status>/i)?.[1]?.toLowerCase()
    if (id && status && /^(completed|failed|killed|stopped|cancelled|canceled|error|exited)$/.test(status)) out.push(id)
  }
  return out
}

/** Whether a TaskOutput/GetTask result says the task is no longer running. */
export function isTaskOver(result: unknown, text: string | undefined): boolean {
  if (isObj(result)) {
    const s = String(result.status ?? (isObj(result.task) ? result.task.status : '') ?? '').toLowerCase()
    if (s) return s !== 'working' && s !== 'running' && s !== 'pending' && s !== 'in_progress'
  }
  const t = (text ?? '').toLowerCase()
  if (/<status>\s*(running|working|pending)/.test(t) || /\bstill running\b/.test(t)) return false
  return /<status>\s*(completed|failed|killed|stopped|exited)/.test(t) || /\b(exit code|exited with|has completed|was stopped|was killed)\b/.test(t)
}

// ── CPU now (P4, D7) ────────────────────────────────────────────────────────────────────────────────────────────

/** sampler/cpu-now-windows.ps1 → CPU %, or null. */
export function parseCpuNowWindows(text: string): number | null {
  try {
    const o = JSON.parse(text.trim()) as Record<string, unknown>
    if (o.v !== 1) return null
    const s = (x: unknown) => (typeof x === 'string' && /^\d{1,20}$/.test(x) ? x : null)
    const i0 = s(o.idle0), s0 = s(o.stamp0), i1 = s(o.idle1), s1 = s(o.stamp1)
    if (!i0 || !s0 || !i1 || !s1) return null
    const dI = Number(BigInt(i1) - BigInt(i0))
    const dS = Number(BigInt(s1) - BigInt(s0))
    if (!(dS > 0) || dI < 0) return null
    return Math.min(100, Math.max(0, 100 * (1 - dI / dS)))
  } catch {
    return null
  }
}

/** sampler/cpu-now-macos.sh → CPU %, or null. */
export function parseCpuNowMac(text: string): number | null {
  const m = text.match(/^cpuidle\s+(\d+(?:\.\d+)?)\s*$/m)
  if (!m) return null
  const idle = Number(m[1])
  return Number.isFinite(idle) && idle >= 0 && idle <= 100 ? 100 - idle : null
}
