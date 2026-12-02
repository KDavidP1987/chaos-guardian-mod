#!/bin/sh
# chaos-guardian sampler for macOS: one machine-wide reading as plain lines. Reads only.
# Run by the mod with: /bin/sh macos.sh
#   self <pid>                     this shell's pid (the mod walks up to its Claude process)
#   cores <n> · memtotal <bytes> · pagesize <bytes> · boot <kern.boottime>
#   vm <name>: <pages>             vm_stat lines
#   cpuidle <percent>              whole-machine idle over one second (iostat)
#   P <pid> <ppid> <rss KB> <cputime> <lstart: 5 words> <comm>
#   A <pid> <args>                 command lines of claude/node/bun processes only (kept in memory, never written)
echo "self $$"
echo "cores $(sysctl -n hw.logicalcpu)"
echo "memtotal $(sysctl -n hw.memsize)"
echo "pagesize $(sysctl -n hw.pagesize)"
# 0.7.2 (P3): when the computer started: "{ sec = <epoch s>, usec = <us> } <date>".
echo "boot $(sysctl -n kern.boottime)"
vm_stat | sed -n 's/^Pages \([^:]*\):[[:space:]]*\([0-9]*\)\.*$/vm \1: \2/p'
# Whole-machine CPU idle % over one second (the second iostat line; the first is since boot). Columns: us sy id ...
iostat -n 0 -c 2 -w 1 | tail -1 | awk '{ print "cpuidle " $3 }'
ps -A -o pid=,ppid=,rss=,cputime=,lstart=,comm= | sed 's/^ */P /'
ps -A -o pid=,args= | awk '{ n = $2; sub(/.*\//, "", n); if (n ~ /^(claude|node|bun)$/) { print "A " $0 } else if ($0 ~ /--headless|ms-playwright|--remote-debugging|--marionette/) { print "A " $1 " automated" } }' | sed 's/^A  */A /'
