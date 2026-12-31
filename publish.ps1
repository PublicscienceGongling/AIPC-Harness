# Publish AIPC Harness to GitHub.
#
# One-time interactive step: GitHub sign-in. Everything else (owner name in
# README/LICENSE, git identity, repository creation, push, release) is derived
# from the signed-in account automatically.
param(
  [string]$Repo = 'AIPC-Harness',
  [string]$Version = '2.0.0-beta.2',
  [switch]$Private
)
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

function Find-Gh {
  $cmd = Get-Command gh -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  foreach ($candidate in @("$env:LOCALAPPDATA\gh-portable\out\bin\gh.exe", "$env:ProgramFiles\GitHub CLI\gh.exe", "${env:ProgramFiles(x86)}\GitHub CLI\gh.exe", "$env:LOCALAPPDATA\GitHubCLI\bin\gh.exe")) {
    if ($candidate -and (Test-Path $candidate)) { return $candidate }
  }
  return $null
}

$gh = Find-Gh
if (-not $gh) {
  Write-Host 'GitHub CLI (gh) is not installed.'
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    Write-Host 'Installing GitHub CLI via winget ...'
    & winget install --id GitHub.cli -e --accept-source-agreements --accept-package-agreements --silent
    $gh = Find-Gh
  }
  if (-not $gh) { throw 'Install GitHub CLI from https://cli.github.com/ and run this again.' }
}

& $gh auth status *> $null
if ($LASTEXITCODE -ne 0) {
  Write-Host 'Signing in to GitHub. A browser window will open; approve the login there.'
  & $gh auth login --hostname github.com --git-protocol https --web
  if ($LASTEXITCODE -ne 0) { throw 'GitHub sign-in did not complete.' }
}

$login = (& $gh api user --jq .login).Trim()
$userId = (& $gh api user --jq .id).Trim()
if (-not $login) { throw 'Could not read the GitHub account name.' }
Write-Host "GitHub account: $login"

# Fill the owner placeholder with the signed-in account.
foreach ($file in @('README.md', 'LICENSE')) {
  $path = Join-Path $root $file
  $text = [IO.File]::ReadAllText($path, (New-Object System.Text.UTF8Encoding($false)))
  $text = $text.Replace('@OWNER@', $login)
  [IO.File]::WriteAllText($path, $text, (New-Object System.Text.UTF8Encoding($false)))
}

# Commit as the signed-in account; the project's second author rides a trailer.
$email = "$userId+$login@users.noreply.github.com"

if (-not (Test-Path (Join-Path $root '.git'))) {
  & git init -b main | Out-Null
}
& git config user.name $login
& git config user.email $email

& git add -A
& git diff --cached --quiet
if ($LASTEXITCODE -ne 0) {
  $message = @"
AIPC Harness $Version

Screen viewing, pointer and keyboard control for DeepSeek Harness on Windows.

Co-authored-by: AIPC Harness <aipc-harness@users.noreply.github.com>
"@
  & git -c user.name=$login -c user.email=$email commit -m $message | Out-Null
}

$visibility = if ($Private) { '--private' } else { '--public' }
& $gh repo view "$login/$Repo" 2>$null | Out-Null
if ($LASTEXITCODE -eq 0) {
  & git remote get-url origin *> $null
  if ($LASTEXITCODE -ne 0) { & git remote add origin "https://github.com/$login/$Repo.git" }
  & git push -u origin main
} else {
  & $gh repo create $Repo $visibility --source . --remote origin --push --description 'AIPC Harness - screen, pointer and keyboard control for DeepSeek Harness'
  if ($LASTEXITCODE -ne 0) { throw 'Repository creation failed.' }
}

$installer = Join-Path $root "dist\setup.exe"
if (Test-Path $installer) {
  & $gh release view "v$Version" *> $null
  if ($LASTEXITCODE -ne 0) {
    & $gh release create "v$Version" $installer --title "AIPC Harness $Version" --notes "Windows installer (asks for administrator). See README for usage."
  }
}

Write-Host ''
Write-Host "Done: https://github.com/$login/$Repo"
