[CmdletBinding()]
param(
    [switch]$Dev,
    [switch]$Web,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$Arguments
)

$ErrorActionPreference = "Stop"

function Invoke-DesktopDev {
    param([string]$MissingMessage)
    if (-not $env:CARGO_HTTP_MULTIPLEXING) { $env:CARGO_HTTP_MULTIPLEXING = "false" }
    $pnpm = Get-Command pnpm -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $pnpm) {
        throw $MissingMessage
    }
    & $pnpm.Source --dir (Join-Path $PSScriptRoot "apps\desktop") tauri dev
    exit $LASTEXITCODE
}

if ($Dev -or ($Arguments.Count -eq 1 -and $Arguments[0] -eq "--dev")) {
    Invoke-DesktopDev "pnpm is required to run the Comfy Workbench desktop shell in dev mode."
}

$uv = Get-Command uv -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
$uvDir = if ($env:UV_INSTALL_DIR) { $env:UV_INSTALL_DIR } else { Join-Path $env:USERPROFILE ".local\bin" }
$uvPath = if ($uv) { $uv.Source } else { Join-Path $uvDir "uv.exe" }

if ($Web -or ($Arguments.Count -ge 1 -and $Arguments[0] -eq "--web")) {
    if (-not (Test-Path -LiteralPath $uvPath -PathType Leaf)) {
        throw "uv is required. Run bootstrap.ps1 or install uv first."
    }
    $extraArgs = if ($Arguments.Count -ge 1 -and $Arguments[0] -eq "--web") {
        if ($Arguments.Count -gt 1) { $Arguments[1..($Arguments.Count - 1)] } else { @() }
    } elseif ($Arguments) {
        $Arguments
    } else {
        @()
    }
    $serveArgs = @("serve", "--web", "--open") + $extraArgs
    & $uvPath run --project $PSScriptRoot --no-dev --locked --extra cloud --extra studio comfy-studio @serveArgs
    exit $LASTEXITCODE
}

if ($Arguments.Count -eq 0) {
    $releaseExe = Join-Path $PSScriptRoot "apps\desktop\src-tauri\target\release\comfy-studio.exe"
    if (Test-Path -LiteralPath $releaseExe -PathType Leaf) {
        Start-Process -FilePath $releaseExe -WorkingDirectory $PSScriptRoot
        exit 0
    }
    Invoke-DesktopDev "Built binary not found and pnpm is missing. Build apps/desktop or install pnpm first."
}

if (-not (Test-Path -LiteralPath $uvPath -PathType Leaf)) {
    throw "uv is required. Run bootstrap.ps1 or install uv first."
}

& $uvPath run --project $PSScriptRoot --no-dev --locked --extra cloud --extra studio comfy-studio @Arguments
exit $LASTEXITCODE
