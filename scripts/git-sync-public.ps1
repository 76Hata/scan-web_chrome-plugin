#Requires -Version 5.1
<#
.SYNOPSIS
  Copy non-secret file changes from `private` onto `main` without merging history.

.DESCRIPTION
  Merging `private` into `main` would put secret blobs into GitHub history even if
  later deleted. This script checks out individual safe paths from `private` instead.
#>
param(
  [string]$Message = 'sync: import changes from private (secrets excluded)'
)

$ErrorActionPreference = 'Stop'
$Root = Resolve-Path (Join-Path $PSScriptRoot '..')
Set-Location $Root

function Test-SecretPath([string]$path) {
  $n = $path -replace '\\', '/'
  if ($n -match '(^|/)\.cursor(/|$)') { return $true }
  if ($n -match '(^|/)\.env(\.|$)') { return $true }
  if ($n -match '\.(pem|key|pfx)$') { return $true }
  if ($n -match '(^|/)(credentials|service-account.*)\.json$') { return $true }
  if ($n -match '(^|/)\.(npmrc|pypirc|netrc)$') { return $true }
  if ($n -match '^docs/change-dossiers/' -or $n -match '(^|/)(id_rsa|id_ed25519)$') { return $true }
  if ($n -match '(^|/)secrets(/|$)') { return $true }
  if ($n -match '(^|/)\.git-mode$') { return $true }
  if ($n -match '(^|/)\.serena(/|$)') { return $true }
  return $false
}

git rev-parse --verify private 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) {
  Write-Error "Branch 'private' does not exist."
}

& "$PSScriptRoot\git-mode.ps1" public

$files = git diff --name-only main private
if (-not $files) {
  # Also include files only on private
  $files = git ls-tree -r --name-only private
}

$privateFiles = git ls-tree -r --name-only private
$mainFiles = git ls-tree -r --name-only main

$toCheckout = @()
foreach ($f in $privateFiles) {
  if (Test-SecretPath $f) { continue }
  $toCheckout += $f
}

foreach ($f in $toCheckout) {
  git checkout private -- $f
  if ($LASTEXITCODE -ne 0) {
    Write-Error "Failed to checkout: $f"
  }
}

# Remove from main any non-secret file that was deleted on private
foreach ($f in $mainFiles) {
  if (Test-SecretPath $f) {
    git rm -r --cached --ignore-unmatch -- $f 2>$null | Out-Null
    continue
  }
  if ($privateFiles -notcontains $f) {
    git rm -r --cached --ignore-unmatch -- $f 2>$null | Out-Null
    if (Test-Path $f) {
      Remove-Item -Recurse -Force -- $f
    }
  }
}

# Hard guarantee: no secrets on index
git rm -r --cached --ignore-unmatch -- .cursor .serena .env credentials.json secrets 2>$null | Out-Null
git rm --cached --ignore-unmatch -- *.pem *.key *.pfx .npmrc .pypirc .netrc 2>$null | Out-Null

& "$PSScriptRoot\git-mode.ps1" -Mode public -NoCheckout
git add -A
git rm -r --cached --ignore-unmatch -- .cursor 2>$null | Out-Null

$trackedSecrets = git ls-files | Where-Object { Test-SecretPath $_ }
if ($trackedSecrets) {
  Write-Error "Refusing to commit; secrets still tracked:`n$trackedSecrets"
}

$status = git status --porcelain
if (-not $status) {
  Write-Host "Nothing to sync."
  exit 0
}

git commit -m $Message
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Host "Synced onto main (history of private was NOT merged). Next: npm run git:push"
