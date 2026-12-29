#Requires -Version 7.0
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Revision, [string[]]$UploadFiles)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'release-common.ps1')
$root = Split-Path -Parent $PSScriptRoot
$version = Get-ReleaseVersion -Root $root
$engine = Get-ReviewedEngineRelease -Root $root
$tag = "v$version"
$headers = @{ Authorization = "Bearer $env:GH_TOKEN" }
$releases = Invoke-RestMethod -Uri "$script:LyFlowRepositoryApi/releases?per_page=100" -Headers $headers
$draft = @($releases | Where-Object { $_.tag_name -ceq $tag })
if ($draft.Count -ne 1 -or -not $draft[0].draft -or $draft[0].target_commitish -cne $Revision -or $Revision -cnotmatch '^[0-9a-f]{40}$') {
    throw "Expected a single $tag draft for tool revision $Revision."
}
$assets = $draft[0].assets
$receipt = @($assets | Where-Object { $_.name -ceq 'linux-verification.json' -and $_.state -ceq 'uploaded' })
if ($receipt.Count -ne 1 -or $receipt[0].size -gt 16384) { throw 'Missing Linux acceptance record.' }
$headers.Accept = 'application/octet-stream'
$url = "$script:LyFlowRepositoryApi/releases/assets/$($receipt[0].id)"
$record = (Invoke-WebRequest -Uri $url -Headers $headers).Content
if ($record -is [byte[]]) { $record = [Text.Encoding]::UTF8.GetString($record) }
$report = $record | ConvertFrom-Json -AsHashtable
if ($report.schemaVersion -ne 1 -or $report.toolRevision -cne $Revision -or $report.version -cne $version -or
    $report.engineRevision -cne $engine.Revision -or $report.assets.Count -ne 2 * $engine.LinuxPlatforms.Count) {
    throw 'Linux acceptance record does not match the reviewed tool and engine revisions.'
}
foreach ($platform in $engine.LinuxPlatforms) {
    foreach ($name in @("lyflow-sdk-$platform-$tag.tar.gz", "lyflow-runtime-$platform.json")) {
        $file = @($assets | Where-Object { $_.name -ceq $name -and $_.state -ceq 'uploaded' })
        $hash = $report.assets[$name]
        if ($hash -cnotmatch '^[a-f0-9]{64}$' -or $file.Count -ne 1 -or $file[0].digest -cne "sha256:$hash") {
            throw "Linux draft asset does not match the verified build: $name"
        }
    }
}
Write-Host "Verified Linux SDKs for $tag at $Revision."
if ($UploadFiles) {
    $pending = @(foreach ($path in $UploadFiles) {
        $file = Get-Item -LiteralPath $path
        $existing = @($assets | Where-Object { $_.name -ceq $file.Name })
        if (!$existing.Count) {
            $file.FullName
        } elseif ($existing.Count -ne 1 -or $existing[0].state -cne 'uploaded' -or $existing[0].size -ne $file.Length -or
            $existing[0].digest -ine "sha256:$((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash)") {
            throw "Conflicting draft asset: $($file.Name)"
        }
    })
    if ($assets.Count + $pending.Count -ne $report.assets.Count + 1 + $UploadFiles.Count) {
        throw 'Unexpected draft assets.'
    }
    if ($pending.Count) {
        gh release upload $tag @pending
        if ($LASTEXITCODE) { throw "Upload failed for $tag." }
    }
}
