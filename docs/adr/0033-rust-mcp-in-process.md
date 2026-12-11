# ADR-0033：MCP 改由 Rust 在进程内实现，宿主可内嵌

日期：2026-12-11　状态：已采纳，实施中（[实施计划](../mcp-rust-plan.md)）。取代 [ADR-0021](0021-mcp-as-transport-consumer.md)。切换完成前，`packages/mcp` 仍是现行实现。

## 背景

`@lyflow/mcp` 是 Node 写的 stdio 服务。它通过 `/lyflow/*` HTTP 契约描述、校验和运行图，通过每次起一个 `lyflow` 子进程完成 eval、perturb、patch、params、recipes，再用 headless Edge/Chrome 截图生成 PNG。

接入 AI 助手后，这套结构有三处不够用：

1. **看不到宿主的实时状态。** 嵌入 LyFlow 的 Rust 宿主手里有当前图、配方、注入的 Profile/点云/图像和最近几次运行结果。现场识别问题最需要的正是这些，但 MCP 只能读磁盘文件。Rust 宿主也没有对外的 HTTP 服务，要让 Node MCP 看到这些，宿主得先实现一整套 `/lyflow/*` 服务，再起一个 Node 进程去访问它。
2. **两种助手要共用一套工具。** 外部客户端（Claude Code、Codex 等）连到正在运行的宿主，宿主自己的内置助手也要调用同样的工具。Node 进程不能直接给宿主内的 LLM 对话循环提供函数调用。
3. **部署依赖太多。** 工控机上要额外装 Node 和浏览器。eval、perturb 等逻辑本来就在 Rust 里，TS 侧多出来的主要是参数拼接、子进程管理、JSON Lines 解析和 HTTP 客户端。

## 决定

### 1. 一套 Rust 工具层，三种接入方式

工具层放在 bridge（`lyflow_lib::agent`），每个工具有名字、说明、输入输出 JSON Schema 和处理函数，处理函数直接调用 bridge 的执行、评估、补丁、配方实现，不再起子进程或经 HTTP。

```
          ┌ 外部客户端 ── stdio ─────────── lyflow mcp（CLI 子命令）
工具层 ───┼ 外部客户端 ── Streamable HTTP ── 宿主内嵌的 MCP 端点
          └ 内置助手 ──── 直接函数调用 ──── 宿主自己的 LLM 对话循环
    │
AgentHost：当前图与配方、运行历史与快照、改图入口、权限策略
    │
bridge 执行 / eval / patch / recipe ── core
```

- MCP 协议层用官方 Rust SDK `rmcp`，只负责传输与协议，不包含业务逻辑。
- 内置助手拿到的是同一份工具清单（名字、说明、输入 Schema）和 `call(name, input)`。LyFlow 不内置 LLM 客户端，模型、密钥和对话界面归宿主。
- 这样做没有引入新的执行语义：工具调的就是 Tauri IPC 和 CLI 已经在用的 bridge 函数。ADR-0021 "不发明第四种传输"的出发点仍然成立，只是实现方式从"HTTP 契约的又一个消费方"换成了"bridge 的又一个调用方"。

### 2. `AgentHost`：宿主向工具暴露什么

工具通过 `AgentHost` trait 读写宿主状态：

- 当前图、配方和生效参数；
- 最近 N 次运行的结果与快照，含注入的输入。快照沿用 CLI 已有的捕获实现与 `schemaVersion:1` 清单；
- 改图入口与权限策略（见第 4 条）；
- 工作区根。路径约束与 `HostConfig.workspace_root` 一致，越界即拒绝。

`lyflow mcp` 自带一个只看磁盘的实现：没有"当前图"和运行历史，只读写文件，相当于现在 `local.mjs` 的能力。

### 3. 传输与安全

- `lyflow mcp` 用 stdio，由客户端拉起，随客户端退出。
- 宿主内嵌 Streamable HTTP 端点，默认只监听 `127.0.0.1`，必须带令牌。要监听局域网，宿主须显式给出地址。地址和令牌由宿主配置并显示给用户，LyFlow 不提供远程发现。
- 批量工具（eval、perturb、start_tuning）在宿主进程内运行时会和产线检测抢 CPU，core 出错也会影响宿主。宿主须显式开启批量工具并设置并发上限；默认关闭。

### 4. 改图：允许直接修改在用图，由宿主定策略

现有原则"搜索只导出候选，不替换在用图"改为由宿主配置策略：`Disabled`（只读）、`Confirm`（宿主弹确认）、`Direct`（直接生效）。无论哪种策略：

- 改动先经完整校验，不合法就整体拒绝并原样返回诊断；
- 只在两次检测之间切换，正在跑的那次用旧图；
- 每次改动存一个版本，附 AI 给出的理由，可一键回滚；
- 改动写入审计记录（时间、来源客户端、工具、差异）。

`lyflow mcp` 下没有在用图，改图仍是写文件（`patch_graph`、`export_candidate`）。

### 5. 出图：Rust 生成 SVG，resvg 栅格化

- SceneSpec → SVG 的渲染（现在的 `renderSvg`、`renderImageOverlaySvg`、`renderGridSvg`）移到 Rust，PNG 用 resvg 生成，不再依赖浏览器，`LYFLOW_BROWSER` 废除。
- 编辑器的二维导图和结果叠画改经 transport 调用 Rust 渲染，删除 JS 渲染器和 `render-node.js`。编辑器和 MCP 都要用的场景构建规则同样只在 Rust 实现一份；只服务编辑器交互的数据整理留在 TS。
- 文字标签用系统字体（Windows 上加载系统字体库以支持中文）。缺字体时如实降级，不在包里附带字体。

### 6. 工具接口

工具名、输入字段和返回形状以现有 [MCP 服务](../mcp.md) 为基础，仍然严格校验输入（多出或拼错的字段直接拒收）。确实需要改的地方在切换时一并写进文档和 CHANGELOG，不保留兼容别名。

- 评估记录、调参任务和 artifact 的落盘格式由 Rust 重新定义并带版本号。TS 版写下的记录不做迁移，读取时报错并说明需要重新评估。
- resources（schema、文档、示例图）在构建时嵌入二进制，不再依赖找到仓库根。

### 7. 切换方式

Rust 实现分几个 PR 叠在一起开发，中间层不合入 main；最上一层删除 `packages/mcp`、`local.mjs` 及其检查步骤，整叠一起合入。main 上不会同时存在两份 MCP。

## 后果

- 工控机不再需要 Node 和浏览器；一个宿主进程就能同时服务编辑器、外部 AI 客户端和内置助手。
- 工具逻辑、评估状态机、调参搜索和点云统计要用 Rust 重写，工作量集中在切换前。
- 编辑器二维导图从同步的 JS 调用变为 transport 往返。Tauri 宿主是进程内 IPC；HTTP 宿主（test-server）要经 CLI 渲染，延迟更高，需要在实施时测量。
- `packages/visualization` 只剩编辑器自用的数据整理；之后是否并回编辑器，在出图 PR 中决定。
- 外部客户端的配置从 `node …/local.mjs` 改为 `lyflow mcp`，CLI 随工具发布包提供。
- ADR-0021 的 G13 中"读写图文件""编辑器内的 AI 面板"两条不再作为边界：前者按第 4 条由宿主策略决定，后者属于宿主的内置助手。"core 里不放 Agent 逻辑"仍然成立。
