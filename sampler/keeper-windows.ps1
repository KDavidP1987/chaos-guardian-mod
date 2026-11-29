# chaos-guardian job keeper for Windows: one per session, for the session's life.
# Run by the mod with: powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File keeper-windows.ps1 <rootPid> <rootCreated> <everySec>
#
# Puts the session's Claude process and its current descendants into a Windows job object. It sets no limits and
# no kill-on-close; the job only counts. 0.4: by default it does NOT allow breakaway. Git Bash (which runs Claude's
# Bash commands) starts git, npm, node and tests with CREATE_BREAKAWAY_FROM_JOB whenever the job allows it, which
# left most of a session's work uncounted (measured 11-29: a test run of ~4 cores credited to no session). Without
# the permission Git Bash does not ask and its children start normally inside the job. <AllowBreakaway> 1 restores
# 0.3 behaviour, for a program that insists on leaving. Every process the session starts afterwards joins the job by itself, also
# when its parent shell exits. Windows then totals the CPU time of every member, ended ones included, which
# a periodic process list cannot see. The keeper holds the job's only handle: a job lives only while a handle is
# open, so the keeper stays for the session's life and ends when the root process ends.
#
# Prints one JSON line every <everySec> seconds:
#   { v: 1, t: "<FILETIME now>", cpu: "<100 ns, user + kernel, all members ever>", active: n, members: n, ws: bytes,
#     assigned: n, failed: n, pids: [current member pids], unread: [members whose working set could not be read] }
# On a failure before the first line: { v: 1, error: "<what>" }, exit code 1. Reads processes; changes nothing else.
param([int]$RootPid, [string]$RootCreated, [int]$EverySec = 15, [int]$AllowBreakaway = 0)
$ErrorActionPreference = 'Stop'

function Stop-Keeper([string]$why) {
  [Console]::Out.WriteLine((@{ v = 1; error = $why } | ConvertTo-Json -Compress))
  exit 1
}

if ($RootPid -le 0 -or $RootCreated -notmatch '^\d+$') { Stop-Keeper 'bad arguments' }
$EverySec = [Math]::Min(300, [Math]::Max(5, $EverySec))

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ChaosGuardianJob {
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] public static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool QueryInformationJobObject(IntPtr job, int infoClass, byte[] info, int length, out int returned);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool K32GetProcessMemoryInfo(IntPtr process, byte[] counters, int size);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits info, int length);

  [StructLayout(LayoutKind.Sequential)] public struct BasicLimits {
    public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit;
    public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)] public struct IoCounters {
    public ulong ReadOperationCount; public ulong WriteOperationCount; public ulong OtherOperationCount;
    public ulong ReadTransferCount; public ulong WriteTransferCount; public ulong OtherTransferCount;
  }
  [StructLayout(LayoutKind.Sequential)] public struct ExtendedLimits {
    public BasicLimits Basic; public IoCounters Io; public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;
  }

  // JOB_OBJECT_LIMIT_BREAKAWAY_OK, and nothing else: a program that asks to leave the job (CREATE_BREAKAWAY_FROM_JOB)
  // still starts, as it would without the job. Without it, such a program would fail to start. No limit is set.
  public static bool AllowBreakaway(IntPtr job) {
    ExtendedLimits info = new ExtendedLimits();
    info.Basic.LimitFlags = 0x00000800;
    return SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(typeof(ExtendedLimits)));
  }

  // A member's working set, read through one handle that is first checked to be in the job: a pid reused
  // between listing the members and reading them is another process, not in this job, and counts 0.
  // -1: it could not be read (access denied): the mod then uses its sampled figure for that process.
  public static long MemberWorkingSet(IntPtr job, int pid) {
    IntPtr h = OpenProcess(0x1000, false, pid);  // PROCESS_QUERY_LIMITED_INFORMATION
    if (h == IntPtr.Zero) return -1;
    try {
      bool inJob;
      if (!IsProcessInJob(h, job, out inJob)) return -1;
      if (!inJob) return 0;
      // PROCESS_MEMORY_COUNTERS: cb, PageFaultCount (DWORDs), then SIZE_T PeakWorkingSetSize, WorkingSetSize.
      int ptr = IntPtr.Size;
      byte[] c = new byte[8 + 8 * ptr];
      BitConverter.GetBytes(c.Length).CopyTo(c, 0);
      if (!K32GetProcessMemoryInfo(h, c, c.Length)) return -1;
      return ptr == 8 ? (long)BitConverter.ToUInt64(c, 8 + ptr) : (long)BitConverter.ToUInt32(c, 8 + ptr);
    } finally { CloseHandle(h); }
  }
}
'@

# One fresh process list: pid → { ppid, created ticks }.
$all = @{}
foreach ($p in Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate) {
  $c = 0
  if ($p.CreationDate) { $c = $p.CreationDate.ToFileTimeUtc() }
  $all[[int]$p.ProcessId] = [pscustomobject]@{ pid = [int]$p.ProcessId; ppid = [int]$p.ParentProcessId; created = [int64]$c }
}
$root = $all[$RootPid]
# The root must be the same process the mod found (a reused pid is a different process).
if ($null -eq $root -or [string]$root.created -ne $RootCreated) { Stop-Keeper 'root not running' }

# The root and its current descendants, each parent no younger than its child. Later children join on their own.
$members = [System.Collections.Generic.List[object]]::new()
$members.Add($root)
$seen = @{ $RootPid = $true }
for ($i = 0; $i -lt $members.Count; $i++) {
  $parent = $members[$i]
  foreach ($q in $all.Values) {
    if ($q.ppid -eq $parent.pid -and -not $seen.ContainsKey($q.pid) -and ($parent.created -eq 0 -or $q.created -eq 0 -or $parent.created -le $q.created)) {
      $seen[$q.pid] = $true
      $members.Add($q)
    }
  }
}

$job = [ChaosGuardianJob]::CreateJobObjectW([IntPtr]::Zero, "Local\chaos-guardian-$RootPid-$RootCreated")
if ($job -eq [IntPtr]::Zero) { Stop-Keeper "job not created ($([Runtime.InteropServices.Marshal]::GetLastWin32Error()))" }
# Opt-in (0.3 behaviour): set before anything joins.
if ($AllowBreakaway -eq 1 -and -not [ChaosGuardianJob]::AllowBreakaway($job)) { [void][ChaosGuardianJob]::CloseHandle($job); Stop-Keeper "breakaway not allowed ($([Runtime.InteropServices.Marshal]::GetLastWin32Error()))" }
$assigned = 0
$failed = 0
$rootIn = $false
foreach ($m in $members) {
  # PROCESS_SET_QUOTA | PROCESS_TERMINATE: the rights AssignProcessToJobObject needs. Nothing is terminated.
  $h = [ChaosGuardianJob]::OpenProcess(0x0101, $false, $m.pid)
  if ($h -eq [IntPtr]::Zero) { $failed++; continue }
  if ([ChaosGuardianJob]::AssignProcessToJobObject($job, $h)) {
    $assigned++
    if ($m.pid -eq $RootPid) { $rootIn = $true }
  } else { $failed++ }
  [void][ChaosGuardianJob]::CloseHandle($h)
}
if (-not $rootIn) { Stop-Keeper 'root not assigned' }

$basic = New-Object byte[] 48
$list = New-Object byte[] (8 + 8 * 8192)
while ($true) {
  # The session ended: the root is gone or its pid now names a younger process.
  $r = Get-CimInstance Win32_Process -Filter "ProcessId=$RootPid" -Property CreationDate
  if ($null -eq $r -or [string]$r.CreationDate.ToFileTimeUtc() -ne $RootCreated) { break }
  $n = 0
  if (-not [ChaosGuardianJob]::QueryInformationJobObject($job, 1, $basic, $basic.Length, [ref]$n)) { break }
  # JOBOBJECT_BASIC_ACCOUNTING_INFORMATION (48 bytes on x86 and x64): TotalUserTime 0, TotalKernelTime 8,
  # ThisPeriod user 16 and kernel 24, TotalPageFaultCount 32, TotalProcesses 36, ActiveProcesses 40, terminated 44.
  $cpu = [uint64][BitConverter]::ToInt64($basic, 0) + [uint64][BitConverter]::ToInt64($basic, 8)
  $active = [BitConverter]::ToUInt32($basic, 40)
  $ws = [uint64]0
  $count = 0
  $pids = [System.Collections.Generic.List[int]]::new()
  $unread = [System.Collections.Generic.List[int]]::new()
  # JOBOBJECT_BASIC_PROCESS_ID_LIST: NumberOfAssignedProcesses 0, NumberOfProcessIdsInList 4, then ULONG_PTR ids
  # (8 bytes in 64-bit PowerShell, 4 in 32-bit).
  if ([ChaosGuardianJob]::QueryInformationJobObject($job, 3, $list, $list.Length, [ref]$n)) {
    $count = [BitConverter]::ToUInt32($list, 4)
    $size = [IntPtr]::Size
    for ($i = 0; $i -lt $count; $i++) {
      $id = if ($size -eq 8) { [int][BitConverter]::ToUInt64($list, 8 + 8 * $i) } else { [int][BitConverter]::ToUInt32($list, 8 + 4 * $i) }
      $pids.Add($id)
      $one = [ChaosGuardianJob]::MemberWorkingSet($job, $id)
      if ($one -lt 0) { $unread.Add($id) } else { $ws += [uint64]$one }
    }
  }
  # The computer's raw CPU counters, so pacing can tell the CPU now without a run of its own (one small read).
  $mIdle = $null
  $mStamp = $null
  try {
    $m = Get-CimInstance Win32_PerfRawData_PerfOS_Processor -Filter "Name='_Total'" -Property PercentProcessorTime,Timestamp_Sys100NS
    $mIdle = [string]$m.PercentProcessorTime
    $mStamp = [string]$m.Timestamp_Sys100NS
  } catch { }
  # Commit (RAM + page file) for the 0.3 commit gate and warning: plain byte counts, ~20 ms (Raw, not Formatted).
  $cBytes = $null
  $cLimit = $null
  try {
    $mem = Get-CimInstance Win32_PerfRawData_PerfOS_Memory -Property CommittedBytes,CommitLimit
    $cBytes = [string]$mem.CommittedBytes
    $cLimit = [string]$mem.CommitLimit
  } catch { }
  $line = @{ v = 1; t = [string][DateTime]::UtcNow.ToFileTimeUtc(); cpu = [string]$cpu; active = [int]$active; members = [int]$count; ws = $ws; assigned = $assigned; failed = $failed; pids = @($pids); unread = @($unread); mIdle = $mIdle; mStamp = $mStamp; cBytes = $cBytes; cLimit = $cLimit }
  # A closed pipe (the session is gone) throws here and ends the keeper.
  [Console]::Out.WriteLine(($line | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
  Start-Sleep -Seconds $EverySec
}
[void][ChaosGuardianJob]::CloseHandle($job)
