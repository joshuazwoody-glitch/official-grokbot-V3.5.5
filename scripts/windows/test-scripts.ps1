# Static PowerShell syntax and launcher contract checks for Windows CI.
#requires -Version 5.1
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$windowsScripts = Get-ChildItem -LiteralPath $PSScriptRoot -Filter '*.ps1' -File
foreach ($file in $windowsScripts) {
  $tokens = $null
  $parseErrors = $null
  [System.Management.Automation.Language.Parser]::ParseFile($file.FullName, [ref]$tokens, [ref]$parseErrors) | Out-Null
  if ($parseErrors.Count -gt 0) {
    $messages = ($parseErrors | ForEach-Object { $_.Message }) -join '; '
    throw ('PowerShell parse failed for ' + $file.Name + ': ' + $messages)
  }
}
foreach ($launcher in @('install.bat','start.bat','stop.bat','update.bat','status.bat')) {
  $path = Join-Path $root $launcher
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw ('Missing launcher: ' + $launcher) }
  $source = Get-Content -LiteralPath $path -Raw
  if ($source -notmatch 'ExecutionPolicy Bypass') { throw ($launcher + ' does not use the documented PowerShell launch policy') }
}
$common = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'common.ps1') -Raw
if ($common -notmatch 'RandomNumberGenerator') { throw 'Common helper does not create cryptographically random secrets.' }
$preflight = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'preflight.ps1') -Raw
foreach ($required in @('Win32_OperatingSystem','15GB','github.com','wsl.exe','--install --no-distribution','--version','VirtualizationFirmwareEnabled','8890','8891')) {
  if ($preflight -notmatch [regex]::Escape($required)) { throw ('Prerequisite preflight is missing check: ' + $required) }
}
if ($preflight -notmatch 'Start-Process.*-Verb RunAs') { throw 'WSL setup must request administrator permission rather than bypassing UAC.' }
$installer = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'install.ps1') -Raw
if ($installer -notmatch 'preflight.ps1' -or $installer -notmatch 'OSType' -or $installer -notmatch 'npm') { throw 'Installer must run host preflight and verify Linux Docker plus npm.' }
if ($installer -notmatch 'Docker Desktop.exe' -or $installer -notmatch 'Docker.DockerDesktop' -or $installer -notmatch 'resources\\bin') { throw 'Installer must detect/install Docker Desktop itself and prioritize its Docker CLI.' }
if ($installer -notmatch "PATH = 'C:\\\\Program Files\\\\nodejs;") { throw 'Installer must prioritize the installed supported Node.js before checking the runtime version.' }
if ($installer -notmatch 'GROKBOT_DESKTOP_TOKEN' -or $installer -notmatch 'GROKBOT_RUNTIME_TOKEN') {
  throw 'Installer must initialize separate desktop and runtime bearer secrets.'
}
if ($installer -match 'docker\.sock|--privileged') { throw 'Installer must not expose the host Docker socket or launch privileged containers.' }
$start = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'start.ps1') -Raw
if ($start -notmatch 'apps\\desktop-manager' -or $start -notmatch 'apps\\runtime-host' -or $start -notmatch 'GROKBOT_RUNTIME_TOKEN') {
  throw 'Start script must launch both the manager and authenticated runtime host.'
}
Write-Host ('Parsed and checked ' + $windowsScripts.Count + ' PowerShell scripts and five Windows launchers.') -ForegroundColor Green
