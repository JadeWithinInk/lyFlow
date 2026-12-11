# MCP Rust 化与宿主内嵌实施计划

[文档中心](README.md) · [ADR-0033](adr/0033-rust-mcp-in-process.md) · [现行 MCP 服务](mcp.md)

目标：工具层用 Rust 实现，由 `lyflow mcp` 提供；嵌入 LyFlow 的 Rust 宿主可以启动并配置自己的 MCP 端点，让 AI 助手连上来分析和改进现场识别问题。AI 助手由宿主或第三方提供，作为 MCP 客户端接入，不在本仓库实现。决策理由见 ADR-0033。

## 阶段总览

| 阶段 | 内容 | 合入方式 | 状态 |
|---|---|---|---|
| 1 | Rust 工具层与 `lyflow mcp`，能力和原有工具对齐，出图改为 resvg，删除 TS 实现 | 分层叠加开发，整组一起合入 main | 已完成 |
| 2 | `AgentHost` 与宿主内嵌 Streamable HTTP 端点，运行历史与快照 | 独立 PR | 未开始 |
| 3 | 改在用图：权限策略、版本、回滚、审计 | 独立 PR | 未开始 |

## 阶段 1：Rust 工具层（已完成）

- bridge 的 `mcp` feature（不依赖 Tauri）提供工具注册表、rmcp stdio 适配和 CLI 子命令 `lyflow mcp`；工具直接调用 bridge 的执行、eval、perturb、patch、配方实现，不起子进程，也不经 HTTP。
- 冻结评估、调参任务与候选导出移植到 Rust，落盘记录带格式版本，旧记录不迁移。
- SceneSpec 渲染移到 Rust（`bridge/src/scene/`），PNG 由 resvg 生成；编辑器经 transport 取 SVG（Tauri `render_svg` 命令、HTTP `/lyflow/render`）。编辑器只保留交互用的结果整理（`@lyflow/visualization` 的 `results.js` 与 `geometryPaths`）。
- `packages/mcp`、JS 渲染器及其检查步骤已删除；`lyflow mcp` 随工具发布包的 `lyflow.exe` 提供。现行接口见 [MCP 服务](mcp.md)。

## 阶段 2：宿主内嵌

- `AgentHost` trait：当前图、配方、生效参数；最近 N 次运行与快照（含注入的 Profile、点云、图像）；工作区根。
- `HostConfig` 增加 MCP 配置：监听地址（默认 `127.0.0.1`）、令牌、是否开启批量工具及并发上限、运行历史条数与字节上限。
- Tauri 宿主经 `host::attach` 启动；不依赖 Tauri 的 Rust 宿主通过 `mcp` feature 启动。
- 运行历史由 `RunManager` 在每次运行后按策略捕获，复用快照实现与存储配额；新增工具读取当前图、列出最近运行和失败帧。
- 验收：Claude Code 经 Streamable HTTP 连到运行中的桌面端，能看到最近的失败帧并下钻出图。

## 阶段 3：改在用图

- `AgentHost` 的改图入口与 `Disabled`、`Confirm`、`Direct` 三种策略；改动先完整校验，只在两次检测之间切换。
- 版本记录（附 AI 给出的理由）、回滚工具、审计记录；编辑器能看到当前图是被 AI 改过的，并能回滚。
- `mcp.md` 中"不自动替换在用图"的说明随之改写。

## 待定

- `packages/visualization` 只剩编辑器使用的结果整理和 `geometryPaths`，宜并回编辑器，单独提交。
- 宿主内批量工具是否需要改为在独立进程运行，以隔离 core 错误（阶段 2 根据实测决定）。
