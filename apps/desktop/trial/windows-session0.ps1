# Verifies that the packaged Lazurio App on Windows refuses to run in non-interactive Session 0
# (for example an S4U scheduled task "run whether the user is logged on or not"): it logs an
# actionable message to logs\main.log and exits with code 1 instead of running invisibly or hanging.
# Intended for an isolated Windows CI runner where no other Lazurio App instance is running.
#
#   windows-session0.ps1 -App "apps/desktop/release/win-unpacked/Lazurio App.exe"
param(
  [Parameter(Mandatory = $true)][string]$App
)
$ErrorActionPreference = 'Stop'
$App = (Resolve-Path $App).Path

$suffix = Get-Random -Maximum 999999
$taskName = "LazurioAppSession0Trial-$suffix"
$work = Join-Path $env:PUBLIC "lazurio-session0-trial-$suffix"
$runnerScript = Join-Path $work 'run-in-session0.ps1'
$resultFile = Join-Path $work 'result.txt'
$resultTmp = Join-Path $work 'result.tmp'

New-Item -ItemType Directory -Path $work | Out-Null

$inner = @'
param(
  [string]$AppPath,
  [string]$ResultTmp,
  [string]$ResultFile
)
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class SessionProbe {
  [DllImport("kernel32.dll")] public static extern uint GetCurrentProcessId();
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool ProcessIdToSessionId(uint pid, out uint sessionId);
  public static uint CurrentSessionId() {
    uint sid = 9999;
    ProcessIdToSessionId(GetCurrentProcessId(), out sid);
    return sid;
  }
}
"@
$sid = [SessionProbe]::CurrentSessionId()
$proc = Start-Process -FilePath $AppPath -PassThru
$exited = $proc.WaitForExit(20000)
$code = if ($exited) { $proc.ExitCode } else { -1 }
if (-not $exited) {
  try { $proc.Kill() } catch {}
}
@(
  "sessionId=$sid"
  "pid=$($proc.Id)"
  "timedOut=$(-not $exited)"
  "exitCode=$code"
  "appData=$env:APPDATA"
) | Set-Content -Path $ResultTmp -Encoding utf8
Move-Item -Path $ResultTmp -Destination $ResultFile -Force
'@
Set-Content -Path $runnerScript -Value $inner -Encoding utf8

try {
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $arg = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$runnerScript`" -AppPath `"$App`" -ResultTmp `"$resultTmp`" -ResultFile `"$resultFile`""
  $action = New-ScheduledTaskAction -Execute $psExe -Argument $arg
  $principal = New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\$env:USERNAME" -LogonType S4U
  Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Settings $settings -Force | Out-Null

  Start-ScheduledTask -TaskName $taskName

  $deadline = (Get-Date).AddSeconds(35)
  while (-not (Test-Path $resultFile) -and (Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 250
  }
  if (-not (Test-Path $resultFile)) {
    throw "S4U Session 0 task did not produce $resultFile within 35 s"
  }

  $raw = Get-Content -Path $resultFile
  Write-Host ($raw -join "`n")
  $fields = @{}
  foreach ($line in $raw) {
    $parts = $line -split '=', 2
    if ($parts.Length -eq 2) { $fields[$parts[0]] = $parts[1] }
  }

  if ($fields['sessionId'] -ne '0') {
    throw "Expected S4U task to run in Session 0, got sessionId=$($fields['sessionId'])"
  }
  if ($fields['timedOut'] -ne 'False') {
    throw "Lazurio App did not exit within 20 s in Session 0 (pid=$($fields['pid']))"
  }
  if ($fields['exitCode'] -ne '1') {
    throw "Expected exit code 1 in Session 0, got $($fields['exitCode'])"
  }

  $appPid = $fields['pid']
  $appData = $fields['appData']
  $logPath = Join-Path $appData 'Lazurio App\logs\main.log'
  if (-not (Test-Path $logPath)) {
    throw "Expected log file at $logPath"
  }

  $prefix = "[$appPid] "
  $allLines = @(Get-Content -Path $logPath)
  $pidLines = @($allLines | Where-Object { $_.StartsWith($prefix) })
  $joined = $pidLines -join "`n"
  Write-Host "--- main.log lines for PID $appPid ---"
  Write-Host $joined
  if ($pidLines.Count -eq 0) {
    Write-Host "--- main.log tail ---"
    Write-Host (($allLines | Select-Object -Last 20) -join "`n")
  }
  if ($joined -notmatch 'requires a signed-in interactive user session') {
    throw "main.log for PID $appPid did not state the interactive session requirement"
  }
  if ($joined -notmatch 'Start Lazurio App inside a signed-in user session instead\.') {
    throw "main.log for PID $appPid did not state what the operator should do"
  }

  Start-Sleep -Milliseconds 500
  $leftovers = Get-Process | Where-Object { $_.Name -match '^(Lazurio App|lazurio-tailnet|lazurio-device)$' }
  if ($leftovers) {
    $names = ($leftovers | ForEach-Object { "$($_.Name)($($_.Id))" }) -join ', '
    throw "Unexpected processes left running after Session 0 exit: $names"
  }

  Write-Host "Session 0 S4U start exited with code 1, logged guidance to main.log, and left no processes."
}
finally {
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
  Get-Process | Where-Object { $_.Name -match '^(Lazurio App|lazurio-tailnet|lazurio-device)$' } | Stop-Process -Force -ErrorAction SilentlyContinue
  Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}

exit 0
