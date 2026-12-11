# HTTP 传输契约

`@lyflow/editor` 的 `HttpTransport` 与后端之间的协议。宿主服务按本文提供接口，实际类型定义见[Transport](../packages/editor/src/transport/types.ts)。

`Transport` 将编辑器需要的执行、文件与结果能力映射为 REST 和 WebSocket；执行接口基于当前产品版本系列兼容的 C ABI，文件、快照等能力由宿主实现。
当前 C ABI 签名以 [`c_api.h`](https://github.com/STL-TECHNOLOGY/lyflow-engine/blob/main/core/include/lyflow/c_api.h) 为准；版本兼容与输入注入见[嵌入指南](embedding.md)。张量/下标读回与 summary 的设计依据分别保留在 [ADR-0019](adr/0019-output-tensor-and-indices-over-abi.md) 和 [ADR-0022](adr/0022-run-summary-as-core-output.md)。局部运行的 `targets`、`isolate`、`force` 与顶层参数取值必须在传输层和执行端保持一致。

- **基址**：构造时给的 `baseUrl`，例如 `http://127.0.0.1:8787`。所有路径都挂在 `/lyflow/` 下。
- **编码**：请求体与响应体都是 `application/json; charset=utf-8`，
  **点云、张量、下标三个端点除外**（`application/octet-stream`）。
- **鉴权**：给了 `token` 时每个 HTTP 请求带 `Authorization: Bearer <token>`；
  WebSocket 走子协议（见 [事件流](#事件流websocket)）。没给 token 时两边都不带。
- **错误**：非 2xx 的响应体是 `{"error": "给人看的一句话"}`；`HttpTransport` 把它抛成 `Error`。
- **不做的事**：这份契约里没有分页、没有游标、没有 ETag。图和事件都不大，
  真正大的那一样（点云）走二进制。

参考实现：[`packages/editor/test-server/`](../packages/editor/test-server/)（Node，零依赖，起 `lyflow` CLI）。
客户端这一侧除了 `@lyflow/editor`，还有 [`packages/mcp`](../packages/mcp/) —— 给 Agent 用的 MCP 服务，
按这一份独立实现了一遍（[mcp.md](mcp.md)、[ADR-0021](adr/0021-mcp-as-transport-consumer.md)）。
所以这份契约有两个互不依赖的消费方盯着，写歪了会有人先撞上。

---

## 端点清单

| 方法 | 路径 | Transport 方法 | C ABI |
|---|---|---|---|
| GET | `/lyflow/manifest` | `getManifest` | `lyflow_manifest_json` |
| GET | `/lyflow/core-info` | `getCoreInfo` | `lyflow_version` + manifest 统计 |
| GET | `/lyflow/runtime-capabilities` | `getRuntimeCapabilities`（可选） | `lyflow_runtime_capabilities` |
| POST | `/lyflow/validate` | `validateGraph` | `lyflow_validate` |
| POST | `/lyflow/plan` | `planGraph` | `lyflow_plan` |
| POST | `/lyflow/run` | `runGraph` | `lyflow_run_start` |
| POST | `/lyflow/cancel` | `cancelRun` | `lyflow_run_cancel` |
| GET | `/lyflow/runs/:runId/outputs` | `getRunOutputs` | `lyflow_run_outputs` |
| GET | `/lyflow/runs/:runId/summary` | —（编辑器从 `run_finished` 事件里读） | `lyflow_run_summary` |
| GET | `/lyflow/runs/:runId/nodes/:nodeId/outputs` | `getOutputInfo` | `lyflow_output_info` |
| GET | `/lyflow/runs/:runId/clouds/:nodeId/:port` | `getOutputCloud` | `lyflow_output_cloud` |
| GET | `/lyflow/runs/:runId/tensors/:nodeId/:port?offset=&count=` | `getOutputTensor` | `lyflow_output_tensor` |
| GET | `/lyflow/runs/:runId/indices/:nodeId/:port?offset=&count=` | `getOutputIndices` | `lyflow_output_indices` |
| GET | `/lyflow/runs/:runId/images/:nodeId/:port?level=&row=&rows=` | `getOutputImage` | `lyflow_output_image` |
| GET | `/lyflow/cache` | `cacheStats` | `lyflow_cache_stats` |
| DELETE | `/lyflow/cache` | `clearCache` | `lyflow_cache_clear` |
| POST | `/lyflow/cache/evict` | `evictCache` | `lyflow_cache_evict` |
| GET | `/lyflow/library` | `getLibraryStatus` | `lyflow_library_count` |
| POST | `/lyflow/library/refresh` | `refreshLibrary` | `lyflow_set_library_dirs` |
| POST | `/lyflow/library/save` | `saveAsLibrary` | 桥接层的事，core 不参与 |
| GET | `/lyflow/library/definition?op=lib.<id>` | `getLibraryDefinition` | `lyflow_library_definition`（v13） |
| GET | `/lyflow/library/settings` | `getLibrarySettings` | 桥接层的事（[library-dirs.md](library-dirs.md)） |
| POST | `/lyflow/library/dirs` | `setLibraryDirs` | 桥接层写设置，再 `lyflow_set_library_dirs` 重扫 |
| GET | `/lyflow/python/settings` | `getPythonSettings`（可选） | `lyflow_python_status` + 共享配置 |
| PUT | `/lyflow/python/settings` | `setPythonSettings`（可选） | `lyflow_configure_python` |
| POST | `/lyflow/python/refresh` | `refreshPythonNodes`（可选） | `lyflow_refresh_python` |
| POST | `/lyflow/import` | `importGraph` | `lyflow_import` |
| GET / PUT | `/lyflow/files/graph?path=` | `loadGraph` / `saveGraph` | 桥接层 |
| GET / PUT / DELETE | `/lyflow/files/backup?path=` | `readBackup` / `writeBackup` / `discardBackup` | 桥接层 |
| GET | `/lyflow/files/backup/status?path=` | `backupStatus` | 桥接层 |
| —（不提供） | — | `listExamples`、`openExample`（可选） | 随包附带的示例与复制到用户目录；HTTP 传输没有这两个口，浏览器宿主不显示示例 |
| —（不提供） | — | `untitledBackupPath`（可选） | 没存过盘的图的定时备份放在哪；HTTP 传输没有这个口，浏览器宿主里没存过盘的图照旧不备份 |
| PUT | `/lyflow/files/bytes?path=` | `writeFileBytes` | 桥接层 |
| GET | `/lyflow/files/cloud?path=&graphPath=&maxPoints=` | `loadCloudFile` | 桥接层（`io.load_pcd` 跑一次） |
| GET | `/lyflow/snippets` | `listSnippets` | 桥接层 |
| GET | `/lyflow/files/recipes?dir=` | `listRecipeDir` | 桥接层（param-recipe P3.2） |
| GET / PUT / DELETE | `/lyflow/files/recipe?path=` | `readRecipeFile` / `writeRecipeFile` / `deleteRecipeFile` | 桥接层 |
| POST | `/lyflow/files/recipe/rename` | `renameRecipeFile` | 桥接层 |
| GET / POST | `/lyflow/recent` | `getRecentFiles` / `pushRecentFile` | 桥接层 |
| POST | `/lyflow/render` | `renderSvg` | 桥接层（SceneSpec 出 SVG） |
| WS | `/lyflow/events` | `onExecutionEvent` 等三个 | `lyflow_event_cb` |

`/lyflow/runtime-capabilities` 是可选路由：后端没实现时回 404，编辑器视为没有任何运行时能力；其他失败
（401、500、断网、响应不是合法 JSON）一律原样报错并在界面提示，不当作“不支持”。后端实现了就必须在鉴权通过时回
`{ "schemaVersion": 1, … }`。

`path` 查询参数是**相对工作区根**的路径。服务端必须拒绝逃出工作区的路径（返回 403）。

Python 设置 GET 返回 `{supported, editable, config, status}`，PUT 接受 `{executable, packagePaths, timeoutMs}`，PUT/刷新返回 `{status, manifest}`。旧后端可不实现这三个端点，编辑器仅禁用该能力。宿主覆盖配置时 `editable:false`，后端同时拒绝写入。导入错误保存在 `status.problems`，包含路径、消息及可选 traceback；合法包继续进入 manifest。完整说明见 [Python 自定义节点](python-nodes.md)。

---

## 描述

### `GET /lyflow/manifest`

返回一整份 `OperatorManifestBundle`，schema 见 [`schema/operator-manifest.schema.json`](../schema/operator-manifest.schema.json)。
包含 v7 新增的顶层 `importers` 段。

### `GET /lyflow/core-info`

```json
{ "version": "0.1.0", "operatorCount": 45, "typeCount": 13,
  "generation": 0, "hotReload": false }
```

`generation` 是热重载换代计数（ADR-0009）。后端不支持热重载就恒为 0、`hotReload: false`。

后端可另给 `buildIdentity`，与本地 `lyflow info` 的 core 构建身份核对。参考 test-server 返回其实际调用的 CLI 构建身份；旧后端省略时 MCP 报告 buildVerified:false，manifest 相同不视为构建实现相同。

---

## 校验、计划、执行

三个都收同一个信封：

```json
{ "doc": { /* GraphDoc */ }, "graphPath": "sub/dir/graph.lyflow.json",
  "params": { "leafSize": [0.02, 0.02, 0.02] } }
```

`graphPath` 可以是 `null`。它**只**决定相对路径参数的基准目录，不表示后端要去读那个文件。

`params` 可选（`null` / 不给 = 全用图里的 `default`）：顶层图参数的取值 `{ 名字: 值 }`，编辑器合成的
「default ← 当前配方覆盖」（[当前指南](recipe.md) K3）。后端原样交给 core：
run 走 `lyflow_run_options.params_json`，validate / plan 走 `lyflow_validate_params` / `lyflow_plan_params`
（v11 里追加）。于是诊断、cacheKey、运行结果说的都是这组取值下的图（K5）。
桩服务器把它转成 CLI 的 `--param <名字>=<json>`（每个名字一条），取点云时重跑 CLI 也带着同一组。

### `POST /lyflow/validate` → `GraphDiagnostic[]`

图合法时返回 `[]`。诊断的字段见 [`schema/execution-event.schema.json`](../schema/execution-event.schema.json) 的 `diagnostic`，
多带 `nodeId`、`severity`、可选 `kind`（`"diagnostic"` / `"migration"`）。

### `POST /lyflow/plan` → `PlanNode[]`

信封多一个 `targets: string[] | null`（只编译到这些节点的上游闭包）。

```json
[{ "nodeId": "n1", "cacheKey": "976b7c…", "cached": false,
   "level": 0, "upstreamMissing": false, "bypass": false,
   "lazy": false, "demandedBy": [] }]
```

`lazy` 为 true 表示这个节点只被惰性端口依赖（ADR-0016），主路径成功时它一次都不跑；
`demandedBy` 是管着它的那些惰性端口，写成 `<节点>:<端口>`。闭包深处的节点沿着惰性节点
往下继承，所以一条链上的每一个都指得回那个真正的闸门。

与 `lyflow_plan` 一样：**校验没过时返回的是诊断数组而不是计划数组**，
靠有没有 `cacheKey` 区分（ADR-0007）。`HttpTransport` 认出诊断数组时给 UI 返回 `[]`。

### `POST /lyflow/run` → `{ "runId": "01M1VR…" }`

信封：

```json
{ "doc": {}, "graphPath": null, "targets": ["n1"] , "isolate": null, "force": null,
  "mode": "full", "previewMaxPoints": null, "previewBudgetMs": null,
  "sceneId": null, "params": null }
```

`mode` 是 `"full"` 或 `"preview"`（ADR-0011：预览模式下源算子先抽稀）。

`force` 非空：这些节点跳过缓存、真跑一遍、结果覆盖写回（[当前指南](interaction-checklist.md) §6 修订一 V1），
可与 `targets`、`isolate`、preview 组合。

`isolate` 非空是单节点运行（R1–R2）：`targets` 被忽略、取同一组 id；它们自己照常查缓存（真跑要另给 `force`），
上游只许命中缓存，缺结果时这次运行照常返回 `runId`，事件流里是
`run_started`（带 `isolate`）紧跟 `run_finished`（`error.code = upstream_not_ready`，
`diagnostics[]` 每个缺结果的上游一条）。与 `mode: "preview"` 同时给是参数错误。
凡是带 `targets` 或 `isolate` 的运行，计划外的节点（下游、兄弟支路）只要有当前 cacheKey 的结果就挂进
这次运行（R7，修订一 V2）：`run_finished.attached[]` 列出它们，`/runs/:runId/...` 下的取数端点按这次的 runId
照样取得到。全图运行不带 `attached`。
桩服务器（`test-server/`）没有常驻结果仓，按事件里的 cacheKey 记账实现这条最小语义；
上游齐了就按 `--to` 跑一遍 CLI（CLI 没有 isolate / force 开关），所以桩里的上游其实会被重算；
`force` 在桩里天然成立（每次都是新进程，没有跨运行的缓存），桩只把它补回 `run_started`。
`attached` 在桩里同样按记账算（全图 `plan` 的 cacheKey 跑出过结果、这次又没有事件的节点），
挂上的节点 `getOutputInfo` 回的是那一次记下的输出信息；桩取点云本来就是按图重跑 CLI，不看 runId。

`sceneId` 是**可选**的宿主扩展：宿主页面上已经加载好一对点云时，把它的会话 id 带上，
后端就把那对云注入到起始算子的输入端口，而不是让图自己按参数去读盘。不带（或 `null`）
就是原来的行为。会话不存在时返回 404，图里没有可注入的节点时返回 400 —— 两者都要能和
「运行失败」区分开，因为用户能做的动作完全不同（重新读一次点云 / 改图）。宿主自己决定
「一对点云」对应哪个算子的哪个端口；编辑器只负责把 id 透传下去。

**响应必须在第一条事件之后才发出**，因为 runId 是后端分配的，前端要拿它认领事件。
事件可以比响应先到：编辑器会把认不出的事件先攒着，`runId` 一回来就补上。

校验没过（没有产生任何事件）时返回 400，`error` 里放诊断数组的 JSON 文本。

### `POST /lyflow/cancel`

```json
{ "runId": "01M1VR…" }
```

返回 `{}`。取消是**尽力**的：后端必须保证这次运行最终发出一条
`run_finished`（`status: "cancelled"` 或已经跑完了的真实状态）。

---

## 结果

### `GET /lyflow/runs/:runId/outputs` → `RunOutputs`

`lyflow_run_outputs` 的原样转发：名字 → 该端口的元信息。

```json
{ "thinned": { "node": "voxel", "port": "cloud", "type": "PointCloud",
               "elementCount": 4321, "byteSize": 69136 },
  "gap": { "node": "n_gap", "port": "gap", "type": "Measurement",
           "elementCount": 1, "byteSize": 0,
           "value": { "kind": "Measurement", "value": 5.7031, "unit": "mm" } } }
```

图没声明 `outputs` 时是 `{}`；端口没有结果时那一项带 `"missing": true`。
**`missing` 分不开「本来就没有」与「本该有、崩了」** —— 要分开读下面那个端点。

### `GET /lyflow/runs/:runId/summary` → `RunSummary`

`lyflow_run_summary` 的原样转发（[ADR-0022](adr/0022-run-summary-as-core-output.md)）。
与 `run_finished` 事件里那个 `summary` 字段是同一个对象。

```json
{ "runId": "01M2…", "status": "degraded", "durationMs": 31.2,
  "nodes": { "n_fit_datum": { "state": "error", "code": "insufficient_points",
                              "durationMs": 2.1, "outputsAvailable": false } },
  "outputs": { "gap": { "state": "value", "node": "n_gap", "port": "gap",
                        "type": "Measurement", "elementCount": 1,
                        "value": { "kind": "Measurement", "value": 3.52, "unit": "mm" } },
               "flush": { "state": "inactive", "node": "b_n_flush", "port": "flush",
                          "reason": "not_demanded" },
               "bundle": { "state": "failed", "node": "n_bundle", "port": "bundle",
                           "from": "n_fb_line", "code": "insufficient_points",
                           "root": "n_fit_datum", "rootCode": "insufficient_points" } },
  "decisions": { "n_fb_line": { "choice": "b", "reason": "io: 主路径没有产出",
                                "port": "choice", "type": "FallbackChoice" } },
  "contractViolations": [ { "node": "n_tensor", "port": "primary",
                            "expected": { "elementCount": { "eq": 1280 } },
                            "actual": { "elementCount": 1230 } } ] }
```

`status` 三态 `ok | degraded | failed`，`outputs` 每一维三态 `value | inactive | failed`。
**run 还没结束（或者已经被 free）时返回 404** —— `lyflow_run_summary` 那一层返回 `NULL`，
「还没有」与「跑完了、什么都没有」是两件事，不能都压成 `{}`。

编辑器不走这个端点：它从 WebSocket 上的 `run_finished` 事件里直接读，少一次往返。
端点留着是给不订事件流的消费方（脚本、业务服务的健康检查）用的。

### `GET /lyflow/runs/:runId/nodes/:nodeId/outputs` → `OutputInfo[]`

```json
[{ "port": "cloud", "type": "PointCloud", "elementCount": 4321, "byteSize": 69136 }]
```

非点云的项多一个 `value`（与 `RunOutputs` 里的同形）。

### `GET /lyflow/runs/:runId/clouds/:nodeId/:port?maxPoints=N`

`Content-Type: application/octet-stream`，载荷就是 `lyflow_output_cloud` 那一套
（ADR-0006；编码在 `bridge/src/execution.rs` 的 `encode_cloud`，解码在
`packages/editor/src/types/execution.ts` 的 `decodeCloud`）。**小端**：

| 偏移 | 类型 | 含义 |
|---|---|---|
| 0 | `u32` | magic `0x4350594C`（'LYPC'） |
| 4 | `u32` | `pointCount` —— 这一份里有几个点（抽稀之后） |
| 8 | `u32` | `totalPoints` —— 抽稀之前有几个点 |
| 12 | `u32` | `flags`：bit0 = 带 intensity，bit1 = 带 normals，bit2 = 带 rgb（v12） |
| 16 | `f32[6]` | `bounds`，`[minX,minY,minZ,maxX,maxY,maxZ]`，用**全量**点算 |
| 40 | `f32[3n]` | `xyz` |
| 40+12n | `f32[n]` | `intensity`，仅当 bit0 置位 |
| … | `f32[3n]` | `normals`，仅当 bit1 置位，排在 intensity 之后 |
| … | `u8[3n]` | `rgb`（0..255），仅当 bit2 置位，**排在所有 float 通道之后**并补 0 到 4 字节的整数倍 |

`maxPoints` 是上限，不是要求；`0` 表示不抽稀。响应必须带 `Content-Length`。
magic 对不上时编辑器会当成「响应不是点云」直接报错，所以**错误一定要走非 2xx + JSON**，
不要往这个端点里塞错误文本。

### `GET /lyflow/runs/:runId/tensors/:nodeId/:port?offset=&count=`

`Content-Type: application/octet-stream`，载荷是 `lyflow_output_tensor` 的视图
（ADR-0019；编码在 `bridge/src/execution.rs` 的 `encode_tensor`）。**小端**：

| 偏移 | 类型 | 含义 |
|---|---|---|
| 0 | `u32` | magic `0x4E54594C`（'LYTN'） |
| 4 | `u32` | `rank` —— 形状有几维 |
| 8 | `u32` | `flags`，保留，这一版恒为 0 |
| 12 | `u32` | `count` —— 这一片里有几个元素 |
| 16 | `u64` | `offset` —— 这一片从第几个元素开始 |
| 24 | `u64` | `total` —— 整个张量有几个元素 |
| 32 | `i64[rank]` | `shape`，**永远是完整形状**，不随 `offset/count` 变 |
| 32+8·rank | `f32[count]` | 数据 |

### `GET /lyflow/runs/:runId/indices/:nodeId/:port?offset=&count=`

`Content-Type: application/octet-stream`，载荷是 `lyflow_output_indices` 的视图
（ADR-0019；编码在 `bridge/src/execution.rs` 的 `encode_indices`）。**小端**：

| 偏移 | 类型 | 含义 |
|---|---|---|
| 0 | `u32` | magic `0x5849594C`（'LYIX'） |
| 4 | `u32` | `count` —— 这一片里有几个下标 |
| 8 | `u32` | `total` —— 一共有几个下标 |
| 12 | `u32` | `flags`，保留，这一版恒为 0 |
| 16 | `u64` | `sourceCloudId` —— 这些下标指向哪片云；前端只显示，不校验 |
| 24 | `i32[count]` | 下标 |

两份布局都让 `shape`（8 字节）与数值数组（4 字节）落在自然对齐上，前端可以直接开
`BigInt64Array` / `Float32Array` / `Int32Array` 视图，零拷贝。

共同的约定（与 C ABI 一字不差）：

- `offset` 缺省 0；`count` 缺省 0 表示「从 `offset` 取到末尾」。
- **`offset` 越界是成功 + 空切片**（`count = 0`、没有数据段），不是错误 ——
  翻页翻到最后一片是正常操作，不该逼出一个「这个错要不要弹提示」的判断。
- 张量**不抽稀**：抽稀过的图像不是同一张图，数据量只靠切片控制（ADR-0019）。
- 桥接层把 `count` clamp 到 **4 194 304**（16 MB 的 f32 / i32）。**`count = 0` 同样被
  clamp**，不是原样透传 —— 否则一个一亿元素的张量会一次性 400 MB 过 IPC。
  上限是「一次请求该多大」的产品判断，属于传输层；core 自己不设限。
- 端口上没有结果、或那个端口不是张量 / 下标集合时返回非 2xx + JSON 错误体。
  与点云同理：magic 对不上编辑器就当成「响应不是张量」，**不要往这两个端点里塞错误文本**。

**参考实现（`packages/editor/test-server/`）不覆盖这两个端点，返回 501。**

### `GET /lyflow/runs/:runId/images/:nodeId/:port?level=&row=&rows=`

`Content-Type: application/octet-stream`，载荷是 `lyflow_output_image` 的视图（ABI 按产品版本 主.次 系列兼容，[当前指南](../packs/std-image/README.md) §5；
编码在 `bridge/src/execution.rs` 的 `encode_image`）。**小端**，帧头 12 个 `u32`：

| 偏移 | 类型 | 含义 |
|---|---|---|
| 0 | `u32` | magic `0x4D49594C`（'LYIM'） |
| 4 | `u32` | `width` —— 这一级的宽 |
| 8 | `u32` | `height` —— 这一级的高（完整高度，不随行切片变） |
| 12 | `u32` | `channels` —— 1 / 3 / 4，顺序 RGB(A) |
| 16 | `u32` | `depth` —— 每通道字节数：1 = u8，2 = u16，4 = f32 |
| 20 | `u32` | `level` —— **实际给出的**级别（可能与请求的不同，见下） |
| 24 | `u32` | `fullWidth` —— 原图（level 0）的宽 |
| 28 | `u32` | `fullHeight` —— 原图的高 |
| 32 | `u32` | `rowOffset` —— 这一段从第几行开始 |
| 36 | `u32` | `rowCount` —— 这一段有几行 |
| 40 | `u32` | `rowBytes` —— 一行的字节数 = `width·channels·depth`（行紧排） |
| 44 | `u32` | 保留，恒为 0 |
| 48 | `u8[rowCount·rowBytes]` | 像素，行主序、通道交错；之后补齐到 4 字节 |

- `level` 缺省 0（原图）；`level = k` 是 2^k 倍**块均值**缩小（尺寸向上取整）。要得太大时给「长边 1 像素」那一级。
  缩小不是抽稀：隔行取样是另一张图（ADR-0019），块均值是离远了看同一张图。编辑器先要一级概览，放大到 1:1 再按可视行要 level 0。
- `row` 缺省 0，`rows` 缺省 0 表示到最后一行；**`row` 越界是成功 + 空切片**（`rowCount = 0`），与张量同一条约定。
- 桥接层按 **16 MB** 收行数：`rowCount` 可能比要的少，按帧头里的值接着要下一段。
- 48 字节帧头让 u16 / f32 像素落在自然对齐上，前端直接开 `Uint16Array` / `Float32Array`，零拷贝。
- `lyflow dump <graph> <node>:<port> out.lyim` 写出的文件就是这份载荷（level 0、全部行）。
- 不是图像 / 没有结果时非 2xx + JSON 错误体，同上。

**参考实现**用 `lyflow dump … .lyim` 取整张图再按行切，**只给 level 0**（帧头的 `level` 照实写 0）——
没有常驻结果仓，缩小那一步在桩里不做；调用方本来就必须按帧头里的 `level` 解释尺寸。
那个桩服务器每次请求起一次 `lyflow` CLI，没有常驻的结果仓；点云能work 是因为 CLI 的
`dump` 会写出 PCD 文件，而张量与下标没有对应的落盘格式。理由见
[ADR-0019](adr/0019-output-tensor-and-indices-over-abi.md) 的「代价」一节。
真正的业务服务常驻 core，按 ABI 直接实现，不受此限。

---

## 缓存与库算子

`GET /lyflow/cache`：

```json
{ "entries": 12, "bytes": 8388608, "budgetBytes": 268435456,
  "hits": 30, "misses": 4, "evictions": 0 }
```

`DELETE /lyflow/cache` 返回 `{}`。

`POST /lyflow/cache/evict`：请求体 `{ "doc": {…}, "graphPath": "…"|null, "nodeIds": ["b"], "downstream": true, "params"?: {…} }`，
返回 `{ "removed": 3, "skippedPinned": 0, "nodes": ["b", "c"] }`。按「图 + 节点」清缓存（`lyflow_cache_evict`）：
给的是节点，cacheKey 由 core 按这张图、这组图参数取值算（ADR-0007）；`downstream` 连同全部下游；
正被运行钉住的跳过；预览命名空间里的不动。图校验不过时返回 400 与第一条诊断。

`GET /lyflow/library`：`{ "dirs": [], "count": 0, "problems": [] }`。
`POST /lyflow/library/refresh`：`{ "status": {…}, "manifest": {…} }`（重扫之后连新 manifest 一起给）。
`POST /lyflow/library/save`：`{ "doc": {}, "subgraphId": "s1", "meta": { "id": "lib.foo" } }` → `LibraryStatus`。
`GET /lyflow/library/definition?op=lib.foo`：库定义（形状同 `doc.subgraphs.<id>`，去掉了 `id`），找不到回 `null`。桩服务器没有库目录，回 **501**。
不支持的后端返回 501。

## 导入

`POST /lyflow/import`：

```json
{ "kind": "StandardGap.yml", "text": "…", "baseDir": "configs/R1" }
```

成功返回一个 GraphDoc 对象；失败返回 400 + `{"error": "<诊断数组的 JSON>"}`。
可用的 `kind` 在 manifest 的 `importers` 段里。

## 工作区文件

`GET /lyflow/files/graph?path=a/b.lyflow.json`：

```json
{ "doc": { /* GraphDoc */ } }
```

`doc` 是读盘后过了结构校验的原图，不改写。需要迁移的旧节点由 `/lyflow/validate` 报
`kind: "migration"` 的 error 诊断，用户手动修改。备份（`GET /lyflow/files/backup`）同一形状。

`PUT /lyflow/files/graph?path=…`：请求体 `{ "doc": {…} }`，返回 `{}`。

备份三件套（`/lyflow/files/backup`）语义与 Tauri 侧一致：写在正文旁边的 `<file>~`，
`status` 返回 `{ exists, newer, backupModified, fileModified }`，时间戳是毫秒。
`newer: true` 表示上次多半是异常退出的，编辑器会问用户要不要恢复。

`PUT /lyflow/files/bytes?path=…`：请求体是**裸二进制**（`application/octet-stream`），
3D 视图导出 PNG 用它。

`GET /lyflow/files/cloud?path=…&graphPath=…&maxPoints=N`：读一个磁盘上的点云文件，不属于任何一次运行
（2D 拖框使用的模板底图）。载荷与 `clouds` 端点**同一布局**。`path` 是相对路径时按
`graphPath` 所在目录解析 —— 与图里 `path` 参数同一口径；图没保存（没给 `graphPath`）而 `path` 又是相对的，
返回 400。解析后不许逃出工作区（403）；文件不存在 404。编辑器不给这个端点时只画框、不画底图。

`GET /lyflow/snippets` → `{ "dirs": [...], "snippets": [...], "problems": [...] }`：用户目录里的片段
（库片段），每个 `*.lyflow-snippet.json` 原样放进 `snippets`（多一个 `source` 字段写明来自哪个文件）。
只查最低要求：是 JSON 对象、有 `id` / `label` / `nodes`；不合格的进 `problems`。扫哪些目录由服务端定，
在 `dirs` 里报出来。算子包随附的片段在 manifest 里，不走这里。

### 配方文件（param-recipe P3.2）

配方是图文件旁边 `<图名>.recipes/` 目录里的 `*.lyflow-recipe.json`（格式与目录约定见 [recipe.md](recipe.md)）。
下面五个只管读写与路径约束，**文本进、文本出**；格式、目录约定与失配判定走下一节的「配方规则」。

| 请求 | 回包 |
|---|---|
| `GET /lyflow/files/recipes?dir=a/车门.recipes` | `{ "exists": bool, "files": [{ "name": "A.lyflow-recipe.json", "modified": 毫秒 \| null }] }`。目录不存在不是错误（`exists: false`）；只列 `*.lyflow-recipe.json`、`index.json`、`autosave~.json` |
| `GET /lyflow/files/recipe?path=…` | `{ "text": "…文件原文…" }` |
| `PUT /lyflow/files/recipe?path=…`，体 `{ "text": "…" }` | `{}`。`text` 必须是一个 JSON 对象（400 否则）；父目录不在就建；先写临时文件再改名覆盖 |
| `DELETE /lyflow/files/recipe?path=…` | `{}`。文件不在不算错 |
| `POST /lyflow/files/recipe/rename`，体 `{ "from", "to" }` | `{}`。同一个配方目录里；目标已存在 409（只差大小写的改名除外） |

路径约束（与 Tauri 的五个命令一致，外加「只在工作区里」，违反一律 **403**）：

- `dir` 的最后一段以 `.recipes` 结尾；
- 读、写：配方目录里的 `*.lyflow-recipe.json`、`index.json`、`autosave~.json`，或工作区里任意位置的 `*.lyflow-recipe.json`（导入时读、导出时写）；
- 删、改名：只在配方目录里；改名只在 `*.lyflow-recipe.json` 之间、同一个目录里；
- 路径里不许有 `..`，解析后不许逃出工作区根。

### 配方规则

`POST /lyflow/recipes/rules`，体是一个请求，回包是对应的结果。规则只在 Rust 实现（`bridge/src/recipe.rs`），
参考实现把请求体原样写进临时文件、交给 `lyflow recipe-rules <请求.json>`，stdout 的那一行 JSON 就是回包；CLI 失败回 400。

| `op` | 请求的其它字段 | 回包 |
|---|---|---|
| `dir` | `graphPath` | 配方目录的路径（字符串），前缀与分隔符跟着 `graphPath` |
| `report` | `graph: {id, params}`，`recipes: [{values, graph}]` | 与 `recipes` 一一对应的 `[{ items: [{kind, param, message, fix, fixLabel}], blocking }]` |
| `parse` | `files: [{name, text}]`（`name` 是文件名去扩展名），`index?`（index.json 的文本） | `{ recipes: [{name, values, note?, graph, updatedAt} 或 {error}], index: {defaultName, order} \| null }` |
| `serialize` | `graph`，`recipes: [{name, values, note?, graph, updatedAt}]`，`index?: {defaultName, order}`，`now` | `{ recipes: [文件文本], index: 文本 \| null }` |

配方的 `graph` 是 `null`、`{id, specDigest}`（从文件读来的），或 `{id, spec}`（编辑器里改过的配方：`spec` 是改的那一刻的
顶层图参数，摘要由后端算）。

`GET /lyflow/recent` → `[{ "path": "…", "openedAt": 1730000000000 }]`；
`POST /lyflow/recent` 收 `{ "path": "…" }`，返回更新后的整张表。

---

### SceneSpec 渲染

`POST /lyflow/render`，体是一个 RenderRequest，回包 `{ "svg": "<svg…>" }`。渲染只在 Rust 实现，编辑器的结构化结果、
图像叠加和二维导出都经它取 SVG。参考实现把请求体经 stdin 交给 `lyflow render`，stdout 原样作为 `svg`；请求不合法时 CLI
以非 0 退出，回 400 带它的报错。

| `op` | 请求的其它字段 |
|---|---|
| `scene` | `scene`：一个 SceneSpec |
| `overlay` | `scene`，`width`、`height`：叠到这个像素尺寸的原图上 |
| `grid` | `scenes`：SceneSpec 数组，`options?`：`{columns?, width?, cellHeight?, title?, sharedBounds?}` |

---

## 事件流（WebSocket）

`ws(s)://<baseUrl>/lyflow/events`，服务端推**文本帧**，每帧一个 JSON 对象。

- **执行事件的帧体就是 ExecutionEvent 本身**，没有信封 ——
  schema 见 [`schema/execution-event.schema.json`](../schema/execution-event.schema.json)，
  `kind` 是 `run_started` / `plan_extended` / `node_state` / `node_progress` / `run_finished` / `log`。
- 另有两种**控制帧**，靠 `kind` 与执行事件区分开：

```json
{ "kind": "manifest_updated", "generation": 3,
  "operatorCount": 46, "manifest": { /* 整份 bundle */ } }
```

```json
{ "kind": "core_reload_failed", "generation": 2, "problems": ["…"] }
```

不支持热重载的后端一条都不发。

**顺序**：同一个 `runId` 的事件必须按 `seq` 递增、不跳号地推。
编辑器在 seq 不连续时会打一条 `console.warn` 并继续，但界面可能漏状态。

**鉴权**：token 走子协议，不进查询串（查询串会进访问日志和 Referer）。
客户端握手时带 `Sec-WebSocket-Protocol: lyflow.v1, lyflow-token.<token>`；
服务端校验第二项，并回 `Sec-WebSocket-Protocol: lyflow.v1`。校验不过回 401，不要升级。

**事件流不在 HTTP 端口上时**：`new HttpTransport(baseUrl, token, { eventsUrl })` 可以把这一条连接指到别处
（业务服务的 WebSocket 是独立端口）。REST 仍走 `baseUrl`，只有事件流改地址。

**子协议必须回**：浏览器的规矩是「请求了子协议而响应里没有」就直接判握手失败，
所以后端的 WebSocket 库必须回 `Sec-WebSocket-Protocol: lyflow.v1`。编辑器不提供不请求子协议的降级入口。

**重连**：`HttpTransport` 在连接断开后按 200/500/1000/2000/4000 ms 退避重连，
只要还有订阅者就一直重连。断线期间的事件**会丢** —— 后端不需要缓冲重放，
编辑器会在下一次运行时重新拿到完整的事件序列。

---

## 桩服务器与真实服务的差别

`packages/editor/test-server/` 每个请求起一次 `lyflow` CLI 进程，所以：

- **缓存统计恒为 0**：进程之间没有共享的结果仓。
- **取点云会重跑一遍图**：`lyflow dump` 自己跑一次再写 PCD，服务端把 ASCII PCD 转成上面的二进制布局。
  真实服务应该常驻 core（`core/include/lyflow/client.hpp`），直接把 `lyflow_output_cloud`
  的视图写进响应体。
- **取张量与取下标返回 501**：这两样没有像 PCD 那样的落盘格式，一个没有常驻结果仓的
  桩服务器拿不到它们（ADR-0019 的「代价」）。
- **`saveAsLibrary` 返回 501**。
- **`/lyflow/cache/evict` 恒为 `removed: 0`**：没有常驻结果仓，没东西可清；`nodes` 原样回给的 id。
- **`/lyflow/snippets` 扫的是工作区的 `snippets/` 与 `LYFLOW_SNIPPET_DIRS`**；Tauri 侧扫的是 app data 下的 `snippets/`。
- **不发热重载帧**。

这些都是桩的省略，不是契约的一部分。

## 持久运行快照（MCP 可视化）

`POST /lyflow/run` 可带 `capture`：

```json
{"capture":{"policy":"selected","outputs":[{"nodeId":"load","port":"cloud"}],"maxBytes":268435456}}
```

`policy` 支持 `all`（默认）、`selected`、`failures`、`metrics`；`selected` 必须给非空输出列表。`metrics` 不保存点云和图像载荷。保存策略影响可查看的输出，不改变算法的执行结果。

| 方法 | 路径 | 返回 |
| --- | --- | --- |
| GET | `/lyflow/runs/:runId/snapshot` | 等待当次执行及快照持久化完成后返回清单 |
| GET | `/lyflow/snapshots/:snapshotId` | 持久快照清单；无需原进程内存中的 run |
| GET | `/lyflow/snapshots/:snapshotId/clouds/:nodeId/:port?maxPoints=` | 已保存点云的 LYCP 二进制 |
| GET | `/lyflow/snapshots/:snapshotId/images/:nodeId/:port?row=&rows=` | 已保存图像的 LYIM 二进制（level 0） |

清单 `schemaVersion:1` 包含 `snapshotId`、`runId`、`status`、执行图 `graph`、`effectiveParams`、`engine`、`inputs`、`outputs`、`summary` 和 `capture`。输出项保留端口类型、数目及值，额外包含 `nodeId`，二进制输出使用清单内的相对 `file`；未保存的输出带 `missing` 原因。文件名不是客户端可随意读取的路径。

快照 ID 对应真实执行 ID。服务必须从当次结果句柄保存输出，不能重新跑 `dump` 或运行图冒充旧结果。客户端不能仅根据 `run_finished` 事件断定保存已结束，必须等待快照接口。MCP `run_graph` 仅在清单验证成功后报告 `snapshotStatus:ready`。

不存在（含已过期被清理）的快照返回 404，未捕获的输出返回 410，非法参数返回 400。兼容旧业务服务时，MCP 会分别报告执行结果与快照不可用，不声称具备持久结果。业务服务要启用新可视化工具，须实现这组端点。

参考实现的 `LYFLOW_WORK_DIR` 保存 `snapshots/`。单次载荷默认限额 256 MiB；总存储默认 10 GiB，可通过 `LYFLOW_SNAPSHOT_MAX_TOTAL_BYTES` 配置。总配额包含 `pending-*` 暂存目录的实际占用；不足时拒绝新快照，不自动替换已有快照。异常退出的暂存目录需在停止捕获后检查并手动清理，服务不会误删活跃捕获。默认永久保留，可设置 `LYFLOW_SNAPSHOT_RETENTION_DAYS`，参考实现把它作为 `--snapshot-retention-days` 交给 CLI，由 CLI 在下一次捕获前清理快照根下的过期快照；`lyflow mcp` 读到过了保留期、尚未清理的快照时按 410 报告。CLI `run --snapshot-dir` 和 `eval/sweep --snapshot-root` 使用同一捕获实现，批量结果行包含 `snapshotId`。
