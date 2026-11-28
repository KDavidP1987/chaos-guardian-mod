# Changelog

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
