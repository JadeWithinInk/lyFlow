#Requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$OutputDir,
    [string]$AssetsDir
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'release-common.ps1')
$root = Split-Path -Parent $PSScriptRoot
if (!$IsLinux -or [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne 'X64') {
    throw 'The combined Linux SDK build requires Ubuntu 24.04 x64.'
}
$os = Get-Content -LiteralPath /etc/os-release
if (!($os -cmatch '^ID="?ubuntu"?$') -or !($os -cmatch '^VERSION_ID="?24\.04"?$')) {
    throw 'The combined Linux SDK build requires Ubuntu 24.04 x64.'
}
$revision = git -C $root rev-parse HEAD
Assert-ReleaseExit 'Read tool revision'
$dirty = git -C $root status --porcelain
Assert-ReleaseExit 'Check tool sources'
if ($dirty) { throw 'A clean tool checkout is required.' }
$version = Get-ReleaseVersion -Root $root
$release = Get-ReviewedEngineRelease -Root $root
$platforms = @('linux-x64', 'linux-arm64', 'linux-arm64-rknn')
$names = foreach ($platform in $platforms) {
    if (!$release.SdkNames.ContainsKey($platform)) { throw "Missing locked SDK for $platform." }
    $release.SdkNames[$platform]
}
$output = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDir)
if (Test-Path -LiteralPath $output) { throw "Choose a new output directory: $output" }
$parent = Split-Path -Parent $output
$stage = Assert-ReleaseChildPath -Parent $parent -Path (Join-Path $parent ('.lyflow-linux-' + [guid]::NewGuid().ToString('N')))
$verified = Join-Path $stage 'verified'
[void][IO.Directory]::CreateDirectory($verified)
$oldCross = $env:LYFLOW_CROSS_ARM64
$token = $env:GH_TOKEN
try {
    if ($AssetsDir) {
        $assets = (Resolve-Path -LiteralPath $AssetsDir).Path
    } else {
        $published = Get-PublishedEngineRelease -Release $release
        $assets = $stage
        foreach ($name in $names) {
            Save-PublishedEngineAsset -Published $published -Name $name -OutFile (Join-Path $assets $name)
        }
    }
    $env:GH_TOKEN = $null
    Assert-ReviewedEngineAssets -Release $release -Directory $assets -Names $names
    $digests = [ordered]@{}
    foreach ($platform in $platforms) {
        $env:LYFLOW_CROSS_ARM64 = if ($platform -ceq 'linux-x64') { $null } else { '1' }
        $archive = Join-Path $assets $release.SdkNames[$platform]
        $dir = Join-Path $stage $platform
        & (Join-Path $PSScriptRoot 'package-tools.ps1') -Platform $platform -Archive $archive -OutputDir $dir
        & (Join-Path $root 'tests/release/test-public-tools.ps1') -Platform $platform -AssetsDir $dir -Workspace "$dir-test"
        foreach ($name in @("lyflow-sdk-$platform-v$version.tar.gz", "lyflow-runtime-$platform.json")) {
            $file = Join-Path $verified $name
            [IO.File]::Move((Join-Path $dir $name), $file)
            $digests[$name] = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
        }
    }
    [ordered]@{
        schemaVersion = 1
        toolRevision = $revision
        engineRevision = $release.Revision
        version = $version
        assets = $digests
    } | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath (Join-Path $verified 'linux-verification.json') -Encoding utf8NoBOM
    [IO.Directory]::Move($verified, $output)
    Write-Host "Verified Linux SDKs: $output"
} finally {
    $env:LYFLOW_CROSS_ARM64 = $oldCross
    $env:GH_TOKEN = $token
    Remove-Item -LiteralPath $stage -Recurse -Force
}
