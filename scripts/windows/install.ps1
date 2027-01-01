# One-time local setup. Docker Desktop may prompt for elevation or a reboot.
#requires -Version 5.1
. (Join-Path $PSScriptRoot 'common.ps1')
$root = Get-GrokBotRoot
Set-Location $root
. (Join-Path $PSScriptRoot 'preflight.ps1')

Write-Host 'GrokBot Windows installer' -ForegroundColor Cyan
if (-not (Get-Command winget.exe -ErrorAction SilentlyContinue)) {
  throw 'Windows Package Manager (winget) is required for missing prerequisites. Update App Installer, then rerun install.bat.'
}
if (-not (Test-GrokBotNode)) {
  Write-Host 'Installing Node.js LTS (>=22.22.3)...'
  & winget install --exact --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
  if ($LASTEXITCODE -ne 0) { throw 'Node.js installation failed. Install Node.js >=22.22.3 and rerun install.bat.' }
  $env:PATH = 'C:\Program Files\nodejs;' + $env:PATH
}
if (-not (Test-GrokBotNode)) {
  throw 'Node.js >=22.22.3 is unavailable in this shell. Open a new terminal and rerun install.bat.'
}
if (-not (Get-Command npm.cmd -ErrorAction SilentlyContinue) -and -not (Get-Command npm -ErrorAction SilentlyContinue)) {
  throw 'npm was not found after Node.js installation. Repair the Node.js LTS installation, open a new PowerShell window, and rerun install.bat.'
}

$dockerDesktopExe = Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'
$dockerBin = Join-Path $env:ProgramFiles 'Docker\Docker\resources\bin'
if (-not (Test-Path -LiteralPath $dockerDesktopExe -PathType Leaf)) {
  Write-Host 'Docker Desktop is not installed; installing it with winget...'
  & winget install --exact --id Docker.DockerDesktop --accept-source-agreements --accept-package-agreements
  if ($LASTEXITCODE -ne 0) { throw 'Docker Desktop installation failed. Install Docker Desktop and rerun install.bat.' }
}
if (Test-Path -LiteralPath $dockerBin -PathType Container) {
  $env:PATH = $dockerBin + ';' + $env:PATH
}
$dockerCommand = Get-Command docker.exe -ErrorAction SilentlyContinue
if (-not $dockerCommand) { $dockerCommand = Get-Command docker -ErrorAction SilentlyContinue }
if (-not $dockerCommand) {
  throw 'Docker Desktop is installed but docker.exe is not available. Open a new PowerShell window, verify Docker Desktop installation, and rerun install.bat.'
}

$envFile = Join-Path $root '.env'
if (-not (Test-Path -LiteralPath $envFile)) {
  Copy-Item -LiteralPath (Join-Path $root '.env.example') -Destination $envFile
  Write-Host 'Created local .env from .env.example.'
}
$content = Get-Content -LiteralPath $envFile -Raw
foreach ($name in @('GROKBOT_DESKTOP_TOKEN','GROKBOT_RUNTIME_TOKEN')) {
  $pattern = '(?m)^' + [regex]::Escape($name) + '=(.*)$'
  $match = [regex]::Match($content, $pattern)
  $current = if ($match.Success) { $match.Groups[1].Value.Trim() } else { '' }
  if (-not (Test-GrokBotSecret $current)) {
    $content = Set-GrokBotEnvValue -Content $content -Name $name -Value (New-GrokBotSecret)
  }
}
# The two services must never share one bearer token.
$desktopMatch = [regex]::Match($content, '(?m)^GROKBOT_DESKTOP_TOKEN=(.*)$')
$runtimeMatch = [regex]::Match($content, '(?m)^GROKBOT_RUNTIME_TOKEN=(.*)$')
if ($desktopMatch.Success -and $runtimeMatch.Success -and $desktopMatch.Groups[1].Value -eq $runtimeMatch.Groups[1].Value) {
  $content = Set-GrokBotEnvValue -Content $content -Name 'GROKBOT_RUNTIME_TOKEN' -Value (New-GrokBotSecret)
}
$utf8 = New-Object System.Text.UTF8Encoding($false)
[IO.File]::WriteAllText($envFile, $content, $utf8)
Import-GrokBotEnv -Root $root

if (-not (Test-GrokBotDocker)) {
  if (Test-Path -LiteralPath $dockerDesktopExe) {
    Write-Host 'Starting Docker Desktop...'
    Start-Process -FilePath $dockerDesktopExe | Out-Null
  }
  $deadline = (Get-Date).AddSeconds(180)
  while ((Get-Date) -lt $deadline -and -not (Test-GrokBotDocker)) { Start-Sleep -Seconds 3 }
}
if (-not (Test-GrokBotDocker)) {
  throw 'Docker Engine is not ready. Open Docker Desktop, select Linux containers, enable WSL 2 integration if prompted, wait for Engine startup, then rerun install.bat.'
}
$dockerOs = (& docker info --format '{{.OSType}}' 2>$null).Trim()
if ($LASTEXITCODE -ne 0 -or $dockerOs -ne 'linux') {
  throw ('Docker Engine is reachable but is not using Linux containers (reported OSType: ' + $dockerOs + '). In Docker Desktop, switch to Linux containers and rerun install.bat. GrokBot does not change your Docker context automatically.')
}
Write-Host 'Docker Engine: Linux containers verified.' -ForegroundColor Green

Write-Host 'Installing GrokBot workspace dependencies...'
& npm install --ignore-scripts --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw 'npm install failed.' }

Write-Host 'Running desktop manager tests...'
& npm run desktop:test
if ($LASTEXITCODE -ne 0) { throw 'Desktop manager tests failed.' }

Write-Host 'Building the isolated GrokBot desktop image...'
& npm run desktop:build
if ($LASTEXITCODE -ne 0) { throw 'Docker desktop image build failed.' }

Write-Host ''
Write-Host 'GrokBot installation completed.' -ForegroundColor Green
Write-Host 'Next: run start.bat. Dashboard: http://127.0.0.1:8891/dashboard'
Write-Host 'Local secrets are stored in .env (ignored by Git); keep that file private.'
