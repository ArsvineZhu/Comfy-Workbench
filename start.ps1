[CmdletBinding()]
param(
    [int]$Port,
    [string]$Listen,
    [string]$Backend,
    [switch]$NoBrowser,
    [switch]$NoVerify,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$ComfyArguments
)

$ErrorActionPreference = "Stop"
$uv = Get-Command uv -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
$uvDir = if ($env:UV_INSTALL_DIR) { $env:UV_INSTALL_DIR } else { Join-Path $env:USERPROFILE ".local\bin" }
$uvPath = if ($uv) { $uv.Source } else { Join-Path $uvDir "uv.exe" }
if (-not (Test-Path -LiteralPath $uvPath -PathType Leaf)) {
    throw "uv is required. Run bootstrap.ps1 or install uv first."
}

$manifest = Join-Path $PSScriptRoot "manifest.toml"
$launchArgs = @("--manifest", $manifest, "start")
if ($PSBoundParameters.ContainsKey("Port")) { $launchArgs += @("--port", "$Port") }
if ($Listen) { $launchArgs += @("--listen", $Listen) }
if ($Backend) { $launchArgs += @("--backend", $Backend) }
if (-not $NoBrowser) { $launchArgs += "--open" }
if ($NoVerify) { $launchArgs += "--no-verify" }
if ($ComfyArguments) { $launchArgs += @("--") + $ComfyArguments }

& $uvPath run --project $PSScriptRoot --no-dev --locked comfy-kit @launchArgs
exit $LASTEXITCODE
