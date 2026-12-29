# 版本变更

## 2.0.16

- 修复 RK3588 上 RKNN 推理可能返回全零或出现行错位的问题。引擎按模型要求重排四维输入，原图仍可使用 NCHW，无需自行转置或补齐每行。
- 使用 2.0.15 RKNN 包的用户请升级完整 SDK，并用同一输入复核已有结果。仅升级板端运行库仍可能出现行错位，详见[部署说明](deployment/packaging.md#linux-cpu-与-rknn)。

## 2.0.15

- Windows x64、Linux x64、Linux ARM64 CPU 和 Linux ARM64 RKNN 完整 SDK 统一使用 2.0.15 版 CLI 和引擎，可在同一版本的下载页选择。RK3576、RK3588 和 RV1126B 需要 NPU 推理时，请下载 `linux-arm64-rknn`，按包内 `docs/rknn.md` 准备对应芯片的模型、驱动及运行库。

- 保存图、自动备份和存为库中途被打断（磁盘写满、断电、进程被结束）时，原文件保持完整：新内容先写进同目录的临时文件，落盘后再替换原文件。随之有两处变化：目标是符号链接或硬链接时，只更新保存的这个路径，链接到的原文件不再跟着变；目标正被其他程序占用且不允许替换，或所在目录不允许新建文件时，保存报错，原文件不变。HTTP 宿主的写盘仍由自己的后端负责。
- Linux 上 `lyflow patch`、`lyflow migrate --write` 与 MCP `patch_graph` 覆盖已有的图时保留原文件的读写权限：只有本人能读的图（0600）改完不会变成其他用户也能读。
- 打开的图读不出来（内容损坏、留着合并冲突标记）而自动备份还在时，编辑器说明原因并询问是否从备份打开；选取消则不打开，备份留着。自动备份改为在正文读取成功之后才删除，选了“丢弃备份，打开上次保存的”也一样。
- 恢复工作区时，备份时没有改动的图和配方以磁盘上的文件为准，不再把备份里的旧内容当成已保存。图读不出来，或备份里的配方有文件读不出、解析不了时，才用备份内容，标为未保存并提示是哪个文件。
- 双开桌面端或在浏览器里打开多个标签页时，各编辑器的工作区备份分开存，互不覆盖、互不删除。启动时只询问已经关闭或崩溃的编辑器留下的备份，有多份就逐份询问，同一份只会被一个编辑器恢复。别的编辑器还开着时，不再询问没存过盘的图的那份单独备份，它可能正属于那个编辑器。
- `@lyflow/editor` 的工作区备份接口有不兼容变化，自己调用它们的宿主需要修改：
  - `restoreWorkspaceBackup` 要读磁盘，改为返回 `Promise<boolean>`，调用处加 `await`。
  - `readWorkspaceBackup` 已移除，改用 `readWorkspaceBackups`。它返回 `{ id, workspace }` 的数组，新的在前，只含已经关闭或崩溃的编辑器留下的备份；没有时是空数组，不再是 `null`。把其中的 `workspace` 传给 `restoreWorkspaceBackup`。
  - `clearWorkspaceBackup` 只清当前编辑器自己的备份。别的编辑器留下的由启动时的询问处理。
- 编辑器：运行中再次发起运行而失败时（例如切到与图参数不匹配的配方，或服务拒绝了请求），仍在跑的那次继续显示进度和结果，也能取消；失败原因照旧写在工具栏上。以前界面会显示失败、不能取消，节点停在“正在计算”。
- HTTP 宿主：运行中事件连接断开后，界面不再一直停在“运行中”、拒绝切换和打开工作流。这次运行标为“状态未知”，仍可取消；重新连上后若它还在跑就接着显示（断线期间再次发起运行而失败也不影响），否则重新运行即可。切到别的标签再回来，切走前和切回后算完的节点照常显示并记进调参记录；停在别的标签期间算完的收不到，仍显示未运行。关闭标签时会先取消这样的运行。自己实现 `Transport` 的宿主可以在事件连接断开、连上时调用 `onExecutionEvent` 新增的可选参数 `onInterrupted`，得到同样的处理。
- HTTP 宿主：多个客户端共用一个服务时，别人的运行事件不再挤掉自己这次运行的开始和结束事件，快速运行不会再停在“运行中”。
- 桌面编辑器：在参数框或文本框里打了字、还没回车就按 Alt+F4 或从任务栏关窗口，会先提交这些字再判断有没有未保存的改动，不再直接关掉丢失输入。
- 编辑器：拿不到 WebGL 上下文（图形加速被禁用、显卡进程反复崩溃）时，三维预览和连线查看窗口写出原因与处理办法，图的编辑、运行和保存照常可用，不再整个编辑器变成空白。
- 编辑器：参数滑块的拖动被系统取消（例如触屏上手势变成滚动面板）、拖到一半滑块被移除、或在滑块上按右键到别处松开，都不再卡在预览状态；之前会一直提示“请先结束参数拖动，再切换工作流”，后续修改也会并进同一条撤销。
- `lyflow publish` 能连上往返时延超过 50 ms 的接收端，以前无论 `--timeout-ms` 给多大都以超时结束。接收端没有启动时报 `connect_failed` 和系统给出的拒绝原因，不再等满整个期限后报超时；Windows 上约需 2 秒。
- Rust 宿主（`lyflow-client`）注入点云时核对各通道长度：`intensity` 须为空或等于点数，`normals`、`rgb` 须为空或等于点数的 3 倍，`xyz` 须为 3 的倍数。不一致时运行、计划、清缓存和取生效参数都返回 `CoreError::Operation`，写明节点、端口和通道；以前通道偏短会越界读内存，`xyz` 多出的尾数被静默截掉。
- MCP 的 `view_outputs`、`compare_views` 对预览运行（`mode: "preview"`）的快照出图时，缩小过的大图按原图坐标铺开，检测区、路径等叠画与图像对齐；标题标出 `preview image`，`statistics` 里的宽高是原图尺寸，并带 `previewScale`。此前图像缩在左上角，叠画落在错误位置。
- MCP 的 `read_artifact`、`summarize_output` 用 `fields` 能取到键名带点的指标和参数，例如 `metrics.nodes.v.elementCount`、`params.g.seed`。路径不存在时报错并列出是哪几条，不再返回 `null`；逐行结果里某一行没有的路径在那一行省略，所有行都没有才报错。
- `lyflow cache clear` 只删除引擎按构建身份建的缓存目录。以前会把缓存根下的所有子目录一起删掉，包括 `.git`、数据和源码目录，带 `--stale` 也一样；现在这些目录会保留，并在 stderr 列出名字，`cache info` 也不再把它们算作缓存。旧版引擎留下的 `a<ABI>-<哈希>` 目录不再自动清理，确认不需要后请手动删除。有缓存目录删不掉时退出码为 2，不再报成功。
- CLI 的 stdout 写不出去时（磁盘写满、网络盘断开、管道下游提前退出）以退出码 2 结束，并在 stderr 说明原因；以前会丢掉结果行却仍报成功。`eval`、`sweep`、`perturb`、`replay` 的结果只写到 stdout 时，遇到这种情况不再继续起新的运行；给了 `--csv` 或 `--snapshot-root` 的仍会跑完，表格和快照是完整的。脚本里把输出接到 `head` 一类提前退出的命令、又检查管道各段退出码的，会看到这个变化。
- `lyflow python configure` 与 `lyflow python refresh` 在解释器起不来时以退出码 2 结束，并把原因写到 stderr；stdout 的 `status` 与 `manifest` 不变。用 CLI 实现 HTTP 后端的宿主若把非零退出一律当作请求失败，需要改为 stdout 有结果就照常返回，见 [HTTP 传输契约](http-transport.md)。
- `lyflow python settings` 在已配置解释器时不再报告「尚未配置」，HTTP 宿主重新打开 Python 节点设置后也能直接刷新节点包；查询不启动 Python，状态里会注明环境尚未检查。
- 编辑器：在子图里合成或解散节点后，子图的入口、出口和提升参数跟着指到新的节点上；删除节点时，接着它的入口和绑着它的提升参数一并解除。之前它们还指着旧节点，整张图跑不了，界面上也接不回去。子图出口接着的节点不能直接删除或剪切，提示会说明是哪个出口，并建议换成别的算子或先解散子图。
- 编辑器：取消提升子图参数时，写回内部节点的是正在生效的值（实例上改过的、图参数与当前配方给的都算），不再退回提升时的旧值；这个参数从此不受图参数控制，其他配方里给它的值也不再生效。同一份子图的几个实例取值不同时不执行，并列出不同的值，改成一样后再取消。外层子图也提升过这个参数时一并解除绑定，不再留下校验不过的图。
- 编辑器：解散静音的子图时，内联出来的节点保持静音，结果不变。子图内部写着值的参数纳入配方后再解散子图，不再因图参数与节点同时写值（`param_conflict`）而校验失败。
- 节点的错误信息里带有非 UTF-8 文字（例如 GBK 编码的 PCD 字段名）时，节点照常标红并显示原因，认不出的字节显示为“�”。此前这条事件被丢掉，节点一直停在“正在计算”。Rust 宿主传给 `RunHandle::start_with`、`Core::run_with_frame` 的闭包同样能收到这类事件。
- `lyflow` 的 `--input` 遇到文件头写坏的 PCD（点数、`SIZE`、`COUNT` 过大或与正文对不上）时，报出文件名和写错的地方并以退出码 4 结束，不再直接崩溃。`x`、`y`、`z` 的 `SIZE` 或 `COUNT` 为 0 时按缺少该字段报错，与 `io.load_pcd` 一致。
- 打开再保存图时，没改过的浮点参数保持原值；此前 16～17 位有效数字的小数约有一成会变动最后一位。手写或脚本生成的图里如有这类数，升级后按文件里的原值计算：相关节点的缓存键可能变化，首次运行会重算；图参数的 `min`、`max` 或枚举取值是这类数时，已有配方可能提示“规格变了”，不影响运行，按建议更新记录即可。
- `lyflow diff`（以及 `lyflow patch --dry-run`、MCP 的 `diff_graphs`）能报出图输出的增删和改指向，以及子图实例上改动的参数。之前两份图只差这些时会说“语义上完全一样”。`--json` 的结果多一个 `outputs` 数组。manifest 里没有的参数也按图里写的原值比较，不再忽略。
- `lyflow eval`、`sweep`、`perturb` 遇到运行成功但没有某个输出值的样本（输出未激活、节点没跑到、值为空）时，只把这个样本记为 `null`（`metric_missing`，`perturb` 的锚点记 `anchor_missing`），排在第一个也不再中止整批；`--emit` 的节点端口同样处理。路径写错仍退出 4，列出的可用路径补上了这次没有值的输出和节点端口。字段名在第一个给得出值的样本上核对，此前的行已经输出。
- `--metric nodes.<节点>.<端口>.<字段>.elementCount` 能取到 Bundle 字段的元素数，之前一直是 `null`。
- `lyflow run --snapshot-dir` 记录 `--input` 实际读取的文件。之前相对路径按图所在目录去找，快照里会漏记这个输入，或记成图旁边的同名文件。
- `lyflow record` 录制途中系统时间被往回调时，帧时间仍按先后递增，录制能正常回放。之前录制显示成功，回放、发布和导出日志却报时间戳乱序。
- 几个 `lyflow patch` 或 MCP `patch_graph` 同时原地改一个图文件时排队执行，改动都会留下，不再互相覆盖却都报成功；多个 MCP 客户端与命令行同时改也一样。图旁边会多一个 `.<文件名>.patch.lock`，没有 patch 在跑时可以删掉。要写的文件在执行期间被别处改过（编辑器存盘，或另一次 patch 写了同一个 `-o`）时，这次改动报错、不写文件，重新读图后再执行。
- MCP `validate_graph` 对只有警告的图返回 `ok: true`，与 `lyflow validate` 一致，警告照常列在 `diagnostics` 里。`run_graph` 的 `diagnostics` 现在包含运行前校验出的警告（例如节点存的算子版本与当前不同），`patch_graph` 的返回新增 `diagnostics` 列出改完之后的警告。
- 修复二维拖框还在读底图点云时，重扫库目录、存为库、刷新 Python 节点或热重载可能让桌面编辑器崩溃：现在先等点云读完再更新算子，更新期间打开的底图等更新结束后再读，等待时界面不卡。
- 修复两个 `lyflow mcp` 进程共用工作目录时，一个进程查询评估或调参任务，可能把另一个进程刚跑完的那次改成 `interrupted` 并丢掉汇总。真正中途退出的运行仍记为 `interrupted`。
- 图里有 `io.save_pcd`、`io.save_image` 这类保存节点，或给 `ml.onnx_run` 设了 `engineCacheDir` 时，MCP 的 `eval` 和 `start_tuning` 可以正常评估。以前输出文件还不存在就报读取失败，评估中被改写又会判为 `failed`。`inspect_graph` 不再把这些路径列为输入：`role` 由 `input` 变为 `unspecified`，也不出现在 `dependencies` 里。
- 快照总配额用满或快照写不进去时，`eval`、`start_tuning`、`resume_job` 以及带 `--snapshot-root` 的 `lyflow eval` / `sweep` 继续跑完，不再中止并丢掉当前这一次的结果。没有快照的行 `snapshotId` 为 `null`，`eval_row` 的 `errors` 里以 `snapshot_unavailable` 写明原因。`eval`、`get_evaluation`、`get_job` 的 `snapshotUnavailableCount` 与命令行的 stderr 给出这样的行数。Windows 上杀毒软件短暂占着刚写好的快照文件时，等它放开再改名或清理，不再把配额用满报成“文件被占用”，也不再留下占配额的 `pending-*` 目录。
- `eval` 因评估期间输入文件或构建改变而返回 `failed` 时，直接在 `integrity` 和 `stderrTail` 里写明变了哪些，不用再另外调用 `get_evaluation`。
- 编辑器：在参数框里打了字、没按回车就按 `F8` / `Shift+F8` 跳到另一个出错节点时，打的值先提交给原来的节点。以前会写进跳过去的那个同类节点，或者直接丢掉。
- 编辑器：配方文件读不懂（手工改坏、留着 git 冲突标记）时，再存同名的配方会先问要不要覆盖。以前不问就盖掉，只差大小写的文件名也一样。
- 编辑器：存配方时目录里已经有只差大小写的文件（要存 `A`，盘上是 `a`），提示里列的是盘上真实的文件名。选「重新载入」读进来的就是那个文件，以前在区分大小写的文件系统上会把内存里的配方丢掉；选「覆盖」后只留编辑器里的那个，不再留下两个只差大小写的配方。
- 编辑器：给配方改名之后、保存之前，旧文件在外面被改了或新名字被占了时，选「重新载入」会把列出的文件都读进来，默认配方跟着它的配方走，只有 `index.json` 在外面被改过时也一样；没列出的配方照编辑器里的存。以前可能漏掉其中一个、清空默认配方；改名后又新建了原名的配方时，还会反过来盖掉盘上的版本。读不懂的文件列在配方管理里。
- 编辑器：把整张图的 JSON 粘进画布时，由图参数提供的参数保留图参数的默认值，不再变成算子默认值。
- 编辑器：给配方改名之后、保存之前，旧文件在外面被删掉或目录里多出了新名字的文件时，选「覆盖」可以存进去。改名中途失败会改回原来的文件名，不再留下 `~0~` 开头的配方文件。
- “保存到库”遇到库里已有同 id 的算子时，先说明会覆盖哪一个，确认后才写；选取消则什么都不改，可以换一个 id。默认库目录里已有同名文件、但它不是库里注册的那一份时（内容有误、里面写的是别的 id、改过还没重扫、同 id 的算子来自别的目录等），保存报错并保留原文件；等在跑的运行停下期间，同 id 的算子换了定义、同名文件才出现或被改过，也同样不覆盖。写出的库文件没被引擎采用时（子图没有输入也没有输出、默认库目录里另一个文件已经写着这个 id 等），保存报错、说明原因并撤回，库里原来的算子不变，改好后可以用同一个 id 再存；以前会提示“已保存到库”。子图名称带中文时，算子 id 不再默认填成 `_`、`_1`，留空由用户填写。
- 库目录在离线网络盘上时，启动、重扫、增删库目录和保存到库期间可以照常编辑。启动扫描结束前，图里的库算子暂时显示为“算子缺失”。排队的运行等库和 Python 节点都初始化完再开跑，编辑器自动补齐算子并重新校验。
- 文件损坏、算子 id 重复、库目录打不开或无法创建时，状态栏和“算子库”面板会提示具体原因。库文件变动触发的自动重扫也不再被误报为引擎热重载。

## 2.0.14

- 新增 `glue.cross_section`：在线扫 16 位高度图上逐条轮廓量胶条的基准线、胶边、胶高和截面积，用两侧或单侧基准区消除工件倾斜，剔除孤立尖点。有无胶、夹角校正与限值判定由宿主做，契约见[涂胶测量算子](glue-measure-ops.md#线扫截面算子-gluecross_section)。门限默认值按合成轮廓定，待真机核定。
- 可提取圆心与直径，按固定、等分或随机方向抽取径向轮廓，测量直线夹角与台阶高度。台阶高度支持双窗口统计、直线拟合与双平面求差。
- 三维点云边缘提取支持超过 131072 点的组织和无组织输入。无组织模式按需查询近邻，减少大点云的内存占用。

## 2.0.12

- 首次提供 Linux x64 和 ARM64 的 CPU 版运行库、原生 SDK 和完整 SDK。解压完整 SDK 后可直接运行 `bin/lyflow info` 检查引擎版本，或用 `bin/lyflow mcp` 启动 MCP 服务。Linux Python 节点通过 Unix 域套接字与引擎通信。
- RK3576、RK3588 和 RV1126B 共用 ARM64 CPU 包，目标系统需要兼容的 64 位 glibc 和 C++ 运行库。板端性能仍需按设备验证，本版不包含 RKNN 加速。
- 引擎新增孔特征定位、位姿旋转筛选与右乘偏置。深度图转点云支持镜头畸变校正。修复 Linux 二进制 PCD 回读和等横坐标立壁采样顺序引起的缺口宽度偏差。

- 编辑器记住连线查看窗口：重新打开存过盘的图时，窗口回到原来的连线、位置和视图，显示选项也保留；未存盘的图随工作区恢复一并找回。布局只记在本机，不写进图文件；锁定的运行快照不跨会话保留。
- 新增 `solutions/windshield-hole`：前风挡腰孔定位。用一张图加四个配方覆盖左右孔和 Photoneo、AL330 两种相机，并附带把现场按天落盘的深度图、内参和手眼外参转成 `lyflow eval` 样本的脚本，可用 `--jobs` 并行回放现场数据。需要 2.0.12 或更新的引擎。
- MCP 服务改为 CLI 子命令 `lyflow mcp`，随完整 SDK 的 `bin/lyflow.exe`（Windows）或 `bin/lyflow`（Linux）提供，不再需要 Node、浏览器和 HTTP 后端。Node 版 `@lyflow/mcp`（`lyflow-mcp`、`scripts/local.mjs`、`check:local`）已移除。客户端配置改为直接启动 CLI：Claude Code 的 `.mcp.json` 写 `"command": "C:/…/lyflow.exe", "args": ["mcp", "--root", "C:/work/data"]`，Codex 的 `config.toml` 写 `[mcp_servers.lyflow]` 下同样的 `command` 与 `args`，详见 [MCP 服务](mcp.md)。`LYFLOW_HTTP_BASE`、`LYFLOW_HTTP_TOKEN`、`LYFLOW_CLI`、`LYFLOW_BROWSER` 不再用于 MCP，从客户端配置里删掉；工作目录仍取 `LYFLOW_WORK_DIR`，缓存用 `--cache-dir` 或 `LYFLOW_CACHE_DIR`，快照总配额用 `--snapshot-max-total-bytes` 或 `LYFLOW_SNAPSHOT_MAX_TOTAL_BYTES`，保留天数用 `--snapshot-retention-days` 或 `LYFLOW_SNAPSHOT_RETENTION_DAYS`。
- MCP 的评估记录、调参任务和 artifact 改用新的落盘格式：旧版写下的记录读取时报错，需要重新评估或重新生成。`evaluationId`、`jobId`、`artifactId` 和出图文件名改为 ULID，记录里的时间改为 Unix 毫秒。
- MCP 工具接口的不兼容变化：
  - 输入不合法时返回 `isError` 的工具结果，报错改为中文；调用不存在的工具返回协议层的 `invalid_params`。`read_artifact`、`summarize_output` 的 `limit` 以及 `eval` 的 `maxRuns`、`timeoutMs` 不再设上限。
  - 不再有子进程：去掉子进程超时（原来 `eval`、`perturb` 为 10 分钟，其余 120 秒）和 `exitCode: -1`；`eval` 的 `timedOut` 只表示超过了自己的 `timeoutMs`。长任务由客户端取消，取消后这次调用起的运行全部停止，不留后台执行；客户端带了 `progressToken` 才发进度通知。
  - 路径：只给 `graphPath` 不给 `baseDir` 时，图里的相对路径以图所在目录为基准，与 CLI 一致；`eval`、`perturb` 等批量工具的路径参数按工作区根（`--root`）解析，越界拒绝。
  - `get_environment` 只报告进程内 core 的版本、ABI、构建身份、源码修订和 DLL 路径，以及类型数、加载的包、工作区和工作目录，不再区分 HTTP 与 CLI 两端。
  - `run_graph` 去掉 `assessments`、可视化提示和 `cancellation`，`snapshotStatus` 只有 `ready` 与 `unavailable`；超时会真正取消运行，取消或超时的运行也保存快照。`summarize_output` 去掉 `assessment`。定位、量测有效性和 OK/NG 按所属 solution 的记录契约从原样返回的记录值读取。
  - `get_node_outputs`、`summarize_output` 只读本进程最近一次运行，更早的运行通过快照查看。
  - `inspect_graph` 的 `graphHash` 按应用全部取值之后的图计算，去掉 `scope`。
  - `eval` 一律冻结评估并返回 `evaluationId`；去掉 `noCache`，改用 `cachePolicy`（默认 `cold`）；返回里不再有 `rows`、`total`、`offset`，逐行结果用 `get_evaluation` 分页读取；`rowsPath` 指向评估目录里的逐行结果，`qualitySummaries` 不再截断；有失败行时评估仍是 `status: "complete"`，`exitCode` 为 2。评估记录里的构建身份在 `build.executable`（取代 `cliExecutable`），冻结快照存 `parameters`（取代 `manifest`、`effectiveParams`）。
  - `read_artifact` 支持 jsonl 按行分页。
  - 出图在进程内用 resvg 生成 PNG，中文标签使用系统字体，`view_outputs` 等出图工具在缺字体时返回 `fontsUnavailable`。`view_output_image` 改为矢量叠画：说明文字画在图上，颜色按调色板分配而不再按 `role`，不再限制 16 个 overlay，没有快照时读最近一次运行，RGBA 图像按不透明处理；`inputIdentity` 的摘要算法变化，与旧值不可比较。
- 编辑器的结构化结果、图像叠加和二维导图导出改由后端渲染 SVG：Tauri 宿主经 `render_svg` 命令（已包含在 `lyflow_handler!` 中），HTTP 宿主需要实现 `POST /lyflow/render`，参考实现见 [HTTP 传输契约](http-transport.md#scenespec-渲染)。没有实现该端点的 HTTP 宿主无法显示这些视图。
- HTTP 契约去掉只供旧 MCP 使用的部分：`GET /lyflow/runs/:runId/snapshot`、`GET /lyflow/snapshots/...`、`POST /lyflow/run` 的 `capture` 与响应里的 `snapshotId`，以及 `/lyflow/core-info` 的 `buildIdentity`。业务服务可以删掉这些实现。
- CLI 新增子命令 `lyflow mcp`（stdio 上的 MCP 服务）与 `lyflow render`（stdin 读渲染请求，stdout 写 SVG，供 HTTP 宿主使用）。`lyflow info` 新增 `abiVersion`、`sourceRevision`。`run`、`eval` 的快照总配额在没给 `--snapshot-max-total-bytes` 时读 `LYFLOW_SNAPSHOT_MAX_TOTAL_BYTES`，保留天数在没给 `--snapshot-retention-days` 时读 `LYFLOW_SNAPSHOT_RETENTION_DAYS`。
- 端到端验收脚本指定浏览器的环境变量由 `LYFLOW_BROWSER` 改为 `LYFLOW_E2E_BROWSER`。

## 2.0.10

- `@lyflow/editor` 自带 React Flow 13，`@xyflow/react` 不再是 peerDependency。只为编辑器安装它的宿主可以删掉这项依赖；自己也用 `@xyflow/react` 12 的宿主保留原来的版本和 Vite 去重配置即可，两份互不影响。
- 仓库 `examples/` 新增两个示例图：`coarse-fine-locate`（检测粗定位后用形状匹配精定位）与 `p2-matching-multiview`（两台相机的点云先融合再做三维匹配），数据随图提供。
- 引擎 2.0.11：`register.global_3d` 的 `rmse` 改为统计场景支持点到已对齐模型的距离，没被观测到的模型表面不再计入。单视角或多视角拼接只覆盖部分表面时，读数不再被可见区域边界外的模型点抬高，可以用来判断配准与外参偏差；模型覆盖 `inlierRatio` 的含义不变。算子升到 2.0.0，质量记录契约升为 `cloud.GlobalMatches.v2`。写明 `opVersion` 为 1.x 的节点校验报错并阻止运行，按新读数复核 `maxRmse` 后把 `opVersion` 改为 `2.0.0`；`maxRmse` 沿用旧值时，原先靠它拒绝的候选可能被接受。
- 引擎 2.0.11（不兼容）：`image.shape_match` 的单个 `region` 输入由 `regions`（`vision.Poses2D.v1`）取代，算子升到 2.0.0。仍连着 `region` 的图校验报错并阻止运行；把连线经 `pose.concat` 接到 `regions`，并把 `regionMargin` 设为 0 以保持原来只用区域内边缘的行为，写明 `opVersion` 的节点改为 `2.0.0`。`image.shape_template` 的 `region` 不变。
- 引擎 2.0.11：`image.shape_match` 接 `regions` 时逐区域搜索，检测结果可以直接连上，不必先画成掩膜。`regionMargin`（默认 16 px）让区域外侧的边缘也参与打分；`angleReference=region` 时角度范围相对各区域自身的角度，`angleFlip` 另搜相差 180° 的范围；每个结果的 `attributes.roiId` 记下所属区域的 id。示例 `examples/coarse-fine-locate.lyflow.json` 改为检测结果直连 `regions`。
- 引擎 2.0.11：新增 `image.detr_preprocess`、`image.detr_decode`，配合 `ml.onnx_run` 的 `rf-detr`、`d-fine` 模型契约对接 RF-DETR 与 D-FINE 官方导出的 ONNX，SDK 附带两个示例图与模型导出脚本。
- 引擎 2.0.11：`image.yolo_preprocess` 的 `outputFormat` 新增 `obb`、`obb-end2end`，`image.yolo_decode` 输出带角度的旋转框；`ml.onnx_run` 的 `yolo-detection` 契约接受对应的输出形状。
- 引擎 2.0.11：`ml.onnx_run` 新增 `executionProvider`（`cpu`、`cuda`、`tensorrt`）、`deviceId` 与 `engineCacheDir`。选了 GPU 后端而环境不满足时报错，不会改用 CPU。发行的运行库仍是 CPU 版，引擎资产 Release 另附 `lyflow-onnxruntime-cuda12-win-x64-v2.0.11.zip`，解压覆盖后启用 GPU 后端，所需环境见[发行说明](deployment/packaging.md#gpu-推理)。

## 2.0.9

- 桌面编辑器的“工作流”面板新增“示例”一栏，提供九个开箱即用的工作流，涵盖两种刻字深度测量、平面度、条码与二维码识别、条纹宽度与灰度判定、轮廓间隙与面差、CAD 轮廓定位、三维点云模板匹配、表面凸起与凹陷检测。点开时把图和它读取的数据复制到“文档\LyFlow\示例\<示例名>”再打开，可以直接运行、修改和保存；已经复制过的再点开会保留之前的改动，旁边的“恢复原样”按钮用附带的原件覆盖副本。示例清单来自引擎 SDK 的 `examples/gallery.json`，所用 SDK 没有清单时不显示这一栏。
- 引擎 2.0.8：新增 `fit.plane_3d` 鲁棒平面拟合，取代 `segment.ransac_plane`（端口相同，引用旧 ID 的图报错并提示改用新算子、复核下游阈值）；刻字深度改为 `image.engraving_depth`，直接读线扫高度图，`cloud.engraving_depth` 下线；新增 `cloud.flatness` 平面度（最小区域法、拟合平面法）；点云算子多线程并行；读写 TIFF。SDK 附带刻字深度和平面度示例及示例清单。C ABI 不变。

## 2.0.6

- 编辑器窗口窄到放不下“左侧面板 + 画布 + 参数面板”时（例如桌面窗口最小宽度 900 且参数面板开着），左侧的节点 / 工作流面板自动收起，画布保留至少 320 px，参数面板完整留在窗口内；加宽窗口后按原来的面板和宽度展开。收起期间点击导航栏的“节点”或“工作流”会提示加宽窗口，仍可按 Tab 搜索添加算子。
- Rust 宿主（`lyflow-app` 的 `host` feature）实现 `SceneProvider` 时直接实现 `scene_inputs`，返回 `SceneInputs { clouds, profiles }`；只注入点云的旧方法 `inputs` 已移除，原来实现 `inputs` 的宿主把返回值包进 `SceneInputs { clouds, ..SceneInputs::default() }`。
- `lyflow` 各子命令只接受自己用得到的选项。给了别的子命令的选项（例如 `lyflow validate g.json --samples s.jsonl`）现在报“lyflow validate 不支持选项 --samples”并以退出码 4 结束，不再静默忽略。
- Rust 宿主（`lyflow-client`）启动运行改用 `RunHandle::start_with(core, spec, |event_json| …)` 和 `Core::run_with_frame(spec, frame, bindings, |event_json| …)`：传一个闭包接收每条事件的 JSON 文本，不再需要 `unsafe` 和 `extern "C"` 回调。原来带裸函数指针和 `user` 指针的 `unsafe RunHandle::start` / `run_with_frame` 已移除。
- `lyflow-client` 的 `self_check`、`cache_set_dir`、`output_save`、`import`、`migrate` 改为返回 `CoreError`，与其余接口一致。core 给出的失败原因在 `CoreError::Rejected`，导入或迁移的诊断数组在 `CoreError::Diagnostics`，错误文本不变；宿主原来按 `String` 处理的地方改用 `e.to_string()` 或匹配这两个变体。
- Rust 构建改为仓库根的 Cargo workspace，本地构建产物从 `bridge/target/` 移到根目录 `target/`，例如 CLI 位于 `target/release/lyflow.exe`。以 git 依赖 `lyflow-app` 或 `lyflow-client` 的 Rust 宿主需要 Rust 1.97 及以上。
- 引擎 2.0.7：旧图按当前契约校验，需要迁移的节点（旧主版本，或用了已改名、已删除的参数、端口、算子 ID）不能再直接运行。诊断标出问题节点，写明要改成什么、含义是否变化以及需要确认的行为差异，由用户手动修改；`lyflow migrate` 只处理图级契约升级，不再改写旧节点。
- 编辑器打开旧图（包括从自动备份恢复）时不再自动迁移，也不再提示“迁移了 N 个（保存后生效）”：图保持原样，不标为未保存，也不多一条撤销记录。需要迁移的节点在画布上标红，检查器的“校验”栏列出手动修改说明；改好之前不能运行。
- `lyflow migrate --write` 只写入图级契约升级的结果，不再改写旧节点。报告里的迁移诊断只作为手动修改说明，不会让命令失败；原图仍用着已删除或改名的参数、端口时照常报错。
- 打开图的回包（Tauri 命令 `load_graph` / `read_backup`，HTTP `GET /lyflow/files/graph` 与 `/lyflow/files/backup`）不再带 `migrations`。`@lyflow/editor` 的 `LoadedGraph` 只剩 `doc`，移除导出的 `isMigration` 与类型 `MigrationAction`、`MigrationEdits`，`GraphDiagnostic` 新增可选的 `notes`。自定义 Transport 的 `loadGraph` / `readBackup` 只需返回 `{ doc }`。
- MCP 服务（`lyflow-mcp`）的工具调用多带或拼错参数名（例如把 `jobId` 写成 `jobid`）时报 `Unrecognized key: "jobid"` 并拒收，不再丢掉多余参数后按默认值照跑；`tools/list` 里各工具的输入 schema 相应声明 `additionalProperties: false`，不带参数的 `get_environment`、`list_port_types` 也一样。`samples[]` 的样本对象仍按 eval-sample schema 允许额外字段。
- MCP 服务改用 zod 4：参数校验失败的提示改为 zod 4 的措辞，例如 `Required at jobId` 变为 `Invalid input: expected string, received undefined at jobId`；整数参数只接受 ±(2^53−1) 以内的值；`tools/list` 的 schema 写法有少量等价变化（复用的子 schema 内联展开而不是 `$ref`、整数带 `maximum` 等）。工具名、必填项与结构化结果的字段不变。
- 引擎 2.0.6：`gap.seam_circles` / `gap.fit_gap_circles` 每侧新增 `leftSource` / `rightSource`（`fit` 或 `reference_end`）与 `leftReferenceAlong` / `rightReferenceAlong`。`reference_end` 时该侧不拟合，按参考线靠缝端点放固定半径圆，配合 `flow.fallback` 在单侧圆角缺点时给出带补位标记的间隙读数。缺省行为不变。
- `@lyflow/editor` 的类名统一加前缀，不再与宿主页面的同名类互相影响：根元素 `.app` 改为 `.lyflow`，`.app__body` 这类改为 `.lyflow__body`，其余如 `.toolbar`、`.tag`、`.is-active`、`.lf-btn`、`.lf-modal` 改为 `.lyflow-toolbar`、`.lyflow-tag`、`.lyflow-is-active`、`.lyflow-btn`、`.lyflow-dialog`；`qs-*`、`react-flow__*` 不变，编辑器对 React Flow 的覆盖只作用在 `.lyflow` 以内。根元素不再带 `data-lyflow-editor` 属性，改用 `.lyflow` 选中。按旧类名改编辑器样式的宿主需要换成新类名。
- `@lyflow/editor` 不再自己加载 qing-steel 样式。宿主在入口处、导入编辑器之前引入一次 `qing-steel/tokens.css` 与 `qing-steel/components.css`，不引入时编辑器没有主题与控件样式。宿主在 qing-steel 之后改过的 token 不会再被编辑器重复加载的那份盖掉。
- `@lyflow/editor` 的 `EditorDialogs` 移除早已不再调用的 `confirmDiscard`。仍在对象字面量里写着它的外部宿主删掉这一项即可，运行行为不变。
- 公共 schema 按 2.0.x core 的实际输出收紧：`run_started` 必带 `isolate` 与 `force`，`node_state.stats` 必带 `outputsAvailable`，`run_finished` 的 `attached` 与 `attachedStale` 同时出现，`run_finished.diagnostics[]` 必带 `severity` 与 `phase`；子图对外参数（`subgraphs.*.params[]`）与 manifest 片段的节点、边、端口提示改按算子参数与片段文件的同一份定义校验，拼错或多出的字段不再放过。输出值（`value`）列出各类型的字段。core 产出的事件与 manifest 不受影响；自己构造事件或 manifest 的宿主、测试桩需要补上这些字段。
- `@lyflow/editor` 导出的契约类型（GraphDoc、OperatorDesc、ExecutionEvent 及其组成部分）改由 schema 生成，与 schema 逐字段一致：`GraphDoc.schemaVersion` 是字面量 `1`，`groups` 有了具体类型；子图定义的 `inputs`、`outputs`、`params` 与子图输入的 `to` 按 schema 是可选的；`ParamSpec` 带可选的 `type` 与 `default`；`OutputValue.min` / `max` 包含 Image 的逐通道数组，`descriptor` 需要用 `parseProfileDescriptor` 解析；`RunSummary.contractViolations` 有了元素类型；`RunDiagnostic` 只含 schema 里的字段。`Param`、`SubParam` 改为类型别名，`interface X extends Param` 仍可用。新增导出 `GraphGroup`、`ManifestSnippet`、`SnippetEdge`、`SnippetPorts`、`TransformValue`、`CurveValue`、`ContractViolation`、`StatValue`。

## 2.0.5（已发布）

- 新增 `pnpm sdk:restore`，把版本锁对应的原生 SDK 恢复到 `build/native-sdk`。未设置 `LYFLOW_NATIVE_SDK` 时，`pnpm dev`、`pnpm check`、`pnpm e2e` 和 Cargo 构建都使用该目录，新开终端无需重新设置环境变量。
- `pnpm app:dev` 浏览器模式直接读取已恢复 SDK 的算子清单，不再需要手动复制 `manifest.dev.json`。
- 移除重复的 `pnpm dev:app` 入口。
- `pnpm dev` 启动和改动 bridge 后的增量构建更快，桌面窗口打开时前端模块已预先转换。
- `lyflow eval` 新增 `--emit <值路径>`，每行 `eval_row` 在 `values` 里原样带出图输出或节点端口处的对象、数组与标量，批量回放可逐样本取 bundle、线段方向等结构化结果。`eval_row` / `perturb_row` 的 `errors` 改为 `[{nodeId, code, message}]`，带出出错节点和说明；旧版写出的行不能再用于 `--resume-rows`。
- `lyflow run` 新增 `--events all|errors|none`。批量调用可只保留出错节点、error 级日志和 `run_finished`，或完全不写执行事件，只读 `--outputs` / `--summary`。
- 引擎 2.0.5：同一 ONNX 模型被多次运行同时推理时不再排队，`eval` / `sweep` / `perturb --jobs N` 和宿主并发调用的吞吐随并发数提升，结果不变。

## 2.0.4（已发布）

- 新增双组分胶色差测量。用合格胶面和两种纯色组分建立参考模型，逐像素量出偏黄、偏蓝的方向和程度，沿胶路分别测量条纹面积、可见长度及含短高光的跨度。接口见[混胶色差](../solutions/glue/README.md#混胶色差)。
- 开发 CLI、MCP 与桌面工具时从版本锁恢复正式 SDK。原生引擎及算子开发入口转到 lyflow-engine。

## 2.0.3（已发布）

- Windows Release 增加带 CLI 的完整 SDK 和可独立安装的编辑器 tarball。

- CLI 和桌面工具支持通过 `LYFLOW_NATIVE_SDK` 使用同版 Windows x64 原生 SDK。公共工具仓提供版本锁，可按 SHA-256 和引擎修订校验下载的 SDK。
- 编辑器插入已有图节点时保留原参数和契约版本，用户可以根据校验提示修正旧配置。
- 修复 Windows 下通过 `pnpm dev` 启动桌面开发环境的问题。
- 按索引移除点现在保留点序。紧凑删点统一使用 `segment.extract_indices` 的 `rest` 输出，使用旧紧凑模式的图会报错并提示手动改接。
- 刚体定位点间距检查只比较点对距离，刚体配准统一使用 `pose.rigid_register`。含旧 `mode` 的图会报错并提示手动修改。
- 算子库将工件位姿分组中的工作空间、几何变换与升维、点云裁剪与分类节点移入各自分组。
- lyFlow 桌面应用采用新的「节点汇流」图标。

## 2.0.2（已发布）

- 编辑器发布包带齐随包可视化副本依赖的全部模块。2.0.0 与 2.0.1 的包缺 `results.js`，宿主的打包器在加载编辑器时报找不到模块。

## 2.0.1（已发布）

- 整节点注入可以只给一部分输出：没给的输出不存在，下游的可选输入按未连接处理，必填输入报 `missing_input`。带 `gap.load_profile_pair` 的 StandardGap 导入图由此可以直接注入两路 Profile，不必再提供 `sourceInfo`。
- 编辑器发布包的全部源文件都引用随包的可视化副本，宿主不再遇到找不到 `@lyflow/visualization`。
- `@lyflow/editor` 把 `qing-steel` 列为 peer 依赖，由宿主直接安装并与编辑器共用一份。升级的宿主需要在自己的依赖里加上 `qing-steel`。

## 2.0.0（已发布）

- 同一 Windows 运行库交付 Gap、DTS 和 Glue 三个场景包及其配套标准算子。
- StandardGap 导入图使用独立的锚窗、轮廓重叠观测和公差比较节点。Glue 彩色卡尺可以单独输出原始观测，也可交给场景节点按邻站补缝。
- DTS 使用原生 Profile 和显式几何单位。Gap 历史黑盒退役，历史对照工具直接读取基线 CSV。
- 1.x 图用于核对业务目标、输入和参数。本主版本用当前算子重新搭图，旧文件保持原样。见[退役与搭图说明](operator-package-migration-plan.md#m7-退役与统一交付)。

## 1.4.5（已合并）

- 邻域高度、料箱计数、深度候选、截面测量、几何体查询和约束拟合可在图里单独取用，并接入各自的尺寸更新或判定节点。旧组合图通过 `lyflow migrate` 的显式规则改写。
- `workspace.load` 随 `std-geometry` 的工作空间模块提供。YOLO、YOLOX 和 OCR 的 Tensor 解码移入 `std-ml`，`gen.synthetic` 移入 `std-pointcloud`，公开 ID 沿用。

- 涂胶场景通过 `LYFLOW_PACKS=solution-glue` 启用。通用图像响应、卡尺候选、颜色打分和模板定位随 `std-image` 提供，保存图中的算子 ID 沿用。图像和涂胶可在无 PCL/ONNX Runtime 的组合中运行。
- 涂胶宽度、边距和飞拍卡尺使用带坐标帧及 m/mm 单位的版本化平面标定。旧图用 `lyflow migrate` 的 `planeCalib.v1` 规则显式接入适配节点。未接标定时继续输出像素量测。

## 1.4.4（开发中）

- M4b新增6项公共Profile选择/稳健拟合、3项度量及`geometry.box_2d`，完整审计组合为271项原生算子；稳健拟合显式依赖PCL可选模块，轻量选择/几何/度量不引入视觉后端。
- 原槽/物理源索引保留在原生Profile，Indices绑定实际输入cloud.id，保槽不虚报移除数。
- 旧Gap直线/面差/间隙/位移复用公共静态核，4项patch版本隔离缓存；42已有定义直线、281已有定义量测逐位一致，12非法输入行为更严格，不能宣称全部历史输入兼容。
- 旧图迁移改为离线执行：编辑器和宿主加载时不再自动升级，图中带`contractUpgrade`或已退役的DTS/Gap节点时报`migration_required`并提示命令，运行`lyflow migrate <图> --write`（或`--request <文件>`）迁移后保存。迁移规则由提供算子的包注册，C ABI新增`lyflow_migrate`；执行状态不再返回`graphUpdate`，SDK头`graph_contract_upgrade.h`改为`graph_migration.h`。
- 执行器对算子输出的Bundle逐字段做与顶层输出相同的Profile/点云/图像自洽校验，字段非法时报`internal`并指明字段；算子不再重复检查执行器已保证的参数枚举、范围与端口类型。
- Profile公共算子删除来源集合、`profile.CompositeSources.v1`、`provenance`输入输出及内容指纹；几何上下文统一为只记录坐标帧、分析平面与手性的`profile.Geometry.v3`，几何内容不再与上下文绑定。合并轮廓的`sourceId`改为可读的`derived:composite/a+b`。相关算子升为2.0.0，旧图运行`lyflow migrate`删除连到已退役端口的边。Gap与DTS同步删除来源端口、来源闸门和各类指纹及读取时的重算比对：Gap场景、特征、模板与模型Bundle升为v3，`GapResultBundle`升为schemaVersion 4并去掉`source_evidence`，`gap.labels_from_logits`去掉`modelInput`，DTS的`dts.flush`、`dts.profile_bundle`去掉只用于指纹比对的`metal`/`foot`输入；涉及的算子升主版本。
- 点到直线有符号距离只保留公共`metrology::signedPointLine`一份实现：点线面差、稳健直线ROI求交、轮廓直线最近样本和Gap旧引擎都改用它的双精度计算，结果相对原float计算只差舍入，`metrology.flush_point_line`、`profile.nearest_to_line`升为2.0.1、`gap.measure_reference`升为1.0.1隔离缓存；正法向参考与直线法向的正交判定改为精确。删除无调用方的`profile_kernel` `Line::signedDistance`。
- std-profile升级0.5.0、std-metrology升级0.4.0、std-geometry升级0.7.0、gap与dts升级0.2.0；产品1.4.4保持1.4系列C ABI布局。旧8ID、场景/Bundle及六导入器迁移留M4c，整个M4尚未完成。

## 1.4.3（M4a已合并）

- M4a将双迹线RANSAC、轴向重试、圆LM细化、固定半径与软先验抽为公开的`profile_robust_kernel`静态核；旧点云接口仅做数据适配，保持原算子ID、版本、端口与参数。
- 包支持声明`OPTIONAL_MODULES`，构建可用`LYFLOW_MODULES`显式选择后端；默认Profile/DTS链继续使用轻量内核，PCL拟合SDK组件显式加载后端依赖。
- 产品1.4.3沿用1.4系列C ABI布局。M4公共Profile节点与Gap场景/模型/导入器迁移继续按后续切片验收，不以本次公共核提取视为M4完成。

## 1.4.2（开发中）

- M3新增原生Profile输入/保槽清洗/分面/拟合/成对变换与公共米制度量；旧轮廓分析三算子迁归属，原ID/版本/数值契约保持。
- DTS场景移至`solutions/dts`，显式`solution-dts`包；五场景节点v2使用完整Profile上下文和真实米制几何，业务测量保留毫米/原符号。旧清洗/分面ID通过显式来源图迁移退役，不保留重复算法。
- CLI增加完整LYPR输入与显式`dtsProfile.v1`迁移保存，Rust/编辑器共享原子整图替换并遵守拓扑锁；未知来源或缺元数据拒绝猜单位。
- SDK交付轮廓两静态核及Eigen5.0.1许可；Eigen仅编译期使用，安装后静态消费者不需要Eigen/PCL/OpenCV/ORT或core运行库。产品为1.4.2，C ABI布局沿用1.4系列。

## 1.3.11（开发中）

- P2阶段5补齐有标定的深度/正交栅格、原生像素与点索引关联、五类深度处理、显式补值、物理缺陷、三角网格截面及已知半径三维圆孔链。
- 增加有限/连续对称轴处理、跨帧位姿比较、刚体参考模板与实际残差（检查与要求可观测变换的配准入口分开）、二维升维、三维形状/掩膜投影及平面回投、批量几何裁云/移除和确定性盒体采样。
- std-image0.8.0、std-pointcloud0.4.0、std-geometry0.3.0；产品/ABI字符串1.3.11，复用既有原生端口与C ABI，保持1.3系列兼容。

## 1.3.10

- P2阶段4新增原生语义分割、逐ROI掩膜保留/替换、完整OCR检测/方向/CTC链、条码解码/二维码单元增强，以及显式时间戳标注加载。大数组沿用原生Tensor和Image，上游输入只读。
- ONNX增加串行批处理与固定模型契约复核；公开模型及自有夹具单独准备，不内嵌权重。ZXing-C++固定3.1.1，私有C++20静态后端不改变C++17 SDK要求。
- std-image0.7.0、std-ml0.3.0；产品与ABI字符串1.3.10，不新增C ABI符号或数据种类，保持1.3系列兼容。

## 1.3.9

- P2阶段3新增Marker解码/PnP、显式工作空间帧文件，以及原生特征Tensor的梯度形状模板/多实例匹配；输入只读，输出通过单位、坐标帧、歧义和质量门控。
- 默认OpenCV升级到5.1.0固定源码最小模块，迁移geometry/objdetect接口；ONNX Runtime CPU升级1.32.0、oneTBB升级2023.2.0，KISS固定正式v1.0.2。PCL1.15.1已为最新稳定版；完整版本依据见[依赖审计](dependency-stable-audit.md)。
- std-image0.6.0、std-ml0.2.1、std-pointcloud0.3.1；产品与ABI字符串1.3.9，复用现有端口和C ABI，保持1.3系列兼容。STag仅交付MIT字典，自有解码器不编入原ED/LSD源码。

## 1.3.8

- P2 阶段2新增高度/清框/平面片规则、正交深度高度图，以及加权几何约束拟合和六轴局部位姿搜索。
- Windows CPU 三维匹配采用固定修订的 KISS-Matcher max-core/GNC 与 small_gicp GICP；新增模型模板、原场景 ROI、多实例/显式对称质量、点云边缘、可见面采样与标定投影组合。FoundationPose 单列可选 GPU 方向，本轮不编入运行库。
- std-pointcloud 0.3.0、std-image 0.5.0，产品与 ABI 字符串 1.3.8；复用原生数据和现有 C ABI，保持 1.3 系列兼容。固定 CPU 依赖源码、Windows 补丁与许可证，排除 PMC 和 LLVM 非再分发运行库。
- 新增显式参数档位及高度/拟合/匹配示例。毫米级合成样本验证与真实工业精度、遮挡容忍和现场节拍分开记录，见[后端选择](p2-3d-matching-backends.md)。

## 1.3.7

- P2 六阶段交付的第一项 A05：std-image 0.4.0 新增高光亮脊与直线段检测、碎片分组、旋转区域和支持点质量输出；灰度/RGB/RGBA、u8/u16/f32、ROI及预览坐标契约明确。
- 复用 Pose2D 集合表达旋转区域，原生图像提供亮脊掩膜及叠图；低对比、退化或质量不足不生成虚假成功，候选/支持点/计算量限制显式报错。
- 新增可运行示例与跨接口回归；产品及 ABI 字符串 1.3.7，保持 1.3 系列兼容，不增加数据种类或依赖。

具体算法、支持矩阵和剩余验收边界见 [高光源码分析](p2-highlights-analysis.md)；后续阶段及合并门禁见[六阶段跟踪](p2-sequential-delivery.md)。

## 1.3.6

- std-value 0.2.0 新增 `value.expression` 受限表达式计算，支持有界数值/布尔公式、白名单函数、单位校验及公式内部短路；图与 CLI 校验会检查完整语法和资源限制。
- 提供均值、阈值与 `flow.select` 组合示例及执行器/C ABI/C++ SDK 一致性回归。固定八个可选值输入，沿用现有图调度，不动态重建端口或增加 ABI。
- 产品和 ABI 字符串为 1.3.6，保持 1.3 系列兼容。本次交付 P2 的 A01 首项，其余扩展链仍按计划推进。

## 1.3.5

- P1 新增 55 个节点：原生点云集合、统计/PCA/包围盒、聚类与多平面、三维配准、剖面、PLY/STL；受校验位姿及集合、坐标变换；图像颜色/拼接/实例矩形掩膜、圆弧/环宽、相机标定、棋盘外参、离散 NCC 模板匹配。
- 检测链支持 YOLOv8、YOLO11、YOLO26，以及固定 YOLOX-Nano；显式区分常规检测头与端到端输出，复用原生 Tensor、ONNX Runtime 和 Pose2D 结果。SDK 提供固定公开模型准备脚本，运行库不内置权重。
- std-pointcloud、std-geometry、std-ml 为 0.2.0，std-image 为 0.3.0；产品及 ABI 字符串为 1.3.5，不新增 Data::Kind 或 C ABI 符号，保持 1.3 系列兼容。
- 增加真实模型、三维链与接口一致性门禁；小型版本化 Record 仅承载元数据，点云、索引、图像和 Tensor 保持原生数据。配准与剖面质量以实际 float32 输出重新验证。

详细支持范围和仍未覆盖的外部模式见 [P1 点云](p1-analysis-cloud.md)、[位姿](p1-analysis-pose.md)、[图像](p1-analysis-image.md)、[检测](p1-analysis-detection.md)。软件回归不代表工业现场精度、节拍或设备验收。

## 1.3.4

- 新增无 PCL/OpenCV 依赖的 std-value、std-geometry 包：有限数值/布尔/文本、有界列表、算术/比较/逻辑、原生点线圆/平面、距离/垂足/求交。采用受校验的版本化 Record，不增加 Data::Kind 或 C ABI 符号。
- std-image 0.2.0 新增通道转换、区域/颜色掩膜、整数桶统计、稳定连通域、差分/变化判定、投影选边、直线卡尺及内外宽度量测；位深、坐标、无目标和资源预算见包指南。
- 逐项核对 23 个 P0 外部算子的本机源码后独立实现；有符号间隙、垂足、变化开运算、共同边缘抑制等采用明确模式。外部工件对象、原生云集合、完整 ORB/SE(2) 差分配准及旋转工件全局宽度仍保留边界。
- 新增合成条纹的完整流程示例及执行器/C ABI 回归，CI 增加点名包的图像组合门禁；正式包清单加入两个新包和必需算子。产品与 ABI 字符串为 1.3.4，兼容 1.3 系列既有 C ABI。

契约、支持矩阵和可运行示例见 [P0 源码分析](p0-operator-analysis.md)，不代表设备或生产质量验收。

## 1.3.3

- `widthPolicy=extent` 下，彩色卡尺与粗跟踪把外侧是饱和或过暗背景（打磨面反光、黑色零件）的胶边按真边处理：边外的无信息区之后先遇到明确背景，或一直延伸到观察边界且宽度不小于邻站参考 0.55 倍时，`loComplete`/`hiComplete` 为 true，新增 `loBackground`/`hiBackground` 说明外侧背景。半宽、高光后又紧接胶色的仍为不完整。
- 宽胶面上全无信息、且不宽于两侧胶段的镜面反光带并回一条胶，可宽过 `mergeUnknownGap`；紧挨着的两段（胶里浅谷被半高拆开）直接并；合并不再按邻站参考宽设上限，局部鼓包按实际宽度输出；隔着比可见胶更宽的无信息区才出现的胶色视为另一处胶，高光与暗区 / 背景交界处一窄条过渡色（不宽于 max(4 px, 可见胶宽 / 10)）不算胶，均不再阻止认边。
- 彩色粗跟踪在一侧真边、另一侧走出 ROI / 图像时照样出胶点（有稳定宽度时取真边加半个参考宽），宽度不进历史。
- 产品与 C ABI 版本 1.3.3，glue 包 0.3.3，`glue.color_runs`/`glue.color_track` 1.2.0；默认 `range` 策略行为不变，C ABI 与 1.3 系列兼容。

验证范围为公开算子图的饱和背景认边、反光带合并、贴画面边跟踪及已有彩色回归；现场件的离线对比只说明测量完整度改善，不代表宿主生产判定或全件验收已完成。

## 1.3.2

- `glue.color_track` 与 `glue.color_runs` 新增显式 `widthPolicy=extent`，在固定搜索范围内保留超过预期宽度的完整胶条。默认 `range` 继续执行原宽度与合并上限，旧图无需迁移。
- 彩色跟踪将同等候选歧义和不完整边界保留为无信息证据，不以观测片段中点拟合胶路。真实背景仍阻断合并。
- 彩色卡尺在新策略中区分搜索端点、ROI、图像、高光和暗区原因；既有外边完成标记保持有效。详见[彩色算子契约](glue-measure-ops.md#134-gluecolor_track-彩色粗跟踪)。
- 产品与 C ABI 版本统一为 1.3.2，glue 包为 0.3.2；C ABI 与 1.3 系列兼容。算子策略需由宿主明确选择，不依据 DLL 版本静默改变测量行为。

验证范围为公开算子图的宽胶/局部鼓包、反光裂分/背景双胶、边界截断回归及已有彩色回归；不代表宿主生产判定或现场全件验收已完成。
