#!/bin/sh
# chaos-guardian: the computer's CPU right now, for pacing. Reads only.
# Prints: cpuidle <percent>  (whole-machine idle over one second; the first iostat line is since boot)
iostat -n 0 -c 2 -w 1 | tail -1 | awk '{ print "cpuidle " $3 }'
