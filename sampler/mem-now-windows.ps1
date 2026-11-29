# chaos-guardian: the computer's commit charge now (RAM + page file), for the commit gate. Reads only.
# Prints one JSON line: { v, cBytes, cLimit } (byte counts as strings). Used when the keeper is not running.
$ErrorActionPreference = 'Stop'
$m = Get-CimInstance Win32_PerfRawData_PerfOS_Memory -Property CommittedBytes,CommitLimit
[pscustomobject]@{ v = 1; cBytes = [string]$m.CommittedBytes; cLimit = [string]$m.CommitLimit } | ConvertTo-Json -Compress
