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

function Invoke-LinuxJobs {
    param([string[]]$Platforms, [scriptblock]$Task)
    $jobs = @()
    try {
        foreach ($platform in $Platforms) {
            $jobs += Start-Job -Name $platform -ScriptBlock $Task -ArgumentList $platform
        }
        $jobs | Receive-Job -Wait -ErrorAction Continue
        foreach ($job in $jobs) {
            if ($job.State -ne 'Completed') { throw "Linux SDK job failed: $($job.Name)" }
        }
    } finally {
        $jobs | Remove-Job -Force
    }
}

$token = $env:GH_TOKEN
try {
    if ($AssetsDir) {
        $assets = (Resolve-Path -LiteralPath $AssetsDir).Path
    } else {
        $published = Get-PublishedEngineRelease -Release $release
        $assets = $stage
        Invoke-LinuxJobs $names {
            param($name)
            $ErrorActionPreference = 'Stop'
            . (Join-Path $using:root 'scripts/reviewed-engine-release.ps1')
            Save-PublishedEngineAsset -Published $using:published -Name $name -OutFile (Join-Path $using:assets $name)
        }
    }
    $env:GH_TOKEN = $null
    Assert-ReviewedEngineAssets -Release $release -Directory $assets -Names $names
    $sdkNames = $release.SdkNames
    $target = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $root 'build/release-rust' }
    Invoke-LinuxJobs @('linux-x64', 'linux-arm64') {
        param($platform)
        $ErrorActionPreference = 'Stop'
        $sdkNames = $using:sdkNames
        $env:CARGO_TARGET_DIR = Join-Path $using:target $platform
        $env:CARGO_BUILD_JOBS = if ($env:CARGO_BUILD_JOBS) { [Math]::Clamp([int]$env:CARGO_BUILD_JOBS -shr 1, 1, 6) } else { 3 }
        $env:TMPDIR = [IO.Directory]::CreateDirectory((Join-Path $using:stage "$platform-tmp")).FullName
        $env:LYFLOW_WORK_DIR = Join-Path $using:stage "$platform-work"
        $env:LYFLOW_CROSS_ARM64 = if ($platform -ceq 'linux-arm64') { '1' }
        $options = @{}
        if ($platform -ceq 'linux-arm64') {
            $options.RknnArchive = Join-Path $using:assets $sdkNames['linux-arm64-rknn']
        }
        $archive = Join-Path $using:assets $sdkNames[$platform]
        & (Join-Path $using:root 'scripts/package-tools.ps1') -Platform $platform -Archive $archive -OutputDir (Join-Path $using:stage $platform) @options
    }
    Invoke-LinuxJobs $platforms {
        param($platform)
        $ErrorActionPreference = 'Stop'
        $env:LYFLOW_CROSS_ARM64 = if ($platform -cne 'linux-x64') { '1' }
        $env:TMPDIR = [IO.Directory]::CreateDirectory((Join-Path $using:stage "$platform-test-tmp")).FullName
        $env:LYFLOW_WORK_DIR = Join-Path $using:stage "$platform-test-work"
        $env:CMAKE_BUILD_PARALLEL_LEVEL = '4'
        $env:OMP_NUM_THREADS = '4'
        $env:OPENBLAS_NUM_THREADS = '4'
        $dir = Join-Path $using:stage ($platform -creplace '-rknn$')
        & (Join-Path $using:root 'tests/release/test-public-tools.ps1') -Platform $platform -AssetsDir $dir -Workspace (Join-Path $using:stage "$platform-test")
    }
    $digests = [ordered]@{}
    foreach ($platform in $platforms) {
        $dir = Join-Path $stage ($platform -creplace '-rknn$')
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
    $env:GH_TOKEN = $token
    Remove-Item -LiteralPath $stage -Recurse -Force
}
