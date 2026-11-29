#!/bin/sh
# chaos-guardian: stop a terminal from typing junk when you move the mouse.
# A full-screen program (Claude Code with "tui": "fullscreen") turns mouse reporting on; if it dies without turning
# it off, every mouse move types escape codes at the prompt. This turns those modes off in the terminal it runs in:
# mouse reporting (1000, 1002, 1003, 1006, 1015), focus events (1004), bracketed paste (2004), the alternate
# screen (1049), and shows the cursor again. It changes nothing else.
# Run:  sh mouse-off.sh
printf '\033[?1000l\033[?1002l\033[?1003l\033[?1006l\033[?1015l\033[?1004l\033[?2004l\033[?1049l\033[?25h'
