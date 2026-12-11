//! eval / perturb / list_metrics：进程内跑 `lyflow eval` / `lyflow perturb`。逐行结果写进工作目录，
//! 返回里只有统计、有界的失败清单和文件路径。

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::Session;
use super::invoke::{
    Line, classify, graph_params_argv, invoke, invoke_collect, path_of, push_opt, repeated,
    resolved, stderr_tail,
};
use super::registry::{Call, Effect, Outcome, Tool, bad, ok, output};
use super::summary::{Projection, project_value};
use crate::cli::{EXIT_OK, EXIT_USAGE, Parsed, RunGroup, Sink};

const DEFAULT_FAILURES: usize = 20;

#[derive(Deserialize, JsonSchema, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum SortBy {
    Name,
    Mtime,
}

/// 带样本集的工具共用的字段，与 CLI 的样本集选项一一对应。`flatten` 与 `deny_unknown_fields`
/// 不能一起用，所以由宏逐个展开。
macro_rules! batch_input {
    ($name:ident { $($(#[$meta:meta])* $field:ident : $ty:ty,)* }) => {
        #[derive(Deserialize, JsonSchema)]
        #[serde(deny_unknown_fields, rename_all = "camelCase")]
        struct $name {
            /// 图文件路径，相对路径从工作区根解析
            graph_path: String,
            /// 图里相对路径参数的基准目录，相对工作区根；默认是图文件所在目录
            base_dir: Option<String>,
            /// <节点>.<参数>=<json>，与 CLI --set 相同
            set: Option<Vec<String>>,
            /// 样本集 JSON Lines 的路径
            samples_path: Option<String>,
            /// 样本文件通配符，要配 bind
            samples_glob: Option<String>,
            /// <节点>.<参数>，samplesGlob / samplesDir 把每帧的那个文件绑到它上面
            bind: Option<String>,
            /// 样本根目录，下面每个直接子目录是一帧，样本 id 取帧目录名
            samples_dir: Option<String>,
            /// 双相机配对，<节点>.<参数A>,<节点>.<参数B>，配 samplesDir 与两个 pattern
            bind_pair: Option<String>,
            /// 帧目录下的文件名 glob；两个相机时用逗号隔开两个，各要恰好匹配到一个文件
            pattern: Option<String>,
            /// 文件不在帧目录下，而在它的这个子目录里
            sample_subdir: Option<String>,
            /// name（默认）先读帧目录名里的 dd-MM-yyyy-HH-mm-ss 时间戳，读不出退字典序；mtime 按目录修改时间
            sort_by: Option<SortBy>,
            /// 排序后前一半打 tags[这个键]="a"、后一半 "b"（奇数时前半多一个），配 holdout 用
            split_half: Option<String>,
            $($(#[$meta])* $field: $ty,)*
        }

        impl $name {
            /// `<子命令> <图> [--base-dir] [样本集] [--set]...`，路径都按工作区解析成绝对路径。
            fn head(&self, session: &Session, command: &str) -> Result<Vec<String>, String> {
                let mut argv = vec![command.to_string(), path_of(session, &self.graph_path)?];
                push_opt(&mut argv, "--base-dir", resolved(session, self.base_dir.as_deref())?);
                push_opt(&mut argv, "--samples", resolved(session, self.samples_path.as_deref())?);
                push_opt(&mut argv, "--samples-glob", resolved(session, self.samples_glob.as_deref())?);
                push_opt(&mut argv, "--bind", self.bind.clone());
                push_opt(&mut argv, "--samples-dir", resolved(session, self.samples_dir.as_deref())?);
                push_opt(&mut argv, "--bind-pair", self.bind_pair.clone());
                push_opt(&mut argv, "--pattern", self.pattern.clone());
                push_opt(&mut argv, "--sample-subdir", self.sample_subdir.clone());
                push_opt(
                    &mut argv,
                    "--sort-by",
                    self.sort_by.map(|s| match s {
                        SortBy::Name => "name".to_string(),
                        SortBy::Mtime => "mtime".to_string(),
                    }),
                );
                push_opt(&mut argv, "--split-half", self.split_half.clone());
                repeated(&mut argv, "--set", self.set.as_ref());
                Ok(argv)
            }
        }
    };
}

batch_input!(EvalInput {
    /// 值路径，例如 outputs.gap
    metric: Vec<String>,
    /// 显式参数组列表，例如 [{"n_fit.distThresh":0.1}]；不含「.」的键写顶层图参数
    params: Option<Vec<Map<String, Value>>>,
    /// 轴展开，<节点>.<参数>=<起>:<止>:<档数>
    param: Option<Vec<String>>,
    /// 顶层图参数取值：default ← recipe ← graphParams
    graph_params: Option<Map<String, Value>>,
    /// 配方文件路径，作用于所有样本；叠加顺序 基础 → 配方 → params 里的参数组 → param。失配 ①–③ 时退出码 4
    recipe: Option<String>,
    /// <tag>=<value>，带这个标签的样本进 holdout 组
    holdout: Option<String>,
    /// 按这个标签键分组报数
    group_by: Option<String>,
    /// 把逐行结果也写一份 CSV 到这个路径（会覆写），返回里带 csvPath
    csv: Option<String>,
    /// 默认 true：每个组压成一行 {paramSet,params,metric,group,n,ok,failCodes?,mean,std,…}；false 回原样 eval_summary
    compact: Option<bool>,
    /// 失败清单回传几条，0 表示只给 rowsPath，默认 20
    failures_limit: Option<u32>,
    /// 跳过执行缓存
    no_cache: Option<bool>,
    /// 同时跑几次（CLI --jobs，默认 1）。行的顺序与内容不变，只是更快；内存大约是 jobs 倍
    jobs: Option<u32>,
    /// 默认 false：每行 eval_row 带一份 run summary（ADR-0022）。体积是逐行的，要逐样本的三态判定时才打开
    summary: Option<bool>,
});

batch_input!(PerturbInput {
    /// <节点>:<端口>，在它后面插扰动算子
    after: String,
    /// 几何选区，{"kind":"halfspace","point":[..],"normal":[..]} 或 kind=box；point / min / max 都是米。
    /// halfspace 可加 pointFrom:{x:{path,scale,offset}} 让刀口逐帧跟着锚点；取不到锚点的样本判失败
    region: Map<String, Value>,
    /// <x|y|z>=<起>:<止>:<档数>，单位是米；要跨过 0 才抓得到 signFold
    axis: String,
    metric: Vec<String>,
    /// 期望斜率。点云是米、Measurement 是毫米，所以常写 1000
    expect: Option<f64>,
    tolerance: Option<f64>,
    /// 把逐行结果也写一份 CSV 到这个路径（会覆写），返回里带 csvPath
    csv: Option<String>,
    /// 失败清单回传几条，0 表示只给 samplesPath / rowsPath，默认 20
    failures_limit: Option<u32>,
    no_cache: Option<bool>,
    /// 同时跑几次（CLI --jobs，默认 1）。行的顺序与内容不变，只是更快；内存大约是 jobs 倍
    jobs: Option<u32>,
});

batch_input!(ListMetricsInput {
    /// 配方文件路径；图参数取「default ← 配方」
    recipe: Option<String>,
    /// 顶层图参数取值：default ← recipe ← graphParams
    graph_params: Option<Map<String, Value>>,
});

/// 一次批量运行收下的东西：逐行的写进 `rows.jsonl`，其余的行留在内存。
#[derive(Default)]
struct Collected {
    rows: u64,
    lines: Vec<Value>,
    failure_count: usize,
    failures: Vec<Value>,
    write_error: Option<String>,
}

struct Streamed {
    code: i32,
    stderr: String,
    rows_path: PathBuf,
    collected: Collected,
}

/// 逐行的失败怎么判、回传几条。
struct RowFailures {
    failed: fn(&Value) -> bool,
    limit: usize,
}

fn run_dir(session: &Session, prefix: &str) -> Result<PathBuf, String> {
    let dir = session
        .work_dir()
        .join(format!("{prefix}-{}", crate::ulid::new()));
    std::fs::create_dir_all(&dir).map_err(|e| format!("建目录 {} 失败：{e}", dir.display()))?;
    Ok(dir)
}

type Command = fn(&Parsed, &Sink, &Sink, Option<&RunGroup>) -> i32;

/// 跑一条批量命令：stdout 每行原样追加到 `dir/rows.jsonl`；每出一行 `row_kind` 报一次进度。
fn stream(
    call: &Call,
    dir: &Path,
    argv: &[String],
    row_kind: &'static str,
    failures: Option<RowFailures>,
    command: Command,
) -> Result<Streamed, String> {
    let rows_path = dir.join("rows.jsonl");
    let mut file = std::fs::File::create(&rows_path)
        .map_err(|e| format!("写入 {} 失败：{e}", rows_path.display()))?;
    let state = Arc::new(Mutex::new(Collected::default()));
    let sink = Arc::clone(&state);
    let progress = call.progress.clone();
    let on_line = move |text: &str| {
        let mut st = sink.lock().unwrap_or_else(|e| e.into_inner());
        if let Err(e) = writeln!(file, "{text}") {
            st.write_error.get_or_insert_with(|| e.to_string());
        }
        let Some(Line::Object(value)) = classify(text) else {
            return;
        };
        if value["kind"] != row_kind {
            st.lines.push(value);
            return;
        }
        st.rows += 1;
        if let Some(report) = &progress {
            let field = |key: &str| match &value[key] {
                Value::String(s) => s.clone(),
                Value::Null => String::new(),
                v => v.to_string(),
            };
            let sample = Some(field("sample")).filter(|s| !s.is_empty());
            report(
                st.rows,
                format!(
                    "第 {} 行：{} {}",
                    st.rows,
                    sample.as_deref().unwrap_or("-"),
                    field("status")
                ),
            );
        }
        if let Some(f) = &failures
            && (f.failed)(&value)
        {
            st.failure_count += 1;
            if st.failures.len() < f.limit {
                let shown = project_value(&value, &Projection::default())["value"].take();
                st.failures.push(shown);
            }
        }
    };
    let group = &*call.group;
    let invoked = invoke(argv, on_line, |p, o, e| command(p, o, e, Some(group)))?;
    let collected = std::mem::take(&mut *state.lock().unwrap_or_else(|e| e.into_inner()));
    if let Some(e) = &collected.write_error {
        return Err(format!("写入 {} 失败：{e}", rows_path.display()));
    }
    Ok(Streamed {
        code: invoked.code,
        stderr: invoked.stderr,
        rows_path,
        collected,
    })
}

fn of_kind(lines: &[Value], kind: &str) -> Vec<Value> {
    lines
        .iter()
        .filter(|l| l["kind"] == kind)
        .cloned()
        .collect()
}

/// eval_summary 的每个分组压成一行。
fn compact_summaries(summaries: &[Value]) -> Vec<Value> {
    const KEYS: &[&str] = &[
        "mean",
        "std",
        "p50",
        "p95",
        "missing",
        "min",
        "max",
        "unit",
        "units",
        "incomparableReason",
    ];
    let mut out = Vec::new();
    for s in summaries {
        for (group, g) in s["groups"].as_object().into_iter().flatten() {
            let mut row = json!({
                "paramSet": s["paramSet"], "params": s["params"], "metric": s["metric"],
                "group": group, "n": g["n"], "ok": g["ok"],
            });
            if g["failCodes"].as_object().is_some_and(|c| !c.is_empty()) {
                row["failCodes"] = g["failCodes"].clone();
            }
            for key in KEYS {
                if let Some(v) = g.get(*key) {
                    row[*key] = v.clone();
                }
            }
            out.push(row);
        }
    }
    out
}

/// 结尾共有的字段：stderrTail；退出码 4（用法错）时另给 stderr 全文，里面常有必须看全的清单。
fn finish(mut body: Value, s: &Streamed, csv: Option<String>) -> Value {
    body["stderrTail"] = json!(stderr_tail(&s.stderr));
    if s.code == EXIT_USAGE {
        body["stderr"] = json!(s.stderr);
    }
    if let Some(csv) = csv {
        body["csvPath"] = json!(csv);
    }
    body
}

fn eval(session: &Session, args: EvalInput, call: &Call) -> Outcome {
    let dir = run_dir(session, "eval")?;
    let mut argv = args.head(session, "eval")?;
    if let Some(sets) = &args.params {
        let file = dir.join("paramsets.json");
        std::fs::write(&file, Value::from(sets.clone()).to_string())
            .map_err(|e| format!("写入 {} 失败：{e}", file.display()))?;
        push_opt(
            &mut argv,
            "--params",
            Some(file.to_string_lossy().into_owned()),
        );
    }
    repeated(&mut argv, "--param", args.param.as_ref());
    repeated(&mut argv, "--metric", Some(&args.metric));
    push_opt(&mut argv, "--holdout", args.holdout.clone());
    push_opt(&mut argv, "--group-by", args.group_by.clone());
    let csv = resolved(session, args.csv.as_deref())?;
    push_opt(&mut argv, "--csv", csv.clone());
    push_opt(
        &mut argv,
        "--recipe",
        resolved(session, args.recipe.as_deref())?,
    );
    graph_params_argv(&mut argv, args.graph_params.as_ref());
    if args.no_cache == Some(true) {
        argv.push("--no-cache".into());
    }
    if args.summary == Some(true) {
        argv.push("--summary".into());
    }
    push_opt(&mut argv, "--jobs", args.jobs.map(|n| n.to_string()));

    let failures = RowFailures {
        failed: crate::eval::row_failed,
        limit: args.failures_limit.map_or(DEFAULT_FAILURES, |n| n as usize),
    };
    let s = stream(
        call,
        &dir,
        &argv,
        "eval_row",
        Some(failures),
        crate::eval::cmd_eval,
    )?;
    let compact = args.compact.unwrap_or(true);
    let summaries = of_kind(&s.collected.lines, "eval_summary");
    let c = &s.collected;
    let body = json!({
        "exitCode": s.code,
        "cancelled": call.group.cancelled(),
        "argv": argv,
        "compact": compact,
        "summaries": if compact { compact_summaries(&summaries) } else { summaries },
        "qualitySummaries": of_kind(&c.lines, "quality_summary"),
        "rowCount": c.rows,
        "rowsPath": s.rows_path,
        "failureCount": c.failure_count,
        "failures": c.failures,
        "failuresTruncated": c.failure_count > c.failures.len(),
    });
    Ok(ok(finish(body, &s, csv)))
}

fn perturb(session: &Session, args: PerturbInput, call: &Call) -> Outcome {
    let dir = run_dir(session, "perturb")?;
    let mut argv = args.head(session, "perturb")?;
    push_opt(&mut argv, "--after", Some(args.after.clone()));
    push_opt(
        &mut argv,
        "--region",
        Some(Value::Object(args.region.clone()).to_string()),
    );
    push_opt(&mut argv, "--axis", Some(args.axis.clone()));
    repeated(&mut argv, "--metric", Some(&args.metric));
    push_opt(&mut argv, "--expect", args.expect.map(|v| v.to_string()));
    push_opt(
        &mut argv,
        "--tolerance",
        args.tolerance.map(|v| v.to_string()),
    );
    let csv = resolved(session, args.csv.as_deref())?;
    push_opt(&mut argv, "--csv", csv.clone());
    if args.no_cache == Some(true) {
        argv.push("--no-cache".into());
    }
    push_opt(&mut argv, "--jobs", args.jobs.map(|n| n.to_string()));

    let s = stream(
        call,
        &dir,
        &argv,
        "perturb_row",
        None,
        crate::perturb::cmd_perturb,
    )?;
    let samples = of_kind(&s.collected.lines, "perturb_sample");
    let samples_path = dir.join("samples.jsonl");
    let text: String = samples.iter().map(|v| format!("{v}\n")).collect();
    std::fs::write(&samples_path, text)
        .map_err(|e| format!("写入 {} 失败：{e}", samples_path.display()))?;
    let failed: Vec<&Value> = samples.iter().filter(|v| v["pass"] == false).collect();
    let limit = args.failures_limit.map_or(DEFAULT_FAILURES, |n| n as usize);
    let mut body = json!({
        "exitCode": s.code,
        "argv": argv,
        "summaries": of_kind(&s.collected.lines, "perturb_summary"),
        "sampleCount": samples.len(),
        "samplesPath": samples_path,
        "rowsPath": s.rows_path,
        "failureCount": failed.len(),
        "failures": failed.iter().take(limit).collect::<Vec<_>>(),
        "failuresTruncated": failed.len() > limit,
    });
    if call.group.cancelled() {
        body["cancelled"] = json!(true);
    }
    Ok(ok(finish(body, &s, csv)))
}

fn list_metrics(session: &Session, args: ListMetricsInput, call: &Call) -> Outcome {
    let mut argv = args.head(session, "eval")?;
    push_opt(
        &mut argv,
        "--recipe",
        resolved(session, args.recipe.as_deref())?,
    );
    graph_params_argv(&mut argv, args.graph_params.as_ref());
    argv.push("--list-metrics".into());
    let group = &*call.group;
    let (invoked, lines) =
        invoke_collect(&argv, |p, o, e| crate::eval::cmd_eval(p, o, e, Some(group)))?;
    let row = lines.iter().find_map(|l| match l {
        Line::Object(v) if v["kind"] == "metric_paths" => Some(v),
        _ => None,
    });
    let Some(row) = row.filter(|_| invoked.code == EXIT_OK) else {
        // 第一次运行没成功（校验不过 / 执行失败）时 CLI 在 stderr 说了是哪种
        return Ok(bad(
            &format!("lyflow eval --list-metrics 退出码 {}", invoked.code),
            json!({ "exitCode": invoked.code, "argv": argv, "stderrTail": stderr_tail(&invoked.stderr) }),
        ));
    };
    let paths = row["paths"].as_array().cloned().unwrap_or_default();
    Ok(ok(json!({
        "exitCode": invoked.code,
        "sample": row["sample"],
        "count": paths.len(),
        "paths": paths,
    })))
}

const DESTRUCTIVE: Effect = Effect::Writes {
    destructive: true,
    idempotent: false,
};

pub(crate) fn tools() -> Vec<Tool> {
    let rows = json!({
        "rowsPath": { "type": "string" },
        "csvPath": { "type": "string" },
        "failureCount": { "type": "number" },
        "failures": { "type": "array" },
        "failuresTruncated": { "type": "boolean" },
        "stderrTail": { "type": "string" },
        "stderr": { "type": "string" },
        "exitCode": { "type": "number" },
        "argv": { "type": "array", "items": { "type": "string" } },
        "summaries": { "type": "array", "items": { "type": "object" } },
    });
    let with = |extra: Value| {
        let mut p = rows.clone();
        if let (Some(p), Value::Object(extra)) = (p.as_object_mut(), extra) {
            p.extend(extra);
        }
        p
    };
    let common = [
        "exitCode",
        "argv",
        "summaries",
        "rowsPath",
        "failureCount",
        "failures",
        "failuresTruncated",
        "stderrTail",
    ];
    let mut eval_required = common.to_vec();
    eval_required.extend(["cancelled", "compact", "rowCount", "qualitySummaries"]);
    let mut perturb_required = common.to_vec();
    perturb_required.extend(["sampleCount", "samplesPath"]);
    vec![
        Tool::new(
            "eval",
            "样本集 × 参数组 → 指标 → 统计",
            "在本进程里跑 lyflow eval。只回统计与失败清单，逐行的 eval_row 落盘给路径（rowsPath）。\
             读 summary 先看 ok/n 与 failCodes，再看 std。失败清单含执行失败与标注质量失败。\
             样本集可以给 samplesPath，也可以用 samplesDir + bindPair + pattern 让它自己配对与打 tag。\
             客户端带 progressToken 时每出一行发一条进度；取消时停下全部运行，返回 cancelled:true。",
            output(
                with(json!({
                    "cancelled": { "type": "boolean" },
                    "compact": { "type": "boolean" },
                    "qualitySummaries": { "type": "array" },
                    "rowCount": { "type": "number" },
                })),
                &eval_required,
            ),
            DESTRUCTIVE,
            eval,
        ),
        Tool::new(
            "perturb",
            "合成位移测灵敏度",
            "在本进程里跑 lyflow perturb：在某个端口后插 edit.translate_region，对位移做轴扫描，\
             报 d(指标)/d(位移)。std 小不等于测对了缝 —— 调参之前先跑这个。\
             逐样本的 perturb_sample 全量落盘在 samplesPath，诊断「哪几帧不响应」要读它。\
             扰动要插在被 camera 参数选中的那一路相机之后；camera=both 时两路各跑一次。",
            output(
                with(json!({
                    "cancelled": { "type": "boolean" },
                    "sampleCount": { "type": "number" },
                    "samplesPath": { "type": "string" },
                })),
                &perturb_required,
            ),
            DESTRUCTIVE,
            perturb,
        ),
        Tool::new(
            "list_metrics",
            "列出能写的指标路径",
            "lyflow eval --list-metrics：用第一个样本把图跑一次，列出能交给 eval / perturb 的 metric 的\
             全部标量路径（outputs.* / nodes.<节点>.* / run.durationMs）。路径只有跑过才知道，所以它会真的跑一次。\
             样本集入参与 eval 相同；不给样本集就按图本身跑。",
            output(
                json!({
                    "exitCode": { "type": "number" },
                    "sample": {},
                    "count": { "type": "number" },
                    "paths": { "type": "array", "items": { "type": "string" } },
                }),
                &["exitCode", "count", "paths"],
            ),
            Effect::ReadOnly,
            list_metrics,
        ),
    ]
}
