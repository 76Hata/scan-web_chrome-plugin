#Requires -Version 5.1
<#
.SYNOPSIS
  Create GitHub (public) and GitLab (private) remotes and push initial branches.
#>
param(
  [string]$RepoName = 'scan-web_chrome-plugin',
  [string]$Description = 'Chrome extension: capture web pages as image/PDF'
)

$ErrorActionPreference = 'Stop'
$Root = Resolve-Path (Join-Path $PSScriptRoot '..')
Set-Location $Root

$env:Path = [System.Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' +
  [System.Environment]::GetEnvironmentVariable('Path', 'User')

Write-Host '== Checking authentication =='
gh auth status
if ($LASTEXITCODE -ne 0) { Write-Error 'Run: gh auth login' }

glab auth status
if ($LASTEXITCODE -ne 0) { Write-Error 'Run: glab auth login' }

Write-Host '== Creating GitHub public repository =='
gh repo create $RepoName --public --description $Description --source=. --remote=github --push=false
if ($LASTEXITCODE -ne 0) {
  Write-Warning "gh repo create failed (may already exist). Trying to add remote..."
  $ghUser = (gh api user --jq .login)
  git remote remove github 2>$null
  git remote add github "https://github.com/$ghUser/$RepoName.git"
}

Write-Host '== Creating GitLab private repository =='
glab repo create $RepoName --private --description $Description --defaultBranch private 2>&1
if ($LASTEXITCODE -ne 0) {
  Write-Warning "glab repo create returned non-zero; ensure remote 'gitlab' exists."
}

# Ensure gitlab remote points to the new project
$glUser = (glab api user | ConvertFrom-Json).username
if (-not $glUser) { Write-Error 'Could not resolve GitLab username' }
git remote remove gitlab 2>$null
git remote add gitlab "https://gitlab.com/$glUser/$RepoName.git"

Write-Host '== Push public main → github =='
& "$PSScriptRoot\git-mode.ps1" public
& "$PSScriptRoot\git-push.ps1"

Write-Host '== Push private branch → gitlab =='
& "$PSScriptRoot\git-mode.ps1" private
& "$PSScriptRoot\git-push.ps1"

Write-Host ''
Write-Host 'Done.'
git remote -v
npm run git:status
