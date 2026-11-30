# chaos-guardian 0.5.1 (R1): the processes of ONE background task, for linking left-over test workers to the task
# that was stopped. Reads from standard input:
#   { "rootPid": n, "rootCreated": "<FILETIME ticks>", "since": "<FILETIME ticks>", "until": "<FILETIME ticks>",
#     "needles": [ "<text>", ... ] }   (a shell created outside since..until is not this call's)
# Claude Code runs each Bash call in its own shell, a direct child of the session's Claude process, whose command
# line carries the command's text. This takes one process list and finds the direct children of the root (same pid
# and creation time) that are shells (bash, sh, pwsh, powershell, cmd), were created at or after `since`, and whose
# command line contains one of the needles. Exactly one match: prints { "keys": [ shell, its descendants ] } as
# "<pid>@<FILETIME ticks>". None or several: { "keys": [], "matches": n } (the task cannot be told apart).
# Reads processes only; never prints a command line.
$ErrorActionPreference = 'Stop'
$req = [Console]::In.ReadToEnd() | ConvertFrom-Json
$all = @{}
foreach ($p in Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate,CommandLine) {
  $created = 0
  if ($p.CreationDate) { $created = $p.CreationDate.ToFileTimeUtc() }
  $all[[int]$p.ProcessId] = [pscustomobject]@{ pid = [int]$p.ProcessId; ppid = [int]$p.ParentProcessId; name = [string]$p.Name; created = [int64]$created; cmd = [string]$p.CommandLine }
}
$root = $all[[int]$req.rootPid]
$since = [int64]$req.since
# Started after the call returned: another call's shell. Absent: no upper bound.
$until = [int64]::MaxValue
if ($null -ne $req.until) { $until = [int64]$req.until }
$needles = @($req.needles | Where-Object { $_ -is [string] -and $_.Length -ge 8 })
if ($null -eq $root -or [string]$root.created -ne [string]$req.rootCreated -or $needles.Count -eq 0) {
  ConvertTo-Json -InputObject @{ keys = @(); matches = 0 } -Compress
  exit 0
}
$shells = @($all.Values | Where-Object {
  $_.ppid -eq $root.pid -and $_.created -ge $since -and $_.created -le $until -and $_.created -ge $root.created -and $_.name -match '^(bash|sh|pwsh|powershell|cmd)(\.exe)?$' -and
  $(foreach ($n in $needles) { if ($_.cmd.Contains($n)) { $true; break } })
})
if ($shells.Count -ne 1) {
  ConvertTo-Json -InputObject @{ keys = @(); matches = $shells.Count } -Compress
  exit 0
}
$members = @{ $shells[0].pid = $shells[0] }
$grew = $true
for ($g = 0; $grew -and $g -lt 20 -and $members.Count -lt 400; $g++) {
  $grew = $false
  foreach ($p in $all.Values) {
    if ($members.ContainsKey($p.pid)) { continue }
    $par = $members[$p.ppid]
    if ($null -ne $par -and $par.created -le $p.created) { $members[$p.pid] = $p; $grew = $true }
  }
}
$keys = @($members.Values | ForEach-Object { "$($_.pid)@$($_.created)" })
ConvertTo-Json -InputObject @{ keys = $keys; matches = 1 } -Compress
