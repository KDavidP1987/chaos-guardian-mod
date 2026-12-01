# chaos-guardian 0.6 (G2; 0.5.1 R1): what a background task that was stopped left running. Reads from standard input:
#   { "mode": "close" | "list", "keys": [ "<pid>@<FILETIME ticks>", ... ], "protected": [ "<name>", ... ] }
# The keys are the stopped task's own processes, recorded while it ran. The members are the keys still alive (same
# pid and creation time) and their descendants (parent pid a member, created no earlier). A member is picked when:
#   - it is not a Claude process and has no Claude process anywhere in its ancestry (the walk ends: the stopped shell
#     is gone, so the chain breaks);
#   - its image is not a protected name (the protectedNames setting) and not conhost (it ends with its client).
# 0.5.1 picked test-runner images only; a driver such as `node scripts/mutants.mjs` then lived on and started new
# workers (12-01). 0.6 picks the whole leftover tree and closes parents first.
# Mode close: up to 3 rounds. Each round takes one fresh process list, adds descendants of present members and of
# members it closed itself (their handles stay open, so their pids cannot be reused; a worker a driver started after
# the last list is found), and closes what it picks, parents first, each one
# pinned by a handle and checked by creation time just before Kill() (never a tree kill, never a reused pid), then
# waits up to 3 s for those to exit. A round that picks nothing ends it. Mode list: one round, closes nothing.
# Prints one JSON line: [{ pid, created, name, mem, result }] with result closed | found | gone | failed: <why>. Never
# prints a command line.
$ErrorActionPreference = 'Stop'
$req = [Console]::In.ReadToEnd() | ConvertFrom-Json
$protected = @{ 'conhost' = $true }
foreach ($n in @($req.protected)) { if ($n) { $protected[([string]$n).ToLower() -replace '\.exe$', ''] = $true } }

function Get-All {
  $all = @{}
  foreach ($p in Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate,CommandLine,WorkingSetSize) {
    $created = 0
    if ($p.CreationDate) { $created = $p.CreationDate.ToFileTimeUtc() }
    $n = [string]$p.Name
    $cmd = [string]$p.CommandLine
    $isClaude = $n -match '^claude(\.exe)?$' -or ($n -match '^(node|bun)(\.exe)?$' -and $cmd -match 'claude-code|@anthropic-ai[\\/]claude')
    $all[[int]$p.ProcessId] = [pscustomobject]@{ pid = [int]$p.ProcessId; ppid = [int]$p.ParentProcessId; name = $n; created = [int64]$created; claude = $isClaude; mem = [uint64]$p.WorkingSetSize }
  }
  return $all
}
# 'none' when the chain ends (its parent is gone or younger), 'claude' on a Claude ancestor, 'unknown' past 40 levels.
function Get-Chain($all, $proc) {
  $cur = $proc
  for ($i = 0; $i -lt 40; $i++) {
    $par = $all[$cur.ppid]
    if ($null -eq $par -or $par.pid -eq $cur.pid -or $par.created -gt $cur.created) { return 'none' }
    if ($par.claude) { return 'claude' }
    $cur = $par
  }
  return 'unknown'
}
function Get-Depth($all, $proc) {
  $d = 0; $cur = $proc
  while ($d -lt 40) { $par = $all[$cur.ppid]; if ($null -eq $par -or $par.pid -eq $cur.pid -or $par.created -gt $cur.created) { break }; $d++; $cur = $par }
  return $d
}
function Test-Protected($proc) { return $protected.ContainsKey(($proc.name.ToLower() -replace '\.exe$', '')) }

# Every member seen in any round, as "<pid>@<created>" → its creation time; a child joins when its parent pid is a
# member's pid and it was created no earlier than that member.
$seen = @{}
foreach ($k in @($req.keys)) {
  $parts = ([string]$k).Split('@')
  if ($parts.Count -eq 2 -and $parts[1] -match '^\d+$') { $seen["$($parts[0])@$($parts[1])"] = [int64]$parts[1] }
}
$done = @{}
$out = @()
# Processes this script closed: pid → creation time, with their Process objects kept (open handles) until it ends.
$heldBy = @{}
$held = [System.Collections.Generic.List[object]]::new()
$rounds = if ($req.mode -eq 'close') { 3 } else { 1 }
for ($round = 0; $round -lt $rounds; $round++) {
  $all = Get-All
  $members = @{}
  foreach ($p in $all.Values) { if ($seen.ContainsKey("$($p.pid)@$($p.created)")) { $members[$p.pid] = $p } }
  # Descendants of present members; and of a member this script closed in an earlier round: its handle is still held
  # ($held), so its pid cannot have been reused, and a child naming it as parent is its own (Codex r3 #1). Never a
  # child of any other absent pid.
  $grew = $true
  for ($g = 0; $grew -and $g -lt 20 -and $members.Count -lt 400; $g++) {
    $grew = $false
    foreach ($p in $all.Values) {
      if ($members.ContainsKey($p.pid)) { continue }
      $par = $members[$p.ppid]
      $isChild = ($null -ne $par -and $par.created -le $p.created) -or ($null -eq $all[$p.ppid] -and $heldBy.ContainsKey($p.ppid) -and $heldBy[$p.ppid] -le $p.created)
      if ($isChild) { $members[$p.pid] = $p; $grew = $true }
    }
  }
  foreach ($p in $members.Values) { $seen["$($p.pid)@$($p.created)"] = $p.created }
  $picked = @($members.Values | Where-Object { -not $_.claude -and -not (Test-Protected $_) -and -not $done.ContainsKey("$($_.pid)@$($_.created)") -and (Get-Chain $all $_) -eq 'none' } | Sort-Object { Get-Depth $all $_ })
  if ($picked.Count -eq 0) { break }
  $killed = @()
  foreach ($p in $picked) {
    $done["$($p.pid)@$($p.created)"] = $true
    $r = 'found'
    if ($req.mode -eq 'close') {
      # Re-read just before closing: the pid must still be the same process (same creation time), never a later one
      # that reused the pid (code review r1 #4). Reading .Handle opens a handle, which keeps the pid from being reused
      # until this script ends; the start time is then compared (CIM gives microseconds, so within 10 ticks).
      $r = 'gone'
      try {
        $proc = Get-Process -Id $p.pid -ErrorAction Stop
        $null = $proc.Handle
        if ([math]::Abs($proc.StartTime.ToFileTimeUtc() - $p.created) -lt 10) {
          $r = 'closed'
          try { $proc.Kill(); $killed += $proc; $held.Add($proc); $heldBy[$p.pid] = $p.created } catch { $r = 'failed: ' + $_.Exception.GetType().Name }
        }
      } catch { $r = 'gone' }
    }
    $out += [pscustomobject]@{ pid = $p.pid; created = [string]$p.created; name = $p.name; mem = $p.mem; result = $r }
  }
  # Let the closed ones go before the next list, so a driver cannot slip a new worker past it.
  foreach ($k in $killed) { try { [void]$k.WaitForExit(3000) } catch { } }
}
ConvertTo-Json -InputObject @($out) -Compress -Depth 3
