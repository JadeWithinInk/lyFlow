# bridge —— Rust 桥接层

Tauri 桌面壳。职责：IPC、序列化、文件读写、进程生命周期、事件推流、崩溃隔离。

**不理解算子语义，不改写图结构。** 见 [docs/architecture.md](../docs/architecture.md)。

## 模块

| 模块                                | feature   | 说明                                                                                                                                                                    |
| ----------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core_ffi.rs`                       | —         | C ABI 边界：加载 DLL、调用、把 C 的堆内存拷成 Rust 的（ADR-0004/0009）。                                                                                                |
| `graph.rs`                          | —         | GraphDoc 的 Rust 表示与结构校验（三层校验的中间那层）。                                                                                                                 |
| `cli.rs` / `eval.rs` / `perturb.rs` | —         | headless CLI（ADR-0012/0020）。一行 Tauri 都不碰。                                                                                                                      |
| `scene/`                            | —         | SceneSpec 渲染成 SVG（编辑器导图与 MCP 出图共用）；`scene/raster.rs` 用 resvg 出 PNG，只在 `mcp` 下编译。 |
| `agent/`                            | `mcp`     | MCP 工具层与 `lyflow mcp` 的 stdio 服务（[docs/mcp.md](../docs/mcp.md)、ADR-0033），不依赖 Tauri。 |
| `commands.rs`                       | `host`    | 34 条 `#[tauri::command]`。每条都对 `R: tauri::Runtime` 泛型 —— 外部宿主与测试里的 `MockRuntime` 都不是 `Wry`。                                                         |
| `execution.rs`                      | `host`    | `RunManager`：运行的生命周期、事件推流、二进制编码。                                                                                                                    |
| `watcher.rs`                        | `host`    | 开发期热重载与库目录监视（ADR-0009/0010）。                                                                                                                             |
| `host.rs`                           | `host`    | `attach()` / `lyflow_handler!` / `SceneProvider` / `resolve_path` —— 外部 Rust 宿主复用上面三个模块的入口（[docs/embedding.md](../docs/embedding.md#rusttauri-宿主)）。 |
| `lib.rs::run()`                     | `desktop` | LyFlow 自己的桌面壳。只比宿主多一个窗口、一个 dialog 插件和 `generate_context!`，其余走同一份 `host::attach`。                                                          |

`desktop = ["host", "mcp", …]`，所以 `--no-default-features --features host` 编出来的 lib
有完整 IPC 层，却不依赖 `tauri-build` 与 dialog 插件。

## 加载原生 SDK

按[快速开始](../docs/getting-started.md)用 `pnpm sdk:restore` 恢复与工具配套的 SDK（默认 `build/native-sdk`，`LYFLOW_NATIVE_SDK` 可指向其他 SDK 的绝对路径）。Cargo 从 SDK 的 `bin/` 暂存运行库 DLL 及 Python worker，并按 SDK 的 `examples/gallery.json` 把编辑器示例面板用的图和数据暂存到可执行文件旁的 `flow-examples/`。CLI、桌面和集成测试从各自可执行文件所在目录加载 DLL。桌面打包从 仓库根的 `target/bundle-core/` 取得同一份资源，UTF-8 程序清单取自 SDK 的 `examples/lyflow-utf8.manifest`。

### Windows 程序清单与窗口配置

- **清单别走 tauri_build 的 `app_manifest`**，用 `new_without_app_manifest()` 关掉它，
  由 link.exe 的 `/MANIFESTINPUT` 贴。那条路把清单内联进 .rc 交给 rc.exe，按系统
  ANSI 代码页转码：ACP=936 的机器上中文注释变成 GBK、声明却是 UTF-8，exe 报
  os error 14001（并行配置不正确）起不来；ACP=65001 的机器上看不出来。关掉以后
  Tauri 原来的 Common-Controls v6 依赖也没了，所以 `lyflow-app.manifest` 里要自带，
  否则文件对话框会掉回旧样式，而且不报错。
- **CLI 和测试 exe 同样要 UTF-8 清单。** 只有 exe 的清单决定进程 ACP，没有它
  PCL 在 936 的机器上打不开中文路径。`rustc-link-arg-tests` 只管 `tests/` 下的集成
  测试，所以用的是覆盖所有链接目标的 `rustc-link-arg`。
- **窗口必须 `"dragDropEnabled": false`**（`tauri.conf.json`）。缺省是开的：Tauri 在 Windows 上给窗口
  注册自己的拖放目标，WebView2 里的 HTML5 拖放整个被吞掉 —— 算子面板拖不进画布，也不报错。e2e 的拖入用的是
  合成的 DragEvent，看不见这一层；`measure-build.mjs` 里有一条断言盯着这个配置。app 自己不收系统文件拖放，关掉没有代价。

## 暴露给前端的 command

| command                                                             | 方向         | 说明                                                                                                                                                 |
| ------------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_manifest`                                                      | C++ → 前端   | 全量算子描述。按**代数**缓存解析结果，热重载后自动作废。                                                                                             |
| `get_core_info`                                                     | C++ → 前端   | core 版本、算子/类型数量、热重载代数，给状态栏用。                                                                                                   |
| `save_graph`                                                        | 前端 → 磁盘  | 结构校验后写盘，pretty JSON。                                                                                                                        |
| `load_graph`                                                        | 磁盘 → 前端  | 读盘 + 结构校验，原样返回 `{ doc }`，不改写旧节点。                                                                                                |
| `validate_graph`                                                    | 前端 → C++   | 权威校验，返回**全部**诊断（D5）。                                                                                                                   |
| `plan_graph`                                                        | 前端 → C++   | 编译但不执行，报每节点的 cacheKey 与是否已缓存（ADR-0007）。                                                                                         |
| `clear_cache` / `cache_stats`                                       | 前端 → C++   | 结果仓的清空与统计，给菜单和状态栏用。`clear_cache` 是**进程级**的，别的 run 的结果也会没；只想让一次运行不吃缓存用 `no_reuse`（CLI `--no-cache`）。 |
| `run_graph`                                                         | 前端 → C++   | 启动一次运行，立刻返回 runId。带 `sceneId` 时先问宿主的 `SceneProvider` 要注入的点云（ADR-0017）。                                                   |
| `cancel_run`                                                        | 前端 → C++   | 协作式取消。id 对不上就无操作。                                                                                                                      |
| `get_output_info`                                                   | C++ → 前端   | 某节点全部输出的 type/elementCount。                                                                                                                 |
| `get_output_cloud`                                                  | C++ → 前端   | **二进制**点云（见下）。                                                                                                                             |
| `get_recent_files` / `push_recent_file`                             | 磁盘 ↔ 前端 | 最近文件，存在 Tauri 的 app data 里，最多 10 条。                                                                                                    |
| `write_backup` / `backup_status` / `read_backup` / `discard_backup` | 磁盘 ↔ 前端 | `<file>~` 自动备份与崩溃恢复。                                                                                                                       |
| `write_file_bytes`                                                  | 前端 → 磁盘  | 写一段二进制到用户选的路径。3D 视图导出 PNG 走它。                                                                                                   |
| `get_library_status` / `refresh_library`                            | C++ ↔ 前端  | 库算子目录的状态与重扫（ADR-0010）。                                                                                                                 |
| `save_as_library`                                                   | 前端 → 磁盘  | 把 doc 里的一个子图写成 `<id>.lyflow-op.json` 并重扫；引擎没采用就撤回并报错。                                                                       |

`run_graph` 多了 `mode` / `previewMaxPoints` / `previewBudgetMs`
（[ADR-0011](../docs/adr/0011-preview-as-decimated-run.md)）。`mode: "preview"` 时
源算子的输出先抽稀，结果进独立的缓存命名空间。
还有 `isolate: string[] | null`（C ABI v11，[docs/当前指南](../docs/interaction-checklist.md)）：
只重算这几个节点，上游只取缓存，缺结果时 core 在开跑前以 `upstream_not_ready` 整次失败。
以及 `force: string[] | null`（修订一 V1）：这些节点跳过缓存强制重算。两者都经 `RunManager::start` 的
`StartOptions` 原样交给 `RunSpec::isolate` / `RunSpec::force`，抢占规则不变。

三条事件流：`execution-event`（符合
[`schema/execution-event.schema.json`](../schema/execution-event.schema.json)）、
`manifest-updated` 与 `core-reload-failed`（热重载，见下）。

`load_graph` 保留读入的图。执行前按已加载引擎的契约校验，见[图文档](../docs/graph-doc.md)。

## 运行库更新

公共桌面加载可执行文件旁的 SDK 运行库。升级 SDK 后重新构建并重启桌面，库目录监视仍负责发现用户添加的库算子。

### 运行的生命周期（`execution.rs`）

D3：同一时刻一个活跃 run，**新 run 抢占旧 run**。抢占**不阻塞**（[ADR-0027](../docs/adr/0027-non-blocking-preemption.md)）：
`run_graph` 是同步命令、在 Tauri 主线程上执行，以前它在里面 join 被抢占的 run ——
旧 run 卡在一个停不下来的算子里（全仓只有两个算子可取消），整个窗口就跟着卡，实测 7.5 s、被 Windows 判「未响应」。
现在的状态机（`active` / `draining` / `pending` / `finished`）：

- 有 run 在算时再来一个：取消它、挪进 `draining`，新请求进 `pending`，`run_graph` 立即返回新 runId；
- `draining` 退出之前再来的请求顶掉 `pending` —— 只留最新一个，**同一时刻最多一个 run 在算**；
- 每个 run 的收尾线程 join 完看自己是谁：`active` 进 `finished`，`draining` 清掉后启动 `pending`；
  `pending` 已经作废、没有新的顶上来时，`draining` 也进 `finished` —— 编辑器的节点表还是它的结果；
- `cancel` 命中排队中的请求时直接作废，补发一条 `run_finished(cancelled)`（seq 0）—— 前端拿到 runId 就进了「运行中」，等的就是它；
  被新请求顶掉的不补发（前端只认最后发起的那次）。排队的请求启动失败（只在内存不足时）补发 `run_finished(error)`；
- **维护窗口**（`pause`，重扫库目录与热重载）：在算的与排干中的取消掉，交给返回的 `Paused` 去等（`drain`，不在主线程上）；
  窗口里来的请求只排队、只留最新一个，`Paused` 放掉时才开跑。同一时刻只有一个窗口。`KeepResults`（重扫）把被停掉的那一次留作
  上一次完成的，`ReleaseAll`（热重载）连上一次完成的一起放掉。`load_cloud_file` 读点云文件也要跑一次图，不进这个状态机，
  用 `aux_run` 登记：`drain` 等它读完（不取消），窗口里来的读取在线程池上等到窗口结束。

前端拿到新 runId 时，被抢占的那个可能还没发出它的 `run_finished(cancelled)`：前端按 runId 分流事件，
只在等 `run_graph` 回复时暂存对不上的，其余时候直接丢弃，晚到的无害。取数则按执行 store 的 `resultRunId`（节点表反映的那一次）：
带 targets 的运行等它的 `run_started` 才换 —— 排队时 core 里还没有它的任何结果。

内存上界也在这里：最多同时持有**两份** run 的结果（在算的 —— `active` 或 `draining` —— 加上一次完成的，
用户可能正在 3D 视图里看它）。被抢占的那个退出后，有排队的接着开跑就被 drop（没有的话它留作上一次完成的那份），
`lyflow_run_free` 顺手把它在结果仓里的东西全删掉。

`RunHandle` 的 `Drop` 严格按 cancel → join → free 的顺序走，
最后才释放回调的 `user` 指针 —— C ABI 保证 join 返回后不再回调，
提前释放就是 use-after-free。

### 二进制点云

[ADR-0006](../docs/adr/0006-result-store-binary-ipc.md)。布局（小端）：

```
u32 magic 'LYPC' | u32 pointCount | u32 totalPoints | u32 flags
f32 bounds[6] | f32 xyz[3n] | [f32 intensity[n]] | [f32 normals[3n]] | [u8 rgb[3n]，补齐到 4 字节]
```

可选通道按 `flags` 的位序依次排在坐标后面：bit0 = intensity，bit1 = normals，bit2 = rgb（v12）。
前端按同样的顺序算偏移，所以加通道只要在两端各加一个位。rgb 是字节、放在最后并补齐 ——
老解码器不看第 3 位也不看尾部，新的 float 通道也不会被它挤到不对齐的偏移上。

一百万点走 JSON 是 30MB 文本加一次全量解析；走这条是 12MB 字节加一次
`new Float32Array(buffer, offset, len)`。magic 不是装饰：IPC 上游出错时返回的
可能是一段错误文本，没有它前端会把那段文本当坐标画出来。

### 二进制张量与下标（v8）

[ADR-0019](../docs/adr/0019-output-tensor-and-indices-over-abi.md)。布局（小端），
逐字节的表在 [docs/http-transport.md](../docs/http-transport.md)：

```
u32 magic 'LYTN' | u32 rank | u32 flags | u32 count
u64 offset | u64 total | i64 shape[rank] | f32 data[count]

u32 magic 'LYIX' | u32 count | u32 total | u32 flags
u64 sourceCloudId | i32 values[count]
```

`shape` 永远是**完整**形状，不随 `offset/count` 变 —— 前端要靠它算下一片在哪。
两处的头长度（32 与 24）都让数组落在自然对齐上，前端直接开
`BigInt64Array` / `Float32Array` / `Int32Array` 视图。

切片是这两条路控制数据量的唯一手段：张量不抽稀（抽稀过的图像是**另一张图**）。
`count` 在 command 里被 clamp 到 4 194 304（16 MB），**`count = 0`（取到末尾）同样被
clamp**，否则一个一亿元素的张量会一次性 400 MB 过 IPC。上限是「一次 IPC 该多大」
的产品判断，属于桥接层，core 自己不设限。

## 两个 bin

| bin          | 说明                                                                                    |
| ------------ | --------------------------------------------------------------------------------------- |
| `lyflow-app` | Tauri 桌面壳，需要 `desktop` feature（默认开）。`tauri.conf.json` 的 `mainBinaryName`。 |
| `lyflow`     | headless CLI，**不依赖 Tauri**（[ADR-0012](../docs/adr/0012-headless-cli.md)）。        |

`cargo build --bin lyflow --no-default-features` 是这条边界唯一靠得住的证据，
它进了 `pnpm check`。实现在 `src/cli.rs`（lib 里）而不是 bin 里，
这样每个子命令的退出码与输出形状都能被 `cargo test` 覆盖。

包名那个 bin 名（`lyflow`）让给了 CLI，所以桌面壳改叫 `lyflow-app`。连带的两处：

- `default-run = "lyflow-app"` —— `tauri dev` 跑的是不带 `--bin` 的 `cargo run`，
  两个 bin 会让它报「could not determine which binary to run」。
- **cargo 包名也改成了 `lyflow-app`** —— `tauri build` 按**包名**去找刚编出来的 exe，
  再改名成 `mainBinaryName`。包名叫 `lyflow` 的话，它会把 CLI 改名盖到桌面壳头上，
  而且只在打包路径上暴露（`pnpm e2e` 走 `cargo run`，永远碰不到）。

## 顶层图参数（`--param`）

`run` / `validate` / `plan` / `params` / `eval` / `patch` 都认 `--param <名字>=<json>`，
给图顶层 `params` 里声明的参数取值（[graph-doc.md](../docs/graph-doc.md)「顶层图参数」）。
值先按 JSON 解析，解析不了当字符串，与 `--set` 同一条规则；与 C ABI 的 `params_json` 结果一致。

```bash
lyflow run g.lyflow.json --param gapOffset=0.12 --param modelPath=D:/models/v12s0.onnx --summary
```

- 图没声明的名字 → `unknown_param`，退出码 4。
- `--set` 命中被顶层参数绑定的节点参数 → 报错，退出码 4，提示改用 `--param`。
- `lyflow params` 里这类参数的 `source` 是 `graph`，另带 `graphParam: "<名字>"`。
- `eval` 另有 `--param <node>.<param>=<start>:<end>:<steps>` 扫描轴：按 `=` 左边**是否含 `.`**
  区分，含 `.` 是扫描轴，不含是顶层参数。

## 配方（`--recipe` 与 `lyflow recipes`，param-recipe P4）

配方是顶层图参数的一组取值，存在图旁的 `<图名>.recipes/<名字>.lyflow-recipe.json`（格式与四类失配见
[docs/recipe.md](../docs/recipe.md)）。实现只有 `src/recipe.rs` 一份：读写文件、目录约定、specDigest、四类失配与修复建议。
编辑器经 `recipe_rules` 命令（HTTP 宿主经 `lyflow recipe-rules`）调它；`cargo test recipe` 对着 `schema/fixtures/recipes/`
断言（摘要逐字节、每一条的类别 / 参数 / 建议 / 文案）。摘要的规范形里数按 ECMAScript 的格式写（`canonical_number`），
SHA-256 用 `sha2`。

```bash
lyflow run      g.lyflow.json --recipe g.recipes/车型A.lyflow-recipe.json --param cutMax=2 --summary
lyflow validate g.lyflow.json --recipe g.recipes/坏.lyflow-recipe.json        # 失配 → 退出码 4，stderr 逐条列出
lyflow recipes  g.lyflow.json --json                                          # 列目录：值个数、失配、默认配方
```

- `run` / `validate` / `plan` / `params` / `eval` / `patch` 都认（`dump` / `sweep` / `perturb` 经同一个 `load_graph`，也认；
  `migrate` 拒绝）。叠加顺序：基础 → `--recipe` → `--param`；配方的值与 `--param` 一样写成图参数的 `default` 再交给 core。
- `eval`：配方作用于所有样本；`--params` 的参数组里不含 `.` 的键写图参数，夹在配方与 `--param` 之间。
- `patch --recipe`：把配方的值写回基础（落盘），动作顺序 remove → add → rewire → connect → set → recipe → param。
- 失配 ①–③：`recipe_mismatch:`，退出码 4，一个节点都不跑、什么都不写；④ 只在 stderr 提示。读不出配方是 `bad_recipe:`（4）。
- `lyflow recipes`：只读，不需要 core；给 `--recipe` 时每行带合成好的 `params`（给宿主用）。

## 批量评估（`lyflow eval`）

`src/eval.rs`。一条命令把「一组样本 × 一组参数 → 任意标量指标 → 内建统计」跑完，
不用再写解析器、批跑器和统计脚本（[ADR-0020](../docs/adr/0020-eval-and-perturb-as-cli.md)）。

```
lyflow eval <graph> <样本集>
                    [--params <paramsets.json>] [--param <node>.<param>=<start>:<end>:<steps>]...
                    [--param <名字>=<json>]...
                    --metric <path> [--metric <path>]...
                    [--holdout <tag>=<value>] [--group-by <tag>]
                    [--csv <out.csv>] [--base-dir <dir>] [--parallel <n>] [--jobs <n>] [--no-cache] [--set ...]

<样本集> 三选一（perturb 共用同一组）：
    --samples <samples.jsonl>
    --samples-glob <pat> --bind <node>.<param>
    --samples-dir <root> --bind-pair <node>.<pA>,<node>.<pB> --pattern <globA>,<globB>
                  [--sample-subdir <name>] [--sort-by name|mtime] [--split-half <tagKey>]
另有 [--samples-jsonl-out <path>]：把生成的样本集写出来，可核对可复用
```

```bash
# 51 帧同一张图，指标是图级命名输出 gap，后半段留出
lyflow eval 4.lyflow.json --samples kun10-p4.jsonl --metric outputs.gap --holdout half=b

# 扫两个 distThresh，顺便看看 bundle 里的点数
lyflow eval 4.lyflow.json --samples kun10-p4.jsonl \
  --param n_fit_l.distThresh=0.2:0.8:4 --param n_fit_r.distThresh=0.2:0.8:4 \
  --metric outputs.gap --metric outputs.bundle.point_counts.input_primary --csv p4.csv

# glob 一步生成样本：每个文件一个样本，绝对路径写进 --bind 指的参数
lyflow eval load.lyflow.json --samples-glob "clouds/*.pcd" --bind r.path \
  --metric nodes.r.elementCount

# 目录模式：一帧一个目录，两个 glob 配成双相机一帧，按时间前后各半打 tag
lyflow eval 4.lyflow.json --samples-dir kun10/sensor --sample-subdir 4 \
  --bind-pair n_load.primaryFile,n_load.secondaryFile \
  --pattern "*Master*.pcd,*Slave*.pcd" --split-half half \
  --set n_load.source=files --metric outputs.gap --holdout half=b
```

- **指标是值路径**：`outputs.<名字>[.a.b]`、`nodes.<节点>.<端口>[.a.b]`、
  `nodes.<节点>.durationMs|elementCount|byteSize`、`run.durationMs`。
  Measurement 自动拆包（`outputs.gap` 直接是个数），Record 的 `data` 一层透明，bool 按 0/1。
  拼错是 `EXIT_USAGE`，stderr 会把这张图上所有可用的标量路径列出来 —— 第一次总会拼错。
- **样本**每行 `{ id, set: { "<node>.<param>": <json> }, tags? }`。`scene` 字段留给将来的注入，
  这一版遇到就报用法错。覆盖顺序：全局 `--set` → 参数组 → 样本的 `set`。
- **目录模式**（`--samples-dir`）：`<root>` 下每个直接子目录是一帧，样本 id 取帧目录名；
  `--sample-subdir` 再往下一层。每个 glob 在一帧里要**恰好匹配到一个**文件，
  0 个或多个是 `EXIT_USAGE` 并报出是哪一帧。`--sort-by name`（默认）先读帧目录名里的
  `dd-MM-yyyy-HH-mm-ss` 时间戳，有一帧读不出就整体退回字典序并在 stderr 说一句；
  `--split-half` 排序后前一半 `a`、后一半 `b`（奇数时前半多一个），配 `--holdout <key>=b`。
- stdout 每行一个 `eval_row`，末尾每个（参数组 × 指标）一行 `eval_summary`
  （`n / ok / failCodes / mean / std / min / max / p2p`；`std` 是样本标准差，`n<2` 给 `null`）。
- 样本之间默认**一次接一次**；`--jobs <n>`（eval / sweep / perturb）同时跑 n 次，行仍按原顺序交出、
  除 `durationMs` 外逐行相同，停也停在同一行（某一行被 Ctrl+C 取消、某次运行内部出错）。
  参数组在外层，同时在跑的几次多半是同一组参数的不同样本。内存大约是 n 倍；
  core 的线程预算按整个进程在算的节点数分，几次加起来不超订。
  4 核 8 线程的笔记本上：全是单线程算子的图约 1.8×，统计离群点这种自己就吃满核的图 1.3–1.5×。
  `--parallel` 是传给 core 的节点并行度（一次运行里），与 `run` 同义。缓存默认开。
- **进度行**：stdout 重定向到文件、stderr 还在终端上时（`lyflow eval … > rows.jsonl`），stderr 上原地刷新一行
  `[k/总数] 样本 · 参数组 · 状态 · 耗时 · 还要约 …`，收场时清掉（`eval::Progress`）。`lyflow run` 同样有一行：
  `[k/总数] 节点 · 正在算 … · 已过 …`（`cli::RunProgress`，靠 `RunRequest::on_event` 在 core 的线程上收事件）。`\r` 加补空格、
  按控制台宽度截断，不靠 ANSI 转义；管道、MCP、`run_cli` 的测试里一个字节都不多（开关只在 `cli::main` 里设）。
- `sweep` 现在是这套引擎上的一层壳，只负责轴展开与 `sweep_row` 的老形状；
  它的 `--metric nodeId:port.field` 老写法两个子命令都还认。

## 改图结构（`lyflow patch`）

`src/patch.rs`。四个动作、顺序定死、幂等、每步之后过形状校验，最后过 core 的 `validate`，
任一步不过就整体不写（[ADR-0023](../docs/adr/0023-patch-as-idempotent-structural-edit.md)）。

```
lyflow patch <graph> [--remove-node <id|glob>]... [--add-node <json>]... [--rewire <from>=<to>]...
                     [--set <node>.<param>=<json>]... [--param <名字>=<json>]...
                     [--dry-run] [-o <out>] [--json] [--base-dir <dir>]
```

```bash
# 先看差异：输出与 lyflow diff 逐字相同
lyflow patch 4.lyflow.json --remove-node 'b_*' --rewire n_fb_line:out=n_fit_base:line --dry-run

# 真写一份到别的路径，回执走 --json
lyflow patch 4.lyflow.json --rewire n_fb_line:out=n_fit_base:line -o short.lyflow.json --json
```

- **顺序是 remove → add → rewire → connect → set → recipe → param**，与命令行上的先后无关 —— 同一组动作换个写法得到同一张图。
  「先改接线再删节点」要写成两条命令，中间那一步本来就该被看一眼。
- `--remove-node` 删节点连带它的所有边；glob（`*` / `?`，大小写不敏感）只对 id。
  **图级 `outputs` 还指着的节点不给删**：报错、整体不写、退出 1。
- `--add-node '{"id":…,"op":…,"params":…?,"ui":…?}'`：id 撞了报错；不认识的字段报错（拼错不静默）；
  没给 `ui` 就放在图里现有坐标的右下角外面一格。没有 `--connect`，所以新节点要么是不需要输入的源算子，
  要么配 `--rewire` 把已有的边挪过去。
- `--rewire n_fb_line:out=n_fit_base:line`：所有从左端口出发的边改为从右端口出发。
  只改边，不动图级 `outputs`（左端口上挂着图输出时 stderr 说一句）。两端的节点不存在是错，不是 no-op。
- `--set` 与 `run --set` 同义（解析不出 JSON 就当字符串）。
- **幂等**：删不存在的 id、左端口没有出边的 rewire、同值的 set 都是 no-op，走 stderr 与 `--json` 的
  `noops[]`。同一条命令跑两遍，第二遍 `applied` 全空、`diff.empty` 为 true；全是 no-op 的**原地**
  覆写干脆不落盘（免得白白动 mtime），给了 `-o` 就照写。
- `--dry-run` 不写文件，stdout 是 `lyflow diff` 的那份渲染（`cli::diff_docs` / `cli::render_diff`
  两个子命令共用一份实现）。`--json` 时同一份差异在 `patch_result.diff` 里。
- `-o` 省略时原地覆写。落盘先写同目录的临时文件再改名。
- 原地覆写（`-o` 指回原图也算）时，同时改一张图的几条 `patch`（命令行与 MCP，跨进程）排队执行，后一条在前一条写完之后才读图。
  排队靠图旁边的 `.<文件名>.patch.lock`：写完不删，没有 `patch` 在跑时可以手动删掉。
- `-o` 写到别的文件时整份覆盖它，不与它原来的内容合并；目标旁边同样会留下锁文件。
- 要写的文件在这条 `patch` 执行期间被别处改过（编辑器存盘，或另一条 `patch` 写了同一个 `-o`）时不覆盖它：
  报错、不写、退出 2，重新读图后再执行。
- `--json` 一行：

  ```jsonc
  {
    "kind": "patch_result",
    "applied": {
      "removed": ["b_alt"],
      "added": [],
      "rewired": ["a:cloud=g:cloud"],
      "set": ["a.leafSize"],
    },
    "noops": [
      {
        "action": "set",
        "spec": "a.leafSize=[0.05,0.05,0.05]",
        "reason": "same_value",
        "message": "…",
      },
    ],
    "wrote": "g.lyflow.json", // --dry-run 或「全 no-op 的原地覆写」时是 null
    "diff": {
      /* 与 lyflow diff --json 同一个对象 */
    },
  }
  ```

- 退出码：0 成功；1 = 动作对不上这张图（没有那个节点、id 撞了、图输出还指着被删节点）
  或者改完之后不合法（诊断照旧一行 JSON 打在 stdout）；2 = 写不进去，或者要写的文件在这期间被别处改过；4 = 用法错（一个动作都没给、写法不对）。

## 库算子目录

`commands::library_dirs` 给出扫描列表：app data 下的 `library/`，
外加环境变量 `LYFLOW_LIBRARY_DIRS`（分号分隔）里的额外目录。
`watcher::spawn_library` 盯着它们，`*.lyflow-op.json` 变了就重扫并推一条
`manifest-updated` —— 与热重载同一条通路。每次扫描发现的问题由 `get_library_status` 返回，编辑器换了 manifest 就去问一次。

重扫会重建注册表，所以在维护窗口里做（`commands::rescan_library_paused`）：正在跑的 run 握着 `OperatorDesc` 指针，
而 `Registry::setLibraryOperators` 一扩容 `std::vector<OperatorDesc>`，**全部**算子的指针都悬空。窗口先停下运行、等它们退出，
再扫描、重建注册表并取新 manifest。整个过程不在主线程上（`refresh_library` / `set_library_dirs` / `save_as_library` 是 async 命令）：
等的可能是停不下来的算子，也可能是连不上的网络盘。validate / plan / manifest 在别的线程上读注册表，由 core 的读写锁挡开。
启动时，`commands::start_catalogs` 在 `host::setup` 返回前占好维护窗口。后台线程在同一个窗口内扫描库目录、初始化已配置的 Python 节点，
再通知编辑器更新清单。期间发起的运行排队，`get_library_status` 等到窗口结束才回。热重载换代后也会为新引擎重新加载这两类算子。
上一次跑完的那个**留着** —— 重扫不换 DLL，它在结果仓里的数据照样有效；以前这里放掉过它，
存库后 400 ms watcher 再扫一遍时界面显示「完成」、按它的 runId 却取不到输出。只有热重载连它一起放掉（ADR-0009）。
watcher 扫之前先比一遍库文件的（路径, 大小, 修改时间）：存库、手动重扫已经扫过的那次写盘不再扫第二遍。

## 启动自检

`run()` 第一件事是调 `lyflow_manifest_problems()`，非空就打印并 `exit(1)`。
DLL 加载不上也走这条路，错误信息里会写清楚 `lyflow_core.dll` 该在哪 ——
白屏加一句「加载失败」是最难排查的形态。

契约破了继续跑没有意义：前端会拿到一份自相矛盾的 manifest，然后以各种
离奇的方式失败。算子描述写错是开发期的事，用户不该看到这条路径。
