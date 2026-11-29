# Changelog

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
