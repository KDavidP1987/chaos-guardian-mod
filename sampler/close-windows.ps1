# chaos-guardian closer for Windows. Reads candidates as JSON from standard input:
#   { "mode": "orphan" | "own", "root": { "pid": n, "created": "<FILETIME ticks>" } | null,
#     "items": [ { "pid": n, "created": "<FILETIME ticks>", "name": "<image name sampled>" }, ... ] }
# Takes ONE fresh process list, then for each candidate (children before parents):
#   - the pid must still exist with the same creation time (pid reuse → skipped) and the same image name;
#   - an ancestry that cannot be walked to its end (over 40 levels) is unknown → refused;
#   - its fresh ancestry is walked, a parent counting only if created no later than the child;
#   - mode orphan: no Claude process anywhere in that ancestry; mode own: the nearest Claude ancestor is exactly root;
#   - a Claude process itself is never closed.
# Then Stop-Process -Id <pid> (one process, never its tree). Prints one JSON line: [{ pid, created, result }].
# Residual race: the time between this check and Stop-Process (milliseconds); inherent to the OS API.
$ErrorActionPreference = 'Stop'
$req = [Console]::In.ReadToEnd() | ConvertFrom-Json
$all = @{}
foreach ($p in Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate,CommandLine) {
  $created = 0
  if ($p.CreationDate) { $created = $p.CreationDate.ToFileTimeUtc() }
  $n = [string]$p.Name
  $isClaude = $n -match '^claude(\.exe)?$' -or ($n -match '^(node|bun)(\.exe)?$' -and [string]$p.CommandLine -match 'claude-code|@anthropic-ai[\\/]claude')
  $all[[int]$p.ProcessId] = [pscustomobject]@{ pid = [int]$p.ProcessId; ppid = [int]$p.ParentProcessId; name = $n; created = [int64]$created; claude = $isClaude }
}
# Returns the nearest Claude ancestor, 'none' when the chain ends (its parent is gone or younger: what an orphan is),
# or 'unknown' when the walk could not finish.
function Get-NearestClaude($proc) {
  $cur = $proc
  for ($i = 0; $i -lt 40; $i++) {
    $par = $all[$cur.ppid]
    if ($null -eq $par -or $par.pid -eq $cur.pid -or $par.created -gt $cur.created) { return 'none' }
    if ($par.claude) { return $par }
    $cur = $par
  }
  return 'unknown'
}
function Get-Depth($proc) {
  $d = 0; $cur = $proc
  while ($d -lt 40) { $par = $all[$cur.ppid]; if ($null -eq $par -or $par.pid -eq $cur.pid -or $par.created -gt $cur.created) { break }; $d++; $cur = $par }
  return $d
}
$out = @()
$items = @($req.items | ForEach-Object { $p = $all[[int]$_.pid]; [pscustomobject]@{ want = $_; proc = $p; depth = $(if ($p) { Get-Depth $p } else { 0 }) } } | Sort-Object depth -Descending)
foreach ($it in $items) {
  $w = $it.want; $p = $it.proc; $r = 'closed'
  if ($null -eq $p -or [string]$p.created -ne [string]$w.created) { $r = 'gone' }
  elseif ([string]$p.name -ne [string]$w.name) { $r = 'refused: name changed' }
  elseif ($p.claude) { $r = 'refused: claude process' }
  else {
    $near = Get-NearestClaude $p
    if ($near -is [string] -and $near -eq 'unknown') { $r = 'refused: ancestry unknown' }
    elseif ($req.mode -eq 'orphan') { if (-not ($near -is [string])) { $r = 'refused: inside a live claude tree' } }
    elseif ($req.mode -eq 'own') {
      if ($null -eq $req.root -or $near -is [string] -or $near.pid -ne [int]$req.root.pid -or [string]$near.created -ne [string]$req.root.created) { $r = 'refused: not in this session' }
    } else { $r = 'refused: unknown mode' }
  }
  if ($r -eq 'closed') {
    try { Stop-Process -Id $p.pid -Force -ErrorAction Stop } catch { $r = 'failed: ' + $_.Exception.GetType().Name }
  }
  $out += [pscustomobject]@{ pid = [int]$w.pid; created = [string]$w.created; result = $r }
}
ConvertTo-Json -InputObject @($out) -Compress -Depth 3
