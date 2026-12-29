#Requires -Version 7.0
param(
  [string[]]$Steps,
  [switch]$SharedTestsOnLinux
)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot

$allSteps = @("manifest", "schema", "bridge", "bridge-clippy", "bridge-tests", "client", "cli", "frontend", "frontend-checks", "app-build")
$picked = @($Steps | ForEach-Object { $_ -split "," } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
function Want($name) { return $picked.Count -eq 0 -or $picked -contains $name }

function Step($name) { Write-Host "`n=== $name ===" -ForegroundColor Cyan }

# CLI 与 cargo 测试都会读 app data（库目录设置、Python 设置）：本次检查用自己的临时目录，
# 不读也不写开发者自己的那份，多个 worktree 同时跑 check 也不会互相踩。调用方已经设了就沿用它。
$ownAppData = $null
if (-not $env:LYFLOW_APP_DATA_DIR) {
  $ownAppData = Join-Path ([IO.Path]::GetTempPath()) "lyflow-check-appdata-$PID"
  New-Item -ItemType Directory -Path $ownAppData -Force | Out-Null
  $env:LYFLOW_APP_DATA_DIR = $ownAppData
}
function Remove-OwnAppData {
  if ($ownAppData) {
    Remove-Item Env:LYFLOW_APP_DATA_DIR -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $ownAppData -Recurse -Force -ErrorAction SilentlyContinue
  }
}
trap { Remove-OwnAppData; break }

foreach ($s in $picked) {
  if ($allSteps -notcontains $s) { throw "不认识的步骤: $s（可选：$($allSteps -join '、')）" }
}

if (Want "manifest") {
  $sdk = if ($env:LYFLOW_NATIVE_SDK) { $env:LYFLOW_NATIVE_SDK } else { Join-Path $root "build/native-sdk" }
  python "$PSScriptRoot/validate_schema.py" ([IO.Path]::Combine($root, "$sdk/operator-manifest.json")) "$root/schema/operator-manifest.schema.json"
  if ($LASTEXITCODE -ne 0) { throw "SDK manifest 不符合公共 schema" }
}

if (Want "schema") {
  # 每行一次校验：File 按 Schema 校验，Options 里的 --each 逐条校验数组、--expect-fail 要求被拒绝。
  # Step 行只是分组标题。事件流没有「真实产物文件」可校验，所以校验的是手写样例（理由见 schema/README.md）。
  $checks = [System.Collections.Generic.List[hashtable]]::new()
  function Add-Check([string]$File, [string]$Schema, [string]$Failure, [string[]]$Options = @()) {
    $checks.Add(@{
      File = [IO.Path]::Combine($root, $File)
      Schema = [IO.Path]::Combine($root, $Schema)
      Failure = $Failure
      Options = $Options
    })
  }
  function Add-Group([string]$Title) { $checks.Add(@{ Step = $Title }) }

  Add-Group "execution-event vs schema"
  Add-Check "schema/examples/execution-event.example.json" "schema/execution-event.schema.json" "执行事件样例不符合 schema" @("--each")

  Add-Group "graph-doc vs schema"
  Add-Check "schema/examples/graph.example.lyflow.json" "schema/graph-doc.schema.json" "图样例不符合 schema"
  # 图参数的完整规格（param-recipe P1.1）：规格字段复用 manifest 的 paramSpec（跨文件 $ref），
  # 老格式 { type?, default, binds, doc? } 同一份样例里也有一条；负例是拼错的字段名，必须被拒。
  Add-Check "schema/examples/graph-params.example.lyflow.json" "schema/graph-doc.schema.json" "图参数样例不符合 schema"
  Add-Check "schema/examples/graph-params.invalid.lyflow.json" "schema/graph-doc.schema.json" "图参数负例居然通过了 schema" @("--expect-fail")
  # 参数面板的全类型示例图（param-recipe P2.10）：transform / curve 的值、子图、完整规格的图参数都在里面
  Add-Check "examples/param-showcase.lyflow.json" "schema/graph-doc.schema.json" "examples/param-showcase.lyflow.json 不符合 schema"

  Add-Group "配方文件 vs schema"
  # 配方的共享夹具（param-recipe P3，schema/fixtures/recipes/）：每个配方文件按 expected.json 的 schemaValid
  # 该过的过、该拒的拒（缺 graph 的那份 schema 不认，编辑器照样读、报失配 ④）；index.json 与夹具图也各查一遍。
  # 规则只在 Rust（bridge/src/recipe.rs）：摘要、失配条目、建议与文案对着 expected.json 逐字断言，在下面 cargo test 那一步。
  $fixtures = "schema/fixtures/recipes"
  $expected = Get-Content (Join-Path $root "$fixtures/expected.json") -Raw | ConvertFrom-Json
  foreach ($prop in $expected.recipes.PSObject.Properties) {
    Add-Check "$fixtures/graph.recipes/$($prop.Name)" "schema/recipe.schema.json" "配方夹具 $($prop.Name) 与 schema 的预期不符" $(if ($prop.Value.schemaValid) { @() } else { @("--expect-fail") })
  }
  Add-Check "$fixtures/graph.recipes/index.json" "schema/recipe-index.schema.json" "配方夹具 index.json 不符合 schema"
  Add-Check "$fixtures/graph.lyflow.json" "schema/graph-doc.schema.json" "配方夹具的图不符合 graph-doc schema"

  Add-Group "片段文件 vs schema"
  # 包随附的片段（m8-plan L14）。算子与端口对不对由 core 的启动自检查（manifest --check），
  # 这里只查文件形状 —— 没编进本次构建的包，它的片段也照样要合格。
  foreach ($snippet in Get-ChildItem -Path (Join-Path $root "solutions/*/snippets/*.lyflow-snippet.json")) {
    Add-Check $snippet.FullName "schema/snippet.schema.json" "片段 $($snippet.Name) 不符合 schema"
  }

  Add-Group "solution 图、配方与像素叠画 vs schema"
  foreach ($graph in Get-ChildItem (Join-Path $root "solutions/*/graphs/*.lyflow.json")) {
    Add-Check $graph.FullName "schema/graph-doc.schema.json" "solution 图 $($graph.Name) 不符合 schema"
  }
  foreach ($recipe in Get-ChildItem (Join-Path $root "solutions/*/graphs/*.recipes/*.lyflow-recipe.json")) {
    Add-Check $recipe.FullName "schema/recipe.schema.json" "solution 配方 $($recipe.Name) 不符合 schema"
  }
  Add-Check "schema/examples/overlay2d.example.json" "schema/overlay2d.schema.json" "像素叠画样例不符合 schema"
  Add-Check "schema/examples/overlay2d.invalid.json" "schema/overlay2d.schema.json" "像素叠画负例没有被拒绝" @("--expect-fail")
  Add-Check "schema/examples/eval-samples.example.json" "schema/eval-sample.schema.json" "标注样本不符合 schema" @("--each")
  Add-Check "schema/examples/eval-sample.invalid.json" "schema/eval-sample.schema.json" "标注样本负例没有被拒绝" @("--expect-fail")

  Push-Location -LiteralPath $root
  try {
    ConvertTo-Json -InputObject $checks -Depth 4 -Compress -EscapeHandling EscapeNonAscii | python "$PSScriptRoot/validate_schema.py" --batch
    if ($LASTEXITCODE -ne 0) { throw "公共 schema 校验失败" }
    Step "契约类型 vs schema"
    pnpm --filter "@lyflow/contract" check
    if ($LASTEXITCODE -ne 0) { throw "@lyflow/contract 的生成物与 schema 不一致" }
    pnpm --filter "@lyflow/contract" typecheck
    if ($LASTEXITCODE -ne 0) { throw "@lyflow/contract 类型检查失败" }
  } finally { Pop-Location }
}

$checkBridge = (Want "bridge") -or (Want "bridge-clippy")
$testBridge = (Want "bridge") -or (Want "bridge-tests")
if ($checkBridge -or $testBridge) {
  # clippy 的结果随 toolchain 变，升级 rust-toolchain.toml 时这里先报出来；各 feature 组合在 CI 里逐一检查。
  # 桌面与 Rust 宿主只在 Windows 上发布；Linux 上编译和测试实际发布的 CLI、MCP 与客户端。
  $scope = @(if ($IsWindows) { "--workspace" } else {
    "-p", "lyflow-client", "-p", "lyflow-app", "--no-default-features", "--features", "mcp"
  })
  Push-Location $root
  try {
    if ($checkBridge) {
      Step "Rust clippy"
      cargo clippy --quiet --locked @scope --all-targets -- -D warnings
      if ($LASTEXITCODE -ne 0) { throw "cargo clippy 失败" }
    }
    if ($testBridge) {
      Step "Rust tests"
      $testArgs = @()
      if ($IsWindows -and $SharedTestsOnLinux) {
        $shared = @(
          "agent", "cli", "cli::delivery::text", "disk_cache", "eval", "graph",
          "hex", "pcd", "perturb", "recipe", "scene", "ulid"
        )
        Write-Host "以下模块的通用单测由 Linux 执行：$($shared -join '、')"
        $testArgs = @("--") + @($shared | ForEach-Object { "--skip"; "${_}::tests::" })
      }
      cargo test --quiet --locked @scope --no-fail-fast @testArgs
      if ($LASTEXITCODE -ne 0) { throw "cargo test 失败" }
    }
  } finally { Pop-Location }
}

if (Want "client") {
  Step "Rust 客户端：脱开 bridge 单独构建"
  # 这个 crate 的卖点是宿主不必参与 core 的构建（docs/embedding.md「Rust 客户端」）。
  # 单独编一遍是那句话的最低证据：它要是又依赖回 bridge 或 core 的构建产物，这一步就断了。
  Push-Location $root
  try {
    cargo build --quiet --locked -p lyflow-client
    if ($LASTEXITCODE -ne 0) { throw "lyflow-client 单独构建失败" }
  } finally { Pop-Location }
}

if (Want "cli") {
  # cargo metadata 输出 UTF-8（包描述里有中文），控制台代码页不是 UTF-8 时（如 GBK）解码后 JSON 会被破坏
  $previousEncoding = [Console]::OutputEncoding
  [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
  try {
    $metadata = cargo metadata --format-version 1 --no-deps --manifest-path (Join-Path $root 'Cargo.toml') | ConvertFrom-Json
    if ($LASTEXITCODE) { throw "无法定位 Cargo 构建目录" }
  } finally { [Console]::OutputEncoding = $previousEncoding }
  $env:LYFLOW_CLI = Join-Path $metadata.target_directory ($IsWindows ? "debug/lyflow.exe" : "debug/lyflow")

  Step "headless CLI（不带 Tauri）"
  # --no-default-features 是 F6 的证据：关掉 desktop 之后 tauri 一行都不该被编到；mcp 不依赖 Tauri。
  Push-Location $root
  try {
    cargo build --quiet --locked -p lyflow-app --bin lyflow --no-default-features --features mcp
    if ($LASTEXITCODE -ne 0) { throw "CLI 构建失败" }
    & $env:LYFLOW_CLI manifest --check | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "lyflow manifest --check 失败" }
    $version = ($metadata.packages | Where-Object name -eq 'lyflow-app').version
    python -I "$root/tests/release/mcp_stdio.py" $env:LYFLOW_CLI "$root/examples" $version
    if ($LASTEXITCODE -ne 0) { throw "lyflow mcp 握手或工具清单检查失败" }
    # 各 solution 的场景测试经刚构建的 CLI 跑（solutions/*/tests/test_*.py，只用标准库）
    foreach ($test in Get-ChildItem (Join-Path $root "solutions/*/tests/test_*.py")) {
      python -I $test.FullName
      if ($LASTEXITCODE -ne 0) { throw "场景测试失败: $($test.FullName)" }
    }
  } finally { Pop-Location }
}

if ((Want "frontend") -or (Want "frontend-checks")) {
  Step "frontend-checks"
  Push-Location $root
  try {
    node scripts/test-budget.mjs
    if ($LASTEXITCODE -ne 0) { throw "测试数量超过上限" }
    # 包先单独过一遍 strict typecheck：app 那一遍是顺着 import 走的，
    # 漏掉的文件（比如只有宿主才用的入口）在这里才会暴露。
    pnpm --filter "@lyflow/editor" typecheck
    if ($LASTEXITCODE -ne 0) { throw "@lyflow/editor 类型检查失败" }
    pnpm lint
    if ($LASTEXITCODE -ne 0) { throw "前端 lint 失败" }
    pnpm --filter "@lyflow/visualization" test
    if ($LASTEXITCODE -ne 0) { throw "@lyflow/visualization tests failed" }
    pnpm --filter "@lyflow/editor" test
    if ($LASTEXITCODE -ne 0) { throw "@lyflow/editor 单测失败" }
    pnpm --filter lyflow-host-react build
    if ($LASTEXITCODE -ne 0) { throw "examples/host-react 构建失败" }
  } finally { Pop-Location }
}

if ((Want "frontend") -or (Want "app-build")) {
  Step "app-build"
  Push-Location -LiteralPath $root
  try {
    pnpm --filter lyflow-app build
    if ($LASTEXITCODE -ne 0) { throw "前端构建失败" }
  } finally { Pop-Location }
}

Remove-OwnAppData

if ($picked.Count -eq 0) { Write-Host "`n全链路绿" -ForegroundColor Green }
else { Write-Host "`n点名的几步都绿：$($picked -join '、')" -ForegroundColor Green }
