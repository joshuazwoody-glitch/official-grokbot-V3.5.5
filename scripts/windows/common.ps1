# Shared helpers for supported Windows PowerShell 5.1+ launch scripts.
#requires -Version 5.1
$ErrorActionPreference = 'Stop'

function Get-GrokBotRoot {
  return (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
}

function Import-GrokBotEnv {
  param([Parameter(Mandatory=$true)][string]$Root)
  $envFile = Join-Path $Root '.env'
  if (-not (Test-Path -LiteralPath $envFile -PathType Leaf)) { throw 'Missing .env. Run install.bat first.' }
  foreach ($line in Get-Content -LiteralPath $envFile) {
    if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$') {
      $name = $Matches[1]
      $value = $Matches[2].Trim()
      if ($value.Length -ge 2 -and (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'")))) {
        $value = $value.Substring(1, $value.Length - 2)
      }
      Set-Item -Path ("Env:" + $name) -Value $value
    }
  }
}

function New-GrokBotSecret {
  $bytes = New-Object byte[] 32
  $generator = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $generator.GetBytes($bytes) } finally { $generator.Dispose() }
  return [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

function Set-GrokBotEnvValue {
  param([string]$Content, [string]$Name, [string]$Value)
  $pattern = '(?m)^' + [regex]::Escape($Name) + '=.*$'
  $line = $Name + '=' + $Value
  if ([regex]::IsMatch($Content, $pattern)) {
    return [regex]::Replace($Content, $pattern, [System.Text.RegularExpressions.MatchEvaluator]{ param($match) $line })
  }
  return $Content.TrimEnd() + [Environment]::NewLine + $line + [Environment]::NewLine
}

function Test-GrokBotSecret {
  param([string]$Value)
  return ($Value -and $Value.Length -ge 32 -and $Value -notmatch 'replace-with|change-me|example')
}

function Get-GrokBotNode {
  $command = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $command) { $command = Get-Command node -ErrorAction SilentlyContinue }
  if (-not $command) { return $null }
  return $command.Source
}

function Test-GrokBotNode {
  $node = Get-GrokBotNode
  if (-not $node) { return $false }
  $versionText = (& $node --version 2>$null).Trim().TrimStart('v')
  try { return ([version]$versionText -ge [version]'22.22.3') } catch { return $false }
}

function Test-GrokBotDocker {
  $docker = Get-Command docker.exe -ErrorAction SilentlyContinue
  if (-not $docker) { $docker = Get-Command docker -ErrorAction SilentlyContinue }
  if (-not $docker) { return $false }
  & $docker.Source info *> $null
  return ($LASTEXITCODE -eq 0)
}

function Get-GrokBotRunDirectory {
  param([string]$Root)
  $directory = Join-Path $Root '.grokbot\run'
  New-Item -ItemType Directory -Force -Path $directory | Out-Null
  return $directory
}

function Get-GrokBotLogDirectory {
  param([string]$Root)
  $directory = Join-Path $Root '.grokbot\logs'
  New-Item -ItemType Directory -Force -Path $directory | Out-Null
  return $directory
}

function Test-GrokBotProcess {
  param([string]$PidFile, [string]$ExpectedScript)
  if (-not (Test-Path -LiteralPath $PidFile)) { return $false }
  $raw = (Get-Content -LiteralPath $PidFile -Raw).Trim()
  $processId = 0
  if (-not [int]::TryParse($raw, [ref]$processId)) { return $false }
  $process = Get-CimInstance Win32_Process -Filter ("ProcessId = " + $processId) -ErrorAction SilentlyContinue
  if (-not $process) { return $false }
  if (-not $process.CommandLine) { return $false }
  $normalizedCommand = $process.CommandLine.Replace('/', [string][char]92).ToLowerInvariant()
  $normalizedScript = $ExpectedScript.Replace('/', [string][char]92).ToLowerInvariant()
  return ($normalizedCommand.Contains($normalizedScript))
}

function Start-GrokBotService {
  param([string]$Name, [string]$Root, [string]$WorkingDirectory, [string]$ExpectedScript)
  $runDirectory = Get-GrokBotRunDirectory $Root
  $logDirectory = Get-GrokBotLogDirectory $Root
  $pidFile = Join-Path $runDirectory ($Name + '.pid')
  if (Test-GrokBotProcess -PidFile $pidFile -ExpectedScript $ExpectedScript) {
    Write-Host ($Name + ' is already running.')
    return
  }
  Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
  $node = Get-GrokBotNode
  if (-not $node) { throw 'Node.js was not found. Run install.bat first.' }
  $stdout = Join-Path $logDirectory ($Name + '.stdout.log')
  $stderr = Join-Path $logDirectory ($Name + '.stderr.log')
  $scriptPath = Join-Path $WorkingDirectory ('src' + [string][char]92 + 'index.mjs')
  if (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) {
    throw ('Cannot find service entrypoint: ' + $scriptPath)
  }
  # Use the absolute script path in the command line so stale PID files can
  # never make stop.ps1 terminate an unrelated Node process in another repo.
  $arguments = '--env-file-if-exists=../../.env "' + $scriptPath + '"'
  $process = Start-Process -FilePath $node -ArgumentList $arguments -WorkingDirectory $WorkingDirectory -WindowStyle Hidden -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
  Set-Content -LiteralPath $pidFile -Value $process.Id -Encoding ASCII
  Write-Host ('Started ' + $Name + ' (PID ' + $process.Id + ').')
}

function Stop-GrokBotService {
  param([string]$Name, [string]$Root, [string]$ExpectedScript)
  $pidFile = Join-Path (Get-GrokBotRunDirectory $Root) ($Name + '.pid')
  if (Test-GrokBotProcess -PidFile $pidFile -ExpectedScript $ExpectedScript) {
    $raw = (Get-Content -LiteralPath $pidFile -Raw).Trim()
    Stop-Process -Id ([int]$raw) -Force -ErrorAction SilentlyContinue
    Write-Host ('Stopped ' + $Name + '.')
  }
  Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
}

function Wait-GrokBotHealth {
  param([string]$Uri, [int]$TimeoutSeconds = 90)
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  while ((Get-Date) -lt $deadline) {
    try {
      $result = Invoke-RestMethod -Method Get -Uri $Uri -TimeoutSec 3
      if ($result.ok -eq $true) { return $result }
    } catch {}
    Start-Sleep -Milliseconds 750
  }
  throw ('Service did not become healthy: ' + $Uri + '. Check .grokbot\logs.')
}

function Invoke-GrokBotApi {
  param([string]$Uri, [string]$Token, [ValidateSet('GET','POST','DELETE','PUT')][string]$Method = 'GET', [object]$Body = $null)
  $headers = @{ Authorization = 'Bearer ' + $Token }
  if ($null -eq $Body) {
    return Invoke-RestMethod -Method $Method -Uri $Uri -Headers $headers -TimeoutSec 15
  }
  return Invoke-RestMethod -Method $Method -Uri $Uri -Headers $headers -ContentType 'application/json' -Body ($Body | ConvertTo-Json -Depth 20 -Compress) -TimeoutSec 30
}
