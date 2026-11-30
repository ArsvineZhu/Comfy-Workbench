[CmdletBinding()]
param(
    [Alias("Cuda")]
    [string]$Backend,
    [string]$Group,
    [switch]$HfMirror,
    [string]$HfEndpoint,
    [switch]$SkipDeps,
    [switch]$SkipModels,
    [switch]$SkipRelease,
    [string]$ImportDir,
    [string]$GithubToken,
    [switch]$ForceWorkflows,
    [switch]$ApplyExisting
)

$ErrorActionPreference = "Stop"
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

$manifest = Join-Path $PSScriptRoot "manifest.toml"
$setupArgs = @("--manifest", $manifest, "setup")
if ($Backend) { $setupArgs += @("--backend", $Backend) }
if ($Group) { $setupArgs += @("--group", $Group) }
if ($HfMirror) { $setupArgs += "--hf-mirror" }
if ($HfEndpoint) { $setupArgs += @("--hf-endpoint", $HfEndpoint) }
if ($SkipDeps) { $setupArgs += "--skip-deps" }
if ($SkipModels) { $setupArgs += "--skip-models" }
if ($SkipRelease) { $setupArgs += "--skip-release" }
if ($ImportDir) { $setupArgs += @("--import-dir", $ImportDir) }
if ($GithubToken) { $setupArgs += @("--github-token", $GithubToken) }
if ($ForceWorkflows) { $setupArgs += "--force-workflows" }
if ($ApplyExisting) { $setupArgs += "--apply-existing" }

& $uvPath run --project $PSScriptRoot --no-dev --locked comfy-kit @setupArgs
exit $LASTEXITCODE
