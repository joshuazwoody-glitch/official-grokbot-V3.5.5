# Fast-forward-only update. Preserve local files and never reset the worktree.
#requires -Version 5.1
. (Join-Path $PSScriptRoot 'common.ps1')
$root = Get-GrokBotRoot
Set-Location $root

$git = Get-Command git.exe -ErrorAction SilentlyContinue
if (-not $git) { $git = Get-Command git -ErrorAction SilentlyContinue }
if (-not $git) { throw 'Git is required for in-place updates. Install Git for Windows or download a fresh repository copy.' }

$branch = (& $git.Source branch --show-current).Trim()
if ($LASTEXITCODE -ne 0 -or -not $branch) { throw 'Could not determine the current Git branch.' }

$changes = @(& $git.Source status --porcelain)
if ($LASTEXITCODE -ne 0) { throw 'Could not inspect Git worktree state.' }

# npm may create an untracked root package-lock.json. Keep that local file in place.
# If upstream ever tracks the same path, git pull will stop rather than overwrite it.
$allowedLocalLock = $false
if ($changes.Count -eq 1 -and $changes[0] -eq '?? package-lock.json') {
  $allowedLocalLock = $true
}
if ($changes.Count -gt 0 -and -not $allowedLocalLock) {
  throw 'Update stopped because local edits exist. Commit or back up those changes first; the updater will not overwrite them.'
}

& (Join-Path $PSScriptRoot 'stop.ps1')
if ($LASTEXITCODE -ne 0) { throw 'Could not stop GrokBot cleanly; update was not started.' }

& $git.Source pull --ff-only origin $branch
if ($LASTEXITCODE -ne 0) { throw 'Git update failed. Resolve the branch state manually; the updater did not reset local commits.' }

& npm install --package-lock=false --ignore-scripts --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw 'npm dependency update failed.' }

& npm run desktop:build
if ($LASTEXITCODE -ne 0) { throw 'Desktop image rebuild failed.' }

& (Join-Path $PSScriptRoot 'start.ps1')
if ($LASTEXITCODE -ne 0) { throw 'GrokBot did not start after the update. Review the local logs.' }
