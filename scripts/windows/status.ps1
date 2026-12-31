# Display local service and Docker state without printing bearer tokens.
#requires -Version 5.1
. (Join-Path $PSScriptRoot 'common.ps1')
$root = Get-GrokBotRoot
if (-not (Test-Path (Join-Path $root '.env'))) {
  Write-Host 'Not installed: .env is missing.'
  exit 1
}
Import-GrokBotEnv -Root $root
$managerPort = if ($env:GROKBOT_DESKTOP_MANAGER_PORT) { $env:GROKBOT_DESKTOP_MANAGER_PORT } else { '8890' }
$runtimePort = if ($env:GROKBOT_RUNTIME_PORT) { $env:GROKBOT_RUNTIME_PORT } else { '8891' }
$entries = @(
  @{ Name = 'Desktop manager'; Uri = "http://127.0.0.1:$managerPort/health"; Token = $env:GROKBOT_DESKTOP_TOKEN; Api = "http://127.0.0.1:$managerPort/desktops" },
  @{ Name = 'Runtime host'; Uri = "http://127.0.0.1:$runtimePort/health"; Token = $env:GROKBOT_RUNTIME_TOKEN; Api = "http://127.0.0.1:$runtimePort/agents" }
)
foreach ($entry in $entries) {
  try {
    $null = Invoke-RestMethod -Uri $entry.Uri -TimeoutSec 3
    $null = Invoke-GrokBotApi -Uri $entry.Api -Token $entry.Token
    Write-Host ($entry.Name + ': healthy and authenticated') -ForegroundColor Green
  } catch {
    Write-Host ($entry.Name + ': unavailable') -ForegroundColor Yellow
  }
}
if (Test-GrokBotDocker) { Write-Host 'Docker Engine: running' -ForegroundColor Green }
else { Write-Host 'Docker Engine: unavailable' -ForegroundColor Yellow }
