#Requires -Version 7.0
. (Join-Path $PSScriptRoot 'reviewed-engine-release.ps1')

function Assert-ReleaseExit {
    param([string]$Operation)
    if ($LASTEXITCODE -ne 0) { throw "$Operation failed (exit $LASTEXITCODE)" }
}

function Get-HostSdkPlatform {
    param([string]$Platform)
    $arch = [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture.ToString().ToLowerInvariant()
    if ($IsLinux -and $arch -in @('x64', 'arm64')) { $native = "linux-$arch" }
    elseif ($IsWindows -and $arch -eq 'x64') { $native = 'win-x64' }
    else { throw "Unsupported SDK host: $([Runtime.InteropServices.RuntimeInformation]::RuntimeIdentifier)" }
    if ($env:LYFLOW_CROSS_ARM64 -eq '1') {
        if ($native -cne 'linux-x64' -or $Platform -cnotin @('linux-arm64', 'linux-arm64-rknn')) {
            throw 'LYFLOW_CROSS_ARM64=1 requires a Linux x64 host and an explicit ARM64 SDK platform.'
        }
        return $Platform
    }
    if (-not $Platform) { return $native }
    if ($Platform -cne $native -and -not ($native -ceq 'linux-arm64' -and $Platform -ceq 'linux-arm64-rknn')) {
        throw "Run $Platform SDK packaging and acceptance on a matching host, got $native."
    }
    return $Platform
}

function New-SdkLauncher {
    param([string]$Directory, [string]$Executable)
    if ($env:LYFLOW_CROSS_ARM64 -ne '1') { return $Executable }
    $name = if ($Executable) { [IO.Path]::GetFileName($Executable) } else { 'run-arm64' }
    $launcher = Join-Path $Directory $name
    $target = if ($Executable) { "'" + $Executable.Replace("'", "'\''") + "' " } else { '' }
    $command = "#!/bin/sh`nunset PYTHONHOME LD_LIBRARY_PATH`n" + 'exec /usr/bin/qemu-aarch64 -L /usr/aarch64-linux-gnu ' + $target + '"$@"' + "`n"
    [IO.File]::WriteAllText($launcher, $command)
    chmod 700 $launcher
    Assert-ReleaseExit 'Make QEMU launcher executable'
    return $launcher
}

function Expand-LinuxSdkArchive {
    param(
        [Parameter(Mandatory)][string]$ArchivePath,
        [Parameter(Mandatory)][string]$Destination,
        [Parameter(Mandatory)][ValidateSet('linux-x64', 'linux-arm64', 'linux-arm64-rknn')][string]$Platform
    )
    $python = if ($IsLinux) { 'python3' } else { 'python' }
    $native = $Platform -creplace '-rknn$'
    & $python (Join-Path $PSScriptRoot 'expand-linux-sdk.py') $ArchivePath $Destination $native
    Assert-ReleaseExit 'Extract Linux SDK'
    $metadata = Get-Content -LiteralPath (Join-Path $Destination 'bin/lyflow-runtime.json') -Raw | ConvertFrom-Json -AsHashtable
    $rknn = $Platform -ceq 'linux-arm64-rknn'
    if ("linux-$($metadata.architecture)" -cne $native -or
        (($rknn -or $metadata.Contains('platform')) -and $metadata['platform'] -cne $native) -or
        ($rknn -and $metadata['variant'] -cne 'rknn') -or
        (-not $rknn -and $metadata.Contains('variant'))) {
        throw "Linux SDK platform or variant differs from $Platform."
    }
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
