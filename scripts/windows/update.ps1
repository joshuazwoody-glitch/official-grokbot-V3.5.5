# Fast-forward-only update. Never overwrite local edits or reset the worktree.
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
# npm may create an untracked root package-lock.json on installations where the
# repository intentionally has no committed lockfile. It is safe to keep in place:
# git pull will refuse rather than overwrite it if upstream ever adds that path.
$allowedLocalLock = $changes.Count -eq 1 -and $changes[0] -match '^\?\? package-lock\.json
& (Join-Path $PSScriptRoot 'stop.ps1')
& $git.Source pull --ff-only origin $branch
if ($LASTEXITCODE -ne 0) { throw 'Git update failed. Resolve the branch state manually; the updater did not reset local commits.' }
& npm install --ignore-scripts --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw 'npm dependency update failed.' }
& npm run desktop:build
if ($LASTEXITCODE -ne 0) { throw 'Desktop image rebuild failed.' }
& (Join-Path $PSScriptRoot 'start.ps1')

if ($changes.Count -gt 0 -and -not $allowedLocalLock) {
  throw 'Update stopped because local edits exist. Commit or back up those changes first; the updater will not overwrite them.'
}
& (Join-Path $PSScriptRoot 'stop.ps1')
& $git.Source pull --ff-only origin $branch
if ($LASTEXITCODE -ne 0) { throw 'Git update failed. Resolve the branch state manually; the updater did not reset local commits.' }
& npm install --ignore-scripts --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw 'npm dependency update failed.' }
& npm run desktop:build
if ($LASTEXITCODE -ne 0) { throw 'Desktop image rebuild failed.' }
& (Join-Path $PSScriptRoot 'start.ps1')
