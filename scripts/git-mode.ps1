#Requires -Version 5.1
<#
.SYNOPSIS
  Switch between public (GitHub) and private (GitLab) git modes.

.DESCRIPTION
  - public : branch `main`, remote `github`, strict .gitignore (committed on main)
  - private: branch `private`, remote `gitlab`, permissive .gitignore (committed on private)

  Each branch keeps its own .gitignore. Templates `.gitignore.public` / `.gitignore.private`
  are the source of truth when you intentionally refresh with -NoCheckout.

  IMPORTANT: Never merge `private` into `main` without stripping secrets.
  Prefer `npm run git:sync-public` to copy safe changes onto `main`.
#>
param(
  [Parameter(Mandatory = $true, Position = 0)]
  [ValidateSet('public', 'private', 'status')]
  [string]$Mode,

  [switch]$NoCheckout
)

$ErrorActionPreference = 'Stop'
$Root = Resolve-Path (Join-Path $PSScriptRoot '..')
Set-Location $Root

function Write-ModeFile([string]$value) {
  Set-Content -Path (Join-Path $Root '.git-mode') -Value $value -NoNewline -Encoding utf8
}

function Get-Mode {
  $path = Join-Path $Root '.git-mode'
  if (Test-Path $path) {
    return (Get-Content $path -Raw).Trim()
  }
  return $null
}

function Apply-Gitignore([string]$sourceName) {
  $src = Join-Path $Root $sourceName
  $dst = Join-Path $Root '.gitignore'
  Copy-Item -Path $src -Destination $dst -Force
}

function Ensure-Branch([string]$branch) {
  if (Test-Path (Join-Path $Root '.gitignore')) {
    git checkout -- .gitignore 2>$null | Out-Null
  }
  git show-ref --verify --quiet "refs/heads/$branch"
  if ($LASTEXITCODE -eq 0) {
    git checkout $branch | Out-Host
  } else {
    git checkout -b $branch | Out-Host
  }
  if ($LASTEXITCODE -ne 0) {
    Write-Error "Failed to checkout branch '$branch'"
  }
}

if ($Mode -eq 'status') {
  $current = Get-Mode
  $branch = (git branch --show-current 2>$null)
  Write-Host "mode:   $(if ($current) { $current } else { '(unset)' })"
  Write-Host "branch: $(if ($branch) { $branch } else { '(none)' })"
  Write-Host "remotes:"
  git remote -v
  exit 0
}

if (-not (Test-Path (Join-Path $Root '.git'))) {
  Write-Error "Not a git repository. Run: git init"
}

if ($Mode -eq 'public') {
  if (-not $NoCheckout) {
    Ensure-Branch 'main'
  } else {
    Apply-Gitignore '.gitignore.public'
  }
  Write-ModeFile 'public'
  Write-Host ""
  Write-Host "Switched to PUBLIC mode (GitHub)."
  Write-Host "  branch : main"
  Write-Host "  remote : github"
  Write-Host "  ignore : secrets (.cursor/, .env, *.pem, ...)"
  Write-Host "  push   : npm run git:push"
  Write-Host ""
  Write-Host "Do NOT commit or push files under .cursor/ or other secrets."
  exit 0
}

if (-not $NoCheckout) {
  Ensure-Branch 'private'
} else {
  Apply-Gitignore '.gitignore.private'
}
Write-ModeFile 'private'
Write-Host ""
Write-Host "Switched to PRIVATE mode (GitLab)."
Write-Host "  branch : private"
Write-Host "  remote : gitlab"
Write-Host "  ignore : build artifacts only (secrets MAY be committed)"
Write-Host "  push   : npm run git:push"
Write-Host ""
Write-Host "Keep this branch's history off GitHub."
exit 0
