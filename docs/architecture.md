# 架构

[文档首页](README.md) · [快速开始](getting-started.md) · [嵌入指南](embedding.md)

## 职责边界

划这条线的原则是：**谁掌握决策所需的信息，谁就做决策。**

| 层                                                        | 语言       | 负责                                                                                                       | 明确不负责                                                                         |
| --------------------------------------------------------- | ---------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| 编辑器包 `packages/editor`                                | TS / React | 图编辑、类型校验（UI 级）、参数表单、点云 3D / 图像预览、状态展示、本地撤销重做、快捷键、`--lyflow-*` 主题 | 执行调度、算子语义、结果计算、内存管理、**怎么和后端说话**、文件对话框、页面级样式 |
| 宿主壳 `app/`（Tauri）或 `examples/host-react/`（浏览器） | TS / React | 装配一个 `Transport`、文件对话框、窗口标题与菜单、页面级 CSS、验收窗口桥                                   | 图的任何语义                                                                       |
| 桥接                                                      | Rust       | IPC、序列化/反序列化、文件读写、DLL 生命周期、库扫描、配方解析与 CLI 图修改、事件推流                      | 算子计算、权威校验、执行调度                                                       |
| 核心                                                      | C++        | 算子注册表、拓扑调度、中间结果缓存与复用、并行、**权威校验**                                               | UI 状态、节点坐标、**任何具体算法**                                                |
| 算子包                                                    | C++        | 算子实现、对第三方库（PCL、领域库）的依赖                                                                  | 执行调度、类型表、缓存策略                                                         |

编辑器与「计算在哪儿」之间隔着 `Transport`（[ADR-0018](adr/0018-editor-as-package.md)）：
`TauriTransport` 走 `#[tauri::command]`，`HttpTransport` 走
[docs/http-transport.md](http-transport.md) 的 REST + WebSocket，
`StaticTransport` 只读一份 dump 出来的 manifest。三者的方法一一对应，
执行相关调用最终由按产品版本系列兼容的 C ABI 提供，文件与库目录等宿主能力由桥接层实现。ABI 使用产品版本字符串，客户端与引擎须属于同一 主.次 系列，补丁版本之间保持兼容，详见 [嵌入指南](embedding.md)。

核心编译成一个只导出 C ABI 的 DLL，桥接层在运行时加载它（[ADR-0004](adr/0004-core-as-dll.md)）。
DLL 与宿主在同一进程内执行，C ABI 是语言与生命周期边界，也是热重载的接缝；原生崩溃会影响宿主进程。需要进程隔离时，由宿主另起 CLI 或后端服务。

算子包在**构建期**编进同一个 DLL，没有第四个进程也没有插件 ABI
（[ADR-0013](adr/0013-op-packs-static.md)）。包分两类，机制相同：引擎仓内的
`packs/*` 与 `LYFLOW_OP_PACKS` 指到的外部目录。`gen.synthetic` 由 `std-pointcloud` 提供。core 保留 `util.reroute`（编辑器语义）与 `flow.fallback` / `flow.select`
（调度原语，[ADR-0016](adr/0016-error-as-value-and-lazy-ports.md)），零第三方依赖
（[ADR-0014](adr/0014-std-as-pack-core-zero-dep.md)）。

引擎仓内的包（[ADR-0015](adr/0015-algorithms-live-in-lyflow-packs.md)）：

| 包                     | 算子                                                                                                  | 默认                                 |
| ---------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `packs/std-pointcloud` | 点云处理与 2D 量测（拟合、ICP、盒裁剪）                                                               | 开                                   |
| `packs/std-ml`         | `ml.onnx_run`                                                                                         | 开                                   |
| `packs/std-image`      | 图像域（OpenCV，边界同 ADR-0005）：读写、基础处理、分割、找圆、区域统计、图像 ↔ 张量、深度图 ↔ 点云 | 开                                   |
| `solutions/glue`           | 涂胶检测：胶路、胶宽、断胶、边距与判定                                                                | 关，`LYFLOW_PACKS=solution-glue` 打开         |
| `solutions/gap`        | `gap.*`（间隙/段差测量）                                                                              | 关，`LYFLOW_PACKS=solution-gap` 打开 |
| `solutions/dts`        | `dts.*`（车门胶条面差）                                                                               | 关，`LYFLOW_PACKS=solution-dts` 打开 |

**算法住在包里，通用的那部分住在标准包里。** 标准包导出 `lyflow_std_algo`，
领域包调它而不是再抄一份拟合 —— 「加一个领域」因此不会把同一个 RANSAC 复制第二遍。

两点值得强调：

开发默认组合与发布组合不同：Windows x64 运行库固定包含标准包、`solution-glue`、`solution-gap` 和 `solution-dts`，以 [发布配置](https://github.com/STL-TECHNOLOGY/lyflow-engine/blob/main/packaging/release.json) 和 [发包契约](deployment/packaging.md) 为准。

**执行调度必须在 C++。** 调度需要知道数据有多大、中间结果能不能复用、内存占用和哪几步能并行。
这些信息只有 C++ 侧有。前端 JS 拿不到，也不该假装拿得到。

**前端的类型校验是"体验"，不是"正确性"。** `isValidConnection` 阻止明显错误的连线是为了手感，
但 C++ 侧在执行前必须独立完整校验一遍。前端可以被绕过（手改文件、旧版本客户端、脚本生成的图），
C++ 不能信任传进来的 GraphDoc。

## 三条数据流

```
                                 ① OperatorManifest[]
   C++ 注册表 ──────► Rust ──────────────────────────► 前端
   (启动 / 热重载)                                    节点面板 + 参数表单 + 类型表

                                 ② GraphDoc
   前端 ─────────────────────────► Rust ──────────────► C++
   (保存 / 运行)                   校验+落盘            权威校验 → 编译 → 执行

                                 ③ ExecutionEvent (流)
   C++ ──────────────────────────► Rust ──────────────► 前端
   (每个节点状态变化 + 收尾 summary) 转发                节点高亮 / 进度 / 错误 / 成败判定
```

### ① OperatorManifest — 算子描述下行

前端启动时拉一次全量算子描述。这决定了节点搜索面板里有什么、每个节点长什么样、
参数面板渲染成什么控件。格式见 [operator-manifest.md](operator-manifest.md)。

关键性质：**前端不硬编码任何算子。** 加一个新算子的完整流程是「在引擎里注册 → 发布 SDK → 公共工具恢复 SDK 并重启」，
前端代码零改动。

### ② GraphDoc — 图上行

用户编辑的结果。只包含拓扑、参数值和 UI 布局，不含任何运行时状态。
格式见 [graph-doc.md](graph-doc.md)。

C++ 收到后的处理顺序：

1. **校验** — 算子存在？版本兼容？端口类型匹配？必填参数齐全？参数在合法范围内？有环？
2. **编译** — GraphDoc → 内部执行计划（拓扑序、缓存键）
3. **执行** — 按计划跑，边跑边发事件

### ③ ExecutionEvent — 状态上行

一个流式通道，C++ 每次节点状态变化就推一条。前端据此更新节点高亮。

```
NodeState: idle → pending → running → (done | error | cancelled | skipped)
```

- `skipped` 表示命中缓存，没有真正重算。这个状态要单独显示，否则用户会以为没跑。
- `stats.outputsAvailable` 说的是「这个节点的输出此刻取得到」：`done` 与命中缓存、
  被静音、由宿主注入的 `skipped` 都是 `true`，只有 `skipped` + `reason=not_demanded` 是 `false`。
  **消费方要认它，不要认 `state == "done"`** —— 缓存命中时状态是 `skipped` 而输出照样在，
  业务侧只 harvest `done` 的话会在第二次运行时「几何突然消失」。
- `error` 必须带结构化信息：`{ phase, code, message, paramPath?, portName? }`。
  `paramPath` 让前端能直接把红框标到具体那个参数输入框上。
- 一个节点可能同时有**多条**诊断，所以事件里给的是 `errors[]`，`error` 是 `errors[0]`
  的快捷方式。校验一次返回全部而不是第一条：前端一次标出所有红框，
  用户不用「改一个 → 重跑 → 又一个」地挤牙膏，而事后要改成全量得动三层。
- 因上游失败而没跑的节点是 `cancelled` + `errors[0].code = upstream_failed`，
  **不是** `skipped`。`skipped` 严格留给缓存命中 —— 两者混用的话，
  用户永远分不清「没跑」和「不用跑」。
- 最后一条 `run_finished` 带一个 `summary` 对象（[ADR-0022](adr/0022-run-summary-as-core-output.md)）。
  **成败判定读它，不要自己从 `node_state` 重建** —— 这条流是给「一步步看着跑」用的，
  重建一次收尾结论要同时处理缓存命中、惰性未 demand、被 acceptsError 接住的失败，
  业务侧做错过两次。

## 运行模式

| 模式         | 触发       | 行为                                    |
| ------------ | ---------- | --------------------------------------- |
| Run          | 用户点运行 | 跑整图到所有终端节点                    |
| Run to node  | 右键节点   | 只跑该节点的上游闭包                    |
| Live preview | 参数拖动中 | 降采样 / 限时预览，可被后续输入抢占取消 |

三种模式收尾时都产出同一个 **run summary**（[ADR-0022](adr/0022-run-summary-as-core-output.md)）：
执行器在发 `run_finished` 之前把它登记进结果仓，事件里带一份，
`lyflow_run_summary(runId)` 取到的是同一份。形状是

```jsonc
{ "runId": …, "status": "ok|degraded|failed", "durationMs": …,
  "nodes":   { "<节点>": { "state": …, "code"?, "reason"?, "durationMs"?, "cached"?, "outputsAvailable" } },
  "outputs": { "<名字>": { "state": "value|inactive|failed", "node", "port",
                           "from"?, "code"?, "root"?, "rootCode"?, … } },
  "decisions": { "<节点>": { "choice": "a|b", "reason", "port", "type": "FallbackChoice" } },
  "contractViolations": [ { "node", "port", "expected", "actual" } ] }
```

三件事值得单独记住：

- `status` 与 `run_finished.status` **不是一回事**。带 fallback 的图里，模型路径失败、
  模板路径接住、结果量出来了 —— `run_finished` 是 `ok`（失败被 `acceptsError` 端口吃掉了），
  而 summary 是 `degraded`。宿主想知道「这一轮能不能信」读 summary。
- `outputs` 每一维三态。`inactive`（这一维本来就没有，比如它挂在没被 demand 的惰性分支上）
  与 `failed`（本该有、崩了）是两件事；`lyflow_run_outputs` 的 `missing: true` 把它们混成了一个，
  业务侧据此误判过。
- `decisions` 收全图**每一个** `FallbackChoice`，按 Record 的 `type` 收而不是按算子 id。
  十一个 fallback 的图不必再逐个去翻 `gap.result_bundle` 接了哪一个。
- `failed` 的输出给两个入口：`from` 是最近的出错节点，`root` 是沿失败链继续往上追到的、
  拓扑序最早的那个。带 fallback 的图里 `from` 常常就是 fallback 自己，根因在两跳外。
- `contractViolations` 是端口契约（[ADR-0024](adr/0024-port-contracts-four-kinds.md)）的违反，
  带「期望 vs 实际」这一对 —— 节点的 `Status` 只留得下一句话。

CLI：`lyflow run --summary` 在 JSON Lines 末尾多一行 `{"kind":"run_summary", …}`；
`lyflow eval` 的每行 `eval_row` **默认不带**，`--summary` 打开（体积是逐行的）。

## 缓存与复用

缓存键由 C++ 计算，形式上是节点的「上游内容哈希」：

```
cacheKey(node) = hash(op.id, op.version, params, [cacheKey(upstream_i) for i in inputs])
```

前端不参与缓存决策，但需要理解一件事：**改一个上游节点的参数，会让它所有下游失效。**
编辑器显示过时状态与重算计划；是否可复用、哪些节点需要执行仍由 core 决定。Python 节点首版不参与结果缓存，详见[Python 节点](python-nodes.md)。

中间结果本身也留在 C++（[ADR-0006](adr/0006-result-store-binary-ipc.md)）：
结果仓按 cacheKey 内容寻址，`runId → (nodeId, port) → cacheKey` 只是索引。
前端要看点云时按需拉一份**二进制**载荷 —— 一百万点的 JSON 是 30MB 文本加一次
全量解析，那条路走不通。
