![chaos-guardian: see what each Claude Code session costs your computer, and clean up what they leave behind](assets/banner-light.png#gh-light-mode-only)
![chaos-guardian: see what each Claude Code session costs your computer, and clean up what they leave behind](assets/banner-dark.png#gh-dark-mode-only)

**Run several Claude Code sessions at once and see what each one costs your computer. chaos-guardian shows
every session's share of CPU and memory, warns you when the machine stays overloaded, and can clean up the
processes that sessions leave behind.**

[![version 0.2.0](https://img.shields.io/badge/version-0.2.0-1F3A5F)](.claude-plugin/plugin.json)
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
- **One heavy job at a time.** When two sessions (or two sub-agents) both start a test run or a build, they
  fight over the processor and both crawl. Pacing lets one heavy command run at a time across every session.
  The other is refused with the reason, carries on with other work, and is told when the slot is free.
- **What was left behind.** With the guardian on, processes left by sessions that have ended are closed for you.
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
  so and closes nothing.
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
| **Heavy commands at once** | 1 | Across all sessions on the computer, 1 to 4. |
| **Heavy commands** | tests, builds, lint, `tsc`, `codex exec`, `git push` | The list that counts as heavy (see *Pacing*). |
| **Background hold (minutes)** | 60 | How long a background heavy command keeps the slot when chaos-guardian can't tell whether it still runs, 5 to 120. |
| **Guardian** | off | Turns on orphan cleanup and the idle-process report. The overload warning is always on. |
| **Tell Claude about idle processes** | on | With the guardian on, gives the session's Claude a short note when its own processes sit idle. |
| **Orphan grace (minutes)** | 10 | How long a leftover process must stay before it is closed. |
| **Idle after (minutes)** | 30 | No CPU (and on Windows no disk activity) for this long counts as idle. |
| **Idle flag memory (MB)** | 300 | Only idle processes at least this large are reported. |
| **Load threshold (%)** | 90 | The overload level for CPU and memory. |
| **Sustained for (minutes)** | 10 | How long the load must stay over the threshold. |
| **Never close** | editors, browsers, terminals, Docker, Ollama | Program names the guardian never closes. |

## Pacing

Every Bash and PowerShell command Claude runs, in the main session and in every sub-agent, passes by
chaos-guardian first. A command is heavy when one of its parts starts with a phrase on the **Heavy commands**
list. `cd app && npx vitest run`, `pnpm --filter web test`, `bash -c "npm run build"` and `python -m pytest` are
heavy. `echo vitest`, `git log --grep vitest`, `vitest --version` and the text of a heredoc are not.

A heavy command starts only when all of these hold:

1. No other heavy command runs anywhere (or fewer than **Heavy commands at once**), in this session or another.
2. No earlier refused request is waiting for the slot.
3. The computer's CPU is under the **Pacing CPU limit**. If the CPU can't be read, this check passes.

Otherwise the command is not run and Claude reads why: who holds the slot and for how long, or the CPU figure.
It is told to go on with other work, not to sleep or retry in a loop. When the slot frees, the first waiting
session gets a toast, a row above the prompt and a note for its Claude (the note waits for Claude's next turn;
it never starts one).

- **Background runs keep the slot.** A heavy command run in the background holds the slot until its task ends.
  chaos-guardian follows its processes. If it loses track of them, it holds the slot for the **Background hold**
  and then releases it with a notice.
- **A crashed session can't block you.** A hold whose session has ended expires; `/pace` shows each hold and its
  age.
- **You stay in charge.** `/pace allow` lets one command through now; `/pace off` stops pacing in this session.
  It is cooperative: a heavy program started some other way (a terminal of your own) is not paced, but it does
  count toward the CPU check.

## What the guardian will and won't close

It closes **only** a process that meets every one of these, checked again a moment before closing:

1. It was started by a Claude Code session (it sat in that session's process tree).
2. That session has ended, and its Claude process is gone.
3. No running Claude process has it in its tree now.
4. It is not a Claude process, and its name is not on your *Never close* list. A browser started for automation
   (headless, Playwright) is the one exception to that list.
5. It has been left over for the whole grace period, seen in several measurements in a row.
6. It is still the same process: same id, same start time, same program.

Anything under a live session is closed only when you run `/guardian close <id>` in that session. It never runs
as administrator, never closes a whole process tree at once, and never acts on files it can't fully trust: if
anything it reads looks wrong, it does nothing. Every close is written to `~/.claude/chaos-guardian/journal.jsonl`.

## Privacy

Nothing leaves your computer. chaos-guardian makes no model calls and no network requests. The shared files
hold process ids, program names, start times, CPU and memory figures. Command lines are read only to recognize
Claude's own processes and are never written to disk. Pacing records only the phrase a command matched
(`vitest`, `git push`), the project's folder name and times, in `~/.claude/chaos-guardian/heavy/`.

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
- The keeper uses about 100 MB of memory and a second of CPU at start, then almost nothing.
- Turn it off with **Count every process**. The row then marks CPU with `≈`, and `/load` says so.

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
