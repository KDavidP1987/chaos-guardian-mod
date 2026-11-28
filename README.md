# chaos-guardian

**In development.** A Claude Code mod by [SkillEra](https://skillera.io).

Run several Claude Code sessions at once and the computer slows down, without telling you which session is to
blame. Shells, node processes, dev servers and browsers pile up, and some outlive the session that started them.
chaos-guardian shows what each session costs, and keeps the machine healthy for all of them.

- **Per-session load:** each session's share of the computer's CPU and memory, counting everything it started, at
  the last check and on average. It checks every 2 to 15 minutes, as you choose, from one shared sample so it
  costs almost nothing. Disk I/O, GPU and network are optional and hidden by default.
- **Guardian (opt-in):** watches for sustained load over 90 %. Processes left behind by sessions that have ended
  are closed for you, and every close is logged. Anything still under a live session is reported to that session
  and to you, and closed only on your yes.
- Windows and macOS. No model calls, never runs as administrator.

## Install (from the first release)

```
/plugin install chaos-guardian --marketplace KDavidP1987/chaos-guardian-mod
```

License: MIT © SkillEra IO, LLC
