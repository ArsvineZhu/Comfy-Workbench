[CmdletBinding()]
param(
    [switch]$Dev,
    [switch]$Web,
    [switch]$Help,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$Arguments
)

$ErrorActionPreference = "Stop"

function Show-Usage {
    @"
Comfy Workbench v2 Launcher (studio.ps1)

Usage:
  .\studio.ps1                  Launch release Tauri app (falls back to --dev)
  .\studio.ps1 -Dev | --dev     Build comfy-workbench-server and launch Tauri dev shell
  .\studio.ps1 -Web | --web     Run comfy-workbench-server in browser web mode
  .\studio.ps1 <args...>        Forward subcommands to the workbench Rust CLI
  .\studio.ps1 -Help | --help   Show this help message
"@ | Write-Output
}

function Find-CargoBinary {
    param([string]$Name)
    foreach ($profile in @("release", "debug")) {
        $candidate = Join-Path $PSScriptRoot "target\$profile\$Name.exe"
        if (Test-Path -LiteralPath $candidate -PathType Leaf) {
            return $candidate
        }
    }
    return $null
}

function Require-Command {
    param([string]$Name, [string]$Hint)
    $cmd = Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $cmd) {
        throw $Hint
    }
    return $cmd.Source
}

function Invoke-DesktopDev {
    if (-not $env:CARGO_HTTP_MULTIPLEXING) { $env:CARGO_HTTP_MULTIPLEXING = "false" }
    $cargo = Require-Command "cargo" "Rust toolchain (cargo) is required. Install from https://rustup.rs first."
    $pnpm = Require-Command "pnpm" "pnpm is required to launch the desktop shell in dev mode."
    & $cargo build --manifest-path (Join-Path $PSScriptRoot "Cargo.toml") -p comfy-workbench-server
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    & $pnpm --dir (Join-Path $PSScriptRoot "apps\desktop") tauri dev
    exit $LASTEXITCODE
}

if ($Help -or ($Arguments.Count -ge 1 -and ($Arguments[0] -in @("--help", "-h")))) {
    Show-Usage
    exit 0
}

if ($Dev -or ($Arguments.Count -ge 1 -and $Arguments[0] -eq "--dev")) {
    Invoke-DesktopDev
}

if ($Web -or ($Arguments.Count -ge 1 -and $Arguments[0] -eq "--web")) {
    $extraArgs = if ($Arguments.Count -ge 1 -and $Arguments[0] -eq "--web") {
        if ($Arguments.Count -gt 1) { $Arguments[1..($Arguments.Count - 1)] } else { @() }
    } elseif ($Arguments) {
        $Arguments
    } else {
        @()
    }
    $spaDir = Join-Path $PSScriptRoot "apps\desktop\dist"
    $serverArgs = @("--web", "--spa-dir", $spaDir) + $extraArgs
    $serverBin = Find-CargoBinary "comfy-workbench-server"
    if ($serverBin) {
        & $serverBin @serverArgs
        exit $LASTEXITCODE
    }
    $cargo = Require-Command "cargo" "Rust toolchain (cargo) is required. Install from https://rustup.rs first."
    & $cargo run --manifest-path (Join-Path $PSScriptRoot "Cargo.toml") -p comfy-workbench-server -- @serverArgs
    exit $LASTEXITCODE
}

if ($Arguments.Count -eq 0) {
    $releaseExe = Join-Path $PSScriptRoot "apps\desktop\src-tauri\target\release\comfy-studio.exe"
    if (Test-Path -LiteralPath $releaseExe -PathType Leaf) {
        Start-Process -FilePath $releaseExe -WorkingDirectory $PSScriptRoot
        exit 0
    }
    Invoke-DesktopDev
}

$cliBin = Find-CargoBinary "workbench"
if ($cliBin) {
    & $cliBin @Arguments
    exit $LASTEXITCODE
}
$cargo = Require-Command "cargo" "Rust toolchain (cargo) is required. Install from https://rustup.rs first."
& $cargo run --manifest-path (Join-Path $PSScriptRoot "Cargo.toml") -p workbench-cli -- @Arguments
exit $LASTEXITCODE
