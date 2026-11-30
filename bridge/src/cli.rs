//! headless CLI（ADR-0012）。与 app 共用 `core_ffi` 与 GraphDoc 校验，不依赖 Tauri。
//! stdout 是 JSON Lines（`run` 输出 ExecutionEvent 原样），stderr 给人看。

use std::collections::{BTreeMap, HashSet};
use std::ffi::CStr;
use std::io::Write;
use std::os::raw::{c_char, c_void};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::{Value, json};

use crate::core_ffi::{self, Core, RunHandle, RunInput, RunProfileInput, RunSpec};
use crate::eval;
use crate::graph::GraphDoc;
use crate::patch;
use crate::perturb;
use crate::recipe;
use crate::ulid;

pub const EXIT_OK: i32 = 0;
pub const EXIT_INVALID: i32 = 1;
pub const EXIT_FAILED: i32 = 2;
pub const EXIT_CANCELLED: i32 = 3;
pub const EXIT_USAGE: i32 = 4;

/// 输出汇。测试把它接到内存缓冲上，真跑时接 stdout/stderr。
pub type Sink = Arc<Mutex<Box<dyn Write + Send>>>;

pub fn sink_of<W: Write + Send + 'static>(w: W) -> Sink {
    Arc::new(Mutex::new(Box::new(w) as Box<dyn Write + Send>))
}

pub(crate) fn line(sink: &Sink, text: &str) {
    if let Ok(mut w) = sink.lock() {
        let _ = writeln!(w, "{text}");
        let _ = w.flush();
    }
}

pub(crate) fn json_line(sink: &Sink, value: &Value) {
    line(sink, &value.to_string());
}

const USAGE: &str = "\
lyflow —— LyFlow 的 headless 命令行（stdout 是 JSON Lines，stderr 给人看）

  lyflow run      <graph> [--to <nodeId>]... [--set <nodeId>.<param>=<json>]...
                          [--recipe <配方文件>] [--param <名字>=<json>]...
                          [--base-dir <dir>] [--parallel <n>] [--no-cache]
                          [--preview] [--preview-points <n>] [--outputs] [--summary] [--events all|errors|none]
                          [--snapshot-dir <new-dir>] [--capture-policy all|selected|failures|metrics]
                          [--capture-output node:port] [--capture-max-bytes <n>]
                          [--input <nodeId>.<port>=<file.pcd|file.lypr>]...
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
        info：各个指纹目录的文件数与字节数，current 标出当前 core 的那一个；clear 删掉（--stale 只删旧指纹的）
  lyflow import   <file> --kind <kind> [--fine] [-o <out.lyflow.json>] [--base-dir <dir>]
        --fine：产出细粒度图（每一步一个节点）而不是默认的积木图（m8-plan L12），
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
        --emit <path>：每行 eval_row 的 values 里原样带出该路径处的 JSON（对象、数组都保留，不归约），
                  字段取不到时为 null；图输出或节点端口本身不存在时与 --metric 一样报用法错并列出可用的根。
                  只认 outputs.<名字>[.字段...] 与 nodes.<节点>.<端口>[.字段...]，数组按数字段取下标（segment.dir.0）。
        eval_row 的 errors 是 [{nodeId, code, message}]：出错节点（图级诊断为 null）、错误码与说明。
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

顶层图参数（GraphDoc 顶层 params）：--param <名字>=<json> 给它传值，值的写法同 --set。
  eval / sweep 的 --param 另有扫描轴写法 <节点>.<参数>=<start>:<end>:<steps>：
  「=」左边含「.」的是扫描轴，不含的是顶层参数。图没声明的名字报 unknown_param；
  --set 命中被顶层参数绑定的参数报 param_conflict（一处定义，改用 --param）。两者退出码 4。

配方（docs/recipe.md）：--recipe <文件> 读一个 .lyflow-recipe.json，把它的值当作图参数的取值；
  与 --param 叠加时 --param 优先。失配 ①多出 ②类型不符 ③越界 时不跑、退出码 4，stderr 列出每一条与建议；
  ④规格变了 只在 stderr 提示，不改退出码。

退出码：0 成功，1 校验失败，2 执行失败，3 被取消（Ctrl+C），4 参数错。";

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

fn parse_args(args: &[String], value_opts: &[&str], bool_opts: &[&str]) -> Result<Parsed, String> {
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
            if bool_opts.contains(&name) && inline.is_none() {
                out.flags.insert(name.to_string());
                i += 1;
                continue;
            }
            if !value_opts.contains(&name) {
                return Err(format!("不认识的选项 --{name}"));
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

// ------------------------------------------------------------------ 图的装载

pub(crate) struct Loaded {
    pub doc: GraphDoc,
    pub json: String,
    pub base_dir: String,
    pub path: PathBuf,
}

/// 哪个顶层图参数绑着 `节点.参数`。没有返回 None。
pub(crate) fn binding_graph_param<'a>(
    doc: &'a GraphDoc,
    node: &str,
    param: &str,
) -> Option<&'a str> {
    let target = format!("{node}.{param}");
    doc.params.iter().find_map(|(name, decl)| {
        decl["binds"]
            .as_array()
            .filter(|binds| binds.iter().any(|b| b.as_str() == Some(target.as_str())))
            .map(|_| name.as_str())
    })
}

/// `--set` 命中被顶层参数绑定的参数：一处定义（J7），报错并指向 `--param`。
pub(crate) fn set_conflict(doc: &GraphDoc, node: &str, param: &str, spec: &str) -> Option<String> {
    binding_graph_param(doc, node, param).map(|name| {
        format!(
            "param_conflict: --set {spec} 命中的参数由顶层参数 '{name}' 绑定；\
             改用 --param {name}=<json>"
        )
    })
}

/// `--param` 里属于顶层图参数的那些：`=` 左边不含 `.`。含 `.` 的是 eval / sweep 的扫描轴。
pub(crate) fn graph_param_specs(parsed: &Parsed) -> Vec<&String> {
    parsed
        .many("param")
        .iter()
        .filter(|s| s.split_once('=').is_some_and(|(l, _)| !l.contains('.')))
        .collect()
}

/// `--param` 里的扫描轴（`<节点>.<参数>=<start>:<end>:<steps>`）。
pub(crate) fn axis_param_specs(parsed: &Parsed) -> Vec<String> {
    parsed
        .many("param")
        .iter()
        .filter(|s| !s.split_once('=').is_some_and(|(l, _)| !l.contains('.')))
        .cloned()
        .collect()
}

/// 非负整数选项。没给用 default；给了却不是非负整数就是用法错 —— 以前 `--parallel` 与
/// `--preview-points` 悄悄当成默认值，`--parallel 4x` 打错一个字没人知道。
pub(crate) fn uint_opt(parsed: &Parsed, name: &str, default: u32) -> Result<u32, String> {
    match parsed.one(name) {
        None => Ok(default),
        Some(v) => v
            .parse::<u32>()
            .map_err(|_| format!("--{name} 要一个非负整数，收到 {v}")),
    }
}

/// `--parallel <n>`（run / eval / perturb）：一次运行里同时算几个节点，0（默认）= min(4, 核数)。
pub(crate) fn parallel_of(parsed: &Parsed) -> Result<i32, String> {
    let n = uint_opt(parsed, "parallel", 0)?;
    i32::try_from(n).map_err(|_| format!("--parallel 太大了：{n}"))
}

/// `--jobs <n>`（eval / sweep / perturb）：同时跑几次，默认 1（一次接一次）。
pub(crate) fn jobs_of(parsed: &Parsed) -> Result<usize, String> {
    match uint_opt(parsed, "jobs", 1)? {
        0 => Err("--jobs 要一个正整数，收到 0".to_string()),
        n => Ok(n as usize),
    }
}

/// `--param <名字>=<json>`：把值写成该顶层参数的 default。core 的语义就是「给了值用值，
/// 没给用 default」，所以校验、计划、生效参数与运行看到的是同一个值。
pub(crate) fn apply_graph_param(doc: &mut GraphDoc, spec: &str) -> Result<bool, String> {
    let (name, raw) = spec
        .split_once('=')
        .ok_or_else(|| format!("--param 的写法是 <名字>=<json>，收到 {spec}"))?;
    let value: Value = serde_json::from_str(raw).unwrap_or_else(|_| Value::String(raw.to_string()));
    let Some(decl) = doc.params.get_mut(name).and_then(Value::as_object_mut) else {
        let known: Vec<&String> = doc.params.keys().collect();
        return Err(format!(
            "unknown_param: 图没有声明顶层参数 '{name}'（有的是 {known:?}）"
        ));
    };
    if decl.get("default") == Some(&value) {
        return Ok(false);
    }
    decl.insert("default".to_string(), value);
    Ok(true)
}

/// load_graph 失败时的退出码：`--param` / `--set` / `--recipe` 本身有问题是参数错（4），其余是图不合法（1）。
/// 配方的失配 ①–③ 也归 4（`recipe_mismatch:`）：图没错，是这份取值不能用。
pub(crate) fn load_exit(message: &str) -> i32 {
    const USAGE_CODES: &[&str] = &[
        "unknown_param:",
        "param_conflict:",
        "recipe_mismatch:",
        "bad_recipe:",
    ];
    if USAGE_CODES.iter().any(|c| message.starts_with(c)) {
        EXIT_USAGE
    } else {
        EXIT_INVALID
    }
}

/// `--set nodeId.param=<json>`。值先按 JSON 解析，解析不了就当字符串 ——
/// `--set n.path=cloud.pcd` 是最常见的一条，不该逼用户写引号里的引号。
fn apply_set(doc: &mut GraphDoc, spec: &str) -> Result<(), String> {
    let (left, raw) = spec
        .split_once('=')
        .ok_or_else(|| format!("--set 的写法是 nodeId.param=<json>，收到 {spec}"))?;
    let (node_id, param) = left
        .rsplit_once('.')
        .ok_or_else(|| format!("--set 的写法是 nodeId.param=<json>，收到 {spec}"))?;
    if let Some(conflict) = set_conflict(doc, node_id, param, spec) {
        return Err(conflict);
    }
    let value: Value = serde_json::from_str(raw).unwrap_or_else(|_| Value::String(raw.to_string()));
    let node = doc
        .nodes
        .iter_mut()
        .find(|n| n.id == node_id)
        .ok_or_else(|| format!("图里没有节点 {node_id}"))?;
    node.params.insert(param.to_string(), value);
    Ok(())
}

/// 读图并应用取值选项，顺序定死：基础（图里的 default）→ `--recipe` → `--param` → `--set`。
/// `--recipe` 与 `--param` 都落成图参数的 default，后写的赢，所以 `--param` 覆盖配方里的同名值
/// （param-recipe P4.1）。配方的失配 ①–③ 在这里就拦下（退出码 4），④ 只在 err 上提示。
pub(crate) fn load_graph(parsed: &Parsed, path: &str, err: &Sink) -> Result<Loaded, String> {
    let file = PathBuf::from(path);
    let text = std::fs::read_to_string(&file).map_err(|e| format!("读取 {path} 失败: {e}"))?;
    let mut doc: GraphDoc =
        serde_json::from_str(&text).map_err(|e| format!("{path} 不是合法的 GraphDoc: {e}"))?;
    doc.validate_structure().map_err(|e| e.to_string())?;
    recipe::apply_recipe_option(&mut doc, parsed, err)?;
    for spec in graph_param_specs(parsed) {
        apply_graph_param(&mut doc, spec)?;
    }
    for spec in parsed.many("set") {
        apply_set(&mut doc, spec)?;
    }
    let base_dir = match parsed.one("base-dir") {
        Some(d) => d.to_string(),
        None => file
            .parent()
            .map(|d| d.to_string_lossy().into_owned())
            .unwrap_or_default(),
    };
    let json = serde_json::to_string(&doc).map_err(|e| e.to_string())?;
    Ok(Loaded {
        doc,
        json,
        base_dir,
        path: file,
    })
}

pub(crate) fn core() -> Result<Arc<Core>, String> {
    core_ffi::core()
}

// -------------------------------------------------------------------- 运行

struct RunCtx {
    sink: Option<Sink>,
    events: Mutex<Vec<Value>>,
    hook: Option<EventHook>,
}

unsafe extern "C" fn on_event(event_json: *const c_char, user: *mut c_void) {
    let _ = std::panic::catch_unwind(|| {
        if event_json.is_null() || user.is_null() {
            return;
        }
        // SAFETY: user 是 RunHandle 持有的 RunCtx，join 之前一直活着；event_json 是 core 在回调期间有效的 NUL 结尾字符串。
        let (ctx, text) = unsafe { (&*(user as *const RunCtx), CStr::from_ptr(event_json)) };
        let Ok(text) = text.to_str() else {
            return;
        };
        if let Some(sink) = &ctx.sink {
            line(sink, text);
        }
        if let Ok(value) = serde_json::from_str::<Value>(text) {
            if let Some(hook) = &ctx.hook {
                hook(&value);
            }
            if let Ok(mut v) = ctx.events.lock() {
                v.push(value);
            }
        }
    });
}

/// 正在跑的那几次（`eval --jobs` 同时有好几次）。Ctrl+C 的处理器在别的线程上，只能从这里拿句柄。
fn active_runs() -> &'static Mutex<Vec<Arc<RunHandle>>> {
    static ACTIVE: OnceLock<Mutex<Vec<Arc<RunHandle>>>> = OnceLock::new();
    ACTIVE.get_or_init(|| Mutex::new(Vec::new()))
}

/// 一起收场的一批运行（`eval --jobs` 的那几个线程）。`cancel()` 取消已经在跑的，之后才登记上的
/// 一登记就取消 —— Ctrl+C 的那一刻正好在两次运行之间的线程，起的下一次也逃不掉。
/// 只管这一批：同一进程里别的运行（单测并行跑的别的用例）不受影响。
#[derive(Default)]
pub(crate) struct RunGroup {
    state: Mutex<(Vec<Arc<RunHandle>>, bool)>,
}

impl RunGroup {
    pub(crate) fn cancel(&self) {
        if let Ok(mut st) = self.state.lock() {
            st.1 = true;
            for run in &st.0 {
                run.cancel();
            }
        }
    }

    pub(crate) fn cancelled(&self) -> bool {
        self.state.lock().map(|st| st.1).unwrap_or(true)
    }

    fn enter(&self, run: &Arc<RunHandle>) {
        if let Ok(mut st) = self.state.lock() {
            if st.1 {
                run.cancel();
            }
            st.0.push(Arc::clone(run));
        }
    }

    fn leave(&self, run: &Arc<RunHandle>) {
        if let Ok(mut st) = self.state.lock() {
            st.0.retain(|r| !Arc::ptr_eq(r, run));
        }
    }
}

#[cfg(windows)]
mod console {
    use std::sync::atomic::{AtomicBool, Ordering};

    pub static INSTALLED: AtomicBool = AtomicBool::new(false);

    type Handler = unsafe extern "system" fn(u32) -> i32;

    unsafe extern "system" {
        fn SetConsoleCtrlHandler(handler: Option<Handler>, add: i32) -> i32;
    }

    unsafe extern "system" fn on_break(_kind: u32) -> i32 {
        let delivery_cancelled = super::delivery::cancel_active();
        if let Ok(runs) = super::active_runs().lock() {
            if !runs.is_empty() {
                for run in runs.iter() {
                    run.cancel();
                }
                // 返回 1 = 我们处理了，别让默认处理器直接杀进程；
                // 取消是协作式的，主线程还要把 run_finished 发完。
                return 1;
            }
        }
        i32::from(delivery_cancelled)
    }

    pub fn install() {
        if INSTALLED.swap(true, Ordering::SeqCst) {
            return;
        }
        unsafe {
            SetConsoleCtrlHandler(Some(on_break), 1);
        }
    }

    #[repr(C)]
    struct Coord {
        x: i16,
        y: i16,
    }

    #[repr(C)]
    struct SmallRect {
        left: i16,
        top: i16,
        right: i16,
        bottom: i16,
    }

    #[repr(C)]
    struct ScreenBufferInfo {
        size: Coord,
        cursor: Coord,
        attributes: u16,
        window: SmallRect,
        max_window: Coord,
    }

    unsafe extern "system" {
        fn GetStdHandle(which: u32) -> *mut std::ffi::c_void;
        fn GetConsoleScreenBufferInfo(
            console: *mut std::ffi::c_void,
            info: *mut ScreenBufferInfo,
        ) -> i32;
    }

    /// stderr 所在控制台窗口有多宽（列数）。不是控制台时 None。
    pub fn stderr_width() -> Option<usize> {
        const STD_ERROR_HANDLE: u32 = -12i32 as u32;
        let mut info = ScreenBufferInfo {
            size: Coord { x: 0, y: 0 },
            cursor: Coord { x: 0, y: 0 },
            attributes: 0,
            window: SmallRect {
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
            },
            max_window: Coord { x: 0, y: 0 },
        };
        // SAFETY: GetStdHandle 不会失败到 UB；info 是本函数里的栈上对象，调用期间一直有效
        let ok = unsafe { GetConsoleScreenBufferInfo(GetStdHandle(STD_ERROR_HANDLE), &mut info) };
        let cols = i32::from(info.window.right) - i32::from(info.window.left) + 1;
        (ok != 0 && cols > 0).then_some(cols as usize)
    }
}

#[cfg(not(windows))]
mod console {
    pub fn install() {}

    /// 没有控制台 API 可问：认 shell 导出的 COLUMNS，没有就 None（进度行不截断）。
    pub fn stderr_width() -> Option<usize> {
        std::env::var("COLUMNS").ok()?.parse().ok()
    }
}

/// stderr 所在终端有多宽（列数）。进度行按它截断：比窗口宽就会折行，原地刷新就不灵了。
pub(crate) fn stderr_width() -> Option<usize> {
    console::stderr_width()
}

pub(crate) struct RunResult {
    pub events: Vec<Value>,
    pub status: String,
    /// 句柄活着结果仓的索引才在（Drop 会 freeRun）。dump 要在这之后取输出。
    _handle: Arc<RunHandle>,
}

impl RunResult {
    pub(crate) fn run_id(&self) -> &str {
        self._handle.run_id()
    }

    /// 本次运行的 run summary（ADR-0022）。事件里那份与 `lyflow_run_summary`
    /// 拿到的是同一个对象，所以直接从 run_finished 上取 —— 不必再过一次 FFI。
    pub(crate) fn summary(&self) -> Option<&Value> {
        self.events
            .iter()
            .rev()
            .find(|e| e["kind"] == "run_finished")
            .map(|e| &e["summary"])
            .filter(|s| s.is_object())
    }

    pub(crate) fn exit_code(&self) -> i32 {
        match self.status.as_str() {
            "ok" => EXIT_OK,
            "cancelled" => EXIT_CANCELLED,
            _ => EXIT_FAILED,
        }
    }

    /// 某节点最后一次 node_state 的 state。
    fn final_state(&self, node_id: &str) -> Option<String> {
        self.events
            .iter()
            .rfind(|e| e["kind"] == "node_state" && e["nodeId"] == node_id)
            .and_then(|e| e["state"].as_str().map(str::to_owned))
    }

    pub(crate) fn skipped_nodes(&self) -> Vec<String> {
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for e in &self.events {
            if e["kind"] != "node_state" {
                continue;
            }
            let Some(id) = e["nodeId"].as_str() else {
                continue;
            };
            if !seen.insert(id.to_string()) {
                continue;
            }
            if self.final_state(id).as_deref() == Some("skipped") {
                out.push(id.to_string());
            }
        }
        out.sort();
        out
    }

    fn metric(&self, node_id: &str, port: &str, field: &str) -> Option<f64> {
        for e in self.events.iter().rev() {
            if e["kind"] != "node_state" || e["nodeId"] != node_id {
                continue;
            }
            if field == "durationMs" {
                if let Some(v) = e["durationMs"].as_f64() {
                    return Some(v);
                }
                continue;
            }
            let outputs = e["stats"]["outputs"].as_array()?;
            for o in outputs {
                if o["port"] == port {
                    return o[field].as_f64();
                }
            }
        }
        None
    }

    /// 这个节点这次产出了哪些输出端口（最后一条带 stats 的 node_state）。节点没跑、没有 stats 时是 None。
    fn output_ports(&self, node_id: &str) -> Option<Vec<String>> {
        let e = self.events.iter().rev().find(|e| {
            e["kind"] == "node_state" && e["nodeId"] == node_id && e["stats"]["outputs"].is_array()
        })?;
        let ports = e["stats"]["outputs"].as_array()?;
        Some(
            ports
                .iter()
                .filter_map(|o| o["port"].as_str().map(str::to_string))
                .collect(),
        )
    }

    pub(crate) fn duration_ms(&self) -> f64 {
        self.events
            .iter()
            .rev()
            .find(|e| e["kind"] == "run_finished")
            .and_then(|e| e["durationMs"].as_f64())
            .unwrap_or(0.0)
    }

    /// 这次运行为什么没成，给 stderr 看：run_finished 自己带的错（编译期，例如 --to 写了不存在的节点），
    /// 再是每个出错节点的第一条错误。被上游连带取消的（upstream_failed）不列 —— 根因已经在上面了。
    fn failure_lines(&self) -> Vec<String> {
        let mut out = Vec::new();
        if let Some(e) = self
            .events
            .iter()
            .rev()
            .find(|e| e["kind"] == "run_finished")
            .map(|e| &e["error"])
            .filter(|e| e.is_object())
        {
            out.push(explain_line(None, e));
        }
        let mut failed: Vec<&Value> = Vec::new();
        for e in &self.events {
            if e["kind"] != "node_state" || e["state"] != "error" {
                continue;
            }
            if failed.iter().any(|f| f["nodeId"] == e["nodeId"]) {
                continue;
            }
            failed.push(e);
        }
        for e in failed.iter().take(MAX_EXPLAINED) {
            let first = e["errors"]
                .as_array()
                .and_then(|a| a.first())
                .unwrap_or(&e["error"]);
            out.push(explain_line(e["nodeId"].as_str(), first));
        }
        if failed.len() > MAX_EXPLAINED {
            out.push(format!(
                "  …还有 {} 个节点出错",
                failed.len() - MAX_EXPLAINED
            ));
        }
        out
    }
}

pub(crate) struct RunRequest<'a> {
    pub graph_json: &'a str,
    pub base_dir: &'a str,
    pub targets: &'a [String],
    pub parallel: i32,
    pub preview_points: u32,
    pub preview: bool,
    /// `--no-cache`：本次运行不吃缓存。不清进程级结果仓 —— 那会连累别的 run。
    pub no_cache: bool,
    pub stream: Option<Sink>,
    /// 顶层图参数的取值，经 C ABI 的 `params_json` 交给 core（宿主的那条路）。
    /// CLI 自己的 `--param` 走 load_graph 改 default，两条路给出同一个结果。
    pub params_json: Option<&'a str>,
    /// 运行时注入的点云（`--input`），经 C ABI 的 run inputs 交给 core（ADR-0017 / m8-plan L18）。
    pub inputs: &'a [RunInput],
    /// 这次运行归哪一批（`eval --jobs`）：那一批取消时它也取消。
    pub group: Option<&'a RunGroup>,
    /// 每条事件解析出来之后再交给它一份（`lyflow run` 的进度行）。在 core 的线程上调。
    pub on_event: Option<EventHook>,
}

/// RunRequest::on_event 的类型。
pub(crate) type EventHook = Arc<dyn Fn(&Value) + Send + Sync>;

/// 用 core 自己的 `io.load_pcd` 读一个点云文件：跑一个单节点的图，按 `max_points`（0 = 全量）
/// 取回。编辑器的 2D 拖框底图（模板云，Tauri 的 load_cloud_file）走它，PCD / PLY 都认；
/// 取回的视图没有 rgb 通道，所以 CLI 的 `--input` 读 PCD 时不用它（见 load_inputs）。
pub(crate) fn read_cloud_file(
    core: &Arc<Core>,
    path: &Path,
    max_points: u32,
) -> Result<core_ffi::CloudView, String> {
    if !path.is_file() {
        return Err(format!("文件不存在 {}", path.display()));
    }
    let graph = json!({
        "schemaVersion": 1,
        "id": ulid::new(),
        "name": "read_cloud_file",
        "nodes": [{ "id": "load", "op": "io.load_pcd",
                    "params": { "path": path.to_string_lossy() } }],
        "edges": [],
    })
    .to_string();
    let result = execute(
        core,
        RunRequest {
            graph_json: &graph,
            base_dir: "",
            targets: &[],
            parallel: 1,
            preview_points: 0,
            preview: false,
            no_cache: true,
            stream: None,
            params_json: None,
            inputs: &[],
            group: None,
            on_event: None,
        },
    )?;
    if result.status != "ok" {
        let why = result
            .events
            .iter()
            .find_map(|e| e["error"]["message"].as_str().map(str::to_owned))
            .unwrap_or_else(|| result.status.clone());
        return Err(format!("读不了 {}：{why}", path.display()));
    }
    // 取回的那一份是拷贝，RunResult 在这里释放掉结果仓的索引也不影响它
    core.output_cloud(result.run_id(), "load", "cloud", max_points)
        .map_err(|e| e.to_string())
}

#[derive(Default)]
struct LoadedInputs {
    clouds: Vec<RunInput>,
    profiles: Vec<RunProfileInput>,
}

impl LoadedInputs {
    fn is_empty(&self) -> bool {
        self.clouds.is_empty() && self.profiles.is_empty()
    }

    fn plan(
        &self,
        core: &Arc<Core>,
        loaded: &Loaded,
        targets: &[String],
    ) -> Result<String, String> {
        core.plan_with_profiles(
            &loaded.json,
            &loaded.base_dir,
            targets,
            None,
            &self.clouds,
            &[],
            &self.profiles,
        )
        .map_err(|e| e.to_string())
    }
}

fn load_inputs(core: &Arc<Core>, parsed: &Parsed) -> Result<LoadedInputs, String> {
    use std::io::Read;
    const PROFILE_INPUT_MAX_BYTES: usize = 256 * 1024 * 1024;
    let mut out = LoadedInputs::default();
    for spec in parsed.many("input") {
        let bad = || format!("--input 的写法是 <节点>.<端口>=<file.pcd|file.lypr>，收到 {spec}");
        let (left, file) = spec.split_once('=').ok_or_else(bad)?;
        let (node, port) = left.rsplit_once('.').ok_or_else(bad)?;
        if node.is_empty() || port.is_empty() || file.is_empty() {
            return Err(bad());
        }
        let path = std::path::absolute(file).map_err(|e| format!("--input {spec}: {e}"))?;
        if !path.is_file() {
            return Err(format!("--input {spec}: 文件不存在 {}", path.display()));
        }
        let mut magic = [0; 4];
        let mut source = std::fs::File::open(&path).map_err(|e| format!("--input {spec}: {e}"))?;
        let magic_len = source
            .read(&mut magic)
            .map_err(|e| format!("--input {spec}: {e}"))?;
        let is_profile = path
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("lypr"))
            || (magic_len == 4 && &magic == b"LYPR");
        if is_profile {
            out.profiles.push(
                core.load_profile_input(&path, node, port, PROFILE_INPUT_MAX_BYTES)
                    .map_err(|e| format!("--input {spec}: {e}"))?,
            );
            continue;
        }
        let is_pcd = path
            .extension()
            .is_some_and(|e| e.to_string_lossy().eq_ignore_ascii_case("pcd"));
        let input = if is_pcd {
            // PCD 自己读：要带上 rgb（gap 的强度在 R 上），core 的取数视图没有这个通道
            let c = crate::pcd::read_pcd(&path).map_err(|e| format!("--input {spec}: {e}"))?;
            RunInput {
                node_id: node.to_string(),
                port: port.to_string(),
                xyz: c.xyz,
                intensity: c.intensity,
                normals: c.normals,
                rgb: c.rgb,
            }
        } else {
            // 其余格式（PLY）借 core 的 io.load_pcd：没有 rgb 通道
            let view =
                read_cloud_file(core, &path, 0).map_err(|e| format!("--input {spec}: {e}"))?;
            RunInput {
                node_id: node.to_string(),
                port: port.to_string(),
                xyz: view.xyz().to_vec(),
                intensity: if view.has_intensity() {
                    view.intensity().to_vec()
                } else {
                    Vec::new()
                },
                normals: if view.has_normals() {
                    view.normals().to_vec()
                } else {
                    Vec::new()
                },
                rgb: Vec::new(),
            }
        };
        out.clouds.push(input);
    }
    Ok(out)
}

pub(crate) fn execute(core: &Arc<Core>, req: RunRequest<'_>) -> Result<RunResult, String> {
    execute_frame(core, req, None, &[])
}

fn execute_with_profiles(
    core: &Arc<Core>,
    req: RunRequest<'_>,
    profiles: &[RunProfileInput],
) -> Result<RunResult, String> {
    execute_frame(core, req, None, profiles)
}

fn execute_frame(
    core: &Arc<Core>,
    req: RunRequest<'_>,
    frame: Option<(&lyflow_client::Frame, &str)>,
    profiles: &[RunProfileInput],
) -> Result<RunResult, String> {
    console::install();
    let run_id = ulid::new();
    let ctx = Box::new(RunCtx {
        sink: req.stream,
        events: Mutex::new(Vec::new()),
        hook: req.on_event,
    });
    let ptr = &*ctx as *const RunCtx;
    let mut spec = RunSpec::new(req.graph_json, &run_id, req.base_dir, req.targets);
    spec.max_parallel = req.parallel;
    spec.no_reuse = req.no_cache;
    spec.params_json = req.params_json;
    spec.inputs = req.inputs;
    spec.profile_inputs = profiles;
    if req.preview {
        spec.mode = 1;
        spec.preview_max_points = req.preview_points;
    }
    let handle = Arc::new(
        unsafe {
            match frame {
                Some((frame, bindings)) => {
                    core.run_with_frame(spec, frame, bindings, on_event, ctx)
                }
                None => RunHandle::start(Arc::clone(core), spec, on_event, ctx),
            }
        }
        .map_err(|e| e.to_string())?,
    );
    if let Ok(mut runs) = active_runs().lock() {
        runs.push(Arc::clone(&handle));
    }
    if let Some(group) = req.group {
        group.enter(&handle);
    }
    handle.join();
    if let Some(group) = req.group {
        group.leave(&handle);
    }
    if let Ok(mut runs) = active_runs().lock() {
        runs.retain(|r| !Arc::ptr_eq(r, &handle));
    }
    // join 返回后 core 保证不再回调，这时读收集到的事件才是安全的
    let events = unsafe { std::mem::take(&mut *(*ptr).events.lock().map_err(|e| e.to_string())?) };
    let status = events
        .iter()
        .rev()
        .find(|e| e["kind"] == "run_finished")
        .and_then(|e| e["status"].as_str().map(str::to_owned))
        .unwrap_or_else(|| "error".to_string());
    Ok(RunResult {
        events,
        status,
        _handle: handle,
    })
}

// ---------------------------------------------------------------- 各子命令

pub(crate) fn diagnostics_of(core: &Arc<Core>, loaded: &Loaded) -> Result<Vec<Value>, String> {
    let raw = core
        .validate(&loaded.json, &loaded.base_dir)
        .map_err(|e| e.to_string())?;
    serde_json::from_str(&raw).map_err(|e| format!("core 返回的诊断不是合法 JSON: {e}"))
}

fn input_diagnostics(
    core: &Arc<Core>,
    loaded: &Loaded,
    inputs: &LoadedInputs,
) -> Result<Vec<Value>, String> {
    if inputs.is_empty() {
        return diagnostics_of(core, loaded);
    }
    inputs.plan(core, loaded, &[]).and_then(|text| {
        serde_json::from_str::<Vec<Value>>(&text)
            .map(|items| {
                items
                    .into_iter()
                    .filter(|item| item["severity"].is_string())
                    .collect()
            })
            .map_err(|e| e.to_string())
    })
}

pub(crate) fn has_errors(diags: &[Value]) -> bool {
    diags.iter().any(|d| d["severity"] == "error")
}

/// 一条诊断或错误在 stderr 上的样子：「  节点.参数：消息（代码）」。没有节点的（图参数、编译期）只写消息。
fn explain_line(node: Option<&str>, item: &Value) -> String {
    let mut at = node.unwrap_or_default().to_string();
    if let Some(p) = item["paramPath"].as_str() {
        at = if at.is_empty() {
            p.to_string()
        } else {
            format!("{at}.{p}")
        };
    } else if let Some(port) = item["portName"].as_str() {
        at = if at.is_empty() {
            port.to_string()
        } else {
            format!("{at}:{port}")
        };
    }
    let message = item["message"].as_str().unwrap_or_default();
    let code = item["code"]
        .as_str()
        .map(|c| format!("（{c}）"))
        .unwrap_or_default();
    if at.is_empty() {
        format!("  {message}{code}")
    } else {
        format!("  {at}：{message}{code}")
    }
}

/// 最多列这么多条，再多的说一句还有几条 —— 几百条诊断刷满屏幕谁也看不完。
const MAX_EXPLAINED: usize = 10;

/// 校验没过时把每条 error 写到 stderr：诊断本身在 stdout 的 JSON 行里，而 stdout 常被重定向进文件，
/// 终端上原来只有一句「校验失败」，看不出错在哪。
fn explain_diagnostics(err: &Sink, diags: &[Value]) {
    let errors: Vec<&Value> = diags.iter().filter(|d| d["severity"] == "error").collect();
    for d in errors.iter().take(MAX_EXPLAINED) {
        line(err, &explain_line(d["nodeId"].as_str(), d));
    }
    if errors.len() > MAX_EXPLAINED {
        line(err, &format!("  …还有 {} 条", errors.len() - MAX_EXPLAINED));
    }
}

fn cmd_validate(parsed: &Parsed, out: &Sink, err: &Sink) -> i32 {
    let Some(path) = parsed.positional.first().cloned() else {
        line(err, "用法：lyflow validate <graph>");
        return EXIT_USAGE;
    };
    let core = match core() {
        Ok(c) => c,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    let loaded = match load_graph(parsed, &path, err) {
        Ok(l) => l,
        Err(e) => return fail(err, &e, load_exit(&e)),
    };
    let inputs = match load_inputs(&core, parsed) {
        Ok(inputs) => inputs,
        Err(e) => return fail(err, &e, EXIT_USAGE),
    };
    let diags = match input_diagnostics(&core, &loaded, &inputs) {
        Ok(d) => d,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    json_line(out, &Value::Array(diags.clone()));
    if has_errors(&diags) {
        // 以前数的是全部诊断（警告也算进「错误」里）
        let errors = diags.iter().filter(|d| d["severity"] == "error").count();
        line(err, &format!("{errors} 条错误："));
        explain_diagnostics(err, &diags);
        return EXIT_INVALID;
    }
    line(err, "校验通过");
    EXIT_OK
}

fn cmd_plan(parsed: &Parsed, out: &Sink, err: &Sink) -> i32 {
    let Some(path) = parsed.positional.first().cloned() else {
        line(err, "用法：lyflow plan <graph>");
        return EXIT_USAGE;
    };
    let core = match core() {
        Ok(c) => c,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    let loaded = match load_graph(parsed, &path, err) {
        Ok(l) => l,
        Err(e) => return fail(err, &e, load_exit(&e)),
    };
    let targets: Vec<String> = parsed.many("to").to_vec();
    let inputs = match load_inputs(&core, parsed) {
        Ok(inputs) => inputs,
        Err(e) => return fail(err, &e, EXIT_USAGE),
    };
    let raw = match inputs.plan(&core, &loaded, &targets) {
        Ok(r) => r,
        Err(e) => return fail(err, &e.to_string(), EXIT_FAILED),
    };
    let items: Vec<Value> = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(e) => {
            return fail(
                err,
                &format!("core 返回的计划不是合法 JSON: {e}"),
                EXIT_FAILED,
            );
        }
    };
    json_line(out, &Value::Array(items.clone()));
    // 校验没过时 core 返回的是诊断数组，靠有没有 cacheKey 区分（ADR-0007）
    if items.iter().any(|n| !n["cacheKey"].is_string()) {
        // 为什么不合法同 validate 一样写在 stderr 上：以前只有这一句，--to 写错了节点都看不出来
        line(err, "图当前不合法，编译不出计划：");
        explain_diagnostics(err, &items);
        return EXIT_INVALID;
    }
    let recompute = items.iter().filter(|n| n["cached"] != true).count();
    line(
        err,
        &format!("{} 个节点，其中 {recompute} 个要重算", items.len()),
    );
    EXIT_OK
}

// --------------------------------------------------------------------- params

const PARAM_SOURCES: &[&str] = &["explicit", "default", "bound", "graph"];

/// 一行的宽度按**字符数**算。中文在等宽终端里占两格，但按字符数对齐已经够看，
/// 而按显示宽度对齐要背一张 East Asian Width 表 —— 那不是这个命令该扛的复杂度。
fn pad(s: &str, width: usize) -> String {
    let n = s.chars().count();
    if n >= width {
        return s.to_string();
    }
    format!("{s}{}", " ".repeat(width - n))
}

/// `lyflow params <graph>` —— 每节点每参数的生效值与来源（m6-plan §2 / H6）。
///
/// 稀疏存储是对的（GraphDoc 只存改过的键），但「这组 `--set` 之后到底跑的是什么值」
/// 要有一条命令能问，否则每次都得拿 manifest 的默认值去和图 join 一遍。
/// **生效值一律由 core 给**（`lyflow_effective_params`）：在这里重算一遍默认值合并、
/// 类型规整与参数迁移，迟早会与执行器真正用的那份漂开，而漂开的表现是
/// 「参数明明改了，结果没变」—— 最难查的一类。
fn cmd_params(parsed: &Parsed, out: &Sink, err: &Sink) -> i32 {
    let Some(path) = parsed.positional.first().cloned() else {
        line(
            err,
            "用法：lyflow params <graph> [--node <id>]... [--only explicit|default|bound|graph] \
             [--set <节点>.<参数>=<json>]... [--param <名字>=<json>]... [--base-dir <dir>] [--json]",
        );
        return EXIT_USAGE;
    };
    let only = parsed.one("only").map(str::to_string);
    if let Some(o) = &only {
        if !PARAM_SOURCES.contains(&o.as_str()) {
            return fail(
                err,
                &format!("--only 只认 {}，收到 {o}", PARAM_SOURCES.join(" / ")),
                EXIT_USAGE,
            );
        }
    }
    let core = match core() {
        Ok(c) => c,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };

    // 先不带 --set 读一遍：`--set` 指到不存在的节点上时要报 `unknown_node` + 退出码 4，
    // 而 load_graph 那条路会把它算成校验失败（退出码 1）。两者不是一回事。
    let mut bare = Parsed {
        positional: Vec::new(),
        values: BTreeMap::new(),
        flags: HashSet::new(),
    };
    if let Some(dir) = parsed.one("base-dir") {
        bare.values
            .insert("base-dir".to_string(), vec![dir.to_string()]);
    }
    let probe = match load_graph(&bare, &path, err) {
        Ok(l) => l,
        Err(e) => return fail(err, &e, EXIT_INVALID),
    };
    for spec in parsed.many("set") {
        let Some(node_id) = spec
            .split_once('=')
            .and_then(|(l, _)| l.rsplit_once('.'))
            .map(|(n, _)| n)
        else {
            return fail(
                err,
                &format!("--set 的写法是 <节点>.<参数>=<json>，收到 {spec}"),
                EXIT_USAGE,
            );
        };
        if !probe.doc.nodes.iter().any(|n| n.id == node_id) {
            return fail(
                err,
                &format!("unknown_node: --set {spec} 指向图里没有的节点 {node_id}"),
                EXIT_USAGE,
            );
        }
    }

    let loaded = match load_graph(parsed, &path, err) {
        Ok(l) => l,
        Err(e) => return fail(err, &e, load_exit(&e)),
    };
    let inputs = match load_inputs(&core, parsed) {
        Ok(inputs) => inputs,
        Err(e) => return fail(err, &e, EXIT_USAGE),
    };
    let raw = match core.effective_params_with_profiles(
        &loaded.json,
        &loaded.base_dir,
        None,
        &inputs.clouds,
        &[],
        &inputs.profiles,
    ) {
        Ok(r) => r,
        Err(e) => return fail(err, &e.to_string(), EXIT_FAILED),
    };
    // 校验没过时 core 返回的是诊断**数组**，与 plan 同一套区分办法（'[' vs '{'）。
    if raw.trim_start().starts_with('[') {
        let diags: Vec<Value> = serde_json::from_str(&raw).unwrap_or_default();
        json_line(out, &Value::Array(diags.clone()));
        let usage = diags
            .iter()
            .any(|d| d["code"] == "unknown_node" || d["code"] == "unknown_param");
        for d in &diags {
            if d["severity"] != "error" {
                continue;
            }
            line(
                err,
                &format!(
                    "{}: {} {}",
                    d["code"].as_str().unwrap_or("error"),
                    d["nodeId"].as_str().unwrap_or(""),
                    d["message"].as_str().unwrap_or("")
                ),
            );
        }
        return if usage { EXIT_USAGE } else { EXIT_INVALID };
    }
    let view: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(e) => {
            return fail(
                err,
                &format!("core 返回的参数视图不是合法 JSON: {e}"),
                EXIT_FAILED,
            );
        }
    };

    let wanted: Vec<String> = parsed.many("node").to_vec();
    let mut hit: HashSet<String> = HashSet::new();
    let mut rows: Vec<Value> = Vec::new();
    for node in view["nodes"].as_array().cloned().unwrap_or_default() {
        let node_id = node["node"].as_str().unwrap_or_default().to_string();
        // --node 精确匹配；子图展开后的内部节点也认「父/子」的整段前缀（与 --to 一致）。
        if !wanted.is_empty() {
            let Some(matched) = wanted
                .iter()
                .find(|t| node_id == **t || node_id.starts_with(&format!("{t}/")))
            else {
                continue;
            };
            hit.insert(matched.clone());
        }
        let op = node["op"].as_str().unwrap_or_default().to_string();
        for p in node["params"].as_array().cloned().unwrap_or_default() {
            let source = p["source"].as_str().unwrap_or_default();
            if let Some(o) = &only {
                if source != o {
                    continue;
                }
            }
            let mut row = serde_json::Map::new();
            row.insert("node".into(), json!(node_id));
            row.insert("op".into(), json!(op));
            row.insert("param".into(), p["param"].clone());
            row.insert("value".into(), p["value"].clone());
            row.insert("source".into(), json!(source));
            for key in ["graphParam", "unit", "min", "max"] {
                if !p[key].is_null() {
                    row.insert(key.into(), p[key].clone());
                }
            }
            rows.push(Value::Object(row));
        }
    }
    let missing: Vec<&String> = wanted.iter().filter(|t| !hit.contains(*t)).collect();
    if !missing.is_empty() {
        for t in &missing {
            line(err, &format!("unknown_node: 图里没有节点 {t}"));
        }
        return EXIT_USAGE;
    }

    if parsed.has("json") {
        for row in &rows {
            json_line(out, row);
        }
    } else {
        let width = |key: &str, head: &str| {
            rows.iter()
                .map(|r| r[key].as_str().unwrap_or_default().chars().count())
                .chain(std::iter::once(head.chars().count()))
                .max()
                .unwrap_or(0)
        };
        let (wn, wo, wp) = (
            width("node", "节点"),
            width("op", "算子"),
            width("param", "参数"),
        );
        line(
            out,
            &format!(
                "{}  {}  {}  {}  {}",
                pad("节点", wn),
                pad("算子", wo),
                pad("参数", wp),
                pad("来源", 8),
                "值"
            ),
        );
        for r in &rows {
            let unit = r["unit"].as_str().unwrap_or_default();
            line(
                out,
                &format!(
                    "{}  {}  {}  {}  {}{}",
                    pad(r["node"].as_str().unwrap_or_default(), wn),
                    pad(r["op"].as_str().unwrap_or_default(), wo),
                    pad(r["param"].as_str().unwrap_or_default(), wp),
                    pad(r["source"].as_str().unwrap_or_default(), 8),
                    r["value"],
                    if unit.is_empty() {
                        String::new()
                    } else {
                        format!(" {unit}")
                    },
                ),
            );
        }
    }
    let explicit = rows.iter().filter(|r| r["source"] == "explicit").count();
    let bound = rows.iter().filter(|r| r["source"] == "bound").count();
    let graph = rows.iter().filter(|r| r["source"] == "graph").count();
    line(
        err,
        &format!(
            "{} 个参数：{explicit} 个显式、{bound} 个来自子图提升、{graph} 个来自顶层参数、{} 个默认值",
            rows.len(),
            rows.len() - explicit - bound - graph
        ),
    );
    EXIT_OK
}

fn cmd_migrate(parsed: &Parsed, out: &Sink, err: &Sink) -> i32 {
    let Some(path) = parsed.positional.first().cloned() else {
        line(
            err,
            "用法：lyflow migrate <graph> [--request <file.json>] [--write]",
        );
        return EXIT_USAGE;
    };
    // migrate --write 写回的是读进来的整份 doc：带着配方读，就会把配方的值烙成基础
    if !parsed.many("recipe").is_empty() {
        return fail(
            err,
            "migrate 不认 --recipe：迁移改的是图本身，与配方无关",
            EXIT_USAGE,
        );
    }
    let mut loaded = match load_graph(parsed, &path, err) {
        Ok(l) => l,
        Err(e) => return fail(err, &e, load_exit(&e)),
    };
    let request: Option<Option<String>> = if let Some(file) = parsed.one("request") {
        let text = match std::fs::read_to_string(file) {
            Ok(t) => t,
            Err(e) => return fail(err, &format!("读取 {file} 失败: {e}"), EXIT_USAGE),
        };
        match serde_json::from_str::<Value>(&text) {
            Ok(v) if v.is_object() => Some(Some(v.to_string())),
            _ => {
                return fail(
                    err,
                    &format!("--request {file} 必须是 JSON 对象"),
                    EXIT_USAGE,
                );
            }
        }
    } else if loaded.doc.contract_upgrade.is_some() {
        Some(None)
    } else {
        None
    };
    let core = match core() {
        Ok(c) => c,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    let graph_migrated = request.is_some();
    if let Some(request) = request {
        let migrated = match core.migrate(&loaded.json, request.as_deref()) {
            Ok(doc) => doc,
            Err(e) => {
                let Ok(diags) = serde_json::from_str::<Vec<Value>>(&e) else {
                    return fail(err, &e, EXIT_FAILED);
                };
                json_line(
                    out,
                    &json!({"diagnostics":diags,"migrations":[],"written":null}),
                );
                return fail(err, "图级迁移失败，未写入文件", EXIT_FAILED);
            }
        };
        let doc: GraphDoc = match serde_json::from_str(&migrated) {
            Ok(d) => d,
            Err(e) => {
                return fail(
                    err,
                    &format!("core 迁移后的图不是合法的 GraphDoc: {e}"),
                    EXIT_FAILED,
                );
            }
        };
        if let Err(e) = doc.validate_structure() {
            return fail(err, &e.to_string(), EXIT_FAILED);
        }
        loaded.json = match serde_json::to_string(&doc) {
            Ok(json) => json,
            Err(e) => return fail(err, &e.to_string(), EXIT_FAILED),
        };
        loaded.doc = doc;
    }
    let diags = match diagnostics_of(&core, &loaded) {
        Ok(d) => d,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    if diags.iter().any(|d| d["severity"] == "error") {
        json_line(
            out,
            &json!({"diagnostics":diags,"migrations":[],"written":null}),
        );
        return fail(err, "图迁移未通过原生校验，未写入文件", EXIT_FAILED);
    }
    let migrations: Vec<Value> = diags
        .into_iter()
        .filter(|d| d["kind"] == "migration")
        .collect();

    let mut written = Value::Null;
    if parsed.has("write") && (graph_migrated || !migrations.is_empty()) {
        // 与前端 applyMigrations 同一套语义：params 是完整对象而不是补丁（ADR-0008），
        // edits 里的连线改动一并写回（ADR-0025）
        for m in &migrations {
            if !loaded.doc.apply_migration(m) {
                return fail(err, "迁移动作与当前图不匹配，未写入文件", EXIT_FAILED);
            }
        }
        let mut text = match serde_json::to_string_pretty(&loaded.doc) {
            Ok(t) => t,
            Err(e) => return fail(err, &e.to_string(), EXIT_FAILED),
        };
        text.push('\n');
        if let Err(e) = patch::write_atomic(&loaded.path, &text) {
            return fail(
                err,
                &format!("写入 {} 失败: {e}", loaded.path.display()),
                EXIT_FAILED,
            );
        }
        written = json!(loaded.path.to_string_lossy());
    }

    json_line(
        out,
        &json!({ "migrations": migrations, "written": written, "graphMigrated": graph_migrated }),
    );
    if graph_migrated {
        line(err, "已执行图级迁移请求");
    }
    line(err, &format!("{} 个节点需要迁移", migrations.len()));
    for m in &migrations {
        for note in m["notes"].as_array().into_iter().flatten() {
            if let Some(note) = note.as_str() {
                line(
                    err,
                    &format!("  {}：{note}", m["nodeId"].as_str().unwrap_or("?")),
                );
            }
        }
    }
    EXIT_OK
}

fn cmd_manifest(parsed: &Parsed, out: &Sink, err: &Sink) -> i32 {
    let core = match core() {
        Ok(c) => c,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    if parsed.has("check") {
        let problems = match core.manifest_problems() {
            Ok(p) => p,
            Err(e) => return fail(err, &e.to_string(), EXIT_FAILED),
        };
        json_line(out, &json!({ "problems": problems }));
        if problems.is_empty() {
            line(err, "算子描述自检干净");
            return EXIT_OK;
        }
        for p in &problems {
            line(err, &format!("  - {p}"));
        }
        return EXIT_INVALID;
    }
    match core.manifest_json() {
        // core 那份是缩进过的，压成一行才对得上「stdout 是 JSON Lines」
        Ok(raw) => match serde_json::from_str::<Value>(&raw) {
            Ok(v) => {
                json_line(out, &v);
                EXIT_OK
            }
            Err(e) => fail(
                err,
                &format!("core 返回的 manifest 不是合法 JSON: {e}"),
                EXIT_FAILED,
            ),
        },
        Err(e) => fail(err, &e.to_string(), EXIT_FAILED),
    }
}

/// `lyflow run` 的进度行（与 eval 的同一行机制，eval::Progress）：几个节点算完了、正在算哪几个、已过多久。
/// 一次运行里各节点耗时差得太远，不报剩余时间。事件在 core 的线程上来，所以包在 Mutex 里。
struct RunProgress {
    line: eval::Progress,
    started: std::time::Instant,
    planned: usize,
    finished: usize,
    running: Vec<String>,
}

impl RunProgress {
    fn new(err: &Sink) -> Self {
        Self {
            line: eval::Progress::new(err, 0),
            started: std::time::Instant::now(),
            planned: 0,
            finished: 0,
            running: Vec::new(),
        }
    }

    fn event(&mut self, e: &Value) {
        match e["kind"].as_str() {
            Some("run_started") => {
                self.planned = e["plan"].as_array().map_or(0, Vec::len);
            }
            Some("node_state") => {
                let Some(id) = e["nodeId"].as_str() else {
                    return;
                };
                match e["state"].as_str() {
                    Some("running") => {
                        if !self.running.iter().any(|r| r == id) {
                            self.running.push(id.to_string());
                        }
                    }
                    Some("done" | "skipped" | "error" | "cancelled") => {
                        self.running.retain(|r| r != id);
                        self.finished += 1;
                    }
                    _ => return,
                }
                self.line.show(&self.text());
            }
            _ => {}
        }
    }

    fn text(&self) -> String {
        let mut s = format!("[{}/{}] 节点", self.finished, self.planned);
        if !self.running.is_empty() {
            s.push_str(&format!(" · 正在算 {}", self.running.join("、")));
        }
        s.push_str(&format!(
            " · 已过 {:.1} 秒",
            self.started.elapsed().as_secs_f64()
        ));
        s
    }
}

mod delivery;
pub(crate) mod snapshot;

/// `run --events`：stdout 上写哪些执行事件。
#[derive(Clone, Copy, PartialEq, Eq)]
enum EventFilter {
    All,
    Errors,
    None,
}

/// `--events errors` 留下的事件：出错的节点、error 级日志和收尾的 run_finished。
/// 因上游失败没跑的节点是 cancelled，不写 —— 根因在出错的那个节点上。
fn is_error_event(e: &Value) -> bool {
    match e["kind"].as_str() {
        Some("node_state") => e["state"] == "error",
        Some("log") => e["level"] == "error",
        Some("run_finished") => true,
        _ => false,
    }
}

fn cmd_run(parsed: &Parsed, out: &Sink, err: &Sink) -> i32 {
    let Some(path) = parsed.positional.first().cloned() else {
        line(err, "用法：lyflow run <graph>");
        return EXIT_USAGE;
    };
    let (parallel, preview_points) =
        match parallel_of(parsed).and_then(|p| Ok((p, uint_opt(parsed, "preview-points", 0)?))) {
            Ok(v) => v,
            Err(e) => return fail(err, &e, EXIT_USAGE),
        };
    let core = match core() {
        Ok(c) => c,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    if let Err(e) = crate::disk_cache::enable(parsed, &core, err) {
        return fail(err, &e, EXIT_USAGE);
    }
    let loaded = match load_graph(parsed, &path, err) {
        Ok(l) => l,
        Err(e) => return fail(err, &e, load_exit(&e)),
    };
    let inputs = match load_inputs(&core, parsed) {
        Ok(i) => i,
        Err(e) => return fail(err, &e, EXIT_USAGE),
    };
    let diagnostics = input_diagnostics(&core, &loaded, &inputs);
    match diagnostics {
        Ok(remaining) => {
            if has_errors(&remaining) {
                for d in &remaining {
                    json_line(out, d);
                }
                line(err, "校验失败，没有执行：");
                explain_diagnostics(err, &remaining);
                return EXIT_INVALID;
            }
        }
        Err(e) => return fail(err, &e, EXIT_FAILED),
    }
    let capture = match snapshot::Capture::prepare(parsed, &core, &loaded) {
        Ok(c) => c,
        Err(e) => return fail(err, &e, EXIT_USAGE),
    };
    let events = match parsed.one("events").unwrap_or("all") {
        "all" => EventFilter::All,
        "errors" => EventFilter::Errors,
        "none" => EventFilter::None,
        other => {
            return fail(
                err,
                &format!("--events 只认 all|errors|none，收到 {other}"),
                EXIT_USAGE,
            );
        }
    };
    let targets: Vec<String> = parsed.many("to").to_vec();
    let progress = progress_line().then(|| Arc::new(Mutex::new(RunProgress::new(err))));
    let filtered = (events == EventFilter::Errors).then(|| Arc::clone(out));
    let hook = (progress.is_some() || filtered.is_some()).then(|| {
        let progress = progress.clone();
        Arc::new(move |e: &Value| {
            if let Some(p) = &progress {
                if let Ok(mut p) = p.lock() {
                    p.event(e);
                }
            }
            if let Some(out) = &filtered {
                if is_error_event(e) {
                    json_line(out, e);
                }
            }
        }) as EventHook
    });

    let result = execute_with_profiles(
        &core,
        RunRequest {
            graph_json: &loaded.json,
            base_dir: &loaded.base_dir,
            targets: &targets,
            parallel,
            preview_points,
            preview: parsed.has("preview"),
            no_cache: parsed.has("no-cache"),
            stream: (events == EventFilter::All).then(|| Arc::clone(out)),
            params_json: None,
            inputs: &inputs.clouds,
            group: None,
            on_event: hook,
        },
        &inputs.profiles,
    );
    if let Some(p) = &progress {
        if let Ok(mut p) = p.lock() {
            p.line.clear();
        }
    }
    let result = match result {
        Ok(r) => r,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    if let Some(capture) = capture {
        match capture.save(&core, &loaded, &result) {
            Ok(manifest) => json_line(
                out,
                &json!({"kind":"run_snapshot", "runId":result.run_id(), "snapshotId":manifest["snapshotId"]}),
            ),
            Err(e) => return fail(err, &e, EXIT_FAILED),
        }
    }
    // --outputs：图级命名输出（ADR-0017）。必须在 RunResult 还活着时取 ——
    // 它一 drop 就 lyflow_run_free，结果仓的索引跟着没了。
    if parsed.has("outputs") {
        match core.run_outputs(result.run_id()) {
            Ok(raw) => match serde_json::from_str::<Value>(&raw) {
                Ok(v) => json_line(out, &v),
                Err(e) => return fail(err, &format!("图输出不是合法 JSON: {e}"), EXIT_FAILED),
            },
            Err(e) => return fail(err, &e.to_string(), EXIT_FAILED),
        }
    }
    // --summary：JSON Lines 末尾多一行（ADR-0022）。放在 --outputs 之后，
    // 「最后一行就是这一轮的结论」对读脚本最省事。
    if parsed.has("summary") {
        match result.summary() {
            Some(s) => {
                let mut wrapped = s.clone();
                if let Some(obj) = wrapped.as_object_mut() {
                    obj.insert("kind".to_string(), json!("run_summary"));
                }
                json_line(out, &wrapped);
            }
            None => {
                return fail(
                    err,
                    "core 的 run_finished 事件缺少 run summary",
                    EXIT_FAILED,
                );
            }
        }
    }
    line(
        err,
        &format!(
            "run {} in {:.0} ms{}",
            result.status,
            result.duration_ms(),
            result
                .summary()
                .and_then(|s| s["status"].as_str())
                .map(|s| format!("（summary {s}）"))
                .unwrap_or_default()
        ),
    );
    if result.status != "ok" {
        for l in result.failure_lines() {
            line(err, &l);
        }
    }
    result.exit_code()
}

/// `lyflow import --kind <kind> <file> [-o out.json]`。导入器由算子包注册（ADR-0017）。
fn cmd_import(parsed: &Parsed, out: &Sink, err: &Sink) -> i32 {
    let Some(path) = parsed.positional.first().cloned() else {
        line(
            err,
            "用法：lyflow import --kind <kind> <file> [-o <out.lyflow.json>]",
        );
        return EXIT_USAGE;
    };
    let Some(kind) = parsed.one("kind") else {
        line(
            err,
            "缺 --kind。可用的 kind 见 `lyflow manifest` 的 importers 段",
        );
        return EXIT_USAGE;
    };
    // --fine 是「同一种格式的细粒度那一版」：导入器把它注册成 `<kind>:fine`（m8-plan L12）。
    let fine_kind;
    let kind = if parsed.has("fine") && !kind.ends_with(":fine") {
        fine_kind = format!("{kind}:fine");
        fine_kind.as_str()
    } else {
        kind
    };
    let core = match core() {
        Ok(c) => c,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    let file = PathBuf::from(&path);
    let text = match std::fs::read_to_string(&file) {
        Ok(t) => t,
        Err(e) => return fail(err, &format!("读取 {path} 失败: {e}"), EXIT_INVALID),
    };
    // baseDir 默认是被导入文件所在目录：导入器写出来的相对路径据它解析
    let base_dir = match parsed.one("base-dir") {
        Some(d) => d.to_string(),
        None => file
            .parent()
            .map(|d| d.to_string_lossy().into_owned())
            .unwrap_or_default(),
    };

    let graph_json = match core.import(kind, &text, &base_dir) {
        Ok(g) => g,
        Err(diags) => {
            line(err, "导入失败：");
            if let Ok(items) = serde_json::from_str::<Vec<Value>>(&diags) {
                for d in &items {
                    json_line(out, d);
                }
                // 原因写在 stderr 上（--kind 写错、文件格式不对）：以前只在 stdout 的 JSON 行里
                explain_diagnostics(err, &items);
            } else {
                line(err, &diags);
            }
            return EXIT_INVALID;
        }
    };

    // 导入器产出的图必须自己就是合法的 GraphDoc：坏图不该落盘
    let doc: GraphDoc = match serde_json::from_str(&graph_json) {
        Ok(d) => d,
        Err(e) => {
            return fail(
                err,
                &format!("导入器产出的不是合法 GraphDoc: {e}"),
                EXIT_FAILED,
            );
        }
    };
    if let Err(e) = doc.validate_structure() {
        return fail(err, &e.to_string(), EXIT_FAILED);
    }

    let pretty = match serde_json::to_string_pretty(&doc) {
        Ok(t) => t,
        Err(e) => return fail(err, &e.to_string(), EXIT_FAILED),
    };
    match parsed.one("output") {
        Some(target) => {
            let dest = PathBuf::from(target);
            if let Some(dir) = dest.parent() {
                if !dir.as_os_str().is_empty() {
                    let _ = std::fs::create_dir_all(dir);
                }
            }
            if let Err(e) = std::fs::write(&dest, pretty + "\n") {
                return fail(err, &format!("写 {target} 失败: {e}"), EXIT_FAILED);
            }
            line(
                err,
                &format!(
                    "{target}  ({} 节点, {} 连线)",
                    doc.nodes.len(),
                    doc.edges.len()
                ),
            );
        }
        None => line(out, &pretty),
    }
    EXIT_OK
}

fn cmd_dump(parsed: &Parsed, out: &Sink, err: &Sink) -> i32 {
    if parsed.positional.len() < 3 {
        line(
            err,
            "用法：lyflow dump <graph> <nodeId>:<port> <out.pcd|out.lyim|out.lypr>",
        );
        return EXIT_USAGE;
    }
    let path = parsed.positional[0].clone();
    let Some((node_id, port)) = parsed.positional[1].split_once(':') else {
        line(err, "目标的写法是 nodeId:port");
        return EXIT_USAGE;
    };
    let target_file = parsed.positional[2].clone();
    // 写错的格式（--format asci）以前一路传到写盘那里，落进「其余一律 binary」悄悄写成二进制
    const FORMATS: &[&str] = &["binary", "ascii", "binary_compressed", "profile"];
    let format = parsed.one("format").unwrap_or("binary").to_string();
    if !FORMATS.contains(&format.as_str()) {
        return fail(
            err,
            &format!("--format 只认 {}，收到 {format}", FORMATS.join(" / ")),
            EXIT_USAGE,
        );
    }
    let core = match core() {
        Ok(c) => c,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    let loaded = match load_graph(parsed, &path, err) {
        Ok(l) => l,
        Err(e) => return fail(err, &e, load_exit(&e)),
    };
    let targets = vec![node_id.to_string()];
    let inputs = match load_inputs(&core, parsed) {
        Ok(inputs) => inputs,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    let result = match execute_with_profiles(
        &core,
        RunRequest {
            graph_json: &loaded.json,
            base_dir: &loaded.base_dir,
            targets: &targets,
            parallel: 0,
            preview_points: 0,
            preview: false,
            no_cache: parsed.has("no-cache"),
            stream: Some(Arc::clone(out)),
            params_json: None,
            inputs: &inputs.clouds,
            group: None,
            on_event: None,
        },
        &inputs.profiles,
    ) {
        Ok(r) => r,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    if result.status != "ok" {
        line(err, &format!("运行 {}，没有可写的结果", result.status));
        // 为什么没成（目标节点不存在、上游出错……）同 run 一样写在 stderr 上：原来只在 stdout 的 JSON 行里
        for l in result.failure_lines() {
            line(err, &l);
        }
        return result.exit_code();
    }
    // dump 的目标路径按当前工作目录解析，不跟着图文件走 —— 命令行里的路径就该是命令行的
    let run_id = result
        .events
        .first()
        .and_then(|e| e["runId"].as_str())
        .unwrap_or_default()
        .to_string();
    // 端口写错：说这个节点有哪些输出（以前只有 core 那句「结果仓里没有 g.nope」）
    if let Some(ports) = result.output_ports(node_id) {
        if !ports.iter().any(|p| p == port) {
            let have = if ports.is_empty() {
                "没有输出".to_string()
            } else {
                format!("它的输出：{}", ports.join("、"))
            };
            return fail(
                err,
                &format!("节点 {node_id} 没有输出端口 {port}（{have}）"),
                EXIT_USAGE,
            );
        }
    }
    let saved = if format == "profile" {
        core.output_profile(&run_id, node_id, port, 0, 0)
            .map_err(|e| e.to_string())
            .and_then(|view| crate::profile_wire::encode_profile(&view))
            .and_then(|bytes| std::fs::write(&target_file, bytes).map_err(|e| e.to_string()))
    } else {
        core.output_save(&run_id, node_id, port, &target_file, &format)
            .map_err(|e| e.to_string())
    };
    if let Err(e) = saved {
        return fail(err, &e, EXIT_FAILED);
    }
    let count = result.metric(node_id, port, "elementCount").unwrap_or(0.0);
    json_line(
        out,
        &json!({
            "kind": "dump_written",
            "nodeId": node_id,
            "port": port,
            "path": target_file,
            "elementCount": count,
        }),
    );
    line(err, &format!("写出 {count} 个元素 -> {target_file}"));
    EXIT_OK
}

/// `nodeId.param=start:end:steps`。steps=1 时只取 start。
pub(crate) struct SweepAxis {
    pub node: String,
    pub param: String,
    pub values: Vec<f64>,
    /// vecNf 参数的分量数。0 = 标量。扫 leafSize 时一个数广播到三个分量。
    pub components: usize,
}

pub(crate) fn parse_axis(spec: &str) -> Result<SweepAxis, String> {
    let (left, range) = spec
        .split_once('=')
        .ok_or_else(|| format!("--param 的写法是 nodeId.param=start:end:steps，收到 {spec}"))?;
    let (node, param) = left
        .rsplit_once('.')
        .ok_or_else(|| format!("--param 的写法是 nodeId.param=start:end:steps，收到 {spec}"))?;
    let parts: Vec<&str> = range.split(':').collect();
    if parts.len() != 3 {
        return Err(format!("范围的写法是 start:end:steps，收到 {range}"));
    }
    let start: f64 = parts[0]
        .parse()
        .map_err(|_| format!("start 不是数字: {}", parts[0]))?;
    let end: f64 = parts[1]
        .parse()
        .map_err(|_| format!("end 不是数字: {}", parts[1]))?;
    let steps: usize = parts[2]
        .parse()
        .map_err(|_| format!("steps 不是整数: {}", parts[2]))?;
    if steps == 0 {
        return Err("steps 至少是 1".to_string());
    }
    let mut values = Vec::with_capacity(steps);
    for i in 0..steps {
        values.push(if steps == 1 {
            start
        } else {
            start + (end - start) * (i as f64) / ((steps - 1) as f64)
        });
    }
    Ok(SweepAxis {
        node: node.to_string(),
        param: param.to_string(),
        values,
        components: 0,
    })
}

/// 这个参数当前是几个分量。先看图里写了什么，再看 manifest 的默认值，
/// 最后看子图定义 —— 三处都问不到就当标量。
pub(crate) fn component_count(
    doc: &GraphDoc,
    defaults: &BTreeMap<String, BTreeMap<String, Value>>,
    node_id: &str,
    param: &str,
) -> usize {
    let Some(node) = doc.nodes.iter().find(|n| n.id == node_id) else {
        return 0;
    };
    if let Some(Value::Array(a)) = node.params.get(param) {
        return a.len();
    }
    if let Some(Value::Array(a)) = defaults.get(&node.op).and_then(|d| d.get(param)) {
        return a.len();
    }
    if let Some(id) = node.op.strip_prefix("sub:") {
        let declared = doc.subgraphs.get(id).and_then(|def| {
            def.get("params")?
                .as_array()?
                .iter()
                .find(|p| p["name"] == param)
                .map(|p| p["default"].clone())
        });
        if let Some(Value::Array(a)) = declared {
            return a.len();
        }
    }
    0
}

fn cmd_sweep(parsed: &Parsed, out: &Sink, err: &Sink) -> i32 {
    let Some(path) = parsed.positional.first().cloned() else {
        line(err, "用法：lyflow sweep <graph> --param ... --metric ...");
        return EXIT_USAGE;
    };
    if axis_param_specs(parsed).is_empty() {
        line(err, "至少给一个 --param nodeId.param=start:end:steps");
        return EXIT_USAGE;
    }
    let Some(metric_spec) = parsed.one("metric").map(str::to_string) else {
        line(err, "缺 --metric nodeId:port.field");
        return EXIT_USAGE;
    };
    let metric = match eval::parse_metric(&metric_spec) {
        Ok(m) => m,
        Err(e) => return fail(err, &e, EXIT_USAGE),
    };
    let jobs = match jobs_of(parsed) {
        Ok(n) => n,
        Err(e) => return fail(err, &e, EXIT_USAGE),
    };

    let core = match core() {
        Ok(c) => c,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    if let Err(e) = crate::disk_cache::enable(parsed, &core, err) {
        return fail(err, &e, EXIT_USAGE);
    }
    let loaded = match load_graph(parsed, &path, err) {
        Ok(l) => l,
        Err(e) => return fail(err, &e, load_exit(&e)),
    };
    let defaults = match defaults_by_op(&core) {
        Ok(d) => d,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    let param_sets = match eval::axis_param_sets(&loaded.doc, &defaults, &axis_param_specs(parsed))
    {
        Ok(v) => v,
        Err(e) => return fail(err, &e, EXIT_USAGE),
    };

    let metrics = [metric];
    let samples = [eval::Sample::whole_graph()];
    let engine = eval::Engine {
        capture: Some(parsed),
        started: None,
        core: &core,
        base: &loaded,
        pinned: &[],
        metrics: &metrics,
        emits: &[],
        param_sets: &param_sets,
        samples: &samples,
        parallel: 0,
        no_cache: false,
        // sweep 的每一行只报一个标量，summary 在这里是纯体积
        summary: false,
        jobs,
    };

    let mut csv_rows: Vec<String> = Vec::new();
    // 没成的那几行留着，收尾时按原因归成一行写到 stderr（同 eval / perturb）
    let mut failed_rows: Vec<eval::Row> = Vec::new();
    let keys: Vec<String> = param_sets
        .first()
        .map(|ps| ps.display.keys().cloned().collect())
        .unwrap_or_default();
    let mut progress = eval::Progress::new(err, param_sets.len());
    let result = {
        let mut on_row = |row: &eval::Row| {
            let combo = param_sets[row.param_set].display.clone();
            let value = row.metrics.first().copied().flatten();
            progress.row(&eval::progress_text(row, None, true));
            json_line(
                out,
                &json!({
                    "kind": "sweep_row",
                    "snapshotId": row.snapshot_id,
                    "index": row.param_set,
                    "params": Value::Object(combo.clone()),
                    "metric": metric_spec,
                    "value": value,
                    "status": row.status,
                    "durationMs": row.duration_ms,
                    "skipped": row.skipped,
                }),
            );
            let mut cells: Vec<String> = keys
                .iter()
                .map(|k| combo.get(k).map(|v| v.to_string()).unwrap_or_default())
                .collect();
            cells.push(value.map(|v| v.to_string()).unwrap_or_default());
            csv_rows.push(cells.join(","));
            if row.status != "ok" {
                failed_rows.push(row.clone());
            }
        };
        engine.run(&mut on_row)
    };
    progress.clear();
    let worst = match result {
        Ok(c) => c,
        Err(eval::EngineError::Failed(e)) => return fail(err, &e, EXIT_FAILED),
        Err(eval::EngineError::Usage(message, available)) => {
            line(err, &message);
            for p in available.iter().take(200) {
                line(err, &format!("  {p}"));
            }
            return EXIT_USAGE;
        }
    };

    if let Some(csv_path) = parsed.one("csv") {
        let mut text = String::new();
        for k in &keys {
            text.push_str(k);
            text.push(',');
        }
        text.push_str(&metric_spec);
        text.push('\n');
        for row in &csv_rows {
            text.push_str(row);
            text.push('\n');
        }
        if let Err(e) = std::fs::write(csv_path, text) {
            return fail(err, &format!("写入 {csv_path} 失败: {e}"), EXIT_FAILED);
        }
        line(err, &format!("表格写到 {csv_path}"));
    }
    line(err, &format!("扫了 {} 组", param_sets.len()));
    // 以前只有这一句：参数名写错（每组都 validation_failed、退出 1）时终端上看不出为什么
    if let Some(digest) = eval::failure_digest(&failed_rows) {
        line(err, &digest);
    }
    worst
}

// ---------------------------------------------------------------------- diff

/// 合并默认值之后的参数。稀疏存储让「没写」和「写了个等于默认的值」在文件里长得不一样。
fn effective_params(
    defaults: &BTreeMap<String, Value>,
    node: &crate::graph::Node,
) -> BTreeMap<String, Value> {
    let mut out = defaults.clone();
    for (k, v) in &node.params {
        if out.contains_key(k) {
            out.insert(k.clone(), v.clone());
        }
    }
    out
}

pub(crate) fn defaults_by_op(
    core: &Arc<Core>,
) -> Result<BTreeMap<String, BTreeMap<String, Value>>, String> {
    let raw = core.manifest_json().map_err(|e| e.to_string())?;
    let manifest: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    let mut out = BTreeMap::new();
    for op in manifest["operators"]
        .as_array()
        .cloned()
        .unwrap_or_default()
    {
        let Some(id) = op["id"].as_str() else {
            continue;
        };
        let mut defaults = BTreeMap::new();
        for p in op["params"].as_array().cloned().unwrap_or_default() {
            if let Some(name) = p["name"].as_str() {
                defaults.insert(name.to_string(), p["default"].clone());
            }
        }
        out.insert(id.to_string(), defaults);
    }
    Ok(out)
}

fn edge_key(e: &crate::graph::Edge) -> String {
    format!(
        "{}.{} -> {}.{}",
        e.from.node, e.from.port, e.to.node, e.to.port
    )
}

fn cmd_diff(parsed: &Parsed, out: &Sink, err: &Sink) -> i32 {
    if parsed.positional.len() < 2 {
        line(err, "用法：lyflow diff <a> <b> [--json]");
        return EXIT_USAGE;
    }
    let core = match core() {
        Ok(c) => c,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    let defaults = match defaults_by_op(&core) {
        Ok(d) => d,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    let empty = Parsed {
        positional: Vec::new(),
        values: BTreeMap::new(),
        flags: HashSet::new(),
    };
    let a = match load_graph(&empty, &parsed.positional[0], err) {
        Ok(l) => l,
        Err(e) => return fail(err, &e, EXIT_INVALID),
    };
    let b = match load_graph(&empty, &parsed.positional[1], err) {
        Ok(l) => l,
        Err(e) => return fail(err, &e, EXIT_INVALID),
    };

    let diff = diff_docs(&defaults, &a.doc, &b.doc);
    if parsed.has("json") {
        json_line(out, &diff);
        return EXIT_OK;
    }
    if diff["empty"] == true {
        line(err, "两份图在语义上完全一样（ui 不算）");
        return EXIT_OK;
    }
    render_diff(out, &diff);
    EXIT_OK
}

/// 两份图的结构差异。`patch --dry-run` 用的是同一份实现 —— 「差异长什么样」只该有一处定义。
pub(crate) fn diff_docs(
    defaults: &BTreeMap<String, BTreeMap<String, Value>>,
    a: &GraphDoc,
    b: &GraphDoc,
) -> Value {
    let mut added = Vec::new();
    let mut removed = Vec::new();
    let mut changed = Vec::new();
    let no_defaults = BTreeMap::new();

    for node in &b.nodes {
        match a.nodes.iter().find(|n| n.id == node.id) {
            None => added.push(json!({ "id": node.id, "op": node.op })),
            Some(old) => {
                let mut fields = serde_json::Map::new();
                if old.op != node.op {
                    fields.insert("op".into(), json!({ "from": old.op, "to": node.op }));
                }
                if old.bypass != node.bypass {
                    fields.insert(
                        "bypass".into(),
                        json!({ "from": old.bypass, "to": node.bypass }),
                    );
                }
                let d = defaults.get(&node.op).unwrap_or(&no_defaults);
                let pa = effective_params(d, old);
                let pb = effective_params(d, node);
                let mut params = serde_json::Map::new();
                for (k, v) in &pb {
                    let before = pa.get(k);
                    if before != Some(v) {
                        params.insert(k.clone(), json!({ "from": before, "to": v }));
                    }
                }
                if !params.is_empty() {
                    fields.insert("params".into(), Value::Object(params));
                }
                if !fields.is_empty() {
                    fields.insert("id".into(), json!(node.id));
                    changed.push(Value::Object(fields));
                }
            }
        }
    }
    for node in &a.nodes {
        if !b.nodes.iter().any(|n| n.id == node.id) {
            removed.push(json!({ "id": node.id, "op": node.op }));
        }
    }

    let keys_a: HashSet<String> = a.edges.iter().map(edge_key).collect();
    let keys_b: HashSet<String> = b.edges.iter().map(edge_key).collect();
    let mut edges_added: Vec<String> = keys_b.difference(&keys_a).cloned().collect();
    let mut edges_removed: Vec<String> = keys_a.difference(&keys_b).cloned().collect();
    edges_added.sort();
    edges_removed.sort();

    let mut subgraphs = Vec::new();
    for (id, def) in &b.subgraphs {
        match a.subgraphs.get(id) {
            None => subgraphs.push(json!({ "id": id, "change": "added" })),
            Some(old) if old != def => subgraphs.push(json!({ "id": id, "change": "modified" })),
            _ => {}
        }
    }
    for id in a.subgraphs.keys() {
        if !b.subgraphs.contains_key(id) {
            subgraphs.push(json!({ "id": id, "change": "removed" }));
        }
    }

    // 顶层图参数：名字对名字比整份声明（default 与 binds 都算语义）。
    let mut graph_params = Vec::new();
    for (name, decl) in &b.params {
        match a.params.get(name) {
            None => graph_params.push(json!({ "name": name, "change": "added" })),
            Some(old) if old != decl => graph_params.push(json!({
                "name": name,
                "change": "modified",
                "from": old.get("default"),
                "to": decl.get("default"),
            })),
            _ => {}
        }
    }
    for name in a.params.keys() {
        if !b.params.contains_key(name) {
            graph_params.push(json!({ "name": name, "change": "removed" }));
        }
    }

    let empty_diff = added.is_empty()
        && removed.is_empty()
        && changed.is_empty()
        && edges_added.is_empty()
        && edges_removed.is_empty()
        && subgraphs.is_empty()
        && graph_params.is_empty();

    json!({
        "nodesAdded": added,
        "nodesRemoved": removed,
        "nodesChanged": changed,
        "edgesAdded": edges_added,
        "edgesRemoved": edges_removed,
        "subgraphs": subgraphs,
        "graphParams": graph_params,
        "empty": empty_diff,
    })
}

/// 人读的那一份。`diff` 与 `patch --dry-run` 的 stdout 逐字相同。
pub(crate) fn render_diff(out: &Sink, diff: &Value) {
    let list = |key: &str| diff[key].as_array().cloned().unwrap_or_default();
    let added = list("nodesAdded");
    let removed = list("nodesRemoved");
    let changed = list("nodesChanged");
    let edges_added = list("edgesAdded");
    let edges_removed = list("edgesRemoved");
    let subgraphs = list("subgraphs");
    for n in &added {
        line(out, &format!("+ 节点 {} ({})", n["id"], n["op"]));
    }
    for n in &removed {
        line(out, &format!("- 节点 {} ({})", n["id"], n["op"]));
    }
    for n in &changed {
        line(out, &format!("~ 节点 {}", n["id"]));
        if let Some(params) = n["params"].as_object() {
            for (k, v) in params {
                line(out, &format!("    {k}: {} -> {}", v["from"], v["to"]));
            }
        }
        if n["op"].is_object() {
            line(
                out,
                &format!("    op: {} -> {}", n["op"]["from"], n["op"]["to"]),
            );
        }
        if n["bypass"].is_object() {
            line(
                out,
                &format!(
                    "    bypass: {} -> {}",
                    n["bypass"]["from"], n["bypass"]["to"]
                ),
            );
        }
    }
    for e in &edges_added {
        line(out, &format!("+ 边 {}", e.as_str().unwrap_or_default()));
    }
    for e in &edges_removed {
        line(out, &format!("- 边 {}", e.as_str().unwrap_or_default()));
    }
    for s in &subgraphs {
        line(out, &format!("~ 子图 {} {}", s["id"], s["change"]));
    }
    for p in &list("graphParams") {
        if p["change"] == "modified" {
            line(
                out,
                &format!("~ 顶层参数 {}: {} -> {}", p["name"], p["from"], p["to"]),
            );
        } else {
            line(out, &format!("~ 顶层参数 {} {}", p["name"], p["change"]));
        }
    }
}

// ---------------------------------------------------------------------- 入口

pub(crate) fn fail(err: &Sink, message: &str, code: i32) -> i32 {
    line(err, message);
    code
}

const VALUE_OPTS: &[&str] = &[
    "recording",
    "count",
    "interval-ms",
    "frame",
    "calibration-version",
    "timestamp-ns",
    "max-bytes",
    "max-total-bytes",
    "from-sequence",
    "to-sequence",
    "from-timestamp-ns",
    "to-timestamp-ns",
    "graph",
    "endpoint",
    "topic",
    "timeout-ms",
    "log-kind",
    "log-format",
    "log-archive",
    "pose-format",
    "length-unit",
    "angle-unit",
    "selection",
    "conflict",
    "config",
    "snapshot-max-total-bytes",
    "snapshot-root",
    "snapshot-dir",
    "capture-policy",
    "events",
    "capture-output",
    "capture-max-bytes",
    "resume-rows",
    "max-runs",
    "to",
    "set",
    "base-dir",
    "parallel",
    "jobs",
    "preview-points",
    "param",
    "metric",
    "emit",
    "csv",
    "format",
    "kind",
    "output",
    "samples",
    "samples-glob",
    "bind",
    "params",
    "holdout",
    "group-by",
    "after",
    "region",
    "axis",
    "expect",
    "tolerance",
    "samples-dir",
    "bind-pair",
    "pattern",
    "cache-dir",
    "sample-subdir",
    "sort-by",
    "split-half",
    "samples-jsonl-out",
    "remove-node",
    "add-node",
    "rewire",
    "connect",
    "node",
    "only",
    "input",
    "request",
    "recipe",
];
const BOOL_OPTS: &[&str] = &[
    "recompute",
    "paced",
    "progress-json",
    "no-cache",
    "preview",
    "write",
    "check",
    "json",
    "help",
    "outputs",
    "dry-run",
    "summary",
    "no-summary",
    "fine",
    "list-metrics",
    "stale",
];

/// `lyflow <子命令> --help` 只给这个子命令在 USAGE 里的那一段（到下一个子命令、或不缩进的说明为止），外加退出码那一行。
/// 以前 --help 被当成普通开关，落进各子命令「少了 graph」的那一句短用法，还按写法错退出 4。
fn usage_of(command: &str) -> Option<String> {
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

pub fn run_cli(args: &[String], out: &Sink, err: &Sink) -> i32 {
    let Some(command) = args.first().cloned() else {
        line(err, USAGE);
        return EXIT_USAGE;
    };
    if command == "--help" || command == "-h" || command == "help" {
        line(err, USAGE);
        return EXIT_OK;
    }
    if command == "--version" {
        line(out, &json!({ "core": core_ffi::version() }).to_string());
        return EXIT_OK;
    }
    let parsed = match parse_args(&args[1..], VALUE_OPTS, BOOL_OPTS) {
        Ok(p) => p,
        Err(e) => {
            line(err, &e);
            line(err, USAGE);
            return EXIT_USAGE;
        }
    };
    if parsed.has("help") {
        match usage_of(&command) {
            Some(section) => line(err, &section),
            None => line(err, USAGE),
        }
        return EXIT_OK;
    }
    match command.as_str() {
        "record" | "replay" | "publish" | "log" => delivery::command(&command, &parsed, out, err),
        "run" => cmd_run(&parsed, out, err),
        "validate" => cmd_validate(&parsed, out, err),
        "plan" => cmd_plan(&parsed, out, err),
        "params" => cmd_params(&parsed, out, err),
        "migrate" => cmd_migrate(&parsed, out, err),
        "manifest" => cmd_manifest(&parsed, out, err),
        "python" => cmd_python(&parsed, out, err),
        "samples" => match eval::collect_samples(&parsed, err) {
            Ok(samples) => {
                for s in eval::samples_jsonl(&samples).lines() {
                    line(out, s);
                }
                EXIT_OK
            }
            Err(e) => {
                line(err, &e);
                EXIT_USAGE
            }
        },
        "info" => {
            match core().and_then(|c| {
                Ok((
                    c.manifest_json().map_err(|e| e.to_string())?,
                    crate::disk_cache::build_identity(&c).ok(),
                ))
            }) {
                Ok((manifest, build_identity)) => {
                    let m: Value = serde_json::from_str(&manifest).unwrap_or(Value::Null);
                    json_line(
                        out,
                        &json!({ "kind": "core_info", "version": core_ffi::version(),
                        "buildIdentity": build_identity, "corePath": core_ffi::dll_file(),
                        "operatorCount": m["operators"].as_array().map_or(0, Vec::len),
                        "generatedBy": m["generatedBy"], "libraryDirs": library_dirs() }),
                    );
                    EXIT_OK
                }
                Err(e) => {
                    line(err, &e);
                    EXIT_FAILED
                }
            }
        }
        "import" => cmd_import(&parsed, out, err),
        "dump" => cmd_dump(&parsed, out, err),
        "sweep" => cmd_sweep(&parsed, out, err),
        "eval" => eval::cmd_eval(&parsed, out, err),
        "perturb" => perturb::cmd_perturb(&parsed, out, err),
        "diff" => cmd_diff(&parsed, out, err),
        "patch" => patch::cmd_patch(&parsed, out, err),
        "recipes" => recipe::cmd_recipes(&parsed, out, err),
        "recipe-rules" => recipe::cmd_recipe_rules(&parsed, out, err),
        "cache" => crate::disk_cache::cmd_cache(&parsed, out, err),
        other => {
            line(err, &format!("不认识的子命令 {other}"));
            line(err, USAGE);
            EXIT_USAGE
        }
    }
}

/// 库算子目录。CLI 与 app 用同一份列表，否则会出现「界面里能跑、CI 里报缺算子」。
/// 顺序与 app 一致：app data 下的 library/，再加 LYFLOW_LIBRARY_DIRS（分号分隔）。
pub fn library_dirs() -> Vec<String> {
    use crate::library_settings as ls;
    // 设置界面加的目录存在 app 的 app data 里（library-dirs.json），CLI 读同一个文件
    let Some(base) = std::env::var_os("APPDATA").map(PathBuf::from) else {
        return ls::env_dirs();
    };
    let app_data = base.join("com.lyflow.app");
    let default = app_data.join("library").to_string_lossy().into_owned();
    ls::compose(&default, &ls::read_extra(&app_data), &ls::env_dirs())
}

/// 进程启动时装一次库算子。目录不存在时什么都不做。
pub fn load_library(dirs: &[String]) -> Vec<String> {
    let Ok(core) = core_ffi::core() else {
        return Vec::new();
    };
    let existing: Vec<String> = dirs
        .iter()
        .filter(|d| Path::new(d).is_dir())
        .cloned()
        .collect();
    if existing.is_empty() {
        return Vec::new();
    }
    core.set_library_dirs(&existing).unwrap_or_default()
}

fn cmd_python(parsed: &Parsed, out: &Sink, err: &Sink) -> i32 {
    let action = parsed
        .positional
        .first()
        .map(String::as_str)
        .unwrap_or("settings");
    if parsed.positional.len() > 1 || !matches!(action, "settings" | "configure" | "refresh") {
        line(
            err,
            "用法: lyflow python settings|refresh，或 python configure --config <json>",
        );
        return EXIT_USAGE;
    }
    let result = (|| -> Result<Value, String> {
        let core = core()?;
        let config = if action == "configure" {
            let file = parsed
                .one("config")
                .ok_or("configure 需要 --config <json>")?;
            if !Path::new(file).is_file() {
                return Err(format!("Python 配置文件不存在: {file}"));
            }
            crate::python_settings::write(crate::python_settings::read_from(Path::new(file))?)?
        } else {
            crate::python_settings::read()?
        };
        if action == "settings" {
            let status = crate::python_settings::status()?;
            return Ok(
                json!({"supported": true, "editable": true, "config": config, "status": status}),
            );
        }
        let status = crate::python_settings::apply(&config)?;
        let manifest: Value =
            serde_json::from_str(&core.manifest_json().map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
        Ok(json!({"status": status, "manifest": manifest}))
    })();
    match result {
        Ok(value) => {
            json_line(out, &value);
            EXIT_OK
        }
        Err(error) => {
            line(err, &error);
            EXIT_FAILED
        }
    }
}

/// stderr 是终端、stdout 不是（`lyflow eval … > rows.jsonl`）：这时 eval / sweep / perturb 才在 stderr 上
/// 画一行进度（eval::Progress）。只有真正的 `lyflow` 进程（main）会打开：run_cli 的测试、MCP 的管道里
/// 永远是关的；stdout 也在终端上时 JSON 行本身就在滚，再插一行进度只会把两者搅在一起。
static PROGRESS_LINE: AtomicBool = AtomicBool::new(false);

pub(crate) fn progress_line() -> bool {
    PROGRESS_LINE.load(Ordering::Relaxed)
}

pub fn main() -> i32 {
    use std::io::IsTerminal;
    let args: Vec<String> = std::env::args().skip(1).collect();
    PROGRESS_LINE.store(
        std::io::stderr().is_terminal() && !std::io::stdout().is_terminal(),
        Ordering::Relaxed,
    );
    let out = sink_of(std::io::stdout());
    let err = sink_of(std::io::stderr());
    for problem in load_library(&library_dirs()) {
        line(&err, &format!("库算子: {problem}"));
    }
    let needs_catalog = args.first().is_some_and(|arg| {
        matches!(
            arg.as_str(),
            "run"
                | "validate"
                | "plan"
                | "params"
                | "manifest"
                | "info"
                | "import"
                | "dump"
                | "sweep"
                | "eval"
                | "perturb"
                | "patch"
                | "recipes"
                | "diff"
                | "migrate"
        )
    }) && !args
        .iter()
        .any(|arg| matches!(arg.as_str(), "--help" | "-h"));
    if needs_catalog {
        match crate::python_settings::read().and_then(|config| {
            if config.executable.is_empty() {
                return Ok(());
            }
            let status = crate::python_settings::apply(&config)?;
            if let Some(problems) = status["problems"].as_array() {
                for problem in problems {
                    line(&err, &format!("Python 节点: {problem}"));
                }
            }
            Ok(())
        }) {
            Ok(()) => {}
            Err(error) => line(&err, &format!("Python 节点: {error}")),
        }
    }
    run_cli(&args, &out, &err)
}

/// 进程内跑一遍 `run_cli`、把 stdout / stderr 收进字符串。cli 与 patch 的测试共用这一份。
#[cfg(test)]
pub(crate) mod test_support {
    use super::*;

    #[derive(Clone)]
    struct SharedBuf(Arc<Mutex<Vec<u8>>>);

    impl Write for SharedBuf {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    pub(crate) struct Ran {
        pub(crate) code: i32,
        pub(crate) out: String,
        pub(crate) err: String,
    }

    impl Ran {
        /// stdout 是 JSON Lines：一行一个对象。
        pub(crate) fn lines(&self) -> Vec<Value> {
            self.out
                .lines()
                .filter(|l| !l.trim().is_empty())
                .map(|l| serde_json::from_str(l).unwrap_or_else(|e| panic!("不是 JSON: {l} ({e})")))
                .collect()
        }
        pub(crate) fn first(&self) -> Value {
            self.lines().into_iter().next().expect("stdout 是空的")
        }
        /// `patch --json` 的 patch_result 那一行。
        pub(crate) fn result(&self) -> Value {
            self.lines()
                .into_iter()
                .find(|v| v["kind"] == "patch_result")
                .unwrap_or_else(|| panic!("stdout 里没有 patch_result：{}\n{}", self.out, self.err))
        }
    }

    pub(crate) fn cli(args: &[&str]) -> Ran {
        let owned: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
        cli_owned(&owned)
    }

    pub(crate) fn cli_owned(owned: &[String]) -> Ran {
        let obuf = Arc::new(Mutex::new(Vec::new()));
        let ebuf = Arc::new(Mutex::new(Vec::new()));
        let out = sink_of(SharedBuf(Arc::clone(&obuf)));
        let err = sink_of(SharedBuf(Arc::clone(&ebuf)));
        let code = run_cli(owned, &out, &err);
        let out_text = String::from_utf8_lossy(&obuf.lock().unwrap()).into_owned();
        let err_text = String::from_utf8_lossy(&ebuf.lock().unwrap()).into_owned();
        Ran {
            code,
            out: out_text,
            err: err_text,
        }
    }
}

#[cfg(test)]
mod tests;
