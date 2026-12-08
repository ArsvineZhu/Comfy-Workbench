[CmdletBinding()]
param(
    [switch]$Help,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$Arguments
)

$ErrorActionPreference = "Stop"

function Show-Usage {
    @"
Comfy Workbench Local ComfyUI Starter (start.ps1)

Usage:
  .\start.ps1                 Start local ComfyUI via running Comfy Workbench server (workbench compute local-start)
  .\start.ps1 <args...>       Forward arguments to workbench compute local-start
  .\start.ps1 -Help | --help  Show this help message

Note:
  Requires a running Comfy Workbench control-plane server (launch with .\studio.ps1 or comfy-workbench-server).
"@ | Write-Output
}

if ($Help -or ($Arguments.Count -ge 1 -and ($Arguments[0] -in @("--help", "-h")))) {
    Show-Usage
    exit 0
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

$cliArgs = @("compute", "local-start") + $Arguments
$cliBin = Find-WorkbenchCli
if ($cliBin) {
    & $cliBin @cliArgs
    $code = $LASTEXITCODE
} else {
    $cargo = Get-Command cargo -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $cargo) {
        throw "Neither workbench binary nor cargo found. Run .\bootstrap.ps1 -Build or install Rust from https://rustup.rs."
    }
    & $cargo.Source run --manifest-path (Join-Path $PSScriptRoot "Cargo.toml") -p workbench-cli -- @cliArgs
    $code = $LASTEXITCODE
}

if ($code -ne 0) {
    Write-Warning "Hint: Ensure Comfy Workbench server is running (e.g. '.\studio.ps1 -Web' or '.\studio.ps1')."
}
exit $code
