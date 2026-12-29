#Requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$AssetsDir,
    [string]$Workspace,
    [string]$Platform,
    [string]$LockFile
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
. (Join-Path $root 'scripts/runtime-nuget-common.ps1')
$Platform = Get-HostSdkPlatform -Platform $Platform
$version = Get-ReleaseVersion -Root $root
$assets = (Resolve-Path -LiteralPath $AssetsDir).Path
$reviewed = Get-ReviewedEngineRelease -Root $root -LockFile $LockFile
if (-not $reviewed.SdkNames.ContainsKey($Platform)) { throw "The engine lock has no SDK for $Platform." }
$lock = $reviewed.Sdk
$python = if ($IsLinux) { 'python3' } else { 'python' }
if (-not $Workspace) { $Workspace = Join-Path ([IO.Path]::GetTempPath()) ('lyflow-tools-test-' + [guid]::NewGuid().ToString('N')) }
$work = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Workspace)
if (Test-Path $work) { throw "Choose a new test workspace: $work" }
[void][IO.Directory]::CreateDirectory($work)
Write-Host "Public tool consumption tests: $work"
$sdk = Join-Path $work 'sdk'
if ($Platform -eq 'win-x64') {
    Expand-RuntimeReleaseArchive -ArchivePath (Join-Path $assets "lyflow-sdk-win-x64-v$version.zip") -Destination $sdk
    $suffix = '.exe'
    $core = Join-Path $sdk 'bin/lyflow_core.dll'
    $manifest = Join-Path $assets 'lyflow-runtime.json'
} else {
    Expand-LinuxSdkArchive -ArchivePath (Join-Path $assets "lyflow-sdk-$Platform-v$version.tar.gz") -Destination $sdk -Platform $Platform
    $suffix = ''
    $core = Join-Path $sdk 'bin/liblyflow_core.so'
    $manifest = Join-Path $assets "lyflow-runtime-$Platform.json"
    if ($Platform -ceq 'linux-arm64-rknn') {
        foreach ($file in @('docs/rknn.md', 'scripts/convert-rknn.py')) {
            if (-not (Test-Path -LiteralPath (Join-Path $sdk $file) -PathType Leaf)) { throw "Missing RKNN SDK file: $file" }
        }
    }
}
if (-not [Collections.StructuralComparisons]::StructuralEqualityComparer.Equals(
    [IO.File]::ReadAllBytes($manifest), [IO.File]::ReadAllBytes((Join-Path $sdk 'bin/lyflow-runtime.json')))) {
    throw 'Published runtime manifest differs from the installed SDK.'
}
$cliBinary = Join-Path $sdk "bin/lyflow$suffix"
$cli = New-SdkLauncher -Directory $work -Executable $cliBinary
$consumerOptions = @()
$profileOptions = @()
$p6Runner = $python
$p6Options = @()
if ($env:LYFLOW_CROSS_ARM64 -eq '1') {
    $toolchain = Join-Path $PSScriptRoot 'arm64-linux.cmake'
    $consumerOptions = @("-DCMAKE_TOOLCHAIN_FILE=$toolchain")
    $p6Runner = New-SdkLauncher -Directory $work
    $profileOptions = @('--runner', $p6Runner, '--toolchain', $toolchain)
    $arm = (Resolve-Path -LiteralPath $env:LYFLOW_ARM64_PYTHON_ROOT).Path
    $p6Options = @('-U', 'PYTHONPATH', '-E', "PYTHONHOME=$arm/usr", '-E', "LD_LIBRARY_PATH=$arm/usr/lib/aarch64-linux-gnu:$arm/lib/aarch64-linux-gnu", "$arm/usr/bin/python3.12", '-s')
}
if ($IsLinux) {
    & readelf --wide --version-info $cliBinary | Select-String 'Name: (GLIBC_|GLIBCXX_|CXXABI_)'
    Assert-ReleaseExit 'Inspect installed CLI system library requirements'
}
$examples = Join-Path $sdk 'examples'
$info = & $cli info | ConvertFrom-Json
Assert-ReleaseExit 'Inspect installed CLI'
$comparison = if ($IsWindows) { [StringComparison]::OrdinalIgnoreCase } else { [StringComparison]::Ordinal }
if (-not [string]::Equals($info.corePath, $core, $comparison) -or $info.version -cne $lock.engineVersion -or
    -not $info.buildIdentity.EndsWith("-source-$($lock.sourceRevision)")) { throw 'Installed SDK loaded a different engine.' }
$mcpHandshake = @'
import json, os, subprocess, sys
cli, root, work = sys.argv[1:4]
server = subprocess.Popen([cli, "mcp", "--root", root], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          env={**os.environ, "LYFLOW_WORK_DIR": work}, text=True, encoding="utf-8")
def send(message):
    server.stdin.write(json.dumps({"jsonrpc": "2.0", **message}) + "\n")
    server.stdin.flush()
def call(id, method, params):
    send({"id": id, "method": method, "params": params})
    reply = json.loads(server.stdout.readline())
    if reply.get("id") != id or "error" in reply:
        raise SystemExit(f"{method} failed: {reply}")
    return reply["result"]
hello = call(1, "initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "release-test", "version": "0"}})
if hello["serverInfo"]["version"] != sys.argv[4]:
    raise SystemExit(f"Unexpected CLI version: {hello['serverInfo']}, expected {sys.argv[4]}")
send({"method": "notifications/initialized"})
names = {tool["name"] for tool in call(2, "tools/list", {})["tools"]}
missing = {"run_graph", "eval", "view_outputs"} - names
server.stdin.close()
server.wait(timeout=30)
if missing:
    raise SystemExit(f"lyflow mcp is missing tools: {sorted(missing)}")
'@
& $python -I -c $mcpHandshake $cli $examples (Join-Path $work 'mcp') $version
Assert-ReleaseExit 'Installed CLI serves MCP over stdio'

if ($IsLinux) {
    $oldConfig = $env:LYFLOW_PYTHON_CONFIG
    try {
        $env:LYFLOW_PYTHON_CONFIG = Join-Path $work 'python-nodes.json'
        @{
            executable = (Get-Command $python -CommandType Application | Select-Object -First 1).Source
            packagePaths = @(Join-Path $sdk 'bin/python/examples/offset.py')
        } | ConvertTo-Json | Set-Content -LiteralPath $env:LYFLOW_PYTHON_CONFIG -Encoding utf8NoBOM
        $worker = & $cli python refresh | ConvertFrom-Json
        Assert-ReleaseExit 'Start installed Python worker'
        if (!$worker.status.ready -or 'py.example.offset' -cnotin $worker.manifest.operators.id) {
            throw 'Installed Python worker did not load the SDK example.'
        }
    } finally { $env:LYFLOW_PYTHON_CONFIG = $oldConfig }
}

$modelDir = $env:LYFLOW_P4_ASSETS
if (-not $modelDir) {
    $modelDir = Join-Path $work 'p4-assets'
    & $python -B (Join-Path $sdk 'scripts/fetch-p4-model-assets.py') --output-dir $modelDir
    Assert-ReleaseExit 'Restore P4 test models'
}
& $python -B (Join-Path $PSScriptRoot 'p4_contract.py') --cli $cli --examples $examples --assets $modelDir --output-dir (Join-Path $work 'p4')
Assert-ReleaseExit 'Installed P4 CLI contract'
& $python -B (Join-Path $PSScriptRoot 'p5_contract.py') --cli $cli --examples $examples --output-dir (Join-Path $work 'p5')
Assert-ReleaseExit 'Installed P5 CLI contract'
$consumerBuild = Join-Path $work 'cpp-host'
& cmake -S (Join-Path $PSScriptRoot 'p5_sdk_consumer') -B $consumerBuild -G Ninja -DCMAKE_BUILD_TYPE=Release "-Dlyflow_DIR=$sdk" "-DLYFLOW_CONSUMER_VERSION=$($lock.engineVersion)" @consumerOptions
Assert-ReleaseExit 'Configure external C++17 host for the exact SDK version'
& cmake --build $consumerBuild
Assert-ReleaseExit 'Build external C++17 host'
$consumer = New-SdkLauncher -Directory $work -Executable (Join-Path $consumerBuild "p5_sdk_consumer$suffix")
$profileConsumer = New-SdkLauncher -Directory $work -Executable (Join-Path $consumerBuild "profile_sdk_consumer$suffix")
& $python -B (Join-Path $PSScriptRoot 'p5_sdk_contract.py') --sdk $sdk --consumer $consumer --profile-consumer $profileConsumer --output-dir (Join-Path $work 'p5-cpp')
Assert-ReleaseExit 'Installed C++17 graphs and runtime dependency closure'
& $python -B (Join-Path $PSScriptRoot 'scene_contract.py') --cli $cli --examples $examples --output-dir (Join-Path $work 'scenes')
Assert-ReleaseExit 'Installed scene contracts'
& $p6Runner @p6Options -B (Join-Path $root 'bridge/tests/p6_delivery_contract.py') --cli $cli --core $core --examples $examples --output-dir (Join-Path $work 'p6')
Assert-ReleaseExit 'Installed frame delivery contracts'
& $python -B (Join-Path $PSScriptRoot 'profile_workflow_contract.py') --sdk $sdk --cli $cliBinary --output-dir (Join-Path $work 'profile') @profileOptions
Assert-ReleaseExit 'External Profile workflow consumer'

if ($Platform -ne 'win-x64') {
    Write-Host "$Platform SDK passed. The editor tarball and React host are tested in the Windows job."
    return
}

$hostDir = Join-Path $work 'host'
[void][IO.Directory]::CreateDirectory($hostDir)
$sample = Join-Path $root 'examples/host-react'
foreach ($relative in @('src', 'index.html', 'tsconfig.json', 'vite.config.ts', 'package.json')) {
    Copy-Item -LiteralPath (Join-Path $sample $relative) -Destination $hostDir -Recurse
}
# 示例的 tsconfig 继承仓库根的 tsconfig.base.json，仓库外没有那个路径：把它一并带走并改成同目录引用。
Copy-Item -LiteralPath (Join-Path $root 'tsconfig.base.json') -Destination $hostDir
$tsconfigPath = Join-Path $hostDir 'tsconfig.json'
(Get-Content $tsconfigPath -Raw).Replace('../../tsconfig.base.json', './tsconfig.base.json') | Set-Content -LiteralPath $tsconfigPath -Encoding utf8NoBOM -NoNewline
$manifestPath = Join-Path $hostDir 'package.json'
$manifest = Get-Content $manifestPath -Raw | ConvertFrom-Json -AsHashtable
# 示例用 catalog: 引用 workspace 的版本表；仓库外的 npm 不认它，换成 pnpm-workspace.yaml 里的实际版本。
$catalog = @{}
$inCatalog = $false
foreach ($line in Get-Content (Join-Path $root 'pnpm-workspace.yaml')) {
    if ($line -match '^catalog:\s*$') { $inCatalog = $true; continue }
    if ($inCatalog -and $line -match '^\S') { break }
    if ($inCatalog -and $line -match "^\s+'?([^':]+)'?:\s*(\S+)\s*$") { $catalog[$Matches[1]] = $Matches[2] }
}
foreach ($section in 'dependencies', 'devDependencies') {
    foreach ($name in @($manifest[$section].Keys)) {
        if ($manifest[$section][$name] -ceq 'catalog:') {
            if (-not $catalog.ContainsKey($name)) { throw "pnpm-workspace.yaml 的 catalog 里没有 $name" }
            $manifest[$section][$name] = $catalog[$name]
        }
    }
}
$manifest.dependencies['@lyflow/editor'] = 'file:' + (Join-Path $assets "lyflow-editor-v$version.tgz").Replace('\', '/')
$manifest.dependencies['@xyflow/react'] = '^12.12.1'
$manifest | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $manifestPath -Encoding utf8NoBOM
$viteConfig = Join-Path $hostDir 'vite.config.ts'
Move-Item -LiteralPath $viteConfig -Destination (Join-Path $hostDir 'vite.sample.config.ts')
@'
import { mergeConfig } from 'vite';
import sample from './vite.sample.config';

export default mergeConfig(sample, { resolve: { dedupe: ['@xyflow/react'] } });
'@ | Set-Content -LiteralPath $viteConfig -Encoding utf8NoBOM
$names = @('LYFLOW_PACKAGED_HOST','LYFLOW_CLI','LYFLOW_HTTP_PORT','LYFLOW_HTTP_TOKEN','VITE_LYFLOW_API','VITE_LYFLOW_TOKEN','LYFLOW_E2E_HEADLESS')
$previous = @{}
foreach ($name in $names) { $previous[$name] = [Environment]::GetEnvironmentVariable($name) }
Push-Location -LiteralPath $hostDir
try {
    $env:LYFLOW_PACKAGED_HOST = $hostDir
    $env:LYFLOW_CLI = $cli
    $env:LYFLOW_E2E_HEADLESS = '1'
    if (-not $env:LYFLOW_HTTP_PORT) { $env:LYFLOW_HTTP_PORT = '8788' }
    $env:VITE_LYFLOW_API = "http://127.0.0.1:$env:LYFLOW_HTTP_PORT"
    $env:LYFLOW_HTTP_TOKEN = [guid]::NewGuid().ToString('N')
    $env:VITE_LYFLOW_TOKEN = $env:LYFLOW_HTTP_TOKEN
    & npm install --ignore-scripts --no-audit --no-fund
    Assert-ReleaseExit 'Install editor tarball into the external React host'
    & npm run build
    Assert-ReleaseExit 'Compile external React host'
    & node (Join-Path $root 'scripts/e2e/http.mjs')
    Assert-ReleaseExit 'Open and run installed graph from the external React host'
} finally {
    Pop-Location
    foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process') }
}
