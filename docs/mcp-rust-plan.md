# MCP Rust 化与宿主内嵌实施计划

[文档中心](README.md) · [ADR-0033](adr/0033-rust-mcp-in-process.md) · [现行 MCP 服务](mcp.md)

目标：工具层用 Rust 实现，`lyflow mcp` 取代 `packages/mcp`；嵌入 LyFlow 的 Rust 宿主可以启动并配置自己的 MCP 端点，外部 AI 客户端和宿主内置助手共用同一套工具，用来分析和改进现场识别问题。决策理由见 ADR-0033。

## 阶段总览

| 阶段 | 内容 | 合入方式 | 状态 |
|---|---|---|---|
| 1 | Rust 工具层与 `lyflow mcp`，能力和现有工具对齐，出图改为 resvg，删除 TS 实现 | 1a–1e 叠成一组，整组一起合入 main | 未开始 |
| 2 | `AgentHost` 与宿主内嵌 Streamable HTTP 端点，运行历史与快照 | 独立 PR | 未开始 |
| 3 | 改在用图：权限策略、版本、回滚、审计 | 独立 PR | 未开始 |
| 4 | 内置助手接入：工具清单导出、宿主接入示例 | 独立 PR | 未开始 |

## 阶段 1：叠加 PR

每一层以上一层的分支为基础，逐层审查；1a–1d 不单独合入 main。1e 审查通过、CI 全绿后整组合入。main 上始终只有一份 MCP。

### 1a 工具框架、目录与运行

- bridge 新增不依赖 Tauri 的 `agent` feature：工具注册表（名字、说明、serde 输入输出、schemars 生成 Schema、`deny_unknown_fields` 严格校验），`rmcp` stdio 适配，CLI 子命令 `lyflow mcp --root <工作区>`。
- 工具：`get_environment`、`list_operators`、`get_operator`、`list_port_types`、`validate_graph`、`plan_graph`、`run_graph`（进程内执行，沿用 CLI 的快照捕获）、`get_node_outputs`、`summarize_output`（点云、张量、下标统计移到 Rust）、`inspect_graph`、`read_artifact`。
- resources：schema、文档、示例图在构建时嵌入。
- `lyflow mcp` 只看磁盘，不需要 `LYFLOW_HTTP_BASE`、`LYFLOW_CLI`。

### 1b 图与批量工具

- `eval`、`perturb`、`list_metrics`、`diff_graphs`、`get_params`、`list_recipes`、`patch_graph` 直接调用 bridge 的 eval、perturb、diff、params、recipe、patch 实现。
- 保留进度通知和取消：客户端取消时停止对应执行，不留后台任务。

### 1c 评估与调参

- 移植评估冻结与续跑（样本划分、快照哈希、预算、中断判定）、`get_evaluation`、`compare_evaluations`、`export_candidate`、`start_tuning`、`get_job`、`cancel_job`、`resume_job`。
- 评估记录、任务状态和 artifact 的落盘格式带版本号；TS 版写下的记录读取时报错，提示重新评估。

### 1d 出图

- SceneSpec → SVG 渲染（含图像叠画与网格）移到 Rust，PNG 用 resvg 生成；Windows 上加载系统字体以显示中文标签。
- 工具：`view_output_image`、`view_outputs`、`compare_views`、`view_evaluation`；位图叠画（`overlay2d`）同样移到 Rust。
- 编辑器的 `ResultScene`、`useImageResults`、`sceneExport` 改为经 transport 请求 SVG：Tauri 新增命令，HTTP 契约新增端点（test-server 经 CLI 实现）。删除 JS 的 `renderSvg`、`renderImageOverlaySvg`、`renderGridSvg` 和 `render-node.js`。
- 编辑器和 MCP 都要用的场景构建规则移到 Rust；只服务编辑器交互的数据整理留在 TS。实施时列出每个函数的去向，并测量 HTTP 宿主下二维导图的延迟。

### 1e 切换

- 删除 `packages/mcp`（含 `scripts/local.mjs`、`check-local.mjs`）以及 `check.ps1`、CI 中的对应步骤；不再需要的 HTTP 端点或 test-server 代码一并删除。
- `mcp.md`、`mcp-glue-tuning.md`、`mcp-visualization.md`、`agent-tuning.md`、`http-transport.md`、`embedding.md`、`testing.md` 等改为描述 Rust 实现；客户端配置改为 `lyflow mcp`；`LYFLOW_BROWSER`、`LYFLOW_HTTP_BASE` 等废除的变量从文档中移除。
- `lyflow mcp` 随工具发布包提供；CHANGELOG 写明配置方式变化、工具接口变化和旧评估记录不可读。
- ADR-0021 标为已被取代。

### 阶段 1 验收

- 现有 MCP 测试覆盖的流程在 Rust 侧都有对应测试，按 [测试地图](testing.md) 放在能覆盖行为的最低一层；集成冒烟用 MCP 客户端走一条 `list_operators → run_graph → summarize_output → view_outputs` 链路和一条配方链路。
- 用本机现场数据（前风挡腰孔、glue 随动样本）跑一遍 eval、调参、出图，结果与切换前的 TS 版在声明的容差内一致。
- 自检：没有未加入构建的源文件，没有没有调用方的注册函数，同一工具只注册一次。

## 阶段 2：宿主内嵌

- `AgentHost` trait：当前图、配方、生效参数；最近 N 次运行与快照（含注入的 Profile、点云、图像）；工作区根。
- `HostConfig` 增加 MCP 配置：监听地址（默认 `127.0.0.1`）、令牌、是否开启批量工具及并发上限、运行历史条数与字节上限。
- Tauri 宿主经 `host::attach` 启动；不依赖 Tauri 的 Rust 宿主通过 `agent` feature 启动。
- 运行历史由 `RunManager` 在每次运行后按策略捕获，复用快照实现与存储配额；新增工具读取当前图、列出最近运行和失败帧。
- 验收：Claude Code 经 Streamable HTTP 连到运行中的桌面端，能看到最近的失败帧并下钻出图。

## 阶段 3：改在用图

- `AgentHost` 的改图入口与 `Disabled`、`Confirm`、`Direct` 三种策略；改动先完整校验，只在两次检测之间切换。
- 版本记录（附 AI 给出的理由）、回滚工具、审计记录；编辑器能看到当前图是被 AI 改过的，并能回滚。
- `mcp.md` 中"不自动替换在用图"的说明随之改写。

## 阶段 4：内置助手

- 工具清单可以直接导出为 LLM API 的 tool 定义，宿主拿到 `call(name, input)` 即可接入自己的对话循环。
- 提供一个最小的宿主接入示例。编辑器是否内置 AI 面板，在本阶段开始前另行决定。

## 待定

- 场景构建函数的具体去向和 `packages/visualization` 是否并回编辑器（1d）。
- 宿主内批量工具是否需要改为在独立进程运行，以隔离 core 错误（阶段 2 根据实测决定）。
