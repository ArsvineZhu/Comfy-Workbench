[CmdletBinding()]
param(
    [switch]$Build,
    [switch]$Help,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$Arguments
)

$ErrorActionPreference = "Stop"

function Show-Usage {
    @"
Comfy Workbench v2 Bootstrap (bootstrap.ps1)

Usage:
  .\bootstrap.ps1                Install Python worker deps (uv) and desktop deps (pnpm), verify Cargo
  .\bootstrap.ps1 -Build         Also compile comfy-workbench-server and workbench CLI
  .\bootstrap.ps1 <args...>      After syncing toolchains, forward extra subcommands to workbench CLI
  .\bootstrap.ps1 -Help | --help Show this help message
"@ | Write-Output
}

function Find-WorkbenchCli {
    foreach ($profile in @("release", "debug")) {
        $candidate = Join-Path $PSScriptRoot "target\$profile\workbench.exe"
        if (Test-Path -LiteralPath $candidate -PathType Leaf) {
            return $candidate
        }
    }
    return $null
}

if ($Help -or ($Arguments.Count -ge 1 -and ($Arguments[0] -in @("--help", "-h")))) {
    Show-Usage
    exit 0
}

$shouldBuild = $Build.IsPresent
$forwardArgs = @()
$seenSubcommand = $false
foreach ($arg in $Arguments) {
    if (-not $seenSubcommand -and ($arg -in @("--help", "-h"))) {
        Show-Usage
        exit 0
    }
    if (-not $seenSubcommand -and $arg -eq "--build") {
        $shouldBuild = $true
        continue
    }
    if (-not $arg.StartsWith("-")) {
        $seenSubcommand = $true
    }
    $forwardArgs += $arg
}

$uv = Get-Command uv -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
$uvDir = if ($env:UV_INSTALL_DIR) { $env:UV_INSTALL_DIR } else { Join-Path $env:USERPROFILE ".local\bin" }
$uvPath = if ($uv) { $uv.Source } else { Join-Path $uvDir "uv.exe" }
if (-not (Test-Path -LiteralPath $uvPath -PathType Leaf)) {
    $uvInstaller = Join-Path ([IO.Path]::GetTempPath()) ("uv-install-" + [guid]::NewGuid() + ".ps1")
    try {
        Invoke-WebRequest -Uri "https://astral.sh/uv/install.ps1" -OutFile $uvInstaller
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $uvInstaller
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    } finally {
        Remove-Item -LiteralPath $uvInstaller -ErrorAction SilentlyContinue
    }
}

Write-Output "[1/3] Syncing Python worker environment..."
& $uvPath sync --locked --project (Join-Path $PSScriptRoot "python") --extra colab
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Output "[2/3] Installing desktop workspace dependencies..."
$pnpm = Get-Command pnpm -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $pnpm) {
    throw "pnpm is required. Install pnpm (https://pnpm.io/installation) and re-run bootstrap.ps1."
}
& $pnpm.Source --dir $PSScriptRoot install --frozen-lockfile
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Output "[3/3] Checking Rust toolchain..."
$cargo = Get-Command cargo -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $cargo) {
    Write-Warning "Rust (cargo) not found on PATH. Install from https://rustup.rs to build or run Comfy Workbench."
    exit 1
}
& $cargo.Source --version

if ($shouldBuild) {
    Write-Output "Building comfy-workbench-server and workbench CLI..."
    & $cargo.Source build --locked --manifest-path (Join-Path $PSScriptRoot "Cargo.toml") -p comfy-workbench-server -p workbench-cli
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

$cliBin = Find-WorkbenchCli
if ($forwardArgs.Count -gt 0) {
    if ($cliBin) {
        & $cliBin @forwardArgs
        exit $LASTEXITCODE
    }
    & $cargo.Source run --manifest-path (Join-Path $PSScriptRoot "Cargo.toml") -p workbench-cli -- @forwardArgs
    exit $LASTEXITCODE
}

if ($cliBin) {
    & $cliBin --help
    exit $LASTEXITCODE
}

Write-Output "Bootstrap complete. Run '.\studio.ps1 -Dev' to launch or '.\bootstrap.ps1 -Build' to build Rust binaries."
exit 0
