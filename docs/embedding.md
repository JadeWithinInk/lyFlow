# 把 LyFlow 嵌进自己的进程

Python 自定义节点也由同一执行器调度；配置、可选 C ABI/C++/Rust 接口和宿主只读覆盖见 [Python 自定义节点](python-nodes.md)。

1.4系列新增原生Profile，包含明确的单位、坐标、采样顺序及来源映射；输入与结果无需JSON承载数组。跨宿主、稳定输入句柄及二进制协议见[Profile宿主协议](profile-host-protocol.md)，随SDK安装的 `examples/embed_profile.cpp` 演示只读输入、NaN槽及单位换算。

几条路：

- **C++ 宿主**（本文大半篇幅）：`lyflow/client.hpp` + 运行时加载的 core DLL。
  宿主自己管界面，LyFlow 只是一个算法库。
- **Rust 宿主**（[Rust 客户端](#rust-客户端)）：同一套 ABI、同一份安装布局，
  只是换成一个 crate。
- **Rust/Tauri 宿主**（[下文](#rusttauri-宿主)）：宿主是 Tauri 2 的 app，
  前端嵌 `@lyflow/editor`，Rust 侧直接复用 `lyflow_lib` 的整个 IPC 层 ——
  IPC commands、`RunManager`、事件流与库扫描；具体注册入口见 `bridge/src/host.rs`。
- **只要编辑器界面**，嵌进自己的 React 页面：看文末的
  [前端编辑器](#前端编辑器lyfloweditor)。

下面先说 C++ 那条。宿主只 include 一个头：`lyflow/client.hpp`。它是 header-only 的，
只依赖同目录的 `lyflow/c_api.h` 与 `lyflow/version.h`，不 include 任何 core 内部头，也不链接任何库 ——
core 是运行时加载的 DLL（[ADR-0004](adr/0004-core-as-dll.md)）。

契约版本使用当前产品版本字符串，版本定义见配套 SDK 的 `include/lyflow/version.h`。`LYFLOW_ABI_VERSION` 引用 `version.h` 的
`LYFLOW_VERSION`，Rust 的 `ABI_VERSION` 引用 crate 产品版本。C++ 和 Rust 客户端在加载时先读取
`lyflow_abi_version_string()` 与 `lyflow_version()`，两者必须与客户端版本属于同一 主.次 系列；同系列的补丁版本保持 C ABI 兼容，可以直接替换运行库。
只有统一打包入口验证固定依赖并声明 `LYFLOW_RELEASE_BUILD=ON`，且实际为 Windows x64、
RelWithDebInfo、[发布配置](https://github.com/STL-TECHNOLOGY/lyflow-engine/blob/main/packaging/release.json)规定的固定包组合、无外部算子包、源码树干净
且 Git 修订可识别时，`lyflow_source_revision()` 才返回完整提交标识；否则返回空串。
该开关默认为 OFF，普通开发构建、其他算子组合与未经依赖验证的构建都不能启用跨进程磁盘缓存。
C++ 的 `sourceRevision()` 和 Rust 的 `source_revision()` 提供该值，空值不能启用跨进程磁盘缓存。
不匹配时在绑定业务函数前报错；旧整数 ABI 15 的 DLL 因缺少新的字符串导出而直接拒绝，不会按指针调用旧函数。

## 运行和结果接口

当前 C/C++ 布局见配套 SDK 的 `include/lyflow/c_api.h` 与 `include/lyflow/client.hpp`；Rust 接口见 [Rust 客户端](../crates/lyflow-client/src/lib.rs)。

- `lyflow_run_options` 承载顶层参数、局部运行范围及点云/图像输入。宿主应使用与运行库兼容的头文件初始化完整结构，不自行猜测字段偏移。
- `lyflow_output_cloud`、`lyflow_output_tensor`、`lyflow_output_indices`、`lyflow_output_image` 返回结果视图，按各自释放接口管理生命周期；图像按行切片，`level = 0` 读取原比例，较高级别用于缩小显示。
- Image 像素行主序、通道交错，支持单通道灰度或 RGB/RGBA 顺序，位深 u8/u16/f32。相机 BGR 缓冲由宿主先转换；输入图像的行填充通过 `row_bytes` 描述，core 复制为紧排存储。相关算子见[标准图像包](../packs/std-image/README.md)。
- 注入数据参与缓存键。运行、计划和按节点清缓存必须传入一致的输入，C++/Rust 客户端提供对应的带输入接口，不能对一次注入运行使用未注入的计划判断缓存。
- 业务判定读取同次运行的 `lyflow_run_summary`，不要从节点事件自行推断成功、降级或失败；见 [run summary 契约](adr/0022-run-summary-as-core-output.md)。
- 跨进程结果缓存需要有效构建身份，配置与限制见 [CLI 缓存](cli.md#跨进程缓存)。

## 安装布局

```
<prefix>/
  bin/                     lyflow_core.dll + 全部依赖 DLL（PCL、boost、onnxruntime…）
  include/lyflow/          client.hpp、c_api.h 与其余公共头
  library/                 库算子目录（ADR-0010），初始为空
  examples/embed_minimal.cpp
  lyflow-config.cmake
  lyflow-config-version.cmake
```

按[快速开始](getting-started.md)恢复原生 SDK，即得到上述前缀。包含命令行的完整 SDK 还提供 `bin/lyflow.exe`。

Windows客户端使用 `LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32`：非系统依赖放在所选DLL同目录，系统组件从System32解析；不依赖CWD或PATH。OpenCV5迁移需同步替换头文件、import library和完整DLL集合，禁止混用4/5运行库。

`bin/` 要**整目录**带进宿主的安装包：

```cmake
install(DIRECTORY "${LYFLOW_ROOT}/bin/" DESTINATION "backend/bin")
```

## CMake 消费方

```cmake
find_package(lyflow 2.0.6 EXACT CONFIG REQUIRED)     # -DCMAKE_PREFIX_PATH=<prefix>
target_link_libraries(my_app PRIVATE lyflow::client)
```

`lyflow::client` 是 INTERFACE 目标，只带 include 路径与 `cxx_std_17`。
配置文件另外给出：

| 变量                   | 内容                                                                      |
| ---------------------- | ------------------------------------------------------------------------- |
| `LYFLOW_BIN_DIR`       | 运行时目录。宿主 exe 边上要有这一份                                       |
| `LYFLOW_CORE_DLL`      | `Client` 构造函数要的路径                                                 |
| `LYFLOW_CLI`           | 完整 SDK 中的 `lyflow.exe`；仅原生 SDK 时未定义                                             |
| `LYFLOW_LIBRARY_DIR`   | 库算子目录                                                                |
| `LYFLOW_ABI_VERSION`   | 产品版本字符串；运行时按主.次系列兼容，包元数据按本次发布逐字一致         |
| `LYFLOW_SOURCE_COMMIT` | 构建原生 SDK 的引擎修订 |

从 SDK 的 `examples/public-kernels/` 可直接配置外部 CMake 工程。见[消费验收](deployment/windows-consumption-2.0.3.md)。

## 最小用法

```cpp
#include "lyflow/client.hpp"

lyflow::Client client("D:/lyflow-runtime/bin/lyflow_core.dll");
if (!client.problems().empty()) throw std::runtime_error(client.problems());

const std::string diags = client.validate(graphJson, baseDir);
if (diags != "[]") { /* 诊断数组，逐条报给用户 */ }

lyflow::RunOptions options;
options.runId = "device-1-point-7";
options.baseDir = pointDir;          // 图里的相对路径参数据它解析
options.maxParallel = 2;

lyflow::RunResult result = client.run(graphJson, options);
if (!result.ok()) { /* result.diagnostics 里是 warn/error 级别的日志 */ }
// result.outputs 是 lyflow_run_outputs 的原始 JSON，宿主用自己的 JSON 库解析
```

`Client` 不解析 JSON。SDK 里引一个 JSON 库会和宿主自己那份撞版本，
而宿主必然已经有一个。事件与输出都以原始文本交出去。

## 顶层图参数

图在顶层声明了 `params`（[graph-doc.md](graph-doc.md)「顶层图参数」）时，宿主按名字传值，
不改图 JSON 里的节点参数：

```cpp
lyflow::RunOptions options;
options.setParamsJson(R"({"gapOffset": 0.12, "modelPath": "D:/models/v12s0.onnx"})");
lyflow::RunResult result = client.run(graphJson, options);
```

- C ABI：`lyflow_run_options.params_json`，一个 JSON 对象 `{名字: 值}`；NULL 或空串 = 不覆盖，全用图里的 `default`。
- C++：`lyflow::RunOptions`（`client.hpp`）的字段 `std::string paramsJson`，
  或链式的 `RunOptions& setParamsJson(std::string json)`。
- 图没声明的名字 → 这次运行的校验阶段报 `unknown_param`，一个节点都不跑。
- 值在展开期写进被绑定的节点参数，所以缓存键跟着变：改一个顶层参数，只有它绑定的节点及其下游会重算。
- CLI 的对应物是 `--param <名字>=<json>`，同一张图、同一组值，两边结果一致。
- 一组取值存成文件就是配方，按名字切换见下一节「[按名字切换配方](#按名字切换配方)」。
- 图参数声明了 `type`（完整规格，param-recipe P1.1）时，`default` 与传进来的值都先按这份规格查：
  类型、硬限位 `min`/`max`、`options`。不合法报 `bad_param`，`paramPath` 是图参数名、`nodeId` 为空，
  整次运行不执行任何节点；之后照旧走被绑定节点自己的参数规整。没有 `type` 的老图参数跳过第一步。
- 切换一组取值之前想先问一句「这组值合不合法、哪些节点会重算」：`lyflow_validate_params(graph, baseDir,
params_json)` 与 `lyflow_plan_params(graph, baseDir, targets, n, params_json)`
  与 `lyflow_validate` / `lyflow_plan` 同义，只多一个 `params_json`。`client.hpp` 的 `validate` / `plan`
  与 `lyflow-client` 的 `validate_with_params` / `plan_with_params` 各多一个可选参数。

## 按名字切换配方

配方（[recipe.md](recipe.md)）是顶层图参数的一组取值，存在图文件旁边：`<图文件名去扩展名>.recipes/<名字>.lyflow-recipe.json`，
`车门缝隙.lyflow.json` 的配方在 `车门缝隙.recipes/` 里，目录里可选的 `index.json` 记着默认配方 `{ "default": "名字" }`。
**C ABI 不认识配方**（param-recipe K3）：宿主读文件、做失配检查、把值当 `params_json` 交给 core。编辑器、CLI 的 `--recipe`
与 MCP 走的都是这一条路，同一张图、同一个配方、同一帧数据，三处结果逐位相同（P4 验收 26）。

### 三步：读文件 → 失配检查 → 合成 params_json

```cpp
// 宿主自己的 JSON 库（这里写成 nlohmann::json 的样子）。Client 不解析 JSON。
std::string recipeFile = recipeDir + "/" + name + ".lyflow-recipe.json";
auto recipe = json::parse(readUtf8(recipeFile));                 // 读不出来 → 拒绝切换
if (recipe.value("schemaVersion", 1) > 1) reject("配方格式比这个宿主新");
std::string paramsJson = recipe.value("values", json::object()).dump();

// ①–③：拿这组取值校验一次。多出的名字 → unknown_param；类型 / 限位 / options → bad_param（nodeId 为空，paramPath 是图参数名）
auto diags = json::parse(client.validate(graphJson, baseDir, paramsJson));
for (auto& d : diags) if (d["severity"] == "error") reject(d["paramPath"], d["message"]);   // 留在上一个配方

// ④：配方是不是对着这张图写的。只记日志、不拦（编辑器里这一条是「规格变了」，给「按当前图更新记录」）
if (recipe["graph"].value("id", "") != graphId) warn("配方写的时候对着的不是这张图");

current = paramsJson;                                            // 下一次触发起生效
client.run(graphJson, lyflow::RunOptions().setParamsJson(current));
```

- **`params_json` 就是配方的 `values` 原样**：没写的名字 core 用 `default`，不要把基础抄一遍，更不要在上一个配方的取值上再叠
  （K4：总是从基础重新算。只覆盖新配方里写了的那几项、其余留着上一个配方的值，是 MERLIC 的反例，结果取决于切换顺序）。
- 失配判据与编辑器、CLI 同一套：编辑器与 CLI 各有一份实现（`packages/editor/src/lib/recipes.ts`、`bridge/src/recipe.rs`，对着同一组
  夹具），core 的 `bad_param` / `unknown_param` 是权威，三者对共享夹具的每一条都一致。宿主要与编辑器**一模一样的报告与修复建议**
  （「夹到限位：5」「改为 30000」）时，交给 `lyflow recipes <图> --recipe <文件> --json`。
- ④ 要比 `specDigest` 的话，算法在 [recipe.md](recipe.md) §3（SHA-256 + 一段规范化 JSON）；不想实现就只比 `graph.id`，
  或者上线前用 `lyflow recipes <图> --json` 把整个目录体检一遍。④ 从来不阻止运行。
- Rust 宿主：`lyflow-client` 的 `validate_with_params` 与 `RunSpec::with_params_json`，同一回事。

### 推荐的产线切换流程

切换配方时，宿主应定义程序编号与确认流程。参考步骤：

1. **开机**：载入图一次；读 `index.json` 的 `default` 作为当前配方（没有就是「基础」= 不传 `params_json`）。把目录里所有配方各
   `validate` 一遍，不能用的列给上位机 —— 坏配方在开班前暴露，而不是换型那一刻。
2. **收到切换命令**（PLC 给名字，或者给编号、由宿主维护「编号 → 名字」的对照表）：只在两次检测之间切，正在跑的那一次用旧取值
   跑完。按上面三步检查新配方：
   - 通过 → 替换「当前 `params_json`」，回 **ACK**；
   - 文件不存在、读不出来、有 ①–③ → 回 **NACK** 并带上原因（哪个配方、哪个参数、为什么），**留在上一个配方**，不回退到基础；
   - 只有 ④ → ACK，同时记一条警告。
3. **每次触发**：`run(graph, RunOptions().setParamsJson(current))`。结果仓按内容寻址，切回之前用过的配方，上游没变的节点直接命中缓存。
4. **运行时的 `bad_param`**（理论上第 2 步已经挡住，除非图被换过）当作配方错误上报，并保持当前配方不变，等人处理。
5. **离线复现**：现场用的是哪个配方，就 `lyflow run <图> --recipe <那个文件> --summary` 在工位外复现；
   `lyflow validate --recipe` 与宿主的第 2 步是同一个判定（失配退出码 4）。

不做：配方的权限、审批、版本、继承（计划「不做」）；配方由工程师在编辑器里维护，宿主只读。

## 部分运行：targets、isolate、force

三个字段 id 语义相同（展开后的路径，给一个子图节点等于给它内部的全部节点），可以组合
（操作入口见[交互指南](interaction-checklist.md)）。编辑器节点标题栏上的运行按钮：
单击 = `targets: [id]`（智能运行），Shift+单击 = 再加 `force: [id]`；右键「仅此节点」= `isolate: [id]`。

- **`targets`（运行到此 / 智能运行）**：只保留目标的上游闭包，有缓存的复用、缺的或过时的照跑，下游不进计划。
- **`force`（v11，修订一 V1）**：这些节点跳过缓存查找、真跑一遍，结果覆盖结果仓里同 cacheKey 的旧结果
  （读外部文件、带隐藏随机性的算子靠这一条拿到新内容），`stats.cached` 不出现。可与 `targets`、`isolate`、
  preview 任意组合；preview 下写进预览命名空间。不在本次计划里的 id 没有效果。
- **`isolate`（v11）**：只运行这几个节点，给了它 core 就忽略 `targets`、改用同一组 id。它们自己照常查缓存
  （修订一起 isolate 不再隐含强制重算，要真跑一遍另给 `force`），区别在上游 ——
  **上游只许命中缓存。** 任何一个需要的上游在结果仓里没有当前 cacheKey 的结果，开跑前整次失败，
  一个算子都不调：`run_finished` 为 `error`，`error.code` 是 `upstream_not_ready`，
  `run_finished.diagnostics[]` 每个缺结果的上游一条（`nodeId` 指它）。那些上游没有失败，
  所以不会有它们的 `node_state`。被 demand 的惰性上游开跑前判不了，执行期撞上时那个节点以
  `upstream_not_ready` 报 error。isolate 里的静音节点照静音语义透传。
- **计划外的节点挂结果、不执行**（R7，修订一 V2 推广到所有带 `targets` 的运行，包括「运行到此」）。下游、兄弟支路这些不在本次计划里的节点，结果仓里要是有它们
  **当前** cacheKey 的全部输出，就挂进这次运行：按这次的 runId 照样取得到（`lyflow_output_info` /
  `lyflow_output_cloud` / 张量 / 下标 / `lyflow_run_outputs`），但不执行、不发任何事件。
  `run_finished.attached[]` 列出挂上的节点（只在带 targets / isolate 的运行里出现，全图运行不带；
  isolate 开跑前就失败时，挂的是整张图里有结果的那些）。没挂上的、这次也没有事件的节点，按这次的 runId 取不到输出。这是为只留最近一次运行
  索引的宿主（桌面端的 RunManager 就是）准备的：不挂的话，上一次的结果在这次运行结束时就跟着没了。
- `run_started.isolate` / `run_started.force` 原样带出这两组 id（没给是空数组），`mode` 照实写。
  isolate 与 `mode = preview` 同时给是参数错误（`bad_input`）：预览结果在另一个缓存命名空间里；force 与 preview 可以组合。
- `client.hpp` 的 `RunOptions` 没有加这两个字段（这次只接编辑器用得到的那几条路，CLI 与 MCP 也没加）；
  C++ 宿主要用就直接填 `lyflow_run_options`。Rust 是 `RunSpec::isolate` / `RunSpec::force: &[String]`。

## 取点云

```cpp
lyflow::CloudView view = client.cloud(result.runId, "n_merge", "cloud", /*maxPoints=*/0);
if (view.valid()) {
  const float* xyz = view.xyz();          // 3 * view.pointCount()
  const float* intensity = view.intensity();  // 或 nullptr
}
```

`CloudView` 是 RAII，析构时把缓冲还给 core。

端口是 Bundle（`Bundle<kind>`）时按字段取。原生 Gap v2 的 `scan.merged` 为 Profile，使用
`client.profile(runId, "n_scan", "scan.merged")` 保留完整描述、有效性和原槽索引；PointCloud 字段则使用 `client.cloud()`。`lyflow_output_cloud / tensor / indices / save`
都认 `<port>.<field>`，签名不变；`lyflow_output_info` 对 Bundle 端口在它后面逐个列出字段。

**`RunResult` 必须还活着。** 它持有这次运行在结果仓里的索引
（`RunResult::retain`），一析构就等于 `lyflow_run_free`，之后 `cloud()` 取不到东西。
`Client` 也必须比 `RunResult` 活得久 —— 索引的释放要调回 DLL。

生产路径上不取任何点云时，跳过这一段即可；`lyflow_run_outputs` 给的三个命名输出
不涉及二进制通道。

## 注入内存里的采样数据

生产采集无需先写临时 PCD。原生 `gap.read_scan` 的两个轮廓输入为 `Profile`，按[Profile 宿主协议](profile-host-protocol.md)构造 `capturedPrimary`、`capturedSecondary`：显式声明单位、传感器帧、XZ 分析平面、手性、acquisition 采样顺序、物理来源和原始槽数，附带 validity/sourceIndices 及实际可选通道。工作流须使用原生契约，并明确量测帧；跨主版本的旧图按[Gap 原生场景指南](gap-profile-migration.md)重搭。

```cpp
lyflow::InputProfile primary = std::move(capturedPrimary);
primary.nodeId = "n_scan";
primary.port = "primary";
lyflow::InputProfile secondary = std::move(capturedSecondary);
secondary.nodeId = "n_scan";
secondary.port = "secondary";
options.profileInputs = { std::move(primary), std::move(secondary) };
```

`InputCloud` / `options.inputs` 继续用于 PointCloud 端口；不能将裸 XYZ 直接注入 Profile 端口。完整可编译示例见 SDK 的 `examples/embed_profile.cpp`。

`port` 有两种意思，按算子声明区分：

- **是这个算子的输出端口**：整节点注入（v7 起）。被注入的节点**整个 compute 都不会被调用**。
  可以只给一部分输出：没给的输出不存在，接在它上面的连线不生效，下游的可选输入按未连接处理，
  必填输入在校验时报 `missing_input`。带 `gap.load_profile_pair` 的图（相机守卫、细粒度图）这样喂：
  注入它的 `primary` / `secondary`，不注入 `sourceInfo`，来源由注入 Profile 的描述符给出。
- **只是它的输入端口**：输入注入（M8b，m8-plan L18，加在 v10 里）。compute 照常调，这个输入端口的值就是
  注入的数据。`gap.read_scan` 的 `primary` / `secondary` 就是这样喂的：两个都给了就直接用它们，不读目录
  （图里原来的 `source` / `dir` 不用改；不想配目录时把 `source` 设成 `inputs`），宿主只看见一个「读剖面」节点，
  前面不必再接 `gap.load_profile_pair`。端口上不能同时有连线（`bad_input`），同一个节点也不能既注入输出又注入输入；
  名字既不是输入也不是输出报 `unknown_port`。同名的输入输出（例如 `gap.locate_template` 的 `scan`）按输出算。

两条共同的约定：

1. 缓冲只需活到 `run()` 返回，core 在内部拷一份。
2. 注入数据的摘要进 cacheKey，换一片云一定重算。

**Gap 模型六通道使用 RGB.R/255**，不替换为独立 intensity；注入时保留原 RGB、NaN 槽、validity 与原槽索引，模型路径仍要求每头 1280 个原始槽。

命令行的等价物是 `lyflow run <graph> --input n_scan.primary=a.lypr --input n_scan.secondary=b.lypr`，通过原生 Profile 运行输入交给 core。LYPR 保留完整描述与槽索引；PCD 的 `--input` 仍表示 PointCloud，不能替代 Profile。若从 PCD 文件读取原生 Gap 轮廓，使用 `gap.read_scan` 的 files/dir 模式并显式配置单位与坐标声明。已注入的必填输入在校验时不报 `missing_input`。

## 回调版

```cpp
lyflow::RunResult result = client.runAsync(graphJson, options, [&](const char* eventJson) {
  // 在 core 的工作线程上被调用。runAsync 返回后不会再被调用。
  bus.publish(eventJson);
});
```

事件 JSON 的契约是 `schema/execution-event.schema.json`。
惰性分支相关的两种（`plan_extended` 与 `stats.reason = "not_demanded"`）见
[ADR-0016](adr/0016-error-as-value-and-lazy-ports.md)。

## 不阻塞的 run 句柄与取消

`run` 与 `runAsync` 都在内部 join 了，调用线程被占住，也就没有办法在中途取消。
需要「先返回、后取消」的宿主（HTTP 服务的 `POST /lyflow/run` + `POST /lyflow/cancel`
就是这个形态）用 `startRun`：

```cpp
lyflow::RunHandle handle = client.startRun(graphJson, options, [&](const char* eventJson) {
  bus.publish(eventJson);              // 同样在 core 的工作线程上
});
registry.keep(handle.runId(), std::move(handle));   // 句柄存起来，函数就可以返回了

// 另一个请求线程上：
handle.cancel();                       // 尽力而为，不阻塞
handle.join();                         // 等这次运行真的结束；可重复调用
handle.status();                       // "ok" / "error" / "cancelled"
handle.outputs();                      // lyflow_run_outputs 的原始 JSON
handle.diagnostics();                  // warn/error 级别的日志事件
lyflow::CloudView view = handle.cloud("n_merge", "cloud", 20000);
```

| 成员                         | 说明                                                               |
| ---------------------------- | ------------------------------------------------------------------ |
| `runId()`                    | 这次运行的 id（`options.runId` 为空时是 `"embed-run"`）            |
| `valid()`                    | `run_start` 成功给出了句柄                                         |
| `cancel()`                   | 置取消位，立即返回。core 保证这次运行最终仍发出一条 `run_finished` |
| `join()`                     | 等运行结束。幂等，多线程调用安全                                   |
| `status()` / `diagnostics()` | join 之前也能读，读到的是「到目前为止」；join 之后才是最终值       |
| `outputs()`                  | 图级命名输出的 JSON，要 join 之后才完整                            |
| `cloud()`                    | 等价于 `client.cloud(runId(), …)`，句柄活着就取得到                |
| `result()`                   | join 之后装成一个 `RunResult`（不含 `events`），点云索引转交给它   |

三条约定：

1. **句柄是 move-only 的，析构会先 `join()`**。想让运行在后台继续，就得让句柄活着 ——
   丢掉句柄等于同步等它跑完。
2. 句柄持有这次运行在结果仓里的索引，与 `RunResult::retain` 是同一样东西：
   句柄（或它 `result()` 出来的 `RunResult`）一析构，`cloud()` 就再也取不到东西。
3. `Client` 必须比所有句柄活得久。

`run` 与 `runAsync` 现在就是 `startRun` + `result()` 的两个包装，行为不变。

## 并发

core 允许多个 run 同时进行：结果仓与缓存内部各自加锁，事件回调按 runId 隔离
（`core/tests/test_flow.cpp` 里有八路并发的钉子）。
一个 `Client` 可以被多个线程共用，每台设备一条计算线程各起各的 run 是支持的形态。

Rust 桥接层那边「同一时刻一个活跃 run」是桥接层的策略，不是 core 的限制。

## 导入外部格式

```cpp
const std::string graph = client.import("StandardGap.yml", yamlText, pointDir);
if (graph.front() == '[') { /* 诊断数组 */ }
```

可用的 `kind` 见 manifest 的 `importers` 段（`client.manifest()`）。
命令行等价物是 `lyflow import <file> --kind <kind> -o <out.lyflow.json>`。

## Rust/Tauri 宿主

宿主是自己的 Tauri 2 app（`dts-check` 就是这个形态：车门胶条面差，React 前端嵌
`@lyflow/editor`），Rust 侧把 LyFlow 的 IPC 层整个挂到自己的 `Builder` 上。
命令名与事件名**不带前缀**（LyFlow 没有做成 tauri 插件），所以前端那份
`TauriTransport` 拿来就能用，一行都不用改。

依赖上只要 `host` feature —— 它不带 `tauri-build`、不带 dialog 插件、不生成
窗口：

```toml
[dependencies]
lyflow-app = { git = "https://github.com/JadeWithinInk/lyFlow.git", branch = "main", default-features = false, features = ["host"] }
```

跟 `main` 分支走，不锚定某个提交：cargo 实际用的是哪一个提交记在宿主的 `Cargo.lock` 里，
要跟上 LyFlow 的新提交就 `cargo update -p lyflow-app`。URL 带不带 `.git` 要和宿主
`[patch."…"]` 里写的逐字一致，否则 patch 对不上。

crate 的 lib 名字是 `lyflow_lib`。在构建宿主前设置 `LYFLOW_NATIVE_SDK` 指向已恢复的 SDK，Rust 桥接从该 SDK 暂存运行库及 Python worker。

### 三段代码

```rust
use std::sync::Arc;
use lyflow_lib::host::{self, HostConfig};

fn main() {
    // 自检不 fatal 也行 —— 宿主的界面上未必只有 LyFlow 一块。
    if let Err(e) = host::startup_self_check() {
        eprintln!("LyFlow 不可用：{e}");
    }

    let cfg = HostConfig {
        workspace_root: Some(my_workspace()),   // 相对路径按它解析，逃逸就拒绝
        library_dirs: Some(Vec::new()),         // 这个宿主不要库算子
        scenes: Some(Arc::new(MyScenes::new())),
        hot_reload: false,
    };

    host::attach(tauri::Builder::default(), cfg)
        .invoke_handler(lyflow_lib::lyflow_handler![open_camera, close_camera])
        .run(tauri::generate_context!())
        .expect("启动失败");
}
```

`attach()` 做三件事：`manage(RunManager)`、`manage(Arc<HostConfig>)`、
一个 `setup`（初始化算子和可选的热重载 watcher）。库目录扫描和 Python 节点初始化共用一个后台维护窗口，`setup` 不等它们。
需要完整清单的宿主应先等 `get_library_status` 返回，再读 `get_manifest`。提前读可能缺少库算子或 Python 节点，清单更新时会收到 `manifest-updated`。
启动期间发起的运行排队，两个步骤结束后才开跑。

直接调用 Tauri 的 `save_as_library` 时，只有用户确认覆盖同 id 算子后才在 `meta` 里传 `overwrite: true`。
省略该字段或传 `false` 时，发现已注册的同 id 算子会拒绝保存，即使编辑器还没有收到启动后的完整清单。

`RunManager` 的抢占不阻塞（[ADR-0027](adr/0027-non-blocking-preemption.md)）：`run_graph` 立即返回新 runId，
被抢占的那个在后台算完它手上那个停不下来的算子，期间的请求只留最新一个。宿主自己的命令同样跑在主线程上的话，
也别在里面等一个 run —— 那会让整个窗口一起等。

> **剪贴板读取要宿主放行。** 参数菜单的「粘贴值」调 `navigator.clipboard.readText()`，WebView2 默认会弹一个
> 「想要查看复制到剪贴板的文本和图像」的框。宿主开窗口时加 `.enable_clipboard_access()`（LyFlow 自己的壳见
> `bridge/src/lib.rs` 的 `open_main_window`）就不弹了。Ctrl+V 粘节点读的是 paste 事件，不需要这个权限。
>
> **它占掉了 `Builder::setup`。** tauri 的 `setup` 是整份替换不是追加，所以宿主
> 要有自己的 setup 就别再调 `.setup()`，改成在自己那个里面调
> `lyflow_lib::host::setup(app.handle())`。

`lyflow_handler!` 把 LyFlow 的 39 条命令和宿主自己的命令合成一个
`invoke_handler`。它能跨 crate 是因为 `#[tauri::command]` 除了函数本身还发一对
`#[macro_export]` 的 `macro_rules!`，并在同一个模块里 `pub use` 了它们 ——
`lyflow_lib::commands::get_manifest` 这条路径对函数和对宏都解析得开，
而 `tauri::generate_handler!` 要的正是这个。宿主开了
`REMOVE_UNUSED_COMMANDS` 的话要把这些命令写进自己的 capability，
否则它们会在宏展开时被悄悄裁掉。

### 注入场景数据

前端点「运行」时把一个 `sceneId` 交给 `run_graph`（`TauriTransport` 已经在传了）。
Rust 侧据此找到宿主持有的采集会话，组装源节点的注入输出。[图级输出与注入](adr/0017-graph-outputs-injection-importers.md)

```rust
use std::collections::BTreeMap;
use lyflow_lib::host::{self, Cloud, SceneInputs, SceneProvider};

impl SceneProvider for MyScenes {
    fn scene_inputs(&self, scene_id: &str, graph: &lyflow_lib::GraphDoc, manifest: &serde_json::Value)
        -> Result<SceneInputs, String>
    {
        let frame = self.sessions.lock().unwrap()
            .get(scene_id).cloned()
            .ok_or("点云会话已失效，请重新读取一次")?;
        let mut by_port = BTreeMap::new();
        by_port.insert("cloud".to_string(), Cloud { xyz: frame.xyz, intensity: frame.intensity });
        let clouds = host::inputs_for_source_op(graph, manifest, "io.load_pcd", &by_port)?;
        Ok(SceneInputs { clouds, ..SceneInputs::default() })
    }
}
```

注入原生 Profile 的宿主同样实现 `scene_inputs`，一次返回同一帧的注入数据。这里 `session_profile` 取得宿主已保存的 `RunProfileInput`，包含描述符、有效性及原始索引。

```rust
use lyflow_lib::host::{self, SceneInputs, SceneProvider};

impl SceneProvider for MyProfiles {
    fn scene_inputs(&self, scene_id: &str, graph: &lyflow_lib::GraphDoc, _manifest: &serde_json::Value)
        -> Result<SceneInputs, String>
    {
        let mut profile = self.session_profile(scene_id)?;
        profile.node_id = host::source_node_id(graph, "profile.input")?.to_owned();
        profile.port = "profile".into();
        Ok(SceneInputs { profiles: vec![profile], ..SceneInputs::default() })
    }
}
```

1. **注入是整节点级的。** 注入替代源节点的计算，因此需要提供所有输出端口。
2. **按 op 找源节点，不按节点 id。** 节点 id 是图作者随手起的名字，用户在编辑器里
   重命名一个节点就该停产线的话，这个耦合太贵了。图里有 0 个或多个该 op 的节点都报错。
3. **注入数据参与 cacheKey。** 换一条轮廓或换一片云会使相关节点重新计算。

宿主通过 `scenes` 注册提供方后即可使用带 `sceneId` 的 `run_graph`。

### 路径与 workspace_root

`workspace_root` 是 `None` 时一切照旧：`path` / `graphPath` 原样用。LyFlow 自己的壳
走系统文件对话框，拿到的本来就是用户亲自选的绝对路径。

给了 `Some(root)` 之后，所有收路径的命令（`save_graph`、`load_graph`、备份四件、
`write_file_bytes`，以及 `graphPath` 推出来的 base dir）都走一遍解析：

| 前端给的               | 结果                                                |
| ---------------------- | --------------------------------------------------- |
| `graphs/a.lyflow.json` | `<root>/graphs/a.lyflow.json`                       |
| `./graphs/../a.json`   | `<root>/a.json`（先消 `.` 与 `..`，没逃出去就放行） |
| `../外面/a.json`       | 报错「路径逃出了工作区」                            |
| `D:/别处/a.json`       | 原样放行 —— 绝对路径是宿主自己的 webview 给的，可信 |

消 `.` 与 `..` 是纯文本的，不碰文件系统：`canonicalize()` 要求路径已存在
（`save_graph` 写的是还不存在的文件），而且在 Windows 上会带出 `\\?\` 前缀。

## 中文路径

core 的 DLL 里所有路径都按 UTF-8 处理。宿主 **exe** 要内嵌
`activeCodePage=UTF-8` 的 manifest（SDK 随附 `examples/lyflow-utf8.manifest`），
否则 PCL 的窄字符串文件 IO 会把 UTF-8 路径按本地代码页解释，
表现是「文件存在但报不存在」。DLL 上贴这个 manifest 无效。

## Rust 客户端

Rust 宿主用 crate `lyflow-client`（`crates/lyflow-client`），它是 `client.hpp` 的对应物：
**没有 build.rs**（不构建 core，也就不要求宿主装 CMake / Ninja / vcpkg），只依赖
`libloading`，core 同样是运行时按给定路径加载的 DLL。

```toml
[dependencies]
lyflow-client = { path = "…/LyFlow/crates/lyflow-client" }
```

```rust
use lyflow_client::{Core, RunHandle, RunSpec};

// 路径由宿主给 —— 安装布局里的 bin/，或自己构建的产物
let core = Core::load_from(Path::new("D:/lyflow-runtime/bin/lyflow_core.dll"))?;
core.self_check().map_err(|e| /* 算子描述不干净，拒绝启动 */ e)?;

assert_eq!(core.abi_version(), lyflow_client::ABI_VERSION);

// 顶层图参数：RunSpec 的 params_json: Option<&str>，或链式的 with_params_json
let spec = RunSpec::new(&graph_json, &run_id, &base_dir, &[])
    .with_params_json(r#"{"gapOffset": 0.12}"#);

// 回调在 core 的工作线程上收到每条事件的 JSON 文本，可能并发；它 panic 时只丢那一条事件
let run = RunHandle::start_with(Arc::new(core), spec, |event_json| println!("{event_json}"))?;
run.join();
```

`ABI_VERSION` 与 C++ 侧的 `lyflow::kClientAbiVersion` 是同一个产品版本字符串。轮廓 / 点云的运行时注入、
不阻塞的 `RunHandle`、三种 View 的取数，与上面 C++ 各节一一对应。

**进程级单例、DLL 路径解析与热重载不在这个 crate 里** —— 那三样是宿主自己的策略。
桥接层的那一份在 [`bridge/src/core_ffi.rs`](../bridge/src/core_ffi.rs)，它就是
`pub use lyflow_client::*` 再加上这三样，可以照抄。

## 前端编辑器（`@lyflow/editor`）

节点图编辑器本身是一个 React 组件，装法、peer 依赖、`Transport`、对话框注入、主题变量
见 [`packages/editor/README.md`](../packages/editor/README.md)，最小宿主是 `examples/host-react/`。
这里只记宿主最常要调的那几个 prop：

```tsx
<LyFlowEditor
  transport={transport}          // 必填：TauriTransport / HttpTransport / StaticTransport / 自己的实现
  dialogs={dialogs}              // 可选：打开/另存/确认对话框
  graphPath="D:/工作区/流程.lyflow.json"
  onDocChange={(doc, dirty) => …}
  theme={{ "--lyflow-accent": "#ff8a3d" }}
  animations={false}             // 可选：关掉画布动效，默认 true
  topologyLocked                 // 可选：锁住拓扑、只许调参，默认 false
/>
```

`animations`（默认 `true`）管画布上的全部动效（见[交互指南](interaction-checklist.md)）：节点进出场、
完成/出错的闪光与抖动、连线生长、运行时边上的数据流动、hover 反馈的过渡、自动布局的位置过渡。
设成 `false` 时这些一律直接落到终态，CSS 的循环与过渡也停掉，编辑器自己发起的「适配视图」这类视口动画也一步到位；编辑与执行的语义不受任何影响。
用户系统里设了「减少动态效果」（`prefers-reduced-motion: reduce`）时编辑器自己按 `false` 处理，
宿主不用判断。关掉之后信息不丢：正在流数据的边仍是一条静态高亮，running 的节点仍是蓝框加光。
适合的场景：录屏/截图要稳定的画面、远程桌面这类重绘很贵的环境、宿主页面自己有一套动效规范。
`examples/host-react/` 的宿主栏上有一个「动效」开关，就是这个 prop。

`topologyLocked`（默认 `false`）给「流程调试页」这类只许调参的页面：节点与连线不能增删改，不能换算子、
合成 / 解散 / 展开子图、静音，图参数与图级输出的结构也不能动；调参数、切配方、挪位置、运行、预览照常。
拦在编辑器的 graph store 里，快捷键、粘贴、右键、拖线走同一道关，被拦时弹「拓扑已锁定」；算子面板与算子搜索不出，
端口拖不出线。锁上时撤销栈清空。
完整的拦截清单见 [`packages/editor/README.md`](../packages/editor/README.md) 的 Props 一节。

**一页一个编辑器。** store 与 transport 都是模块级单例（[ADR-0018](adr/0018-editor-as-package.md)）：
同一页面挂两个 `<LyFlowEditor>` 会共用同一份文档与 store，后挂载的 `transport` 顶掉先挂的。
编辑器检测到第二个实例挂载时会 `console.error`，不再静默串台。要在一个宿主里切换多份图，
优先使用编辑器自带的工作流标签，或由宿主显式管理卸载与重新挂载；真正的实例隔离尚未实现。编辑器往 DOM 上挂的状态类（拖分栏时的
`lyflow-is-resizing`、拖动参数时的 `lyflow-param-dragging`）加在编辑器自己的根元素（`.lyflow`）上，
不碰宿主的 `body`。编辑器的类名都带 `lyflow` 前缀，qing-steel 样式由宿主引入一次，见
[`packages/editor/README.md`](../packages/editor/README.md) 的安装与「主题」两节。

**自己实现 `Transport` 时**，`runGraph(doc, graphPath, options)` 的 `options` 里多了
`isolate?: string[]` 与 `force?: string[]`（展开后的路径 id）：节点标题栏的运行按钮（单击 `targets`、
Shift+单击再加 `force`）与右键三项（运行到此 / 强制重算此节点 / 仅此节点）发的就是它们，语义见上面
「[部分运行](#部分运行targetsisolateforce)」。后端要做到的最小一条：isolate 的上游没有可用结果时
发一对 `run_started`（带 `isolate`）/ `run_finished`（`error.code = upstream_not_ready`、
`diagnostics[]` 每个缺结果的上游一条），不执行任何算子 —— 编辑器据此弹 warn 级 toast、把缺结果的上游
闪一下。`run_finished.attached[]`（R7 / V2）告诉编辑器哪些计划外节点的输出按新 runId 还取得到：带 targets
的运行收场时，带了这个字段，编辑器就把节点表里这次没有事件、又不在 attached 里的节点退回 idle；
不带（老后端）就全部照旧。`run_finished.attachedStale[]`（node-run 修订二）是当前键挂不上、从上一次完成的运行挂来
**旧**结果的那些：编辑器同样留着（仍 done、画过期虚线框、输出取得到）；后端不做这一步就不发它，这些节点退回 idle。不认识这个字段的老后端会把它当成普通的全图运行，所以宿主换 core 时要一起换。
HTTP 契约里对应 `POST /lyflow/run` 信封的 `isolate` / `force` 字段（[http-transport.md](http-transport.md)）。
