# Start the loopback manager and runtime host, then restore persisted desktops.
#requires -Version 5.1
. (Join-Path $PSScriptRoot 'common.ps1')
$root = Get-GrokBotRoot
Set-Location $root
Import-GrokBotEnv -Root $root

if (-not (Test-GrokBotNode)) { throw 'Node.js >=22.22.3 is required. Run install.bat.' }
if (-not (Test-GrokBotDocker)) { throw 'Docker Engine is not running. Open Docker Desktop or run install.bat.' }
if (-not (Test-GrokBotSecret $env:GROKBOT_DESKTOP_TOKEN) -or -not (Test-GrokBotSecret $env:GROKBOT_RUNTIME_TOKEN)) {
  throw '.env must contain two separate random bearer tokens of at least 32 characters. Run install.bat.'
}
$image = if ($env:GROKBOT_DESKTOP_IMAGE) { $env:GROKBOT_DESKTOP_IMAGE } else { 'grokbot-desktop:dev' }
& docker image inspect $image *> $null
if ($LASTEXITCODE -ne 0) {
  Write-Host 'Desktop image is missing; building it now...'
  & npm run desktop:build
  if ($LASTEXITCODE -ne 0) { throw 'Could not build the desktop image. Run install.bat and inspect the Docker error.' }
}

$managerPort = if ($env:GROKBOT_DESKTOP_MANAGER_PORT) { $env:GROKBOT_DESKTOP_MANAGER_PORT } else { '8890' }
$runtimePort = if ($env:GROKBOT_RUNTIME_PORT) { $env:GROKBOT_RUNTIME_PORT } else { '8891' }
$managerUri = 'http://127.0.0.1:' + $managerPort
$runtimeUri = 'http://127.0.0.1:' + $runtimePort

$managerReady = $false
try {
  $null = Invoke-GrokBotApi -Uri ($managerUri + '/desktops') -Token $env:GROKBOT_DESKTOP_TOKEN
  $managerReady = $true
} catch {}
if (-not $managerReady) {
  Start-GrokBotService -Name 'desktop-manager' -Root $root -WorkingDirectory (Join-Path $root 'apps\desktop-manager') -ExpectedScript (Join-Path (Join-Path (Join-Path $root 'apps') 'desktop-manager') (Join-Path 'src' 'index.mjs'))
  Wait-GrokBotHealth -Uri ($managerUri + '/health') -TimeoutSeconds 120 | Out-Null
  $null = Invoke-GrokBotApi -Uri ($managerUri + '/desktops') -Token $env:GROKBOT_DESKTOP_TOKEN
}

try {
  $desktops = (Invoke-GrokBotApi -Uri ($managerUri + '/desktops') -Token $env:GROKBOT_DESKTOP_TOKEN).desktops
  foreach ($desktop in $desktops) {
    if ($desktop.status -ne 'running') {
      try {
        Invoke-GrokBotApi -Uri ($managerUri + '/desktops/' + [uri]::EscapeDataString($desktop.id) + '/start') -Token $env:GROKBOT_DESKTOP_TOKEN -Method POST | Out-Null
      } catch {
        Write-Warning ('Could not restore desktop ' + $desktop.agentId + ': ' + $_.Exception.Message)
      }
    }
  }
} catch {
  Write-Warning ('Could not inspect persisted desktops: ' + $_.Exception.Message)
}

$runtimeReady = $false
try {
  $null = Invoke-GrokBotApi -Uri ($runtimeUri + '/agents') -Token $env:GROKBOT_RUNTIME_TOKEN
  $runtimeReady = $true
} catch {}
if (-not $runtimeReady) {
  Start-GrokBotService -Name 'runtime-host' -Root $root -WorkingDirectory (Join-Path $root 'apps\runtime-host') -ExpectedScript (Join-Path (Join-Path (Join-Path $root 'apps') 'runtime-host') (Join-Path 'src' 'index.mjs'))
  Wait-GrokBotHealth -Uri ($runtimeUri + '/health') -TimeoutSeconds 90 | Out-Null
  $null = Invoke-GrokBotApi -Uri ($runtimeUri + '/agents') -Token $env:GROKBOT_RUNTIME_TOKEN
}

Write-Host ''
Write-Host 'GrokBot is running.' -ForegroundColor Green
Write-Host ('Dashboard: ' + $runtimeUri + '/dashboard')
Write-Host ('Desktop manager: ' + $managerUri)
Write-Host 'Run stop.bat to stop services and desktops.'
Start-Process -FilePath ($runtimeUri + '/dashboard') | Out-Null
