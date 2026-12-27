# MCP 服务

`lyflow mcp` 是 CLI 的一个子命令：在 stdio 上提供 [MCP](https://modelcontextprotocol.io) 服务，
让只拿得到工具、拿不到仓库源码的 Agent 能读算子、改图、跑图、批量评估和出图。

工具层在 bridge（[`bridge/src/agent/`](../bridge/src/agent/)），每个工具直接调用 bridge 已有的装载、校验、执行、
评估、补丁、配方与快照实现，与 Tauri IPC 和 CLI 是同一套函数，不起子进程，也不经 HTTP。
出图（SceneSpec → SVG → PNG）在 [`bridge/src/scene/`](../bridge/src/scene/)，与编辑器二维导图共用。
决策见 [ADR-0033](adr/0033-rust-mcp-in-process.md)。

```
MCP 客户端 ── stdio ── lyflow mcp ── bridge（工具层、执行、eval、patch、配方、快照、出图）── core
```

glue 调参入口见 [MCP 随动/飞拍流程](mcp-glue-tuning.md)：环境核对、统一图参数、标注评分、冻结评估、预算搜索、
失败叠画与候选导出。出图与离线复测见 [MCP 可视化与离线复测](mcp-visualization.md)。
独立点云强度阈值探索见 [PCD 强度诊断页](../examples/intensity-bench/README.md)。

---

## 起它

### 拿到 `lyflow.exe`

- 工具发布包 `lyflow-sdk-win-x64-vT.zip` 里的 `bin/lyflow.exe`（[发包指南](deployment/packaging.md)）；
- 或本地构建：`pnpm cli:build`（`cargo build --release -p lyflow-app --bin lyflow --no-default-features --features mcp`），
  产物在 `target/release/lyflow.exe`。

只有带 `mcp` feature 的构建才有这个子命令。应用的 runtime 包不保证包含 CLI。不需要 Node 或浏览器。

### 命令行

```powershell
lyflow mcp --root C:/work/data
```

由 MCP 客户端拉起，客户端断开就退出。stdout 只写协议消息；启动时在 stderr 打一行工作区与工作目录，其余日志也写 stderr。

| 参数 / 环境变量 | 含义 |
|---|---|
| `--root <工作区>` | 工作区根。工具参数里的相对路径从它解析，解析后逃出工作区的路径直接拒绝。不给就是当前目录；不是目录时启动报用法错误 |
| `LYFLOW_WORK_DIR` | 工作目录：`artifacts/`、`evaluations/`、`snapshots/`、`visualizations/` 与 perturb 的运行目录都在这里。默认 `%LOCALAPPDATA%/lyflow/work`，没有 `LOCALAPPDATA` 时用用户主目录下的 `lyflow/work`。要跨重启续跑调参任务，应配置持久目录 |
| `--cache-dir <dir>` / `LYFLOW_CACHE_DIR` | 结果缓存落盘目录，与 `lyflow run` 相同：默认关，按构建身份分目录，无有效构建身份的开发运行库不能启用。占用用 `lyflow cache info --cache-dir <dir>` 看（[跨进程缓存](cli.md#跨进程缓存)） |
| `--snapshot-max-total-bytes <n>` / `LYFLOW_SNAPSHOT_MAX_TOTAL_BYTES` | `<工作目录>/snapshots` 的总配额（字节，非负整数），默认 10 GiB；`run_graph` 与 `eval` 的逐样本快照共用。值不合法时启动报错。CLI 的 `run` / `eval` 认同一个选项 |
| `--snapshot-retention-days <天>` / `LYFLOW_SNAPSHOT_RETENTION_DAYS` | 快照保留天数，默认 0 = 永久保留。下一次捕获前删掉过了保留期的快照；读到已过期、尚未清理的快照时报错 |

命令行参数优先于环境变量。可用的原生算子由实际加载的 SDK 确定，用 `get_environment` 与 `list_operators` 核对。

客户端断开时，`lyflow mcp` 取消还在后台跑的调参任务，等它们把状态写完再退出，之后可以 `resume_job` 续跑；
进程意外中断时，遗留的 `running` 状态在下次读取时记为 `interrupted`。

### Claude Code

仓库根或项目根的 `.mcp.json`：

```json
{
  "mcpServers": {
    "lyflow": {
      "command": "C:/runtime/lyflow-sdk/bin/lyflow.exe",
      "args": ["mcp", "--root", "C:/work/data"],
      "env": {
        "LYFLOW_WORK_DIR": "C:/work/lyflow-work"
      }
    }
  }
}
```

### Codex

`~/.codex/config.toml`：

```toml
[mcp_servers.lyflow]
command = "C:/runtime/lyflow-sdk/bin/lyflow.exe"
args = ["mcp", "--root", "C:/work/data"]

[mcp_servers.lyflow.env]
LYFLOW_WORK_DIR = "C:/work/lyflow-work"
```

配好后先调一次 `get_environment`：它给出进程内 core 的版本、ABI、构建身份、源码修订与 DLL 路径，加载的算子包，
以及工作区根与工作目录。现场样本发现、业务判定与报表仍由应用仓库负责，这里不绑定任何业务算子。

---

## 工具

共 29 个。成功时返回压紧的 JSON 文本，并带同一份 `structuredContent`；出图工具在 JSON 之前另给 PNG（MCP 的 `image` 内容）。
失败时返回 `isError` 的工具结果，正文是 `{error, …}`（有的另带 `diagnostics`、`nearest`、`ports`、`recipe` 等）。
每个工具都声明 `outputSchema`（列出主要字段，允许附加字段）与 `annotations`（全部 `openWorldHint: false`）：

- 写工具：`run_graph`、`eval`、`perturb`、`patch_graph`、`export_candidate`、`start_tuning`、`cancel_job`、`resume_job`，其余只读；
- 标为破坏性：`eval` / `perturb`（给了 `csv` 会覆写该文件）与 `patch_graph`（会覆写图文件）；`patch_graph`、`cancel_job` 另标幂等。

**输入严格校验。** 每个工具的输入 Schema 与反序列化结构由同一份 Rust 定义生成，`additionalProperties: false`：
多出或拼错的字段（例如把 `jobId` 写成 `jobid`、把 `timeoutMs` 写成 `timeout_ms`）返回 `输入不合法：…` 的工具错误，
不会丢掉后按默认值照跑。调用不存在的工具是协议层的 `invalid_params` 错误。

**路径。** 工具参数里的路径（`graphPath`、`baseDir`、`recipe`、`samplesPath`、`samplesDir`、`csv`、`out`、`a` / `b` 等）
相对路径都从工作区根解析，逃出工作区的拒绝。

**长任务。** 客户端在请求里带了 `progressToken` 时，`eval` / `perturb` 每交出一行发一条 `notifications/progress`
（`progress` 是第几行，`message` 写着样本与状态；总数事先不知道，不给 `total`）；不带就不发。
客户端取消一次调用时，这次调用起的全部运行（包括 `jobs` 并行的几路）一起停下，处理函数收尾后照常返回：
`run_graph` 的 `status` 是 `cancelled`，`eval` / `perturb` 带 `cancelled: true`。不留后台执行。

Agent 每一次调用都在花上下文：点云、逐行结果这些大东西要么变成统计量，要么落盘给路径或 artifact。

下表 `*` 表示必填，`?` 表示可选；“图六字段”是 `graph | graphPath`、`baseDir?`、`graphParams?`、`set?`（对象）、`recipe?`，
见[图怎么给](#图怎么给)。

### 环境与算子

| 工具 | 输入 | 返回 |
|---|---|---|
| `get_environment` | — | `core`（`version` / `abiVersion` / `sourceRevision` / `buildIdentity` / `corePath` / `operatorCount` / `generatedBy` / `libraryDirs`）、`typeCount`、`packs`、`root`、`workDir` |
| `list_operators` | `pack?` `category?`（分类前缀）`query?`（在 id / label / keywords / doc 上子串匹配） | `{count, total, operators:[{id, label, category, pack?, doc}]}`，`doc` 只有第一句 |
| `get_operator` | `id*`（也认别名） | 全量 `OperatorDesc`（含每个参数的 `doc` 与端口契约）；找不到时报错并带 `nearest`：三个最接近的 id |
| `list_port_types` | — | `{types, bundles}`：端口类型表，以及 `Bundle<kind>` 的字段表 |

### 图

| 工具 | 输入 | 返回 |
|---|---|---|
| `inspect_graph` | 图六字段 | `id`、`graphHash`、`graphParams`（图里声明的顶层参数）、`nodes:[{id, op, capabilities}]`、`edges`、`outputs`、`params`（core 生效值加 `role` / `editPath` / `unitResolution` / 算子规格）、`dependencies:[{node, param, value, localPath, localExists}]`（运行要读的文件，不含保存路径和引擎缓存目录）、`artifact`、`note`；图不合法时报错并带 `diagnostics` |
| `validate_graph` | 图六字段 | `{diagnostics, ok}`；没有 error 级诊断时 `ok` 为 true，警告照常列在 `diagnostics` 里 |
| `plan_graph` | 图六字段 + `targets?` | `{plan}`：每个节点的 `nodeId` / `cacheKey` / `cached` / `level` / `upstreamMissing` / `bypass` / `lazy` / `demandedBy`，`lazy` = 只被惰性端口依赖、主路径成功时不跑 |
| `run_graph` | 图六字段 + `targets?` `force?` `isolate?` `capture?` `detail?` `mode?` `timeoutMs?` | `runId`、`status`、`executionStatus`、`runStatus`、`durationMs`、`outputs`、`nodes`、`decisions`、`contractViolations`、`diagnostics`、`snapshotId`、`snapshotStatus`、`snapshotError?`、`artifact?`、`recipe?`，见[下文](#run_graph-的返回) |
| `get_params` | `graphPath*` `node?` `only?` `set?`（字符串数组）`recipe?` `graphParams?` `baseDir?` | `{exitCode, argv, count, params:[{node, op, param, value, source, graphParam?, unit?, min?, max?}], stderrTail}` |
| `list_recipes` | `graphPath*` | `{exitCode, dir, exists, default, count, recipes, problems, graphId, specDigest}`，见[配方](#配方recipe-与-list_recipes) |
| `diff_graphs` | `a*` `b*`（旧图、新图路径） | `{exitCode, diff}`，`diff` 是 `lyflow diff --json` 的原样输出 |
| `patch_graph` | `graphPath*` `removeNode?` `addNode?` `rewire?` `connect?` `set?` `graphParams?` `recipe?` `dryRun?`（默认 true）`out?` `baseDir?` | `{exitCode, argv, diagnostics, applied, noops, wrote, diff, stderrTail}`，见[下文](#patch_graphdryrun-默认-true) |

### 运行结果

| 工具 | 输入 | 返回 |
|---|---|---|
| `get_node_outputs` | `runId*` `nodeId*` | `{snapshotId, outputs:[OutputInfo]}`：类型、元素数、字节数与非点云的值。先读这次运行的快照，没有快照时读进程内保留的最近一次运行（`snapshotId: null`） |
| `summarize_output` | `runId*` `nodeId*` `port*` `maxPoints?`（默认 200000）`head?`（默认 8）`fields?` `offset?` `limit?`（默认 8） | `{runId, nodeId, port, type, elementCount, kind, …, artifact?}`，按类型不同，见[下文](#summarize_output-的返回)。只对进程内最近一次运行可用 |
| `read_artifact` | `artifactId*` `fields?` `offset?` `limit?` | `{artifactId, path, kind, bytes, sha256}` 加一页内容：json 是 `{value, arrays, truncated}`，jsonl 是 `{rows, offset, total, truncated}` |

### 出图

| 工具 | 输入 | 返回 |
|---|---|---|
| `view_output_image` | `runId*` `nodeId*` `port*` `overlays?` `roi?` `maxEdge?`（16..4096，默认 768） | **一张 PNG** + `{runId, nodeId, port, size, previewScale?, channels, depth, shown, range, origin, pixelScale, overlayItems, labels, note}`，见[下文](#view_output_image) |
| `view_outputs` | `snapshotId*` `frame*` `layers*` `imageRange?` `view?` `maxPoints?`（默认 50000） | **一张 PNG** + `{snapshotId, imagePath, scenePath, svgPath, bytes, missing, statistics, assessments, metadata?, fontsUnavailable?}` |
| `compare_views` | `a*` `b*`（各 `{snapshotId, layers}`）`frame*` `view?` `imageRange?` `maxPoints?` `layout?`（`side-by-side` 默认 / `overlay`） | **一张 PNG** + `{a, b, inputIdentity, effectiveParams, summary, missing, statistics, assessments, bounds, imagePath, scenePath, svgPath, bytes, fontsUnavailable?}` |
| `view_evaluation` | `evaluationId*` `frame*` `layers*` `metric?` `metricUnit?` `baselineEvaluationId?` `baselineParamSet?` `paramSet?` `failuresOnly?` `sample?` `order?` `offset?` `limit?`（默认 8）`imageRange?` `view?` `maxPoints?` | PNG 网格（给了 `metric` 另加一张指标图）+ `{evaluationId, status, total, offset, limit, nextOffset, metric, sortMeaning, entries, imagePath?, scenePath?, svgPath?, bytes?, metricPlot?, fontsUnavailable?}` |

### 批量评估

| 工具 | 输入 | 返回 |
|---|---|---|
| `eval` | `graphPath*` `metric*` 样本集（`samples` / `samplesPath` / `samplesGlob`+`bind` / `samplesDir`+…）`params?` `param?` `graphParams?` `recipe?` `set?` `baseDir?` `holdout?` `groupBy?` `split?` `partition?` `cachePolicy?` `capture?` `summary?` `jobs?` `maxRuns?` `timeoutMs?` `csv?` `compact?` `failuresLimit?` | `{evaluationId, status, exitCode, timedOut, cancelled, argv, compact, summaries, qualitySummaries, rowCount, rowsPath, rowsArtifact?, failureCount, failures, failuresTruncated, snapshotUnavailableCount, snapshotError?, integrity?, stderrTail, stderr?, csvPath?}`，见[下文](#eval-的返回) |
| `perturb` | `graphPath*` `after*` `region*` `axis*` `metric*` 样本集 `expect?` `tolerance?` `set?` `baseDir?` `noCache?` `jobs?` `csv?` `failuresLimit?` | `{exitCode, argv, summaries, sampleCount, samplesPath, rowsPath, failureCount, failures, failuresTruncated, stderrTail, cancelled?, stderr?, csvPath?}`，见[下文](#perturb-的返回) |
| `list_metrics` | `graphPath*` 样本集 `set?` `recipe?` `graphParams?` `baseDir?` | `{exitCode, sample, count, paths}`：用第一个样本跑一次后能写进 `metric` 的全部标量路径；不给样本集就按图本身跑 |
| `get_evaluation` | `evaluationId*` `offset?` `limit?`（默认 10）`failuresOnly?` `sample?` `paramSet?` | `evaluationId`、`status`、身份（`snapshot`）、预算、有界的统计、`snapshotArtifact` / `summariesArtifact` / `rowsArtifact`，没存下快照的行数 `snapshotUnavailableCount` 与原因 `snapshotError?`，以及一页样本行 `{rows, total, offset, truncated}`，每行带可直接交给 `run_graph` 的 `replay` |
| `compare_evaluations` | `baselineId*` `candidateId*` `objectives*` `constraints?` `baselineParamSet?` `candidateParamSet?` `group?` | `{baselineId, candidateId, baselineParamSet, candidateParamSet, group, baseline, candidate, improved, degraded, unchanged, unpaired, comparable, examples, artifact}` |
| `export_candidate` | `evaluationId*` `paramSet?`（默认 0）`format?`（`graph` 默认 / `recipe`）`out?` | `{out, provenancePath, baseDir, targetGraph, artifact}`；只写新文件，已存在就拒绝 |

### 调参任务

| 工具 | 输入 | 返回 |
|---|---|---|
| `start_tuning` | `graphPath*` `split*` `space*` `objectives*` `samples \| samplesPath` `constraints?` `mode?`（`one_factor` 默认 / `grid`）`allowedRoles?` `lockedParams?` `recipe?` `graphParams?` `set?` `baseDir?` `maxRuns?`（默认 1000）`timeoutMs?`（默认 600000）`jobs?` | `{jobId, evaluationId, status, candidateCount, sampleCount, plannedRuns, maxRuns, timeoutMs, partition}`；任务在本进程的后台线程上跑 |
| `get_job` | `jobId*` | `evaluationId`、`status`、预算（`startedRuns` / `runBudget` / `elapsedMs` / `timeBudgetMs` / `remainingRuns` / `remainingMs`）、`snapshotUnavailableCount`、`snapshotError?`、`candidates`、`candidateCount`、`ranking`、`sensitivity`、`validationArgs` |
| `cancel_job` | `jobId*` | `{jobId, cancellationRequested, status}`；随后用 `get_job` 确认收尾 |
| `resume_job` | `jobId*` `additionalRuns?` `additionalMs?` | `{jobId, status, resumed}`；核对冻结内容后跳过已完成的行 |

`jobId` 与 `evaluationId` 是同一个 ID。`evaluationId`、`artifactId`、落盘出图的文件名都是 ULID；`runId` 与 `snapshotId` 也是 ULID，
且快照 ID 就是那次运行的 ID。记录里的时间戳是 Unix 毫秒。评估记录、任务状态与 artifact 引用都带 `schemaVersion`，
版本不符的记录读取时报错，提示重新评估或重新生成。

### 图怎么给

`graph`（内联 GraphDoc）与 `graphPath`（图文件）二选一，只给图六字段的工具是 `inspect_graph`、`validate_graph`、`plan_graph`、`run_graph`。
内联的图先按 GraphDoc 反序列化并检查结构，不合法时报错并指向 `lyflow://schema/graph-doc`。

取值顺序与 CLI 的 `--recipe` / `--param` / `--set` 一致：图里的 default ← `recipe` ← `graphParams` ← `set`。
`set` 是对象，键是 `<节点>.<参数>`，值是已经解析好的 JSON；命中被顶层参数绑定的参数时报 `param_conflict`，并给出该用的 `graphParams.<名字>`。

`baseDir` 是图里相对路径参数的基准目录，相对工作区根解析。没给时：`graphPath` 的图以图文件所在目录为基准，内联的图以工作区根为基准。

`eval`、`perturb`、`list_metrics`、`get_params`、`patch_graph`、`start_tuning` 只收 `graphPath`；它们的 `set` 是 `<节点>.<参数>=<JSON>`
字符串数组，与 CLI `--set` 写法完全一样，顶层参数走 `graphParams`。样本覆盖最后生效。完整优先级见 [glue 流程](mcp-glue-tuning.md)。

`patch_graph` 显式 `dryRun:false` 才写图，`export_candidate` 写新的已评估候选图 / 配方与 provenance。其余工具只读原图；
评估的冻结副本与结果写入工作目录。

### `patch_graph`：`dryRun` 默认 **true**

改图结构的动作（[ADR-0023](adr/0023-patch-as-idempotent-structural-edit.md)）顺序定死
remove → add → rewire → connect → set → recipe → graphParams，与传参顺序无关；`recipe` 把配方的值写回图参数的 default，
`graphParams` 改顶层参数的 default。每步之后过形状校验，最后过 validate。

默认只算差异不写文件；要真写就给 `dryRun: false`，写到别的路径再加 `out`。给了 `out` 而没写 `dryRun: false` 时当场报错 ——
「我以为它写了」是这套工具里最贵的误解。

幂等：删不存在的 id、左端口没有出边的 rewire、已经在的边、同值的 set 都进 `noops[]`（`{action, spec, reason, message}`），
这时 `applied` 全空、`diff.empty` 为 true、`wrote` 是 `null`。
改完不合法时整体不写，返回错误 `{error, exitCode, argv, diagnostics, stderr}`，诊断是 core 的原话。
改完能用但有警告时照写，警告列在 `diagnostics` 里。

原地覆写（`out` 指回原图也算）时，同时改一张图的几次调用（包括别的 `lyflow mcp` 进程和命令行 `lyflow patch`）排队执行，
后一次在前一次写完之后才读图，改动都会留下。图旁边会多一个排队用的 `.<文件名>.patch.lock`，没有 patch 在跑时可以删掉。

`out` 写到别的文件时整份覆盖它，几次调用都从 `graphPath` 读图，改动不会叠加。要叠加就放进同一次调用，或者先写出新图，再原地改它。

要写的文件在这次调用期间被别处改过（编辑器存盘，或同时进行的另一次调用写了同一个 `out`）时报错、不写，原因在 `stderr` 里：
重新读图，确认改动仍然适用再执行一次。

### `run_graph` 的返回

返回值**就是 core 的 run summary**（[ADR-0022](adr/0022-run-summary-as-core-output.md)），外面套了 `runId` / `runStatus` / `diagnostics`
与快照信息。`nodes` / `outputs` / `decisions` / `contractViolations` 原样来自 core，这一层一个字都不重建。
输出里的记录值原样返回：业务字段按对应 solution 的输出契约读取，bridge 不解读 solution 的记录。

```jsonc
{"runId":"01M2K43FJE4C9NJ7QEYHXP89WW",
 "status":"degraded", "executionStatus":"degraded", "runStatus":"ok", "durationMs":2.03,
 "outputs":{
   "gap":   {"state":"value","node":"n_gap","port":"gap","type":"Measurement",
             "elementCount":1,"value":{"kind":"Measurement","value":3.52,"ok":true,"unit":"mm"}},
   "flush": {"state":"inactive","node":"b_n_flush","port":"flush","reason":"not_demanded"},
   "bundle":{"state":"failed","node":"n_bundle","port":"bundle",
             "from":"n_fb_line","code":"insufficient_points",
             "root":"n_fit_datum","rootCode":"insufficient_points"}},
 "nodes":{"n_fit_datum":{"state":"error","code":"insufficient_points",
                         "durationMs":2.1,"outputsAvailable":false},
          "n_gap":{"state":"done","durationMs":0.46,"cached":true,"outputsAvailable":true}},
 "decisions":{"n_fb_line":{"choice":"b","reason":"io: 主路径没有产出",
                           "port":"choice","type":"FallbackChoice"}},
 "contractViolations":[],
 "diagnostics":[],
 "snapshotId":"01M2K43FJE4C9NJ7QEYHXP89WW", "snapshotStatus":"ready"}
```

- **`status`**：core 的三态 `ok`（零个节点出错）/ `degraded`（有节点坏了，但每一维声明输出要么拿到了值、要么本来就不要）/
  `failed`（有一维本该有却崩了）。另有只属于这一层的值：校验没过时是 `invalid`（`runId` 为 `null`，`diagnostics` 里是诊断，不运行）；
  到了 `timeoutMs`（默认 300000）时是 `timeout`，这次运行被真正取消；客户端取消调用时是 `cancelled`。
  `executionStatus` 始终是 core 给的三态。
- **`runStatus`** 是 `run_finished` 的 `ok` / `error` / `cancelled`，与 `status` 不是一回事：带 fallback 的图「主路径炸了、备用接住了」是
  `runStatus: ok` + `status: degraded`。**判成败读 `status`。**
- **`outputs` 每一维三态**：`value` / `inactive`（这一维本来就没有，`reason` 说明为什么）/ `failed`（本该有、崩了，`from` 是沿边回溯到的
  **最近**的出错节点，`root` 是沿失败链继续往上追到的、拓扑序最早的那个）。带 fallback 的图里 `from` 常常是 fallback 自己，
  要查的根因看 `root`。别把 `inactive` 当失败 —— 它就是「这个点位不量这一维」。`node` / `port` 直接拿去喂 `summarize_output`。
- **`decisions`** 是全图每一个 `FallbackChoice`，条数等于图里 `flow.fallback` + `flow.select` 的节点数。按 Record 的类型收，不按算子 id。
- **`diagnostics`**：运行前校验出的警告（例如节点的 `opVersion` 与当前算子不同）排在前面，后面是整次运行的错误。有警告的图照常运行。
- `nodes` 是 `id → 收尾状态` 的对象。`state=skipped` 不代表没有输出，看 `outputsAvailable`；`reason=not_demanded` 才是真的什么都没有。
- 图级输出是点云时不带 `value`，**这里永远不返回点云本身**。
- `detail:"full"`（默认）给完整 summary；`detail:"compact"` 裁 `outputs` 里的数组，完整 summary 存成 `artifact`。
- 运行没交到 core 手里就结束时没有 summary，返回退回事件流的形状：`nodes` 是数组，没有 `decisions` / `contractViolations`。
- **快照**：默认 `capture: {policy: "all"}` 保存当次运行的全部输出（`metrics` 不保留点云 / 图像 / Profile，`selected` 只存 `outputs`
  里列的，`failures` 只在运行不是 ok 时保存；`maxBytes` 是单次载荷上限，默认 256 MiB）。超时或取消的运行同样保存快照。
  `snapshotStatus` 只有 `ready`（`snapshotId` 非空）与 `unavailable`（`snapshotId: null`，原因在 `snapshotError`，例如超出总配额）。
- `targets` 只跑到这些节点；`force` 让这些节点跳过缓存重算；`isolate` 只执行这些节点，上游要已有当前参数的缓存；
  `mode:"preview"` 让源算子先抽稀，量测类结论只用 full 运行。
- 进程内只保留最近一次运行的结果仓；更早的运行经快照查看。

### 配方：`recipe` 与 `list_recipes`

配方是顶层图参数的一组取值，存在图旁的 `<图名>.recipes/<名字>.lyflow-recipe.json`（[recipe.md](recipe.md)）。
MCP 只读配方，**不提供写配方的工具**（`patch_graph` 的 `recipe` 是把配方值写回图的 default，`export_candidate` 可导出新的配方文件）。
失配判定只有 `bridge/src/recipe.rs` 一份。

- **`list_recipes { graphPath }`**：图旁目录里的每个配方。`runnable: false` 表示有 ①–③ 失配、不能跑；`mismatches` 是四类各几条
  （`extra` 多出 / `type` 类型不符 / `range` 越界 / `spec` 规格变了，最后一类只提示）；`items` 每条 `{kind, param, message, fixLabel}`，
  与编辑器「配方管理」页、CLI 的 stderr 同一套用语；`default` 是 `index.json` 的默认配方。

  ```jsonc
  {"exitCode":0,"dir":"D:/work/车门缝隙.recipes","exists":true,"default":"车型A","count":2,
   "recipes":[
     {"name":"车型A","file":"D:/work/车门缝隙.recipes/车型A.lyflow-recipe.json","default":true,"values":2,
      "runnable":true,"blocking":0,"mismatches":{"extra":0,"type":0,"range":0,"spec":0},"items":[]},
     {"name":"坏","file":"…/坏.lyflow-recipe.json","default":false,"values":2,"runnable":false,"blocking":2,
      "mismatches":{"extra":1,"type":0,"range":1,"spec":0},
      "items":[{"kind":"range","param":"count","message":"不能小于 1","fixLabel":"夹到限位：1"},
               {"kind":"extra","param":"nope","message":"图里没有图参数 nope（改名或删掉了？）","fixLabel":"删除这个值"}]}],
   "problems":[], "graphId":"…", "specDigest":"sha256:…"}
  ```

- **图工具的 `recipe`**（`run_graph`、`validate_graph`、`plan_graph`、`inspect_graph`）：按这个配方取值，`run_graph` 与 `lyflow run --recipe`
  是同一个结果。内联的 `graph` 也行。有 ①–③ 时一个节点都不跑，返回错误 `{error: "配方「坏」有 2 处失配，不能运行", recipe: {name, file, blocking, items}}`；
  成功时返回里多一个 `recipe: {name, file, values, warnings?}`，`warnings` 是 ④ 的提示。
- **`get_params { …, recipe }`**：「按这个配方跑时每个参数的生效值」，被图参数写入的行 `source: "graph"`、另带 `graphParam`；
  未知节点 / 未知参数 / 配方失配时 `lyflow params` 退出码 4，工具报错并带回 `diagnostics` 与 `stderr`。`only` 可取 `"graph"`。
- **`eval { …, recipe }`**：作用于所有样本；叠加顺序 基础 → 配方 → `params` 里的参数组 → `param`。

### `summarize_output` 的返回

只读进程内保留的最近一次运行；更早的运行先 `run_graph` 重跑，或用 `get_node_outputs` / `view_outputs` 读快照。

点云（`maxPoints` 是抽稀上限，`0` 表示不抽稀；`bbox` 用全量点算）：

```jsonc
{"runId":"…","nodeId":"voxel","port":"cloud","type":"PointCloud","elementCount":5779,
 "maxPoints":200000,"kind":"cloud","pointCount":5779,"totalPoints":5779,
 "bbox":{"min":[-1.4917,-1.4766,-0.3494],"max":[1.4885,1.4646,1.1342]},
 "channels":{"x":{"min":-1.4917,"max":1.4885,"mean":-0.0038},
             "y":{…},"z":{…},"intensity":{"min":0.0040,"max":0.9987,"mean":0.4149}},
 "head":[{"x":-0.8474,"y":-0.5459,"z":0.0029,"intensity":0.2725}]}
```

带法线时 `channels` 多 `nx` / `ny` / `nz`，`head` 的每个点多一个 `normal`；带颜色时多 `r` / `g` / `b` 与 `rgb`。

其余类型：`Tensor` 给 `{kind:"tensor", shape, count, min, max, mean, head}`；`Indices` 给 `{kind:"indices", count, sourceCloudId, head}`
（`sourceCloudId` 是十进制字符串）；取不到切片时没有 `head`，换成一句 `headUnavailable`。
`Image` 给 `{kind:"image", width, height, channels, depth, min, max, mean}`，不搬像素。`Measurement` 这类小值给 `{kind:"value", value}` 原样。

Record / Bundle 支持 `fields` 点路径（`data` 可省略）、`offset`、`limit`：每个数组只给 `offset` 起的 `limit` 个，
嵌套的坐标向量（不超过 4 个数）完整给出，更深的嵌套列表从头取 `limit` 个；返回 `{value, arrays, truncated}`，`arrays` 里是每个数组的全量分布
（数值数组的 count/valid/missing/min/max/mean/std/p50/p95，类别数组的计数），另给完整值的 `artifact`，之后用 `read_artifact` 分页读。

`summarize_output` 与 `read_artifact` 的 `fields` 是同一套点路径。键名本身带点时照原样写，例如评估逐行结果里的
`metrics.nodes.v.elementCount`、`params.g.seed`。路径不存在时报错并列出是哪几条；返回 `null` 表示值本来就是 `null`。
jsonl 各行的键可以不同：某一行没有的路径在那一行里省略，所有行都没有才报错。

### `view_output_image`

调用方拿到的是一张能直接看的图：二值化分得对不对、框落在哪里、推理的掩膜长什么样。
先读这次运行的快照，没有快照时读进程内保留的最近一次运行。只收 Image 端口；张量在图里先接 `tensor.to_image`
（[std-image 指南](../packs/std-image/README.md) §5.5）。

- 进程内运行取「长边不超过 `maxEdge`」的最小一级（core 的块均值缩小），给了 `roi` 时取原图级；快照里只存原图。之后再按最近邻缩到 `maxEdge` 以内。
- u8 原样显示；u16 / f32 按这张图的有限值拉伸到 8 位，`range` 写明。RGBA 按不透明处理（显示像素值，不做合成）。
- `size` 是原图尺寸；预览运行（`mode: "preview"`）里源头缩小过的图另带 `previewScale`（[ADR-0028](adr/0028-image-preview-pixel-scale.md)）。
- 坐标：左上角原点、y 向下，原图像素 —— 与图像算子输出的几何（`unit: "px"`）同一套。`roi:[x, y, width, height]` 用原图坐标；
  返回 `origin` / `pixelScale`，按 `原图 = origin + PNG 像素 × pixelScale` 换算。缩放只用于显示。
- `overlays:[{nodeId, port}]` 引用同一次运行的 `lyflow.overlay2d` 输出（frame=image），与图像一起画成 SVG 再栅格化；
  说明文字直接画在图上，颜色按图层顺序从调色板分配。`overlayItems` 是叠画项总数，`labels` 列出带说明的项（编号、`role`、文字、锚点）。

### `eval` / `perturb` 的样本集

样本集与 CLI 一一对应（[agent-tuning.md](agent-tuning.md) §3），几种来源互斥：
`samplesPath`（手写的 JSON Lines）、`samplesGlob` + `bind`（单文件一步生成）、
`samplesDir` + `bindPair`/`bind` + `pattern`（一帧一目录，工具自己配对）；`eval` 另可内联 `samples`（与 JSONL 的一行相同，
按 `lyflow://schema/eval-sample`）。`samplesDir` 还认 `sampleSubdir`、`sortBy`（`name` / `mtime`）、`splitHalf`：

```jsonc
{"graphPath":"…/4.lyflow.json",
 "samplesDir":"…/sensor","sampleSubdir":"4",
 "bindPair":"n_load.primaryFile,n_load.secondaryFile",
 "pattern":"*Master*.pcd,*Slave*.pcd","splitHalf":"half",
 "set":["n_load.source=files"],"metric":["outputs.gap"],"holdout":"half=b"}
```

每个 glob 在一帧里要**恰好匹配到一个**文件，否则 `exitCode` 4 并在 `stderr` 里说是哪一帧。

样本多时给 `jobs`（CLI `--jobs`）同时跑几次：行的顺序与内容不变，只是更快，内存大约是 `jobs` 倍。

`eval` 先冻结再跑：图（已写进 `set` / `recipe` / `graphParams`）、完整样本集与划分、参数组、manifest、构建身份
（core 身份加本进程可执行文件的 SHA-256，记在 `build.executable`）、运行要读的外部文件与每个参数冻结时的生效值（`parameters`）落进
`<工作目录>/evaluations/<evaluationId>/`。`split` 按工件标签冻结 train / validation / holdout，`partition` 只跑其中一个划分。
`cachePolicy` 默认 `cold`（不用执行缓存），`warm` 允许命中缓存，两种策略的结果不能互相比较。
`maxRuns` 默认 样本数 × 参数组数，到了停下、`status` 为 `budget_exhausted`；`timeoutMs` 默认 600000，到点取消、`status` 为 `timeout`。
`capture` 决定每次运行保存哪些输出快照，默认 `all`，`view_evaluation` 用它们出图。快照存不下（例如总配额用满）时评估照常跑完，
指标不受影响，只是这些行没有快照；`resume_job` 也不会因此停下。腾出空间或调大 `--snapshot-max-total-bytes` 后重新评估才能补上快照。

图自己写的文件（保存路径、推理引擎的缓存目录）不算输入，不冻结，还不存在也能评估。

CLI 的 `--samples-jsonl-out` 与 `--parallel` 没有对应的 MCP 字段；冻结的样本集在评估目录的 `dataset.jsonl`（全部样本）与 `samples.jsonl`（本次划分）里，冻结快照本身是 `get_evaluation` 的 `snapshotArtifact`。逐条对照见
[agent-tuning.md](agent-tuning.md) §7。长搜索用 `start_tuning` / `get_job` / `cancel_job` / `resume_job`。

### `eval` 的返回

默认 `compact: true`，每个（参数组 × 指标 × 分组）压成一行：

```jsonc
{"evaluationId":"01JZ8Q6W4R7Y2C5B9N3K1M0PXT","status":"complete",
 "exitCode":0,"timedOut":false,"cancelled":false,
 "argv":["eval","…/evaluations/01JZ8Q…/graph.lyflow.json","--base-dir","…","--samples","…/samples.jsonl", "…"],
 "compact":true,
 "summaries":[{"paramSet":0,"params":{},"metric":"outputs.gap","group":"holdout",
               "n":25,"ok":25,"mean":1.04935,"std":0.05318},
              {"paramSet":0,"params":{},"metric":"outputs.gap","group":"train",
               "n":26,"ok":26,"mean":1.08380,"std":0.07507}],
 "qualitySummaries":[],
 "rowCount":51,"rowsPath":"…/evaluations/01JZ8Q…/rows.jsonl",
 "rowsArtifact":{"artifactId":"…","path":"…","kind":"jsonl","bytes":…,"sha256":"…"},
 "failureCount":0,"failures":[],"failuresTruncated":false,
 "snapshotUnavailableCount":0,
 "stderrTail":"1 组参数 × 51 个样本 = 51 次运行，51 次 ok"}
```

- `status` 是评估状态：`complete` / `failed` / `cancelled` / `timeout` / `budget_exhausted`（后台任务另有 `running` / `interrupted`）。
  有失败行时仍是 `complete`，`exitCode` 为 2；`timedOut` 与 `cancelled` 分别等于 `status` 是 `timeout` / `cancelled`。
- `integrity`：评估期间冻结的输入或构建变了时才有，列出变了的文件（或 `executable`、`core.buildIdentity`、`core.manifest`）。
  这时 `status` 是 `failed`，即使每行都 ok；`stderrTail` 写着同样的原因。结果不能比较和导出，等它们不再变化后重新评估。
- `snapshotUnavailableCount` 是没存下快照的行数，大于 0 时 `snapshotError` 给出第一次的原因。这些行的 `snapshotId` 为 `null`，
  `errors` 里有一条 `snapshot_unavailable`（`nodeId` 为 `null`），`status` 与指标照常，不进 `failCodes`。
- `argv` 是在本进程里执行的 `lyflow eval` 参数，作用于冻结的副本。
- `compact` 的字段是 `{paramSet, params, metric, group, n, ok, failCodes?, mean, std, min, max, p50, p95, missing, unit?, units?, incomparableReason?}`。
  `compact: false` 回原样的 `eval_summary`（`groups` 嵌套）。`qualitySummaries` 是标注评分的 `quality_summary`，全量返回。
- 逐行的 `eval_row` **不进返回值**，写在 `rowsPath`（每个参数组 × 样本一行），封存的副本是 `rowsArtifact`，可用 `read_artifact` 按行分页，
  或用 `get_evaluation` 按条件筛选分页。`summary: true` 才在每行保存完整 run summary（默认 false），标注评分和 replay 不依赖这个开关。
- `csv` 给了路径就写一份逐行 CSV，返回里回 `csvPath`。
- `failures` 包含执行失败和标注质量失败，最多 `failuresLimit` 条（默认 20，`0` 表示一条都不回），超了 `failuresTruncated` 为 `true`。
  每条是那一行的 `eval_row`（`sample`、`paramSet`、`status`、`errors`、`metrics`、`quality`、`snapshotId` 等）加一份 `replay`。
- **读 summary 的顺序是先 `ok/n` 与 `failCodes`，再 `std`**，理由见 [agent-tuning.md](agent-tuning.md) §3。
- 退出码 4（用法错，比如指标路径拼错）时额外带 `stderr` **全文** —— 那里面有「这张图上可用的标量路径」这样必须看全的东西。
  其余情况只给 `stderrTail`；有没成的那几次时，它是 CLI 归好类的那一行：`没成的 10 次：failed 8（io × 5、bad_param × 3）、…`。

### `perturb` 的返回

```jsonc
{"exitCode":2,"argv":[…],
 "summaries":[{"kind":"perturb_summary","metric":"outputs.gap","axis":"x=-0.0003:0.0003:5",
               "expect":1000,"tolerance":100,"samples":51,"pass":49,
               "slopeMean":983.06,"slopeStd":39.44,"slopeMin":795.93,"slopeMax":1060.17,
               "nonResponsive":0,"signFold":0}],
 "sampleCount":51,
 "samplesPath":"…/perturb-01JZ8R…/samples.jsonl",
 "rowsPath":"…/perturb-01JZ8R…/rows.jsonl",
 "failureCount":2,"failures":[{"kind":"perturb_sample","sample":"…","n":5,"slope":795.93,
                               "slopeNeg":990.91,"slopePos":990.91,"pass":false}],
 "failuresTruncated":false,
 "stderrTail":"在 n_frame_s:cloud 之后插入 __perturb；5 个位移 × 51 个样本 = 255 次运行"}
```

- 运行目录是 `<工作目录>/perturb-<ULID>/`。**`samplesPath` 里是全量的 `perturb_sample`**，每样本每指标一行，不受 `failuresLimit` 影响。
  「不响应的帧是不是缝位置偏得最远的那些」这类诊断要读它 —— 只看被截断的 `failures` 做不完。
- `failures` 是 `pass:false` 的那些，最多 `failuresLimit` 条（默认 20，`0` 表示只给路径）。
- `rowsPath` 是命令 stdout 的全部行：`perturb_row`、`perturb_sample`、`perturb_summary`，给了锚点时还有 `perturb_anchor`。
- `perturb` 不冻结评估，用 `noCache: true` 跳过执行缓存。
- `region` 的 `point` / `min` / `max` 与 `axis` 的位移都是**米**；`outputs.*` 是**毫米**，所以 `expect` 常写 ±1000。
  `after` 要插在被图里 `camera` 参数选中的那一路相机之后（[agent-tuning.md](agent-tuning.md) §4）。

---

## 出图

见 [MCP 可视化与离线复测](mcp-visualization.md) 和 [HTTP 快照契约](http-transport.md#持久运行快照mcp-可视化)。

- `run_graph` 返回 `snapshotId` 与 `snapshotStatus`；`eval` 默认保存每个样本当次运行的输出，逐行带 `snapshotId`。
- `view_outputs` 接受快照与节点端口图层，返回 PNG 图片内容，并把高清 PNG、SVG、SceneSpec 落到 `<工作目录>/visualizations/`（文件名是 ULID）。
  `frame`（`id` `unit` `axes` `yDirection`）与每个图层的 `frame` 必填，点云图层必须给 `axes` 投影轴；图层另有 `label?` `color?`
  `transform?` `kind?` `valuePath?` `fields?` `position?`。快照里没有的输出列在 `missing`；`assessments` 列出图层里 Measurement 的有效性、数值与单位。
  图像图层按原图坐标画；预览运行里源头缩小过的图也铺满原图范围，标题带 `preview image`，`statistics` 里这一项带 `previewScale`。
- `compare_views` 先核对两份快照的输入内容身份，不同就报错；两边用统一的坐标范围。并排图保持各自图层配色，`overlay` 时 A 蓝 B 橙。
- `view_evaluation` 按指标值或相对基线评估的绝对差值排序，支持样本、参数组、失败筛选和分页。每条 `entries` 带 `snapshotId`，可直接交给
  `view_outputs` 下钻；没有捕获快照的行在 `missing` 里说明，不补跑。
- `view_output_image` 直接读一次运行的图像端口，见[上文](#view_output_image)。

PNG 由 resvg 在进程内栅格化 SVG 生成，不依赖浏览器，也不通过 Python 重画或重新拟合几何。文字用系统字体（Windows 上加载系统字体库，中文可显示）；
系统里没有可用字体时 PNG 里不画文字（SVG 里仍在），`view_outputs` / `compare_views` / `view_evaluation` 的返回带 `fontsUnavailable: true`。
渲染出错时报中文错误。SceneSpec → SVG 与编辑器二维导图是同一份 Rust 实现。

---

## resources

schema、文档与示例图在构建时嵌入二进制，不依赖找到仓库根；算子清单从进程内 core 现取。

| URI | 是什么 |
|---|---|
| `lyflow://manifest` | 进程内 core 当前这一份完整 `OperatorManifestBundle` |
| `lyflow://schema/operator-manifest` | `schema/operator-manifest.schema.json` |
| `lyflow://schema/graph-doc` | `schema/graph-doc.schema.json` —— 手写图之前先看它 |
| `lyflow://schema/execution-event` | `schema/execution-event.schema.json` |
| `lyflow://schema/eval-sample` | 标注样本 JSONL 的每行契约（`schema/eval-sample.schema.json`） |
| `lyflow://schema/overlay2d` | 原图像素叠画契约（`schema/overlay2d.schema.json`） |
| `lyflow://examples/graph` | `schema/examples/graph.example.lyflow.json` |
| `lyflow://docs/agent-tuning` | [agent-tuning.md](agent-tuning.md) |
| `lyflow://docs/http-transport` | [http-transport.md](http-transport.md) |
| `lyflow://docs/mcp-glue-tuning` | [随动/飞拍调参与验收](mcp-glue-tuning.md) |
| `lyflow://packs/<name>/readme` | `packs/<name>/README.md`，构建时列出全部包：`std-geometry`、`std-image`、`std-metrology`、`std-ml`、`std-pointcloud`、`std-profile`、`std-value`；另有资源模板 `lyflow://packs/{name}/readme` |

读不存在的 URI 返回协议层的 `resource_not_found`。

---

## 不做的事

- **自动替换在用图。** 搜索只写快照，候选通过 `export_candidate` 导出到新文件，采用候选由使用者决定。
- **交互式三维查看。** 点云经 `view_outputs` 按声明的投影轴出二维图，或由 `summarize_output` 给统计量；三维视口仍在编辑器里。
- **自动修改验收规格。** `start_tuning` 提供受角色与预算限制的有限搜索；真值、质量限额、留出集验收和现场采用仍需任务定义。
- **写配方。** 配方由工程师在编辑器里维护。
- **AI 助手本身。** 这里只提供 MCP 能力，没有 LLM 客户端、对话循环和对话界面。
- **解读 solution 的业务记录。** 记录值原样返回，业务字段按对应 solution 的契约读取。

## 测试

工具层的测试在 [`bridge/src/agent/tests.rs`](../bridge/src/agent/tests.rs)，出图在 [`bridge/src/scene/tests.rs`](../bridge/src/scene/tests.rs)，
随 `cargo test --locked -p lyflow-app`（默认 feature 含 `mcp`）运行，`./scripts/check.ps1 -Steps bridge` 与 CI 里也是这一步：

- 注册表：工具名不重复且与预期清单一致；每个工具的输入 Schema `additionalProperties: false`，带未知字段、snake_case 拼法或逃出工作区路径的调用被拒收。
- 协议：rmcp 客户端经内存双工管道与服务握手，核对服务名、版本与 instructions，列工具（annotations 与 outputSchema）、查算子、
  运行并按 `runId` 回读输出、读 artifact 与 resources；`eval` / `perturb` 逐行发进度通知。
- 取消：调用方取消时 `eval` 的并行运行全部停下并返回 `cancelled`。
- 配方：`run_graph` 按 default ← 配方 ← graphParams 取值，`set` 撞上绑定参数或配方有阻塞失配时不运行；`list_recipes` 标出不能运行的配方，
  `get_params` 给出按配方运行时的生效值。
- 评估与调参：冻结后返回 `evaluationId`，`get_evaluation` 与 jsonl artifact 按行分页，同身份的两次评估可比较，`export_candidate` 写出新图、
  目标已存在时拒绝；调参任务在后台线程运行，角色锁定的参数拒收，预算用尽后停下，追加预算续跑到完成，冻结的输入变了拒绝续跑；
  `schemaVersion` 不符的评估记录与 artifact 引用不读。图自己写的文件不算输入；真正的输入在评估期间变了时返回里写明是哪个文件；
  快照存不下时保留指标并给出行数。
- 只有警告的图：`validate_graph` 的 `ok` 为 true，`run_graph` 与 `patch_graph` 照常执行，三者都列出警告。
- 改图与出图：`patch_graph` 默认只给差异，`out` 不配 `dryRun:false` 时报错；`view_outputs` 先给 PNG 再给元信息，图像工具拒收非图像端口；
  过了保留期的快照读取报错。

测试地图与各层分工见[测试地图](testing.md)。
