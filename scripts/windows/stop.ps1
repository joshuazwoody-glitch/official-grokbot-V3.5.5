# Stop agent desktops cleanly, then stop the two local Node services.
#requires -Version 5.1
. (Join-Path $PSScriptRoot 'common.ps1')
$root = Get-GrokBotRoot
Set-Location $root
if (Test-Path -LiteralPath (Join-Path $root '.env')) {
  Import-GrokBotEnv -Root $root
  $port = if ($env:GROKBOT_DESKTOP_MANAGER_PORT) { $env:GROKBOT_DESKTOP_MANAGER_PORT } else { '8890' }
  $managerUri = 'http://127.0.0.1:' + $port
  try {
    $desktops = (Invoke-GrokBotApi -Uri ($managerUri + '/desktops') -Token $env:GROKBOT_DESKTOP_TOKEN).desktops
    foreach ($desktop in $desktops) {
      try {
        Invoke-GrokBotApi -Uri ($managerUri + '/desktops/' + [uri]::EscapeDataString($desktop.id) + '/stop') -Token $env:GROKBOT_DESKTOP_TOKEN -Method POST | Out-Null
        Write-Host ('Stopped desktop for ' + $desktop.agentId + '.')
      } catch {
        Write-Warning ('Could not stop desktop ' + $desktop.agentId + ': ' + $_.Exception.Message)
      }
    }
  } catch {
    Write-Warning 'Desktop manager was unreachable; stopping only containers labelled as GrokBot-managed.'
    $ids = @(& docker ps -q --filter 'label=com.grokbot.managed=true' 2>$null)
    if ($LASTEXITCODE -eq 0 -and $ids.Count -gt 0) { & docker stop $ids | Out-Null }
  }
} else {
  Write-Warning '.env not found; skipping authenticated desktop lifecycle requests.'
}
Stop-GrokBotService -Name 'runtime-host' -Root $root -ExpectedScript (Join-Path (Join-Path (Join-Path $root 'apps') 'runtime-host') (Join-Path 'src' 'index.mjs'))
Stop-GrokBotService -Name 'desktop-manager' -Root $root -ExpectedScript (Join-Path (Join-Path (Join-Path $root 'apps') 'desktop-manager') (Join-Path 'src' 'index.mjs'))
Write-Host 'GrokBot services stopped. Desktop records and home volumes are preserved; run start.bat to restore them.'
