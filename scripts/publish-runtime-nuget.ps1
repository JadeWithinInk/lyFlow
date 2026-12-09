#Requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Tag,
    [switch]$PackageOnly,
    [switch]$VerifyPublishedPackage,
    [string]$ReviewedAssetsDir,
    [string]$OutputDir,
    [string]$CredentialFile,
    [string]$NuGetPath
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'runtime-nuget-common.ps1')
if ($Tag -notmatch '^v((0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*))$') { throw 'Only formal vX.Y.Z releases can be published.' }
$toolVersion = $Matches[1]
if ($ReviewedAssetsDir -and -not $PackageOnly) { throw 'Local assets require -PackageOnly and a reviewed engine lock.' }
if ($VerifyPublishedPackage -and $PackageOnly) { throw 'Choose either -VerifyPublishedPackage or -PackageOnly.' }
$repository = 'STL-TECHNOLOGY/lyFlow'
$feed = 'https://nuget.pkg.github.com/JadeWithinInk/index.json'
$previousToken = $env:LYFLOW_NUGET_TOKEN
$previousApiKey = $env:NUGET_API_KEY
$token = $null
$headers = @{}
$feedHeaders = @{}
$work = $null
$result = $null
try {
    if (-not $PackageOnly) {
        $token = $env:LYFLOW_NUGET_TOKEN
        if (-not $token) { $token = $env:NUGET_AUTH_TOKEN }
        if (-not $token -and $CredentialFile -and (Test-Path -LiteralPath $CredentialFile -PathType Leaf)) { $token = (Get-Content -LiteralPath $CredentialFile -Raw).Trim() }
        if (-not $token) { throw 'Set LYFLOW_NUGET_TOKEN or NUGET_AUTH_TOKEN, or provide CredentialFile.' }
    }
    $headers = @{ Accept = 'application/vnd.github+json'; 'X-GitHub-Api-Version' = '2022-11-28' }
    if ($env:GH_TOKEN) { $headers.Authorization = "Bearer $env:GH_TOKEN" }
    if (-not $ReviewedAssetsDir) {
        $release = Invoke-RestMethod -Uri "https://api.github.com/repos/$repository/releases/tags/$Tag" -Headers $headers
        if ($release.draft -or $release.prerelease -or -not $release.published_at -or $release.tag_name -cne $Tag) { throw 'The selected Release must already be published and cannot be draft or prerelease.' }
        $raw = $headers.Clone()
        $raw.Accept = 'application/vnd.github.raw+json'
        $product = Invoke-RestMethod -Uri "https://api.github.com/repos/$repository/contents/package.json?ref=$Tag" -Headers $raw
        if ($product.version -cne $toolVersion) { throw 'Release tag does not match its tool version.' }
        $version = if ($product.PSObject.Properties['lyflowEngineVersion']) { $product.lyflowEngineVersion } else { $toolVersion }
        $reviewed = Get-ReviewedEngineRelease -Version $version
        $published = Get-PublishedEngineRelease -Release $reviewed
    } else {
        $reviewed = Get-ReviewedEngineRelease
        $version = $reviewed.Version
        if ($toolVersion -cne (Get-ReleaseVersion -Root (Split-Path -Parent $PSScriptRoot))) { throw 'Local tools and selected tag differ.' }
    }
    if (-not $OutputDir) { $OutputDir = Join-Path (Split-Path -Parent $PSScriptRoot) ('build/nuget-publish-' + [guid]::NewGuid().ToString('N')) }
    $OutputDir = [IO.Path]::GetFullPath($OutputDir)
    New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null
    $work = Join-Path $OutputDir ('.publish-stage-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $work -Force | Out-Null
    $packageName = "LyFlow.Runtime.win-x64.$version.nupkg"
    if (-not $PackageOnly) {
        $feedHeaders.Authorization = 'Basic ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("JadeWithinInk:$token"))
        $service = Invoke-RestMethod -Uri $feed -Headers $feedHeaders
        $baseResources = @($service.resources | Where-Object { $_.'@type' -eq 'PackageBaseAddress/3.0.0' })
        if ($baseResources.Count -ne 1) { throw 'NuGet feed does not expose a unique package base address.' }
        $baseAddress = [uri]$baseResources[0].'@id'
        if ($baseAddress.Scheme -ne 'https' -or $baseAddress.Host -ine 'nuget.pkg.github.com' -or -not $baseAddress.AbsolutePath.StartsWith('/JadeWithinInk/', [StringComparison]::OrdinalIgnoreCase)) { throw 'Unexpected NuGet package endpoint.' }
        $indexUrl = $baseAddress.AbsoluteUri.TrimEnd('/') + '/lyflow.runtime.win-x64/index.json'
        $existingVersions = @()
        try {
            $existingVersions = @((Invoke-RestMethod -Uri $indexUrl -Headers $feedHeaders).versions)
        } catch {
            if ($_.Exception.PSObject.Properties.Name -notcontains 'Response' -or $null -eq $_.Exception.Response -or [int]$_.Exception.Response.StatusCode -ne 404) { throw }
        }
        if ($version -cin $existingVersions) {
            if ($toolVersion -ceq $version -and -not $VerifyPublishedPackage) { throw "NuGet package LyFlow.Runtime.win-x64 $version already exists; publication is forbidden." }
            $registered = $baseAddress.AbsoluteUri.TrimEnd('/') + "/lyflow.runtime.win-x64/$version/lyflow.runtime.win-x64.$version.nupkg"
            Invoke-WebRequest -Uri $registered -Headers $feedHeaders -OutFile (Join-Path $work $packageName)
            Assert-ReviewedEngineAssets -Release $reviewed -Directory $work -Names $packageName
            Write-Host "Tool $toolVersion verified the existing NuGet package $packageName."
            return
        }
        if ($VerifyPublishedPackage) { throw "NuGet package LyFlow.Runtime.win-x64 $version is missing from the feed." }
    }
    $package = Join-Path $work $packageName
    if ($ReviewedAssetsDir) {
        Copy-Item -LiteralPath (Join-Path $ReviewedAssetsDir $packageName) -Destination $package
    } else {
        Save-PublishedEngineAsset -Published $published -Name $packageName -OutFile $package
    }
    Assert-ReviewedEngineAssets -Release $reviewed -Directory $work -Names $packageName
    $archive = [IO.Compression.ZipFile]::OpenRead($package)
    try {
        $stream = $archive.GetEntry('LyFlow.Runtime.win-x64.nuspec').Open()
        $nuspec = [xml]::new()
        try { $nuspec.Load($stream) } finally { $stream.Dispose() }
    } finally { $archive.Dispose() }
    $spec = $nuspec.package.metadata
    if ($spec.id -cne 'LyFlow.Runtime.win-x64' -or $spec.version -cne $version -or
        $spec.repository.url -cne $reviewed.Repository -or $spec.repository.commit -cne $reviewed.Revision) {
        throw 'NuGet package identity differs from the reviewed private engine.'
    }
    [IO.File]::Copy($package, (Join-Path $OutputDir $packageName), $false)
    Write-Host "Verified original $packageName from $($reviewed.Repository) at $($reviewed.Revision)."
    if (-not $PackageOnly) {
        $nuget = Get-RuntimeNuGetTool -ToolPath $NuGetPath
        $config = Join-Path $work 'nuget.config'
        @'
<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <packageSources><clear /><add key="lyflow-runtime" value="https://nuget.pkg.github.com/JadeWithinInk/index.json" /></packageSources>
  <packageSourceCredentials><lyflow-runtime><add key="Username" value="JadeWithinInk" /><add key="ClearTextPassword" value="%LYFLOW_NUGET_TOKEN%" /></lyflow-runtime></packageSourceCredentials>
</configuration>
'@ | Set-Content -LiteralPath $config -Encoding utf8NoBOM
        $env:LYFLOW_NUGET_TOKEN = $token
        $env:NUGET_API_KEY = $token
        $result = & $nuget push $package -Source $feed -ConfigFile $config -NonInteractive -Timeout 1800 2>&1
        $exitCode = $LASTEXITCODE
        $safeOutput = ($result | Out-String).Replace($token, '***')
        if ($exitCode -ne 0) { throw "NuGet publication failed; existing versions are never overwritten: $safeOutput" }
        Write-Host $safeOutput
    }
} finally {
    $env:LYFLOW_NUGET_TOKEN = $previousToken
    $env:NUGET_API_KEY = $previousApiKey
    $headers.Clear()
    $feedHeaders.Clear()
    $token = $null
    $result = $null
    if ($work) {
        $safe = Assert-ReleaseChildPath -Path $work -Parent $OutputDir
        if (Test-Path -LiteralPath $safe) { Remove-Item -LiteralPath $safe -Recurse -Force }
    }
}
