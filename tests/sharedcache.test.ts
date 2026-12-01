// 0.6.1 (G9): Playwright's shared browser cache: which commands change it, and the notes (warn only).
import { expect, test } from 'claude-code/testing'

import { cacheOpText, isMissingBrowser, missingBrowserText, playwrightCacheOp } from '../hooks/sharedcache'

const op = (cmd: string, shell: 'bash' | 'powershell' = 'bash') => playwrightCacheOp(cmd, shell)

test('0.6.1 G9: playwright install and uninstall, however started, change the shared cache', () => {
  expect(op('npx playwright install chromium')).toBe('install')
  expect(op('cd web && npx playwright install --with-deps')).toBe('install')
  expect(op('pnpm exec playwright install')).toBe('install')
  expect(op('npm exec -- playwright install webkit')).toBe('install')
  expect(op('node node_modules/@playwright/test/cli.js install')).toBe('install')
  expect(op('bash -c "npx playwright install"')).toBe('install')
  expect(op('npx playwright install', 'powershell')).toBe('install')
  expect(op('npx playwright uninstall')).toBe('uninstall')
  // A package version or tag is the same installer (Codex 0.6.1 r1 #5).
  expect(op('npx playwright@latest install chromium')).toBe('install')
  expect(op('npx playwright@1.49.0 install', 'powershell')).toBe('install')
  expect(op('yarn dlx playwright install')).toBe('install')
  expect(op('yarn playwright uninstall --all')).toBe('uninstall-all')
  // An uninstall anywhere in the line wins over an install.
  expect(op('npx playwright install && npx playwright uninstall')).toBe('uninstall')
})

test('0.6.1 G9: an install with PLAYWRIGHT_SKIP_BROWSER_GC set, or no Playwright command, is nothing', () => {
  expect(op('PLAYWRIGHT_SKIP_BROWSER_GC=1 npx playwright install')).toBe(null)
  expect(op('export PLAYWRIGHT_SKIP_BROWSER_GC=true; npx playwright install chromium')).toBe(null)
  expect(op('$env:PLAYWRIGHT_SKIP_BROWSER_GC=1; npx playwright install', 'powershell')).toBe(null)
  expect(op('PLAYWRIGHT_SKIP_BROWSER_GC=0 npx playwright install')).toBe('install')
  expect(op('PLAYWRIGHT_SKIP_BROWSER_GC= npx playwright install')).toBe('install')
  // Playwright's own reading: only exactly '0' and 'false' are false (Codex 0.6.1 r1 #1).
  expect(op('PLAYWRIGHT_SKIP_BROWSER_GC=FALSE npx playwright install')).toBe(null)
  expect(op('PLAYWRIGHT_SKIP_BROWSER_GC="1" npx playwright install')).toBe(null)
  // Order and scope (#2): a prefix of another command, a later set, or a later override do not count.
  expect(op('PLAYWRIGHT_SKIP_BROWSER_GC=1 echo safe; npx playwright install')).toBe('install')
  expect(op('npx playwright install; export PLAYWRIGHT_SKIP_BROWSER_GC=1')).toBe('install')
  expect(op('PLAYWRIGHT_SKIP_BROWSER_GC=1 PLAYWRIGHT_SKIP_BROWSER_GC=0 npx playwright install')).toBe('install')
  expect(op('export PLAYWRIGHT_SKIP_BROWSER_GC=1; unset PLAYWRIGHT_SKIP_BROWSER_GC; npx playwright install')).toBe('install')
  expect(op('PLAYWRIGHT_SKIP_BROWSER_GC=1; npx playwright install')).toBe('install')
  expect(op('$env:PLAYWRIGHT_SKIP_BROWSER_GC=1; $env:PLAYWRIGHT_SKIP_BROWSER_GC=0; npx playwright install', 'powershell')).toBe('install')
  expect(op('$env:PLAYWRIGHT_SKIP_BROWSER_GC = "1"; npx playwright install', 'powershell')).toBe(null)
  expect(op('$env:PLAYWRIGHT_SKIP_BROWSER_GC=1; Remove-Item Env:PLAYWRIGHT_SKIP_BROWSER_GC; npx playwright install', 'powershell')).toBe('install')
  // A plain PowerShell variable or a string sets no environment (#3).
  expect(op('$PLAYWRIGHT_SKIP_BROWSER_GC=1; npx playwright install', 'powershell')).toBe('install')
  expect(op('echo "PLAYWRIGHT_SKIP_BROWSER_GC=1"; npx playwright install')).toBe('install')
  // Computed values are not known (#4).
  expect(op('$env:PLAYWRIGHT_SKIP_BROWSER_GC=$null; npx playwright install', 'powershell')).toBe('install')
  expect(op('PLAYWRIGHT_SKIP_BROWSER_GC="$v" npx playwright install')).toBe('install')
  // A nested shell inherits the export or the launching command's prefix (Codex 0.6.1 r2 #1).
  expect(op('export PLAYWRIGHT_SKIP_BROWSER_GC=1; bash -c "npx playwright install"')).toBe(null)
  expect(op('PLAYWRIGHT_SKIP_BROWSER_GC=1 bash -c "npx playwright install"')).toBe(null)
  expect(op('bash -c "PLAYWRIGHT_SKIP_BROWSER_GC=0 npx playwright install"')).toBe('install')
  // An export that may not run, or runs in another shell, does not count (r2 #2).
  expect(op('false && export PLAYWRIGHT_SKIP_BROWSER_GC=1; npx playwright install')).toBe('install')
  expect(op('true || export PLAYWRIGHT_SKIP_BROWSER_GC=1; npx playwright install')).toBe('install')
  expect(op('export PLAYWRIGHT_SKIP_BROWSER_GC=1 | cat; npx playwright install')).toBe('install')
  expect(op('(export PLAYWRIGHT_SKIP_BROWSER_GC=1); npx playwright install')).toBe('install')
  expect(op('cd web; export PLAYWRIGHT_SKIP_BROWSER_GC=1; npx playwright install')).toBe('install')
  expect(op('export PLAYWRIGHT_SKIP_BROWSER_GC=1 && npx playwright install chromium')).toBe(null)
  // A prefix on the install itself counts whatever surrounds it.
  expect(op('cd web && PLAYWRIGHT_SKIP_BROWSER_GC=1 npx playwright install 2>&1 | tail -5')).toBe(null)
  // The variable does not stop an uninstall's cleanup.
  expect(op('PLAYWRIGHT_SKIP_BROWSER_GC=1 npx playwright uninstall')).toBe('uninstall')
  expect(op('npx playwright test --workers=2')).toBe(null)
  // Modes that only print (Codex 0.6.1 r3 #1).
  expect(op('npx playwright install --dry-run')).toBe(null)
  expect(op('npx playwright@latest install --list')).toBe(null)
  expect(op('npx playwright install --help')).toBe(null)
  expect(op('npx playwright uninstall -h')).toBe(null)
  expect(op('echo playwright install')).toBe(null)
  expect(op('npm install @playwright/test')).toBe(null)
  expect(op('')).toBe(null)
})

test('0.6.1 G9: the notes say what is deleted, how to avoid it, how to recover, and that nothing was changed', () => {
  const i = cacheOpText('install')
  expect(i).toContain('PLAYWRIGHT_SKIP_BROWSER_GC=1 npx playwright install')
  expect(i).toContain('$env:PLAYWRIGHT_SKIP_BROWSER_GC=1')
  expect(i).toContain('the command was not changed')
  expect(cacheOpText('uninstall')).toContain('No setting stops this')
  expect(cacheOpText('uninstall-all')).toContain('deletes every cached Playwright browser')
  expect(missingBrowserText).toContain('run `npx playwright install`')
})

test('0.6.1 G9: Playwright\'s missing-browser error is recognised; other failures are not', () => {
  expect(isMissingBrowser("Error: browserType.launch: Executable doesn't exist at C:\\Users\\me\\AppData\\Local\\ms-playwright\\chromium_headless_shell-1255\\chrome-win\\headless_shell.exe")).toBe(true)
  expect(isMissingBrowser("Executable doesn't exist at /Users/me/Library/Caches/ms-playwright/webkit-2336/pw_run.sh")).toBe(true)
  expect(isMissingBrowser("Executable doesn't exist at /usr/bin/foo")).toBe(false)
  expect(isMissingBrowser('1 failed: expected 2 to be 3')).toBe(false)
})
