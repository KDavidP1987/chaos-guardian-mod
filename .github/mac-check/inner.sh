#!/bin/sh
# Runs inside a stand-in "claude" process (a copy of /bin/sh named claude), as a session's tools would.
# Checks the macOS sampler and closer exactly as the Mac handoff note asks. Prints PASS/FAIL lines.
cd "$1" || exit 2
fails=0
ok() { echo "PASS $*"; }
no() { echo "FAIL $*"; fails=$((fails+1)); }
expect() { # name, want (regex), got
  if printf '%s' "$3" | grep -Eq "$2"; then ok "$1: $3"; else no "$1: want /$2/ got '$3'"; fi
}
lstart() { ps -o lstart= -p "$1" | sed 's/^ *//; s/  */ /g'; }

# 1. sampler output and timing
/usr/bin/time -p /bin/sh sampler/macos.sh > "$RUNNER_TEMP/sample.txt" 2> "$RUNNER_TEMP/time.txt"
echo "sampler timing: $(tr '\n' ' ' < "$RUNNER_TEMP/time.txt")"
for k in self cores memtotal pagesize; do
  [ "$(grep -c "^$k " "$RUNNER_TEMP/sample.txt")" = 1 ] && ok "sample has one $k line" || no "sample $k line count"
done
[ "$(grep -c '^cpuidle [0-9.]*$' "$RUNNER_TEMP/sample.txt")" = 1 ] && ok "one cpuidle line" || no "cpuidle line: $(grep '^cpuidle' "$RUNNER_TEMP/sample.txt")"
[ "$(grep -c '^vm ' "$RUNNER_TEMP/sample.txt")" -ge 3 ] && ok "vm lines: $(grep -c '^vm ' "$RUNNER_TEMP/sample.txt")" || no "vm lines"
P=$(grep -c '^P ' "$RUNNER_TEMP/sample.txt"); [ "$P" -ge 20 ] && ok "P rows: $P" || no "P rows: $P"
# ps aligns its columns, so fields are separated by one or more spaces
SHAPE='^P +[0-9]+ +[0-9]+ +[0-9]+ +[0-9:.-]+ +[A-Z][a-z]{2} +[A-Z][a-z]{2} +[0-9]{1,2} +[0-9:]{8} +[0-9]{4} +.+'
grep -E '^P ' "$RUNNER_TEMP/sample.txt" | grep -Evq "$SHAPE" \
  && no "a P row has the wrong shape: $(grep -E '^P ' "$RUNNER_TEMP/sample.txt" | grep -Ev "$SHAPE" | head -2)" \
  || ok "every P row has pid ppid rss cputime lstart comm"
A_OTHER=$(grep '^A ' "$RUNNER_TEMP/sample.txt" | awk '{print $1, $2}' | wc -l | tr -d ' ')
echo "A rows: $A_OTHER (claude/node/bun or automated browsers only)"
grep '^A ' "$RUNNER_TEMP/sample.txt" | grep -Ev '^A [0-9]+ (automated|.*(claude|node|bun).*)$' | head -3 | grep -q . && no "an A row for another program" || ok "A rows only for claude/node/bun/automated"

# 2. parse + root discovery through the mod's own code
node "$1/.github/mac-check/parse.mts" "$1" "$RUNNER_TEMP/sample.txt" || fails=$((fails+1))

# 4. closer, on disposable processes only
CL=$PPID
sleep 300 & S1=$!; sleep 0.3
out=$(printf 'mode orphan\nitem %s %s sleep\n' $S1 "$(lstart $S1)" | /bin/sh sampler/close-macos.sh)
expect "in-tree refused" "^$S1 refused: inside a live claude tree$" "$out"
out=$(printf 'mode orphan\nitem %s %s notsleep\n' $S1 "$(lstart $S1)" | /bin/sh sampler/close-macos.sh)
expect "name changed refused" "^$S1 refused: name changed$" "$out"
out=$(printf 'mode orphan\nitem %s Mon Jan 1 00:00:00 2001 sleep\n' $S1 | /bin/sh sampler/close-macos.sh)
expect "wrong start time gone" "^$S1 gone$" "$out"
out=$(printf 'mode own %s %s\nitem %s %s sleep\n' 1 "$(lstart 1)" $S1 "$(lstart $S1)" | /bin/sh sampler/close-macos.sh)
expect "own mode, wrong root refused" "^$S1 refused: not in this session$" "$out"
out=$(printf 'mode orphan\nitem %s %s claude\n' $CL "$(lstart $CL)" | /bin/sh sampler/close-macos.sh)
expect "a claude process refused" "^$CL refused: claude process$" "$out"
kill -0 $CL 2>/dev/null && ok "stand-in claude still alive" || no "stand-in claude was killed"
out=$(printf 'mode own %s %s\nitem %s %s sleep\n' $CL "$(lstart $CL)" $S1 "$(lstart $S1)" | /bin/sh sampler/close-macos.sh)
expect "own mode, this session's process closed" "^$S1 closed$" "$out"
sleep 0.5; ps -p $S1 > /dev/null 2>&1 && no "own-mode sleep still running" || ok "own-mode sleep is gone"
O=$(sh -c 'sleep 300 > /dev/null 2>&1 & echo $!'); sleep 1
echo "orphan $O parent now: $(ps -o ppid= -p $O | tr -d ' ')"
out=$(printf 'mode orphan\nitem %s %s sleep\n' $O "$(lstart $O)" | /bin/sh sampler/close-macos.sh)
expect "true orphan closed" "^$O closed$" "$out"
sleep 0.5; ps -p $O > /dev/null 2>&1 && no "orphan still running" || ok "orphan is gone"
kill $S1 $O 2>/dev/null
echo "inner failures: $fails"
exit $fails
