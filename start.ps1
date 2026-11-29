[CmdletBinding()]
param(
    [int]$Port = 8188,
    [string]$Listen = "127.0.0.1",
    [switch]$NoBrowser,
    [switch]$NoVerify
)

$ErrorActionPreference = "Stop"
$RepoRoot = $PSScriptRoot
$localBin = Join-Path $env:USERPROFILE ".local\bin"
if ((Test-Path $localBin) -and ($env:PATH -notlike "*$localBin*")) {
    $env:PATH = "$localBin;$env:PATH"
}

$env:COMFY_KIT_HOME = $RepoRoot
$argsList = @("start", "--port", "$Port", "--listen", $Listen)
if (-not $NoBrowser) { $argsList += "--open" }
if ($NoVerify) { $argsList += "--no-verify" }

& comfy-kit @argsList
if ($LASTEXITCODE -ne 0) {
    Write-Host "ComfyUI exited with code $LASTEXITCODE." -ForegroundColor Red
    exit $LASTEXITCODE
}
