# 算子包

算子包让**算法留在自己的仓库/目录**，但和平台自带的算子一样注册进 LyFlow 的注册表。
为什么不是运行时插件 DLL、不是库算子，见 [ADR-0013](adr/0013-op-packs-static.md)。

一句话：包提供源文件与链接库，LyFlow 在构建期把它们编进同一个 `lyflow_core.dll`。

本页描述当前机制。能力/场景重新分层见[目标边界](operator-package-boundaries.md)、[逐算子清单](operator-package-audit.md)和[迁移计划](operator-package-migration-plan.md)。M1 新增的 `std-profile` 提供显式数据适配；M2 新增可静态链接的[公共内核](public-kernels.md)和 `std-metrology`，M3 提供原生Profile处理链与 `solutions/dts` 场景试点，见[DTS迁移指南](dts-profile-migration.md)。M4b新增公共选择/稳健拟合/度量与来源绑定，见[公共Profile契约](profile-public-operators.md)；涂胶场景由 `solution-glue` 提供，图像响应、卡尺候选、颜色打分与模板定位归 `std-image`。

包有两类，机制**完全相同**，只是从哪儿找到它们不一样：

|          | 仓库内的包                                                                                  | 外部包                                                 |
| -------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| 在哪     | 引擎仓的 `packs/*` 和 `solutions/*`                                                                          | 任意目录                                               |
| 怎么加入 | `LYFLOW_STD_PACKS`（默认 ON）自动扫，`LYFLOW_PACKS` 按**包名**点名                          | `LYFLOW_OP_PACKS` 按**目录**显式列出                   |
| 注册顺序 | 在 core 的透传和调度算子之前                                                               | 在 core 的透传和调度算子之后                          |
| 例子     | `packs/std-pointcloud`、`packs/std-ml`、`packs/std-image`、`solutions/gap`、`solutions/dts` | 任何自己写的包                                         |

core 本身提供 `util.reroute`、`flow.fallback`、`flow.select`
（后两个是 [ADR-0016](adr/0016-error-as-value-and-lazy-ports.md) 的调度原语）——
不链接任何第三方库（[ADR-0014](adr/0014-std-as-pack-core-zero-dep.md)）。

仓库内的包不一定默认编：每个包在 `lyflow_op_pack()` 里声明 `DEFAULT ON|OFF`。

| 包               | 版本   | DEFAULT | 算子                                                                                             | 依赖                                                                                |
| ---------------- | ------ | ------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| `std-value`      | 0.2.0  | ON      | 16项数值、逻辑、列表与受限表达式                                                                 | core与标准库                                                                        |
| `std-geometry`   | 0.9.0  | ON      | 几何、位姿、坐标变换、刚体关系与三维约束构造，含可选的工作空间读取                                                 | geometry-kernel、原生契约与标准库，工作空间读取使用 workspace-io / yaml-cpp                                 |
| `std-metrology`  | 0.5.0  | ON      | 7项标定/轮廓度量，含点线面差、圆间隙与两点位移                                                   | metrology-kernel、原生契约与标准库，无PCL/OpenCV/ORT                                |
| `std-profile`    | 0.6.0  | ON      | 17项轻量能力，可选后端增加半径滤波与2项稳健拟合；[契约](profile-public-operators.md)             | 轻量无PCL/CV/ORT；稳健拟合显式选择PCL公共后端                                       |
| `std-pointcloud` | 0.7.0  | ON      | 点云 / 拟合 / 配准 / 编辑算子                                                                | 当前整包链接PCL及CPU匹配后端；逐算子依赖见审计                                      |
| `std-ml`         | 0.4.0  | ON      | YOLO、YOLOX 及 OCR 的 Tensor 解码、`ml.onnx_run`                                                 | 解码使用原生数据契约，`ml-runtime` 使用 ONNX Runtime                                                                        |
| `std-image`      | 0.14.0 | ON      | 图像处理、标定、识别适配、深度投影、响应与候选测量（[图像包](../packs/std-image/README.md)） | 当前整包携带OpenCV及识码/字典后端；逐算子依赖不同，正式固定版本见部署文档 |
| `solution-glue`  | 0.5.0  | **OFF** | 13项示教与搜索、跟踪、场景卡尺、断胶和判定（[README](../solutions/glue/README.md)）                | `std-image`、OpenCV 支持和几何核，无 PCL/ORT                                            |
| `solution-gap`   | 0.3.0  | **OFF** | `gap.*` 原生场景、StandardGap 导入器与片段                                                                | 基础PCL；模板、模型、导入能力按模块启用                                          |
| `solution-dts`   | 0.3.0  | **OFF** | 5 项 `dts.*` 胶条面差场景节点；公共处理已迁出                                                     | 公开Profile/度量核；编译期Eigen5.0.1，不链PCL/CV/ORT                                |

## 使用发布包与自定义原生组合

公共工具使用已恢复 SDK 的算子集合，运行 `lyflow manifest` 查看当前 DLL 提供的节点和版本。完整发行的包和模块由[引擎发行清单](https://github.com/STL-TECHNOLOGY/lyflow-engine/blob/main/packaging/release.json)声明。

自定义原生组合在引擎仓中配置和构建。以下变量传给该仓的 CMake，下文的原生源码路径均从引擎仓根目录解析。Windows 准备步骤见[引擎指南](https://github.com/STL-TECHNOLOGY/lyflow-engine/blob/main/README.md)。

| 变量               | 值                   | 默认 | 语义                                                                                                                                                 |
| ------------------ | -------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LYFLOW_STD_PACKS` | `0` / `1`            | `1`  | `1`：扫描 `packs/*` 与 `solutions/*`，`DEFAULT ON` 的全编。`0`：**纯平台构建**，`packs/*` 里只编被 `LYFLOW_PACKS` 点名的                             |
| `LYFLOW_PACKS`     | 分号分隔的**包名**   | 空   | 按声明身份点名仓库内的包。`LYFLOW_STD_PACKS=1` 时用来打开 `DEFAULT OFF` 的包；`=0` 时是唯一的编包途径，点名了就编，`DEFAULT ON` 的标准包也一样要点名 |
| `LYFLOW_OP_PACKS`  | 分号分隔的**目录**   | 空   | 仓库外的包，显式列出。不受上面两个开关影响 —— 列了就编                                                                                               |
| `LYFLOW_MODULES`   | 分号分隔的**模块名** | 空   | 显式请求公共后端能力；不注册额外算子包，不代替`LYFLOW_PACKS`。包声明的可选模块只有进入实际模块闭包后才启用                                           |

M2 先读取仓库内包的 `lyflow_pack_dependencies.cmake` 声明，再按选择计算模块依赖闭包；只有启用的包才加载 `lyflow_op_pack.cmake` 和创建对象库。第三方发现集中在模块 setup 中，未启用的 PCL/OpenCV/ORT 模块不会执行查找。缺模块、缺显式包依赖、重复声明和依赖环均在配置阶段拒绝，不依靠目录字母序猜测提供方。

`OPTIONAL_MODULES` 只声明包可以使用的后端。显式请求或其他包依赖的模块会进入实际构建集合。

### 只编某一个仓库内的包

纯平台构建之上再点名，就得到「core + 这一个包」：

```powershell
python scripts/fetch-profile-math-deps.py --output-dir build/profile-math-deps
cmake -S core -B build-dts -G Ninja `
  -DLYFLOW_STD_PACKS=0 "-DLYFLOW_PACKS=solution-dts;std-profile;std-metrology;std-geometry" -DCMAKE_BUILD_TYPE=RelWithDebInfo
cmake --build build-dts --target lyflow_core lyflow-core-tests
```

`solution-dts` 显式依赖三个公共能力包；Eigen只参与编译期，不引入PCL/OpenCV/ORT运行时。SDK携带静态内核与相应许可。旧包名 `dts` 已退役，配置时会提示新的选择，不作为隐藏别名继续启用。

场景包声明的 `PACKS` 依赖须显式一同选择。宿主通过预编译 SDK 加载已经选定的原生组合。

## 一个包长什么样

```
mypack/
  lyflow_op_pack.cmake     # 必须叫这个名字
  ops/
    register.cpp           # 定义 lyflow::packs::mypack::registerPackOps
    foo.cpp
  tests/
    test_foo.cpp           # 可选
  README.md
```

放进本仓库 `packs/` 下就是标准包，别的一切不变。`packs/std-pointcloud` 是现成的样板。

### lyflow_op_pack.cmake

CMake 在 include 这个文件之前会把 `LYFLOW_PACK_DIR` 设成包目录的绝对路径。
文件里只需要调一次 `lyflow_op_pack()`：

```cmake
file(GLOB MYPACK_SOURCES CONFIGURE_DEPENDS "${LYFLOW_PACK_DIR}/ops/*.cpp")

lyflow_op_pack(
  NAME         mypack                     # 注册函数的命名空间，必填
  VERSION      0.1.0                      # 进 manifest 的 pack 字段，可选
  DEFAULT      ON                         # 仓库内的包默认编不编，可选（默认编）
  SOURCES      ${MYPACK_SOURCES}
  TEST_SOURCES "${LYFLOW_PACK_DIR}/tests/test_foo.cpp"
  PCH          "${LYFLOW_PACK_DIR}/ops/mypack_pch.h"
  INCLUDES     "D:/somewhere/include"
  LINK         lyflow_pcl_support "D:/somewhere/lib/mylib.lib"
  DEFINES      MYPACK_SOMETHING=1
  OPTIONS      /wd4996
)
```

| 关键字                | 作用                                                                                                                                                                 |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NAME`                | 必填。注册入口是 `lyflow::packs::<NAME>::registerPackOps(Registry&)`。带连字符的名字先过一遍 `MAKE_C_IDENTIFIER`：`std-pointcloud` → `lyflow::packs::std_pointcloud` |
| `VERSION`             | 可选。manifest 里每个算子的 `pack` 字段是 `名字@版本`，不给版本就只有名字                                                                                            |
| `DEFAULT`             | 可选，只对 `packs/*` 里的包生效。`OFF` 时要 `LYFLOW_PACKS=<名字>` 才编。宏会把结果写回 `LYFLOW_PACK_ENABLED`，包在调用之后读它决定要不要检查依赖、拷 DLL             |
| `SOURCES`             | 编进 `lyflow_core`（以及 dump-manifest 与测试 exe）                                                                                                                  |
| `TEST_SOURCES`        | 追加到 `lyflow-core-tests` 这一个 doctest 目标，不另起 exe                                                                                                           |
| `PCH`                 | 包的预编译头。领域包往往每个 TU 都拖一遍 PCL + Eigen + 领域头，不预编译一次增量重建要十秒，热重载就跟不上手                                                          |
| `INCLUDES`            | 追加到包的 include 路径（core 自己的 include 已经在里面）                                                                                                            |
| `LINK`                | 追加到 `lyflow_core` 与两个 exe 的链接库。要 PCL 就写 `lyflow_pcl_support`（见下）                                                                                   |
| `DEFINES` / `OPTIONS` | 只作用于包自己的 TU                                                                                                                                                  |

**每个包一个对象库**，所以每个包可以有自己的 PCH，互不干扰
（ADR-0014 之前是全局只能有一份，两个包给了不同的 PCH 会 `FATAL_ERROR`）。

包的 TU 带上了 core 的 include 与 `/EHsc /W4 /permissive- /utf-8 /bigobj`，
外加一组针对第三方头的告警屏蔽（PCL/Eigen 的噪声不是包作者能修的）。
**PCL 的 include 不再自动有** —— 要它就 `LINK lyflow_pcl_support`。

### 随包的片段（M8b）

片段（m8-plan L14）是一组节点 + 边 + 对外端口提示，编辑器里拖到画布或双击就插进来（带自动连线的粘贴，
插完是普通节点）。包随附的片段放在包目录下：

```
mypack/
  snippets/
    measure-skeleton.lyflow-snippet.json   # 一份一个文件，格式见 schema/snippet.schema.json
```

- **文件格式**：`*.lyflow-snippet.json`，`{ schemaVersion: 1, id, label, category?, doc?, nodes, edges, ports? }`。
  节点与边的写法与 GraphDoc 相同（`params` 稀疏、`ui.position` / `ui.title`），id 只在片段内唯一；
  `ports.inputs` 列插入时要自动连线的输入（可以是可选输入，例如结果汇总的 `rois`），`ports.outputs` 只作说明。
- **扫描**：构建时由包自己的 `lyflow_op_pack.cmake` 把 `snippets/*.lyflow-snippet.json` 按字节编进包
  （写成十六进制数组，不受 MSVC 字符串字面量长度限制，也不经过源文件编码；文件一改就重新 configure），
  注册时逐份 `Registry::addSnippet(parseSnippet(text, source))`。写法照抄 `solutions/gap/lyflow_op_pack.cmake`
  与 `solutions/gap/ops/snippets.cpp`。这样片段跟着包走：包没编进来，它的片段也不会出现在面板里。
- **自检**：启动自检与 `lyflow manifest --check` 查片段里的算子都注册了、参数名认得、边两端的端口存在
  且类型接得上、对外输入没在片段里接边。
- **用户片段**不在包里：桌面宿主扫 app data 下的 `snippets/` 与 `LYFLOW_SNIPPET_DIRS`（分号分隔），
  同 id 时用户的覆盖包里的。

### 包之间的顺序

仓库内包提供独立的依赖声明，例如：

```cmake
lyflow_pack_dependencies(NAME mypack DEFAULT ON MODULES geometry-kernel)
```

`MODULES` 是共享目标依赖，`PACKS` 是必须显式启用的算子包依赖。配置器先拓扑排序并创建模块，再注册所选包，不再维护“优先 include 哪个包”的表。外部包可提供同名声明文件；没有声明的旧外部包仍走兼容路径，新增共享依赖应使用声明式入口。后端模块实现位于 `core/cmake/backend-modules.cmake`，公共静态核位于 `core/cmake/kernel-modules.cmake`。只供某个仓库内包使用的模块（如 solution-gap 的 `gap-*`）放在该包目录的 `lyflow_modules.cmake`，配置器扫描包目录时一并读取，core 不再列出它们的源码。

### 要 PCL 的包

共享模块 `pcl-support` 集中执行 `find_package(PCL)` 并创建静态目标 `lyflow_pcl_support`：适配源码、include 目录、PCL 的库及针对 PCL/Eigen 头的告警屏蔽都在其中。包先声明该模块，再链接此目标，不要重复发现后端。

它同时把 `packs/std-pointcloud/include/` 挂上，所以链了它的包可以直接
`#include "lyflow_pcl/adapter.h"`（LyFlow 点云 ↔ `pcl::PointCloud` 的唯一转换点，
ADR-0005）与 `#include "lyflow_pcl/pcl_path.h"`（中文路径下喂给 PCL 的窄字符串）。

### 要 2D 量测算法的包

共享模块 `pointcloud-algorithms` 提供静态目标 **`lyflow_std_algo`**，依赖 `pcl-support` 并将 `packs/std-pointcloud/algo/` 挂成 include 根；现存拟合/轮廓算法仍处于该目录，后续按方法和数据契约迁移，不把它称为已完成的轻量轮廓核。匹配适配 `p2_matching.cpp` 单独由 `matching-pointcloud` 模块承载，继承 `matching-cpu` 的编译和链接要求，避免 gap 的点云算法依赖携带全局匹配后端：

```cpp
#include "algo/fit2d.h"    // fitLine2D / fitAxisLine2D / fitCircle2D / fitCircleFixedRadius2D
#include "algo/icp2d.h"    // Icp2D 类
#include "algo/crop2d.h"   // insideBox2D / cropBox2D（open 是严格开区间）
#include "algo/profile_geometry.h"  // estimateProfileNormals
#include "algo/cloud2d.h"  // Cloud2D = pcl::PointCloud<pcl::PointXYZRGB>、toCloud2D
```

这些函数都在 `lyflow::std_pc` 命名空间里，吃的是 `pcl::PointXYZRGB` 的云。
领域包**不要再抄一份拟合**：`solutions/gap` 就是靠它把 `GapUtils.cpp` 里的
直线/圆拟合、ICP、盒裁剪整段删掉的。

### 注册入口

```cpp
// ops/register.cpp
#include "lyflow/registry.h"

namespace lyflow::packs::mypack {

void registerFoo(Registry& r);   // 每个算子一个，写法与内置算子完全相同

void registerPackOps(Registry& r) {
  registerFoo(r);
}

}  // namespace lyflow::packs::mypack
```

算子本身怎么写和内置算子没有任何区别 —— `OperatorDesc` + 一个
`Status compute(const Inputs&, const ParamView&, Outputs&, ExecContext&)`，
约定见 `core/README.md`「写 compute 时的约定」。
`Registry::validate()` 对包里的算子和内置算子一视同仁，
所以 `lyflow-dump-manifest --check` 会把包作者的笔误一起挡下。

## 输出端口契约

**算子声明过的每一个输出端口，`compute` 都必须写。**少写一个，执行器在该节点上报
`output_not_written`（错误里带端口名），而不是让下游收到一个空 `Data` 再报「上游没有产出」。

```cpp
op.outputs = {
    Port{"gap", "Measurement", "Gap", "间隙。", true},
    Port{"flush", "Measurement", "Flush", "面差。", true},
};
```

这两个端口在**每一条**返回 `Status::Ok()` 的路径上都要 `outputs.set(...)`。
「这次算不出来」不是不写的理由 —— 写一个 `ok=false` 的 `Measurement`、一个空点云、
一条没有端点的直线，都比不写强：下游至少能判断，而不是整条链崩在一个 `output_not_written` 上。

`Port.required` **只对输入有意义**。它说的是「这个输入端口必须连上」，
放在输出端口上不会让那个输出变成可选 —— 输出端口没有「可选」这回事。
真的可能没有的东西，要么如上给一个明确表示「无效」的值，要么干脆别声明这个端口。

（静音节点是唯一的例外：`bypass` 的节点找不到可透传的源时输出是空的，报错留给下游。）

## 约束写在哪里

算子的约束只有三个去处，**不写成给人读的散文**：

| 约束依赖什么                                                                                 | 写在哪                                      | 什么时候报                             |
| -------------------------------------------------------------------------------------------- | ------------------------------------------- | -------------------------------------- |
| 只依赖参数与连接关系（「`dirMode` 不是 `free` 就必须接 `refLine`」「半径上限不能小于下限」） | `OperatorDesc::validate`                    | 加载期，`buildPlan` 里，图根本跑不起来 |
| 数据到达端口时就能核对的数值不变量（点数、有限性、张量形状、Record 类型）                    | 端口 `contract`（下一节）                   | 输入绑定时，第一帧                     |
| 依赖数据内容的（弧太短、内点太少、截取没生效）                                               | 运行期信号：quality 字段、warn 日志、错误值 | 运行期，每帧                           |

用法说明（「这个旋钮什么时候该开」「有哪个更合适的替代算子」）写进 `op.doc` 或对应参数的 `doc`。

### 加载期校验（`validate`）

`OperatorDesc` 上可选的 C++ 函数指针，不进 manifest JSON：

```cpp
using ValidateFn = std::vector<lyflow::Issue> (*)(const lyflow::ParamView& params,
                                                  const std::set<std::string>& connectedInputs);

struct Issue {            // lyflow/status.h
  Severity severity;      // Error / Warning
  Status status;          // code 通常是 bad_param；paramPath / portName 用来定位
};
```

它是**纯函数**，只看两样东西：解析后的参数（已合并默认值与绑定值，包括子图提升参数与顶层图参数
写进来的值）和已连接的输入端口名集合。**不给任何数据** —— 点云、上游输出一概拿不到；
需要看数据才能判断的，就不属于这里。

```cpp
std::vector<lyflow::Issue> validateFitLine(const lyflow::ParamView& params,
                                           const std::set<std::string>& connected) {
  std::vector<lyflow::Issue> issues;
  if (params.choice("dirMode") != "free" && connected.count("refLine") == 0) {
    issues.push_back(lyflow::Issue::error("bad_param", "dirMode 不是 free 时必须接 refLine",
                                          "dirMode", "refLine"));
  }
  return issues;
}

op.validate = &validateFitLine;
```

`buildPlan` 在参数解析与连边之后对每个节点调用它：

- **error** 进 `Phase::Validate` 的诊断，该节点无效，plan 被阻断 —— `lyflow validate` 非零退出，
  `lyflow run` 在任何节点开始执行之前就失败。`phase` 由 `buildPlan` 统一写成 `validate`，钩子里写什么都不算数。
- **warning** 出现在 `lyflow validate` 的诊断数组里（`severity: "warning"`），运行时走 warn 日志通道，
  不阻断执行。

规矩：**只依赖参数与连接关系的检查写在 `validate` 里，`compute` 里不再保留一份副本。**
两处判断同一个错误，迟早会不一致。

## 端口契约

有一类约束是一个能在**数据到达端口的那一刻**就核对的数值不变量 ——
「这必须是 1280 个点」「这个张量必须全是有限值」。这类约束写进端口的 `contract`（[ADR-0024](adr/0024-port-contracts-four-kinds.md)），第一帧违反就报，
不用等到下游某个算子因为形状不对而拟合失败，再倒回来 grep 是谁定的这条规矩。

只有四种键，四行例子：

```jsonc
"contract": { "elementCount": { "eq": 1280 } }       // 点云恰好 1280 个点；Indices 是下标个数
"contract": { "finite": true }                        // 坐标 / 张量元素 / 测量值不能有 NaN、Inf
"contract": { "shape": [2, -1, 1280] }                // 张量形状，-1 = 这一维随便
"contract": { "recordType": "GapLabels" }             // Record 的 type 字串必须是这个
```

`elementCount` 可以写 `{ "min": n }` / `{ "max": n }` / 两者都写，但不能跟 `eq` 混用。

什么时候该写：**能写成这四种之一的数值不变量就写**（点数、有限性、张量形状、Record 类型）。
判断标准很直接：这条约束能不能在值到达端口的那一刻，不看语义地、只用一个数字或一个布尔值核对完？
能就是契约；只看参数与连接关系就能判的是 `validate`；都不是的，做成运行期信号（quality 字段、
warn 日志或错误值）。

C++ 侧的写法（`core/include/lyflow/manifest.h` 里的辅助函数，因为 `Port` 是聚合初始化、
尾部字段要么全填要么不填，这两个函数省得每个算子都重写前面几个 `false`/`0`）：

```cpp
op.inputs = {
    withContract(Port{"primary", "PointCloud", "Primary", "Master 剖面，1280 槽。", true},
                 {{"elementCount", {{"eq", 1280}}}}),
};
op.outputs = {
    withExample(Port{"quality", "Record", "Quality", "GapQuality。", true},
                {{"kind", "Record"}, {"type", "GapQuality"},
                 {"data", {{"inlierCount", 812}, {"ok", true}}}}),
};
```

违反时长什么样：该节点 `error`，`code` 是 `contract_violation`，`message` 带期望与实际
（例如「元素数应当是 1280，实际是 1230」），`portName` 指向那个输入端口；同一条违反同时进
run summary 的 `contractViolations`（`{ node, port, expected, actual }`，见
[ADR-0022](adr/0022-run-summary-as-core-output.md)）。静音节点的透传与流过 `acceptsError`
端口的 Error 值不检查 —— 前者只是搬运，后者流的是失败本身。没声明契约的端口一次遍历都不做，
默认零开销。

gap 包是第一个用上它的：20 个输入端口声明了契约。第一条就是空槽 bug 那个真实案例 ——
`gap.profile_tensor` 的两片输入剖面 `elementCount.eq = 1280`。**它刻意没有声明 `finite`**，
虽然 m6-plan §3 原本是这么写的：这个算子要的恰恰是**保留了 NaN 空槽**的原始剖面
（`load` 时把 `dropNonFinite` 关掉），声明 `finite: true` 会把它唯一正确的输入判成违反。
契约照源码写，不照计划写。

另一批值得看的是 `gap.result_bundle`：六个 Record 入口（`fits` / `fitBase` / `fitRef` /
`cropStatus` / `alignment` / `fallback`）各声明了 `recordType`。那个算子原本是 duck typing 的
—— 接错一份 Record 不报错，只会让 bundle 里对应的那几格悄悄空着，而 bundle 正是业务侧写
`results.csv` 的唯一来源。这类「静默的空格」正是契约最该拦的东西。

核对当前状态：`lyflow manifest | jq '[.operators[].inputs[] | select(.contract)] | length'`。

顺带一提端口 `example`（上面 `withExample` 那半段）：它跟 `contract` 是两件不同的事 ——
`example` 不参与任何校验，只回答「这里长什么样」。Record 端口只有一个 `type` 字串的话，
「`data.inlierCount` 到底存不存在」得翻算子实现才知道；一份从真实 run 裁出来的样例就够消掉
这一次试错。不上 JSON Schema 是因为那份 schema 的维护成本现在不值。

## 端口类型

包**不能**往类型表里加类型 —— 前端要在不知道任何包的前提下给端口着色、
在 3D 视图里叠画几何。core 已经有六种 2D 量测域的通用载荷，外加一个给推理用的 `Tensor` 与第二个数据域 `Image`：

| 类型          | 载荷                                                                                                              | 3D 视图                                                                |
| ------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `Box2D`       | min/max 两角，米                                                                                                  | 画成矩形框                                                             |
| `Line2D`      | 过一点 + 单位方向，可选带两端点                                                                                   | 画成线段（无端点时按视图尺度画一条长线）                               |
| `Circle2D`    | 圆心 + 半径                                                                                                       | 画成圆                                                                 |
| `Point2D`     | 一个点                                                                                                            | 画成十字                                                               |
| `Measurement` | 值 + 单位 + ok + 消息 + 判定 + 上下限                                                                             | Inspector 的「输出」一栏                                               |
| `Record`      | 带类型标签的 JSON                                                                                                 | Inspector 里显示 JSON                                                  |
| `Tensor`      | 形状 + float32 数据，行主序                                                                                       | 连线查看器画成图像；Inspector 与预览里显示形状与 min/max/mean          |
| `Image`       | 宽 × 高 × 通道（1/3/4，RGB(A) 顺序）、位深 u8/u16/f32，行主序、通道交错（[图像包](../packs/std-image/README.md)） | 连线查看器按级别取、可缩放、悬停读像素；Inspector 显示尺寸与逐通道均值 |

领域专有的结构走 `Record`：`Record{ type: "GapAlignment", data: {...} }`。
加一个领域结构因此不用改 core，代价是它在图上只是一团 JSON，没有专门的可视化。

这些值经 `Data::valueJson()` 出现在三个地方：
`lyflow_output_info` 的 `value`、执行事件 `node_state.stats.outputs[].value`、
以及前端的 Inspector 与 3D 叠画。非有限的数写成 `null`（JSON 没有 NaN）。

## 单位

内置算子的长度参数一律是**米**，与点云同单位。包可以自己选（比如
`gap.*` 用毫米，与它的 YAML 配置一致），但要在参数的 `unit` 字段里写清楚，
并在算子内部换算 —— 端口上流动的几何值必须是米，否则叠画会错一千倍。

## 验证

在引擎仓运行原生构建、包测试和 ABI 检查，见[原生测试地图](https://github.com/STL-TECHNOLOGY/lyflow-engine/blob/main/docs/testing.md)。公共工具恢复该版本的 SDK 后运行 `pnpm check`，检查桥接、编辑器和 MCP 的消费路径。见[公共测试地图](testing.md)。
