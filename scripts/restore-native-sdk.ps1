#Requires -Version 7.0
[CmdletBinding()]
param(
    [string]$LockFile,
    [Parameter(Mandatory)][string]$Destination,
    [string]$Archive,
    [ValidateSet('win-x64', 'linux-x64', 'linux-arm64')][string]$Platform
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'runtime-nuget-common.ps1')

$reviewed = Get-ReviewedEngineRelease -LockFile $LockFile
if (-not $Platform) { $Platform = Get-HostSdkPlatform }
$name = $reviewed.SdkNames[$Platform]
if (-not $name) { throw "No $Platform native SDK is locked for engine $($reviewed.Version). Supply a matching -LockFile." }
$destinationPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Destination)
if (Test-Path -LiteralPath $destinationPath) { throw "SDK destination already exists: $destinationPath" }
$parent = Split-Path -Parent $destinationPath
$temporary = Assert-ReleaseChildPath -Parent $parent -Path (Join-Path $parent ('.lyflow-sdk-' + [guid]::NewGuid().ToString('N')))
[IO.Directory]::CreateDirectory($temporary) | Out-Null
try {
    if ($Archive) {
        $archivePath = (Resolve-Path -LiteralPath $Archive).Path
    } else {
        $published = Get-PublishedEngineRelease -Release $reviewed
        $archivePath = Join-Path $temporary $name
        Save-PublishedEngineAsset -Published $published -Name $name -OutFile $archivePath
    }
    $sdk = Join-Path $temporary 'sdk'
    $stream = [IO.File]::OpenRead($archivePath)
    try {
        $digest = (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash
        if ($digest -ne $reviewed.Assets[$name].sha256) { throw 'Native SDK archive SHA-256 differs from the lock.' }
        if ($Platform -eq 'win-x64') {
            Expand-RuntimeReleaseArchive -ArchivePath $archivePath -Destination $sdk
        } else {
            Expand-LinuxSdkArchive -ArchivePath $archivePath -Destination $sdk -Platform $Platform
        }
    } finally { $stream.Dispose() }
    $metadata = Get-Content -LiteralPath (Join-Path $sdk 'bin/lyflow-runtime.json') -Raw | ConvertFrom-Json
    if ($metadata.localValidationOnly -isnot [bool] -or $metadata.localValidationOnly -or
        $metadata.engineVersion -cne $reviewed.Version -or
        $metadata.sourceRevision -cne $reviewed.Revision -or
        ($Platform -ne 'win-x64' -and ($metadata.abiVersion -cne $reviewed.Version -or
            "linux-$($metadata.architecture)" -cne $Platform))) {
        throw 'Native SDK runtime identity differs from the lock or is for local validation only.'
    }
    [IO.Directory]::Move($sdk, $destinationPath)
    $destinationPath
} finally {
    Remove-Item -LiteralPath $temporary -Recurse -Force
}
