<#
.SYNOPSIS
    One-click Windows bootstrap for comfy-kit (RTX 50-series / CUDA 13.0 ready).
#>
[CmdletBinding()]
param(
    [ValidateSet("cu130", "cu128")]
    [string]$Cuda = "cu130",
    [switch]$HfMirror,
    [ValidateSet("all", "core", "extra_loras", "extra")]
    [string]$Group = "all",
    [switch]$SkipModels,
    [switch]$SkipRelease,
    [string]$ImportDir = "",
    [string]$GithubToken = "",
    [switch]$ForceWorkflows
)

$ErrorActionPreference = "Stop"
$RepoRoot = $PSScriptRoot

# Ensure uv and uv-installed tool binaries resolve immediately in the current session.
$extraPaths = @(
    (Join-Path $env:USERPROFILE ".local\bin"),
    (Join-Path $env:USERPROFILE ".cargo\bin"),
    (Join-Path $env:LOCALAPPDATA "Programs\uv")
)
foreach ($p in $extraPaths) {
    if ((Test-Path $p) -and ($env:PATH -notlike "*$p*")) {
        $env:PATH = "$p;$env:PATH"
    }
}

Write-Host "=== comfy-kit Windows Bootstrap ===" -ForegroundColor Cyan

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    throw "Git not found. Install Git for Windows first: https://git-scm.com/download/win"
}

if (Get-Command nvidia-smi -ErrorAction SilentlyContinue) {
    $gpuInfo = & nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader 2>$null
    if ($gpuInfo) {
        Write-Host "GPU Detected : $gpuInfo"
    }
} else {
    Write-Warning "nvidia-smi not found. Make sure an NVIDIA driver (>= 572.x for RTX 50-series) is installed."
}

if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
    Write-Host "Installing uv package manager..." -ForegroundColor Yellow
    powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"
    foreach ($p in $extraPaths) {
        if ((Test-Path $p) -and ($env:PATH -notlike "*$p*")) {
            $env:PATH = "$p;$env:PATH"
        }
    }
}

if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
    throw "uv installation failed or uv.exe is not in PATH."
}

Write-Host "Installing global comfy-kit CLI from $RepoRoot..." -ForegroundColor Cyan
& uv tool install --editable $RepoRoot --force
if ($LASTEXITCODE -ne 0) {
    throw "uv tool install failed (exit $LASTEXITCODE)."
}

$env:COMFY_KIT_HOME = $RepoRoot

if ($ImportDir) {
    Write-Host "Importing offline models from $ImportDir..." -ForegroundColor Cyan
    & comfy-kit models import $ImportDir
    if ($LASTEXITCODE -ne 0) {
        throw "comfy-kit models import failed (exit $LASTEXITCODE)."
    }
}

$setupArgs = @("setup", "--cuda", $Cuda, "--group", $Group)
if ($HfMirror) { $setupArgs += "--hf-mirror" }
if ($SkipModels) { $setupArgs += "--skip-models" }
if ($SkipRelease) { $setupArgs += "--skip-release" }
if ($ForceWorkflows) { $setupArgs += "--force-workflows" }
if ($GithubToken) { $setupArgs += @("--github-token", $GithubToken) }

Write-Host ("Running: comfy-kit " + ($setupArgs -join " ")) -ForegroundColor Cyan
& comfy-kit @setupArgs
$rc = $LASTEXITCODE

if ($rc -eq 0) {
    Write-Host "`nSetup complete! Launch ComfyUI anytime via .\start.ps1 or `comfy-kit start --open`." -ForegroundColor Green
} elseif ($rc -eq 2) {
    Write-Warning "Environment and public models are ready, but some private GitHub Release models still need GitHub auth (`gh auth login` or `-GithubToken`) or `comfy-kit models import <folder>`."
} else {
    exit $rc
}
