# chaos-guardian: deletes old crash-log files (0.3, PLAN.md › C2). One process for the whole list.
# Only a plain file whose name is a crash-log unit name, inside a chaos-guardian\logs folder, is removed; anything
# else passed in is skipped. Never recursive, never a folder.
$name = '^[A-Za-z0-9_-]{1,64}\.[a-z0-9]{1,16}(\.out\.log|\.log|\.recovered)$'
foreach ($p in $args) {
  try {
    $full = [System.IO.Path]::GetFullPath([string]$p)
    $leaf = [System.IO.Path]::GetFileName($full)
    $parent = [System.IO.Path]::GetFileName([System.IO.Path]::GetDirectoryName([System.IO.Path]::GetDirectoryName($full)))
    if ($leaf -notmatch $name -or $parent -ne 'logs') { continue }
    if (Test-Path -LiteralPath $full -PathType Leaf) { Remove-Item -LiteralPath $full -Force -ErrorAction Stop }
  } catch { }
}
exit 0
