# e2e —— CDP 验收

用 CDP 驱动**真实运行的 Tauri app**，验证真鼠标、键盘、弹窗、焦点、窗口行为与渲染这些
只有真实前端加真实后端才能证明的交互，外加中文路径那一条。

```
cdp.mjs      极简 CDP 客户端
harness.mjs  起 app、连 CDP、记断言、收尾
page.mjs     页面侧的公共动作（搭图、按键、真鼠标拖拽、等一次运行）
run.mjs      基础分组（中文路径、演示 pipeline、validate、坏参数、取消、安装包）+ main
editor-core.mjs 编辑器核心与交互的分组（缓存、静音、迁移、连线手感、布局、面板、3D）
subgraph.mjs  子图与大图的分组（子图、库算子、live preview、大图性能）
gap.mjs      gap 领域包的分组（量测输出、真实 gap 图、模型 gap 图）
peek.mjs     连线内容查看器的分组（双击开窗、四种视图、快照锁、生命周期、边的右键菜单）
compare.mjs  两节点输出并排对比（进入即冻结、重跑只有 A 变、共用相机、换 B 解冻、A 跟随选中 / 钉住）
lazy-outputs.mjs 惰性分支与图级输出的分组（惰性分支半透明、plan_extended、图级输出与「标为输出」UI）
measure-build.mjs 空白画布拼测点的分组（自动连线、片段、2D 拖框、实时校验、Bundle 的 Edge Peek）
multi-template.mjs 多模板框的分组（三模板的图：2D 视图按槽切换、拖一个槽只改它、复制到其它槽、标签不遮挡、按槽的诊断）
motion.mjs   动效的分组（docs/motion-plan.md：进场、删除残影、端点对齐、连线生长、流动、状态闪光、hover、关动效）
noderun.mjs  节点运行按钮的分组（按钮位置与真鼠标、单击智能运行 / Shift 强制、hover 预告、「仅此节点」的兜底、停止与抢占、hover / 关动效 / 端点对齐、计划外节点挂结果、右键三项）
params-graph.mjs 图参数成形的分组（完整规格的往返与 core 校验、右键「纳入配方」、子图里的逐层提升链、被绑定行上编辑、RunOptions.params、复制路径名与撤销回到保存点）
params-panel.mjs 参数面板的分组（开关 / 拖宽 / 最大化 / 宽度记忆与双向定位、窄窗口自动收起算子面板、14 种类型控件与 transform / curve 往返、advanced 折叠与联动条件、搜索与过滤 chip、子图定义共享与库算子只读、ROI 缩略图进拖框、1000 参数的性能）
params-recipes.mjs 配方的分组（新建两个配方 Ctrl+S 落盘与重开还原、编辑落点与外部修改检测、从基础重算、切配方后的缓存命中与自动运行、撤销、矩阵三态 / 只看差异 / 单元格编辑 / 多选复制 / 越界阻止运行、四类失配与按建议修复、管理动作的磁盘结果与自动备份）
params-cli.mjs 在中文工作区打开公开的表达式示例，保存配方，比较桌面与 CLI 的命名输出、检验显式参数覆盖，并在 1280 / 1366 / 1440 宽度检查工具栏布局。可用 LYFLOW_CLI 指定配套的 CLI。
http.mjs     e2e:http —— Node 桩服务器 + 系统 Chrome + examples/host-react
result-viewer.mjs 结果查看的分组（原生 Pose3D、STL 采样的图像端口、点云组选择、SceneSpec 导出、叠图与法线映射、延迟到达时的运行归属、跨坐标系外参、绑定刷新），不挂在 run.mjs 下，由 http.mjs 在 e2e:http 里汇总
```

CLI 不在这里：它没有界面，验收走 `cargo test`
（`bridge/src/cli/tests.rs` 与 `bridge/src/eval/tests.rs`）。
`lyflow eval` 的批量评估也归这一档 —— 值路径解析、留出与分组统计、glob 生成样本
都是纯逻辑，对着手算的数字断言比开浏览器便宜得多
（[ADR-0020](../../docs/adr/0020-eval-and-perturb-as-cli.md)）。

## 为什么是 CDP，不是前端单元测试

CLAUDE.md 规定不写 UI 单元测试。而过去的经验是——真正会咬人的 bug
（d3-zoom 吞掉双击、MiniMap 不画节点、选中状态渲染死循环）没有一个是单元测试
能发现的，它们全都要求「真实的浏览器 + 真实的事件 + 真实的后端」。

同理不用 puppeteer / playwright：它们要下载自己的浏览器，而我们要驱动的是
**Tauri 里那个 WebView2**，不是另开一个 Chrome。真正需要的能力只有三件：
找到 target、开 WebSocket、发 `Runtime.evaluate` —— 一百来行，不值得为它引一棵
几百兆的依赖树，也不值得让验收依赖一次网络下载。Node 22+ 自带 WebSocket 与
fetch，所以 `cdp.mjs` 零依赖。

## 跑法

```bash
pnpm e2e           # 自己起 tauri dev，跑完自己收尾
pnpm e2e:packaged  # 同一套断言，跑 tauri build 产物在干净目录里的拷贝
pnpm e2e --only measure-build:suiteImagePreviewScale,noderun   # 只跑点名的（两种都能带）
```

`--only` 逗号分隔，每一项是模块（文件名去掉扩展名：`editor-core`、`peek`、`params-panel`…）、分组函数名（在哪个模块都算）
或「模块:分组」。`run` 是 `run.mjs` 开头那五组（中文路径、演示 pipeline、validate、坏参数、取消）——
它们彼此依赖，只能整块点。点了不存在的名字会在起 app 之前报错，并列出全部可选的。
分组按函数名挑，所以 `xxxSuites` 数组里放具名函数，不放匿名的箭头函数（name 是空串，`--only` 挑不出来；
几段共用一个夹具时包一层具名的，见 `subgraph.mjs` 的 `suiteCompose`）。

`multi-template` 的切槽、标签避让、槽位诊断各自创建三模板图，可以单独运行。使用带 `solution-gap` 和 `gap-template` 的正式 SDK。例如
`pnpm e2e --only multi-template:suiteLabelsApart` 验证相邻框的标签，
`pnpm e2e --only multi-template:suiteSlot3WrongSide` 验证拖框后的错误定位。

挑出来的组照全量里的先后跑，但中间少了别的组，前一组留下的状态（视口缩放、hover 之类）会直接落到后一组头上。
靠视口几何的组开头自己定死视口：`page.mjs` 的 `setViewport`（经窗口桥定 React Flow 的 x / y / zoom）；`normalizeZoom`
只往小里压，上一组留下 0.2 的缩放它不管。以前记过的一处 —— `--only subgraph:suiteBigGraph,motion` 时 motion 的进场分组
（平移之后有新节点进入视口）与 hover 分组的拖连线那条挂掉 —— 就是这么来的，两组开头定死视口之后过了。

### 隔离、端口与并行

自己起 app 的两种模式每次运行都新建两个临时目录，收尾时删掉：

- **WebView2 数据目录**（`WEBVIEW2_USER_DATA_FOLDER`）。编辑器把没存盘的工作区备份在 WebView2 的 IndexedDB 里，验收搭的图都没存盘，收尾又是强杀。
  共用数据目录的话，下一次一开 app 就弹「恢复工作区？」，F5 被模态框挡住，分组卡在「新一次运行结束」上等满 120 秒。
  打包模式的页面来源不同（`tauri.localhost`），不会读到 dev 模式留下的备份。
- **app data 目录**（`LYFLOW_APP_DATA_DIR`，见 [库算子目录的设置](../../docs/library-dirs.md)）。库目录设置与 `library/`、Python 配置、最近文件、未存盘图的自动备份都在 `%APPDATA%\com.lyflow.app` 下，
  多个 worktree 共用它会互相覆盖（曾导致 #139 的偶发失败），也会碰到开发者自己的数据。harness 把变量设在自己的进程环境里，所以拉起的 app 与脚本自己调用的 CLI 都继承它；
  不再需要把开发者自己的自动备份挪开再放回。

起 app 之前先检查端口，被占就立即报错，并列出占用的进程及其父进程：CDP 端口（`LYFLOW_CDP_PORT`，默认 9222）；
dev 模式还要检查 Vite 端口（`LYFLOW_VITE_PORT`，默认取 `bridge/tauri.conf.json` 的 `devUrl`，5173）。
不检查的话，新起的 app 绑不上已被占的 CDP 端口，脚本会连到占着端口的那个实例，多半是上次被中断的验收留下的 lyflow-app。
新的 Vite 起来后，那个页面会整页重载。报错里的进程如果是自己留下的，结束它再跑。

**同一台机器上并行跑**：端口各不相同即可。dev 模式每个 worktree 跑一个（各自的 `target/`）；打包模式不起 Vite，exe 拷进各自的临时目录，同一个 worktree 里也可以起多个。

```powershell
# worktree A
$env:LYFLOW_CDP_PORT = 9222; $env:LYFLOW_VITE_PORT = 5173; pnpm e2e
# worktree B（另一个终端）
$env:LYFLOW_CDP_PORT = 9223; $env:LYFLOW_VITE_PORT = 5183; pnpm e2e
# 打包模式不起 Vite，只要 CDP 端口不同
$env:LYFLOW_CDP_PORT = 9224; pnpm e2e:packaged
# e2e:http 的三个端口（桩服务器、宿主 dev server、浏览器 CDP）
$env:LYFLOW_HTTP_PORT = 8789; $env:LYFLOW_HOST_PORT = 5184; $env:LYFLOW_HTTP_CDP_PORT = 9334; pnpm e2e:http
```

`LYFLOW_VITE_PORT` 与 `tauri.conf.json` 的 devUrl 不同时，harness 写一份只覆盖 `devUrl` 与 Vite 启动命令（`--port`）的临时配置，经 `tauri dev --config` 传入，仓库里的配置不动；端口被占时 Vite（`strictPort`）直接退出，不会静默换端口。
两个 worktree 各有自己的 `target/` 与 `build/native-sdk`，互不影响；同一个 worktree 里同时起两次 dev 模式的 `pnpm e2e` 会争用同一个 `target/`（构建锁、正在运行的 exe），不要这样做。
`e2e:http` 同样每次新建 app data 目录给桩服务器起的 CLI 用，并在起进程之前检查三个端口。

调试脚本本身时，另开一个窗口跑

```bash
WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9222" pnpm tauri dev
```

然后 `LYFLOW_E2E_ATTACH=1 pnpm e2e`，省掉每次两分钟的重编。

`launchApp` 因此有三种模式：

| 模式 | 行为 |
|---|---|
| 默认 | 起 `tauri dev` |
| `packagedExe` | 起一个已经打包好的 exe（干净目录验收） |
| `LYFLOW_E2E_ATTACH=1` | 连到已经开着的实例 |

`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 是 WebView2 官方的注入口，必须在
**进程启动前**设进环境变量 —— WebView2 只在创建环境时读一次。

## `pnpm e2e:http`

另一条线：验的是 `@lyflow/editor` + `HttpTransport` 在**普通浏览器**里的样子。
Tauri 那条一条断言都不共享后端，但共享 `cdp.mjs` / `harness.mjs` / `page.mjs`。

```
node scripts/e2e/http.mjs
```

它自己拉起三样东西，跑完全部收掉：

1. `packages/editor/test-server/server.mjs` —— [docs/http-transport.md](../../docs/http-transport.md)
   的最小实现，每个请求起一次 `lyflow` CLI。工作区是一个临时目录，鉴权 token 每次随机。
2. `examples/host-react` 的 vite dev server（5174），
   `VITE_LYFLOW_API` / `VITE_LYFLOW_TOKEN` 经环境变量注进去 —— **不进 URL**。
3. 系统装的 Chrome 或 Edge，带 `--remote-debugging-port` 与一个一次性 user-data-dir。

**前置条件只有一个**：`target/debug/lyflow.exe` 存在。没有就先

```
cargo build -p lyflow-app --bin lyflow --no-default-features
```

（`pnpm check` 会顺手建好这一份。）

可调的环境变量：`LYFLOW_HTTP_PORT`（默认 8788）、`LYFLOW_HOST_PORT`（5174）、
`LYFLOW_HTTP_CDP_PORT`（9333）、`LYFLOW_BROWSER`（浏览器可执行文件）、
`LYFLOW_E2E_HEADLESS=1`（无头，3D 那条要 SwiftShader 才过）。

宿主侧的窗口桥是 `examples/host-react/src/bridge.ts`，形状与 app 的 devbridge 一样
但只有 HTTP 子集用得到的那些。

## 干净目录验收（`stagePackagedApp`）

把 `tauri build` 的产物复刻成一个干净目录里的安装结果：拷两个 exe（`target/release/`）+
`target/bundle-core/` 里的全部 DLL —— 这正是两个安装包往 `$INSTDIR` 放的东西
（`bundle.resources`；NSIS 的 `SetOutPath $INSTDIR`，WiX 的 `INSTALLDIR`）。目的是验证「DLL 随包」
和「从 exe 同目录加载」这条路径，而不是验证安装程序本身。不取 `target/release/` 里的 DLL：
app 与 CLI 的构建脚本都往那里拷，谁后拷谁说了算。「安装包」分组通过 WebView2 的 Tauri 接口核对
core 版本、平台转接算子、本次构建启用的包，并确认热重载已关闭。
打包与验收使用同一版本锁对应的 SDK。

注意这**不等于**在一台干净机器上验证：这台机器有 MSVC 和 vcpkg，漏打包的 DLL
仍然可能被系统从别处找到。

## 踩过的坑

- **等运行结束之前先记下当前的 runId**（`runAndWait`）。连续跑第二次时，
  `runStatus` 在按下 F5 的那一刻还是上一次的 `'ok'`，只等「不是 running」会
  立刻返回上一次的快照，于是断言全部对着旧结果做。症状是「画布上明明是红的，
  快照里却是 done」。
- **读 3D 视图点数之前先等 `.lyflow-viewer[data-node=<id>]` 切过去**
  （`selectAndReadViewer`），否则读到的是上一个节点残留的计数，得到一个
  「点数 > 0」的假绿。
- **`cdp.eval` 的 `awaitPromise` 默认开着。** 忘了开拿到的是 `{}`
  （一个 Promise 的 JSON 形态），断言会以一种极其费解的方式失败。
- **HTML5 拖放（面板 → 画布）用 DragEvent + 一个真的 `DataTransfer` 驱动**（`measure-build.mjs` 的
  `dropFromPalette`）：CDP 的鼠标事件不会触发 HTML5 拖放。面板行自己的 `dragstart` 把 MIME 写进去，
  落点处 `elementFromPoint` 拿到的元素收 `dragover` / `drop`，走的是画布真实的 onDrop。
  2D 拖框、连线拖拽这类指针手势照旧用真实鼠标（`dragMouse`）。
- **空白画布拼测点的最终画布截图**：设 `LYFLOW_E2E_SCREENSHOT=docs/measure-build-canvas.png`（相对仓库根）时，
  `measure-build.mjs` 的 `suiteBuildFromBlank` 跑完用 `Page.captureScreenshot` 截整个窗口写到那里；不设就不写，免得每跑一遍都改动仓库文件。
  多模板框同理：`LYFLOW_E2E_MULTI_TEMPLATE_SHOT=docs/multi-template-slot2.png` 时，`multi-template.mjs` 的三模板分组切到槽 2 那一刻只截 3D 视图那一块（`clip`）。
- **动效会让「刚改完就读」读到半路上的值**（`motion.mjs`、docs/motion-plan.md）。节点刚加上时在播
  200 ms 的进场淡入，stale / 静音 / 未被需要的透明度变化也有过渡：读计算后的 `opacity` 之前先等
  `el.getAnimations()` 里有限的那些播完再过两帧（`lazy-outputs.mjs` 的 `opacityOf`；running 的呼吸光是
  无限循环，别等它）。位置不受影响 —— 进场只动 opacity，自动布局的过渡只在按 Ctrl+L / 右键「整理」
  时才有，`placeAtScreen` 直调 `applyLayout` 一步到位。
- **动效的断言靠标记属性 + MutationObserver。** `data-entering`（节点进场）、`data-growing`（连线生长）、
  `data-flash`（done / error 闪光）只在动画期间挂着，事后查 DOM 什么都看不到；`motion.mjs` 在页面里
  装一个观察器，记下它们出现过几次。关动效用 `Emulation.setEmulatedMedia` 设 `prefers-reduced-motion`，
  宿主的 `animations={false}` 在 `e2e:http` 里点宿主栏上的「动效」开关。
- **单节点运行的断言要看事件，不看节点表**（`noderun.mjs`）。这种运行不清空节点表、计划里其余节点的
  node_state 也不落进 store（它们的状态与耗时不变），所以「计划里有谁、isolate 是什么」只能从
  `run_started` 读：分组在页面里另挂一个 `transport.onExecutionEvent` 记下 run_started / run_finished。
  「只有 b 变了」看 `window.__lyflow.transitions` —— 它来自事件，被忽略的那些节点一条都不会有。
- **要一个跑得够久的节点**（停止、抢占、进度环）：几百万点过一道 0.0006 的体素栅格，几乎每个点自成一格，耗时随点数线性涨。
  机器快慢不一，`noderun.mjs` 的 `suiteStopAndPreempt` 先按三百万点跑一遍，不到 600 ms 就按实测耗时放大点数
  （最多到 `gen.synthetic` 的上限），最后要求至少 300 ms。等「按钮进入 running」要在页面里逐帧看（`waitButton`），从 Node 侧轮询会错过。
- **同名的输入、输出端口 testid 相同**（voxel 的 `cloud` 进 `cloud` 出都是 `port-<id>-cloud`）。按侧别挑要加
  `.lyflow-node-port--input` / `.lyflow-node-port--output`，否则 `querySelector` 拿到的永远是输入那一个。
- **图参数的「运行结果逐位相同」看 cacheKey**（`params-graph.mjs`）。结果仓按内容寻址，cacheKey 相同就是同一份结果；
  所以纳入配方前后比的是 `run_started` 的键与 plan 的键，再跑一遍断言全部 `skipped`（命中缓存）。
  换一组 `RunOptions.params` 走 `window.__lyflow.run({ params })`，它整份替换编辑器合成的那一组。
- **在 Inspector 的输入框里「打字」**：用原生 value setter + `input` 事件 + `blur()`（NumberInput 失焦才提交），
  直接改 `value` 属性 React 看不见。复制路径名断言前把 `navigator.clipboard.writeText` 换成记录器 ——
  WebView2 里剪贴板未必授权，菜单自己的兜底路径（execCommand）读不回来。
- **测试算子要 `LYFLOW_TEST_OPS=1`**。`test.param_showcase`（14 种参数类型各一个）编进了 core，
  但只在进程环境里有这个变量时才注册：`launchApp` 起 app 时自己设；`LYFLOW_E2E_ATTACH=1` 连的那个实例要自己带着它启动，
  否则 `params-panel` 的第一组直接中断，原因写着「test.param_showcase 没注册：起 app 时要 LYFLOW_TEST_OPS=1」。
- **dev 模式的热重载要 `LYFLOW_WATCH_DLL`**。调试构建只在它指向一个存在的 DLL 时才开热重载，`editor-core` 的热重载分组断言它开着。
  `launchApp` 起 `tauri dev` 时把它设成所用 SDK 的 `bin/lyflow_core.dll`（已设的不动）；`LYFLOW_E2E_ATTACH=1` 连的实例要自己带着它启动。
- **参数面板的行是虚拟化的**（`params-panel.mjs`）：只有视口附近的行在 DOM 里。操作某一行之前先 `reveal`（把列表一屏一屏往下翻，
  直到它挂上、再滚进视口中间）；要「全部的行」就从头滚到尾把 `.lyflow-prow` 的键收齐（`listedKeys`，顺路把收起的 advanced 组点开）。
- **`placeAtScreen` 的坐标是相对画布容器的**，不是窗口坐标 —— 参数面板开着时画布只剩几百像素宽，传窗口坐标会把节点摆到面板底下，
  真鼠标点下去点中的是面板的行。
- **不带移动的一次点击，React Flow 的选中会慢一拍**：它点选节点时只改内部的 nodeLookup、不发 store 更新，`onSelectionChange`
  要等下一次更新才来。画布在 `onNodesChange` 里把 select 变更直接写进 ui store，CDP 的真鼠标点一下就能选中。
- **配方的分组要一张有路径的图**（`params-recipes.mjs`）：配方目录是图文件旁边的 `<图名>.recipes/`，没存过盘的图不能建配方；
  而 Ctrl+S 在没有路径时会弹系统的另存为对话框（CDP 点不到）。所以先 `saveGraphTo`（transport 写盘 + markSaved），之后的
  Ctrl+S 都是真按键。起名、确认删除、「文件已被外部修改」是编辑器自己画的对话框（`lib/modal.ts`），照常点；导入导出在界面上
  弹系统文件对话框，脚本经窗口桥 `window.__lyflow.recipes.importFrom / exportTo` 直接给路径。打开图走 `loadDoc(doc, path)`
  就会跟着读配方目录（订阅在 LyFlowEditor 里），读完用 `recipes.loaded()` 等。
- **结果仓按内容寻址，跨分组也记得**：验「切配方后受影响的节点重算」时换一个没用过的种子，否则同一个 app 里早先跑过的那一组
  值会让「该重算的」也命中缓存。
- **被拦下的运行没有 runId**（配方有失配时 `startRun` 直接 failRun）：`runAndWait` 靠 runId 变化判断结束，新图上第一次运行
  就被拦下时它会一直等。先 reset 执行 store、等 `runStatus === 'error'`（`params-recipes.mjs` 的 `f5Blocked`）。
- **搭图走 store 的语义化动作，不直接塞 doc。** 塞一份构造好的 doc 会跳过
  `addNode` / `connect` 里的校验与 id 分配，验的就不是真实代码路径了。
