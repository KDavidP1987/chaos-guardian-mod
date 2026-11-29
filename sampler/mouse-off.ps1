# chaos-guardian: stop a terminal from typing junk when you move the mouse.
# A full-screen program (Claude Code with "tui": "fullscreen") turns mouse reporting on; if it dies without turning
# it off, every mouse move types escape codes at the prompt. This turns those modes off in the terminal it runs in:
# mouse reporting (1000, 1002, 1003, 1006, 1015), focus events (1004), bracketed paste (2004), the alternate
# screen (1049), and shows the cursor again. It changes nothing else.
# Run:  powershell -NoProfile -File mouse-off.ps1
$e = [char]27
[Console]::Write("$e[?1000l$e[?1002l$e[?1003l$e[?1006l$e[?1015l$e[?1004l$e[?2004l$e[?1049l$e[?25h")
