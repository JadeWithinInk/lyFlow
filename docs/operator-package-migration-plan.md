# 算子边界迁移计划

状态：M1–M6 已合并。[M7 退役与统一交付](#m7-退役与统一交付)已实现，待合并。

参见[目标边界](operator-package-boundaries.md)、[逐算子清单](operator-package-audit.md)及[机器清单](operator-package-audit.json)。M0–M7 为本次架构迁移波次，与既有能力补齐计划 P0/P1/P2 的优先级编号无关。

## 实施进度

| 波次  | 当前状态                                                    | 证据入口                                                                                                                                    |
| ----- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| M0    | 分包规划与完整清单已合并                                    | [PR61](https://github.com/JadeWithinInk/lyFlow/pull/61)                                                                                          |
| M1    | 已合并：原生Profile、版本化标定、显式图适配与跨宿主接口     | [PR62](https://github.com/JadeWithinInk/lyFlow/pull/62)、[数据契约](profile-data-contract.md)、[宿主协议](profile-host-protocol.md)              |
| M2    | 已合并：公共静态内核、声明式模块与三项算子归属调整          | [PR63](https://github.com/JadeWithinInk/lyFlow/pull/63)、[公共内核](public-kernels.md)                                                           |
| M3    | 已合并：公共Profile链、DTS场景v2、显式旧图升级、CLI/SDK交付 | [PR64](https://github.com/JadeWithinInk/lyFlow/pull/64)、[图迁移](dts-profile-migration.md)、[原生Profile示例](../examples/m3-native-profile.md) |
| M4a   | 已合并：稳健拟合公共核、可选模块及独立SDK消费               | [PR65](https://github.com/JadeWithinInk/lyFlow/pull/65)                                                                                          |
| M4b   | 已合并：10项公共算子、原生来源绑定与旧Gap薄适配             | [PR66](https://github.com/JadeWithinInk/lyFlow/pull/66)、[公共算子契约](profile-public-operators.md)                                             |
| M4c   | 已合并：Gap原生场景、模板/模型、Bundle及显式图升级          | [PR67](https://github.com/JadeWithinInk/lyFlow/pull/67)、[Gap原生迁移](gap-profile-migration.md)                                                 |
| M4d   | 已合并 | [M4d 收敛切片](#m4d-收敛切片) |
| M5    | 已合并 | [M5 切片及验证](#m5-glue-拆分)、[标定连线迁移](glue-integration.md#迁移旧标定连线) |
| M6    | 已合并 | [M6 切片与规则](#m6-标准算子职责拆分) |
| M7    | 已实现，待合并 | [场景职责、退役与统一交付](#m7-退役与统一交付) |

M1 提升产品/ABI 至 1.4.0。M2 交付公开静态 SDK（geometry/metrology 内核）。M3 交付公共 Profile 链与 solution-dts。M4a–M4c 交付稳健拟合公共核、公共 Profile 选点/拟合/度量节点及 solution-gap。各发行系列的版本号与 ABI 规则以[发包契约](deployment/packaging.md)为准。

## 迁移原则

M1–M4c 的实现暴露出几类系统性膨胀：迁移规则写进 core 并在每次加载时运行、旧实现等到最后才退役、同一不变量逐层重复校验、无消费者的来源元数据、以源码指纹和合并凭证充当验收证据。以下原则对 M4d 起的所有切片生效，与旧表述冲突时以本节为准。

1. **图迁移离线一次完成。** 旧图升级只由 `lyflow migrate` 显式触发并写回文件；GraphDoc 不携带活动升级请求，加载与执行路径不运行升级。读到遗留的 `contractUpgrade` 或已退役算子时只给出可操作诊断（提示运行 `lyflow migrate`），不在内存中改图。
2. **迁移规则归场景包所有。** 某个 solution 的旧 ID 白名单、参数改名与单位换算写在该 solution 内，通过迁移注册接口挂载；core、bridge、编辑器不出现任何 solution 算子 ID 或业务常量。同一规则只实现一份，其他宿主调用它而不是各自重写校验。
3. **等价性按容差 + 场景金标准验收。** 默认以声明的数值容差和真实场景基准帧证明行为不变。只有在清单中逐项写明理由的项才要求逐位一致；不为逐位一致保留 float/double 两份核或旧算法分支。
4. **随切片退役。** 一个切片替代了旧实现，就在同一切片删除旧注册、旧源文件、适配壳及其测试。不允许留下未编译的源文件、未被调用的注册函数、同一 ID 的两份注册，或只为旧路径存在的参数分支。M7 处理本轮明确列出的场景边界和退役项，并验收统一发行产物。
5. **校验只做一次。** 执行器已保证的事项（端口类型、Profile 合法性、枚举取值、参数类型与范围）算子内不重复；内核只校验自身输入不变量。不对算子刚生成的结果再做哈希或逐槽比对来"自证"。
6. **元数据必须有消费者。** 新增的来源、上下文或质量字段须写明读取方（编辑器、宿主、下游算子或测试以外的 SDK 消费者）。没有消费者的字段不进入端口契约；为保持旧输出结构而填占位值、重复值的字段在下一个契约版本删除。
7. **分层不倒置。** core（含 `core/cmake`、`core/tests`）不编译、不引用 `solutions/` 下的源码与测试；场景测试放在对应 solution 内。
8. **验收证据不入库。** 清单只记录 `id → currentPack / targetPack / action / wave`；源码指纹、行号、PR 号、CI run、审查回执等写在 PR 描述里，不写进仓库文件、脚本或测试。CI 只用实际 manifest 核对 ID 全集与包归属。
9. **测试按 [测试约定](testing.md)。** 在能覆盖行为的最低一层测；release/e2e 层不断言算法数值；同一判据不在内核、包、SDK 三层重复；fixture 不保存仅 id/name 不同的变体；不写拿 fixture 自身字段比常量的自证断言；增删测试同步更新测试地图。

## 波次与完成门槛

| 波次                  | 交付                                                                                             | 前置条件               | 完成门槛                                                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------ | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| M0 清单及依赖基线     | 251 项原生算子、7 项 Python 示例、包/模块依赖、附属资产、调用方地图                              | 当前源码与导出描述核对 | ID 无遗漏/重复；每项有唯一主归属与目标；清单静态检查通过                                                                                 |
| M1 公共契约与迁移机制 | Profile/frame/unit/order/validity 方案、Record/Bundle所有权、显式数据适配、版本及图迁移夹具      | M0                     | 不能混用毫米和米、不能丢槽/索引/身份；DTS旧几何毫米数值却标Meter须按来源/版本迁移；不同宿主采用同一迁移语义；新增ABI能力有同步客户端方案 |
| M2 轻量公共核         | 可独立链接的几何、位姿/Record校验、度量定义和质量核；公开内部接口；声明式模块依赖基础            | M1                     | 无PCL/CV/ORT构建通过；不再跨包引用私有ops头；几何关系与测量业务定义分开；方法和错误边界不变                                              |
| M3 轮廓与DTS试点      | std-profile、std-metrology最小可用链；DTS公共算子迁出、其余进入solution-dts；可执行图迁移        | M2                     | DTS的mm/XZ到公共m/平面适配显式；旧Meter标签不能作为真实米制证据；相邻列、NaN/缺样、重叠面、符号与退化回归；轻量交付及独立宿主验收通过    |
| M4 gap拆解            | 公共选点/轮廓/度量能力、场景节点与模型/模板模块；Bundle/导入器/图升级                            | M3                     | 双头1280槽模型协议保留；RANSAC/先验/回退在容差内不漂移；旧积木与细粒度图迁移等价；各路径依赖闭包明确                                     |
| M4d 收敛              | 迁移离线化并移出core、死代码与重复校验清理、来源元数据收缩、清单与测试瘦身                       | M4c                    | 满足全部[迁移原则](#迁移原则)；除切片中列明的契约变化外行为不变；生产代码净减少                                                          |
| M5 glue拆解           | 通用颜色/响应/路径/卡尺→image或geometry；胶路语义→solution-glue；图像采样与度量核分离            | M4d                    | 示教/自由搜索、边缘选择、对比模型、缺胶/断胶/无效测量行为不混；颜色/卡尺链不附带ORT/PCL；旧glue实现随切片删除，不新增运行时图升级        |
| M6 标准算子职责拆分 | 将独立的测量、判定及结果应用交给可分别连接的节点，整理单一职责算子的注册归属 | M4d、M5 | 原图可离线迁移，拆后的上游结果可单独使用或接不同下游，正式包覆盖原有使用场景。见 [M6 切片](#m6-标准算子职责拆分) |
| M7 退役与统一交付 | 上提通用窗口与观测，拆开测量和场景策略，退役历史入口；保留三个场景包，统一发行 | M6 | 标准节点能独立使用；同一安装产物运行三个场景的代表图，已退役 ID 缺席，Agent 搭建的新图通过样本验证。见 [M7 计划](#m7-退役与统一交付) |

每个波次按可独立验证的调用链交付。M5 进行期间可先做 M6 的邻域高度切片，共用的图像注册及交付入口在 M5 合并后集成。逐项 `wave` 表示该项目标归属的交付波次。

## 建议的可审查PR切片

| 顺序 | 切片                             | 必须包含的验证                                                  |
| ---- | -------------------------------- | --------------------------------------------------------------- |
| 1–7  | M0–M4c（已合并）                 | 见各 PR                                                         |
| 8    | M4d 收敛（见下节，可拆为多个PR） | 各子切片验收；行为变化逐项列出                                  |
| 9–10 | Glue 公共能力与场景拆分 | 按 [M5 切片及验证](#m5-glue-拆分)逐条交付 |
| 11   | 标准算子职责拆分与归属整理 | 按 [M6 切片](#m6-标准算子职责拆分)验证独立使用、组合结果和旧图迁移 |
| 12   | 场景职责拆分、旧入口退役、统一正式包与 Agent 搭图 | 按 [M7 计划](#m7-退役与统一交付)逐片验证，用同一候选运行库验收交付 |

每个切片先修复审查问题并确认对应 CI 通过，再合并后续依赖切片。只有可独立完成且不共享未定接口的工作才并行。PR 描述须给出生产代码、测试、文档、生成物各自的增删行数；生成物或测试占比异常时说明原因。

### M4d 收敛切片

| 切片   | 内容                                                                                                                                                                                                                                                    | 验收边界                                                                                                    |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| M4d-1  | 删除 solution-gap 死代码：未编译的旧 ops/测试、未调用的旧注册函数、`gap_fine.h`、`port_examples.cpp`、corner 旧原点分支                                                                                                                                 | 注册 ID 全集不变；gap/dts 原生测试通过                                                                      |
| M4d-2  | 图迁移离线化：GAP/DTS 升级规则从 `core/src/graph_contract_upgrade*` 移入各自 solution 并经迁移注册接口挂载；`lyflow migrate` 为唯一入口；删除 GraphDoc 的 `contractUpgrade` 活动请求、parse/plan 中硬编码的 DTS ID、Rust/TS 重复的退休校验及对应 schema | core 不含 solution 算子 ID；同一迁移在 CLI/编辑器结果一致；遗留字段给出可操作诊断；GAP/DTS 迁移夹具结果不变 |
| M4d-3  | 分层与构建：`core/cmake/scene-modules.cmake` 中的 gap 源码编译移入 solution；core/tests 中的 GAP 升级测试移到 solutions/gap；模块依赖只声明一处                                                                                                         | core 单独构建不引用 `solutions/`；模块选择结果不变                                                          |
| M4d-4  | 清单瘦身：清单收缩为 `id → currentPack / targetPack / action / wave`；删除源码指纹、行号、端口参数快照、阶段计数与合并凭证；refresh/check 脚本改为对照实际 manifest 核对 ID 全集与包归属                                                                | CI 门禁仍能发现漏登记、重复登记与归属错误；普通源码改动不再触发清单重刷                                     |
| M4d-5a | 重复校验：执行器对算子产出 Bundle 内的 Profile/点云/图像同样校验；删除算子内重复的 `validateProfile`、枚举、参数范围、端口类型检查与 validate 钩子重跑                                                                                                  | 不改端口契约；执行器校验覆盖被删除的算子内校验                                                              |
| M4d-5b | 来源收缩：删除 profile/recipe/binding/geometry 等完整性哈希与重建再比对；几何统一为 `profile.Geometry.v3`，只携带所在空间供 `sameSpace` 判定；删除来源集合、来源闸门、`CompositeSources` 与采样追溯；合并结果 `sourceId` 为可读的父来源拼接             | 端口契约变化逐项列出并升级算子与包版本；无已保存图依赖被删端口                                              |
| M4d-5c | 合并重复的几何绑定 helper 与点线距离核（保留精确的线段裁剪距离）                                                                                                                                                                                        | 数值在声明容差内一致                                                                                        |
| M4d-6  | 测试与 fixture：GAP 升级 fixture 去除仅 id/name 不同的变体；删除自证断言与写死产品版本号的断言；release 层不再断言算法数值；三层重复判据保留最低一层；更新测试地图                                                                                      | 覆盖的行为不减少；[测试约定](testing.md)地图与数字同步                                                      |

M4d-1 先行；M4d-2 与 M4d-4 互不依赖可并行；M4d-5b 改变端口契约，须在 M4d-2 之后，以便同一离线迁移覆盖契约变化；M4d-5a、5b、5c 依次进行。

当前状态：M4d-1 至 M4d-6 已完成。gap 场景模块由 `solutions/gap/lyflow_modules.cmake` 声明，solution 的安装规则随各自包文件；core 构建脚本只把 `solutions/` 当作包发现目录。

精简构建已暴露旧 Gap 图对 `std-pointcloud` 的 `util.merge`、`filter.radius_outlier`、`filter.crop_box2d` 以及 `std-ml` 的 `ml.onnx_run` 的隐式注册依赖；这些依赖须在场景模块声明中明确，`flow.fallback` 继续由 core 提供。

### M5 Glue 拆分

**算子归属。** 下表覆盖当前 `glue` 的全部公开 ID。[算子清单](operator-package-audit.json)的 `targetPack` 指迁移后注册该 ID 的包。共享 C++ 实现可以有多个调用方，只有图需要直接连接的能力才新增公开节点。

| 现有 ID | 注册目标包 | 该层承担的行为 |
| --- | --- | --- |
| `glue.polyline`、`glue.taught_path` | `solution-glue` | 解释像素走廊、示教区间和叠画。`std-geometry` 提供两者共用的二维弧长、插值和切向计算。 |
| `glue.response`、`glue.fan_scan`、`glue.color_fan` | `std-image` | 按 ROI 生成响应图，沿射线测量并返回候选峰。灰度和彩色入口分别读响应和颜色得分，复用现有 `fanScanCompute`。 |
| `glue.lateral_runs`、`glue.part_edges` | `std-image` | 沿折线法向采样，返回各站观测到的区段或边缘候选。边的业务角色由下游选择。 |
| `glue.color_map` | `std-image` | 用输入模型对生产帧打分，输出得分、亮度、观测状态与 ROI 坐标。模型读写和像素打分实现供建模端复用。 |
| `glue.color_model`、`glue.color_runs` | `solution-glue` | 建模按示教胶线选前景和两侧背景。彩色卡尺调用共享采样与分段实现，用邻站胶宽、中心和边缘完整性决定是否补缝。 |
| `glue.track_path`、`glue.color_track` | `solution-glue` | 从候选中按历史宽度和连续性选胶点，控制失跟后的重接，输出供宿主判定的轨迹与覆盖率。 |
| `glue.locate` | `std-image` | 模板定位返回位姿、角度可观测性及失败原因。飞拍消费者据此变换站位。 |
| `glue.station_calipers`、`glue.edge_distance` | `solution-glue` | 保留名义站位、内边与胶边的选择、标定距离及逐站状态。可共用的图像采样归 `std-image`。 |
| `glue.bead_path`、`glue.bead_width`、`glue.bead_breaks`、`glue.judge`、`glue.synth_break` | `solution-glue` | 自由搜索、胶宽与断口测量、随包图的判定、人造断胶。GlueSight 继续使用自己的测量图和生产判据。 |

**PR 切片与最低验证。** 先迁公共实现及其直接调用方，最后统一切换场景包名和交付路径。迁入标准包的节点在该片接管注册，原 Glue 包删除对应实现并声明依赖。跨包使用的折线数据、ROI 图层及读写接口由依赖的下层拥有，标准包能独立编译。只有实际迁动注册的切片才更新清单的 `currentPack`。

| PR 范围 | 交付 | 该片验证 |
| --- | --- | --- |
| 1 · 折线重采样 | 将已有重采样实现移入轻量几何核，让折线和示教节点共用。两个入口都要求总长至少 8 px，只有示教入口还要求检测区至少 8 px。现有 ID、记录和 2 px 采样约定沿用。 | 复用折线和示教用例，覆盖点序、两端、切向及总长合格但检测区不足 8 px 的不同结果。用随包 `color.lyflow.json` 核对折线仍能接到建模与卡尺。 |
| 2 · 灰度响应与扇扫 | 连同生产者迁移 `ResponseMaps` 及扇扫入口，灰度跟踪和卡尺改读同一接口。保持响应、灰度、局部亮度三张图与 ROI 原点的对应关系。 | 复用 `test_glue.cpp` 的整图/ROI 与无有效峰用例，用 `measure.lyflow.json` 核对扫描、跟踪和卡尺连线。 |
| 3 · 灰度卡尺与跟踪 | 迁移法向分段、两侧找边及其测量节点。灰度跟踪保留选点和重接策略，边距节点保留测量基准。 | 复用灰度测量用例，检查半高分段、出图截断、候选顺序和失跟结果。改变选边或候选筛选时，回放受影响的灰度链。 |
| 4 · 彩色建模与响应 | 把模型读写、像素打分和得分图扇扫接入图像包。场景建模保留示教带取样及 `prior` 累加。 | 用 `test_color.cpp` 验证模型 JSON 往返、整图与 ROI 对齐、高光/暗区无信息和已观测暗背景为零分。用随包彩色图跑通建模、打分和扇扫。 |
| 5 · 彩色跟踪与卡尺 | 共享法向采样和候选区间计算，保留参考胶宽、邻站补缝及 `widthPolicy=extent` 的场景行为。新版结果若删除恒空的灰度字段或恒定的 `level`，同片升级契约并切换读取方。 | 复用彩色用例区分反光裂分、真实背景双段和截断胶边。按宿主实际读取检查 `coverageInformative`、`unknownSpans` 和 `extent`。修改补缝、宽度或有效性行为时，用对应彩色录制帧对照。 |
| 6 · 飞拍定位与站位测量 | 迁移模板定位，沿用同一套位姿与角度可观测性语义。站位卡尺保留任意法向、近胶/最强内边选择及站点标识。标定消费者改用版本化 `image.PlaneCalib`，旧图复用已有的显式标定升级规则。 | 复用 `test_flyshot.cpp` 的随包图和带行填充的相机输入，检查毫米点表、角度不可观、`pose_fail`、`no_inner`、`no_bead`、`incomplete_bead`。用现有标定迁移夹具验证旧图和单位；边缘选择变化时回放飞拍链。 |
| 7 · 场景包与交付切换 | 将其余注册、自由搜索与示教流程、测量判定、场景测试、随包图、片段和工具移至 `solutions/glue`。切换包选择、脚本和发布清单，删除旧包入口。 | 复用示教/自由搜索、断胶及人造断胶用例，验证诊断候选不计入正式宽度、覆盖率或判定。核对随包图、片段及工具资源路径。用 `LYFLOW_STD_PACKS=0` 点名场景包和所需标准包，运行颜色与卡尺链，核对 manifest 归属及产物依赖中无 ORT/PCL。 |

**按变更选择验证。** 纯实现迁移复用对应包的测试，图级只检查连线与输出契约。改变选边、候选、补缝或有效性规则时，回放受影响链路的录制帧，对照逐站结果与宿主判定。[Glue 专项脚本](https://github.com/JadeWithinInk/lyFlow/blob/v2.0.3/scripts/check-glue.ps1) 在配置 `LYFLOW_GLUE_DATA` 后执行灰度实帧评估。[彩色评估工具](../solutions/glue/tools/glue_color_eval.py) 使用 `LYFLOW_GLUE_COLOR_DATA` 和相应的示教配置。缺少相应数据时，在该切片标记回放待验。精简构建在包依赖定型时验证，依赖再次变化才重验。完整 SDK、桌面和发布矩阵归 M7 及发布门禁。

公开 ID、参数或 Record 变化时，同片更新受影响的随包图和读取方。保存到磁盘的旧图需要改写时，由 `lyflow migrate` 调用所属包的离线规则。影响 GlueSight 时，在改变契约的切片用配对运行库验证受影响的内置模板、启动所需 ID、彩色节点的 `widthPolicy=extent` 或已有配方的模型 JSON，并注明宿主可接入的版本。类型或状态字段影响 MCP 时验证相应摘要。读取方见 [GlueSight 启动检查](https://github.com/STL-TECHNOLOGY/gluesight/blob/main/src-tauri/src/vision.rs)、[内置图模板](https://github.com/STL-TECHNOLOGY/gluesight/tree/main/src-tauri/graphs)和 [MCP 摘要](../packages/mcp/src/summary.ts)。

### M6 标准算子职责拆分

同一节点既产生观测值，又用策略修改对象或作出判定时，先看随包图如何消费这两种结果。能指出独立用途、且中间结果足以驱动下游的，按图级职责拆分。一次运算的互补结果可以共用节点，例如 `segment.extract_indices` 同时返回选中点和剩余点。正式包继续使用 OpenCV、PCL 等现有依赖。迁移沿用现有方法、默认值和数值容差。

**优先切片。** 下表每行交付一条可运行的图。先做邻域高度，复用现有输出即可验证拆分方式。其余切片按各自的输入输出独立实施。

| 现有算子与调用方 | 上下游交接什么 | 该片怎样验收 |
| --- | --- | --- |
| `cloud.neighbor_height` · [邻域高度图](../examples/p2-height-rules.lyflow.json) | 点云节点按实例输出 `height`、`axisHeight`、支持量和有效性。位姿更新节点按实例 ID 取轴向高度，应用尺寸策略并保持顶面位置。 | 图可以只导出高度，也能将更新后的实例接入料箱判定。复用原高度及顶面用例，覆盖支持不足、`maximum` 和倾斜工件。迁移 `source=original` 或 `method=provided` 时，保留直接取原尺寸或给定高度的结果。 |
| `depth.defects` · [深度检测图](../examples/p5-depth-inspection.lyflow.json) | 区域测量按平面有符号距离提取凸凹候选，给出逐区长、宽、面积、体积及观测覆盖。判定节点读取这些结果，应用尺寸限值和最低覆盖率。`distanceThreshold` 决定候选支持，归上游。 | 同一份候选可接两套判定限值，物理量与支持区域一致。闭运算连接区域后仍按原始超阈值支持计量。已有超限项时返回 `defect`，无超限时区分覆盖充分的 `clear` 和覆盖不足的 `unknown`。 |
| `depth.profile_slices` · [深度检测图](../examples/p5-depth-inspection.lyflow.json) | 截面提取交付按切片和链排列的交点，并保留父三角索引。特征测量从同一截面选 A/B 点，返回横向或高度差及有效性。范围判定消费该测量。现有 Profile/度量节点能表达这些数据时优先复用。 | 同一截面接两种特征测量，改变限值只影响判定。保持多链、缺测以及插值点与原云的对应关系。示例继续提供截面、读数、有效性和绘图；检查部分切片缺测时的汇总状态。 |
| `cloud.crop_primitives`、`cloud.remove_primitives` · [几何体裁云图](../examples/p5-box-crop.lyflow.json) | 空间查询交付按几何体分组的命中索引、并集与无效观测。裁取或保序移除消费索引，碰撞分类单独消费逐体支持和 `maxCount`。 | 对同一次查询改变计数阈值，裁出的点与顺序一致。覆盖重叠体、紧凑/保序输出、源云索引绑定，以及零支持或含未知观测时的 `unknown` 分支。 |
| `register.constrained_fit_3d` · [约束拟合图](../examples/p2-constrained-fit.lyflow.json) | 约束求解交付源到目标的变换和残差质量。需要对齐点云的图连接 `transform.apply`，先核对其通道、法线和溢出处理。 | 只给约束的示例可直接取变换和质量。接云路径复用相同变换，对齐结果符合声明容差。旧图若读取了无源云的空 `aligned`，迁移时指出须删除该输出或提供源云。 |
| `cloud.empty_tote` · [料箱状态图](../examples/p2-height-rules.lyflow.json) | 在同一 ROI 统计观测点数与已识别实例数。料箱规则消费这两个计数、外部观测有效性及阈值，生成状态。 | 使用同一份计数独立验证四态优先级：观测无效为 `unknown`，有识别实例为 `occupied`，其余按未识别点数是否严格超限返回 `unrecognized` 或 `empty`。 |

**先确认交接数据的候选。** `image.find_circles_3d` 包含二维椭圆检测与标定后的空间圆恢复。现有椭圆记录只含拟合摘要，三维恢复实际使用原始弧段观测点逐点去畸变。先用[空间圆示例](../examples/p5-circles-3d.lyflow.json)验证下游凭候选及其弧段即可恢复结果，保住半径与稳定候选顺序的绑定、空间圆歧义解，再确定公开端口。`image.segmentation_decode` 暂保留当前入口；出现独立标签图、实例生成或渲染的调用需求时，复核[保留掩膜示例](../examples/p4-segmentation-retained.lyflow.json)中按 ROI 复用已有掩膜、概率先回贴再选类的顺序。

**归属整理。** 下列能力可以整节点交付。

- `workspace.load` 归 `std-geometry` 的 `workspace-io` 模块，同一工作空间的区域和双向变换一起返回。保留 JSON 与旧 YAML 输入，用[标记定位图](../examples/p3-marker-workspace.lyflow.json)验证 `toWorkspace` 的方向。
- `image.yolo_decode`、`image.yolox_decode`、`image.ocr_orient`、`image.ocr_ctc_decode` 归 `std-ml`。保留公开 ID、模型布局、坐标回映与 OCR 字典语义。图像预处理与裁图由 `std-image` 提供。显式启用 `std-ml` 时即可使用解码；`ml-runtime` 模块提供 ONNX 推理，默认开发与正式组合均启用。用原有检测和 OCR 图验证跨包连线。
- `gen.synthetic` 归 `std-pointcloud`。生成器使用方显式选择该包，纯 core 的用例改用明确输入。默认开发与正式组合仍提供原 ID。
- `cloud.from_depth` 与 `cloud.to_depth_image` 已分别表达一个转换方向。`pose.project_3d` 与 `pose.project_to_plane` 在[投影图](../examples/p5-pose-project-plane.lyflow.json)中通过位姿、掩膜及其描述衔接。四项保留在 `std-image`，共享计算可以在包内整理。

**旧图与交付。** 拆分切片同批迁移参数绑定、连线、图级输出和随包示例；升级契约并删除被替代的注册和实现。旧图由所属包提供 `lyflow migrate` 离线规则；遇到无法等价映射的输出，诊断指出具体端口与处理方式。仅更换注册包时保留 ID，更新包选择和清单。数值在拥有该行为的最低层验证，图级检查独立取用及重新组合。包选择或链接依赖发生变化时再验证对应构建配置，正式交付沿用[发包契约](deployment/packaging.md)。

**旧标准算子图的迁移请求。** 将用到的规则写进同一个 JSON 请求，再运行 `lyflow migrate <图> --request <请求.json> --write`。每条规则的 `source.node` 填所选图内的旧节点 ID。子图定义可另加 `"scope": {"subgraph": "<定义 ID>"}`。

```json
{
  "schemaVersion": 1,
  "rules": [
    {"kind": "neighborHeight.v1", "source": {"node": "relative"}},
    {"kind": "emptyTote.v1", "source": {"node": "tote"}}
  ]
}
```

深度缺陷和轮廓分别用 `depth.defects.v1`、`depth.profile_slices.v1`。裁云或移除几何体用 `primitiveCrop.v1`，约束拟合用 `constrainedFit.v1`。约束拟合旧图如果读取 `aligned`，须接入要对齐的源云或删除该输出引用。邻域高度旧图固定 `source=original` 时迁成原尺寸观测。图参数若允许在测量与原尺寸间切换，迁移前需固定该选择或显式表达两条测量来源。

## 每次迁移的执行清单

按切片实际变动选用下列项目。M5 的测试层级和触发条件以[分片验证](#m5-glue-拆分)为准。

1. 锁定原ID/版本、参数默认值、端口、单位、坐标系、输入顺序和失败诊断；记录直接后端与当前传递依赖。
2. 跨包复用算法时通过共享 C++ 接口调用，在构建目标中声明依赖。纯注册搬迁可沿用已有实现。
3. 冻结旧→新ID、包、版本及数据映射。纯归属移动不改ID；拆分节点、改变端口/单位时在所属 solution 内提供离线迁移规则和容差内的等价性说明。
4. 同步直接消费者、场景图、Bundle/Record schema、片段、库组合和宿主注入。不能只有新生产者没有匹配消费者。
5. 校验正常、空输入、无效/退化、单位/帧不符、取消及只读输入，但只在负责该不变量的那一层校验和测试。
6. 改变数值契约时提升算子版本，验证旧缓存失效。修改模型或外部资源的加载方式时，检查该输入是否参与现有缓存键。
7. 改变包依赖时单独启用目标组合，核对能力清单及实际链接的后端。安装文件或随包依赖有变时，按发包契约检查相应资产与许可证。
8. 删除被替代的旧注册、源文件、适配壳、测试和文档引用；用"未编译源文件为零、未调用注册函数为零"自检。
9. 更新清单中该项的归属/状态，验收证据写在 PR 描述中。

## 附属资产与宿主迁移

| 对象                                 | 当前所有者            | 目标/波次                                                  | 必须做的迁移                                                                                             |
| ------------------------------------ | --------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `gap.ScanPair`                       | gap                   | solution-gap / M4                                          | 保留主/副/合并的相机身份和槽/处理阶段；公共Profile适配独立定义，不把两台都有效当作前提                   |
| `gap.RoiSet`                         | gap                   | solution-gap / M4                                          | datum/target/seamLeft/seamRight角色与来源信息属于场景；单位及坐标记录显式转换                            |
| `glue.ResponseMaps`                  | std-image             | std-image / M5 | 扇扫、跟踪和卡尺按同一 frame 读取 response、gray、level。 |
| `glue.ColorMaps`                     | std-image             | std-image / M5 | 保留 score、luma、state、frame。区分未观测、已观测低分及 ROI 外部。 |
| `glue.Path`                          | solution-glue         | solution-glue / M5 | 场景拥有 line/info 的示教与搜索语义，弧长重采样共用几何核。 |
| `glue.Bead`                          | solution-glue         | solution-glue / M5                                         | 沿程station及胶路有效性/断胶字段仍按原语义，宿主与片段同步                                               |
| StandardGap的6种导入模式             | gap                   | solution-gap导入模块 / M4                                  | `StandardGap.yml`、`:template`、`:model`及三种`:fine`逐个重写生成图并验证；模型与模板路径/相对资源不改变 |
| `gap.backup_camera`                  | gap片段               | solution-gap / M4                                          | 备用闭包的demand与choice事件不变                                                                         |
| `gap.flush_line_end`                 | gap片段               | solution-gap / M4                                          | 新度量端口与线端/朝缝方向一致                                                                            |
| `gap.flush_selected_point`           | gap片段               | solution-gap / M4                                          | 选点次序、方向与测量有效性一致                                                                           |
| `gap.gap_circles`                    | gap片段               | solution-gap / M4                                          | 逐侧圆/先验/基准方向与间隙定义一致                                                                       |
| `gap.measure_skeleton`               | gap片段               | solution-gap / M4                                          | 完整ROI/Bundle/图输出连接正确，无缺失公共算子                                                            |
| `gap.locate_model_template_fallback` | gap片段               | solution-gap / M4                                          | 模型失效才请求模板闭包；正常模型路径不启动模板依赖                                                       |
| `glue.bead_inspect`                  | solution-glue 片段    | solution-glue / M5                                         | 路径、宽、断胶、边距及判定的公共/场景schema一致                                                          |
| DTS两张默认图及原生源变体            | solutions/dts/graphs  | solutions/dts / M3                                         | 默认/相邻钣金基准选择及宿主注入节点迁移；不能将两张图误合成一种基准定义                                  |
| gap/glue随包图和工具                 | solutions/gap、solutions/glue | 对应solutions / M4、M5                                     | 扫描所有图的节点/版本、相对模型/图片路径、工具CLI参数与输出字段；个人工作流不提交到仓库                  |
| 共享可视化/渲染与模型查看            | core/renderer、editor | 原所属平台层 / M1、M7                                      | 显示明确的mm/m与轴/手性，Bundle新schema适配；不为场景分包复制渲染器                                      |
| Python SDK/worker 及随附示例 | python | SDK 示例 / M1、M7 | 以算子清单核对安装后可发现的示例；数据契约变更时复用对应 worker/SDK 用例。 |
| 用户 `lib.*` 组合库 | 用户库配置 | 用户场景资产 / M4–M7 | M7 按业务需要用新版节点搭建组合，重扫后验证调用图的公开端口和参数绑定。 |
| 用户`py.*`及外部包                   | 用户解释器/目录配置   | 扩展来源保持独立 / M1、M7                                  | 导出配置下的动态manifest再纳入现场迁移清点，不猜测未知第三方节点的单位或版本；离线/缺包仍可查看原图      |
| C ABI / C++ / Rust / Transport       | core与客户端          | 原所属平台层 / M1、M7                                      | 新数据视图、生命周期、版本协商和显式只读宿主配置同步；同一示例跨宿主结果一致                             |

附属资产的schema/API标识是否更名，在迁移实现PR中依据等价性确定。上表给出所有权及顺序，不预先宣称新的Bundle kind或公开ABI已经可用。

## 重点风险与对应验收

| 风险                                           | 验收                                                                                                                  |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 毫米/米混用或XZ/XY反射被当旋转                 | 单位/轴映射夹具、手性检查、原始→公共→原始往返；未知元数据拒绝连接/计算                                                |
| DTS毫米几何载荷保留默认Meter标签               | seal_dome/pick_metal/seal_root/flush的旧版本夹具按来源适配0.001，独立核对Measurement.unit；不能仅凭unit=Meter跳过转换 |
| 清洗丢失1280槽、排序打乱轮廓、索引不再指向原云 | NaN/缺槽/双层重叠/非单调采样，附加通道及sourceIndices往返；模型前后长度一一对应                                       |
| TLS替换RANSAC、固定半径/先验/重试被合并掉      | 分方法固定夹具、短弧/退化/双相机异常与质量字段回归，不以名称相同代替算法等价                                          |
| 纯几何距离误当作间隙或面差定义                 | 独立基准和方向、signed/unsigned、左右交换、投影/采样边缘、端点/圆边界分别验证                                         |
| 有效性、胶路合格和生产许可混为一谈             | 未测得保持无效及reason；候选可见性不改变正式runs/present/coverage或最终业务判据                                       |
| 声明的可选能力与构建产物不符 | 变更包或后端依赖时，核对所影响配置的 manifest 和实际链接库。 |
| 用户重新搭建的组合遗漏端口或参数绑定 | M7 用外层调用图核对实际使用的端口、参数与结果；有未解析的依赖时给出具体诊断。 |
| 相同ID内部实现变化复用旧缓存                   | 明确版本/图/模型指纹变更，旧缓存不命中新语义；迁移后重复运行与干净运行一致                                            |
| SDK通过但依赖开发目录或私有头                  | 独立安装目录的C++17/Rust/CLI消费者，源码树外运行；不得依赖另一包的私有实现路径                                        |
| 兼容代码只增不减                               | 每个切片自检未编译源文件与未调用注册函数为零；PR 描述列出删除的旧实现                                                 |

最终编辑器测试继续按功能契约保持100项以下，保留主线覆盖并按必要场景合并组织；新增迁移回归不能靠skip、提前return或删除错误分支把数字压低。原生、Python和SDK测试单独统计，静态文档检查不能代替这些执行证据。

## M7 退役与统一交付

**版本边界。** M7 从 M6 合并后的实际契约出发。前文的离线规则适用于已交付的迁移路径。自 M7 起，同一产品主版本内需要调整的图，由 Agent 配合 MCP 按需更新，停止编写逐图或逐节点组合的专用升级包。本次破坏性变更按产品主版本断代处理。跨主版本（例如 1.x 到 2.x）只支持根据业务目标在新版重新搭图，旧文件可作为需求参考。发版时按[发包契约](deployment/packaging.md)确定具体版本号和客户端 ABI 配对。

### 三个场景包的归属

正式运行库同时注册三个场景包。下表中的职责由场景包拥有，图中的公共步骤直接连接标准算子。每个实施切片同步修改实际读取方、随包图或导入器及[算子清单](operator-package-audit.json)；数值在负责计算的最低层验证，图级验收关注端口能否独立消费和重新组合。

| 场景包 | 保留的职责与入口 |
| --- | --- |
| `solution-gap` | 双头采集与原槽模型协议（`load_profile_pair`、`read_scan`、`profile_tensor`、`labels_from_logits`、`labels_to_cloud`、`roi_from_labels`、`locate_model`）；左右模板定位与四角色 ROI（`load_template`、`align_template`、`select_alignment`、`business_rois`、`locate_template`）；选相机、定基准、测量槽口及组装结果（`overall_roi`、`roll_anchored_crop`、`role_line`、`ref_point`、`datum_direction`、`fit_gap_circles`、`seam_circles`、`groove_joint`、`notch_width`、`result_bundle`）。保留 StandardGap 导入器。对 scan_pair、roi_set、location、line_feature、reference_feature、circle_pair 六组 `make_*` / `split_*`，只在有图需要组装或取字段时保留对应公开入口；精简前核对导入图、片段和宿主，验证定位结果的轮廓和 ROI 仍取自同一候选。[组合值与编排](gap-profile-migration.md) |
| `solution-dts` | `dts.seal_dome`、`dts.pick_metal`、`dts.seal_root` 决定胶条主体、基准钣金和胶脚。`dts.flush` 复用现有有符号垂距核，保留凸起方向、深浅正号、毫米读数与垂足；`dts.profile_bundle` 组装宿主结果。用默认与相邻基准两张图分别核对选面、面差方向和 `DtsProfileBundle.v3` 字段。[场景图与结果](../solutions/dts/README.md) |
| `solution-glue` | 自由搜索和示教路径、胶宽和连续断胶、端点规则及判定（`bead_path`、`taught_path`、`bead_width`、`bead_breaks`、`judge`）。`color_model` 保留沿示教线取胶、两侧取背景的策略，调用已有标准颜色拟合。`synth_break` 归场景评估，调整其暴露方式前须跑通现有[人造断胶工具](../solutions/glue/tools/glue_synth.py)。 |

### 标准能力与场景策略的实施顺序

先分别交付窗口构造和彩色卡尺两条链，再拆相机比较与公差判定。每行都列明新版图的公共输出和场景读取方。新节点接替旧入口时，在同一切片移除被替代的注册。

| 现有入口 | 上提到哪里，场景保留什么 | 切片验收 |
| --- | --- | --- |
| `gap.datum_window` | `std-geometry` 根据水平锚框、可选的同空间高度锚框、左右方向、偏移和尺寸生成窗口和空间上下文。选择钣金或缝侧锚框留在 StandardGap 图。 | 用普通 Box2D 独立构造左右窗口，覆盖独立高度锚框和空间不符。核对原毫米参数到公共单位的换算，细粒度导入图直接使用公共 `box/context`。核实旧 `gap.DatumWindow.v2` 状态字段的读取方后再变更输出。[区域用例](https://github.com/JadeWithinInk/lyFlow/blob/v2.0.3/solutions/gap/tests/test_profile_regions.cpp) |
| `glue.color_runs` | `std-image` 沿折线法向返回各站原始色段、两侧边界、无信息区间及成因。`solution-glue` 消费同一份观测，用邻站参考宽度和中心决定是否补缝，保留 `widthPolicy=extent`。 | 同一份原始观测可直接读出，也可接到 Glue 获得补缝结果。复用反光裂分、真实背景双段、ROI/图像边界截断用例，验证补缝不跨真实背景。以配对运行库核对 GlueSight 的必需 ID、`extent`、`unknownSpans` 和跟踪端 `coverageInformative`。[彩色用例](https://github.com/JadeWithinInk/lyFlow/blob/v2.0.3/solutions/glue/tests/test_color.cpp) · [宿主要求](https://github.com/STL-TECHNOLOGY/gluesight/blob/main/packaging/runtime.json) |
| `gap.camera_guard` | `std-profile` 输出两条轮廓在重叠窗口内的有效样本数、高度差的有符号中位数和绝对值中位数。Gap 决定记录、保留哪一路或报错。 | 同一观测可分别驱动记录与择相机。验证阈值使用绝对值中位数，刚好等于上限时通过；重叠不足时标明未能评估并保留双路。切换保留侧时核对物理源身份。[相机一致性用例](https://github.com/JadeWithinInk/lyFlow/blob/v2.0.3/solutions/gap/tests/test_profile_guard.cpp) |
| `gap.judge` | `std-metrology` 比较 Measurement 与标称值、上下偏差和边界余量。Gap 消费比较结果，将巡检超限降为 `margin`，无效测量给 `fail`。 | 同一测量可同时供正常与巡检策略读取，原值和单位一致。覆盖上下限等号、靠近边界、双向超限与无效输入；StandardGap 导入图及判定片段仍发布约定的 verdict。[现有判定](https://github.com/JadeWithinInk/lyFlow/blob/v2.0.3/solutions/gap/ops/measure.cpp) |

**有明确读方才进一步拆的入口。** 以下项目各有继续上提的条件，未满足时按现有场景归属交付。

| 入口 | 候选边界与决定条件 |
| --- | --- |
| `gap.corner_vertex` | 复用几何交点；若下游需单独读取翼角，可公开从顶点指向两翼的有向角。用反向拟合线和近乎平行的翼面验证角度及退化行为；Gap 保留基准朝向、增益、零偏及 gap/flush 口径。 |
| `gap.infer_profile` | 细粒度图优先试接已有 `ml.onnx_run`。同一模型须保留原双头批次、线程配置、有限输入 `[2,6,1280]`、输出 `[2,C,1280]`（1 ≤ C ≤ 256）的槽序与错误诊断；由模型适配端承担这些约定。等价后删除专用重复入口。[模型用例](https://github.com/JadeWithinInk/lyFlow/blob/v2.0.3/solutions/gap/tests/test_profile_model_ops.cpp) |
| `glue.polyline` | 有非 Glue 图需要构造折线时，公开带步长和弧长区间的标准入口，复用几何重采样核；像素走廊与叠画留场景。验证端点、顺序、原 2 px 步长，以及折线总长与示教检测区各自的 8 px 约定。先切换引用旧 ID 的宿主模板。 |
| `glue.track_path`、`glue.color_track`、`glue.station_calipers`、`glue.edge_distance` | 读取方需要独立轨迹点、站位采样或候选边时复用标准图像能力。失跟重接、近胶/最强内边、跨站投票及中心/胶边基准归 Glue。改变接口的切片须验证跟踪重接、两种选边及 `no_inner`、`no_bead`、`incomplete_bead` 的区别。[飞拍用例](https://github.com/JadeWithinInk/lyFlow/blob/v2.0.3/solutions/glue/tests/test_flyshot.cpp) |

### 退役与发行验收

以下退役项在新主版本执行。各项退役完成后，正式 manifest 中对应 ID 缺席，读取旧图时能定位已移除节点。退役切片同步移除旧注册、仅供旧入口使用的实现、测试和构建配置。

| DTS 退役候选 | 切换条件与验收 |
| --- | --- |
| `dts.geometry_to_metric` | 用显式单位与原生几何核对米制点线、毫米面差和垂足，不把旧版“毫米数值标为 Meter”纳入标准换算。移除仍会插入历史桥的规则及其专用用例；随包图和当前宿主均不再消费旧桥时退役。 |
| `dts.profile_in` | 明确核对旧 PointCloud 注入和宽松 CSV 调用方，切换为 `profile.input` 原生 Profile 注入或带显式契约的 CSV。将仍引用旧入口的默认图和相邻基准图切换到各自原生版本，验证单位、平面、帧、采样顺序及两种基准选择。对应宿主及安装示例切换完成后再删除入口，同片清理只为旧节点生成请求的 CLI 选项、帮助和测试。[默认原生图](../solutions/dts/graphs/default-profile.lyflow.json) · [相邻基准原生图](../solutions/dts/graphs/adjacent-profile.lyflow.json) |

| 实施切片 | 交付内容 | 验收 |
| --- | --- | --- |
| 1 · 退役 Gap 旧黑盒 | 从历史对照工具移除向新图注入 `gap.measure_reference` 的路径；需要历史比较时直接读取已有基线 CSV。同片删除该节点的注册、专用旧引擎与缓存、`gap-compat` 模块及其构建、发布和工具引用。清单允许退役项表达“无等价替代”。 | 导入一份 StandardGap 配置，生成图只使用当前节点；对照工具可直接比较新图输出与基线。运行库不导出旧 ID，读取含它的图时能定位该节点。退役后无同名别名、兼容开关或调用旧引擎的回退路径。[历史对照工具](../solutions/gap/tools/lyflow_ab.py) |
| 2 · 统一正式包 | 以一份发布配置交付标准算子包及 `solution-gap`、`solution-dts`、`solution-glue`。在现行正式组合中加入 DTS，移除已退役模块，保留现用导入、模板、模型能力与 OpenCV、PCL 等标准依赖。三个场景继续由各自的包注册。同步安装资产、依赖缓存身份和发包文档。[发布清单](https://github.com/JadeWithinInk/lyFlow/blob/v2.0.3/packaging/release.json) | 从同一暂存运行库读取 manifest，核对三个场景的关键能力和所属包，以及已退役的 Gap、DTS 入口缺席。用安装后的 CLI 分别运行 StandardGap 导入图、[DTS 轮廓图](../solutions/dts/graphs/default-profile.lyflow.json)和 [Glue 测量图](../solutions/glue/graphs/measure.lyflow.json)，为各图提供对应输入。用现有源码树外 SDK 消费工程验证安装路径与资源解析。 |
| 3 · 验证 Agent 使用发布契约搭图 | Agent 从旧资料中提取输入、目标输出、参数绑定、单位和帧；通过 MCP 查询新版节点并生成单独的候选图。对公开端口或参数已变化的用户组合，在当前编辑器保存组合后，用外层图验证绑定。[MCP 图工具](mcp.md) | 在切片 2 的同一候选版本上，以一条 M6 拆分过的业务链完成下述端到端验证。发布说明给出新版搭图示例、退役入口和已知语义差异。 |

**Agent 搭图验收示例。** 以“读取测点附近的高度，必要时按高度更新工件位姿”为任务。用 `get_environment` 确认 HTTP 运行库与 CLI 的版本和能力一致，再用 `list_operators`、`get_operator` 读取实际 ID、端口、单位及有效性约定。Agent 按用户需要搭出只读高度的图，或接上下游位姿更新节点，将候选图另存。再从标准窗口或原始彩色卡尺中选一条已交付链，验证 Agent 可以只取公共观测，也可接入场景策略。使用同一组图参数、配方和样本执行 `validate_graph`、`plan_graph`、`run_graph`，读取命名输出，核对高度单位、无效测量的表达及需要时的位姿结果。数据不足以确定单位、坐标帧或判据时，向使用者指出缺项。验收以新版业务结果为准。[高度测量示例](../examples/p2-height-rules.lyflow.json)

统一发行验收使用同一候选修订运行现有 Windows 完整打包门禁，检查场景与标准节点在暂存产物中的实际归属，记录已验证的图和样本。正式 tag、Release 与业务宿主采用该版本分别按各自发布流程执行。

## 规划检查与后续维护

清单只核对两件事：实际 manifest 的原生 ID 全集与清单一致，每项的当前包归属与 manifest 一致。端口、参数、源码内容的变化不触发清单变动；契约变化由对应包的测试和版本号承担。字段与检查方法见[逐算子清单](operator-package-audit.md)。

当新增算子、改变归属或退役 ID 时，同一 PR 更新清单对应项。
