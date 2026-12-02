[CmdletBinding()]
param(
    [switch]$Dev,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$Arguments
)

$ErrorActionPreference = "Stop"

if ($Dev -or ($Arguments.Count -eq 1 -and $Arguments[0] -eq "--dev")) {
    if (-not $env:CARGO_HTTP_MULTIPLEXING) { $env:CARGO_HTTP_MULTIPLEXING = "false" }
    $pnpm = Get-Command pnpm -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $pnpm) {
        throw "pnpm is required to run the ComfyStudio desktop shell in dev mode."
    }
    & $pnpm.Source --dir (Join-Path $PSScriptRoot "apps\desktop") tauri dev
    exit $LASTEXITCODE
}

if ($Arguments.Count -eq 0) {
    $releaseExe = Join-Path $PSScriptRoot "apps\desktop\src-tauri\target\release\comfy-studio.exe"
    if (Test-Path -LiteralPath $releaseExe -PathType Leaf) {
        Start-Process -FilePath $releaseExe -WorkingDirectory $PSScriptRoot
        exit 0
    }
    if (-not $env:CARGO_HTTP_MULTIPLEXING) { $env:CARGO_HTTP_MULTIPLEXING = "false" }
    $pnpm = Get-Command pnpm -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $pnpm) {
        throw "Built binary not found and pnpm is missing. Build apps/desktop or install pnpm first."
    }
    & $pnpm.Source --dir (Join-Path $PSScriptRoot "apps\desktop") tauri dev
    exit $LASTEXITCODE
}

$uv = Get-Command uv -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
$uvDir = if ($env:UV_INSTALL_DIR) { $env:UV_INSTALL_DIR } else { Join-Path $env:USERPROFILE ".local\bin" }
$uvPath = if ($uv) { $uv.Source } else { Join-Path $uvDir "uv.exe" }
if (-not (Test-Path -LiteralPath $uvPath -PathType Leaf)) {
    throw "uv is required. Run bootstrap.ps1 or install uv first."
}

& $uvPath run --project $PSScriptRoot --no-dev --extra cloud --extra studio comfy-studio @Arguments
exit $LASTEXITCODE
