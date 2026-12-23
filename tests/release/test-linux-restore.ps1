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
    $archive = Join-Path $scratch 'sdk.tar.gz'
    $bin = [IO.Directory]::CreateDirectory((Join-Path $scratch 'bin')).FullName
    $version = $lock.engineVersion
    $base = $lock.url.Substring(0, $lock.url.LastIndexOf('/'))
    if ($IsLinux) { New-Item -ItemType SymbolicLink -Path (Join-Path $bin 'alias.so') -Target 'liblyflow_core.so' | Out-Null }
    foreach ($arch in @('x64', 'arm64')) {
        $platform = "linux-$arch"
        $machine = if ($arch -eq 'x64') { 62 } else { 183 }
        [IO.File]::WriteAllBytes((Join-Path $bin 'liblyflow_core.so'), [byte[]](127,69,76,70,2,1,0,0,0,0,0,0,0,0,0,0,3,0,$machine,0))
        @{
            architecture = $arch; localValidationOnly = $false; engineVersion = $version
            abiVersion = $version; sourceRevision = $lock.sourceRevision
        } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $bin 'lyflow-runtime.json')
        tar -czf $archive -C $scratch bin
        Assert-ReleaseExit 'Create SDK fixture'
        $lock[$platform] = @{
            sdk = @{ url = "$base/lyflow-native-sdk-$platform-v$version.tar.gz"; sha256 = (Get-FileHash -LiteralPath $archive).Hash }
            runtime = @{ url = "$base/lyflow-runtime-$platform-v$version.tar.gz"; sha256 = $lock.runtime.sha256 }
        }
        $lock | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $lockFile
        $destination = Join-Path $scratch $platform
        $null = & $restore -LockFile $lockFile -Archive $archive -Platform $platform -Destination $destination
        if ($IsLinux -and (Get-Item -LiteralPath (Join-Path $destination 'bin/alias.so')).LinkTarget -cne 'liblyflow_core.so') {
            throw 'SDK link was not preserved.'
        }
    }
    $release = Get-ReviewedEngineRelease -LockFile $lockFile
    if ($release.Assets.Count -ne 7 -or $release.LinuxPlatforms.Count -ne 2) { throw 'Expected two Linux SDK/runtime pairs and all Windows assets.' }
    $destination = Join-Path $scratch 'rejected'
    foreach ($case in @('digest', 'revision')) {
        $platform = if ($case -eq 'digest') { 'linux-x64' } else { 'linux-arm64' }
        $expected = if ($case -eq 'digest') { '*SHA-256*' } else { '*runtime identity*' }
        $lock.sourceRevision = '0' * 40
        $lock | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $lockFile
        $message = ''
        try { $null = & $restore -LockFile $lockFile -Archive $archive -Platform $platform -Destination $destination }
        catch { $message = $_.Exception.Message }
        if ($message -notlike $expected -or (Test-Path -LiteralPath $destination)) { throw "Invalid SDK rejection failed: $case $message" }
    }
} finally {
    $safe = Assert-ReleaseChildPath -Path $scratch -Parent ([IO.Path]::GetTempPath())
    Remove-Item -LiteralPath $safe -Recurse -Force
}
