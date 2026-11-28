#!/bin/sh
# chaos-guardian closer for macOS. Reads candidates from standard input, one per line:
#   mode orphan | mode own <rootpid> <rootlstart, 5 words>
#   item <pid> <lstart, 5 words> <name as sampled, may hold spaces>
# For each item (children before parents), against a FRESH ps:
#   - pid + start time must match (pid reuse → gone) and the program name must be the one sampled (exec → refused);
#   - the ancestry is walked, a parent counting only if it started no later than the child. It ends when the parent is
#     gone or younger (what an orphan is); a walk that cannot finish (over 40 levels, unreadable times) → refused;
#   - mode orphan: no Claude process in it; mode own: the nearest Claude ancestor is exactly the root;
#   - never a Claude process, never a process group.
# TERM, wait up to 3 s, then KILL only after pid + start time are checked again. Prints: <pid> <result>.
mode=""; rootpid=""; rootstart=""; items=""
while IFS= read -r line; do
  set -- $line
  case "$1" in
    mode) mode="$2"; if [ "$2" = own ]; then rootpid="$3"; shift 3; rootstart="$*"; fi ;;
    item) items="$items
$line" ;;
  esac
done
# macOS 26 pads lstart with trailing spaces: trim both ends, or a live process reads as gone (mac-check 11-28).
start_of() { ps -o lstart= -p "$1" 2>/dev/null | sed 's/^ *//; s/ *$//; s/  */ /g'; }
name_of() { ps -o comm= -p "$1" 2>/dev/null | sed 's/^ *//; s/ *$//; s#.*/##; s/  */ /g'; }
S=$(ps -A -o pid=,ppid=,lstart= | sed 's/^ *//; s/  */ /g'
    ps -A -o pid=,args= | awk '{ n=$2; sub(/.*\//,"",n); if (n=="claude" || ((n=="node" || n=="bun") && $0 ~ /claude-code|@anthropic-ai\/claude/)) print "C " $1 }')
row() { printf '%s\n' "$S" | awk -v p="$1" '$1==p { print; exit }'; }
isclaude() { printf '%s\n' "$S" | awk -v p="$1" '$1=="C" && $2==p { f=1 } END { exit !f }'; }
epoch() { date -j -f "%a %b %d %T %Y" "$*" +%s 2>/dev/null || echo 0; }
# Prints "<pid> <start>" of the nearest Claude ancestor, "none" when the chain ends, "unknown" when it cannot finish.
nearest() {
  cur="$1"; i=0
  while [ $i -lt 40 ]; do
    r=$(row "$cur"); [ -z "$r" ] && { echo unknown; return; }
    set -- $r; pp=$2; cs=$(epoch $3 $4 $5 $6 $7)
    [ "$cs" -gt 0 ] || { echo unknown; return; }
    pr=$(row "$pp"); [ -z "$pr" ] && { echo none; return; }
    set -- $pr; ps_=$(epoch $3 $4 $5 $6 $7)
    [ "$ps_" -gt 0 ] || { echo unknown; return; }
    [ "$ps_" -gt "$cs" ] && { echo none; return; }
    [ "$pp" = "$cur" ] && { echo none; return; }
    if isclaude "$pp"; then echo "$pp $3 $4 $5 $6 $7"; return; fi
    cur="$pp"; i=$((i+1))
  done
  echo unknown
}
depth() { cur="$1"; d=0; while [ $d -lt 40 ]; do r=$(row "$cur"); [ -z "$r" ] && break; set -- $r; [ -z "$(row "$2")" ] && break; [ "$2" = "$cur" ] && break; cur="$2"; d=$((d+1)); done; echo $d; }
printf '%s\n' "$items" | while IFS= read -r line; do [ -n "$line" ] || continue; set -- $line; echo "$(depth "$2") $line"; done | sort -rn | while IFS= read -r line; do
  set -- $line; pid="$3"; want="$4 $5 $6 $7 $8"; shift 8; wantname="$*"
  have=$(start_of "$pid")
  if [ -z "$have" ] || [ "$have" != "$want" ]; then echo "$pid gone"; continue; fi
  [ "$(name_of "$pid")" = "$wantname" ] || { echo "$pid refused: name changed"; continue; }
  if isclaude "$pid"; then echo "$pid refused: claude process"; continue; fi
  near=$(nearest "$pid")
  [ "$near" = unknown ] && { echo "$pid refused: ancestry unknown"; continue; }
  if [ "$mode" = orphan ]; then [ "$near" = none ] || { echo "$pid refused: inside a live claude tree"; continue; }
  elif [ "$mode" = own ]; then [ "$near" = "$rootpid $rootstart" ] || { echo "$pid refused: not in this session"; continue; }
  else echo "$pid refused: unknown mode"; continue; fi
  [ "$(start_of "$pid")" = "$want" ] || { echo "$pid gone"; continue; }
  kill -TERM "$pid" 2>/dev/null || { echo "$pid failed: term"; continue; }
  n=0; while [ $n -lt 6 ] && [ "$(start_of "$pid")" = "$want" ]; do sleep 0.5; n=$((n+1)); done
  if [ "$(start_of "$pid")" = "$want" ]; then kill -KILL "$pid" 2>/dev/null && echo "$pid closed" || echo "$pid failed: kill"; else echo "$pid closed"; fi
done
