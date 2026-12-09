#Requires -Version 7.0
param([string]$ReviewedAssetsDir)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
. (Join-Path $root 'scripts/runtime-nuget-common.ps1')
$reviewed = Get-ReviewedEngineRelease -Root $root
$version = $reviewed.Version
$tag = "v$version"
$global:LyFlowNuGetPublicationTestState = @{
    downloads = 0
    scenario = 'duplicate'
    reviewed = $reviewed
    dir = $ReviewedAssetsDir
    releaseOwner = 'JadeWithinInk'
    patchTag = 'v' + ([version]::new(([version]$version).Major, ([version]$version).Minor, ([version]$version).Build + 1))
    assetsById = @{}
}
function Invoke-RestMethod {
    param([string]$Uri, [hashtable]$Headers)
    if ($Uri -eq 'https://nuget.pkg.github.com/JadeWithinInk/index.json') {
        $endpoint = if ($global:LyFlowNuGetPublicationTestState.scenario -eq 'foreign-endpoint') { 'https://example.com/credential-sink' } else { 'https://nuget.pkg.github.com/JadeWithinInk/download/' }
        return @{ resources = @(@{ '@type' = 'PackageBaseAddress/3.0.0'; '@id' = $endpoint }) }
    }
    if ($Uri -eq 'https://nuget.pkg.github.com/JadeWithinInk/download/lyflow.runtime.win-x64/index.json') {
        $state = $global:LyFlowNuGetPublicationTestState
        if ($state.scenario -eq 'missing-feed-package') { return @{ versions = @() } }
        return @{ versions = @($state.reviewed.Version) }
    }
    $state = $global:LyFlowNuGetPublicationTestState
    $selectedTag = 'v' + $state.reviewed.Version
    $toolTag = if ($state.scenario -eq 'reuse') { $state.patchTag } else { $selectedTag }
    if ($Uri -ceq "https://api.github.com/repositories/1358136804/contents/package.json?ref=$toolTag") {
        return [pscustomobject]@{ version = $toolTag.Substring(1); lyflowEngineVersion = $state.reviewed.Version }
    }
    if ($Uri -ceq "https://api.github.com/repositories/1358136804/releases/tags/$toolTag" -and $Headers.ContainsKey('X-GitHub-Api-Version')) {
        return @{ draft = $state.scenario -eq 'draft'; prerelease = $false; published_at = 'published'; tag_name = $toolTag }
    }
    $engineTag = ([uri]$state.reviewed.Sdk.url).Segments[-2].TrimEnd('/')
    if ($Uri -ceq "https://api.github.com/repositories/1358136804/releases/tags/$engineTag") {
        $state.assetsById.Clear()
        $assetId = 100
        $assets = foreach ($name in $state.reviewed.Assets.Keys) {
            $assetId++
            $state.assetsById[[string]$assetId] = $name
            @{ id = $assetId; name = $name; state = 'uploaded'; browser_download_url = "https://github.com/$($state.releaseOwner)/lyFlow/releases/download/$engineTag/$name" }
        }
        if ($state.scenario -eq 'engine-url') { $assets[0].browser_download_url = 'https://example.com/wrong' }
        if ($state.scenario -eq 'engine-api') { throw 'Engine release metadata unavailable' }
        return @{ draft = $false; prerelease = $state.scenario -eq 'engine-prerelease'; published_at = 'published'; tag_name = $engineTag; assets = $assets }
    }
    throw 'Unexpected network request in publication negative test.'
}
function Invoke-WebRequest {
    [CmdletBinding()]
    param([string]$Uri, [string]$OutFile, [hashtable]$Headers)
    $state = $global:LyFlowNuGetPublicationTestState
    $state.downloads++
    $name = "LyFlow.Runtime.win-x64.$($state.reviewed.Version).nupkg"
    if ($state.scenario -in @('reuse', 'verify-published')) {
        if ($Uri -cne "https://nuget.pkg.github.com/JadeWithinInk/download/lyflow.runtime.win-x64/$($state.reviewed.Version)/$($name.ToLowerInvariant())") {
            throw 'Expected the existing NuGet feed package.'
        }
    } elseif ($Uri -cnotmatch '^https://api\.github\.com/repositories/1358136804/releases/assets/(\d+)$' -or
        $state.assetsById[$Matches[1]] -cne $name -or $Headers.Accept -cne 'application/octet-stream' -or
        $Headers.Authorization -cne 'Bearer non-secret-release-token') {
        throw 'Expected an authenticated binary download from the reviewed GitHub Release asset.'
    }
    if ($state.scenario -eq 'wrong-bytes') { [IO.File]::WriteAllText($OutFile, 'changed'); return }
    Copy-Item -LiteralPath (Join-Path $state.dir $name) -Destination $OutFile
}
$previous = $env:LYFLOW_NUGET_TOKEN
$previousGitHubToken = $env:GH_TOKEN
$env:LYFLOW_NUGET_TOKEN = 'non-secret-test-token'
$env:GH_TOKEN = 'non-secret-release-token'
try {
    $scratch = [IO.Directory]::CreateTempSubdirectory('lyflow-lock-test-').FullName
    try {
        $zip = Join-Path $scratch 'sdk.zip'
        $archive = [IO.Compression.ZipFile]::Open($zip, [IO.Compression.ZipArchiveMode]::Create)
        $past = [DateTimeOffset]::Now.AddDays(-2)
        try {
            $archive.CreateEntry('lyflow-config.cmake').LastWriteTime = [DateTimeOffset]::Now.AddDays(2)
            $archive.CreateEntry('prior.cmake').LastWriteTime = $past
        } finally { $archive.Dispose() }
        $sdk = Join-Path $scratch 'sdk'
        Expand-RuntimeReleaseArchive -ArchivePath $zip -Destination $sdk
        $current = Get-Item -LiteralPath (Join-Path $sdk 'lyflow-config.cmake')
        $prior = Get-Item -LiteralPath (Join-Path $sdk 'prior.cmake')
        if ($current.LastWriteTimeUtc -gt [DateTime]::UtcNow -or
            [Math]::Abs(($prior.LastWriteTimeUtc - $past.UtcDateTime).TotalSeconds) -ge 2) {
            throw 'Extracted SDK timestamps must preserve past entries and clamp future inputs.'
        }
        $toolsArchive = Join-Path $scratch 'tools.zip'
        New-PublicSdkArchive -SdkDirectory $sdk -ArchivePath $toolsArchive
        $archive = [IO.Compression.ZipFile]::OpenRead($toolsArchive)
        try {
            foreach ($entry in $archive.Entries) {
                if ($entry.LastWriteTime.DateTime -ne [DateTime]::new(1980, 1, 1)) { throw 'SDK ZIP contains a machine-local build timestamp.' }
            }
        } finally { $archive.Dispose() }
        $pin = [version]$version
        $other = [version]::new($pin.Major, $pin.Minor, $pin.Build + 1).ToString()
        [void][IO.Directory]::CreateDirectory((Join-Path $scratch 'packaging/engine-releases'))
        @{ lyflowEngineVersion = $version } | ConvertTo-Json | Set-Content (Join-Path $scratch 'package.json')
        @{ schemaVersion = 1; engineVersion = $other } | ConvertTo-Json | Set-Content (Join-Path $scratch "packaging/engine-releases/v$version.json")
        $message = ''
        try { $null = Get-ReviewedEngineRelease -Root $scratch } catch { $message = $_.Exception.Message }
        if ($message -notlike '*Unexpected engine lock*') { throw 'A lock from a different engine version was accepted.' }
    } finally {
        $safe = Assert-ReleaseChildPath -Path $scratch -Parent ([IO.Path]::GetTempPath())
        Remove-Item -LiteralPath $safe -Recurse -Force
    }
    $tests = 1
    foreach ($case in @(
        @{ scenario = 'duplicate'; arguments = @{ Tag = $tag }; expected = '*already exists*' },
        @{ scenario = 'missing-feed-package'; arguments = @{ Tag = $tag; VerifyPublishedPackage = $true }; expected = '*missing from the feed*' },
        @{ scenario = 'foreign-endpoint'; arguments = @{ Tag = $tag }; expected = '*Unexpected NuGet package endpoint*' },
        @{ scenario = 'draft'; arguments = @{ Tag = $tag; PackageOnly = $true }; expected = '*must already be published*' },
        @{ scenario = 'engine-prerelease'; arguments = @{ Tag = $tag; PackageOnly = $true }; expected = '*cannot be draft or prerelease*' },
        @{ scenario = 'engine-url'; arguments = @{ Tag = $tag; PackageOnly = $true }; expected = '*missing the locked download*' },
        @{ scenario = 'engine-api'; arguments = @{ Tag = $tag; PackageOnly = $true }; expected = '*metadata unavailable*' },
        @{ scenario = 'wrong-bytes'; arguments = @{ Tag = $tag; PackageOnly = $true }; expected = '*reviewed SHA-256*' },
        @{ scenario = 'local-push'; arguments = @{ Tag = $tag; ReviewedAssetsDir = 'local' }; expected = '*require -PackageOnly*' },
        @{ scenario = 'prerelease'; arguments = @{ Tag = ("$tag-preview.1") }; expected = '*Only formal*' }
    )) {
        $global:LyFlowNuGetPublicationTestState.scenario = $case.scenario
        $arguments = $case.arguments
        $message = ''
        try { & (Join-Path $root 'scripts/publish-runtime-nuget.ps1') @arguments } catch { $message = $_.Exception.Message }
        if ($message -notlike $case.expected) { throw "Publication rejection failed: $($case.scenario): $message" }
        if ($env:LYFLOW_NUGET_TOKEN -cne 'non-secret-test-token') { throw 'Publication did not restore the caller token environment.' }
        $tests++
    }
    Write-Host "Runtime NuGet publication: $tests rejection scenarios passed."
    if ($ReviewedAssetsDir) {
        $output = Join-Path $root ('build/nuget-reviewed-test-' + [guid]::NewGuid().ToString('N'))
        $state = $global:LyFlowNuGetPublicationTestState
        $state.scenario = 'original'
        $name = "LyFlow.Runtime.win-x64.$version.nupkg"
        foreach ($releaseOwner in @('JadeWithinInk', 'STL-TECHNOLOGY')) {
            $state.releaseOwner = $releaseOwner
            $state.downloads = 0
            $releaseOutput = Join-Path $output $releaseOwner
            & (Join-Path $root 'scripts/publish-runtime-nuget.ps1') -Tag $tag -PackageOnly -OutputDir $releaseOutput
            if ($state.downloads -ne 1 -or
                (Get-FileHash -LiteralPath (Join-Path $releaseOutput $name)).Hash -ine $reviewed.Assets[$name].sha256) {
                throw 'Reviewed release did not preserve the original package.'
            }
        }
        $state.releaseOwner = 'JadeWithinInk'
        $state.scenario = 'reuse'
        $state.downloads = 0
        & (Join-Path $root 'scripts/publish-runtime-nuget.ps1') -Tag $state.patchTag -OutputDir $output
        if ($state.downloads -ne 1) { throw 'Tool-only publication must verify and reuse the existing feed package.' }
        $state.scenario = 'verify-published'
        $state.downloads = 0
        & (Join-Path $root 'scripts/publish-runtime-nuget.ps1') -Tag $tag -VerifyPublishedPackage -OutputDir $output
        if ($state.downloads -ne 1) { throw 'Verification must download the existing feed package.' }
    }
} finally {
    $env:LYFLOW_NUGET_TOKEN = $previous
    $env:GH_TOKEN = $previousGitHubToken
    Remove-Variable -Name LyFlowNuGetPublicationTestState -Scope Global
}
