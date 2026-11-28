# chaos-guardian: this session's ancestry only (a small run for session start). Same JSON shape as windows.ps1,
# with procs = this process and its ancestors (at most 12). Reads only.
$ErrorActionPreference = 'Stop'
$rows = @()
$id = $PID
for ($i = 0; $i -lt 12 -and $id -gt 0; $i++) {
  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$id" -Property ProcessId,ParentProcessId,Name,CreationDate,CommandLine
  if ($null -eq $p) { break }
  $n = [string]$p.Name
  $cmd = $null
  if ($n -match '^(claude|node|bun)(\.exe)?$' -and $p.CommandLine) { $c = [string]$p.CommandLine; $cmd = $c.Substring(0, [Math]::Min(300, $c.Length)) }
  $created = 0
  if ($p.CreationDate) { $created = $p.CreationDate.ToFileTimeUtc() }
  $rows += ,@([int]$p.ProcessId, [int]$p.ParentProcessId, $n, [string]$created, '0', 0, 0, 0, 0, $cmd)
  if ($n -match '^claude(\.exe)?$') { break }
  $id = [int]$p.ParentProcessId
}
$os = Get-CimInstance Win32_OperatingSystem -Property TotalVisibleMemorySize,FreePhysicalMemory
[pscustomobject]@{ v = 1; os = 'windows'; self = $PID; cores = [Environment]::ProcessorCount; memTotal = [uint64]$os.TotalVisibleMemorySize * 1024; memFree = [uint64]$os.FreePhysicalMemory * 1024; cpuIdle = '0'; cpuStamp = '0'; procs = @($rows) } | ConvertTo-Json -Compress -Depth 4
