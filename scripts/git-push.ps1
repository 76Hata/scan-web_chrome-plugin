#Requires -Version 5.1
<#
.SYNOPSIS
  Push the current mode's branch to the matching remote.
#>
param(
  [switch]$ForceWithLease
)

$ErrorActionPreference = 'Stop'
$Root = Resolve-Path (Join-Path $PSScriptRoot '..')
Set-Location $Root

$modePath = Join-Path $Root '.git-mode'
if (-not (Test-Path $modePath)) {
  Write-Error "Mode unset. Run: npm run git:public  or  npm run git:private"
}
$mode = (Get-Content $modePath -Raw).Trim()
$branch = (git branch --show-current).Trim()

if ($mode -eq 'public') {
  if ($branch -ne 'main') {
    Write-Error "PUBLIC mode expects branch 'main' (current: $branch). Run: npm run git:public"
  }
  $remote = 'github'
} elseif ($mode -eq 'private') {
  if ($branch -ne 'private') {
    Write-Error "PRIVATE mode expects branch 'private' (current: $branch). Run: npm run git:private"
  }
  $remote = 'gitlab'
} else {
  Write-Error "Unknown mode: $mode"
}

# Safety: refuse to push private branch to github
$remoteUrl = (git remote get-url $remote 2>$null)
if (-not $remoteUrl) {
  Write-Error "Remote '$remote' is not configured."
}

if ($mode -eq 'private' -and $remoteUrl -match 'github\.com') {
  Write-Error "Refusing to push PRIVATE branch to a GitHub remote."
}
if ($mode -eq 'public' -and $remoteUrl -match 'gitlab') {
  Write-Warning "PUBLIC mode remote URL looks like GitLab: $remoteUrl"
}

# Safety: block known secret paths from being in the commit about to exist on public
if ($mode -eq 'public') {
  $trackedSecrets = git ls-files -- '.cursor' '.env' '*.pem' 'credentials.json' 2>$null
  if ($trackedSecrets) {
    Write-Error @"
PUBLIC push blocked: secret paths are tracked on this branch:
$trackedSecrets

Remove them from the index (git rm --cached ...) or recreate main as an orphan without secrets.
"@
  }
}

$args = @('push', '-u', $remote, "HEAD:refs/heads/$branch")
if ($ForceWithLease) {
  $args = @('push', '--force-with-lease', '-u', $remote, "HEAD:refs/heads/$branch")
}

Write-Host "Pushing $branch → $remote ($remoteUrl)"
& git @args
if ($LASTEXITCODE -ne 0) {
  exit $LASTEXITCODE
}
Write-Host "Done."
