# The isolated acceptance of a signed stable candidate for Windows (docs/signing.md), on a clean
# runner without the signing identity. Every app here reads its updates from a feed on the loopback
# (serve-feed.ps1). Only this runner's installed test copies have their app-update.yml pointed at
# it; the candidate's files are never changed. It proves, each from a clean install:
#   1. the public stable before it updates to the candidate, keeping the data folder;
#   2. each given nightly updates to it once the person chose Stable (updates.json), keeping data;
#   3. the candidate refuses a newer update that is unsigned, and one validly signed by another
#      publisher, each with electron-updater's ERR_UPDATER_INVALID_SIGNATURE, and stays itself.
# It stops only the processes it started, by their PIDs.
param(
  [Parameter(Mandatory)] [string]$Candidate,
  [Parameter(Mandatory)] [string]$CandidateFeed,
  [Parameter(Mandatory)] [string]$CandidateVersion,
  [Parameter(Mandatory)] [string]$Stable,
  [Parameter(Mandatory)] [string[]]$Nightlies,
  [Parameter(Mandatory)] [string]$Unsigned,
  [Parameter(Mandatory)] [string]$ForeignSigned,
  [int]$Port = 47123,
  [int]$TimeoutMinutes = 6
)
$ErrorActionPreference = 'Stop'
$temp = [System.IO.Path]::GetTempPath()
$data = Join-Path $env:APPDATA 'Lazurio App'
$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
$script:started = [System.Collections.Generic.List[System.Diagnostics.Process]]::new()

function Wait-Until([scriptblock]$Condition, [string]$What, [string[]]$Logs = @()) {
  $deadline = (Get-Date).AddMinutes($TimeoutMinutes)
  while (-not (& $Condition)) {
    if ((Get-Date) -gt $deadline) {
      foreach ($file in $Logs) { if (Test-Path -LiteralPath $file) { Get-Content -LiteralPath $file | Write-Host } }
      throw "Timed out waiting until $What."
    }
    Start-Sleep -Seconds 2
  }
}

function Get-Entry {
  Get-ChildItem -Path $uninstallKey | Get-ItemProperty |
    Where-Object { $_.DisplayName -like 'Lazurio App*' } | Select-Object -First 1
}

function Install-App([string]$Installer) {
  $install = Start-Process -FilePath $Installer -ArgumentList '/S' -Wait -PassThru
  if ($install.ExitCode -ne 0) { throw "$Installer exited with $($install.ExitCode)." }
  $entry = Get-Entry
  if ($null -eq $entry) { throw "$Installer left no uninstall entry." }
  $exe = ($entry.DisplayIcon -replace ',\d+$', '').Trim('"')
  if (-not (Test-Path -LiteralPath $exe)) { throw "No installed executable at $exe." }
  $exe
}

function Uninstall-App {
  $entry = Get-Entry
  if ($null -eq $entry) { return }
  & cmd.exe /d /c $entry.QuietUninstallString | Write-Host
  Wait-Until { $null -eq (Get-Entry) } 'the uninstall entry is gone'
  # A test starts from a clean runner each time: no data folder and no updater cache are left.
  Remove-Item -LiteralPath $data -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath (Join-Path $env:LOCALAPPDATA 'lazurio-app-updater') -Recurse -Force -ErrorAction SilentlyContinue
}

function Version-Of([string]$Exe) { (Get-Item -LiteralPath $Exe).VersionInfo.ProductVersion }

# The test copy reads its updates from the loopback instead of GitHub. publisherName, if the copy
# has one, stays as it is, so the copy checks signatures exactly as the shipped app does.
function Set-LoopbackFeed([string]$Exe) {
  $config = Join-Path (Split-Path -Parent $Exe) 'resources\app-update.yml'
  $lines = Get-Content -LiteralPath $config | Where-Object { $_ -notmatch '^(provider|owner|repo|url|host|protocol):' }
  Set-Content -LiteralPath $config -Value (@('provider: generic', "url: http://127.0.0.1:$Port/") + $lines)
}

function Start-Feed([string]$Root, [string]$Name) {
  $process = Start-Process -FilePath (Get-Process -Id $PID).Path -PassThru -NoNewWindow `
    -RedirectStandardOutput (Join-Path $temp "feed-$Name.log") `
    -ArgumentList @('-NoProfile', '-File', (Join-Path $PSScriptRoot 'serve-feed.ps1'), '-Root', $Root, '-Port', $Port)
  $script:started.Add($process)
  $process
}

function Start-App([string]$Exe, [string]$Name) {
  $process = Start-Process -FilePath $Exe -PassThru `
    -RedirectStandardOutput (Join-Path $temp "$Name.log") -RedirectStandardError (Join-Path $temp "$Name.err")
  $script:started.Add($process)
  $process
}

function Stop-Started {
  foreach ($process in $script:started) { if (-not $process.HasExited) { Stop-Process -Id $process.Id -Force } }
  $script:started.Clear()
}

function Quit-App([string]$Exe, [System.Diagnostics.Process]$App) {
  Start-Process -FilePath $Exe -ArgumentList '--quit' -Wait
  Wait-Until { $App.HasExited } 'the app has quit'
}

function Logs-Of([string]$Name) { @((Join-Path $temp "$Name.log"), (Join-Path $temp "$Name.err")) }

function Find-In([string]$Name, [string]$Pattern) {
  $files = Logs-Of $Name | Where-Object { Test-Path -LiteralPath $_ }
  $files.Count -gt 0 -and (Select-String -LiteralPath $files -Pattern $Pattern -SimpleMatch -Quiet)
}

# From an installed earlier build to the candidate, as a person's app updates: it finds the
# candidate, downloads and checks it, and installs it at the next start; the data folder stays.
function Test-UpdateToCandidate([string]$From, [string]$Name, [bool]$ChooseStable) {
  Uninstall-App
  $exe = Install-App $From
  $before = Version-Of $exe
  Write-Host "$Name installed: $before"
  New-Item -ItemType Directory -Force -Path $data | Out-Null
  $marker = Join-Path $data 'signed-acceptance-marker.txt'
  Set-Content -LiteralPath $marker -Value 'kept'
  if ($ChooseStable) {
    # The file the app writes when a person chooses Stable in App status (UpdateChannel.ts).
    Set-Content -LiteralPath (Join-Path $data 'updates.json') -Value "{`n  `"channel`": `"latest`"`n}"
  }
  Set-LoopbackFeed $exe
  $null = Start-Feed $CandidateFeed $Name
  try {
    $app = Start-App $exe "$Name-n"
    Wait-Until { Find-In "$Name-n" 'update ready' } "$Name has the candidate ready" (Logs-Of "$Name-n")
    Quit-App $exe $app
    $start = Start-App $exe "$Name-start"
    Wait-Until { $start.HasExited } "the start of $Name has ended for the installer" (Logs-Of "$Name-start")
    Wait-Until { (Version-Of $exe) -like "$CandidateVersion*" } "$Name has become the candidate" (Logs-Of "$Name-start")
    if (-not (Test-Path -LiteralPath $marker)) { throw "$Name lost its data folder in the update." }
    Write-Host "$Name updated to $(Version-Of $exe) and kept its data folder."
  } finally {
    Stop-Started
  }
}

# A newer version offered to the installed candidate, whose file it must refuse by its signature.
function Test-Refusal([string]$Offered, [string]$Name) {
  Uninstall-App
  $exe = Install-App $Candidate
  $config = Join-Path (Split-Path -Parent $exe) 'resources\app-update.yml'
  if (-not (Select-String -LiteralPath $config -Pattern '^publisherName:' -Quiet)) {
    throw 'The installed candidate names no publisher, so it would not check an update.'
  }
  Set-LoopbackFeed $exe
  $root = Join-Path $temp "feed-$Name"
  New-Item -ItemType Directory -Force -Path $root | Out-Null
  $file = 'Lazurio-App-Setup-0.1.99.exe'
  Copy-Item -LiteralPath $Offered -Destination (Join-Path $root $file)
  $bytes = [System.IO.File]::ReadAllBytes((Join-Path $root $file))
  $sha512 = [Convert]::ToBase64String([System.Security.Cryptography.SHA512]::HashData($bytes))
  Set-Content -LiteralPath (Join-Path $root 'latest.yml') -Value @(
    'version: 0.1.99', 'files:', "  - url: $file", "    sha512: $sha512", "    size: $($bytes.Length)",
    "path: $file", "sha512: $sha512", "releaseDate: '2026-12-13T00:00:00.000Z'")
  $null = Start-Feed $root $Name
  try {
    $app = Start-App $exe "$Name-n"
    Wait-Until { Find-In "$Name-n" 'is not signed by the application owner' } "the candidate refused the $Name update by its signature" (Logs-Of "$Name-n")
    if (Find-In "$Name-n" 'update ready') { throw "The candidate made the $Name update ready." }
    Quit-App $exe $app
    $null = Start-App $exe "$Name-start"
    Start-Sleep -Seconds 30
    if ((Version-Of $exe) -notlike "$CandidateVersion*") { throw "The $Name update replaced the candidate." }
    Write-Host "The candidate refused the $Name update with ERR_UPDATER_INVALID_SIGNATURE and stayed $(Version-Of $exe)."
  } finally {
    Stop-Started
  }
}

try {
  Test-UpdateToCandidate $Stable 'stable' $false
  $index = 0
  foreach ($nightly in $Nightlies) {
    Test-UpdateToCandidate $nightly "nightly-$index" $true
    $index += 1
  }
  Test-Refusal $Unsigned 'unsigned'
  Test-Refusal $ForeignSigned 'foreign'
} finally {
  Stop-Started
  Uninstall-App
}
