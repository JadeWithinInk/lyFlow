#Requires -Version 7.0
[CmdletBinding()]
param(
    [string]$Archive,
    [string]$LockFile,
    [string]$OutputDir,
    [string]$ExpectedTag,
    [string]$SourceRoot = (Split-Path -Parent $PSScriptRoot)
)
& (Join-Path $PSScriptRoot 'package-tools.ps1') @PSBoundParameters
