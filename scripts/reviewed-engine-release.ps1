#Requires -Version 7.0
$script:LyFlowRepositoryApi = 'https://api.github.com/repositories/1358136804'

function Get-ReviewedEngineRelease {
    param([string]$Version, [string]$Root = (Split-Path -Parent $PSScriptRoot), [string]$LockFile)
    $explicitLock = [bool]$LockFile
    if (-not $explicitLock) {
        if (-not $Version) { $Version = (Get-Content (Join-Path $Root 'package.json') -Raw | ConvertFrom-Json).lyflowEngineVersion }
        if ($Version -notmatch '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$') { throw 'Set lyflowEngineVersion to a fixed engine version.' }
        $LockFile = Join-Path $Root "packaging/engine-releases/v$Version.json"
    }
    $path = (Resolve-Path -LiteralPath $LockFile -ErrorAction Stop).Path
    $lock = Get-Content -LiteralPath $path -Raw -ErrorAction Stop | ConvertFrom-Json
    if ($lock.schemaVersion -ne 1 -or ($Version -and $lock.engineVersion -cne $Version) -or
        $lock.engineVersion -notmatch '^\d+\.\d+\.\d+$' -or $lock.sourceRevision -notmatch '^[0-9a-f]{40}$') {
        throw "Unexpected engine lock for v$Version."
    }
    $Version = $lock.engineVersion
    $assets = [ordered]@{}
    $sdkNames = @{}
    if (-not $explicitLock -or $lock.PSObject.Properties['url']) {
        $sdkNames['win-x64'] = "lyflow-native-sdk-win-x64-v$Version.zip"
        $assets[$sdkNames['win-x64']] = $lock
        $assets["lyflow-runtime-win-x64-v$Version.zip"] = $lock.runtime
        $assets["LyFlow.Runtime.win-x64.$Version.nupkg"] = $lock.nuget
    }
    $linuxPlatforms = @($lock.PSObject.Properties.Name | Where-Object { $_ -like 'linux-*' })
    if (-not $explicitLock) {
        if ([version]$Version -ge [version]'2.0.15' -and 'linux-arm64-rknn' -cnotin $linuxPlatforms) {
            throw 'The engine release requires a linux-arm64-rknn SDK and runtime.'
        }
        if ($linuxPlatforms.Count -and ('linux-x64' -cnotin $linuxPlatforms -or 'linux-arm64' -cnotin $linuxPlatforms)) {
            throw 'Linux releases require both x64 and arm64 CPU packages.'
        }
    }
    foreach ($platform in $linuxPlatforms) {
        if ($platform -cnotin @('linux-x64', 'linux-arm64', 'linux-arm64-rknn')) { throw "Unsupported engine platform: $platform." }
        if ($platform -ceq 'linux-arm64-rknn' -and ($lock.$platform.platform -cne 'linux-arm64' -or $lock.$platform.variant -cne 'rknn')) {
            throw 'The linux-arm64-rknn lock entry requires platform linux-arm64 and variant rknn.'
        }
        $sdkNames[$platform] = "lyflow-native-sdk-$platform-v$Version.tar.gz"
        $assets[$sdkNames[$platform]] = $lock.$platform.sdk
        $assets["lyflow-runtime-$platform-v$Version.tar.gz"] = $lock.$platform.runtime
    }
    if (-not $assets.Count) { throw "No assets in the engine lock for v$Version." }
    foreach ($name in $assets.Keys) {
        if ($assets[$name].sha256 -notmatch '^[0-9a-f]{64}$') { throw "Expected a locked SHA-256 for $name." }
    }
    [pscustomobject]@{
        Version = $Version; Path = $path; Sdk = $lock; Revision = $lock.sourceRevision; Repository = $lock.sourceRepository
        Assets = $assets; SdkNames = $sdkNames; LinuxPlatforms = $linuxPlatforms
    }
}

function Get-PublishedEngineRelease {
    param($Release)
    if (-not $Release.SdkNames.ContainsKey('win-x64')) { throw 'A public engine release requires the Windows SDK, runtime and NuGet package.' }
    if ($Release.Sdk.url -cnotmatch '^https://github\.com/(?:STL-TECHNOLOGY|JadeWithinInk)/lyFlow/releases/download/([^/]+)/[^/]+$') { throw 'Expected a LyFlow Release URL in the engine lock.' }
    $tag = $Matches[1]
    if ($tag -cnotin @("v$($Release.Version)", "engine-assets-v$($Release.Version)")) { throw "Engine asset tag $tag does not match the lock." }
    $headers = @{}
    if ($env:GH_TOKEN) { $headers.Authorization = "Bearer $env:GH_TOKEN" }
    $published = Invoke-RestMethod -Uri "$script:LyFlowRepositoryApi/releases/tags/$tag" -Headers $headers -ErrorAction Stop
    if ($published.tag_name -cne $tag -or $published.draft -or $published.prerelease -or -not $published.published_at) {
        throw "Engine Release $tag must be published and cannot be draft or prerelease."
    }
    foreach ($name in $Release.Assets.Keys) {
        $downloadUrls = @(
            "https://github.com/JadeWithinInk/lyFlow/releases/download/$tag/$name"
            "https://github.com/STL-TECHNOLOGY/lyFlow/releases/download/$tag/$name"
        )
        if ($Release.Assets[$name].url -cnotin $downloadUrls) { throw "Unexpected locked download URL for $name." }
        $matchesAsset = @($published.assets | Where-Object { $_.name -ceq $name })
        if ($matchesAsset.Count -ne 1 -or $matchesAsset[0].state -cne 'uploaded' -or $matchesAsset[0].browser_download_url -cnotin $downloadUrls) {
            throw "Engine Release $tag is missing the locked download for $name."
        }
    }
    return $published
}

function Save-PublishedEngineAsset {
    param($Published, [string]$Name, [string]$OutFile)
    $asset = $Published.assets | Where-Object { $_.name -ceq $Name }
    if ($env:GH_TOKEN) {
        $headers = @{ Accept = 'application/octet-stream'; Authorization = "Bearer $env:GH_TOKEN"; 'X-GitHub-Api-Version' = '2022-11-28' }
        $assetId = [long]$asset.id
        Invoke-WebRequest -Uri "$script:LyFlowRepositoryApi/releases/assets/$assetId" -Headers $headers -OutFile $OutFile -ErrorAction Stop
    } else {
        Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $OutFile -ErrorAction Stop
    }
}

function Assert-ReviewedEngineAssets {
    param($Release, [string]$Directory, [string[]]$Names = $Release.Assets.Keys)
    foreach ($name in $Names) {
        $file = Join-Path $Directory $name
        if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ine $Release.Assets[$name].sha256) {
            throw "Downloaded $name differs from the reviewed SHA-256."
        }
    }
}
