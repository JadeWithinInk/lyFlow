#Requires -Version 7.0
. (Join-Path $PSScriptRoot 'reviewed-engine-release.ps1')

function Assert-ReleaseExit {
    param([string]$Operation)
    if ($LASTEXITCODE -ne 0) { throw "$Operation failed (exit $LASTEXITCODE)" }
}

function Get-HostSdkPlatform {
    $arch = [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture.ToString().ToLowerInvariant()
    if ($IsLinux -and $arch -in @('x64', 'arm64')) { return "linux-$arch" }
    if ($IsWindows -and $arch -eq 'x64') { return 'win-x64' }
    throw "Unsupported SDK host: $([Runtime.InteropServices.RuntimeInformation]::RuntimeIdentifier)"
}

function Expand-LinuxSdkArchive {
    param(
        [Parameter(Mandatory)][string]$ArchivePath,
        [Parameter(Mandatory)][string]$Destination,
        [Parameter(Mandatory)][ValidateSet('linux-x64', 'linux-arm64')][string]$Platform
    )
    $python = if ($IsLinux) { 'python3' } else { 'python' }
    & $python (Join-Path $PSScriptRoot 'expand-linux-sdk.py') $ArchivePath $Destination $Platform
    Assert-ReleaseExit 'Extract Linux SDK'
}

function Assert-ReleaseChildPath {
    param([string]$Path, [string]$Parent)
    $full = [IO.Path]::GetFullPath($Path)
    $base = [IO.Path]::GetFullPath($Parent).TrimEnd('\', '/')
    if (-not $full.StartsWith($base + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing path outside release workspace: $full (parent: $base)"
    }
    $cursor = $full
    while ($cursor -and $cursor.Length -ge $base.Length) {
        if (Test-Path -LiteralPath $cursor) {
            $item = Get-Item -LiteralPath $cursor -Force
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Release path contains a reparse point: $cursor" }
        }
        $cursor = Split-Path -Parent $cursor
    }
    return $full
}

function Get-ReleaseVersion {
    param([string]$Root)
    $version = (Get-Content -LiteralPath (Join-Path $Root 'package.json') -Raw | ConvertFrom-Json).version
    if ($version -notmatch '^\d+\.\d+\.\d+$') { throw "Unsupported product version: $version" }
    foreach ($relative in @('app/package.json', 'packages/contract/package.json', 'packages/editor/package.json', 'packages/visualization/package.json', 'examples/host-react/package.json', 'bridge/tauri.conf.json')) {
        $actual = (Get-Content -LiteralPath (Join-Path $Root $relative) -Raw | ConvertFrom-Json).version
        if ($actual -ne $version) { throw "Version mismatch in ${relative}: expected $version, got $actual" }
    }
    $source = Get-Content -LiteralPath (Join-Path $Root 'Cargo.toml') -Raw
    if ($source -notmatch '(?m)^\[workspace\.package\]\r?\nversion\s*=\s*"([^"\r\n]+)"' -or $Matches[1] -ne $version) { throw 'Version mismatch in Cargo.toml' }
    return $version
}

function New-PublicSdkArchive {
    param([string]$SdkDirectory, [string]$ArchivePath)
    [IO.Compression.ZipFile]::CreateFromDirectory($SdkDirectory, $ArchivePath)
    $zip = [IO.Compression.ZipFile]::Open($ArchivePath, [IO.Compression.ZipArchiveMode]::Update)
    try {
        $timestamp = [DateTimeOffset]::new(1980, 1, 1, 0, 0, 0, [TimeSpan]::Zero)
        foreach ($entry in $zip.Entries) { $entry.LastWriteTime = $timestamp }
    } finally { $zip.Dispose() }
}
