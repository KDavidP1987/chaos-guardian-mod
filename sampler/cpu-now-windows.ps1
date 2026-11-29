# chaos-guardian: the computer's CPU right now, for pacing (two raw counter reads one second apart). Reads only.
# Prints one JSON line: { v, idle0, stamp0, idle1, stamp1 } (PERF_100NSEC_TIMER_INV raw values as strings).
$ErrorActionPreference = 'Stop'
$a = Get-CimInstance Win32_PerfRawData_PerfOS_Processor -Filter "Name='_Total'" -Property PercentProcessorTime,Timestamp_Sys100NS
Start-Sleep -Milliseconds 1000
$b = Get-CimInstance Win32_PerfRawData_PerfOS_Processor -Filter "Name='_Total'" -Property PercentProcessorTime,Timestamp_Sys100NS
[pscustomobject]@{ v = 1; idle0 = [string]$a.PercentProcessorTime; stamp0 = [string]$a.Timestamp_Sys100NS; idle1 = [string]$b.PercentProcessorTime; stamp1 = [string]$b.Timestamp_Sys100NS } | ConvertTo-Json -Compress
