# 测试地图

[文档首页](README.md) · [环境准备](getting-started.md) · [Windows 发包](deployment/packaging.md)

本页说明当前验证入口和覆盖边界，不记录某次修订的通过结论。测试数量、跳过项、耗时及产物身份，以对应提交的实际输出为准。

## 公共工具门禁

先按[快速开始](getting-started.md)恢复 SDK，安装 pnpm 和 Python 依赖。

| 入口 | 验证内容 |
| --- | --- |
| `./tests/release/test-linux-restore.ps1` | 在临时目录生成 x64、ARM64 CPU 和 ARM64 RKNN 归档，验证平台、摘要与修订，拒绝错填的 RKNN 锁和 CPU、RKNN 包互换。 |
| `./scripts/build-linux-sdks.ps1 -OutputDir build/linux-verified` | Ubuntu 24.04 x64 核对锁定 SDK，原生构建 x64，交叉编译两种 ARM64 完整包，并在所有验收成功后生成六份资产的摘要和修订记录。 |
| `./tests/release/test-public-tools.ps1 -AssetsDir build/linux-tools` | 重新解包后验证 CLI、MCP、Python worker、P4/P5、C++17 宿主、场景、帧交付和 Profile。交叉验收显式设置目标平台和 QEMU 环境，详见[部署说明](deployment/packaging.md)。 |
| `./scripts/verify-linux-draft.ps1 -Revision <工具提交>` | 校验草稿指向的源码修订、工具与引擎版本关系和已验收 Linux 文件的 SHA-256。 |
| `pnpm check` | 校验随包 manifest 和公共图、事件、配方等 schema 夹具。构建独立客户端、CLI、桌面和 React 示例，运行 Rust（含 MCP）、编辑器与可视化测试。 |
| `./scripts/check.ps1 -Steps schema,frontend` | 单独选择 manifest、schema、bridge、client、cli、frontend 步骤。schema 步骤另外重新生成 `@lyflow/contract` 的契约类型，与提交的生成物逐字比对并做类型检查。frontend 包含可独立运行的 frontend-checks（测试预算、编辑器类型检查、lint、单测和 React 宿主构建）与 app-build（桌面前端类型检查与构建）。 |
| `./scripts/check.ps1 -Steps bridge` | 依次运行 `bridge-clippy` 和 `bridge-tests`。可单独选择其中一步，两步使用相同的平台、包和 feature 范围。 |
| `pnpm lint`、`pnpm typecheck` | `lint` 对 app、packages、examples 跑 ESLint（typescript-eslint 类型规则与 react-hooks 规则），不允许警告。`typecheck` 对编辑器、桌面和 React 宿主示例做 strict 类型检查，含编辑器的测试代码；共用的 strict 选项在根目录 `tsconfig.base.json`。`pnpm format:check` 用 prettier 检查 app、packages、examples、scripts 与根目录的配置文件。 |
| `cargo test --locked -p lyflow-client` | Rust 客户端的加载契约：不同主、次版本系列的运行库在绑定业务导出前被拒绝；同系列运行库须导出全部 C ABI 符号，缺任何一个都报 `MissingSymbol` 并拒绝加载，不会推迟到调用时。注入的点云与 Profile 在交给 core 前核对各通道长度，不一致时报错并点名节点、端口和通道。运行事件里的非法 UTF-8 字节换成 U+FFFD 后照常送达。 |
| `cargo test --locked -p lyflow-app` | SDK DLL 的加载、ABI 封送、命令行执行、缓存、宿主注入与 Python 节点。部分运行验证计划外下游的当前结果与上游强制重算后的过期结果分开报告，过期点云仍可按节点查看。命令行选项按子命令校验：帮助里写到的选项都要被对应子命令接受，无关选项报用法错误，eval 与 sweep 都接受快照采集选项。`eval --jobs` 的几次运行同时往一个快照根里存时，每行都有快照，不留 `pending-*` 暂存目录；边存边清理过期快照、配额用完都不会让评估中断，存下的不超过配额。快照文件和目录改名、删除时有别的程序正开着，等它放开后照常做完（只在 Windows 上测）。`lyflow migrate` 对旧版本节点只报迁移诊断（不让命令失败），`--write` 不改写旧节点。保存图、自动备份、存为库覆盖已有文件时整份替换，不就地改写，换不上去时不留临时文件；Unix 上替换后保留原文件的权限。几条 `lyflow patch` 同时改一张图时改动都留下，图旁边的锁被占着时等它放开，输出没人读时不占着图；要写的文件在执行期间被别的程序存过时不覆盖并报错，`-o` 写到别的文件也一样。存为库在独立测试进程里接真实引擎：清单未到达时也禁止未经确认的覆盖，写出的文件没被采用时报错并撤回，原来的文件和算子不变，同一个 id 改好后能再存；默认目录里的同名文件不是库里注册的那份时（没注册、写着别的 id、同 id 的来自额外目录）报错、不动原文件，发起时就能判断的不占维护窗口；等窗口期间同 id 的算子换了定义、同名文件才出现或被改过，同样不覆盖。GraphDoc 的 Rust 结构逐个对照 `schema/graph-doc.schema.json`，字段集与必填项不一致即失败。图存盘再读回，浮点参数一位不差。`--input` 的 PCD 文件头写坏时，三种 DATA 格式都报带文件名的错误，不按头里的点数分配内存。配方规则（文件读写、配方目录、specDigest、四类失配与修复建议）只在这一层对着 `schema/fixtures/recipes/` 断言，编辑器单测只测调用、状态与显示。跨进程缓存按首次运行实际落盘的节点核对命中；`cache clear` 只删构建身份目录，别的目录保留并点名，删不掉时退出码非零。stdout 写不出去时退出码非零，并分清下游关闭与写入出错；批量命令的结果只去 stdout 时停止起新的运行，另写表格或快照的照常跑完。`python settings` 不启动解释器也如实报告已配置，`configure`、`refresh` 起不来解释器时退出码非零且仍输出结构化状态。eval 与 perturb 遇到没有值的样本只记缺失，路径写错才中止并列出可用路径，`--jobs` 与续跑同样如此。录制途中系统时钟回拨，帧仍按先后排序、录制能打开。交付包、快照与传输层共用的小写 hex 编码用已知 SHA-256 向量核对输出。帧发布在建连阶段区分拒绝、超时与取消，三者都不算未确认；超时与取消两行依赖 Windows 对拒绝连接的重试，只在 Windows 上跑。编辑器示例按 SDK 的示例清单复制：首次打开复制图和数据，已有副本时保留改动，恢复原样时覆盖；清单里的名字不是单纯文件名时报错，没有清单时为空列表。热重载在独立测试进程中替换 DLL，其他并行用例继续使用自己的引擎状态。维护窗口（重扫库目录、热重载）等在算的运行和正在读点云文件的 `load_cloud_file` 退出；窗口里发起的读取等到窗口结束才开始。启动扫描与重扫在主线程被占用时照常完成。启动时排队的运行等库和 Python 节点都就绪才执行，重扫后仍能读取上次运行的输出，查询库状态仍能看到坏文件、重复 id 和打不开的目录。进程内 MCP（`lyflow mcp`）：工具名不重复，输入拒收未知或拼错的字段与逃出工作区的路径；经 rmcp 客户端在内存管道上握手、列工具、查算子、运行并按 runId 回读输出、artifact 与资源；run_graph 按 default ← 配方 ← graphParams 取值，set 撞上绑定参数或配方阻塞失配时不运行；list_recipes 标出不能运行的配方，get_params 给出按配方运行时的生效值；eval、perturb 逐行发进度通知，统计压紧返回、逐行结果落盘；eval 冻结后返回 evaluationId，get_evaluation 与 jsonl artifact 按行分页，同身份的两次评估可比较，export_candidate 写出新图、目标已存在时拒绝；调用方取消时 eval 的并行运行全部停下并返回 cancelled；调参任务在后台线程运行，角色锁定的参数拒收，预算用尽后停下，追加预算续跑到完成，冻结的输入变了拒绝续跑；另一个进程刚写完收尾状态的评估不会被查询改成 `interrupted`；图自己写的保存路径和引擎缓存目录不算输入，真正的输入在评估期间变了时 eval 写明是哪个文件；快照超出总配额时 eval、续跑与 sweep 照常出指标，并给出没存下的次数和原因；旧格式的评估记录、旧 id 与没有格式版本的 artifact 引用不读，提示重新评估或重新生成；artifact 的 `fields` 取得到键名带点的指标和参数，值为 null 与路径不存在分得开，写错的路径报错；patch_graph 默认只给差异不写文件，`out` 不配 `dryRun:false` 时报错，写出的图与原图经 diff_graphs 比对；只有警告的图 validate_graph 的 ok 为 true，run_graph、patch_graph 照常执行并列出警告；view_outputs 先给 PNG 再给元信息，SVG 与 SceneSpec 落盘，图像工具拒收非图像端口；预览运行的快照按原图坐标出图并注明倍数；过了保留期的快照读取报 410，清理后报 404。SceneSpec 渲染（编辑器导图与 MCP 出图共用）核对范围、坐标变换、元信息、转义、网格与 JS 数字格式。 |
| `./scripts/check.ps1 -Steps cli` | 构建不带 Tauri 的 CLI，核对随包 manifest。通过标准输入输出启动 `lyflow mcp`，核对版本和工具清单。再用同一个 CLI 跑各 solution 的场景测试 `solutions/*/tests/test_*.py`（只用 Python 标准库，CLI 路径取 `LYFLOW_CLI`）。例如 gap 的 StandardGap 导入：默认积木图与 `--fine` 细粒度图都能通过 validate，datum 框拖错后执行前就报 `bad_param`。 |
| `pnpm --filter @lyflow/editor test`、`pnpm --filter @lyflow/visualization test` | 图操作（含在子图里合成、解散、删除节点后子图边界仍指着存在的节点）、撤销、保存到库（名称带中文时默认 id 留空，覆盖同 id 的库算子之前先问）、标签、三栏分宽（窗口窄了两侧让位，再窄自动收起左侧侧栏）、运行状态与事件订阅（再次发起失败时在跑的那次照旧、HTTP 事件连接中断后不停在运行中、仍能取消和恢复，切走标签再回来，切走前和切回后的读数都在，别的客户端的事件不挤掉自己的）、旧图原样载入（不改写、不标脏，迁移诊断和其他校验诊断一样挂到节点上）、库状态（启动后补齐清单并重新校验、区分宿主不支持和读取失败、问题变动时提示）、图像和点云显示（色带对 NaN 等非有限值按低端着色、不抛错；拿不到 WebGL 上下文时点云场景返回原因、不抛错）、自动备份（正文读成功才删图与配方的备份，读不出来时留着并问要不要从备份打开）、连线查看窗口布局按文件路径记在本机并随工作区备份恢复（锁定解除、坏项丢弃）、工作区备份（几个编辑器各存各的、只询问已失效实例的、同一份只恢复一次；恢复时没改过的图和配方重读磁盘，图、配方目录或单个配方文件读不出来才用备份并标成未保存）、在输入框里按 F8 先提交再跳转、整张图的 JSON 粘贴时带上图参数的值、配方存盘撞上外部改动时的覆盖与重新载入（改名、只差大小写、默认配方，分与不分大小写的目录各跑一遍）与改名失败后的恢复、HTTP 与 Tauri 传输的路径与错误传递（SceneSpec 渲染经传输取 SVG，可选路由只把 404 当作不支持，Tauri 命令的字符串 reject 包成 `Error`）。编辑器测试是 TS，由 Node 直接运行，不先编译；共用夹具读取和假传输在 `packages/editor/test/helpers.ts`。React 18/19 与测试代码的类型检查见编辑器的 `typecheck`。 |
| `pnpm e2e` | 起 `tauri dev` 跑同一套交互验收。每次运行使用新的 WebView2 数据目录和新的 app data 目录（`LYFLOW_APP_DATA_DIR`）；CDP 端口（`LYFLOW_CDP_PORT`）或 Vite 端口（`LYFLOW_VITE_PORT`）被占时，起 app 前就报错，并列出占用的进程。不同端口的多个 worktree 可以并行，做法和热重载前提见[交互验收](../scripts/e2e/README.md)。`editor-core:suiteMigration` 用真实引擎验证旧图标红、文件不改写、运行被拒；`editor-core:suiteExamples` 从 SDK 的示例清单复制并运行平面度示例，验证改动保留和关掉标签后恢复原样。`./scripts/check.ps1` 同样使用本次专用的 app data 目录。 |
| `pnpm e2e:packaged --only noderun:suiteSmart` | 从构建产物暂存独立目录，启动 Tauri/WebView2，执行点云图并验证单节点运行和缓存。桌面及 CLI 须已构建，分组选择见[交互验收](../scripts/e2e/README.md)。 |
| `pnpm e2e:packaged --only params-cli` | 在真实桌面保存配方，让同一安装目录的 CLI 运行已保存的图，核对三个输出、参数覆盖优先级和 1280 宽窗口的工具栏布局。 |
| `pnpm e2e:http` | 浏览器中的外部 React 宿主。验证宿主同名类与编辑器样式隔离、qing-steel 只加载一次、宿主 token 覆盖生效，以及 React Flow CSS 层在浅色宿主中保留暗色画布、抓手和横排控件。覆盖 HTTP 传输、结果取数与结果查看（原生 Pose3D、科学图像端口、点云组选择、SceneSpec 导出、延迟到达时的运行归属）。成包测试的宿主保留 React Flow 12 依赖与 Vite 去重配置，验证编辑器能独立使用 React Flow 13。 |
| `pnpm run package` | 从锁定的原生 SDK 构建并组装公共工具。`./tests/release/test-public-tools.ps1 -AssetsDir <目录>` 从成包核对 `lyflow mcp` 能经 stdio 握手并列出工具，运行 P4/P5、外部 C++17 EXACT 与依赖拒绝用例、Profile/P6、场景图和外部 React 宿主。见[发包说明](deployment/packaging.md)。 |
| `./tests/release/test-runtime-nuget-publish.ps1 -ReviewedAssetsDir <目录>` | 复用正式原包检验 Release 地址迁移前后的校验、包摘要及 NuGet 包复用规则。 |

## CI 分工

PR、main 和手动 CI 并行运行六个任务，均调用本地的 `scripts/check.ps1`。

- Linux 格式与公共契约检查只安装根包和 `@lyflow/contract` 的依赖。schema 步骤在同一 Python 进程中按顺序校验样例，相同 schema 复用校验器。
- Windows 前端任务安装全工作区依赖，运行 frontend-checks。
- Windows x64 Rust 测试任务运行 manifest、bridge-tests、client 及 NuGet 发布契约检查。
- Windows x64 Rust 格式与 Clippy 任务运行 cargo fmt，并检查无默认 feature 的工作区、host、MCP、独立客户端和默认 feature 的工作区（bridge-clippy）。
- Windows x64 桌面任务并行执行桌面前端构建（安装依赖和 app-build）与 cli。两边通过后，桌面嵌入同一任务生成的 `app/dist`，与 CLI 一起暂存并做真实 WebView2 验收。
- Linux x64 公共工具任务恢复同一版本的 Linux SDK，运行 manifest、bridge、client、cli。bridge 在 Linux 上只编译和测试实际发布的 CLI、MCP 与 Rust 客户端，不含桌面。

Windows 的 Rust 测试、Clippy 和桌面任务各自恢复锁定的 SDK 和 `public-tools` 缓存，在各自的工作目录编译。仅 main 的桌面任务写入缓存。Linux 使用独立的缓存。

仅 PR 的 Windows Rust 任务传入 `-SharedTestsOnLinux`。Linux 跑全部无桌面的 Rust 测试，承担 CLI、MCP、评估、配方、图和渲染等通用模块的单测。模块清单在 `scripts/check.ps1`。Windows 仍运行宿主、桌面、文件替换、快照占用、TCP、客户端 ABI 和独立进程测试。两个平台都构建实际 CLI 并验证 MCP 握手和场景。main、手动 CI 和本地默认检查在各自平台跑全量。

平台专属测试放在通用模块的筛选范围之外。改变分工时，用两端 `cargo test` 的 `-- --list` 输出逐名核对 Windows 分出的测试都出现在 Linux 清单中。

workflow 引用的第三方 action 固定到完整 SHA，Dependabot 每周检查 action、npm 与 cargo 依赖。

## 数量上限

本仓测试总量有硬上限，由 `node scripts/test-budget.mjs` 按已跟踪文件静态计数，`./scripts/check.ps1` 的 frontend 步骤会运行它，超过上限即失败：

- 测试单元不超过 170 个。当前共 167 个，其中 Rust 98 个（含 `#[tokio::test]`）、TS/JS 67 个、Python 2 个。静态计数按源码统计一次，跨平台重复执行不重复计入。
- e2e 断言不超过 300 条：`scripts/e2e/*.mjs` 中 `.ok(` / `.eq(` / `.fail(` 的调用处，循环中的一处只算一条。

新增测试前，先合并或删除已有测试腾出余量：同一判据的变体改成表驱动，能在低一层测的删掉 e2e 断言。不把多个无关行为塞进同一个测试来凑数。

## 原生引擎与下游验收

[引擎仓](https://github.com/STL-TECHNOLOGY/lyflow-engine)维护 core、kernels、标准与场景包、Python worker、原生依赖与运行库制包。在该仓运行 CMake / CTest、Windows C ABI 和 C++17 EXACT 宿主、Linux 视觉门禁、Python 单元测试及运行库 NuGet 契约。算法数值和退役配置的诊断由对应包的测试覆盖。公共仓的 `schema/fixtures`、宿主和发布测试覆盖公共客户端行为。

公共工具交付后，从正式地址恢复的 SDK、桌面和下游的升级回退按[拆仓计划](deployment/runtime-sdk-repo-split-plan.md)验收。模型、设备、现场检测准确率和生产节拍由对应业务宿主独立验证。

## 结果应如何解释

- 同时记录源码修订、包组合、依赖/数据前提、执行入口和失败或跳过项。旧提交的通过记录不能代替当前代码验证。
- 缺包、缺模型、缺数据要明确报失败或说明跳过，不能让分组提前返回后仍显示全部通过。
- e2e 的启动、等待及必要前提用 `mustOk`；行为断言要说明真正验证的结果，避免只断言元素存在。
- 现场精度、标定单位、客户数据效果及产品节拍，需要对应宿主和数据的独立验证。基准、模拟结果或历史算法对拍不能自动转成现场结论。

