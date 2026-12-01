// 0.6.1 (G9): Playwright's shared browser cache. Warn only (Kris 12-01): nothing is held or changed.
//
// `playwright install` ends by deleting every cached browser that no registered checkout uses
// (registry/index.ts `install` → `_validateInstallationCache`, unless PLAYWRIGHT_SKIP_BROWSER_GC is set). A checkout
// is registered in `ms-playwright/.links` only when it ran `playwright install` itself; a worktree that found the
// browsers already there is not, and loses them to another checkout's install (OpExHQ, 12-01). `uninstall` runs the
// same cleanup with no way to skip it, and `uninstall --all` first unregisters every checkout.
import { commandWords, segments } from './pacing'
import type { Shell } from './pacing'

export type CacheOp = 'install' | 'uninstall' | 'uninstall-all'

const VAR = 'PLAYWRIGHT_SKIP_BROWSER_GC'

/**
 * A value Playwright reads as true (getAsBooleanFromENV: set, and not exactly '0' or 'false', case-sensitive), known
 * from the text alone. Anything computed (`$v`, `$null`, `$(…)`, backticks) is not known, so it never stops a note.
 */
const literalTrue = (v: string) => v !== '' && v !== '0' && v !== 'false' && !/[$`(]/.test(v)

/** A bash `NAME=value` word for the variable: its value, else null. */
const bashAssign = (w: string) => (w.startsWith(`${VAR}=`) ? w.slice(VAR.length + 1) : null)

/** A bash command's own `NAME=v` prefixes for the variable: the last one's truth, or null when it has none. */
function prefixOf(raw: readonly string[]): boolean | null {
  let out: boolean | null = null
  for (const r of raw) {
    const v = bashAssign(r)
    if (v !== null) out = literalTrue(v)
    else if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(r)) break
  }
  return out
}

/**
 * The Playwright cache change a command makes, or null (Codex 0.6.1 r1 #1–#5). The segments are read in the order
 * they run, tracking what the shell exports: bash `export NAME=v` / `unset NAME`, PowerShell `$env:NAME = v` /
 * `Remove-Item Env:NAME` (a plain `NAME=v` or `$NAME = v` sets no child environment). An install is skipped only when
 * it runs with a literal true value: exported earlier, or (bash) a `NAME=v` prefix of that very command. `uninstall`
 * cleans up whatever the variable says. An uninstall anywhere wins over an install.
 */
export function playwrightCacheOp(command: string, shell: Shell, depth = 0, inherited: boolean | null = null): CacheOp | null {
  if (depth > 3 || typeof command !== 'string' || command.length === 0) return null
  // null: not set by this command (the user's own environment is not known); `inherited` from an outer `bash -c`.
  let exported: boolean | null = inherited
  // An earlier export counts only where it surely ran in this shell (Codex 0.6.1 r2 #2): it is the first part of a
  // line with no pipe, `||`, subshell, block or command substitution. Anything else keeps the note (warn rather than
  // miss). A clearing (`unset`, `Remove-Item Env:`) counts anywhere.
  const flat = !/[|(`{]/.test(command)
  let first = true
  let found: CacheOp | null = null
  for (const seg of segments(command.slice(0, 20_000), shell)) {
    const raw = seg as readonly string[]
    const sure = first && flat
    first = false
    // Environment changes made by this segment itself. A change to true counts only where it surely ran; a change to
    // false or unknown counts anywhere (it can only add a note).
    const set = (v: boolean) => { if (!v || sure) exported = v }
    if (shell === 'bash') {
      if (raw[0] === 'export') for (const w of raw.slice(1)) { const v = bashAssign(w); if (v !== null) set(literalTrue(v)) }
      if (raw[0] === 'unset' && raw.includes(VAR)) exported = false
    } else {
      const head = (raw[0] ?? '').toLowerCase()
      const name = `$env:${VAR.toLowerCase()}`
      if (head === name && raw[1] === '=') set(literalTrue(raw[2] ?? ''))
      else if (head.startsWith(`${name}=`)) set(literalTrue(raw[0]!.slice(name.length + 1)))
      if (/^(remove-item|ri|del|rm)$/.test(head) && raw.slice(1).some(w => w.toLowerCase() === `env:${VAR.toLowerCase()}`)) exported = false
    }
    const prefix = shell === 'bash' ? prefixOf(raw) : null
    const cw = commandWords(seg)
    if (cw === null) continue
    if ('inner' in cw) {
      // The nested shell inherits what this one exports, and this command's own prefix (r2 #1).
      const inner = playwrightCacheOp(cw.inner, cw.shell, depth + 1, prefix ?? exported)
      if (inner !== null && (found === null || inner !== 'install')) found = inner
      continue
    }
    let w = cw.words
    if (w[0] === 'yarn' && w[1] === 'run') w = w.slice(2)
    // `playwright@latest`, `playwright@1.49.0`: the same installer.
    const exe = (w[0] ?? '').replace(/@[^@/]*$/, '')
    if (exe !== 'playwright' && exe !== 'playwright-core') continue
    // Modes that only print change nothing (Codex 0.6.1 r3 #1).
    const opts = w.slice(2)
    if (opts.includes('--help') || opts.includes('-h')) continue
    if (w[1] === 'install' && (opts.includes('--dry-run') || opts.includes('--list'))) continue
    if (w[1] === 'install') {
      // This command's own prefix wins, else what was exported before it.
      if (!(prefix ?? exported ?? false)) found ??= 'install'
    } else if (w[1] === 'uninstall') found = w.slice(2).includes('--all') ? 'uninstall-all' : 'uninstall'
  }
  return found
}

/** The note for the session that runs it, before it runs. */
export function cacheOpText(op: CacheOp): string {
  const what = op === 'install'
    ? 'When it finishes, `playwright install` deletes every cached Playwright browser that no registered checkout uses (in ms-playwright). A checkout or worktree is registered only if it ran `playwright install` itself, so other worktrees or Claude sessions can lose the browsers they run with, and their next Playwright run fails with "Executable doesn\'t exist".'
    : op === 'uninstall-all'
      ? '`playwright uninstall --all` unregisters every checkout and deletes every cached Playwright browser, including those other worktrees or Claude sessions run with.'
      : '`playwright uninstall` deletes every cached Playwright browser that no other registered checkout uses, which can include browsers other worktrees or Claude sessions run with.'
  const fix = op === 'install'
    ? ' If other worktrees or sessions on this computer use Playwright, set PLAYWRIGHT_SKIP_BROWSER_GC=1 for it (`PLAYWRIGHT_SKIP_BROWSER_GC=1 npx playwright install …`; PowerShell: `$env:PLAYWRIGHT_SKIP_BROWSER_GC=1; npx playwright install …`) so nothing is deleted.'
    : ' No setting stops this; avoid it while other worktrees or sessions use Playwright unless the user wants it.'
  return `chaos-guardian: ${what}${fix} A checkout that lost its browsers gets them back by running \`npx playwright install\` in it (that also registers it). This is a note only; the command was not changed.`
}

/** Playwright's error for a browser missing from its cache. */
const MISSING_BROWSER = /Executable doesn't exist at [^\n]*ms-playwright/

export const isMissingBrowser = (text: string) => MISSING_BROWSER.test(text)

/** What Claude reads after a run failed for a browser missing from the cache. */
export const missingBrowserText =
  "chaos-guardian: Playwright's browser is missing from its shared cache (ms-playwright). That usually means another checkout or Claude session ran `playwright install` or `playwright uninstall`, whose cleanup deletes browsers no registered checkout uses; this checkout was not registered. Not a code failure: run `npx playwright install` (with the browsers the tests use) in this checkout, which restores them and registers it so the next cleanup keeps them, then rerun."
