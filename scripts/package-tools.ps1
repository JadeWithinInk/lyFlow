#Requires -Version 7.0
[CmdletBinding()]
param(
    [string]$Archive,
    [string]$LockFile,
    [string]$OutputDir,
    [string]$ExpectedTag,
    [string]$SourceRoot = (Split-Path -Parent $PSScriptRoot),
    [string]$Platform,
    [string]$RknnArchive
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'release-common.ps1')
$root = (Resolve-Path -LiteralPath $SourceRoot).Path
$version = Get-ReleaseVersion -Root $root
$Platform = Get-HostSdkPlatform -Platform $Platform
if ($RknnArchive) {
    if ($Platform -cne 'linux-arm64') { throw 'Only the ARM64 CPU SDK can share its CLI with RKNN.' }
    $RknnArchive = (Resolve-Path -LiteralPath $RknnArchive).Path
}
$executable = $IsLinux ? 'lyflow' : 'lyflow.exe'
$library = $IsLinux ? 'liblyflow_core.so' : 'lyflow_core.dll'
if ($ExpectedTag) {
    $head = git -C $root rev-parse HEAD
    Assert-ReleaseExit 'Read public tool revision'
    $tagRevision = git -C $root rev-parse --verify "refs/tags/$ExpectedTag^{commit}"
    Assert-ReleaseExit 'Resolve public release tag'
    $dirty = git -C $root status --porcelain
    Assert-ReleaseExit 'Check public release sources'
    if ($ExpectedTag -cne "v$version" -or $head -cne $tagRevision -or $dirty) { throw "Tool sources must be a clean checkout of v$version." }
}
$LockFile = (Get-ReviewedEngineRelease -Root $root -LockFile $LockFile).Path
if ($Archive) { $Archive = (Resolve-Path -LiteralPath $Archive).Path }
if (-not $OutputDir) {
    $OutputDir = Join-Path $root "build/public-tools-v$version"
    if ($IsLinux) { $OutputDir += "-$Platform" }
}
$output = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDir)
if (Test-Path -LiteralPath $output) { throw "Choose a new output directory: $output" }
$parent = Split-Path -Parent $output
$stage = Assert-ReleaseChildPath -Parent $parent -Path (Join-Path $parent ('.lyflow-tools-' + [guid]::NewGuid().ToString('N')))
$assets = Join-Path $stage 'assets'
[void][IO.Directory]::CreateDirectory($assets)

function Add-ToolPackage {
    param([string]$Platform, [string]$Sdk)
    $env:LYFLOW_NATIVE_SDK = $sdk
    $binary = Join-Path $sdk "bin/$executable"
    [IO.File]::Copy((Join-Path $targetDir "release/$executable"), $binary, $false)
    $cli = New-SdkLauncher -Directory $stage -Executable $binary
    $runtimeFile = Join-Path $sdk 'bin/lyflow-runtime.json'
    $runtime = Get-Content -LiteralPath $runtimeFile -Raw | ConvertFrom-Json
    $info = & $cli info | ConvertFrom-Json
    Assert-ReleaseExit 'Inspect packaged CLI'
    if ($info.version -cne $runtime.engineVersion -or $info.corePath -ine (Join-Path $sdk "bin/$library") -or
        -not $info.buildIdentity.EndsWith("-source-$($runtime.sourceRevision)")) { throw 'CLI did not load the locked engine from the SDK.' }
    & $cli manifest --check
    Assert-ReleaseExit 'Check packaged CLI manifest'
    $lines = @(& $cli run (Join-Path $sdk 'examples/p2-expression.lyflow.json') --summary)
    Assert-ReleaseExit 'Run packaged example'
    $result = $lines[-1] | ConvertFrom-Json
    if ($result.status -cne 'ok' -or $result.outputs.mean.state -cne 'value') { throw 'CLI did not return the example output.' }

    if ($IsLinux) {
        $tarball = Join-Path $assets "lyflow-sdk-$Platform-v$version.tar.gz"
        & tar --sort=name --mtime=@315532800 --owner=0 --group=0 --numeric-owner --hard-dereference -czf $tarball -C $sdk .
        Assert-ReleaseExit 'Pack Linux SDK'
        [IO.File]::Copy($runtimeFile, (Join-Path $assets "lyflow-runtime-$Platform.json"))
    } else {
        & node (Join-Path $root 'packages/editor/scripts/pack.mjs') --pack-destination $assets
        Assert-ReleaseExit 'Pack editor from public sources'
        [IO.File]::Move((Join-Path $assets "lyflow-editor-$version.tgz"), (Join-Path $assets "lyflow-editor-v$version.tgz"))
        New-PublicSdkArchive -SdkDirectory $sdk -ArchivePath (Join-Path $assets "lyflow-sdk-win-x64-v$version.zip")
        [IO.File]::Copy($runtimeFile, (Join-Path $assets 'lyflow-runtime.json'))
    }
}

$oldSdk = $env:LYFLOW_NATIVE_SDK
$oldCore = $env:LYFLOW_PREBUILT_CORE_DIR
$oldTarget = $env:CARGO_TARGET_DIR
Push-Location -LiteralPath $root
try {
    $restore = Join-Path $PSScriptRoot 'restore-native-sdk.ps1'
    $sdk = & $restore -Platform $Platform -LockFile $LockFile -Archive $Archive -Destination (Join-Path $stage 'sdk')
    $env:LYFLOW_NATIVE_SDK = $sdk
    $env:LYFLOW_PREBUILT_CORE_DIR = $null
    if (-not $env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR = Join-Path $root 'build/release-rust' }
    $env:CARGO_TARGET_DIR = [IO.Path]::GetFullPath($env:CARGO_TARGET_DIR)
    $cargoArgs = @()
    $targetDir = $env:CARGO_TARGET_DIR
    if ($env:LYFLOW_CROSS_ARM64 -eq '1') {
        $target = 'aarch64-unknown-linux-gnu'
        $cargoArgs = @('--target', $target, '--config', 'target.aarch64-unknown-linux-gnu.linker="/usr/bin/aarch64-linux-gnu-gcc"')
        $targetDir = Join-Path $targetDir $target
    }
    & cargo build --release --locked -p lyflow-app --bin lyflow --no-default-features --features mcp @cargoArgs
    Assert-ReleaseExit 'Build Release CLI'
    Add-ToolPackage -Platform $Platform -Sdk $sdk
    if ($RknnArchive) {
        $rknn = & $restore -Platform linux-arm64-rknn -LockFile $LockFile -Archive $RknnArchive -Destination (Join-Path $stage 'rknn')
        Add-ToolPackage -Platform linux-arm64-rknn -Sdk $rknn
    }
    [IO.Directory]::Move($assets, $output)
    Write-Host "Packaged public tools in $output"
} finally {
    Pop-Location
    $env:LYFLOW_NATIVE_SDK = $oldSdk
    $env:LYFLOW_PREBUILT_CORE_DIR = $oldCore
    $env:CARGO_TARGET_DIR = $oldTarget
    Remove-Item -LiteralPath $stage -Recurse -Force
}
