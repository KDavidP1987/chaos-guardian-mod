import { expect, test } from 'claude-code/testing'

import { heavyPhrase, parseHeavyList, segments } from '../hooks/pacing'
import { heavyInScript, scriptPaths, scriptRuns, scriptTarget } from '../hooks/scripts'

const LIST = parseHeavyList('vitest, jest, pytest, playwright test, npm test, npm run test, pnpm test, tsc, npm run build, eslint, git push, cargo test')
const target = (cmd: string, shell: 'bash' | 'powershell' = 'bash') => scriptTarget(segments(cmd, shell)[0]!)

test('0.5 F3a script runs: interpreters, options, direct paths', () => {
  expect(target('bash push123.sh')).toEqual({ kind: 'sh', path: 'push123.sh' })
  expect(target('bash -e push.sh')).toEqual({ kind: 'sh', path: 'push.sh' })
  expect(target('bash -euo pipefail push.sh')).toEqual({ kind: 'sh', path: 'push.sh' })
  expect(target('bash -o pipefail -x push.sh')).toEqual({ kind: 'sh', path: 'push.sh' })
  expect(target('sh --noprofile ./x.sh')).toEqual({ kind: 'sh', path: './x.sh' })
  expect(target('bash -c "npm test"')).toBe(null)
  expect(target('bash -lc "npm test"')).toBe(null)
  expect(target('./scripts/push.sh')).toEqual({ kind: 'sh', path: './scripts/push.sh' })
  expect(target('push.sh')).toBe(null)
  expect(target('CI=1 node .orchestration/wip/rest-chain2.cjs')).toEqual({ kind: 'js', path: '.orchestration/wip/rest-chain2.cjs' })
  expect(target('node --trace-warnings build.js')).toEqual({ kind: 'js', path: 'build.js' })
  expect(target('node -r dotenv/config x.cjs')).toEqual({ kind: 'js', path: 'x.cjs' })
  expect(target('node --title value app.js')).toEqual({ kind: 'js', path: 'app.js' })
  expect(target('node --max-old-space-size=4096 app.mjs')).toEqual({ kind: 'js', path: 'app.mjs' })
  expect(target('node --frobnicate x app.js')).toBe(null)
  expect(target('node --experimental-vm-modules x app.js')).toBe(null)
  expect(target('node -e "require(1)"')).toBe(null)
  expect(target('node server')).toBe(null)
  expect(target('tsx scripts/build.ts')).toEqual({ kind: 'js', path: 'scripts/build.ts' })
  expect(target('bun run scripts/build.ts')).toEqual({ kind: 'js', path: 'scripts/build.ts' })
  expect(target('python -u task.py')).toEqual({ kind: 'py', path: 'task.py' })
  expect(target('py -3.12 -W ignore task.py')).toEqual({ kind: 'py', path: 'task.py' })
  expect(target('python -m pytest')).toBe(null)
  expect(target('python -c "print(1)"')).toBe(null)
  expect(target('pwsh -NoProfile -ExecutionPolicy Bypass -File x.ps1', 'powershell')).toEqual({ kind: 'ps1', path: 'x.ps1' })
  expect(target('powershell -file .\\x.ps1', 'powershell')).toEqual({ kind: 'ps1', path: '.\\x.ps1' })
  expect(target('pwsh -Weird -File x.ps1', 'powershell')).toBe(null)
  expect(target('.\\tools\\push.ps1', 'powershell')).toEqual({ kind: 'ps1', path: '.\\tools\\push.ps1' })
  expect(target('& .\\tools\\push.ps1', 'powershell')).toEqual({ kind: 'ps1', path: '.\\tools\\push.ps1' })
  expect(scriptRuns('& .\\tools\\push.ps1', 'powershell', '/h').map(r => r.path)).toEqual(['.\\tools\\push.ps1'])
})

test('0.5 F3a where the script is: one literal cd; && → only it; ; → it, then the session directory', () => {
  const H = '/home/me'
  expect(scriptRuns('bash push.sh', 'bash', H)).toEqual([{ kind: 'sh', path: 'push.sh', dirs: [''] }])
  expect(scriptRuns('cd app && bash push.sh', 'bash', H)[0]!.dirs).toEqual(['app'])
  expect(scriptRuns('cd app; bash push.sh', 'bash', H)[0]!.dirs).toEqual(['app', ''])
  expect(scriptRuns('cd app && echo hi; bash push.sh', 'bash', H)[0]!.dirs).toEqual(['app', ''])
  expect(scriptRuns('cd app\nbash push.sh', 'bash', H)[0]!.dirs).toEqual(['app', ''])
  // Code r1 #6: `||`, `|` and `&` never make the cd's directory a candidate.
  expect(scriptRuns('cd app || bash push.sh', 'bash', H)[0]!.dirs).toEqual([''])
  expect(scriptRuns('cd app | bash push.sh', 'bash', H)[0]!.dirs).toEqual([''])
  expect(scriptRuns('cd app & bash push.sh', 'bash', H)[0]!.dirs).toEqual([''])
  expect(scriptRuns('cd app; true || bash push.sh', 'bash', H)[0]!.dirs).toEqual([''])
  expect(scriptRuns('cd ~/w && ./x.sh', 'bash', H)[0]!.dirs).toEqual(['/home/me/w'])
  expect(scriptRuns('cd $DIR && ./x.sh', 'bash', H)[0]!.dirs).toEqual([''])
  expect(scriptRuns('cd "my app" && ./x.sh', 'bash', H)[0]!.dirs).toEqual(['my app'])
  expect(scriptRuns('Set-Location C:\\w; .\\x.ps1', 'powershell', H)[0]!.dirs).toEqual(['C:\\w', ''])
  const run = scriptRuns('cd app; bash ./push.sh', 'bash', H)[0]!
  expect(scriptPaths(run, '/w/proj', H)).toEqual(['/w/proj/app/push.sh', '/w/proj/push.sh'])
  expect(scriptPaths({ kind: 'sh', path: '/abs/x.sh', dirs: [''] }, '/w', H)).toEqual(['/abs/x.sh'])
  expect(scriptPaths({ kind: 'sh', path: 'x.sh', dirs: ['C:\\w'] }, 'C:\\proj', H)).toEqual(['C:\\w/x.sh'])
  expect(scriptPaths({ kind: 'sh', path: '~/x.sh', dirs: [''] }, '/w', H)).toEqual(['/home/me/x.sh'])
})

test('0.5 F3a inside .sh and .ps1: commands found, data and mentions not', () => {
  expect(heavyInScript('sh', '#!/bin/bash\nset -e\ngit add -A\ngit commit -m x\ngit push origin main\n', LIST)).toBe('git push')
  expect(heavyInScript('sh', 'echo "run npm test later"\n# git push\ncat <<EOF\nnpx vitest\nEOF\n', LIST)).toBe(null)
  expect(heavyInScript('ps1', "Write-Host 'vitest'\n<# git push #>\n& npx tsc --noEmit\n", LIST)).toBe('tsc')
  // A long script: the heavy line is past 20,000 characters.
  expect(heavyInScript('sh', `${'echo filler line here\n'.repeat(3000)}npx vitest run\n`, LIST)).toBe('vitest')
  // Code r2 #2: data that crosses a 19,000-character chunk boundary stays data; commands after it are found.
  const fill = 'echo filler line here\n'.repeat(850)
  const body = 'npx vitest run\n'.repeat(200)
  expect(heavyInScript('sh', `${fill}cat <<EOF > notes.txt\n${body}EOF\necho done\n`, LIST)).toBe(null)
  expect(heavyInScript('sh', `${fill}cat <<-'EOF'\n${body}\tEOF\ngit push\n`, LIST)).toBe('git push')
  expect(heavyInScript('ps1', `${fill}$t = @'\n${body}'@\nWrite-Host ok\n`, LIST)).toBe(null)
  expect(heavyInScript('ps1', `${fill}$t = @"\n${body}"@\nWrite-Host ok\n`, LIST)).toBe(null)
  expect(heavyInScript('ps1', `${fill}<#\n${body}#>\n& npx tsc\n`, LIST)).toBe('tsc')
  // Code r3 #1: `<<WORD` inside quotes or a comment is not a here-doc.
  expect(heavyInScript('sh', "echo 'example: cat <<EOF'\nnpx vitest run\n", LIST)).toBe('vitest')
  expect(heavyInScript('sh', 'echo "use cat <<EOF"\nnpx vitest run\n', LIST)).toBe('vitest')
  expect(heavyInScript('sh', '# example: cat <<EOF\nnpx vitest run\n', LIST)).toBe('vitest')
  expect(heavyInScript('sh', 'x=$((1<<2)) && cat <<<"hi"\ngit push\n', LIST)).toBe('git push')
  // Code r3 #2: two here-docs on one line; both bodies are data, in order.
  expect(heavyInScript('sh', 'cat <<A <<B\nhello\nA\ngit push\nB\necho done\n', LIST)).toBe(null)
  expect(heavyInScript('sh', 'cat <<A <<B\nhello\nA\ngit push\nB\nnpx tsc\n', LIST)).toBe('tsc')
})

test('0.5 (code r4): here-doc terminators match exactly; arithmetic shifts are not here-docs; <<\\EOF', () => {
  // A terminator with spaces is data: the real one comes later.
  expect(heavyInScript('sh', 'cat <<EOF\n  EOF\ngit push\nEOF\necho ok\n', LIST)).toBe(null)
  expect(heavyInScript('sh', 'cat <<EOF\nEOF  \ngit push\nEOF\necho ok\n', LIST)).toBe(null)
  expect(heavyInScript('sh', 'cat <<-EOF\n\tx\n\tEOF\ngit push\n', LIST)).toBe('git push')
  expect(heavyInScript('sh', 'cat <<EOF\r\nx\r\nEOF\r\ngit push\r\n', LIST)).toBe('git push')
  expect(heavyPhrase('cat <<EOF\n  EOF\nnpx vitest run\nEOF', 'bash', LIST)).toBe(null)
  // Shifts by a variable, spaced and not.
  expect(heavyInScript('sh', 'flags=$((flags <<COUNT))\nnpx vitest run\n', LIST)).toBe('vitest')
  expect(heavyInScript('sh', 'flags=$((flags<<COUNT))\nnpx vitest run\n', LIST)).toBe('vitest')
  expect(heavyInScript('sh', '(( n <<= SHIFT ))\nnpx vitest run\n', LIST)).toBe('vitest')
  expect(heavyPhrase('x=$((a <<B)); npx vitest run', 'bash', LIST)).toBe('vitest')
  // An escaped delimiter.
  expect(heavyInScript('sh', 'cat <<\\EOF\ngit push\nEOF\necho ok\n', LIST)).toBe(null)
  // Code r5 #1: a longer delimiter is not understood, so its body is read as commands.
  expect(heavyInScript('sh', 'cat <<EOF-X\nnpx vitest\nEOF-X\n', LIST)).toBe('vitest')
  expect(heavyInScript('sh', "cat <<'EOF'x\nnpx vitest\nEOFx\n", LIST)).toBe('vitest')
  expect(heavyInScript('sh', 'cat <<EOF>out.txt\nhello\nEOF\ngit push\n', LIST)).toBe('git push')
})

test('0.5 (code r3 #1, #2): a direct command with a quoted `<<EOF` or two here-docs is read the same way', () => {
  expect(heavyPhrase("echo 'cat <<EOF'\nnpx vitest run", 'bash', LIST)).toBe('vitest')
  expect(heavyPhrase('cat <<A <<B\nx\nA\nnpx vitest run\nB\necho ok', 'bash', LIST)).toBe(null)
})

test('0.5 F3a inside JS/TS: exec/spawn arguments, zx, step tables a call reads; negatives', () => {
  expect(heavyInScript('js', "const { execSync } = require('child_process')\nexecSync('npx vitest run --reporter=dot')", LIST)).toBe('vitest')
  expect(heavyInScript('js', "cp.spawn('npx', ['playwright', 'test'], { stdio: 'inherit' })", LIST)).toBe('playwright test')
  expect(heavyInScript('js', "await execa('git', ['push', 'origin', 'HEAD'])", LIST)).toBe('git push')
  expect(heavyInScript('js', 'await $`npm test`', LIST)).toBe('npm run test')
  // A step chain: a table of steps whose cmd a spawn reads.
  const chain = "const STEPS = [\n  { name: 'unit', cmd: 'npx vitest run src/a' },\n  { name: 'types', cmd: 'npx tsc --noEmit' },\n]\nfor (const s of STEPS) {\n  spawnSync(s.cmd, { shell: true })\n}\n"
  expect(heavyInScript('js', chain, LIST)).toBe('vitest')
  const destructured = "const STEPS = [{ command: 'npm run build' }]\nfor (const { command } of STEPS) {\n  execSync(command)\n}\n"
  expect(heavyInScript('js', destructured, LIST)).toBe('npm run build')
  // Negatives.
  expect(heavyInScript('js', "const config = { cmd: 'npx vitest' }\nexecSync('git status')", LIST)).toBe(null)
  expect(heavyInScript('js', "throw new Error('run npm test first')", LIST)).toBe(null)
  expect(heavyInScript('js', "const CMD = 'npx vitest run'\nconsole.log(CMD)", LIST)).toBe(null)
  expect(heavyInScript('js', "// execSync('npx vitest run')\n/* spawn('git', ['push']) */\nexecSync('git status')", LIST)).toBe(null)
  expect(heavyInScript('js', "console.log('npm test')", LIST)).toBe(null)
  expect(heavyInScript('js', 'execSync(`npx ${tool} run`)', LIST)).toBe(null)
  expect(heavyInScript('js', "const url = 'https://x.test//a'; execSync('git push')", LIST)).toBe('git push')
})

test('0.5 F3a inside Python: subprocess and os.system first argument; comments and mentions not', () => {
  expect(heavyInScript('py', "import subprocess\nsubprocess.run(['pytest', '-q'], check=True)", LIST)).toBe('pytest')
  expect(heavyInScript('py', "import os\nos.system('cargo test --release')", LIST)).toBe('cargo test')
  expect(heavyInScript('py', "# subprocess.run(['pytest'])\nprint('pytest')", LIST)).toBe(null)
  // Code r1 #5: inline comments, docstrings and strings that mention a call.
  expect(heavyInScript('py', "x = 1  # subprocess.run(['pytest'])\n", LIST)).toBe(null)
  expect(heavyInScript('py', 'def f():\n    """Runs subprocess.run([\'pytest\']) in CI."""\n    return 1\n', LIST)).toBe(null)
  expect(heavyInScript('py', "print(\"subprocess.run(['pytest'])\")", LIST)).toBe(null)
  expect(heavyInScript('py', "msg = '# not a comment'\nsubprocess.run(['pytest', '-q'])", LIST)).toBe('pytest')
  // Code r2 #1: a one-line triple-quoted command is read.
  expect(heavyInScript('py', 'import os\nos.system("""git push origin main""")', LIST)).toBe('git push')
  expect(heavyInScript('py', "subprocess.run('''pytest -q''', shell=True)", LIST)).toBe('pytest')
  // Code r3 #3: constant string prefixes; an f-string is not read.
  expect(heavyInScript('py', 'os.system(r"git push origin main")', LIST)).toBe('git push')
  expect(heavyInScript('py', 'subprocess.run(u"pytest -q", shell=True)', LIST)).toBe('pytest')
  expect(heavyInScript('py', "subprocess.run(Rb'cargo test')", LIST)).toBe('cargo test')
  expect(heavyInScript('py', 'os.system(f"git push {remote}")', LIST)).toBe(null)
})

test('0.5 F3a (code r1 #5, #7): strings that mention a call are not calls; a malformed script is bounded', () => {
  expect(heavyInScript('js', "console.log(\"execSync('npx vitest run')\")", LIST)).toBe(null)
  expect(heavyInScript('js', "const help = `run spawn('git', ['push']) to publish`", LIST)).toBe(null)
  expect(heavyInScript('js', "const s = '// not a comment'; execSync('git push')", LIST)).toBe('git push')
  // 40,000 unclosed calls in 256 KB: bounded work, no hit.
  const junk = 'spawn(x '.repeat(32_000)
  const t0 = Date.now()
  expect(heavyInScript('js', junk, LIST)).toBe(null)
  expect(heavyInScript('py', 'subprocess.run(x '.repeat(15_000), LIST)).toBe(null)
  // Code r2 #3: unterminated strings inside the calls are bounded too.
  expect(heavyInScript('js', `${'spawn(x, "'.repeat(200)}${'a'.repeat(250_000)}`, LIST)).toBe(null)
  expect(Date.now() - t0).toBeLessThan(3_000)
})
