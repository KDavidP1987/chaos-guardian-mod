# chaos-guardian: the process table (pid, parent, name, creation) for pacing's background checks. Reads only.
# Same JSON shape as windows.ps1, with CPU, memory and I/O left at zero and no command lines, so it is cheaper.
$ErrorActionPreference = 'Stop'
$procs = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate
$rows = foreach ($p in $procs) {
  $created = 0
  if ($p.CreationDate) { $created = $p.CreationDate.ToFileTimeUtc() }
  ,@([int]$p.ProcessId, [int]$p.ParentProcessId, [string]$p.Name, [string]$created, '0', 0, 0, 0, 0, $null)
}
[pscustomobject]@{ v = 1; os = 'windows'; self = $PID; cores = [Environment]::ProcessorCount; memTotal = 1; memFree = 0; cpuIdle = '0'; cpuStamp = '0'; procs = @($rows) } | ConvertTo-Json -Compress -Depth 4
