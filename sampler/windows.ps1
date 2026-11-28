# chaos-guardian sampler for Windows: one machine-wide reading, printed as one JSON line.
# Reads only (CIM). Run by the mod with: powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File windows.ps1
# Fields per process: pid, ppid, name, created (FILETIME ticks), cpu (100 ns ticks, user + kernel),
# ws (working set bytes), priv (private bytes), rd/wr (I/O bytes transferred), cmd (first 160 chars, claude/node only).
$ErrorActionPreference = 'Stop'
$procs = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate,KernelModeTime,UserModeTime,WorkingSetSize,PrivatePageCount,ReadTransferCount,WriteTransferCount,CommandLine
$os = Get-CimInstance Win32_OperatingSystem -Property TotalVisibleMemorySize,FreePhysicalMemory
$cs = Get-CimInstance Win32_ComputerSystem -Property NumberOfLogicalProcessors
$cpu = Get-CimInstance Win32_PerfRawData_PerfOS_Processor -Filter "Name='_Total'" -Property PercentProcessorTime,Timestamp_Sys100NS
$rows = foreach ($p in $procs) {
  $n = [string]$p.Name
  $cmd = $null
  if ($n -match '^(claude|node|bun)(\.exe)?$' -and $p.CommandLine) { $c = [string]$p.CommandLine; $cmd = $c.Substring(0, [Math]::Min(300, $c.Length)) }
  elseif ($n -match '^(chrome|msedge|chromium|firefox|headless_shell)(\.exe)?$' -and $p.CommandLine) {
    # Browsers: only whether automation started it, never the command line itself.
    if ([string]$p.CommandLine -match '--headless|ms-playwright|--remote-debugging|--marionette') { $cmd = 'automated' }
  }
  $created = 0
  if ($p.CreationDate) { $created = $p.CreationDate.ToFileTimeUtc() }
  ,@([int]$p.ProcessId, [int]$p.ParentProcessId, $n, [string]$created, [string]([uint64]$p.KernelModeTime + [uint64]$p.UserModeTime), [uint64]$p.WorkingSetSize, [uint64]$p.PrivatePageCount, [uint64]$p.ReadTransferCount, [uint64]$p.WriteTransferCount, $cmd)
}
[pscustomobject]@{
  v = 1
  os = 'windows'
  self = $PID
  cores = [int]$cs.NumberOfLogicalProcessors
  memTotal = [uint64]$os.TotalVisibleMemorySize * 1024
  memFree = [uint64]$os.FreePhysicalMemory * 1024
  cpuIdle = [string]$cpu.PercentProcessorTime
  cpuStamp = [string]$cpu.Timestamp_Sys100NS
  procs = @($rows)
} | ConvertTo-Json -Compress -Depth 4
