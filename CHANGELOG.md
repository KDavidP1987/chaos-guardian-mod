# Changelog

## 0.7.2 (2026-12-02)

Fixes from a power cut (user report 12-02). Every guardian file being written when the power went was left at its
length with every byte zero: two sessions' crash logs, which were exactly the logs needed, and several pacing files.

- **The crash log survives a power cut.** It is written to two copies in turn (`.log`, `.b.log`), each with a write
  number, and the next session reads the newest copy that is intact. A copy with a zeroed part is never used. On
  Windows the session's job keeper asks Windows once a second to write the log files to disk (FlushFileBuffers,
  best effort), so usually only the last few seconds of lines are lost. Without the keeper (macOS, or Job accounting off) the second copy is
  the only protection.
- **A lost log is named.** When every copy of a crashed session's log was zeroed, and the log predates the last
  restart (or is over 10 minutes old when the restart time is unknown), the next session's note says so and points
  at the project's own records, instead of saying nothing.
- **Pacing files from before the last restart hold nothing.** A heavy-slot file written before the computer last
  started counts as free, because every process it names is gone. Before, a zeroed one read as "cannot be read":
  it held every heavy slot for up to 4 hours unless removed by hand. A zeroed one is noted once in the status band and the log. One
  written since the restart that cannot be read still holds, as before. The boot time comes from the session-start
  reading (Windows `LastBootUpTime`, macOS `kern.boottime`).

## 0.7.1 (2026-12-02)

- **The small form a refusal offers now runs.** After a heavy test run was refused, running exactly what the
  refusal suggests (a few named test files with at most 2 workers) within 2 minutes was refused again by the
  "no new check within 2 minutes" rule. Small runs now skip that rule; memory at the pacing limit still holds them.
- **One "sub-agents may run now" note per sub-agent and command** within 10 minutes. A sub-agent refused again
  after its offer (another session took the slot first) no longer sends the parent the same note twice.
- **Refusals quote the parts that did not run** as they could be typed again (`grep -E '^\s+[-+]' f` instead of
  `grep -E ^s+[-+] f`). Inside bash double quotes a backslash is now kept unless it escapes `$`, a backtick, `"`,
  `\` or a newline, as bash does.

## 0.7.0 (2026-12-02)

Defaults that fit the computer they run on, from 16 GB laptops to large workstations. **Restart every open Claude
Code session after updating.** Settings you set yourself keep their values.

- **Heavy commands at once (automatic)** now follows RAM as well as cores: one per 8 logical processors (at least
  2), but no more than one per 12 GB of RAM, up to 8. On a 16 GB computer it is 1, on 24 threads with 64 GB or
  more it stays 3, on 64 threads with 256 GB it is 8. More still run alongside while CPU and memory have room.
- **Big process warning** and **Per-process memory cap** are automatic by default (−1): 12.5 % and 25 % of this
  computer's RAM, at least 2 and 4 GB. That is 8 / 16 GB on 64 GB (as before), 2 / 4 GB on 16 GB, 16 / 32 GB on
  128 GB. The cap is fixed when the session starts; the warning follows later readings.
- **Idle flag memory** is automatic by default (−1): 0.5 % of RAM, at least 300 MB.
- **`/load` and `/pace` show the computer** (threads, RAM) and what follows from it, marked automatic or setting.
- **A CPU refusal shows this session's own share** next to all Claude sessions', so a session can see whether its
  own runs are the load.
- If the computer's size cannot be read, the 0.6 values apply (8 / 16 GB, 300 MB, slots from cores).

## 0.6.1 (2026-12-01)

- **Playwright's shared browser cache.** `playwright install` ends by deleting every cached browser that no
  registered checkout uses, so a worktree that never ran it itself can lose its browsers to another session's
  install. Before a `playwright install` (without `PLAYWRIGHT_SKIP_BROWSER_GC=1`) or `playwright uninstall`, Claude
  gets a note saying what may be deleted and how to avoid it. A run that then fails with Playwright's
  "Executable doesn't exist … ms-playwright" error gets a note saying how to restore the browser. Notes only: the
  command is never held or changed.

## 0.6.0 (2026-12-01)

The gaps the 12-01 sessions reported after 0.5.2. **Restart every open Claude Code session after updating.**

- **One process too big.** A process a session started that holds 8 GB or more (setting **Big process warning**)
  gets a toast and a note for that session's Claude naming it, its run and what to do. Usually a leak, such as
  databases or browsers a test never closes. An idle session whose background run it is gets woken.
- **Per-process cap (Windows).** No single process of a session may commit more than 16 GB (setting
  **Per-process memory cap**, never below the warning size, needs **Count every process**). Past it, its next
  allocation fails and that process ends with an out-of-memory error, while the rest of the computer stays up.
  When a command fails that way, Claude gets a note saying why instead of rerunning it unchanged.
- **A stopped run's whole leftover tree is closed**, drivers too (`node scripts/x.mjs` that restarts its
  workers), parents first, in up to three passes so nothing slips back. Protected names are never closed. The
  setting is now titled **Close a stopped run's leftovers** (same key).
- **Small runs go through.** One to five named test files with at most 2 workers
  (`npx vitest run --maxWorkers=2 a.test.ts`), or eslint on up to 20 named files, runs even with the slots full
  or the CPU busy. At most as many small runs as heavy slots at once; memory still holds them. The refusal names
  exactly that form.
- **Clearer refusals.** A refused command with other parts says that nothing in it ran, naming them (an edit
  before `tsc`). A sub-agent is told to return to its parent instead of sleeping or polling.
- **A waiting `git push` goes first** in the line. It never stops a running command.
- **Orphans of ended sessions are closed by default** (setting **Close what ended sessions left**), also with
  the guardian off. Idle flags and the overload warning stay with the guardian.
- **The crash note lists background runs** that were still going, since their output may be cut off.
- **`codex exec` is no longer heavy by default.** Add it to **Heavy commands** to pace it.

## 0.5.2 (2026-12-01)

Memory first. On 12-01 four sessions filled commit memory (RAM + page file) to 100 % and every session crashed:
two heavy runs were never recognised as heavy, and spare CPU let more work start with memory already tight.
**Restart every open Claude Code session after updating.**

- **Package scripts are read.** `npm run db:mutants` (and `pnpm`, `yarn`, `bun` scripts) is checked against the
  script's text in `package.json`, its `pre` script, nested `npm run` calls, and one level into a script file the
  text runs. Script names with `mutants`, `mutation`, `stryker`, `e2e` or `bench` are heavy by name.
- **Wrappers:** `timeout 900 npx next build`, `cross-env …` and `stdbuf …` run the rest of the line and are read
  through. `command -v tsc` only looks a name up and is no longer paced.
- **Package binaries by path:** `node node_modules/vitest/vitest.mjs run`, `node_modules/.bin/jest` and
  `node_modules/typescript/bin/tsc` count as the program they are, in commands and inside scripts, including a
  `spawn(process.execPath, args)` whose `args` array is declared earlier in the file.
- **`node --test`** is on the default heavy list, wherever the flag sits among Node's options.
- **Git Bash paths:** a `cd /c/dev/x` before a script run is read as `C:/dev/x`. A pipe after the `cd`'s own list
  no longer hides the directory.
- **Spare CPU is not spare memory.** A heavy command that runs past full slots on spare CPU now also needs a
  known commit 15 points under the memory limit, and the session must hold less than half the slots.
- **Refusals name the real slot holder**, never a long hold (15 min+) that takes no slot.
- **The memory warning** names the three biggest processes with the session that owns each, and leaves out
  processes the listing gave no size for (they showed as 0 KB). A session that is idle while its background runs
  keep going is woken with the warning, so it can stop them.
- **Exit 66 with no output** (or a Windows no-memory status) gets a note: a new process could not start because
  memory is exhausted; do not retry or switch shells. Windows; at most every 2 minutes.

## 0.5.1 (2026-11-30)

No session stalls on resources. **Restart every open Claude Code session after updating.**

- **Fix: a session stayed idle for hours after a memory stop.** Claude Code stops a background command when memory
  runs low and tells Claude not to start it again unless asked, so the session ended its turn and waited (one sat
  from 03:30 until the user returned). With **Resume after a memory stop** (on), Claude is told to carry on with
  other work, and a turn starts once commit is 5 points under the memory limit (2, 5, then 15 minutes after the
  stop) to run it again with a worker cap. No reading: Claude checks memory itself; high for 30 minutes: Claude
  tells you what waits. A wake whose prompt is rejected is kept and retried; only one wake is in flight at a time.
- **Stray test workers are closed** (Windows, **Close stray test workers**, on). A stopped run had left Vitest
  workers holding ~38 GB. 30 s after a stop, the workers in that command's own shell tree with no Claude process
  above them are closed, each checked again (same id and start time) just before.
- **The worker cap comes before the run.** An uncapped `vitest`, `jest`, `playwright test` or wide `pytest -n` is
  refused once with the runner's own fix; running it again unchanged goes through.
- **Heavy work found by CPU** now starts on the average of the last minute (2+ cores), not on single readings, and
  ends when the commands running at its start end, not when a later one does.
- Fix: a background run's processes were sometimes taken from a reading older than the call, recording none.

## 0.5.0 (2026-11-30)

Offers that hold, refusals that explain, heavy work in scripts. **Restart every open Claude Code session after
updating**: a 0.4 session can still offer a slot while the CPU is over the limit.

- **Fix: a free slot was offered while the CPU limit still blocked.** Sessions got "the heavy slot is free now",
  retried, and were refused again at 87–89 % CPU. A waiting command is now offered only when what refused it has
  cleared: a free slot, or CPU (memory) 5 points under its limit. With one free slot, only the oldest waiter in
  the shared line is offered.
- **Fix: the note said "another session held it" when CPU or memory was the reason.** It now says why: "it was
  refused earlier because the computer's CPU was at 88 % (limit 85 %); it is now 76 %".
- **A CPU refusal names who uses the CPU:** the Claude sessions' share (from each session's job on Windows, ended
  processes included), the top 3 programs outside them, and what no readable process accounts for (system or
  elevated processes, short-lived ones, timing). Marked "about" when nested sessions may be counted twice. `/load`
  shows the same, and the overload toast names the top outside programs.
- **No fast retries.** Claude is told to wait at least 2 minutes; the same command from the same caller within 2
  minutes is refused without a new check (no file reads, no CPU reading). An offer, `/pace allow` or a different
  command still gets the full check.
- **Heavy work inside scripts** (**Catch heavy work in scripts**, on): `bash push.sh`, `node chain.cjs`,
  `python task.py`, `pwsh -File x.ps1` and the like are read (never run) for heavy commands; the claim says
  `<phrase> (script)`. On Windows, a session whose light command keeps 2+ cores busy for a minute takes one slot
  as "heavy work found by CPU" until the command ends or its CPU drops.
- **Worker-cap hint:** on 8+ logical processors, a test runner started with no worker cap gets one hint per
  command (`--maxWorkers=K`, `--workers=K`, `-n K`, K = a quarter of the processors, at least 2).
- **Fix: a quoted or commented `<<EOF` hid the commands after it.** `echo 'cat <<EOF'` followed by `npx vitest`
  was read as a here-doc and the heavy command went unpaced. Here-docs are now found only in shell code, and
  every here-doc on a line (`cat <<A <<B`) is honoured.
- `/pace` shows each holder session's share of the computer at its last reading.
- README: version badge fixed; background claims and empty slot files explained.

## 0.4.0 (2026-11-29)

Work keeps moving, and every session's CPU is counted.

- **Fix: three sessions could all wait behind one long command.** One heavy slot meant a 40-minute push gate stopped
  every other session. Now:
  - **Slots follow the computer:** one per 8 logical processors, 2 to 6 (3 on a 24-thread PC). **Heavy commands
    at once** 0 = automatic; up to 8.
  - **Spare CPU runs alongside:** under 60 % CPU (**Run alongside below CPU**) a heavy command starts even with
    the slots full. The CPU and memory limits still apply.
  - **No wait over 10 minutes** (**Longest wait**): a refused command then runs anyway. Only committed memory at
    the warning line (90 %) still holds it.
  - **Long holds take no slot:** a heavy command running over 15 minutes (**Long hold**) keeps running but frees
    its slot. `/pace` lists it as long-running.
  - Claude is told why a command was let through. A refusal names the longest wait and lists the work to do
    meanwhile (plan, review, edit, docs, one test file, commit prep) before ending the turn.
- **Fix: session CPU was badly undercounted on Windows.** Git Bash starts git, npm, node and tests outside the
  session's job when the job allows it, and the job did. Measured 11-29: a test run of ~4 cores was credited to no
  session, and the session showed 0.2 %. The job no longer lets programs leave. git, npm, node, `gh`, `codex` and
  Playwright's Chromium all start inside it. **Let programs leave the session's job** (off) restores 0.3 behaviour.
- `/load` explains the shares: they are of all logical processors (one busy core = 4.2 % on 24 threads), and Task
  Manager's "Processor Utility" reads higher than this figure (time busy).

## 0.3.0 (2026-11-29)

A crash log, a memory guard, and no more standstills between sessions.

- **Crash log.** Each session keeps the last 1,000 lines (setting) of what it ran on disk: commands with their
  exit and duration, edits, turn ends, pacing refusals and memory readings, secrets masked. A command's line is on
  disk before it starts. Nothing enters Claude's context while you work. After a crash, the next session in the
  same folder gets one short note: when it stopped, what was still running, the last steps and the log's path.
  Settings **Crash log**, **Crash log detail** (`full` adds prompt starts and output tails), **Crash log lines**.
- **Memory guard.** The row shows the computer's committed memory (RAM + page file; an estimate on macOS). Heavy
  commands wait while it is at 80 % or more (**Pacing memory limit**); at 90 % (**Memory warning at**) you get a
  toast and Claude one note naming the biggest memory users. Optional **Node memory cap** for heavy Node commands.
- **Fix: sessions were often marked ≈ (approximate) though their job keeper ran.** A process that started while
  the five-minute listing ran (status-line scripts start every few seconds) had its CPU left unknown, and one such
  process outside the session's job marked the whole figure approximate. Its CPU is all new, so it now counts.
  Sub-agents' commands were always counted: they run inside the session's Claude process and its job.
- **`/guardian mouse`** and `sampler/mouse-off.ps1|.sh`: stop a terminal that types junk when the mouse moves after
  a full-screen session died.
- **Fix: sessions could wait on each other forever.** A background shell of a foreground sub-agent ends with the
  agent and sends no notification, so its hold never ended and every other session waited. Holds now end only on
  evidence (the task's notification, the session's list of running tasks, the sub-agent's end, its processes gone,
  or `/pace release <id>` from any session); a waiting session that is idle no longer blocks the line after 2
  minutes; and an idle session is given a turn when its slot frees (**Resume when the slot is free**, on).

## 0.2.0 (2026-11-29)

Pacing: heavy commands take turns, so parallel sessions stop overloading the computer.

- **One heavy command at a time, across every session and sub-agent.** Tests, builds, lint, type checks,
  `codex exec` and `git push` (the list is a setting) wait for each other. A refused command is not run; Claude
  reads who holds the slot, or the CPU figure, and is told to carry on with other work rather than poll. The
  first waiter is told when the slot frees. On by default; setting **Pacing**.
- **CPU limit.** A heavy command also waits while the computer's CPU is at 85 % or more (setting). On Windows
  the job keeper now reads the computer's CPU counters too, so this costs no extra run.
- **Background runs hold the slot** until their task ends (task notification, `GetTask`, `TaskStop`), followed
  by their processes, with a hold of 60 minutes (setting) when they can't be followed.
- `/pace`: who holds the slot and who waits; `/pace allow` (one command through), `/pace off|on`,
  `/pace release <id>`. `/load` gains a *Heavy slot* line.
- **Fix: a new session's CPU showed n/a until its second check.** A session that started between two checks
  now counts from its first job reading.
- Headless sessions (`claude -p`) pace too, without the row or the job keeper.

## 0.1.1 (2026-11-29)

Sessions were under-counted, often by more than half.

- **Short-lived work is counted (Windows).** A five-minute process listing never saw test runs, builds and other
  commands that started and ended between two listings, so on a busy PC the sessions showed ~5 % each while the
  computer ran at 80 %. Each session now starts a job keeper. It puts the session's Claude process in a Windows
  job object that only counts (no limits), and Windows then totals the CPU of every process the session ran.
  Setting: **Count every process**, on by default.
- **Processes whose shell exited stay counted.** Windows does not reparent, so a dev server under an exited
  shell fell out of the session's tree, and with it its memory (4.4 GB in one case). A process once seen in a
  session now stays that session's while it runs, and the job's members are added. Such a process is also never
  treated as another session's orphan.
- **Processes started since the previous listing count.** They used to show no CPU until the next listing.
- `≈` marks a figure based on the listing alone (macOS, or job accounting off). `/load` adds the CPU that no
  open session accounts for.

## 0.1.0 (2026-11-28)

First version.

- A row above the prompt with this session's CPU and memory share, at the last check and on average, plus the
  computer's totals. `/load` lists every session.
- One session measures for all, every 2–15 minutes (5 by default), and hands over if it closes.
- Overload warning when CPU or memory stays over the threshold (90 % for 10 minutes by default).
- Guardian (opt-in): closes processes left by ended sessions after a grace period, re-checking each one at the
  moment of closing; reports idle, heavy processes under live sessions, closed with `/guardian close <id>`;
  journals every close.
- Windows and macOS. Disk I/O on Windows as an option. GPU and network are planned for a later version.
- Checked on a real Mac by CI on every push (`.github/workflows/macos.yml`): the sampler, the parser, finding the
  session, and every closer rule on disposable processes. That check found and fixed a macOS 26 padding in `ps`
  start times that made the closer treat every live process as gone.
