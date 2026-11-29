#!/bin/sh
# chaos-guardian: memory pressure now, for the commit gate (macOS has no commit limit). Reads only.
# Prints:  free <percent>          (memory_pressure's system-wide memory free percentage)
#          swap <usedMB> <totalMB> (from sysctl vm.swapusage)
memory_pressure -Q 2>/dev/null | awk -F': *' '/free percentage/ { gsub(/%/, "", $2); print "free " $2 }'
sysctl -n vm.swapusage 2>/dev/null | awk '{ for (i = 1; i <= NF; i++) { if ($i == "total") t = $(i + 2); if ($i == "used") u = $(i + 2) } gsub(/M/, "", t); gsub(/M/, "", u); if (t != "") print "swap " u " " t }'
