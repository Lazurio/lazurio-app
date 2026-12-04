# The update test from build N to N+1 on Windows (docs/adr/0005, point 9). It installs N for the
# current user, leaves a marker in the app's data folder, starts N, waits for N's log line that the
# update is ready, quits N as the tray's Quit does (a second start with --quit), waits until N+1
# is the installed app, checks that the app stayed closed after the quit, starts N+1 and waits
# until it has opened the key N sealed with DPAPI (KeystoreCheck.ts). The marker
# must survive. It then installs N again and repeats the quit with a reopen 2 seconds later, as a
# person told to "quit and reopen" does: the installer must open N+1 by itself (QuitInstall.ts,
# build/installer.nsh). Reopens 5 and 10 seconds later, when the old app is being replaced, are
# only recorded. It then uninstalls the app, which removes the updater's cache and keeps the data
# folder. It stops only the processes it started, by their PIDs.
param(
  [Parameter(Mandatory)] [string]$InstallerN,
  [Parameter(Mandatory)] [string]$Feed,
  [Parameter(Mandatory)] [string]$ExpectedVersion,
  [int]$Port = 47123,
  [int]$TimeoutMinutes = 6
)
$ErrorActionPreference = 'Stop'
$log = Join-Path ([System.IO.Path]::GetTempPath()) 'lazurio-app-feed.log'
$server = Start-Process -FilePath (Get-Process -Id $PID).Path -PassThru -NoNewWindow `
  -RedirectStandardOutput $log `
  -ArgumentList @('-NoProfile', '-File', (Join-Path $PSScriptRoot 'serve-feed.ps1'), '-Root', $Feed, '-Port', $Port)

function Wait-Until([scriptblock]$Condition, [string]$What) {
  $deadline = (Get-Date).AddMinutes($TimeoutMinutes)
  while (-not (& $Condition)) {
    if ((Get-Date) -gt $deadline) {
      foreach ($file in @($log, (Join-Path ([System.IO.Path]::GetTempPath()) 'lazurio-app-n.log'), (Join-Path ([System.IO.Path]::GetTempPath()) 'lazurio-app-n.err'))) {
        if (Test-Path $file) { Get-Content $file | Write-Host }
      }
      throw "Timed out waiting until $What."
    }
    Start-Sleep -Seconds 2
  }
}

try {
  $install = Start-Process -FilePath $InstallerN -ArgumentList '/S' -Wait -PassThru
  if ($install.ExitCode -ne 0) { throw "The installer of N exited with $($install.ExitCode)." }
  # Where the installer put the app, as its uninstall entry says.
  $entry = Get-ChildItem -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall' |
    Get-ItemProperty | Where-Object { $_.DisplayName -like 'Lazurio App*' } | Select-Object -First 1
  if ($null -eq $entry) { throw 'The installer of N left no uninstall entry for Lazurio App.' }
  # electron-builder's entry names the app's executable in DisplayIcon ("<path>,0").
  $exe = ($entry.DisplayIcon -replace ',\d+$', '').Trim('"')
  if (-not $exe -or -not (Test-Path -LiteralPath $exe)) {
    $entry | Format-List | Out-String | Write-Host
    throw "The uninstall entry names no installed executable ($($entry.DisplayIcon))."
  }
  Write-Host "Installed: $exe"
  $before = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
  Write-Host "Installed N: $before"
  if ($before -like "$ExpectedVersion*") { throw "N already has the version of N+1." }

  # The data folder is fixed in code (main.ts, DATA_FOLDER).
  $data = Join-Path $env:APPDATA 'Lazurio App'
  New-Item -ItemType Directory -Force -Path $data | Out-Null
  $marker = Join-Path $data 'update-trial-marker.txt'
  Set-Content -LiteralPath $marker -Value 'kept'

  $appLog = Join-Path ([System.IO.Path]::GetTempPath()) 'lazurio-app-n.log'
  $app = Start-Process -FilePath $exe -PassThru -RedirectStandardOutput $appLog `
    -RedirectStandardError (Join-Path ([System.IO.Path]::GetTempPath()) 'lazurio-app-n.err')
  Write-Host "Started N, PID $($app.Id)"

  $check = Join-Path $data 'keystore-check.json'
  $checkIs = { param($Version, $Result)
    (Test-Path -LiteralPath $check) -and
      ((Get-Content -LiteralPath $check -Raw) -match ('"version":"' + [regex]::Escape($Version) + '","result":"' + $Result + '"')) }
  Wait-Until { & $checkIs '0.0.1' 'created' } 'N has sealed its check key'
  Write-Host 'N sealed its check key.'

  # Updates.ts logs this line once the update is downloaded, verified and ready to install.
  Wait-Until { (Test-Path -LiteralPath $appLog) -and (Select-String -LiteralPath $appLog -Pattern 'update ready' -Quiet) } 'N has the update ready'
  Write-Host 'N has N+1 ready.'

  # A closed window only hides the app in the notification area (Lifecycle.closeStep), so N quits
  # as with the tray's Quit: a second start with --quit asks the running app to quit, through
  # before-quit, which installs the downloaded update; the app then stays closed (Updates.ts).
  Start-Process -FilePath $exe -ArgumentList '--quit' -Wait
  Wait-Until { $app.HasExited } 'N has exited'
  Wait-Until { ((Get-Item -LiteralPath $exe -ErrorAction SilentlyContinue).VersionInfo.ProductVersion) -like "$ExpectedVersion*" } 'N+1 is installed'
  Write-Host "Installed N+1: $((Get-Item -LiteralPath $exe).VersionInfo.ProductVersion)"

  # A quit means the app stays closed: nothing starts N+1 by itself.
  Start-Sleep -Seconds 15
  if (Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }) {
    throw 'N+1 started by itself after a quit.'
  }
  Write-Host 'The app stayed closed after the quit.'
  $appN1 = Start-Process -FilePath $exe -PassThru `
    -RedirectStandardOutput (Join-Path ([System.IO.Path]::GetTempPath()) 'lazurio-app-n1.log') `
    -RedirectStandardError (Join-Path ([System.IO.Path]::GetTempPath()) 'lazurio-app-n1.err')
  Write-Host "Started N+1, PID $($appN1.Id)"

  Wait-Until { & $checkIs $ExpectedVersion 'opened' } 'N+1 has opened the key N sealed'
  Write-Host 'N+1 opened the key N sealed.'

  if (-not (Test-Path -LiteralPath $marker)) { throw 'The data folder lost its marker in the update.' }
  Write-Host 'The data folder kept its marker.'

  # N+1 quits without an update to install, and N goes back for the cycles with a reopen.
  Start-Process -FilePath $exe -ArgumentList '--quit' -Wait
  Wait-Until { $appN1.HasExited } 'N+1 has exited'

  # One quit of N with its update ready, and a start of the app $ReopenAfter seconds later. Says
  # whether a process of N+1 runs within 60 seconds of the install's end, which only the installer
  # can have started, and whether the reopened N ended.
  function Invoke-QuitWithReopen([int]$ReopenAfter) {
    $again = Start-Process -FilePath $InstallerN -ArgumentList '/S' -Wait -PassThru
    if ($again.ExitCode -ne 0) { throw "The installer of N exited with $($again.ExitCode)." }
    Wait-Until { -not (((Get-Item -LiteralPath $exe).VersionInfo.ProductVersion) -like "$ExpectedVersion*") } 'N is installed again'
    $cycleLog = Join-Path ([System.IO.Path]::GetTempPath()) "lazurio-app-n-reopen-$ReopenAfter.log"
    $n = Start-Process -FilePath $exe -PassThru -RedirectStandardOutput $cycleLog `
      -RedirectStandardError (Join-Path ([System.IO.Path]::GetTempPath()) "lazurio-app-n-reopen-$ReopenAfter.err")
    Wait-Until { (Test-Path -LiteralPath $cycleLog) -and (Select-String -LiteralPath $cycleLog -Pattern 'update ready' -Quiet) } "N has the update ready again ($ReopenAfter s)"
    Start-Process -FilePath $exe -ArgumentList '--quit' -Wait
    Wait-Until { $n.HasExited } "N has exited ($ReopenAfter s)"
    Start-Sleep -Seconds $ReopenAfter
    $reopened = $null
    try {
      $reopened = Start-Process -FilePath $exe -PassThru
      Write-Host "Reopened the app $ReopenAfter s after the quit, PID $($reopened.Id)"
    } catch {
      Write-Host "Reopening $ReopenAfter s after the quit found no app: $($_.Exception.Message)"
    }
    Wait-Until { ((Get-Item -LiteralPath $exe -ErrorAction SilentlyContinue).VersionInfo.ProductVersion) -like "$ExpectedVersion*" } "N+1 is installed ($ReopenAfter s)"
    $deadline = (Get-Date).AddSeconds(60)
    $running = @()
    while ((Get-Date) -lt $deadline -and $running.Count -eq 0) {
      Start-Sleep -Seconds 2
      $running = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe })
    }
    $reopenedEnded = ($null -eq $reopened) -or $reopened.HasExited
    $result = [pscustomobject]@{ ReopenAfter = $ReopenAfter; NewVersionRuns = $running.Count -gt 0; ReopenedEnded = $reopenedEnded }
    Write-Host ("Reopen after {0} s: N+1 runs {1}, the reopened N ended {2}" -f $ReopenAfter, $result.NewVersionRuns, $result.ReopenedEnded)
    # The app ends again for the next cycle; a run without a process asks nothing to quit.
    if ($result.NewVersionRuns) {
      Start-Process -FilePath $exe -ArgumentList '--quit' -Wait
      Wait-Until { -not (Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }) } "N+1 has quit ($ReopenAfter s)"
    }
    return $result
  }

  $twoSeconds = Invoke-QuitWithReopen 2
  if (-not $twoSeconds.NewVersionRuns) { throw 'The installer did not open N+1 after a reopen 2 s after the quit.' }
  if (-not $twoSeconds.ReopenedEnded) { throw 'The N reopened 2 s after the quit still runs.' }
  Write-Host 'A reopen 2 s after the quit ends with N+1 open, started by the installer.'
  # Only recorded: the old app's files are being replaced then, and the start may find none.
  foreach ($later in @(5, 10)) { Invoke-QuitWithReopen $later | Out-Null }

  # A real uninstall removes the app, its entry and the updater's cache, and keeps the data folder
  # (build/installer.nsh). The uninstaller hands over to a copy of itself, so the test waits for
  # its entry to go rather than for the process.
  $cache = Join-Path $env:LOCALAPPDATA 'lazurio-app-updater'
  # electron-updater may already have tidied it; the uninstall must remove whatever is there.
  New-Item -ItemType Directory -Force -Path $cache | Out-Null
  Set-Content -LiteralPath (Join-Path $cache 'update-trial-leftover.txt') -Value 'leftover'
  $uninstall = Get-ChildItem -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall' |
    Get-ItemProperty | Where-Object { $_.DisplayName -like 'Lazurio App*' } | Select-Object -First 1
  & cmd.exe /d /c $uninstall.QuietUninstallString | Write-Host
  Wait-Until { -not (Get-ChildItem -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall' |
      Get-ItemProperty | Where-Object { $_.DisplayName -like 'Lazurio App*' }) } 'the uninstall entry is gone'
  Wait-Until { -not (Test-Path -LiteralPath $exe) } 'the app is gone'
  Wait-Until { -not (Test-Path -LiteralPath $cache) } "the updater's cache is gone"
  if (-not (Test-Path -LiteralPath $marker)) { throw 'The uninstall removed the data folder.' }
  Write-Host "The uninstall removed the app and the updater's cache and kept the data folder."
  Get-Content $log | Write-Host
} finally {
  if (-not $server.HasExited) { Stop-Process -Id $server.Id }
}
