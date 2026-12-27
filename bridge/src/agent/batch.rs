//! eval / perturb / list_metrics：进程内跑 `lyflow eval` / `lyflow perturb`。逐行结果写进工作目录，
//! 返回里只有统计、有界的失败清单和文件路径。

use std::io::Write;
use std::num::{NonZeroU32, NonZeroU64};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::Session;
use super::catalog::artifact_ref;
use super::evaluations::{Args, CachePolicy, Partition, Query, Request, Samples, Split, Status};
use super::invoke::{
    Line, classify, graph_params_argv, invoke, invoke_collect, of_kind, path_of, push_opt,
    repeated, resolved, row_progress, stderr_tail,
};
use super::registry::{Call, Effect, Outcome, Tool, bad, ok, output};
use super::run::CaptureInput;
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
            /// 样本集选项（与 `lyflow samples` 相同），路径都按工作区解析成绝对路径。
            fn selectors(&self, session: &Session) -> Result<Vec<String>, String> {
                let mut argv = Vec::new();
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
                Ok(argv)
            }
        }
    };
}

/// `<子命令> <图> [--base-dir] [样本集] [--set]...`，路径都按工作区解析成绝对路径。
fn head(
    session: &Session,
    command: &str,
    graph_path: &str,
    base_dir: Option<&str>,
    selectors: Vec<String>,
    set: Option<&Vec<String>>,
) -> Result<Vec<String>, String> {
    let mut argv = vec![command.to_string(), path_of(session, graph_path)?];
    push_opt(&mut argv, "--base-dir", resolved(session, base_dir)?);
    argv.extend(selectors);
    repeated(&mut argv, "--set", set);
    Ok(argv)
}

batch_input!(EvalInput {
    /// 内联样本，每个与样本集 JSONL 的一行相同（lyflow://schema/eval-sample）；与 samplesPath / samplesGlob / samplesDir 互斥
    samples: Option<Vec<Map<String, Value>>>,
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
    /// 按这个标签键分组报数；给了 split 时默认 split
    group_by: Option<String>,
    /// 按工件标签冻结 train / validation / holdout，写进每个样本的 tags.split
    split: Option<Split>,
    /// 只跑这个划分，默认 all
    partition: Option<Partition>,
    /// 把逐行结果也写一份 CSV 到这个路径（会覆写），返回里带 csvPath
    csv: Option<String>,
    /// 默认 true：每个组压成一行 {paramSet,params,metric,group,n,ok,failCodes?,mean,std,…}；false 回原样 eval_summary
    compact: Option<bool>,
    /// 失败清单回传几条，0 表示只给 rowsPath，默认 20；完整的用 get_evaluation 分页
    failures_limit: Option<u32>,
    /// cold（默认）跳过执行缓存，warm 用缓存
    cache_policy: Option<CachePolicy>,
    /// 同时跑几次（CLI --jobs，默认 1）。行的顺序与内容不变，只是更快；内存大约是 jobs 倍
    jobs: Option<NonZeroU32>,
    /// 默认 false：每行 eval_row 带一份 run summary（ADR-0022）。体积是逐行的，要逐样本的三态判定时才打开
    summary: Option<bool>,
    /// 每次运行保存输出快照的取舍，默认 all
    capture: Option<CaptureInput>,
    /// 运行次数预算，默认 样本数 × 参数组数；到了停下，status 为 budget_exhausted
    max_runs: Option<NonZeroU64>,
    /// 时长预算（毫秒），默认 600000；到点取消，status 为 timeout
    timeout_ms: Option<NonZeroU64>,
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
    write_error: Option<String>,
}

struct Streamed {
    code: i32,
    stderr: String,
    rows_path: PathBuf,
    collected: Collected,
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
            row_progress(report, st.rows, &value);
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
fn finish(mut body: Value, code: i32, stderr: &str, csv: Option<String>) -> Value {
    body["stderrTail"] = json!(stderr_tail(stderr));
    if code == EXIT_USAGE {
        body["stderr"] = json!(stderr);
    }
    if let Some(csv) = csv {
        body["csvPath"] = json!(csv);
    }
    body
}

fn eval(session: &Session, args: EvalInput, call: &Call) -> Outcome {
    let selectors = args.selectors(session)?;
    let samples = match args.samples {
        Some(_) if !selectors.is_empty() => {
            return Err("samples 与 samplesPath / samplesGlob / samplesDir 只能给一种".into());
        }
        Some(s) => Samples::Inline(s),
        None => Samples::Selectors(selectors),
    };
    let resolve = |p: Option<&str>| p.map(|p| session.resolve(p)).transpose();
    let csv = resolve(args.csv.as_deref())?;
    let group_by = args
        .group_by
        .or_else(|| args.split.as_ref().map(|_| "split".to_string()));
    let request = Request {
        graph_path: session.resolve(&args.graph_path)?,
        base_dir: resolve(args.base_dir.as_deref())?,
        set: args.set.unwrap_or_default(),
        recipe: resolve(args.recipe.as_deref())?,
        samples,
        split: args.split,
        partition: args.partition.unwrap_or_default(),
        params: args.params.unwrap_or_default(),
        axes: args.param.unwrap_or_default(),
        args: Args {
            metric: args.metric,
            holdout: args.holdout,
            group_by,
            csv: csv.clone(),
            graph_params: args.graph_params.unwrap_or_default(),
            summary: args.summary.unwrap_or(false),
            jobs: args.jobs.map(NonZeroU32::get),
            capture: args.capture,
        },
        cache_policy: args.cache_policy.unwrap_or_default(),
        max_runs: args.max_runs.map(NonZeroU64::get),
        timeout_ms: args.timeout_ms.map(NonZeroU64::get),
        vary_baseline: false,
        tuning: None,
    };
    let store = &session.evaluations;
    let id = store.prepare(request, |_, _| Ok(()))?;
    let state = store.execute(&id, &call.group, call.progress.clone())?;
    let described = store.describe(
        &id,
        &Query {
            limit: args.failures_limit.map_or(DEFAULT_FAILURES, |n| n as usize),
            failures_only: true,
            ..Query::default()
        },
    )?;
    let compact = args.compact.unwrap_or(true);
    let code = state.exit_code.unwrap_or(EXIT_USAGE);
    let stderr = state.stderr.clone().unwrap_or_default();
    let mut body = json!({
        "evaluationId": id,
        "status": state.status,
        "exitCode": code,
        "timedOut": state.status == Status::Timeout,
        "cancelled": state.status == Status::Cancelled,
        "argv": state.argv,
        "compact": compact,
        "summaries": if compact { compact_summaries(&state.summaries) } else { state.summaries },
        "qualitySummaries": state.quality_summaries,
        "rowCount": state.row_count,
        "rowsPath": store.dir(&id)?.join("rows.jsonl"),
        "failureCount": described["total"],
        "failures": described["rows"],
        "failuresTruncated": described["truncated"],
        "snapshotUnavailableCount": described["snapshotUnavailableCount"],
    });
    if let Some(e) = described.get("snapshotError") {
        body["snapshotError"] = e.clone();
    }
    if !state.integrity.is_empty() {
        body["integrity"] = json!(state.integrity);
    }
    if let Some(rows) = state.rows_artifact {
        body["rowsArtifact"] = rows;
    }
    Ok(ok(finish(
        body,
        code,
        &stderr,
        csv.map(|c| c.display().to_string()),
    )))
}

fn perturb(session: &Session, args: PerturbInput, call: &Call) -> Outcome {
    let dir = run_dir(session, "perturb")?;
    let mut argv = head(
        session,
        "perturb",
        &args.graph_path,
        args.base_dir.as_deref(),
        args.selectors(session)?,
        args.set.as_ref(),
    )?;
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
    Ok(ok(finish(body, s.code, &s.stderr, csv)))
}

fn list_metrics(session: &Session, args: ListMetricsInput, call: &Call) -> Outcome {
    let mut argv = head(
        session,
        "eval",
        &args.graph_path,
        args.base_dir.as_deref(),
        args.selectors(session)?,
        args.set.as_ref(),
    )?;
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
    eval_required.extend([
        "evaluationId",
        "status",
        "timedOut",
        "cancelled",
        "compact",
        "rowCount",
        "qualitySummaries",
        "snapshotUnavailableCount",
    ]);
    let mut perturb_required = common.to_vec();
    perturb_required.extend(["sampleCount", "samplesPath"]);
    vec![
        Tool::new(
            "eval",
            "样本集 × 参数组 → 指标 → 统计",
            "冻结图、样本、参数组、构建与依赖后在本进程里跑 lyflow eval，返回 evaluationId；\
             get_evaluation 分页读逐行结果（每行带 replay），compare_evaluations 比较两次评估。\
             只回统计与失败清单，逐行的 eval_row 落盘（rowsPath / rowsArtifact）。\
             读 summary 先看 ok/n 与 failCodes，再看 std。失败清单含执行失败与标注质量失败。\
             样本集可以内联 samples、给 samplesPath，也可以用 samplesDir + bindPair + pattern 让它自己配对与打 tag。\
             快照存不下时行照常保留指标，snapshotUnavailableCount 给出这样的行数，原因在 snapshotError。\
             评估期间冻结的输入或构建变了时 status 为 failed，integrity 列出变了的。\
             默认 cold（不用执行缓存）。客户端带 progressToken 时每出一行发一条进度；\
             取消时停下全部运行，返回 cancelled:true。",
            output(
                with(json!({
                    "evaluationId": { "type": "string" },
                    "status": { "type": "string" },
                    "timedOut": { "type": "boolean" },
                    "rowsArtifact": artifact_ref(),
                    "cancelled": { "type": "boolean" },
                    "compact": { "type": "boolean" },
                    "qualitySummaries": { "type": "array" },
                    "rowCount": { "type": "number" },
                    "snapshotUnavailableCount": { "type": "number" },
                    "snapshotError": { "type": "string" },
                    "integrity": { "type": "array", "items": { "type": "string" } },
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
             after 要选这次运行实际经过的端口，图有多路输入时插在被选中的那一路上。",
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
