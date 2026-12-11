# LyFlow 文档中心

[项目首页](../README.md) · [快速开始](getting-started.md) · [当前范围与后续边界](roadmap.md)

这里维护当前使用方法、接口契约和接入边界。已完成阶段的实施计划、临时调研和逐轮验收记录不再保留在文档树中，需要追溯时查 Git 历史；验证当前修订请使用[测试地图](testing.md)。架构决策保留在 [ADR](adr/) 中，决策当时的版本和数字不代表当前构建状态。

公共工具从原生 SDK 读取接口与算子描述。原生开发文档链接到私有引擎仓，需要相应访问权限；SDK 用户可直接使用随包头文件、manifest 和示例。

## 使用与调试

| 我要做什么                                | 入口                                                                                      |
| ----------------------------------------- | ----------------------------------------------------------------------------------------- |
| 准备环境、启动桌面或浏览器宿主            | [快速开始](getting-started.md)                                                            |
| 编辑多工作流、连线、运行选区、预览和量测  | [交互指南](interaction-checklist.md)                                                      |
| 批量运行、扫描参数与评估样本              | [CLI 指南](cli.md) · [Agent 调参](agent-tuning.md)                                        |
| 配置 AI Agent 工具                        | [MCP 服务](mcp.md) · [glue 调参](mcp-glue-tuning.md) · [结果可视化](mcp-visualization.md) |
| 跟进 MCP Rust 化与宿主内嵌                | [实施计划](mcp-rust-plan.md) · [ADR-0033](adr/0033-rust-mcp-in-process.md)                |
| 管理工况、参数覆盖与算子库                | [参数配方](recipe.md) · [库目录](library-dirs.md)                                         |
| 编写自定义 Python 节点                    | [Python SDK 与运行环境](python-nodes.md)                                                  |
| 查看工件/云分组、FIFO、录制回放与日志发布 | [原生帧与宿主组合](p6-examples.md)                                                        |

## 契约与嵌入

| 文档                                         | 内容                                                    |
| -------------------------------------------- | ------------------------------------------------------- |
| [架构](architecture.md)                      | 编辑器、宿主、Rust 桥接、C++ 执行器和算子包的职责       |
| [GraphDoc](graph-doc.md)                     | 图、连线、顶层参数、命名输出和子图                      |
| [OperatorManifest](operator-manifest.md)     | 算子描述、端口、参数控件与校验                          |
| [JSON Schema](../schema/README.md)           | 可由机器校验的图、事件、配方和样本格式                  |
| [嵌入指南](embedding.md)                     | C ABI、C++ / Rust 客户端、输入注入与 React / Tauri 宿主 |
| [Profile 宿主协议](profile-host-protocol.md) | 1.4 ABI、稳定载荷与缓存、Frame、LYPR 二进制及宿主接入   |
| [公共 C++ 内核](public-kernels.md)           | C++17 静态几何/度量目标、约束解析与源码树外 SDK 消费    |
| [React 编辑器](../packages/editor/README.md) | 组件属性、Transport、依赖与宿主样式                     |
| [HTTP 契约](http-transport.md)               | REST、WebSocket、结果载荷与快照                         |

## 算子与业务接入

实际算子由构建选项、库目录和 Python 节点配置共同决定，以当前引擎的 `lyflow manifest` 为准。开发和发布组合不同，发布组合见 [release.json](https://github.com/STL-TECHNOLOGY/lyflow-engine/blob/main/packaging/release.json)。

| 领域                                   | 入口                                                                                                                                        |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 数值、布尔、文本与有界值列表           | [std-value](../packs/std-value/README.md)                                                                                                   |
| 点线圆/平面几何、工件位姿/集合与帧变换 | [std-geometry](../packs/std-geometry/README.md)                                                                                             |
| 点云、拟合、配准与通用量测             | [std-pointcloud](../packs/std-pointcloud/README.md)                                                                                         |
| 图像、标定、模板定位、量测与深度转换   | [std-image](../packs/std-image/README.md)                                                                                                   |
| ONNX推理与选定模型检测链               | [std-ml](../packs/std-ml/README.md) · [四模型检测](p1-analysis-detection.md)                                                                |
| 涂胶检测                               | [glue 包](../solutions/glue/README.md) · [接入指南](glue-integration.md) · [测量算子契约](glue-measure-ops.md)                                  |
| 间隙与段差                             | [gap 包](../solutions/gap/README.md) · [原生迁移](gap-profile-migration.md) · [宿主接入](gap-inspector-integration-design.md)               |
| 原生轮廓选择、稳健拟合及公共度量       | [公共Profile算子](profile-public-operators.md) · [Profile包](../packs/std-profile/README.md) · [度量包](../packs/std-metrology/README.md)   |
| 车门胶条面差                           | [solution-dts 包](../solutions/dts/README.md)                                                                                               |
| 前风挡腰孔定位与现场数据回放           | [windshield-hole](../solutions/windshield-hole/README.md)                                                                                   |
| 开发新算子或外部包                     | [算子包机制](op-packs.md) · [core 开发指南](https://github.com/STL-TECHNOLOGY/lyflow-engine/blob/main/core/README.md)                                                                              |
| 算子资源与性能约束                     | [缓存、结果读取与推理资源](operator-optimization.md)                                                                                        |
| 算子包边界重整                         | [目标边界](operator-package-boundaries.md) · [逐算子审计](operator-package-audit.md) · [迁移进度与验收](operator-package-migration-plan.md) |

## 外部库能力参考

[xyz-vision-lib 算子清单](<xyz-vision-lib 算子清单.md>)是用户提供的外部库快照，标注修订为 `72d7885c`。[198 项能力对照](operator-coverage.md)按实际算法、数据模型和接口区分已有、可组合、部分覆盖及缺失；[补齐计划](operator-completion-plan.md)跟踪交付与后续依赖。P0 的 23 项已逐个参考本机源码分析并实现限定用途，见[分析与示例](p0-operator-analysis.md)。P1新增55个节点，覆盖云分组/三维配准、工件/帧变换、标定/NCC/圆弧量测及YOLOX、YOLOv8/11/26检测，见[P1实现索引与保留边界](p1-operator-analysis.md)。47个P1外部条目仍有21项部分覆盖，不能把限定切片当作全部模式完成。P2首项A01已交付受限表达式，见[源码分析与支持边界](p2-expression-analysis.md)；其余P2按[六阶段交付跟踪](p2-sequential-delivery.md)依次创建独立PR并通过CI/审查后合并，阶段1[高光直线检测](p2-highlights-analysis.md)已合并，阶段2[高度规则](p2-analysis-height.md)、[三维匹配](p2-analysis-matching.md)与[高级拟合](p2-analysis-advanced-fit.md)已合并；阶段3已合并[Marker](p3-analysis-markers.md)、[工作空间](p3-analysis-workspace.md)与[梯度形状匹配](p3-analysis-shape.md)，同步完成[稳定依赖审计](dependency-stable-audit.md)；阶段4已合并[分割](p4-analysis-segmentation.md)、[OCR](p4-analysis-ocr.md)、[识码](p4-analysis-barcodes.md)和[标注加载](p4-analysis-annotations.md)，见[组合示例](p4-examples.md)；当前阶段5实现[深度投影](p5-analysis-projection.md)、[深度检查与盒云](p5-analysis-cloud-inspection.md)、[高阶几何位姿](p5-analysis-pose-geometry.md)，见[八个保存工作流](p5-examples.md)。对照不代表流程、端口或参数兼容；当前契约仍以manifest、包指南和源码为准。

## 开发与交付

- [测试地图](testing.md)：本地检查、CI 覆盖及仍需独立验收的范围。
- [E2E 驱动](../scripts/e2e/README.md)：真实桌面与浏览器验收的运行方式。
- [Windows 发包](deployment/packaging.md)：固定依赖、运行库 / SDK / 编辑器资产、版本和 ABI 门禁。
- [私有引擎与公共工具链拆仓计划](deployment/runtime-sdk-repo-split-plan.md)
- [版本变更](CHANGELOG.md)：发布行为与兼容要求。
- 模块说明：[core](https://github.com/STL-TECHNOLOGY/lyflow-engine/blob/main/core/README.md)、[bridge](../bridge/README.md)、[app](../app/README.md)、[MCP](mcp.md)。

## 追溯旧资料

源码和测试注释中的 M 编号、R 编号等是历史实现标识，不是待执行计划。需要原始说明时可运行 `git log --all -- docs/<旧文件名>`，再用 `git show <修订>:docs/<旧文件名>` 查看；清理前的完整文档树位于提交 `7f414a1b84d7806bca5cfb45ba9a0efb0dfe0032`。ADR 中需要支撑决策的历史来源链接已固定到该修订。

DTS轮廓试点的显式来源声明、旧图与子图保存流程见[DTS Profile迁移](dts-profile-migration.md)；可执行原生输入链见[Profile示例](../examples/m3-native-profile.md)。
