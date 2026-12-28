#Requires -Version 7.0
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
. (Join-Path $root 'scripts/release-common.ps1')
$restore = Join-Path $root 'scripts/restore-native-sdk.ps1'
$scratch = [IO.Directory]::CreateTempSubdirectory('lyflow-linux-restore-').FullName
try {
    $lock = (Get-ReviewedEngineRelease -Root $root).Sdk | ConvertTo-Json -Depth 8 | ConvertFrom-Json -AsHashtable
    $lockFile = Join-Path $scratch 'engine.json'
    $bin = [IO.Directory]::CreateDirectory((Join-Path $scratch 'bin')).FullName
    $version = $lock.engineVersion
    $base = $lock.url.Substring(0, $lock.url.LastIndexOf('/'))
    if ($IsLinux) { New-Item -ItemType SymbolicLink -Path (Join-Path $bin 'alias.so') -Target 'liblyflow_core.so' | Out-Null }
    foreach ($platform in @('linux-x64', 'linux-arm64', 'linux-arm64-rknn')) {
        $arch = $platform.Split('-')[1]
        $archive = Join-Path $scratch "$platform.tar.gz"
        $machine = if ($arch -eq 'x64') { 62 } else { 183 }
        [IO.File]::WriteAllBytes((Join-Path $bin 'liblyflow_core.so'), [byte[]](127,69,76,70,2,1,0,0,0,0,0,0,0,0,0,0,3,0,$machine,0))
        $identity = @{
            architecture = $arch; localValidationOnly = $false; engineVersion = $version
            abiVersion = $version; sourceRevision = $lock.sourceRevision
        }
        if ($arch -eq 'arm64') { $identity.platform = 'linux-arm64' }
        if ($platform -eq 'linux-arm64-rknn') { $identity.variant = 'rknn' }
        $identity | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $bin 'lyflow-runtime.json')
        tar -czf $archive -C $scratch bin
        Assert-ReleaseExit 'Create SDK fixture'
        $lock[$platform] = @{
            sdk = @{ url = "$base/lyflow-native-sdk-$platform-v$version.tar.gz"; sha256 = (Get-FileHash -LiteralPath $archive).Hash }
            runtime = @{ url = "$base/lyflow-runtime-$platform-v$version.tar.gz"; sha256 = $lock.runtime.sha256 }
        }
        if ($platform -eq 'linux-arm64-rknn') {
            $lock[$platform].platform = $identity.platform
            $lock[$platform].variant = $identity.variant
        }
        $lock | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $lockFile
        $destination = Join-Path $scratch $platform
        $null = & $restore -LockFile $lockFile -Archive $archive -Platform $platform -Destination $destination
        if ($IsLinux -and (Get-Item -LiteralPath (Join-Path $destination 'bin/alias.so')).LinkTarget -cne 'liblyflow_core.so') {
            throw 'SDK link was not preserved.'
        }
    }
    $release = Get-ReviewedEngineRelease -LockFile $lockFile
    if ($release.Assets.Count -ne 9 -or $release.LinuxPlatforms.Count -ne 3) { throw 'Expected three Linux SDK/runtime pairs and all Windows assets.' }
    $destination = Join-Path $scratch 'rejected'
    foreach ($case in @(
        @{ target = 'linux-x64'; source = 'linux-arm64'; expected = '*SHA-256*' },
        @{ target = 'linux-arm64'; source = 'linux-arm64'; changeRevision = $true; expected = '*runtime identity*' },
        @{ target = 'linux-arm64'; source = 'linux-arm64-rknn'; matchHash = $true; expected = '*platform or variant*' },
        @{ target = 'linux-arm64-rknn'; source = 'linux-arm64'; matchHash = $true; expected = '*platform or variant*' }
    )) {
        $lock = $release.Sdk | ConvertTo-Json -Depth 8 | ConvertFrom-Json -AsHashtable
        $platform = $case.target
        $archive = Join-Path $scratch "$($case.source).tar.gz"
        if ($case['changeRevision']) { $lock.sourceRevision = '0' * 40 }
        if ($case['matchHash']) { $lock[$platform].sdk.sha256 = $lock[$case.source].sdk.sha256 }
        $lock | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $lockFile
        $message = ''
        try { $null = & $restore -LockFile $lockFile -Archive $archive -Platform $platform -Destination $destination }
        catch { $message = $_.Exception.Message }
        if ($message -notlike $case.expected -or (Test-Path -LiteralPath $destination)) {
            throw "Invalid SDK rejection failed: $($case.source) as $platform. $message"
        }
    }
    $lock['linux-arm64-rknn'].platform = 'linux-x64'
    $lock | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $lockFile
    $message = ''
    try { $null = Get-ReviewedEngineRelease -LockFile $lockFile } catch { $message = $_.Exception.Message }
    if ($message -notlike '*requires platform linux-arm64*') { throw "Unexpected RKNN lock validation: $message" }
} finally {
    $safe = Assert-ReleaseChildPath -Path $scratch -Parent ([IO.Path]::GetTempPath())
    Remove-Item -LiteralPath $safe -Recurse -Force
}
