# Changelog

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
