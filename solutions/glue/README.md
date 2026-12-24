# solution-glue — LyFlow 领域算子包：涂胶检测

版本 0.7.0，**默认关闭**（ADR-0015）。打开它：`$env:LYFLOW_PACKS = "solution-glue"`（与别的领域包一起：`"solution-gap;solution-dts;solution-glue"`）。

彩色跟踪和量宽对胶内高光、低置信度色谷采用同一套受约束合并：邻站或稳定历史胶宽可以扩大搜索范围，但明确背景不可跨越，合并宽度与中心须符合参考并优于原片段。外边被遮住时保留不完整标记，不用参考宽度替代实测；参数与输出契约见 [彩色测量算子](../../docs/glue-measure-ops.md#13-彩色测量算子)。

对胶枪相机的一帧图像，用几个叫得出名字的积木量出胶宽、查出断胶、量出胶到零件边的距离，并判 OK / NG
（[docs/当前指南](../../docs/glue-integration.md) §2，G2）。一张检测图 6 个节点：

```
io.load_image → glue.bead_path → glue.bead_width → glue.bead_breaks ─┐
   读图            定胶路            量胶宽      └→ glue.edge_distance → glue.judge
                                                      量边距            判定
```

拍照点固定、胶该在哪里事先知道的（相机装在胶枪上，逐拍照点检测），把 `glue.bead_path` 换成
**`glue.taught_path` 示教胶路**：胶路不从图里找，由示教的折线给定，下游一个不改（[§ 示教胶路](#示教胶路glue-plan-6g5)）。

本包已适配主线 Image ABI v15，复用 `lyflow::cvx`。完整运行接受 **u8 灰度、RGB、RGBA**；其他位深先经 `image.normalize`。
缩小预览图无法与示教模板、站点文件及标定对齐，会明确报错，请用完整运行。
包机制见 [docs/op-packs.md](../../docs/op-packs.md)，迁移及验收见 [集成记录](../../docs/glue-integration.md)。

## 目录

```
solutions/glue/
  algo/      算法内核（D1–D16）：响应图、卡尺、定胶路、逐站、零件边、人造断胶；color.h 是彩色胶条的颜色模型与彩色跟踪，section.h 是线扫高度图的截面。纯函数
  ops/       17 个算子 + 四种 Bundle + 片段注册；Record / Bundle 的读写在 common.cpp
  tests/     doctest（合成图：已知宽度、断口、边距、标定，§4 第 13 条）
  snippets/  随包的片段「涂胶检测」（glue.bead_inspect）
  graphs/    glue1 / glue2（随动单帧检测）、taught（逐拍照点示教胶路）、flyshot（飞拍定位 + 逐点卡尺）、
             measure（1.2 测量算子的参考连法：逐帧定向）、color（1.3 彩色算子的参考连法：示教建模 + 生产打分）
  tools/     真实帧的批量评估（灰度 / 彩色）、人造断胶数据集、叠画缩略图（只调 lyflow CLI，D14）
```

**算法只有一份**（D11）：积木算子、doctest、CLI（`lyflow run / eval / dump`）走的都是 `algo/` 里的同一组函数；
积木之间经 Bundle / Record 交接，下游积木不重算上游的结论（`bead_width` 自己再算一次它那一块的响应图，
与 `bead_path` 用同一个函数、同一个结构元）。

## 使用与原生开发

正式 SDK 已包含涂胶场景。自定义原生组合、实现和现场帧评估工具见[引擎仓 Glue 场景](https://github.com/STL-TECHNOLOGY/lyflow-engine/tree/main/solutions/glue)。

响应图、扇扫、法向候选、颜色打分与模板定位由 `std-image` 注册，沿用原 `glue.*` ID。只启用图像和涂胶场景时，设置 `LYFLOW_STD_PACKS=0` 与 `LYFLOW_PACKS=std-image;solution-glue`。此组合使用 OpenCV 与几何核。

## 约定（glue-plan §2.1）

- **坐标**：图像像素，x 向右、y 向下、像素中心在整数坐标。所有位置、长度默认 px。
- **胶路参数 s**：从喷嘴出胶点沿胶路的弧长（px）。胶路的第一个点离喷嘴恰好 `zone.start`，之后按这条（平滑过的）
  胶路的真实弧长累加；**检测区** `zone = [start, end]` 是 s 的一段。
- **站**：检测区里每隔 `stationStep` 一站；切向 `t` 指向远离喷嘴的方向，法向 `n = (−t.y, t.x)` 指向行进方向的右侧。
  卡尺沿 n 布，站上的 `lo / hi` 是胶两边沿 n 的偏移。
- **单位**：没接标定时出 px（`Measurement.unit = "px"`）。`bead_width`、`edge_distance` 和 `station_calipers` 可接
  `schemaVersion=1` 的 `Record<image.PlaneCalib>`。宽度、距离、断口长度按 H 映射后以标定声明的 m 或 mm 输出。
  `bead_breaks.minLength` 和 `judge` 的限值沿用 bead 的单位，叠画使用像素。旧图迁移步骤见 [接入指南](../../docs/glue-integration.md#迁移旧标定连线)。

## 积木

| id | 输入 → 输出 | 人要填的（其余在「高级」） |
|---|---|---|
| `glue.bead_path` 定胶路 | `image` → `path: Bundle<glue.Path>`、`overlay` | `nozzle`（喷嘴像素坐标）、`zone`、`sector`；高级：`headingSource`/`heading`/`headingTol`、`widthMax`、`polarity`、`maxGap`、`minCoverage`、`contrastMin`、`sharpMin` |
| `glue.taught_path` 示教胶路 | （无输入）→ `path: Bundle<glue.Path>`、`overlay` | `points`（示教折线，JSON `[[x, y], …]`）、`zone`、`tolerance`（20 px）；高级：`widthMax`、`polarity`、`sharpMin` |
| `glue.bead_width` 量胶宽 | `image`、`path`、`calib?` → `bead: Bundle<glue.Bead>`、`widthMean`、`widthMin`、`widthMax`、`coverage`、`overlay` | `form`（straight / swirl）、`widthRange`；高级：`stationStep`、`searchHalf`、`mergeGap`、`window`、`contrastMin`、`presentRatio`、`centerRatio`、`contrastRatio` |
| `glue.bead_breaks` 查断胶 | `bead` → `breaks: Record<glue.Breaks>`、`count`、`longest`、`overlay` | `minLength`（20 px）；高级：`countAtZoneEnds` |
| `glue.edge_distance` 量边距 | `image`、`bead`、`calib?` → `edge: Record<glue.Edge>`、`distanceMean`、`distanceMin`、`distanceMax`、`overlay` | `searchLength`（200）；高级：`reference`、`edgePolarity`、`contrastMin`（40）、`farRun`（12） |
| `glue.judge` 判定 | `bead`、`breaks`、`edge?` → `verdict: Record<glue.Verdict>`、`ok`、`overlay` | `widthLimits`、`distanceLimits`（0 = 不判那一侧）、`maxBreak`（允许的断口长度，0 = 一处都不许，负数 = 不判断胶）、`minDefectLength`（20） |
| `glue.synth_break` 人造断胶（工具） | `image`、`bead` → `image`、`info: Record<glue.SynthBreak>`、`overlay` | `sStart`、`length`；高级：`margin`、`shiftExtra`、`dirtyMax`、`contrastMin`、`feather` |

加载期校验（`validate`）：`zone` 起止倒了、`sector` 从大到小或跨度超过 360°（只在扇形搜索时查）、示教折线不到两个点 / 有非数 /
总长不到 8 px（指到 `points`）、示教胶路的 `zone` 超出折线（指到 `zone`）、`widthRange` 倒了、
`searchLength` 不比 `farRun` 长 10 px、判定的上下限倒了或是负数 —— 图根本跑不起来，诊断指到那个参数。
`searchHalf` 放不下最宽的胶、螺旋胶的 `window` 比站距还短是警告。

### 两种 Bundle（manifest 的 `bundles` 段）

- **`glue.Path`** = `line`（Record `glue.Polyline`）+ `info`（Record `glue.PathInfo`）
- **`glue.Bead`** = `line`（同上：Bundle 不嵌套，折线本身带过来）+ `stations`（Record `glue.Stations`）+ `info`（Record `glue.BeadInfo`）

### Record 的形状

| type | data |
|---|---|
| `glue.Polyline` | `count`、`spacing`（2）、`s[]`、`points[[x,y]]`、`tangents[[tx,ty]]`（单位向量） |
| `glue.PathInfo` | `ok`、`message`（没找到胶时是「检测区内没找到胶」）、`reason`（为什么，给人看）、`heading`（度）、`headingSource`（search / param / taught）、`coverage`、`sharpness`（D15 的 P25）、`beadlike`、`residual`、`zone`、`nozzle`、`polarity`、`widthMax`、`lineSource`（fit / fallback / taught）、`coarseCount`、`candidates[{heading, fanScore, coverage, sharpness, beadlike, score}]`；示教胶路另有 `tolerance`、`sharpMin`、`taughtCount`、`taughtLength`，搜索才有的 `heading`、`coverage`、`sharpness`、`beadlike`、`residual`、`nozzle` 是 `null`、`candidates` 是空 |
| `glue.Stations` | 数组形式，逐站对齐：`s[]`、`center[]`、`normal[]`、`present[]`、`lo[]` / `hi[]`（沿法向的偏移，px）、`left[]` / `right[]`（像素点）、`width[]`（按 `unit`）、`widthPx[]`、`contrast[]`；另有 `count`、`step`、`form`、`unit`。无胶的站这些字段是 `null` |
| `glue.BeadInfo` | `form`、`stationStep`、`unit`、`pathOk`、`message`、`zone`、`stations`、`present`、`coverage`、`wRef`、`peakRef`、`envelopeHalf`、`searchHalf`（实际用的卡尺半长）、`polarity`、`widthMax`、`lineSource`（照抄 PathInfo）、`calib`（接了标定时那一份，否则 `null`）；示教胶路另有 `tolerance`、`offset`（胶相对示教线的偏移，轨迹上的中位数，px）、`trackSupport`（落在偏移轨迹上的站占比）、`sharpness`（轨迹上暗段边缘陡度 P25）、`reason`（沿线没认出胶的原因），拟合的胶路这几个是 `null` |
| `glue.Breaks` | `count`、`longest`、`unit`、`minLength`、`stationStep`、`countAtZoneEnds`、`pathOk`、`breaks[{sStart, sEnd, length, lengthPx, start, end, stations, atZoneStart, atZoneEnd}]`、`ignored[]`（countAtZoneEnds = false 时贴着端点的）、`shortGaps` |
| `glue.Edge` | `side`（right / left / none）、`votes{right, left}`、`reference`、`edgePolarity`、`unit`、`count` / `searched` / `found` / `kept`，逐站 `s[]`、`edge[]`、`from[]`、`distance[]`（按 `unit`）、`distancePx[]`、`status[]`（ok / outlier / none / nobead） |
| `glue.Verdict` | `ok`、`message`、`unit`、`pathOk`、`defectCount`、`counts{missing, break, narrow, wide, near, far}`、`defects[{type, sStart, sEnd, length, value, limit, unit, start, end, message}]`、`warnings[]`、`limits` |
| `glue.SynthBreak` | `ok`、`reason`、`side`（源带在哪一侧）、`dirtyRight` / `dirtyLeft`、`stations`、`sStart` / `sEnd` / `length`（断口的真值，原帧胶路的 s）、`start` / `end`（断口两端在图上的点） |

**判定的约定**：`verdict.message` 是一句话 —— 全部合格是 `OK`；胶路没找到、或者一站都没量到胶（示教胶路沿线没有胶）时**恰好是**「检测区内没找到胶」（只报这一条
`missing`，整段无胶这件事不再重复报成断胶）；否则是 `NG：断胶 1 处（最长 32.0 px）；窄胶 2 处` 这样按类型数一遍。
缺陷的 `type` 六种：`missing` / `break` / `narrow` / `wide` / `near` / `far`。断胶以外都是「连续 ≥ minDefectLength 的同类站」
（D7）；断胶由 `bead_breaks` 按它的 `minLength` 连好，比 `maxBreak` 长的判 NG。设了边距限值却没接 `edge`、或两侧都没找到
零件边时，边距不判，`warnings` 里写一句（不判 NG）。
**`ok` 输出**是 Measurement：`value` 1 = OK、0 = NG，`ok = true`（判定本身总是做得出来），`verdict` 字段 `ok` / `ng`，
`message` 同 `verdict.message`。

**失败语义**（ADR-0016 错误即值）：没有胶本身就是一个 NG 结果，不是执行错误 —— `bead_path` 覆盖率低于 `minCoverage`
或不像胶（D15）时 `info.ok = false`，折线是沿选中方向的一条直线；下游照常跑：`bead_width` 全部判无胶、`bead_breaks`
报出整个检测区一段、`judge` 报「检测区内没找到胶」。

## 测量算子（1.2，GlueSight 用）

GlueSight 从 1.2 起只用下面 6 个算子，判定（有无胶、像不像胶、方向回退、每站取哪一段）全部在宿主里做；契约（端口、全部参数、
输出字段、与 1.1 的等价设置）见 [docs/glue-measure-ops.md](../../docs/glue-measure-ops.md)，参考连法见 `graphs/measure.lyflow.json`。
1.1 的积木原样保留，结果一位不变。

| id | 输入 → 输出 | 一步做什么 |
|---|---|---|
| `glue.response` 响应图 | `image` → `maps: Bundle<glue.ResponseMaps>` | 黑 / 白顶帽 + 陡度用的平滑灰度 + 局部亮度（f32），只输出 roi 那一块，`frame` 给块的位置；只算一次 |
| `glue.fan_scan` 扇形扫描 | `maps` → `scan: Record<glue.FanScan>` | 每个方向射线上的平均响应，前 N 个相距 > peakSeparation 的峰 |
| `glue.track_path` 粗跟踪与拟合 | `maps`、`fan?` → `line`、`track: Record<glue.Track>` | 沿一个方向找胶点、拟合光滑胶路；覆盖率、陡度 P25、逐点陡度，不判 ok |
| `glue.lateral_runs` 横向卡尺 | `maps`、`line` → `runs: Record<glue.LateralRuns>` | 每站全部暗段（半高拆分 / 连通段、分段门限、合并缝与峰值比都是参数） |
| `glue.part_edges` 找零件边 | `image`、`line` → `edges: Record<glue.PartEdges>` | 每站两侧全部合格跳变，不选侧、不剔野 |
| `glue.polyline` 折线胶路 | （无）→ `line` | 参数折线按弧长重采样（示教走廊） |

算法仍只有一份：1.1 的 `bead_path` / `bead_width` / `edge_distance` 改成调用同一组参数化函数（`trackBead`、`fitBeadPath`、
`caliperRuns`、`runEdges`、`fanScan`、`findPartEdges`），默认参数即 1.1 的取值，doctest 对拍胶路逐位相同。

## 彩色测量算子（1.3，GlueSight 用）

粉色胶压在发黑铸件或镀锌面上，灰度下明暗方向会反，改按颜色量。宿主去马赛克后按 RGB 注入，示教时沿示教线建一次颜色模型，生产时逐帧打分、
沿胶路量。契约（三态语义、`glue.ColorModel` 的字段、全部参数、实测）见 [docs/glue-measure-ops.md「1.3 彩色测量算子」](../../docs/glue-measure-ops.md#13-彩色测量算子)，
参考连法见 `graphs/color.lyflow.json`。

| id | 输入 → 输出 | 一步做什么 |
|---|---|---|
| `glue.color_model` 胶色建模 | `image`、`line`、`prior?` → `model: Record<glue.ColorModel>` | 沿示教线取胶 / 背景的对数色度，胶 1 个高斯、背景 ≤ 3 个；按得分重新居中；统计可相加（prior 累加与顺序无关） |
| `glue.color_map` 胶色得分图 | `image`、`model?` → `maps: Bundle<glue.ColorMaps>` | 每像素胶的面积占比 ∈ [0, 1]；高光、暗区是 NaN（无信息），明显比胶暗的是 0；只算 roi 那一块 |
| `glue.color_fan` 彩色扇形扫描 | `maps` → `scan: Record<glue.FanScan>` | `glue.fan_scan` 用在得分图上 |
| `glue.color_track` 彩色粗跟踪 | `maps`、`fan?` → `line`、`track: Record<glue.Track>` | 高光挡住的步记为无信息、不计入 maxGap；另给 `coverageInformative` |
| `image.color_caliper` 彩色卡尺观测 | `maps`、`line` → `observation: Bundle<image.ColorCaliper.v1>` | 每站原始色段、边界原因、采样分类和无信息区间 |
| `glue.merge_color_runs` 胶色卡尺补缝 | `observation` → `runs: Record<glue.ColorRuns.v1>`、`overlay` | 用邻站参考宽度和中心补缝，保留 `extent` 和观测状态 |

**无信息不是断胶**：高光、暗区挡住的站要由宿主判成「未检」。`part_edges` 仍按灰度量（`grayOf`），彩色帧照样能接。

## 示教胶路（glue-plan §6，G5）

GlueSight 一期：相机装在胶枪上，机器人走到每个拍照点拍一帧、逐帧独立判。拍照点固定，胶在图里该在哪里事先就知道 ——
**每个拍照点示教一条胶的中心线**（图像像素折线，现场原有系统也是这么做的），`glue.taught_path` 把它变成同形的 `glue.Path`：

```
io.load_image ──────────────→ glue.bead_width → glue.bead_breaks → glue.judge
glue.taught_path（示教折线）──↗   ↖ image.load_calib（可选：版本化标定）
```

示例图 `graphs/taught.lyflow.json`（读图 `source = inputs`），顶层参数 `points`、`zone`、`tolerance`、`widthMax`、`form`、
`widthRange`、`minLength`、`maxBreak` 由宿主逐拍照点给；默认没有示教线（`points = []`），不给图就跑不起来。需要物理量测时，
使用 `image.load_calib` 读取版本化标定并接 `n_width.calib`，断口 `minLength` 和判定限值采用标定单位。

**为什么不用 `bead_path`**：自由搜索在直胶、缓弯上可用，但缺胶时会顺着旁边零件翻边的暗边走（断口位置报错，原则上还可能放行），
胶团、急弯、起胶收胶段跟不住。示教胶路不找：胶路就是示教线，断口只能落在示教线上。

**参数**：

- `points`（text）：JSON `[[x, y], …]`，从喷嘴一侧往外排，至少两个点、总长 ≥ 8 px。s 从第一个示教点沿折线量起（px）；
  示教时第一个点点在喷嘴出胶处，s 就与 bead_path 的一样是「离喷嘴的弧长」。弯道多点几个（相邻两段夹角最好 ≤ 15°：卡尺沿折线的法向布）。
- `zone`：[start, end]，s 的一段，`end = 0` 表示到折线末端；起胶、收胶、胶头不检的那几段截掉。
- `tolerance`（20 px）：胶中心最远离示教线多少还算这条胶（机器人 / 工件偏差加示教误差）。比它远的暗段不算胶。
- 高级：`widthMax`（黑顶帽结构元，与 bead_path 同义，比它宽的胶团没有响应）、`polarity`、`sharpMin`（D15 用在整条示教线上）。

**`bead_width` 怎么接示教线**（`path.info.lineSource = taught` 时，同一个 `measureStations`，T3–T5）：

- 胶不一定正好压在线上。离示教线不超过 `tolerance` 的暗段里**投票**定一个常数偏移（每个暗段的中心各是一个假设，票数 = 离它不到
  max(6, centerRatio × 胶宽中位数) 有暗段的站数；票数不低于最多那个一半的里取**离示教线最近**的 —— 旁边一条更长的平行暗边拽不走它），
  再沿 s 取 ±40 px 的中位数逐站细化，直到落在轨迹上的站不再变（最多 8 遍；一遍最多挪一个 gate，弯道上慢慢偏开示教线的胶
  跟得上，跳到旁边一条暗线上去却不行；断口里没有暗段落在轨迹上，按两头线性插值）。这条**偏移轨迹**取代原来「胶就在胶路上（偏移 0）」：
  D16 的「中心偏离」量的是离轨迹多远，参考宽 / 参考峰值只取落在轨迹上的站。卡尺半长取 max(`searchHalf`, `tolerance` + `widthRange` 上限 / 2)。
- **整段横移**：几毫米内突然横跳的一段胶，逐站细化跟不上，会整段落在轨迹外、被当成断口。轨迹外连续 ≥ 3 站里，至少 60% 的站在同一个
  相对偏移（相对轨迹期望）上有宽度接近轨迹胶宽的暗段，而两侧轨迹上（各取与这段等长）的站在同一相对偏移处有这种暗段的不超过 30%
  （不是一直伴着胶的平行暗边、阴影），并且两头接得上 —— 从两侧轨迹的最后一站到横移段的第一站，中间每一站都有一段斜着的胶（中心在
  横移前后两个位置之间、离两头各至少半个 gate，不比两头并起来还宽；没有中间站时这两站至少一站的胶已经斜过去），就认作胶整体横移：
  这几站的轨迹跟过去，按偏移量出胶中心，由宿主按位置公差判。横跳过渡处斜着的一两站仍不在轨迹上。真的断了一截、旁边一直有一条与胶
  同宽的暗带，或者断口旁只在这一段有一块与胶同宽的暗块（孔、槽、紧固件阴影，和两头的胶之间没有斜着的胶）时，断口照报；横跳短到
  一站间距里、过渡处一站都没量到斜着的胶时，同样按断口报。`glue.judge` 不判位置，横移段在它那里不报缺陷。
- 落在轨迹上的站不到 3 站或 10%、或者轨迹上暗段边缘陡度的 P25 低于 `sharpMin`（压痕、阴影），就是**沿示教线没有胶**：全部判无胶，
  `bead.info.message` =「检测区内没找到胶」、原因在 `bead.info.reason`。
- 从图里拟合的胶路（`bead_path`）不走这几步：期望中心恒为 0，结果与原来一位不差。

**失败语义**：示教胶路本身总是 `ok = true`（它没有「找不到」）。胶整段没有 → `bead_breaks` 报整个检测区一段、`judge` 只报一条
`missing`「检测区内没找到胶」，与 `maxBreak` 无关（负数不判断胶时也是 NG）；断了一截 → 断口按示教线的 s 报，起止误差 ≤ 一个站距。
示教折线不合格是加载期错误（指到 `points` / `zone`），不是运行结果。

**宿主的配方逐拍照点要存**：`points`（示教折线）、`zone`、`tolerance`、胶宽范围 `widthRange`（下限按示教时的胶宽取一半左右 ——
比胶窄得多的零件暗边、阴影就进不来）、`widthMax`（≥ 这一点最宽的胶团）、`form`（螺旋胶 swirl）、标定（PlaneCalib 文件），
以及「不检 / 只检存在」这类开关（盘圈、大胶堆的点）。

## 固定相机飞拍后检（glue-plan §5，G4）

打胶之后机器人持工件在固定相机下连续运动、按位置触发，一件分 N 帧（拍照点 k）。宿主（ly-TuJiaoVision）持有名义胶路与
每个测量点归哪一帧，逐帧把这一帧负责的测量点交给图；图只做定位修正与逐点卡尺，**判定与断胶的跨帧合并在宿主**。
示例图 `graphs/flyshot.lyflow.json`：

```
io.load_image ─→ glue.locate ─→ glue.station_calipers ←─ image.load_calib
  （宿主注入）      定位   pose     逐点卡尺          calib   工位标定
```

顶层参数 `template`、`anchor`、`stations`、`calib` 由宿主逐帧给（拍照点 k 的模板、模板锚点、测量点文件、工位标定文件）；
`templatePad` 是模板文件的外圈宽度，新示教的模板填 4（见下面「模板文件」）。

| id | 输入 → 输出 | 人要填的（其余在「高级」） |
|---|---|---|
| `glue.locate` 定位 | `image` → `pose: Record<glue.Pose2D>`、`score`、`overlay` | `template`（Path）、`anchor`（point）、`searchRadius`（80 px）、`minScore`（0.6）；高级：`angleRange`（3°）、`angleStep`（0.5°）、`maxPeakRatio`（1 = 不判）、`templatePad`（0 px） |
| `glue.station_calipers` 逐点卡尺 | `image`、`pose?`、`calib?` → `measure: Record<glue.StationMeasure>`、`coverage`、`distanceMean`、`overlay` | `stations`（Path）、`searchHalf`（48 px）、`innerSearch`（[−40, −3]）、`beadSearch`（[−15, 40]）、`innerPolarity`、`innerSelect`；高级：`caliperWidth`、`beadPolarity`、`contrastMin`（25）、`widthMin`（3 px） |

**站的约定**（K3）：站点在名义胶条中线上，法向从内边（开口一侧）指向翻边，卡尺上 `t < 0` 是内边一侧。
测量点文件：`{"points": [[x, y], …], "normals": [[nx, ny], …], "ids": […]}`（示教图坐标，px；`ids` 可省，省了是下标）。

| type | data |
|---|---|
| `glue.Pose2D` | `ok`、`reason`（成功为空）、`message`、`score`、`peakRatio`、`angle`（度，屏幕上顺时针为正）、`angleObservable`、`center`、`teachCenter`、`offset`、`templateSize`（示教框大小，不含外圈）、`minScore`、`maxPeakRatio`；`T(p) = R(angle)·(p − teachCenter) + center` 把示教图坐标映射到这一帧 |
| `glue.StationMeasure` | `count`、`unit`、`poseGiven`、`poseOk`、`counts{ok, noInner, noBead, incompleteBead, poseFail, outOfImage}`、`calib`，逐站对齐：`ids[]`、`point[]`、`normal[]`（这一帧里的）、`status[]`（ok / no_inner / no_bead / incomplete_bead / pose_fail / out_of_image）、`inner[]` / `near[]` / `far[]`（沿法向的偏移 px）、`innerNear[]` / `innerCenter[]` / `width[]`（按 `unit`）、`innerNearPx[]` / `innerCenterPx[]` / `widthPx[]`、`innerContrast[]`、`beadContrast[]`；不成立的是 `null` |

**失败语义**：定位不过质量门时 `pose.ok = false`，`reason` 按顺序取先命中的：`flat_template`（模板没纹理）、`out_of_image`（示教框离图边不到 2 px、带外圈的模板放不进这一帧即示教框离图边不到 `templatePad`，或搜索区落出图外）、
`low_score`（低于 `minScore`）、`at_search_edge`（峰离搜索窗边 ≤ 1 px，真值可能超出 `searchRadius`；实际可用偏移约 `searchRadius` − 2，下限 3）、
`at_angle_edge`（细扫后的转角超出 ±`angleRange`；角度两端外各多扫一步作护栏；看不出角度的模板只在最高分落在护栏上、又比 0° 明显高时判）、
`ambiguous`（`peakRatio` > `maxPeakRatio`）。`peakRatio` = 最终角度的搜索窗里主峰之外最高的独立峰（突起度 ≥ 0.02 的局部极大）/ 主峰分数，
主峰自己的侧坡再宽也不算；没有别的独立峰时为 0。1.1.0 起两道贴边门总是开着（1.0.0 下贴边、分数够的帧算成功），`maxPeakRatio` 默认 1 不判；
`angleRange` 小于 `angleStep` 时 1.0.0 一个角度都不扫（只找平移、`angle` 0），1.1.0 扫 ±`angleRange`、转出范围判 `at_angle_edge`。
逐点卡尺全部 `pose_fail`（错误即值，宿主报定位失败）；
内边没找到是 `no_inner`（测不了），找到内边但没有胶是 `no_bead`（断胶的证据）。胶边被窗口截断是 `incomplete_bead`，宿主应作为无效量测处理，不能算断胶或 OK。纯色/低对比度模板返回 `pose.ok=false`。


**模板文件**：示教时把示教框四边各外扩 `templatePad` px 从示教图上裁下，文件大小 (w + 2·`templatePad`) × (h + 2·`templatePad`)；
`anchor` 是示教框（不含外圈）左上角，文件左上角在 `anchor − templatePad`。外圈只给匹配前的预平滑当真实邻域：整个文件平滑后裁回示教框去匹配，
`teachCenter`、`templateSize`、叠画与各道门都只按示教框算。`templatePad` ≥ 4（预平滑核半径）时模板与图上同一处平滑得一样；
`templatePad` = 0（旧模板，文件就是示教框）时框外缺的邻域按框边像素延伸，示教框外 1.5 px 内有平行于框边的强边（如暗半平面）时平移被拉偏
（合成图上离框边 0 / 0.5 / 1 px 时只找平移最大 0.61 / 0.33 / 0.15 px、±3° 0.65 / 0.38 / 0.22 px，分数仍 > 0.96、照常成功）。1…3 是加载期错误；文件去掉外圈后没有示教框是执行错误 `bad_param`（指向 `template`）。
带外圈时示教框离图边要不小于 `templatePad`。暗边紧挨着框边时 NCC 峰两侧不对称，三点抛物线插值另有偏差（8 个亚像素相位上最大 0.19 px 只找平移 / 0.23 px ±3°），与外圈无关。

**角度**：搜索区与模板先做同样的 σ = 1 px 高斯平滑（模板连外圈整块平滑后裁回示教框，示教框不裁边），每个角度（含 0°）走同一条三次插值旋转再算 NCC，
转过的图按估出的模板位置挪到同一个亚像素相位上，各角度按插值到亚像素的峰顶比分：噪声和半像素的平移都不会把角度推离 0
（1.1.0 之前 0° 用原图、别的角度经双线性插值，插值的平滑让噪声下非零角度分数更高：2026-10-17 样本集只加 σ = 6 噪声时角度中位 0.63°；
只统一插值路径时，NCC 只在整像素上取分，物体落在半像素上时各角度被压低的程度不同，无噪声、只平移半像素的帧仍报 0.25…0.44°）。
`angleRange` 小于 `angleStep` 时范围内按 `angleRange` 一步扫（否则一个角度都不扫），护栏仍在 ±(`angleRange` + `angleStep`)：
护栏跟着缩到 ±2·`angleRange` 时扫的范围太窄，角度约束很强的模板分数也差不出来，转出范围的帧被当成「看不出角度」报成功。
细扫最好的角度落在细扫窗口两端时往外再补一个角度做抛物线，不量化到窗口端点。
各角度分数差不出来时（粗扫最高与最低分之差 < clamp(4 ×（1 − 最高分）, 0.004, 0.02)：圆孔这类旋转对称的模板，或真实图上角度约束太弱的小窗）
`angle` 报 0、`angleObservable = false`，`center` 是 0° 上最好的平移（与 `angleRange = 0` 的结果相同）。**杠杆臂长（模板离测量点远）的宿主必须把 `angleObservable = false`
当作「转角没补偿」处理**（例如报定位不足、或只在杠杆臂允许的转角误差内采信），不能当成「零件没转」：这类模板真转了时，0° 上的平移本身也会偏几个像素。
例外：最高分落在护栏角度上、又比 0° 高出差值门限的 1/8 以上时（分数朝扫描范围外升上去），判 `at_angle_edge`，`angle` 报细扫出的角度。`angleRange = 0`（只找平移）时不扫角度，
`angleObservable` 恒为 true。`angleRange = 0` 与看不出角度时最终匹配不挪亚像素相位，物体落在半像素上时 `center` 约有 0.1 px 的峰值锁定偏差（1.0.0 也有）。

## 叠画（lyflow.overlay2d 的 role）

算子以 `lyflow.overlay2d` Record 输出下列语义角色。宿主或离线工具按 role 上色；当前主线编辑器尚未渲染这种 Record：

| 积木 | role |
|---|---|
| bead_path | `nozzle`（喷嘴圆）、`sector`（扇区的两条边）、`zone`（检测区两端的弧）、`coarse`（粗找到的胶点）、`path`（胶路）；没找到胶时 `missing`（那条直线）+ `ng`（文字） |
| taught_path | `taught`（整条示教折线与示教点）、`path`（检测区那一段）、`zone`（检测区两端各一道 ± tolerance 的横杠） |
| bead_width | `path`、`station`（有胶的站：左边 → 右边）、`missing`（无胶的站）、`edge.left` / `edge.right`（两条胶边） |
| bead_breaks | `break`（每处断口沿胶路一段，label「断胶 32 px」）、`coarse`（countAtZoneEnds = false 时不计的端点段） |
| edge_distance | `distance`（量起点 → 零件边）、`part`（零件边点）、`outlier`（被中值 + MAD 剔掉的点） |
| judge | `path`（或 `missing`）、`edge.left` / `edge.right`、`part`、`defect`（每处缺陷沿胶路一段，label 是那一条的 message）、结论文字 `ok` / `ng` |
| synth_break | `break`（盖掉的那一段）或 `coarse`（没做成） |

像素叠画格式见 `schema/overlay2d.schema.json`，底图、缩放及呈现由宿主处理。

## 算法（D1–D16）与实现上的取舍

参考实现是会话草稿里的 `bead3.py`（Python，不进仓库）；C++ 版语义一致，下面几处改了具体做法（理由与实测见
[集成记录](../../docs/glue-integration.md)；G2 原始验收保留在 `feat/glue` 分支 `effa2ed`）：

- **D3 响应图**：黑顶帽，结构元直径 widthMax + 1 —— 用**正八边形**（方形 ⊕ 两条对角线段）近似圆盘，整幅 1280×1024
  约 4 ms（OpenCV 的椭圆核 120 ms）；只算用得到的那一块（外扩两倍半径，块里的值与整幅图逐位相同）。
- **D1 定胶路**：扇形搜索取前三个峰（D6），每个方向从 `zone.start` 起 8 px 一步粗找（卡尺上离预测点最近的暗段），
  局部线性稳健拟合（±40 px，三轮 MAD 降权）。另加：胶点要往外走（离喷嘴 ≥ 0.75·s）、方位不出搜索范围 20°；一步接一步时
  横着不超过半个胶宽（断口一开头卡尺会够到胶旁边的阴影）；断口后重新接上的胶点要与此前的胶一样浓、边缘一样陡（直胶还要
  一样宽），跟丢了退回选中的那条射线上找；射线本身几乎没响应的候选打对折；
  拟合后再做 σ = 12 px 的高斯平滑，s 按平滑后胶路的弧长算（螺旋胶的胶点左右摆，不平滑弧长会长出一截）。
- **D4 / D16 逐站**：半高取边、缝小合并；参考宽 / 参考峰值取全检测区候选暗段的中位数，另加一条**对比度一致**：
  峰值不到参考峰值 0.3 倍的站判无胶（断口两头模糊出来的残影）。
- **D9 零件边**：第一个「近侧亮、远侧 farRun px 都暗下去、两侧差 ≥ contrastMin」的跳变，位置取跳变里下降最快的一点（亚像素）；
  出图的采样截断剖面，不把图像边界当零件边。
- **人造断胶**：源带跨过零件边也算脏（零件边在黑顶帽里没有响应，只看响应挡不住它）；羽化带里用同一个核做加权平均，不拉暗。

## 片段与示例图

- **片段**「涂胶检测」（`glue.bead_inspect`，`snippets/bead-inspect.lyflow-snippet.json`）：上面那 6 个节点、9 条边。
  插入后填写读图路径和 nozzle 像素坐标；相机输入将 `source` 改为 `inputs`，宿主注入 `n_load.image`。
- **示例图** `graphs/glue1.lyflow.json`（直胶）、`graphs/glue2.lyflow.json`（螺旋胶，`form = swirl`、检测区 [150, 400]）：
  喷嘴 (712, 598)、扇区 −130°…−10°，判定只判断胶与无胶（没有工艺的胶宽 / 边距规格）。读图节点是 `source = inputs`
  （宿主逐帧注入）；拿文件跑：

  ```powershell
  lyflow run solutions\glue\graphs\glue1.lyflow.json --set 'n_load.source="file"' --set 'n_load.path="<帧.jpg>"' --outputs
  lyflow eval solutions\glue\graphs\glue1.lyflow.json --set 'n_load.source="file"' `
      --samples-glob "<目录>\Frame*_1.jpg" --bind n_load.path --metric outputs.ok --metric outputs.breakCount --summary
  ```

  图级输出：`ok`、`verdict`、`pathInfo`、`coverage`、`widthMean` / `widthMin` / `widthMax`、`breakCount`、`longestBreak`、
  `breaks`、`distanceMean`、`overlay`（判定的叠画）。没找到胶的帧里胶宽、边距是 `null` —— `lyflow eval` 在第一个样本上
  取不到值的指标路径会报错退出，逐帧的胶宽、断口位置从 `--summary` 的图级输出读（tools 就是这么做的）。
- **示例图** `graphs/taught.lyflow.json`（逐拍照点示教胶路，见上面「示教胶路」）：读图 → 示教胶路 → 量胶宽 → 查断胶 → 判定，
  不量边距、不接标定；顶层参数逐拍照点给，`points` 没有默认值。拿文件跑：

  ```powershell
  lyflow run solutions\glue\graphs\taught.lyflow.json --set 'n_load.source="file"' --set 'n_load.path="<帧.jpg>"' `
      --param points='"[[1003,471],[800,380],[600,300]]"' --param widthRange='[16,90]' --outputs
  ```

  图级输出比 glue1 多一个 `beadInfo`（`offset`、`trackSupport`、`reason` 在这里），没有 `distanceMean`。

## 工具（`tools/`，D14：只调 lyflow CLI，不自己做检测）

数据由 `LYFLOW_GLUE_DATA` 给（演示数据的解压目录，下面有 `Glue1/`、`Glue2/`）。真实帧与它们的叠画都是客户数据（D12），
**输出只写到仓库外**（`--out`，默认 `%TEMP%\lyflow-glue-*`；给了仓库里的目录会直接拒绝）。

```powershell
$env:LYFLOW_GLUE_DATA = "<演示数据解压目录>"
python solutions\glue\tools\glue_eval.py      # 第 14 / 15 / 18 条：lyflow eval 跑全部帧，逐帧明细 + 满胶段误报、无胶帧、耗时
python solutions\glue\tools\glue_synth.py     # 第 16 条：满胶帧 × {15, 30, 60} px 人造断口，检出率、起止误差、误报
python solutions\glue\tools\glue_thumbs.py    # 第 17 条：每帧画上判定的叠画 + 几张总览图
```

- `glue_eval.py` 与 `glue_synth.py` 没过门槛时退出码 1，报告是 `--out` 下的 `report.md` / `report.json`（带逐帧 / 逐样本表）。
- `glue_synth.py` 由示例图拼一张「两条链」的图（读图 → 定胶路 → 量胶宽 → **人造断胶** → 定胶路 → 量胶宽 → 查断胶，外加原帧
  自己的查断胶）写在 `--out` 下，样本集 `--seed` 固定；断口真值是原帧胶路上的两个端点，投到这一帧自己的胶路上再比
  （两条检测链的 s 不是同一把尺子）。`--dump-failures` 把没过的样本 dump 出图、画上叠画。
- `glue_thumbs.py` 的配色与编辑器同一张 role 表（`glue_draw.py`），中文用 PIL + 系统字体写。
- 找 CLI：`--lyflow` / `LYFLOW_EXE`，否则 `target/{release,debug}/lyflow.exe` 里最新的、manifest 里有 glue 的那一个。
- `glue_color_eval.py`（彩色算子，只出报告、不判门禁）：数据由 `LYFLOW_GLUE_COLOR_DATA` 给（下面是 `cam1/`、`cam2/`…，帧叫 `camN_s000001.png`，
  已去马赛克的 RGB），另手写一份 `teach.json`（默认在数据目录下，或 `--teach`）：每条一段示教 —— 相机、示教帧、示教线、要评的帧范围、大约的胶宽，
  可带 `color_model` / `color_runs` 的参数，`modelFrom` 复用前面某条的模型。逐帧报中心有段 / 中心落在无信息区间 / 有信息却没有段的站占比、中心段宽、
  彩色跟踪的覆盖率与耗时，`draw` 里的帧画上卡尺段（绿 = 中心段，黄 = 无信息，红点 = 缺段）。

## 测试

- **doctest**（`tests/test_glue.cpp`，进 `lyflow-core-tests`）：合成图（渐变背景、σ = 2 的高斯噪声、σ = 1 的模糊、一侧零件边、
  喷嘴暗影；螺旋胶是「沿法向左右摆的一股胶」）上直胶与螺旋胶各四档宽度 {8, 20, 40, 70} 的胶宽 / 边距中位误差 ≤ 1 px、
  零误报；断口 {10, 20, 40, 80} 一帧一个，`minLength = 20` 恰好报出 ≥ 20 的，起止误差 ≤ 4 px；没有胶、只有压痕 → 「检测区内
  没找到胶」；合成单应下宽度 / 边距 / 断口长度按映射后两点的距离；坏的标定是 `bad_input`；加载期校验；响应图分块与整幅
  逐位相同；人造断胶挑干净的一侧、另一条链查得出；判定的叠画写一份样例给 `pnpm check` 对着 schema 校验。
  **示教胶路**（同一个文件，场景加了圆弧中心线、胶的横向偏移、一条平行暗线）：直线与半径 400 px 的圆弧上，胶偏开示教线
  {0, +12, −15} px、宽 {20, 40} 时每站有胶、胶宽与胶中心的中位误差 ≤ 1 px、`offset` 对得上，40 / 80 px 的断口按示教线的 s 报出、
  起止误差 ≤ 4 px；示教线绕喷嘴偏 4°（偏移沿 s 线性变到 28 px）时逐站的胶中心误差 ≤ 1.5 px、断口照样报对；没有胶、只有压痕（D15）、只有一条平行暗线（tolerance 之外，或之内但比 `widthRange` 下限窄）、胶偏出
  tolerance 都是「检测区内没找到胶」，`maxBreak = −1` 也不判 OK；胶断一截、旁边一条更长的平行暗线一直在（tolerance 之外 30 px，
  或放宽 tolerance 后之内 −27 px）时断口照样报在 [234, 314]；`points` / `zone` 的加载期校验与折线重采样。
- **彩色测量算子**（`tests/test_color.cpp`）：合成 RGB 场景（粉胶 (230, 120, 130) 在发黑铸件 / 镀锌灰 / 两侧各一上，铸件先排成 Bayer 再去马赛克带真实假色，
  可叠照明渐变、横穿的饱和高光带、胶内的湿胶高光条、断口、中性灰暗带）上：宽度 × 底材 × 照明每站一段、宽度中位误差 ≤ 1 px；高光横穿的站中心落在
  highlight 区间而真断口有信息、没有段；湿胶高光条（含没饱和的光晕）并回一段；只有铸件 / 只有灰暗带不出段；像素三态与「得分 = 面积占比」；建模的重新居中、确定性、
  prior 累加与顺序无关、模型 JSON 往返、roi 与整幅及与线程数无关；坏模型 / 灰度图 / roi 的执行错误；圆弧胶 + 高光的彩色跟踪。
- **飞拍宿主链路**（`tests/test_flyshot.cpp`）：实际载入随包产线图，C ABI 注入带行填充的相机帧、绑定图参数、读取毫米点表，并验证换帧不会误用旧缓存。
- **标定**（`packs/std-image/tests/test_calib.cpp`）：棋盘真值、中文路径往返、非法角点参数和错误 Record 类型。

## 已知限制

- **收胶帧**（Glue2 #69–71：胶已离开喷嘴）：旁边零件的锐利接缝可能被当成胶，D15 挡不住；G3 的 `heading` 把方向钉住就不会，
  现场这几帧本来也由机器人程序屏蔽（glue-plan §2.4）。
- **螺旋胶的断口起点**：断口从一个螺圈的外沿开始时，前一站的外包络里还有回卷过来的胶，起点会报晚；人造断胶里 60 px 的断口
  最多晚 20 px（不到一个螺距，统计见验收记录）。
- 只做单帧；整条胶的拼接、深度学习分割、胶高、起胶收胶段的自动屏蔽都不在 G2（glue-plan §2.4）。
- **示教胶路**：tolerance 之内、与胶一样宽一样暗的平行暗线，在胶大半段都缺的帧里会被当成胶（票数过半让位的规则挡不住）——
  靠示教时收紧 `widthRange` 下限与 `tolerance`；比 `widthMax` 宽的胶团（大胶堆、盘圈）没有响应，要么把这一点的 `widthMax`
  调到最宽的胶团以上，要么这一点只检存在 / 不检；螺旋胶在示教线上的断口起点同上一条。
  卡尺沿示教线的法向布：急弯处胶的走向与示教线差得多时（两件之间弯道的位置不一样），卡尺斜着穿过胶，量出的宽度变大、
  超过 `widthRange` 上限就成了「断口」。示教线只在胶在图里的位置件与件之间稳定的拍照点上可靠 —— MX11 现场有几个拍照点两件之间
  胶的位置差 20–100 px（[集成记录](../../docs/glue-integration.md)「示教胶路」），那些点要么放宽 tolerance 并收紧胶宽范围，
  要么先配准（还没有）。

## 混胶色差

合格绿胶、纯黄、纯蓝与背景的取样用于建立每台相机的对数色度模型。三个算子均可从图中读取中间观测，产品报警与工艺公差由宿主负责。

| 算子 | 契约 |
| --- | --- |
| `glue.mix_model` | 输入 u8 RGB 图像及同尺寸的单通道标签图（0 忽略、1 绿、2 黄、3 蓝、4 背景）。多帧按原始行序纵向拼接，`frameHeight` 指定单帧高度，避免饱和掩膜越过帧边界。输出 `glue.MixModel.v1`，含轴端点、离散度、样本数和传入的白平衡信息。 |
| `glue.mix_map` | 用实时 RGB 图和模型计算黄 −1、绿 0、蓝 +1 的轴向偏移与归一离轴量。有效性码 0/1/2/3/4 依次表示可测胶面、高光、过暗、离轴与 ROI 外。背景矩形按原图像素给出。输出 `maps` 供区域量测，`colorMaps` 可接彩色定位。 |
| `glue.mix_regions` | 输入 `maps` 及有向 `glue.Polyline`，沿胶路方向平滑，分开量取偏黄与偏蓝区域。输出 `glue.MixObservation.v1`，其中 `regions` 含原图轮廓、面积（px²）、确认长度和含短高光空缺的跨度（px），`stations` 含轴向中位数及截面可见性，`background` 给出背景偏移。 |

轴向偏移用于判断偏色方向，不能直接换算成物料配比。背景不可用、没有可测胶面的站位和高光空缺各自保留观测状态。

线扫高度图（激光轮廓传感器）用 `glue.cross_section` 逐条轮廓量基准线、胶边、胶高与截面积，契约见 [线扫截面算子](../../docs/glue-measure-ops.md#线扫截面算子-gluecross_section)。
