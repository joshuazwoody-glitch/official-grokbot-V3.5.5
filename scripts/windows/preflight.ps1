# Windows 11 host prerequisite checks. This script never changes BIOS/firmware or silently reboots.
#requires -Version 5.1
$ErrorActionPreference = 'Stop'

$os = Get-CimInstance Win32_OperatingSystem
$build = 0
if (-not [int]::TryParse([string]$os.BuildNumber, [ref]$build) -or $build -lt 22000) {
  throw ('GrokBot requires Windows 11 (build 22000 or newer). Detected: ' + $os.Caption + ' build ' + $os.BuildNumber)
}
Write-Host ('Windows detected: ' + $os.Caption + ' (build ' + $os.BuildNumber + ').') -ForegroundColor Green

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$driveName = ([IO.Path]::GetPathRoot($root)).Substring(0,1)
$drive = Get-PSDrive -Name $driveName
$freeGb = [math]::Round($drive.Free / 1GB, 1)
if ($drive.Free -lt 15GB) {
  throw ('At least 15 GB free disk space is required for dependencies and the desktop image. ' + $driveName + ': has ' + $freeGb + ' GB free.')
}
Write-Host ('Disk space: ' + $freeGb + ' GB free.') -ForegroundColor Green

if (-not (Test-NetConnection -ComputerName 'github.com' -Port 443 -InformationLevel Quiet -WarningAction SilentlyContinue)) {
  throw 'Cannot reach github.com over HTTPS. Check internet connectivity, VPN, proxy and firewall, then rerun install.bat.'
}
Write-Host 'Internet connectivity: HTTPS to github.com is available.' -ForegroundColor Green

$wsl = Get-Command wsl.exe -ErrorAction SilentlyContinue
if (-not $wsl) {
  throw 'wsl.exe is missing. Install the Windows Subsystem for Linux using an elevated PowerShell: wsl --install --no-distribution. Reboot if requested, then rerun install.bat.'
}
$wslStatus = & $wsl.Source --status 2>&1
$wslExit = $LASTEXITCODE
if ($wslExit -ne 0) {
  Write-Warning 'WSL is installed incompletely or its optional Windows features are disabled. Requesting the supported WSL installation now.'
  try {
    $setup = Start-Process -FilePath $wsl.Source -ArgumentList '--install --no-distribution' -Verb RunAs -Wait -PassThru
  } catch {
    throw ('WSL installation was not started. Approve the Windows administrator prompt or run an elevated PowerShell command: wsl --install --no-distribution. Details: ' + $_.Exception.Message)
  }
  if ($setup.ExitCode -ne 0) {
    throw ('WSL installation returned exit code ' + $setup.ExitCode + '. Run wsl --install --no-distribution in an elevated PowerShell, reboot if requested, and rerun install.bat.')
  }
  throw 'WSL installation was requested successfully. Restart Windows if prompted, then rerun install.bat so WSL2 can finish initialization.'
}
$wslVersion = & $wsl.Source --version 2>&1
if ($LASTEXITCODE -ne 0) {
  throw 'WSL is present but does not expose the modern WSL version command required by Docker Desktop. Run wsl --update, restart Windows if requested, then rerun install.bat.'
}
Write-Host 'WSL is installed and responding.' -ForegroundColor Green

$processors = @(Get-CimInstance Win32_Processor)
$firmwareVirtualization = @($processors | Where-Object { $_.VirtualizationFirmwareEnabled -eq $true }).Count -gt 0
if (-not $firmwareVirtualization) {
  Write-Warning 'Windows does not report firmware virtualization enabled. Docker Desktop may not start. If Docker reports a virtualization error, ask the device owner/admin to enable Intel VT-x/AMD-V in firmware; GrokBot will not change BIOS settings.'
}

foreach ($port in @(8890, 8891)) {
  $listeners = @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)
  if ($listeners.Count -gt 0) {
    $owners = @($listeners | Select-Object -ExpandProperty OwningProcess -Unique)
    throw ('Port ' + $port + ' is already in use by PID(s) ' + ($owners -join ', ') + '. Stop the owning application or configure a different unused GrokBot port in .env, then rerun install.bat.')
  }
}
Write-Host 'Default GrokBot ports 8890 and 8891 are available.' -ForegroundColor Green
