<#
.SYNOPSIS
  Bootstraps an interactive user-session Windows Browser Worker (Milestone E / E-3).

.DESCRIPTION
  Verifies that the host is running inside an interactive Windows desktop user session
  (never Session 0 / Windows Service), checks desktop lock / sleep / display capture
  readiness, locates a headed Chromium-family executable and Node.js / pnpm toolchain,
  and outputs a sanitized worker enrollment configuration advertising strictly:
    os.windows, browser.chromium, node.build

.PARAMETER CoordinatorUrl
  Base URL of the Software Factory coordinator (e.g. https://factory.example.org).

.PARAMETER WorkerId
  Unique worker identifier (defaults to env:COMPUTERNAME lowercased).

.PARAMETER WorkspaceRoot
  Local directory for isolated project workspaces (defaults to C:\factory\workspaces).

.PARAMETER DryRun
  Print diagnostics and enrollment payload without starting the worker daemon.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $false)]
  [string]$CoordinatorUrl = "https://factory.example.org",

  [Parameter(Mandatory = $false)]
  [string]$WorkerId = ($env:COMPUTERNAME.ToLowerInvariant()),

  [Parameter(Mandatory = $false)]
  [string]$WorkspaceRoot = "C:\factory\workspaces",

  [Parameter(Mandatory = $false)]
  [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

Write-Host "== Software Factory Windows Browser Worker Bootstrap (E-3) =="

# 1. Verify interactive user desktop session (Session 0 Windows Services cannot drive headed Chromium).
$currentProc = Get-Process -Id $PID
$sessionId = $currentProc.SessionId
$sessionName = if ($env:SESSIONNAME) { $env:SESSIONNAME } else { "Unknown" }
$isInteractive = [Environment]::UserInteractive -and ($sessionId -gt 0)

if (-not $isInteractive) {
  Write-Error "FATAL [session_0_noninteractive]: Current process is in Session $sessionId ($sessionName). Run this worker inside an interactive Windows desktop user session (e.g. Scheduled Task 'Run only when user is logged on' or interactive login shell), NOT as a Session 0 Windows Service."
  exit 2
}

Write-Host "[OK] Interactive Windows desktop session detected: SessionId=$sessionId SessionName=$sessionName"

# 2. Check desktop lock state (LogonUI active means screen is locked and desktop capture fails).
$logonUi = Get-Process -Name LogonUI -ErrorAction SilentlyContinue
if ($null -ne $logonUi) {
  Write-Warning "[WARN] Desktop lock detected (LogonUI active). Unlock the interactive desktop before accepting browser verification leases."
} else {
  Write-Host "[OK] Desktop session appears unlocked."
}

# 3. Check power/sleep policy (recommend disabling standby & display sleep for interactive browser workers).
try {
  $activeScheme = (powercfg /GETACTIVESCHEME 2>$null)
  if ($activeScheme) {
    Write-Host "[INFO] Active power scheme: $activeScheme"
  }
} catch {
  Write-Warning "[WARN] Could not query powercfg active scheme; verify AC standby and display sleep are disabled."
}

# 4. Verify Node.js and pnpm.
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($null -eq $nodeCmd) {
  Write-Error "FATAL [node_missing]: node.exe was not found in PATH. Install Node.js 22+ LTS first."
  exit 3
}
$nodeVersion = (& $nodeCmd.Source -v)
Write-Host "[OK] Node.js: $nodeVersion ($($nodeCmd.Source))"

$pnpmCmd = Get-Command pnpm -ErrorAction SilentlyContinue
if ($null -eq $pnpmCmd) {
  Write-Warning "[WARN] pnpm not found in PATH; install pnpm or enable corepack before executing pnpm-based web projects."
} else {
  Write-Host "[OK] pnpm: $(& $pnpmCmd.Source -v)"
}

# 5. Locate Chromium-family browser executable for headed verification.
$chromiumCandidates = @(
  (Get-Command chromium -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1),
  (Get-Command chrome -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1),
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
  "$env:ProgramFiles\Chromium\Application\chrome.exe",
  "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
  "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
) | Where-Object { $_ -and (Test-Path $_) }

$chromiumPath = $chromiumCandidates | Select-Object -First 1
if (-not $chromiumPath) {
  Write-Error "FATAL [chromium_missing]: No Chromium/Chrome/Edge executable found. Install Chromium or Chrome before enrolling."
  exit 4
}
Write-Host "[OK] Headed Chromium executable: $chromiumPath"

# 6. Prepare isolated workspace root.
if (-not (Test-Path $WorkspaceRoot)) {
  if (-not $DryRun) {
    New-Item -ItemType Directory -Path $WorkspaceRoot -Force | Out-Null
  }
  Write-Host "[OK] Prepared workspace root: $WorkspaceRoot"
}

# 7. Emit strict E-3 capability profile (never ios.simulator / xcode.build / os.macos).
$capabilities = @("os.windows", "browser.chromium", "node.build")
$config = [ordered]@{
  workerId              = $WorkerId
  coordinatorUrl        = $CoordinatorUrl
  os                    = "windows"
  capabilities          = $capabilities
  interactiveSlotsTotal = 1
  headlessSlotsTotal    = 2
  workspaceRoot         = $WorkspaceRoot
  browserMode           = "headed_interactive"
  chromiumExecutable    = $chromiumPath
  sessionId             = $sessionId
  sessionName           = $sessionName
}

$configJson = $config | ConvertTo-Json -Depth 4
Write-Host ""
Write-Host "Enrollment Profile (strict E-3 capabilities):"
Write-Host $configJson

if ($DryRun) {
  Write-Host ""
  Write-Host "[DRY-RUN] Validation succeeded. Omit -DryRun to launch the Windows browser worker."
  exit 0
}

$env:FACTORY_WORKER_OS = "windows"
$env:FACTORY_WORKER_CAPABILITIES = ($capabilities -join ",")
$env:FACTORY_WORKER_CHROMIUM_PATH = $chromiumPath
$env:FACTORY_WORKER_WORKSPACE_ROOT = $WorkspaceRoot
$env:FACTORY_COORDINATOR_URL = $CoordinatorUrl

Write-Host "[INFO] Environment configured for headed Chromium interactive session. Start your factory worker binary in this session."
