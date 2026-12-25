# 库算子目录的设置

> 2026-09-29。库算子本身见 [ADR-0010](adr/0010-subgraph-by-expansion.md)。

## 目录从哪来

完整列表按这个顺序，后面与前面重复的去掉（Windows 上不分大小写、不分斜杠方向）：

1. **默认目录** `<app data>/library/`（`%APPDATA%\com.lyflow.app\library`）——「保存到库」写这里，永远在第一个。
2. **设置里加的** —— 工具栏「库 ▾」里增删，存在 `<app data>/library-dirs.json`：`{ "extraDirs": ["D:/libs", …] }`。
3. **环境变量** `LYFLOW_LIBRARY_DIRS`（分号分隔）—— 面板里标出来，只读。

`<app data>` 默认是 `%APPDATA%\com.lyflow.app`。环境变量 `LYFLOW_APP_DATA_DIR` 设为一个目录时整个换成它：库目录设置、`library/`、`snippets/`、Python 配置、最近文件和未存盘图的自动备份都改读写那里，桌面与 CLI 一致。
并行的验收和测试靠它让每次运行用自己的临时目录，不读也不写开发者自己的那份；平时不要设。

**app 与 CLI 读同一份**（`bridge/src/library_settings.rs`）：两边各算一份迟早漂开，就会出现「界面里能跑、CLI 里报缺算子」。
嵌入宿主经 `HostConfig.library_dirs` 整个指定了目录时，以宿主为准，面板只读并写明「目录由宿主配置」。

## 同 id 的库算子

「保存到库」写 `<默认目录>/<id>.lyflow-op.json`，算子 id 是 `lib.<id>`。

- 库里已经注册了 `lib.<id>`（不管来自哪个目录）时，编辑器先说明会覆盖哪个算子，确认后才写。原来那份在别的目录时文件不动，
  但默认目录排在最前，之后生效的是新写的这份。
- 默认目录里已经有这个文件时，只有它就是库里注册的那份（id 对得上，内容与注册的定义相同，浮点数允许差最后几位）才覆盖。否则保存报错，文件不动：
  可能是刚放进来或刚改过还没扫到、内容有误、里面写的是别的 id，或者库里的 `lib.<id>` 来自别的目录。
- 写之前要等在跑的运行停下，轮到写时按同样的规则再查一遍。这段时间里库里的 `lib.<id>` 换成了别的定义（原来没有、刚扫进来的也算），
  或者默认目录里多出了这个文件、它被改过，同样报错、文件不动。定义以发起保存那一刻库里的为准，确认框开着时库里的变化不会再问一次。
  发起时就能判断要拒绝的保存不会停掉在跑的运行。
- 写完立刻重扫。引擎没采用这个文件（子图没有输入也没有输出、输出来源的节点不存在、端口类型不认识，
  或默认目录里排在前面的另一个文件写着同一个 id）时，保存报错并说明原因，写入撤回：原来有的文件恢复，原来没有的删掉。

## 界面

工具栏「库 ▾」：列出三类目录；粘贴路径回车（或「浏览…」，宿主给了选目录对话框时才有）添加，× 去掉（目录本身不删）；
改了**当场保存并重扫**，manifest 跟着换。「重扫」照旧在里面 —— 库文件是手工放进去的，不重启就生效。

新加的目录**下次启动**才会被 watcher 盯着自动重扫；在那之前改了库文件点「重扫」。

## 接口

| 层 | 读 | 写 |
|---|---|---|
| Tauri 命令 | `get_library_settings` → `{ defaultDir, extraDirs, envDirs, editable }` | `set_library_dirs(extraDirs)` → 写设置、重扫，回 `{ status, manifest }`（同 `refresh_library`） |
| Transport | `getLibrarySettings()` | `setLibraryDirs(extraDirs)` |
| HTTP | `GET /lyflow/library/settings` | `POST /lyflow/library/dirs`（桩服务器没有库目录：只读的空设置、写回 501） |

## 测试

- `bridge/src/library_settings.rs`：读写往返、规整（去空白 / 去空串 / 去重）、合并顺序、坏文件当空。
- e2e `subgraph.mjs` 的库算子分组：面板里添加目录 → manifest 里出现那个目录的库算子、CLI 的 `lyflow manifest` 也有、× 去掉就没了；设置写在真的 app data 里，收尾还原。
