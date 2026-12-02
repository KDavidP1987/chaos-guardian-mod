![chaos-guardian: see what each Claude Code session costs your computer, and clean up what they leave behind](assets/banner-light.png#gh-light-mode-only)
![chaos-guardian: see what each Claude Code session costs your computer, and clean up what they leave behind](assets/banner-dark.png#gh-dark-mode-only)

**Run several Claude Code sessions at once and see what each one costs your computer. chaos-guardian shows
every session's share of CPU and memory, warns you when the machine stays overloaded, and can clean up the
processes that sessions leave behind.**

[![version 0.5.0](https://img.shields.io/badge/version-0.5.0-1F3A5F)](.claude-plugin/plugin.json)
[![Claude Code mod](https://img.shields.io/badge/Claude%20Code-mod-2E7D6B)](#install)
[![license MIT](https://img.shields.io/badge/license-MIT-2E7D6B)](LICENSE)
[![by SkillEra](https://img.shields.io/badge/by-SkillEra-22262B)](https://skillera.io)

![A Claude Code session with chaos-guardian: /load lists four open sessions with their CPU, memory and process counts; above the prompt, this session's row, an amber warning that the computer's memory has stayed at 90% or more, and an amber notice of two idle processes holding 1.1 GB](assets/preview.png)

## Why you'll want it

Four sessions are open: a refactor, a test run, a dev server, a docs update. The fans spin up and the machine
starts to stutter, and nothing tells you which session is responsible. Each one has started shells, node
processes, browsers and servers, and some of them outlive the session that started them. Days later they are
still sitting there, holding gigabytes.

chaos-guardian adds one row above the prompt in every session:

- **What this session costs.** Its CPU and memory as a share of the whole computer, counting everything it
  started, at the last check and on average since it began. `/load` lists every open session side by side.
- **When the computer is in trouble.** If CPU or memory stays at 90 % or more for 10 minutes (brief peaks are
  fine), every session shows a warning naming the heaviest ones.
- **Heavy jobs take turns only when the computer is busy.** When several sessions (or sub-agents) start test runs
  or builds at once, they fight over the processor and all crawl. Pacing gives heavy commands a few slots (one per
  8 logical processors) and lets more run alongside while the CPU has room. A refused command carries on with
  other work, is told when it may run, and never waits more than 10 minutes.
- **What was left behind.** Processes left by sessions that have ended are closed for you.
  Heavy processes that sit idle under a live session are pointed out to you and to that session's Claude, and
  are closed only when you say so.

## What you get

| | |
|---|---|
| **Per-session load** | CPU % of the machine and resident memory for everything the session runs, its sub-agents' commands included. On Windows that covers short commands that started and ended between checks, too. |
| **Averages, not just snapshots** | A time-weighted average since the session started, kept across reloads. |
| **You choose how often** | Every 2 to 15 minutes (5 by default). One session measures for all of them. |
| **Overload warning** | CPU or memory over your threshold for your window, shown in every session, one notice per episode. |
| **Pacing (on by default)** | Tests, builds, lint, type checks and `git push` take turns across all sessions and sub-agents, and wait while the CPU is above 85 %. `/pace` shows who holds the slot. |
| **Orphan cleanup (opt-in)** | Processes left by ended sessions are closed after a grace period, each one logged. |
| **Idle-process report (opt-in)** | Heavy, idle processes under a live session are listed; `/guardian close <id>` closes one. |
| **Light** | One measurement for the whole machine, one to two seconds every 5 minutes (1.5 s on a 24-core Windows PC with 600 processes). No model calls, no network. |

## Install

In a Claude Code session:

```
/plugin marketplace add KDavidP1987/chaos-guardian-mod
/plugin install chaos-guardian@chaos-guardian-mod
```

Or from a shell, in one line:

```
claude plugin install chaos-guardian --marketplace KDavidP1987/chaos-guardian-mod
```

Choose the **user** scope, so every session you start loads it: a session only knows about the sessions that run
chaos-guardian too. Sessions that are already open pick it up when they restart.

## Use

The row appears on its own about a minute after a session starts.

- `/load` lists every open session with its CPU, memory and process count, the computer's totals, and what the
  measurement itself costs.
- `/guardian` lists the idle processes started by this session, with a short id for each, and the most recent
  closes. `/guardian close <id>` closes one. It checks again first: if the process has changed or ended, it says
  so and closes nothing. `/guardian mouse` shows how to stop a terminal that types junk when you move the mouse.
- `/pace` shows who holds the heavy slot and who waits. `/pace allow` lets this session's next heavy command
  through once; `/pace off` and `/pace on` turn pacing off and on for this session; `/pace release <id>` frees a
  hold of this session that you know has ended.

Settings live in `/config` under chaos-guardian:

| Setting | Default | |
|---|---|---|
| **Check every (minutes)** | 5 | How often the computer is measured, 2 to 15. |
| **Show disk I/O** | off | Adds this session's disk reads and writes per second (Windows). |
| **Show other sessions** | off | Lists your other sessions under this one's row. |
| **Count every process (Windows)** | on | Counts short commands and detached processes exactly (see *How it works*). Off: sampled processes only, shown with `≈`. |
| **Pacing** | on | Heavy commands take turns (see *Pacing*). |
| **Pacing CPU limit (%)** | 85 | A heavy command does not start while the computer's CPU is at or above this, 50 to 100. |
| **Heavy commands at once** | 0 (automatic) | Across all sessions on the computer while it is busy, 1 to 8. Automatic: one per 8 logical processors (at least 2), but no more than one per 12 GB of RAM, up to 8 (1 on a 16 GB computer, 3 on 24 threads with 64 GB or more). |
| **Run alongside below CPU (%)** | 60 | Under this CPU (and memory under the pacing limit), a heavy command starts even with the slots full. 0 = never. |
| **Longest wait (minutes)** | 10 | A command that has waited this long runs anyway; only memory at the warning line still holds it, 2 to 60. |
| **Long hold (minutes)** | 15 | A heavy command running this long keeps running but no longer takes a slot, 5 to 120. |
| **Let programs leave the session's job (Windows)** | off | On: programs may leave the counting job (0.3 behaviour). Turn on only if a program fails to start. |
| **Heavy commands** | tests, builds, lint, `tsc`, `git push` | The list that counts as heavy (see *Pacing*). |
| **Catch heavy work in scripts** | on | Reads a script a command runs for heavy commands; on Windows also notices a light command that turns heavy while it runs (see *Pacing*). |
| **Background hold (minutes)** | 60 | How long a background heavy command may stay untracked before you are alerted (it keeps the slot until there is evidence it ended), 5 to 120. |
| **Resume when the slot is free** | on | An idle session whose heavy command was refused gets a new turn when the slot frees. |
| **Pacing memory limit (%)** | 80 | A heavy command does not start while committed memory (RAM + page file) is at or above this, 50 to 95. |
| **Memory warning at (%)** | 90 | You and Claude are warned once per episode at this commit share, 60 to 99. |
| **Node memory cap (MB)** | 0 (off) | Heavy Node commands get `--max-old-space-size` set to this, 1024 to 65536. |
| **Big process warning (GB)** | −1 (automatic) | You and the session's Claude are told when one process it started holds this much. Automatic: 12.5 % of the computer's RAM, at least 2 GB (8 GB on 64 GB). 0 = off. |
| **Per-process memory cap (GB, Windows)** | −1 (automatic) | Automatic: 25 % of the computer's RAM, at least 4 GB (16 GB on 64 GB). No single process of a session may commit more; it ends with an out-of-memory error instead. Never below the warning; needs **Count every process**; 0 = off; applies at the next session start. |
| **Close a stopped run's leftovers** | on | Windows: closes what a stopped background command left running (see *What the guardian will and won't close*). Off: listed for Claude. |
| **Close what ended sessions left** | on | Closes processes left by ended sessions after the orphan grace, also with the guardian off. |
| **Crash log** | on | Keeps a log on disk of commands and edits for recovery after a crash (see *Crash log*). |
| **Crash log detail** | commands | `full` adds the start of each prompt and the end of each command's output. |
| **Crash log lines** | 1000 | Lines kept per session, 250 to 1000. |
| **Guardian** | off | Turns on the idle-process report. Orphan cleanup has its own setting; the overload warning is always on. |
| **Tell Claude about idle processes** | on | With the guardian on, gives the session's Claude a short note when its own processes sit idle. |
| **Orphan grace (minutes)** | 10 | How long a leftover process must stay before it is closed. |
| **Idle after (minutes)** | 30 | No CPU (and on Windows no disk activity) for this long counts as idle. |
| **Idle flag memory (MB)** | −1 (automatic) | Only idle processes at least this large are reported. Automatic: 0.5 % of the computer's RAM, at least 300 MB. 0 = every idle process of 50 MB or more. |
| **Load threshold (%)** | 90 | The overload level for CPU and memory. |
| **Sustained for (minutes)** | 10 | How long the load must stay over the threshold. |
| **Never close** | editors, browsers, terminals, Docker, Ollama | Program names the guardian never closes. |

## Pacing

Every Bash and PowerShell command Claude runs, in the main session and in every sub-agent, passes by
chaos-guardian first. A command is heavy when one of its parts starts with a phrase on the **Heavy commands**
list. `cd app && npx vitest run`, `pnpm --filter web test`, `bash -c "npm run build"`, `python -m pytest`,
`timeout 900 npx next build`, `node --test` and `node node_modules/vitest/vitest.mjs run` are heavy. `echo vitest`,
`git log --grep vitest`, `vitest --version`, `command -v tsc` and the text of a heredoc are not.

A heavy command starts only when all of these hold:

1. Fewer heavy commands run than **Heavy commands at once**, in this session or another, and no earlier refused
   request is waiting for the free slot. Or the CPU is under **Run alongside below CPU** and committed memory is
   15 points under the **Pacing memory limit** (both must be read to count) and the session holds less than half
   the slots, in which case the slots don't matter: spare CPU is not spare memory, and one test run can grow by
   several GB after it starts. A command running longer than **Long hold** no longer takes a slot.
2. The computer's CPU is under the **Pacing CPU limit**. If the CPU can't be read, this check passes.
3. The computer's committed memory (RAM + page file) is under the **Pacing memory limit**. If it can't be read,
   this check passes. After a memory refusal, the slot is offered again only once commit is 5 points under.

**No session waits for ever.** A command refused for **Longest wait** runs anyway, whatever the slots and CPU. Only
committed memory at the **Memory warning** level still holds it, because that is where a crash is near.

Otherwise the command is not run and Claude reads why: who holds the slot and for how long, or the CPU or memory
figure. A CPU refusal also says who uses the CPU: the Claude sessions' share, the top programs outside them
(OneDrive, svchost, …) and how much no readable process accounts for, so a busy computer is not blamed on a
session. Claude is told to go on with other work and not to retry for 2 minutes; a retry sooner is refused without
a new check. When the command may run (a slot frees, or the CPU or memory that refused it falls back under the
limit), the first waiting session gets a toast, a row above the prompt and a note for its Claude that says why it
waited. If that session is idle and **Resume when the slot is free** is on, the note starts a turn so the work
carries on. A command refused for CPU is offered again only once the CPU is 5 points under the limit.

On a computer with 8 or more logical processors, a test runner started directly with no worker cap (`vitest`,
`jest`, `playwright test`, a wide `pytest -n`) is refused once, before it runs, with the fix in that runner's own
words (`--maxWorkers=K`, `--workers=K`, `-n K`, K = a quarter of the processors): one uncapped run can take every
core and fill the memory. Run it again unchanged and it goes through. If the session goes idle without running it
again, one prompt reminds Claude. A runner inside `npm test` or a script gets a hint instead. The command is never
changed.

**No session stalls on resources.** When Claude Code stops a background command because the computer ran low on
memory, its note tells Claude not to start it again on its own, and the session would sit idle until you came
back. With **Resume after a memory stop** (on), chaos-guardian adds a line telling Claude to carry on with other
work, then starts a turn once committed memory is 5 points under the **Pacing memory limit** (no sooner than 2
minutes after the stop, 5 after a second in the hour, 15 after that) so Claude runs it again with a worker cap
(halved from the second stop). It never gives up: if memory can't be read, Claude is asked to check it and rerun
only under the line; if memory stays high for 30 minutes, Claude tells you in one line what is waiting. A session
stops only for your decisions, or when its work is done.

- **Background runs keep the slot** until there is evidence they ended: the task notification, `GetTask` or
  `TaskStop`, the session's list of running tasks, the end of the sub-agent that started it, or its processes
  being gone. A hold untracked for the **Background hold** raises an alert; `/pace release <id>` frees it, from
  any session.
- **Memory.** Most freezes on a busy PC come from running out of *commit* memory, not CPU: several test runs at
  8–14 GB each fill RAM and the page file. The row shows `commit NN%`; at the **Memory warning** level you get a
  toast and Claude gets one note naming the biggest memory users and the session each belongs to (it never closes
  anything). A session that is idle while its background runs keep going is woken with that note, so it can stop
  them. On Windows, a command that exits 66 (or with a no-memory status) and prints nothing gets a note too: a new
  process could not start because memory is exhausted, so Claude stops instead of retrying in another shell. The optional
  **Node memory cap** sets `NODE_OPTIONS=--max-old-space-size` for heavy Node commands; it caps each Node process
  (and each worker), not a whole run, and a run that needs more fails with an out-of-memory error instead of
  freezing the computer.
- **One process too big.** A process a session started that holds **Big process warning** (12.5 % of RAM by default, 8 GB on 64 GB) or more gets
  a toast and a note for that session's Claude naming it and its run: usually a leak, such as databases or
  browsers a test never closes. On Windows, with **Count every process**, the **Per-process memory cap** (25 % of RAM by
  default, 16 GB on 64 GB) stops any single process of the session at that size: its next allocation fails and it ends with an
  out-of-memory error while everything else keeps running. Claude is told why such a command failed.
- **Small runs go through.** One to five named test files with at most 2 workers
  (`npx vitest run --maxWorkers=2 src/a.test.ts`, `jest -w 2`, `playwright test --workers=1`), or eslint on up to
  20 named files, run even with the slots full or the CPU busy: at most as many at once as there are heavy slots,
  and memory still holds them. No directories, globs or filter words.
- **A waiting `git push` goes first** in the line, ahead of tests and builds that waited longer. It never stops a
  command that is running.
- **Refusals say what did not run.** When a refused command had other parts (an edit, then `tsc`), Claude is told
  none of it ran and which parts to run alone. A sub-agent is told to return to its parent instead of polling.
- **Playwright's shared browsers.** `playwright install` deletes cached browsers that no registered checkout uses,
  which can take another worktree's browsers away. Before an install (without `PLAYWRIGHT_SKIP_BROWSER_GC=1`) or an
  uninstall, Claude gets a note on what may be deleted and how to avoid it; a run that fails with "Executable
  doesn't exist … ms-playwright" gets the way to restore it. Notes only; the command is never held or changed.
- **A crashed session can't block you.** A hold whose session has ended expires; `/pace` shows each hold and its
  age.
- **You stay in charge.** `/pace allow` lets one command through now; `/pace off` stops pacing in this session.
  It is cooperative: a heavy program started some other way (a terminal of your own) is not paced, but it does
  count toward the CPU and memory checks.
- **Heavy work inside scripts** (**Catch heavy work in scripts**, on). When a command runs a script
  (`bash push.sh`, `./run-all.sh`, `node chain.cjs`, `python task.py`, `pwsh -File x.ps1`), chaos-guardian reads
  the file (up to 256 KB; it never runs it) and looks for heavy commands: every command in a shell script, the
  command passed to `exec`/`spawn`/`execa`/`` $`…` `` in JavaScript (and step tables whose `cmd` such a call
  reads), and `subprocess`/`os.system` in Python. The claim others see says `<phrase> (script)`, never the script's
  name. **Package scripts** (`npm run db:mutants`, `pnpm e2e`) are read from the `package.json` in the command's
  folder: the script's text, its `pre` script, `npm run` calls inside it, and one script file the text runs. A
  script whose name says `mutants`, `mutation`, `stryker`, `e2e` or `bench` is heavy by its name. A `spawn` whose
  argument array is declared earlier in the file (`const args = [...]`) is read too: the nearest assignment in a
  block still open at the call, and not when a parameter or a declaration with no value of that name comes nearer
  (a text reading, not a JavaScript parser: when unsure it misses rather than refuses). Limits: only the script the
  command names (not scripts it runs in turn, apart from a package script's one); one literal `cd` before it is
  understood, not other shell state; a command built at run time is not seen; an interpreter option chaos-guardian
  does not know means the file is not read; in JavaScript and Python only the first 200 calls are read, each up to
  4,000 characters, and a Python f-string, or a triple-quoted string that spans lines or contains its own quote mark, is not read as a
  command; only here-docs with a plain-word delimiter are understood (`<<EOF`, `<<-EOF`, `<<'EOF'`, `<<"EOF"`,
  `<<\EOF`), and the body of any other here-doc is read as commands. **On Windows** a session whose light commands average 2 or more cores
  over the last minute also takes a slot, as "heavy work found by CPU", until the commands that were running then
  end or its CPU falls under one core for 2 minutes. You can still add a script's name to **Heavy commands**.

## Crash log

When a terminal or the whole editor dies, the next session should not have to guess where work stopped. Each
session keeps a short log of what it ran:

```
14:02:11.384 RUN 41 Bash npx vitest run tests/api
14:02:58.902 END 41 exit 1 47s
14:03:05.117 EDIT Edit C:\dev\app\src\api.ts ok
14:03:09.540 RUN 42 PowerShell [bg] npm run build
14:03:40.002 MEM commit 91%
```

- **Where:** `~/.claude/chaos-guardian/logs/<folder>-<hash>/<session>.<n>.log` (and its second copy `.b.log`),
  one per session (and per reload),
  the newest 1,000 lines (setting). The ten newest logs per folder are kept; an unreported crash's log for 30 days.
- **Cost:** the log is kept in memory and the file rewritten at most every 2 seconds, plus once just before each
  command starts, so a command that was running at a crash is on disk. Nothing goes into Claude's context while
  you work.
- **After a crash:** the next session started in the same folder finds a log that did not end cleanly and whose
  Claude process is gone. Claude gets one short note (at most 1,200 characters, with your next request): when it
  stopped, what was still running (background runs too, whose output may be cut off), the last steps and the
  log's path. You get a toast. Each crash is reported
  once.
- **Power cuts:** a file still in Windows' write cache when the power goes is left at its new length with every
  byte zero. So the log is written to two copies in turn (`<n>.log` and `<n>.b.log`), and the next session reads
  the newer one that is intact. On Windows the session's job keeper also asks Windows once a second to write both
  copies to disk (best effort: a flush that meets the file mid-write is skipped until the next second), so usually
  only the last few seconds of lines are lost. Without the keeper (macOS, or **Job accounting** off) the two copies
  are the only protection: if both were still in the cache, the log is lost. Only the start and end of each copy
  are checked for damage; a zeroed line in between is left out when the log is read. A log lost that way is
  named in the next session's note, so the crash is never passed over in silence. Pacing files written before the
  computer last started hold nothing, because every process they name is gone. A zeroed pacing file from before
  the restart is noted once in the status band and the log, and counts as free.
- **Lines:** `RUN`/`END` (command, exit, seconds; `[bg]` for background, `[agent …]` for sub-agents), `EDIT`
  (Write/Edit and the path), `PROMPT` (a marker only), `TURN-END`, `PACE` (refusals), `MEM` (commit share),
  `CLEAN-END`.
- **Secrets:** tokens, `Authorization` headers, `--password`/`--token` values, `*_KEY=`/`*_TOKEN=`/`*_SECRET=`
  values and passwords in URLs are replaced with `***` before anything is written. Masking is best effort.
  **Crash log detail = full** also stores the start of each prompt and the end of each command's output, which
  can hold secrets the masking misses; leave it at `commands` unless you need it. Turn the log off with
  **Crash log**.

## If the terminal fills with junk

Text like `[<35;80;20M` appearing as you move the mouse means the terminal still has mouse reporting on: a
full-screen Claude session turned it on and died (often when the computer ran out of memory) without turning it
off.

1. Move the mouse off the terminal window.
2. In that tab run `powershell -NoProfile -File <plugin folder>\sampler\mouse-off.ps1` (Windows) or
   `sh <plugin folder>/sampler/mouse-off.sh` (macOS). `/guardian mouse` in any session prints these with the
   real path, and a one-line version that needs no file.
3. Still garbled: type `reset` (macOS) or close the tab.

## What the guardian will and won't close

It closes **only** a process that meets every one of these, checked again a moment before closing:

1. It was started by a Claude Code session (it sat in that session's process tree).
2. That session has ended, and its Claude process is gone.
3. No running Claude process has it in its tree now.
4. It is not a Claude process, and its name is not on your *Never close* list. A browser started for automation
   (headless, Playwright) is the one exception to that list.
5. It has been left over for the whole grace period, seen in several measurements in a row.
6. It is still the same process: same id, same start time, same program.

These orphans are closed by default (**Close what ended sessions left**, on), also with the guardian off; the
guardian adds only the idle-process flags and notes. The overload warning is always on.

**A stopped run's leftovers** (Windows, **Close a stopped run's leftovers**, on) are the one other case. When a
background command of this session is stopped (low memory, `TaskStop`), 30 seconds later chaos-guardian closes a
process only if all of these hold: it was in that command's own shell tree (found by the command's text when it
started: if two running commands could match, nothing is recorded) or is a child of one of those processes, no
Claude process is above it, its name is not on your *Never close* list (nor `conhost`), and it still has the same
id and start time. That includes a driver script that restarts its workers (`node scripts/mutants.mjs`): parents
are closed first, one process at a time (never a tree), in up to three passes, so a worker started meanwhile is
found too. With the setting off they are listed for Claude instead.

Anything else under a live session is closed only when you run `/guardian close <id>` in that session. It never runs
as administrator, never closes a whole process tree at once, and never acts on files it can't fully trust: if
anything it reads looks wrong, it does nothing. Every close is written to `~/.claude/chaos-guardian/journal.jsonl`.

## Privacy

Nothing leaves your computer. chaos-guardian makes no model calls and no network requests. The shared files
hold process ids, program names, start times, CPU and memory figures. Process command lines are read only to
recognize Claude's own processes and are never written to disk. Pacing records only the phrase a command matched
(`vitest`, `git push`), the project's folder name and times, in `~/.claude/chaos-guardian/heavy/`. The crash log
(on by default) does store the commands Claude ran and the files it edited, masked, in
`~/.claude/chaos-guardian/logs/`, readable by your user account only on macOS; see *Crash log*.

## How it works

One session holds a lease and measures the whole computer on your interval: a single read-only process listing
(CIM on Windows, `ps`, `vm_stat` and `iostat` on macOS). It writes the result to `~/.claude/chaos-guardian/`
(or `$CLAUDE_CONFIG_DIR/chaos-guardian/`). Every session reads it and adds up its own process tree. If the
measuring session closes, another takes over within about 90 seconds.

CPU is the share of all cores over the last interval. Memory is resident memory: pages shared between programs
count in each one, so session shares need not add up to the computer's total.

A process listing every few minutes misses most of a coding session's work. Test runs, builds, type checks and
git commands, many of them started by sub-agents, begin and end between two listings. On Windows, a process
whose shell has exited also loses its link to the session. On one busy PC, the listing alone accounted for
under a third of the CPU the sessions used. So on Windows each session also starts a small helper, the job
keeper (`sampler/keeper-windows.ps1`, Windows PowerShell). It puts the session's Claude process and its current
children into a [Windows job object](https://learn.microsoft.com/windows/win32/procthread/job-objects) and reads
the job's totals every 15 seconds. Every process the session starts afterwards joins the job by itself, and
Windows counts the CPU time of every member, ended ones included.

- The job only counts. It sets no limits, closes nothing, and ends with the session.
- Programs may not leave the job (0.4). Git Bash, which runs Claude's Bash commands on Windows, starts git, npm,
  node and test runners outside the job whenever the job allows it. Until 0.3 that left most of a session's work
  uncounted. Checked with git, npm, node, `gh`, `codex` and Playwright's Chromium: all start normally inside the
  job. If a program refuses to start, turn on **Let programs leave the session's job**.
- Shares are of all logical processors: on a 24-thread PC, one busy core is 4.2 %. Task Manager's CPU column is
  "Processor Utility", which adds turbo speed and reads higher than the time-busy figure shown here.
- The keeper uses about 100 MB of memory and a second of CPU at start, then almost nothing.
- Turn it off with **Count every process**. The row then marks CPU with `≈`, and `/load` says so.
- A background heavy command keeps its slot while any process it started lives: on each check, processes whose
  parent is already tracked join it, so a pre-push hook that starts test workers minutes later is followed as long
  as each link in the chain is seen once. A program that starts and exits between two checks leaves its children
  untracked; the claim then ends when the tracked processes do. The CPU limit still holds new heavy commands while
  those children keep the computer busy.
- Slot files (`heavy/slot-NN.json`) of ended sessions stay behind empty. They hold nothing and are reused.

On macOS there is no job object. The row shows `≈` there too, and `/load` shows how much of the computer's CPU no
open session accounts for.

## Questions

**Does it slow my computer down?** One measurement takes one to two seconds, shared by all sessions.
`/load` shows its actual cost.

**What does `≈` mean?** That session's figure comes from the periodic listing alone: work that started and
ended between two listings is missing from it. `/load` gives the reason.

**Why does my row say n/a?** The session's Claude process could not be found, so its numbers would be guesses.
The guardian never acts on a session it cannot identify.

**Claude says a command "was not started". Is something broken?** No: pacing held it back, and the message
says why. Run `/pace` to see who holds the slot, or `/pace allow` to let it through.

**My command isn't heavy but is paced (or the reverse).** Edit **Heavy commands** in `/config`. The list
replaces the default.

**What about the GPU and network?** Not yet. They are planned for a later version.

## Requirements

Claude Code v2.1.332 or later. Windows 10/11 (Windows PowerShell 5.1, built in) or macOS.

## Also from SkillEra

- **[session-pulse](https://github.com/KDavidP1987/session-pulse-mod)**: shows which of your sessions are
  working, waiting for you, or stalled.
- **[work-lens](https://github.com/KDavidP1987/work-lens-mod)**: a summarized, color-coded, filterable log of
  what Claude did.

chaos-guardian is built by **[SkillEra](https://skillera.io)**: practical AI for real work, and the help to use
it well. Found a bug or have an idea? [Open an issue](https://github.com/KDavidP1987/chaos-guardian-mod/issues).

## License

MIT © SkillEra IO, LLC
