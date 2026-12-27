# The isolated acceptance of a signed stable candidate for Windows (docs/signing.md), on a clean
# runner without the signing identity. Every app here reads its updates from a feed on the loopback
# (serve-feed.ps1). Only this runner's installed test copies have their app-update.yml pointed at
# it; the candidate's files are never changed. It proves, each from a clean install:
#   0. clean install of the candidate: records its exact full SemVer version (from app.asar),
#      installed EXE and ASAR SHA-256 digests, publisherName digest, and first-run DPAPI keystore check;
#   1. the public stable before it updates to the exact candidate, keeping data content and DPAPI;
#   2. each given nightly updates to the exact candidate once Stable is chosen (updates.json),
#      keeping data content, updates.json, and DPAPI;
#   3. the candidate refuses a newer update that is unsigned (Status 2, NotSigned) and one validly
#      signed by another publisher (Status 0, different Subject), each with NsisUpdater's signature
#      error, and stays the exact candidate across a restart (verified by events, no fixed sleep).
# It stops only the processes it started, by their PIDs.
param(
  [Parameter(Mandatory)] [string]$Candidate,
  [Parameter(Mandatory)] [string]$CandidateFeed,
  [Parameter(Mandatory)] [string]$CandidateVersion,
  [Parameter(Mandatory)] [string]$Stable,
  [Parameter(Mandatory)] [string[]]$Nightlies,
  [Parameter(Mandatory)] [string]$Unsigned,
  [Parameter(Mandatory)] [string]$ForeignSigned,
  [string]$OfferedVersion = '0.1.99',
  [int]$Port = 47123,
  [int]$TimeoutMinutes = 6,
  [switch]$BoundedTrial
)
$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..\..')).Path
$checker = Join-Path $repoRoot 'scripts\check-windows-acceptance.ts'
$runTemp = Join-Path ([System.IO.Path]::GetTempPath()) "lazurio-signed-acceptance-$([guid]::NewGuid())"
New-Item -ItemType Directory -Path $runTemp | Out-Null
$data = Join-Path $env:APPDATA 'Lazurio App'
$cache = Join-Path $env:LOCALAPPDATA 'lazurio-app-updater'
$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
$script:started = [System.Collections.Generic.List[System.Diagnostics.Process]]::new()
$script:expectedExeSha256 = ''
$script:expectedAsarSha256 = ''
$script:expectedPublisherHash = ''

function Write-TrialPhase([string]$Phase) {
  if ($BoundedTrial) { Write-Host "$([DateTime]::UtcNow.ToString('o')) trial: $Phase" }
}

# Only the disposable dry run opts in. Keep the release invocation's wait semantics.
function Wait-TrialProcess([Diagnostics.Process]$Child, [int]$Seconds, [string]$Phase) {
  if (-not $Child.WaitForExit($Seconds * 1000)) {
    if (-not $Child.HasExited) { $Child.Kill($true) }
    if (-not $Child.WaitForExit(5000)) { throw "Could not stop trial process during $Phase." }
    throw "Timed out during $Phase."
  }
}

function Wait-Until([scriptblock]$Condition, [string]$What) {
  Write-TrialPhase "Waiting for: $What"
  $script:lastCheck = ''
  $deadline = (Get-Date).AddMinutes($TimeoutMinutes)
  while (-not (& $Condition)) {
    # App and loopback feed must stay alive across several event checks. Give them
    # a lifetime across those waits, in addition to the per-condition deadline.
    if ($BoundedTrial) {
      foreach ($child in $script:started) {
        if (-not $child.HasExited -and ((Get-Date) - $child.StartTime).TotalMinutes -ge 12) {
          throw 'Trial app or feed exceeded its lifetime.'
        }
      }
    }
    if ((Get-Date) -gt $deadline) {
      throw "Timed out waiting until $What.$script:lastCheck"
    }
    Start-Sleep -Seconds 2
  }
}

function Invoke-Checker([hashtable]$EnvVars, [switch]$AllowFailure) {
  $saved = @{}
  foreach ($key in $EnvVars.Keys) {
    $saved[$key] = [System.Environment]::GetEnvironmentVariable($key, 'Process')
    [System.Environment]::SetEnvironmentVariable($key, [string]$EnvVars[$key], 'Process')
  }
  try {
    if ($BoundedTrial) {
      $info = [Diagnostics.ProcessStartInfo]::new((Get-Command node.exe -CommandType Application | Select-Object -First 1).Source)
      $info.ArgumentList.Add($checker)
      $info.WorkingDirectory = $PWD.Path
      $info.UseShellExecute = $false
      $info.RedirectStandardOutput = $true
      $info.RedirectStandardError = $true
      $child = [Diagnostics.Process]::Start($info)
      try {
        $stdout = $child.StandardOutput.ReadToEndAsync()
        $stderr = $child.StandardError.ReadToEndAsync()
        Wait-TrialProcess $child 60 'checker'
        if (-not $stdout.Wait(5000) -or -not $stderr.Wait(5000)) { throw 'Checker streams did not close.' }
        $output = $stdout.Result
        $code = $child.ExitCode
      } finally { $child.Dispose() }
    } else {
      $output = & node $checker 2>$null
      $code = $LASTEXITCODE
    }
    $script:lastCheck = " Checker $($EnvVars.ACCEPTANCE_MODE) returned exit code $code."
    if ($code -ne 0) {
      if (-not $AllowFailure) { throw "Acceptance check failed.$script:lastCheck" }
      $output = $null
    }
    return [pscustomobject]@{
      ExitCode = $code
      Output = (($output | ForEach-Object { "$_" }) -join "`n").Trim()
    }
  } finally {
    foreach ($key in $saved.Keys) {
      [System.Environment]::SetEnvironmentVariable($key, $saved[$key], 'Process')
    }
  }
}

function Read-AsarVersion([string]$Exe, [string]$Installer) {
  (Invoke-Checker @{
    ACCEPTANCE_MODE = 'asar-version'
    ACCEPTANCE_EXE = $Exe
    ACCEPTANCE_INSTALLER_NAME = [System.IO.Path]::GetFileName($Installer)
  }).Output
}

function Read-InstalledPublisherHash([string]$Exe) {
  $hash = (Invoke-Checker @{ ACCEPTANCE_MODE = 'publisher'; ACCEPTANCE_EXE = $Exe }).Output
  if ($hash -cnotmatch '^[0-9a-f]{64}$') { throw 'Invalid publisher digest.' }
  $hash
}

function Test-CandidateIdentity([string]$Exe) {
  if (-not (Test-Path -LiteralPath $Exe)) { return $false }
  $asar = Join-Path (Split-Path -Parent $Exe) 'resources\app.asar'
  if (-not (Test-Path -LiteralPath $asar)) { return $false }
  $result = Invoke-Checker -AllowFailure @{
    ACCEPTANCE_MODE = 'identity'
    ACCEPTANCE_EXE = $Exe
    ACCEPTANCE_EXPECTED_VERSION = $CandidateVersion
    ACCEPTANCE_EXPECTED_EXE_SHA256 = $script:expectedExeSha256
    ACCEPTANCE_EXPECTED_ASAR_SHA256 = $script:expectedAsarSha256
  }
  $result.ExitCode -eq 0
}

function Assert-CandidateIdentity([string]$Exe) {
  $null = Invoke-Checker @{
    ACCEPTANCE_MODE = 'identity'
    ACCEPTANCE_EXE = $Exe
    ACCEPTANCE_EXPECTED_VERSION = $CandidateVersion
    ACCEPTANCE_EXPECTED_EXE_SHA256 = $script:expectedExeSha256
    ACCEPTANCE_EXPECTED_ASAR_SHA256 = $script:expectedAsarSha256
  }
}

function Test-KeystoreCheck([string]$ExpectedVersion, [string]$ExpectedResult) {
  $file = Join-Path $data 'keystore-check.json'
  if (-not (Test-Path -LiteralPath $file)) { return $false }
  $result = Invoke-Checker -AllowFailure @{
    ACCEPTANCE_MODE = 'keystore'
    ACCEPTANCE_FILE = $file
    ACCEPTANCE_EXPECTED_VERSION = $ExpectedVersion
    ACCEPTANCE_EXPECTED_RESULT = $ExpectedResult
  }
  $result.ExitCode -eq 0
}

function Assert-Marker([string]$ExpectedContent) {
  $null = Invoke-Checker @{
    ACCEPTANCE_MODE = 'marker'
    ACCEPTANCE_FILE = (Join-Path $data 'signed-acceptance-marker.txt')
    ACCEPTANCE_EXPECTED_CONTENT = $ExpectedContent
  }
}

function Assert-UpdatesChannel([string]$ExpectedChannel) {
  $null = Invoke-Checker @{
    ACCEPTANCE_MODE = 'updates-channel'
    ACCEPTANCE_FILE = (Join-Path $data 'updates.json')
    ACCEPTANCE_EXPECTED_CHANNEL = $ExpectedChannel
  }
}

function Test-RefusalLogs([string]$Kind, [string]$RunName, [string]$Exe, [int]$ExpectedPid) {
  $result = Invoke-Checker -AllowFailure @{
    ACCEPTANCE_MODE = 'refusal'
    ACCEPTANCE_REFUSAL_KIND = $Kind
    ACCEPTANCE_EXPECTED_PID = $ExpectedPid
    ACCEPTANCE_EXPECTED_VERSION = $OfferedVersion
    ACCEPTANCE_EXPECTED_PUBLISHER_SHA256 = $script:expectedPublisherHash
    ACCEPTANCE_EXE = $Exe
    ACCEPTANCE_STDOUT = (Join-Path $runTemp "$RunName.log")
    ACCEPTANCE_STDERR = (Join-Path $runTemp "$RunName.err")
  }
  $result.ExitCode -eq 0
}

function Assert-RefusalLogs([string]$Kind, [string]$RunName, [string]$Exe, [int]$ExpectedPid) {
  $null = Invoke-Checker @{
    ACCEPTANCE_MODE = 'refusal'
    ACCEPTANCE_REFUSAL_KIND = $Kind
    ACCEPTANCE_EXPECTED_PID = $ExpectedPid
    ACCEPTANCE_EXPECTED_VERSION = $OfferedVersion
    ACCEPTANCE_EXPECTED_PUBLISHER_SHA256 = $script:expectedPublisherHash
    ACCEPTANCE_EXE = $Exe
    ACCEPTANCE_STDOUT = (Join-Path $runTemp "$RunName.log")
    ACCEPTANCE_STDERR = (Join-Path $runTemp "$RunName.err")
  }
}

function Get-Entry {
  Get-ChildItem -Path $uninstallKey | Get-ItemProperty |
    Where-Object { $_.DisplayName -like 'Lazurio App*' } | Select-Object -First 1
}

function Clear-TrialPath([string]$Path) {
  if (Test-Path -LiteralPath $Path -ErrorAction Stop) {
    Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction Stop
  }
  if (Test-Path -LiteralPath $Path -ErrorAction Stop) { throw 'Trial cleanup left data behind.' }
}

function Assert-EmptyUpdaterCache([string]$CaseName) {
  # A refusal can leave an empty pending directory. Never erase evidence before its restart.
  if (Test-Path -LiteralPath $cache -ErrorAction Stop) {
    if (-not (Test-Path -LiteralPath $cache -PathType Container -ErrorAction Stop) -or
        (Get-ChildItem -LiteralPath $cache -Recurse -Force -File -ErrorAction Stop)) {
      throw 'Updater cache still contains data.'
    }
  }
  Write-Host "$CaseName updater cache is empty."
}

function Install-App([string]$Installer) {
  Write-TrialPhase 'Installing trial build'
  $install = Start-Process -FilePath $Installer -ArgumentList '/S' -Wait:(-not $BoundedTrial) -PassThru `
    -RedirectStandardOutput (Join-Path $runTemp 'install.log') -RedirectStandardError (Join-Path $runTemp 'install.err')
  if ($BoundedTrial) { Wait-TrialProcess $install 180 'installation' }
  if ($install.ExitCode -ne 0) { throw "Installation failed with exit code $($install.ExitCode)." }
  $entry = Get-Entry
  if ($null -eq $entry) { throw 'Installation left no uninstall entry.' }
  $exe = ($entry.DisplayIcon -replace ',\d+$', '').Trim('"')
  if (-not (Test-Path -LiteralPath $exe)) { throw 'Installed executable missing.' }
  # NSIS copies its own installer into the cache. Clear it after installation, once per case.
  Clear-TrialPath $cache
  $exe
}

function Quit-InstalledApp([string]$Exe) {
  if (-not (Test-Path -LiteralPath $Exe)) { return }
  $probeOut = Join-Path $runTemp 'quit-probe.log'
  $probeErr = Join-Path $runTemp 'quit-probe.err'
  Wait-Until {
    Remove-Item -LiteralPath $probeOut, $probeErr -Force -ErrorAction SilentlyContinue
    Write-TrialPhase 'Requesting shutdown for lock probe'
    $probe = Start-Process -FilePath $Exe -ArgumentList '--quit' -PassThru -Wait:(-not $BoundedTrial) `
      -RedirectStandardOutput $probeOut -RedirectStandardError $probeErr
    if ($BoundedTrial) { Wait-TrialProcess $probe 45 'quit' }
    $files = @($probeOut, $probeErr) | Where-Object { Test-Path -LiteralPath $_ }
    $files.Count -gt 0 -and (Select-String -LiteralPath $files -Pattern '--quit, and the app does not run' -SimpleMatch -Quiet)
  } 'the installed app has released its single-instance lock'
}

function Uninstall-App {
  $entry = Get-Entry
  if ($null -ne $entry) {
    $exe = ($entry.DisplayIcon -replace ',\d+$', '').Trim('"')
    if ($exe -and (Test-Path -LiteralPath $exe)) {
      Quit-InstalledApp $exe
    }
    if ($BoundedTrial) {
      Write-TrialPhase 'Running uninstall command'
      $command = '/d /s /c "' + $entry.QuietUninstallString + '"'
      $uninstall = Start-Process -FilePath $env:ComSpec -ArgumentList $command -PassThru `
        -RedirectStandardOutput (Join-Path $runTemp 'uninstall.log') -RedirectStandardError (Join-Path $runTemp 'uninstall.err')
      Wait-TrialProcess $uninstall 180 'uninstall'
      if ($uninstall.ExitCode -ne 0) { throw "Uninstall failed with exit code $($uninstall.ExitCode)." }
    } else {
      & cmd.exe /d /c $entry.QuietUninstallString *> $null
      if ($LASTEXITCODE -ne 0) { throw "Uninstall failed with exit code $LASTEXITCODE." }
    }
    Wait-Until { $null -eq (Get-Entry) } 'the uninstall entry is gone'
  }
  # A test starts from a clean runner each time: no data folder and no updater cache are left.
  Clear-TrialPath $data
  Clear-TrialPath $cache
}

# The test copy reads its updates from the loopback instead of GitHub. publisherName, if the copy
# has one, stays as it is, so the copy checks signatures exactly as the shipped app does.
function Set-LoopbackFeed([string]$Exe) {
  $config = Join-Path (Split-Path -Parent $Exe) 'resources\app-update.yml'
  $lines = Get-Content -LiteralPath $config | Where-Object { $_ -notmatch '^(provider|owner|repo|url|host|protocol):' }
  Set-Content -LiteralPath $config -Value (@('provider: generic', "url: http://127.0.0.1:$Port/") + $lines)
}

function Start-Feed([string]$Root, [string]$Name) {
  $feedLog = Join-Path $runTemp "feed-$Name.log"
  $feedErr = Join-Path $runTemp "feed-$Name.err"
  Remove-Item -LiteralPath $feedLog, $feedErr -Force -ErrorAction SilentlyContinue
  Write-TrialPhase 'Starting loopback feed'
  $process = Start-Process -FilePath (Get-Process -Id $PID).Path -PassThru -NoNewWindow `
    -RedirectStandardOutput $feedLog -RedirectStandardError $feedErr `
    -ArgumentList @('-NoProfile', '-File', (Join-Path $PSScriptRoot 'serve-feed.ps1'), '-Root', $Root, '-Port', $Port)
  $script:started.Add($process)
  Wait-Until {
    (Test-Path -LiteralPath $feedLog) -and (Select-String -LiteralPath $feedLog -Pattern 'Serving ' -SimpleMatch -Quiet)
  } "the loopback feed $Name is listening on 127.0.0.1:$Port"
  $process
}

function Start-App([string]$Exe, [string]$Name) {
  $out = Join-Path $runTemp "$Name.log"
  $err = Join-Path $runTemp "$Name.err"
  Remove-Item -LiteralPath $out, $err -Force -ErrorAction SilentlyContinue
  Write-TrialPhase 'Starting application'
  $process = Start-Process -FilePath $Exe -PassThru `
    -RedirectStandardOutput $out -RedirectStandardError $err
  $script:started.Add($process)
  $process
}

function Stop-Started {
  foreach ($process in $script:started) { if (-not $process.HasExited) { Stop-Process -Id $process.Id -Force } }
  $script:started.Clear()
}

function Quit-App([string]$Exe, [System.Diagnostics.Process]$App) {
  Write-TrialPhase 'Requesting shutdown'
  $quit = Start-Process -FilePath $Exe -ArgumentList '--quit' -PassThru -Wait:(-not $BoundedTrial) `
    -RedirectStandardOutput (Join-Path $runTemp 'quit.log') -RedirectStandardError (Join-Path $runTemp 'quit.err')
  if ($BoundedTrial) { Wait-TrialProcess $quit 45 'quit' }
  Wait-Until { $App.HasExited } 'the app has quit'
}

function Logs-Of([string]$Name) { @((Join-Path $runTemp "$Name.log"), (Join-Path $runTemp "$Name.err")) }

function Find-In([string]$Name, [string]$Pattern) {
  $files = Logs-Of $Name | Where-Object { Test-Path -LiteralPath $_ }
  $files.Count -gt 0 -and (Select-String -LiteralPath $files -Pattern $Pattern -SimpleMatch -Quiet)
}

# Clean install of the candidate: proves first-run start and records exact reference digests and
# the publisher digest so every subsequent update and refusal check verifies exact candidate identity.
function Capture-CandidateReference {
  Uninstall-App
  $exe = Install-App $Candidate
  $asar = Join-Path (Split-Path -Parent $exe) 'resources\app.asar'
  if (-not (Test-Path -LiteralPath $asar)) { throw 'Installed app.asar missing.' }
  $script:expectedExeSha256 = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
  $script:expectedAsarSha256 = (Get-FileHash -LiteralPath $asar -Algorithm SHA256).Hash.ToLowerInvariant()
  $script:expectedPublisherHash = Read-InstalledPublisherHash $exe
  Assert-CandidateIdentity $exe
  Assert-EmptyUpdaterCache 'candidate-clean'
  $app = Start-App $exe 'candidate-clean'
  try {
    Wait-Until { Test-KeystoreCheck $CandidateVersion 'created' } `
      "clean candidate $CandidateVersion sealed its DPAPI check key"
    Quit-App $exe $app
  } finally {
    Stop-Started
  }
  Write-Host "Clean candidate verified."
}

# From an installed earlier build to the candidate, as a person's app updates: it finds the
# candidate, downloads and checks it, and installs it at the next start; data and DPAPI survive.
function Test-UpdateToCandidate([string]$From, [string]$Name, [bool]$ChooseStable) {
  Uninstall-App
  $exe = Install-App $From
  $before = Read-AsarVersion $exe $From
  $beforeExeSha256 = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($before -ceq $CandidateVersion -or $beforeExeSha256 -ceq $script:expectedExeSha256) {
    throw "$Name already matches the candidate before updating."
  }
  Write-Host "$Name installed with the exact source version."
  New-Item -ItemType Directory -Force -Path $data | Out-Null
  $marker = Join-Path $data 'signed-acceptance-marker.txt'
  $expectedMarker = "kept-$Name-$before"
  Set-Content -LiteralPath $marker -Value $expectedMarker
  if ($ChooseStable) {
    # The file the app writes when a person chooses Stable in App status (UpdateChannel.ts).
    Set-Content -LiteralPath (Join-Path $data 'updates.json') -Value "{`n  `"channel`": `"latest`"`n}"
  }
  Set-LoopbackFeed $exe
  $null = Start-Feed $CandidateFeed $Name
  try {
    Assert-EmptyUpdaterCache $Name
    $app = Start-App $exe "$Name-n"
    Wait-Until { Test-KeystoreCheck $before 'created' } "$Name sealed its DPAPI check key"
    Wait-Until { Find-In "$Name-n" 'update ready' } "$Name has the candidate ready"
    Quit-App $exe $app
    $start = Start-App $exe "$Name-start"
    Wait-Until { $start.HasExited } "the start of $Name has ended for the installer"
    Wait-Until {
      (Test-CandidateIdentity $exe) -and (Test-KeystoreCheck $CandidateVersion 'opened')
    } "$Name became exact candidate $CandidateVersion and opened the DPAPI check key"
    Assert-CandidateIdentity $exe
    Assert-Marker $expectedMarker
    if ($ChooseStable) { Assert-UpdatesChannel 'latest' }
    Quit-InstalledApp $exe
    Write-Host "$Name updated to exact candidate $CandidateVersion and preserved data and DPAPI."
  } finally {
    Stop-Started
  }
}

# A newer version offered to the installed candidate, whose file it must refuse by its signature.
function Test-Refusal([string]$Offered, [string]$Name) {
  $sig = Get-AuthenticodeSignature -LiteralPath $Offered
  if ($Name -eq 'unsigned' -and [int]$sig.Status -eq 0) {
    throw "The offered unsigned file is validly signed."
  }
  if ($Name -eq 'foreign' -and ([int]$sig.Status -ne 0 -or $null -eq $sig.SignerCertificate)) {
    throw "The offered foreign file does not carry a valid Authenticode signature (status $($sig.Status))."
  }
  Uninstall-App
  $exe = Install-App $Candidate
  Assert-CandidateIdentity $exe
  if ((Read-InstalledPublisherHash $exe) -cne $script:expectedPublisherHash) {
    throw 'The installed candidate publisherName did not match the clean reference.'
  }
  New-Item -ItemType Directory -Force -Path $data | Out-Null
  $marker = Join-Path $data 'signed-acceptance-marker.txt'
  $expectedMarker = "kept-refusal-$Name-$CandidateVersion"
  Set-Content -LiteralPath $marker -Value $expectedMarker
  Set-LoopbackFeed $exe
  $root = Join-Path $runTemp "feed-$Name"
  Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force -Path $root | Out-Null
  $file = "Lazurio-App-Setup-$OfferedVersion.exe"
  Copy-Item -LiteralPath $Offered -Destination (Join-Path $root $file)
  $bytes = [System.IO.File]::ReadAllBytes((Join-Path $root $file))
  $sha512 = [Convert]::ToBase64String([System.Security.Cryptography.SHA512]::HashData($bytes))
  Set-Content -LiteralPath (Join-Path $root 'latest.yml') -Value @(
    "version: $OfferedVersion", 'files:', "  - url: $file", "    sha512: $sha512", "    size: $($bytes.Length)",
    "path: $file", "sha512: $sha512", "releaseDate: '2026-12-13T00:00:00.000Z'")
  $null = Start-Feed $root $Name
  try {
    Assert-EmptyUpdaterCache $Name
    $app = Start-App $exe "$Name-n"
    Wait-Until { Test-KeystoreCheck $CandidateVersion 'created' } `
      "candidate sealed its DPAPI check key before $Name refusal"
    Wait-Until { Test-RefusalLogs $Name "$Name-n" $exe $app.Id } `
      "the candidate refused the $Name update for the expected signature reason"
    Assert-RefusalLogs $Name "$Name-n" $exe $app.Id
    if (Test-Path -LiteralPath (Join-Path $data 'update-ready.json')) {
      throw "The candidate wrote update-ready.json for the refused $Name update."
    }
    Quit-App $exe $app

    # Restart after refusal: prove by events (re-created keystore-check.json + second refusal check)
    # that the candidate starts as itself, runs no installer, refuses again, and keeps its data.
    Remove-Item -LiteralPath (Join-Path $data 'keystore-check.json') -Force -ErrorAction SilentlyContinue
    Assert-EmptyUpdaterCache "$Name-start"
    $restart = Start-App $exe "$Name-start"
    Wait-Until {
      (Test-KeystoreCheck $CandidateVersion 'opened') -and (Test-RefusalLogs $Name "$Name-start" $exe $restart.Id)
    } "the restarted candidate opened its DPAPI check key and refused $Name again"
    if ($restart.HasExited) {
      throw "The restarted candidate exited unexpectedly during the $Name refusal check."
    }
    Assert-RefusalLogs $Name "$Name-start" $exe $restart.Id
    Assert-CandidateIdentity $exe
    Assert-Marker $expectedMarker
    if (Test-Path -LiteralPath (Join-Path $data 'update-ready.json')) {
      throw "The restarted candidate wrote update-ready.json for the refused $Name update."
    }
    Quit-App $exe $restart
    Write-Host "The candidate refused the $Name update for the verified signature reason and stayed exact candidate $CandidateVersion."
  } finally {
    Stop-Started
  }
}

try {
  Write-TrialPhase 'Clean candidate'
  Capture-CandidateReference
  Write-TrialPhase 'Stable upgrade'
  Test-UpdateToCandidate $Stable 'stable' $false
  $index = 0
  foreach ($nightly in $Nightlies) {
    Write-TrialPhase 'Nightly upgrade'
    Test-UpdateToCandidate $nightly "nightly-$index" $true
    $index += 1
  }
  Write-TrialPhase 'Unsigned refusal'
  Test-Refusal $Unsigned 'unsigned'
  Write-TrialPhase 'Foreign signature refusal'
  Test-Refusal $ForeignSigned 'foreign'
} finally {
  Write-TrialPhase 'Final uninstall'
  try { Stop-Started } finally {
    try { Uninstall-App } finally {
      Remove-Item -LiteralPath $runTemp -Recurse -Force -ErrorAction Stop
      if (Test-Path -LiteralPath $runTemp -ErrorAction Stop) { throw 'Acceptance files remain.' }
    }
  }
}
