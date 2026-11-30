# chaos-guardian 0.5.1 (R1): test workers left running by a background task that was stopped. Reads from standard input:
#   { "mode": "close" | "list", "keys": [ "<pid>@<FILETIME ticks>", ... ] }
# The keys are the stopped task's own processes, recorded while it ran. Takes ONE fresh process list, starts from the
# keys still alive (same pid and creation time), adds their descendants (parent pid a member, created no earlier),
# and picks a process only when all hold:
#   - node or bun image, and not a Claude process;
#   - its command line runs a test runner structurally: a script under node_modules/<runner>/ (vitest, tinypool, jest,
#     jest-worker, jest-circus, @playwright/test, playwright, playwright-core, mocha), or `--test` given to node itself;
#   - no Claude process anywhere in its ancestry, and the walk finished (the stopped shell is gone, so the chain ends).
# Mode close: Stop-Process -Id <pid> on each, children first (never a tree kill). Mode list: closes nothing.
# Prints one JSON line: [{ pid, created, name, mem, result }] with result closed | found | failed: <why>. Never prints a
# command line.
$ErrorActionPreference = 'Stop'
$req = [Console]::In.ReadToEnd() | ConvertFrom-Json
$all = @{}
foreach ($p in Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate,CommandLine,WorkingSetSize) {
  $created = 0
  if ($p.CreationDate) { $created = $p.CreationDate.ToFileTimeUtc() }
  $n = [string]$p.Name
  $cmd = [string]$p.CommandLine
  $isClaude = $n -match '^claude(\.exe)?$' -or ($n -match '^(node|bun)(\.exe)?$' -and $cmd -match 'claude-code|@anthropic-ai[\\/]claude')
  $all[[int]$p.ProcessId] = [pscustomobject]@{ pid = [int]$p.ProcessId; ppid = [int]$p.ParentProcessId; name = $n; created = [int64]$created; claude = $isClaude; cmd = $cmd; mem = [uint64]$p.WorkingSetSize }
}
function Test-Runner($proc) {
  if ($proc.name -notmatch '^(node|bun)(\.exe)?$') { return $false }
  $c = $proc.cmd -replace '\\', '/'
  if ($c -match 'node_modules/(vitest|tinypool|jest|jest-worker|jest-circus|@playwright/test|playwright|playwright-core|mocha)/') { return $true }
  # `node --test ...`: the flag given to node itself, before any script path.
  if ($c -match '^\s*"?[^"\s]*(node|bun)(\.exe)?"?\s+((--?[A-Za-z][\w-]*(=\S+)?)\s+)*--test(\s|=|$)') { return $true }
  return $false
}
# 'none' when the chain ends (its parent is gone or younger), 'claude' on a Claude ancestor, 'unknown' past 40 levels.
function Get-Chain($proc) {
  $cur = $proc
  for ($i = 0; $i -lt 40; $i++) {
    $par = $all[$cur.ppid]
    if ($null -eq $par -or $par.pid -eq $cur.pid -or $par.created -gt $cur.created) { return 'none' }
    if ($par.claude) { return 'claude' }
    $cur = $par
  }
  return 'unknown'
}
function Get-Depth($proc) {
  $d = 0; $cur = $proc
  while ($d -lt 40) { $par = $all[$cur.ppid]; if ($null -eq $par -or $par.pid -eq $cur.pid -or $par.created -gt $cur.created) { break }; $d++; $cur = $par }
  return $d
}
# The members: the keys still alive, then their descendants.
$members = @{}
foreach ($k in @($req.keys)) {
  $parts = ([string]$k).Split('@')
  if ($parts.Count -ne 2) { continue }
  $p = $all[[int]$parts[0]]
  if ($null -ne $p -and [string]$p.created -eq $parts[1]) { $members[$p.pid] = $p }
}
$grew = $true
for ($g = 0; $grew -and $g -lt 20 -and $members.Count -lt 400; $g++) {
  $grew = $false
  foreach ($p in $all.Values) {
    if ($members.ContainsKey($p.pid)) { continue }
    $par = $members[$p.ppid]
    if ($null -ne $par -and $par.created -le $p.created) { $members[$p.pid] = $p; $grew = $true }
  }
}
$picked = @($members.Values | Where-Object { -not $_.claude -and (Test-Runner $_) -and (Get-Chain $_) -eq 'none' } | Sort-Object { Get-Depth $_ } -Descending)
$out = @()
foreach ($p in $picked) {
  $r = 'found'
  if ($req.mode -eq 'close') {
    # Re-read just before closing: the pid must still be the same process (same creation time), never a later one
    # that reused the pid (code review r1 #4).
    # Reading .Handle opens a handle, which keeps the pid from being reused until this script ends; the start time is
    # then compared (CIM gives microseconds, so within 10 ticks).
    $r = 'gone'
    try {
      $proc = Get-Process -Id $p.pid -ErrorAction Stop
      $null = $proc.Handle
      if ([math]::Abs($proc.StartTime.ToFileTimeUtc() - $p.created) -lt 10) {
        $r = 'closed'
        try { $proc.Kill() } catch { $r = 'failed: ' + $_.Exception.GetType().Name }
      }
    } catch { $r = 'gone' }
  }
  $out += [pscustomobject]@{ pid = $p.pid; created = [string]$p.created; name = $p.name; mem = $p.mem; result = $r }
}
ConvertTo-Json -InputObject @($out) -Compress -Depth 3
