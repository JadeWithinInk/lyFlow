use super::*;

#[cfg(feature = "mcp")]
macro_rules! mcp_usage {
    () => {
        "  lyflow mcp       [--root <工作区>] [--cache-dir <dir>] [--snapshot-max-total-bytes <n>] [--snapshot-retention-days <天>]
        stdio 上的 MCP 服务（docs/adr/0033-rust-mcp-in-process.md），由 MCP 客户端拉起。stdout 只写协议消息。
        --root：工具参数里的相对路径从它解析，逃出去的拒绝；默认当前目录。
        工作目录（artifact、运行快照）取 LYFLOW_WORK_DIR，默认 %LOCALAPPDATA%/lyflow/work。
        --cache-dir 同 run（也认 LYFLOW_CACHE_DIR）；--snapshot-max-total-bytes 是运行快照的总配额，
        也认 LYFLOW_SNAPSHOT_MAX_TOTAL_BYTES，默认 10 GiB；--snapshot-retention-days 同 run。
"
    };
}
#[cfg(not(feature = "mcp"))]
macro_rules! mcp_usage {
    () => {
        ""
    };
}

pub(super) const USAGE: &str = concat!("\
lyflow —— LyFlow 的 headless 命令行（stdout 是 JSON Lines，stderr 给人看）

  lyflow run      <graph> [--to <nodeId>]... [--set <nodeId>.<param>=<json>]...
                          [--recipe <配方文件>] [--param <名字>=<json>]...
                          [--base-dir <dir>] [--parallel <n>] [--no-cache]
                          [--preview] [--preview-points <n>] [--outputs] [--summary] [--events all|errors|none]
                          [--snapshot-dir <new-dir>] [--capture-policy all|selected|failures|metrics]
                          [--capture-output node:port] [--capture-max-bytes <n>]
                          [--snapshot-max-total-bytes <n>] [--snapshot-retention-days <天>]
                          [--input <nodeId>.<port>=<file.pcd|file.lypr>]...
        --snapshot-retention-days（也认 LYFLOW_SNAPSHOT_RETENTION_DAYS，默认 0 = 永久保留）：捕获前删掉
                 快照根目录（--snapshot-dir 的上一级；eval/sweep 是它们的快照根）里过了保留期的快照。
        --input：把点云或完整 LYPR Profile 注入这个端口（与宿主经 C ABI 的 run inputs 同一条路）。端口是输出时
                 整节点注入、compute 不跑；只是输入时是输入注入，例如 --input n_scan.primary=a.lypr
                 --input n_in.profile=scan.lypr 直接提供给 profile.input。
        --events：stdout 上的执行事件写哪些。all（默认）逐条全写；errors 只写 state=error 的 node_state
                 （因上游失败而 cancelled 的不写）、error 级 log 与 run_finished，seq 因此不连续；
                 none 一条不写。校验诊断、--outputs、--summary 不受影响。
        --summary：JSON Lines 末尾多一行 {\"kind\":\"run_summary\", ...}，
                   status 三态 ok|degraded|failed，每个图级输出三态 value|inactive|failed，
                   外加 decisions（全部 FallbackChoice）。ADR-0022。
        --cache-dir <dir>（run / eval / sweep / perturb 都认；或环境变量 LYFLOW_CACHE_DIR）：结果缓存落盘，
                 另一个进程跑同一张图时贵的上游直接命中。默认关；按构建指纹分目录，重编 core 之后旧结果不再复用。
                 只落盘确定性、耗时 ≥ 20 ms、输出均支持原生二进制缓存的节点。见 docs/operator-optimization.md。
  lyflow cache    info|clear --cache-dir <dir> [--stale]
        info：各个指纹目录的文件数与字节数，current 标出当前 core 的那一个；clear 删掉（--stale 只删旧指纹的）。
        不是引擎建的目录不算缓存，只在 stderr 列出名字，不删
  lyflow import   <file> --kind <kind> [--fine] [-o <out.lyflow.json>] [--base-dir <dir>]
        --fine：产出细粒度图（每一步一个节点）而不是默认的积木图，
        等价于 --kind <kind>:fine；导入器没注册那种 kind 时报错。
  lyflow validate <graph> [--base-dir <dir>] [--set ...] [--recipe <配方文件>] [--param ...]
  lyflow plan     <graph> [--to <nodeId>]... [--base-dir <dir>] [--set ...] [--recipe ...] [--param ...]
        每个节点一行：cacheKey、cached、level、upstreamMissing、bypass，
        外加 lazy（只被惰性端口依赖，主路径成功时不跑）与 demandedBy（谁的哪个惰性端口管着它）。
  lyflow params   <graph> [--node <id>]... [--only explicit|default|bound|graph]
                          [--set <nodeId>.<param>=<json>]... [--recipe <配方文件>] [--param <名字>=<json>]...
                          [--base-dir <dir>] [--json]
        每节点每参数一行 { node, op, param, value, source, graphParam?, unit?, min?, max? }。
        source 四种：default（图里没写）/ explicit（图里写了）/ bound（子图提升参数灌进来的）/
                     graph（顶层图参数灌进来的，graphParam 说是哪一个）。
        --set 先应用再解析，所以「这组 --set 之后生效值是什么」一条命令。
        未知节点 / 未知参数按 unknown_node / unknown_param 报，退出码 4。
  lyflow migrate  <graph> [--request <file.json>] [--write]
        离线迁移读取 --request 文件或图自带的 contractUpgrade，之后报告逐节点迁移。
        --write 把迁移结果原子写回。
  lyflow manifest [--check]
  lyflow python settings|refresh
  lyflow python configure --config <python-nodes.json>
        与桌面共用解释器、节点包路径和超时配置；LYFLOW_PYTHON_CONFIG 可覆盖配置文件路径。
  lyflow record <graph> --recording <new-dir> [--count <n>] [--interval-ms <ms>]
                       [--frame <coordinate-frame>] [--calibration-version <version>]
                       [--timestamp-ns <u64>] [--max-bytes <n>] [--max-total-bytes <n>] [--input ...] [--set ...]
        保存原图、生效参数、小索引及所有节点真实原生结果；默认时间是 host_capture，未声明坐标系为空。
  lyflow replay <recording-dir> [--from-sequence <n>] [--to-sequence <n>] [--paced]
                       [--from-timestamp-ns <u64>] [--to-timestamp-ns <u64>]
                       [--recompute] [--graph <graph> --bind <source.nodePort=target.nodePort>]...
                       [--base-dir <dir>] [--max-bytes <n>]
        默认只读取归档结果；--recompute 仅注入经 plan 证明的源节点，显式图必须显式绑定。
  lyflow publish <recording-dir> --endpoint tcp://<IP>:<port> --topic <name>
                        [--timeout-ms <ms>] [--max-bytes <n>] [--from-sequence <n>]
        LyFlow v1 二进制帧协议；完整 ACK 才确认交付。失败不自动重发，重新调用才建立新连接。
  lyflow log <recording-dir> --node <node.port> --output <path> --log-kind string|poses2d|poses3d
                        [--log-format jsonl|text] [--pose-format quat|xyz|XYZ|...] [--selection all|first]
                        [--length-unit m|mm|px] [--angle-unit rad|deg] [--conflict fail|append]
                        [--log-archive daily|none] [--max-bytes <n>]
        默认按 UTC Unix 日归档，保留原始值与帧身份；默认拒绝已有文件，追加需要显式指定。
  lyflow info
        当前 core 的版本、构建指纹、实际 DLL 路径与算子包，JSON Lines。
  lyflow samples [--samples <jsonl> | --samples-glob <pat> --bind <n>.<p> | --samples-dir <root> ...]
        使用 eval 的样本选择选项，输出规范化样本 JSONL，不执行图。
  lyflow dump     <graph> <nodeId>:<port> <out.pcd|out.lypr> [--format <binary|ascii|binary_compressed|profile>] [--input ...]
                          图像输出写 <out.lyim>（LYIM 载荷原样落盘，docs/http-transport.md）
  lyflow sweep    <graph> --param <nodeId>.<param>=<start>:<end>:<steps> [--param ...]
                          --metric <nodeId>:<port>.<elementCount|byteSize|durationMs>
                          [--csv <out.csv>] [--base-dir <dir>] [--jobs <n>]
  lyflow eval     <graph> [<样本集>] [--params <paramsets.json>]
                          [--param <n>.<p>=<start>:<end>:<steps>]...
                          (--metric <path>... | --emit <path>... | --list-metrics)
                          [--holdout <tag>=<value>] [--group-by <tag>]
                          [--csv <out.csv>] [--base-dir <dir>] [--parallel <n>] [--jobs <n>] [--no-cache]
                          [--set <nodeId>.<param>=<json>]... [--recipe <配方文件>] [--param <名字>=<json>]...
                          [--summary] [--max-runs <n>] [--resume-rows <jsonl>] [--progress-json]
        --jobs <n>（eval / sweep / perturb）：同时跑 n 次（默认 1，一次接一次），输出仍按原顺序、
                 除 durationMs 外逐行相同；内存大约是 n 倍。--parallel 是一次运行里的节点并行度，与它无关。
                 Ctrl+C 一次取消全部在跑的。
        进度（eval / sweep / perturb；run 也有）：stdout 重定向到文件、stderr 还在终端上时（… > rows.jsonl），
                 stderr 上原地刷新一行「[k/总数] 样本 · 状态 · 耗时 · 还要约 …」（run 是「[k/总数] 节点 · 正在算 …」），
                 收场时清掉；管道里没有。
        --recipe 作用于所有样本；--params 的参数组里不含「.」的键写顶层图参数。
        叠加顺序：基础（default）→ --recipe → 参数组 → --param → 样本 graphParams/set。
        绑定参数只能写顶层名，不能用 --set 绕过。样本 truth 定义见 schema/eval-sample.schema.json。
        quality.* 指标由 CLI 对真值评分；输出数组支持 count/valid/missing/min/max/mean/std/p50/p95。
        --max-runs 限制本次新增尝试；--resume-rows 跳过已完成行并把它们并入统计。
        --progress-json 额外输出 eval_started，适合持久任务计数；默认 JSONL 顺序不变。
        每行 eval_row **默认不带** summary（ADR-0022）；--summary 打开。
        一维 bundle 就 6 KB，51 帧 × 8 组参数 2.5 MB，那不该是默认值。
        （--no-summary 还认，但已经是 no-op。）
        指标路径：outputs.<名字>[.字段...] / nodes.<节点>.<端口>[.字段...]
                  nodes.<节点>.durationMs|elementCount|byteSize / run.durationMs
                  样本这次没有值（输出未激活、节点没跑到）时记 null、计入 metric_missing；路径写错退出 4 并列出能写的。
        --emit <path>：每行 eval_row 的 values 里原样带出该路径处的 JSON（对象、数组都保留，不归约），
                  字段取不到时为 null；图输出或节点端口本身不存在时与 --metric 一样报用法错并列出可用的根。
                  只认 outputs.<名字>[.字段...] 与 nodes.<节点>.<端口>[.字段...]，数组按数字段取下标（segment.dir.0）。
        eval_row 的 errors 是 [{nodeId, code, message}]：出错节点（图级诊断为 null）、错误码与说明。
                  快照没存下时也记一条 snapshot_unavailable（nodeId 为 null），status 与指标不受影响，不进 failCodes。
        --list-metrics：不跑统计，只用第一个参数组 × 第一个样本跑一次，输出一行
                  {\"kind\":\"metric_paths\",\"paths\":[...]} —— 这张图在这批样本上能写的全部指标路径。
        样本集三选一：
          --samples <samples.jsonl>
          --samples-glob <pat> --bind <n>.<p>
          --samples-dir <root> --bind-pair <n>.<pA>,<n>.<pB> --pattern <globA>,<globB>
                        （单文件时 --bind <n>.<p> --pattern <glob>）
                        [--sample-subdir <name>] [--sort-by name|mtime] [--split-half <tagKey>]
        另有 [--samples-jsonl-out <path>]：把生成的样本集写出来，可核对可复用。
        --samples-dir 下每个直接子目录是一帧，样本 id 取帧目录名；--sample-subdir 再往下一层。
        --sort-by name（默认）先从帧目录名里读 dd-MM-yyyy-HH-mm-ss 时间戳排序，读不出退字典序；
        --split-half 排序后前一半打 a、后一半打 b（奇数时前半多一个），配 --holdout <tagKey>=b 用。
  lyflow perturb  <graph> --after <nodeId>:<port> --region <json> --axis <x|y|z>=<s>:<e>:<n>
                          [<样本集>，与 eval 同一组选项]
                          --metric <path> [--metric <path>]...
                          [--expect <slope>] [--tolerance <v>] [--csv <out.csv>]
                          [--base-dir <dir>] [--parallel <n>] [--jobs <n>] [--no-cache] [--set ...]
        选区 JSON：{\"kind\":\"halfspace\",\"point\":[x,y,z],\"normal\":[x,y,z]}
                   {\"kind\":\"box\",\"min\":[x,y,z],\"max\":[x,y,z]}
        刀口跟着锚点走（只 halfspace）：加 \"pointFrom\":{\"x\":{\"path\":<值路径>,\"scale\":s,\"offset\":o}}
              先在未扰动的图上逐样本读锚点，刀口这个分量 = 值 × s + o（单位自己换算，毫米的锚点给 0.001）；
              每个样本一行 perturb_anchor；取不到锚点的样本不跑、判失败
        单位：--region 的 point / min / max 与 --axis 的位移都是「米」，与点云同帧同单位
              （传感器帧与测量帧都是米）；outputs.* 这类 Measurement 是「毫米」。
              所以「张开 1 mm 读数加 1 mm」是 --expect 1000，不是 1。
  lyflow diff     <a> <b> [--json]
  lyflow recipes  <graph> [--recipe <配方文件>]... [--json]
        图旁配方目录（<图名>.recipes/）里的配方：名字、值个数、四类失配与建议、默认配方。只读，退出码 0。
        给了 --recipe 就只看这几个文件，每个另带 params（合成好的图参数取值，给宿主 / MCP 用）。
  lyflow recipe-rules <请求.json>
        配方规则（HTTP 宿主替编辑器调）：请求 {\"op\": \"dir\"|\"report\"|\"parse\"|\"serialize\", …}，stdout 一行 JSON。
        形状见 docs/http-transport.md「配方规则」。
  lyflow render
        SceneSpec 渲染成 SVG（HTTP 宿主替编辑器调）：stdin 读一个请求 {\"op\": \"scene\"|\"overlay\"|\"grid\", …}，
        stdout 写 SVG 文本。形状见 docs/http-transport.md「SceneSpec 渲染」。
  lyflow patch    <graph> [--remove-node <id|glob>]... [--add-node <json>]...
                          [--rewire <节点>:<端口>=<节点>:<端口>]... [--connect <节点>:<输出>=<节点>:<输入>]...
                          [--set <nodeId>.<param>=<json>]... [--recipe <配方文件>] [--param <名字>=<json>]...
                          [--dry-run] [-o <out>] [--json] [--base-dir <dir>]
        动作顺序定死 remove → add → rewire → connect（加一条边）→ set → recipe（把配方的值写回基础）→ param（改顶层参数的 default）；
        每步之后过形状校验，最后过 validate，
        任一步不过就整体不写（退出码 1）。幂等：删不存在的 id、没有出边的 rewire、已经在的边、
        同值的 set 都是 no-op 并在 stderr 说一句，所以同一条命令跑两遍第二遍 diff 为空
        （这一遍不落盘，免得白白动 mtime；给了 -o 就照写）。
        --dry-run 不写文件，stdout 是与 `lyflow diff` 逐字相同的差异。
        -o 省略时原地覆写（先写临时文件再改名）。
", mcp_usage!(), "
顶层图参数（GraphDoc 顶层 params）：--param <名字>=<json> 给它传值，值的写法同 --set。
  eval / sweep 的 --param 另有扫描轴写法 <节点>.<参数>=<start>:<end>:<steps>：
  「=」左边含「.」的是扫描轴，不含的是顶层参数。图没声明的名字报 unknown_param；
  --set 命中被顶层参数绑定的参数报 param_conflict（一处定义，改用 --param）。两者退出码 4。

配方（docs/recipe.md）：--recipe <文件> 读一个 .lyflow-recipe.json，把它的值当作图参数的取值；
  与 --param 叠加时 --param 优先。失配 ①多出 ②类型不符 ③越界 时不跑、退出码 4，stderr 列出每一条与建议；
  ④规格变了 只在 stderr 提示，不改退出码。

退出码：0 成功，1 校验失败，2 执行失败，3 被取消（Ctrl+C），4 参数错。");

// ------------------------------------------------------------------ 参数解析

#[derive(Clone)]
pub(crate) struct Parsed {
    pub positional: Vec<String>,
    pub values: BTreeMap<String, Vec<String>>,
    pub flags: HashSet<String>,
}

impl Parsed {
    pub(crate) fn one(&self, name: &str) -> Option<&str> {
        self.values
            .get(name)
            .and_then(|v| v.last())
            .map(String::as_str)
    }
    pub(crate) fn many(&self, name: &str) -> &[String] {
        static EMPTY: &[String] = &[];
        self.values.get(name).map(Vec::as_slice).unwrap_or(EMPTY)
    }
    pub(crate) fn has(&self, name: &str) -> bool {
        self.flags.contains(name)
    }
}

/// 一个子命令认的选项：带值的与开关，按组列出。没列的选项在解析时就报错，不会被静默忽略。
pub(super) struct CommandSpec {
    pub name: &'static str,
    pub values: &'static [&'static [&'static str]],
    pub flags: &'static [&'static str],
}

impl CommandSpec {
    fn takes_value(&self, option: &str) -> bool {
        self.values.iter().any(|group| group.contains(&option))
    }
    fn takes_flag(&self, option: &str) -> bool {
        option == "help" || self.flags.contains(&option)
    }
}

/// 装载图（`load_graph`）认的：--set、--recipe、--param 与 --base-dir。
const GRAPH: &[&str] = &["set", "recipe", "param", "base-dir"];
/// 运行时注入（`load_inputs`）。
const INPUT: &[&str] = &["input"];
/// 跨进程落盘缓存（`disk_cache::enable`）。
const CACHE: &[&str] = &["cache-dir"];
/// 样本集（`eval::collect_samples`），eval / perturb / samples 共用。
const SAMPLES: &[&str] = &[
    "samples",
    "samples-glob",
    "samples-dir",
    "bind",
    "bind-pair",
    "pattern",
    "sample-subdir",
    "sort-by",
    "split-half",
    "samples-jsonl-out",
];
/// 运行快照的取舍（`snapshot::Capture::prepare`）。
const CAPTURE: &[&str] = &[
    "capture-policy",
    "capture-max-bytes",
    "capture-output",
    "snapshot-max-total-bytes",
    "snapshot-retention-days",
];
/// 读录制目录（`delivery` 的 `Recording::open` 与 `max_bytes`）。
const RECORDING: &[&str] = &[
    "from-sequence",
    "to-sequence",
    "from-timestamp-ns",
    "to-timestamp-ns",
    "max-bytes",
];

pub(super) const COMMANDS: &[CommandSpec] = &[
    CommandSpec {
        name: "run",
        values: &[
            GRAPH,
            INPUT,
            CACHE,
            CAPTURE,
            &["to", "parallel", "preview-points", "events", "snapshot-dir"],
        ],
        flags: &["no-cache", "preview", "outputs", "summary"],
    },
    CommandSpec {
        name: "validate",
        values: &[GRAPH, INPUT],
        flags: &[],
    },
    CommandSpec {
        name: "plan",
        values: &[GRAPH, INPUT, &["to"]],
        flags: &[],
    },
    CommandSpec {
        name: "params",
        values: &[GRAPH, INPUT, &["node", "only"]],
        flags: &["json"],
    },
    CommandSpec {
        name: "migrate",
        values: &[GRAPH, &["request"]],
        flags: &["write"],
    },
    CommandSpec {
        name: "manifest",
        values: &[],
        flags: &["check"],
    },
    CommandSpec {
        name: "python",
        values: &[&["config"]],
        flags: &[],
    },
    CommandSpec {
        name: "samples",
        values: &[SAMPLES],
        flags: &[],
    },
    CommandSpec {
        name: "info",
        values: &[],
        flags: &[],
    },
    CommandSpec {
        name: "import",
        values: &[&["kind", "output", "base-dir"]],
        flags: &["fine"],
    },
    CommandSpec {
        name: "dump",
        values: &[GRAPH, INPUT, &["format"]],
        flags: &["no-cache"],
    },
    CommandSpec {
        name: "sweep",
        values: &[
            GRAPH,
            CACHE,
            CAPTURE,
            &["metric", "csv", "jobs", "snapshot-root"],
        ],
        flags: &[],
    },
    CommandSpec {
        name: "eval",
        values: &[
            GRAPH,
            CACHE,
            SAMPLES,
            CAPTURE,
            &[
                "params",
                "metric",
                "emit",
                "holdout",
                "group-by",
                "csv",
                "parallel",
                "jobs",
                "max-runs",
                "resume-rows",
                "snapshot-root",
            ],
        ],
        flags: &[
            "no-cache",
            "summary",
            "no-summary",
            "list-metrics",
            "progress-json",
        ],
    },
    CommandSpec {
        name: "perturb",
        values: &[
            GRAPH,
            CACHE,
            SAMPLES,
            &[
                "after",
                "region",
                "axis",
                "metric",
                "expect",
                "tolerance",
                "csv",
                "parallel",
                "jobs",
            ],
        ],
        flags: &["no-cache"],
    },
    CommandSpec {
        name: "diff",
        values: &[],
        flags: &["json"],
    },
    CommandSpec {
        name: "patch",
        values: &[
            GRAPH,
            &["remove-node", "add-node", "rewire", "connect", "output"],
        ],
        flags: &["dry-run", "json"],
    },
    CommandSpec {
        name: "recipes",
        values: &[&["recipe"]],
        flags: &["json"],
    },
    CommandSpec {
        name: "recipe-rules",
        values: &[],
        flags: &[],
    },
    CommandSpec {
        name: "render",
        values: &[],
        flags: &[],
    },
    CommandSpec {
        name: "cache",
        values: &[CACHE],
        flags: &["stale"],
    },
    #[cfg(feature = "mcp")]
    CommandSpec {
        name: "mcp",
        values: &[
            &[
                "root",
                "snapshot-max-total-bytes",
                "snapshot-retention-days",
            ],
            CACHE,
        ],
        flags: &[],
    },
    CommandSpec {
        name: "record",
        values: &[
            GRAPH,
            INPUT,
            &[
                "recording",
                "count",
                "interval-ms",
                "frame",
                "calibration-version",
                "timestamp-ns",
                "max-bytes",
                "max-total-bytes",
                "to",
                "parallel",
            ],
        ],
        flags: &["no-cache"],
    },
    CommandSpec {
        name: "replay",
        values: &[
            GRAPH,
            INPUT,
            RECORDING,
            &["graph", "bind", "to", "parallel"],
        ],
        flags: &["recompute", "paced", "no-cache"],
    },
    CommandSpec {
        name: "publish",
        values: &[RECORDING, &["endpoint", "topic", "timeout-ms"]],
        flags: &[],
    },
    CommandSpec {
        name: "log",
        values: &[
            RECORDING,
            &[
                "output",
                "node",
                "log-kind",
                "log-format",
                "log-archive",
                "pose-format",
                "length-unit",
                "angle-unit",
                "selection",
                "conflict",
            ],
        ],
        flags: &[],
    },
];

pub(super) fn command_spec(name: &str) -> Option<&'static CommandSpec> {
    COMMANDS.iter().find(|c| c.name == name)
}

/// 解析一个子命令的参数。选项不属于这个子命令时报错：别的子命令认它时说清是哪个子命令不支持，
/// 都不认时就是拼错了。
pub(super) fn parse_args(spec: &CommandSpec, args: &[String]) -> Result<Parsed, String> {
    let mut out = Parsed {
        positional: Vec::new(),
        values: BTreeMap::new(),
        flags: HashSet::new(),
    };
    let mut i = 0;
    while i < args.len() {
        // -o 是 --output 的短写。整个 CLI 只有这一个短选项，所以不做通用的短选项表。
        let expanded;
        let a = if args[i] == "-o" {
            expanded = String::from("--output");
            &expanded
        } else {
            &args[i]
        };
        if let Some(name) = a.strip_prefix("--") {
            // 同时认 `--name=value` 与 `--name value`：前者在 shell 里更省心
            let (name, inline) = match name.split_once('=') {
                Some((n, v)) => (n, Some(v.to_string())),
                None => (name, None),
            };
            if spec.takes_flag(name) && inline.is_none() {
                out.flags.insert(name.to_string());
                i += 1;
                continue;
            }
            if !spec.takes_value(name) {
                let known = COMMANDS
                    .iter()
                    .any(|c| c.takes_value(name) || c.takes_flag(name));
                return Err(if known {
                    format!("lyflow {} 不支持选项 --{name}", spec.name)
                } else {
                    format!("不认识的选项 --{name}")
                });
            }
            let value = match inline {
                Some(v) => v,
                None => {
                    i += 1;
                    args.get(i)
                        .cloned()
                        .ok_or_else(|| format!("--{name} 后面缺一个值"))?
                }
            };
            out.values.entry(name.to_string()).or_default().push(value);
            i += 1;
            continue;
        }
        out.positional.push(a.clone());
        i += 1;
    }
    Ok(out)
}

/// `lyflow <子命令> --help` 只给这个子命令在 USAGE 里的那一段（到下一个子命令、或不缩进的说明为止），外加退出码那一行。
/// 以前 --help 被当成普通开关，落进各子命令「少了 graph」的那一句短用法，还按写法错退出 4。
pub(super) fn usage_of(command: &str) -> Option<String> {
    let lines: Vec<&str> = USAGE.lines().collect();
    let head = format!("  lyflow {command} ");
    let start = lines
        .iter()
        .position(|l| l.starts_with(&head) || l.trim_end() == head.trim_end())?;
    let end = lines[start + 1..]
        .iter()
        .position(|l| l.starts_with("  lyflow ") || (!l.is_empty() && !l.starts_with(' ')))
        .map_or(lines.len(), |i| start + 1 + i);
    let mut section = lines[start..end].join("\n").trim_end().to_string();
    if let Some(codes) = lines.iter().find(|l| l.starts_with("退出码")) {
        section.push_str("\n\n");
        section.push_str(codes);
    }
    Some(section)
}
