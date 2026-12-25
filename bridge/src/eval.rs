use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock, mpsc};

use serde_json::{Map, Value, json};

use crate::cli::{
    EXIT_CANCELLED, EXIT_FAILED, EXIT_INVALID, EXIT_OK, EXIT_USAGE, Loaded, Parsed, RunGroup,
    RunRequest, Sink, component_count, defaults_by_op, diagnostics_of, execute, has_errors,
    json_line, line, load_graph, parse_axis, write_failed,
};
use crate::core_ffi::{Core, parse_core_json};
use crate::graph::GraphDoc;

const MAX_LISTED_PATHS: usize = 200;
mod engine;
mod metric;
mod params;
mod quality;
mod report;
mod samples;
mod stats;

use engine::row_exit;
#[cfg(feature = "mcp")]
pub(crate) use engine::snapshot_error;
pub(crate) use engine::{Engine, EngineError, Row, RowError};
pub(crate) use metric::{
    MetricKind, MetricPath, RunView, available_paths, parse_emit, parse_metric,
};
use metric::{Reach, descend, quantile};
use params::split_target;
pub(crate) use params::{ParamSet, axis_param_sets, combine_param_sets, parse_param_file};
#[cfg(feature = "mcp")]
pub(crate) use quality::{ERROR_COUNTS, MISSING_COUNTS, TOLERANCE_RATES, row_failed};
pub(crate) use report::{Progress, csv_text, failure_digest, progress_text, snapshot_digest};
#[cfg(feature = "mcp")]
pub(crate) use samples::parse_samples;
pub(crate) use samples::{Sample, collect_samples, samples_jsonl, wildcard_match_cs};
use stats::quality_groups;
pub(crate) use stats::{Grouping, parse_holdout, summarize};

/// `eval --list-metrics` 的输出：一行 `metric_paths`。第一次运行没成功时列不出路径，
/// 说清楚是哪种失败（校验不过是退出码 1，执行失败是 2），而不是给一张空表假装「这张图没有指标」。
fn list_metric_paths(engine: &Engine, samples: &[Sample], out: &Sink, err: &Sink) -> i32 {
    let (row, paths) = match engine.metric_paths() {
        Ok(v) => v,
        Err(e) => {
            line(err, &e);
            return EXIT_FAILED;
        }
    };
    if row.status != "ok" {
        let codes: Vec<&str> = row.error_codes().into_iter().collect();
        line(
            err,
            &format!(
                "第一次运行（参数组 0 × 样本 {}）没成功：{}{}，列不出路径",
                samples[row.sample].id,
                row.status,
                if codes.is_empty() {
                    String::new()
                } else {
                    format!("（{}）", codes.join(", "))
                }
            ),
        );
        return if row.status == "validation_failed" {
            EXIT_INVALID
        } else {
            EXIT_FAILED
        };
    }
    json_line(
        out,
        &json!({
            "kind": "metric_paths",
            "paramSet": row.param_set,
            "sample": samples[row.sample].id,
            "paths": paths,
        }),
    );
    line(
        err,
        &format!(
            "{} 条标量路径（参数组 0 × 样本 {} 跑出来的）",
            paths.len(),
            samples[row.sample].id
        ),
    );
    EXIT_OK
}

/// `group`：调用方的取消范围（MCP 的一次工具调用），命令行上是 None。
pub(crate) fn cmd_eval(parsed: &Parsed, out: &Sink, err: &Sink, group: Option<&RunGroup>) -> i32 {
    let Some(path) = parsed.positional.first().cloned() else {
        line(
            err,
            "用法：lyflow eval <graph> --samples <samples.jsonl> --metric <path>",
        );
        return EXIT_USAGE;
    };

    let metric_specs = parsed.many("metric");
    let emit_specs = parsed.many("emit");
    // --list-metrics 不要指标：它就是用来问「有哪些指标可写」的
    let list_only = parsed.has("list-metrics");
    if metric_specs.is_empty() && emit_specs.is_empty() && !list_only {
        line(
            err,
            "至少给一个 --metric <path> 或 --emit <path>，例如 --metric outputs.gap（不知道写什么就先 --list-metrics）",
        );
        return EXIT_USAGE;
    }
    let emits: Vec<MetricPath> = match emit_specs
        .iter()
        .map(|s| parse_emit(s))
        .collect::<Result<Vec<_>, _>>()
    {
        Ok(m) => m,
        Err(e) => {
            line(err, &e);
            return EXIT_USAGE;
        }
    };
    let metrics: Vec<MetricPath> = match metric_specs
        .iter()
        .map(|s| parse_metric(s))
        .collect::<Result<Vec<_>, _>>()
    {
        Ok(m) => m,
        Err(e) => {
            line(err, &e);
            return EXIT_USAGE;
        }
    };

    let holdout = match parsed.one("holdout").map(parse_holdout) {
        Some(Ok(h)) => Some(h),
        Some(Err(e)) => {
            line(err, &e);
            return EXIT_USAGE;
        }
        None => None,
    };
    let grouping = Grouping {
        holdout,
        group_by: parsed.one("group-by").map(str::to_string),
    };
    let (parallel, jobs) =
        match crate::cli::parallel_of(parsed).and_then(|p| Ok((p, crate::cli::jobs_of(parsed)?))) {
            Ok(v) => v,
            Err(e) => {
                line(err, &e);
                return EXIT_USAGE;
            }
        };

    let samples = match collect_samples(parsed, err) {
        Ok(s) => s,
        Err(e) => {
            line(err, &e);
            return EXIT_USAGE;
        }
    };

    let core = match crate::core_ffi::core() {
        Ok(c) => c,
        Err(e) => {
            line(err, &e);
            return EXIT_FAILED;
        }
    };
    if let Err(e) = crate::disk_cache::enable(parsed, &core, err) {
        line(err, &e);
        return EXIT_USAGE;
    }
    let loaded = match load_graph(parsed, &path, err) {
        Ok(l) => l,
        Err(e) => {
            line(err, &e);
            return crate::cli::load_exit(&e);
        }
    };
    let defaults = match defaults_by_op(&core) {
        Ok(d) => d,
        Err(e) => {
            line(err, &e);
            return EXIT_FAILED;
        }
    };

    let explicit = match parsed.one("params") {
        Some(file) => match std::fs::read_to_string(file)
            .map_err(|e| format!("读取 {file} 失败: {e}"))
            .and_then(|t| parse_param_file(&t, file))
        {
            Ok(v) => v,
            Err(e) => {
                line(err, &e);
                return EXIT_USAGE;
            }
        },
        None => Vec::new(),
    };
    // --param 里左边带「.」的才是扫描轴；不带的是顶层图参数，load_graph 已经应用过。
    let axes = match axis_param_sets(
        &loaded.doc,
        &defaults,
        &crate::cli::axis_param_specs(parsed),
    ) {
        Ok(v) => v,
        Err(e) => {
            line(err, &e);
            return EXIT_USAGE;
        }
    };
    // 参数组里写图参数的名字要是图声明过的：写错了是参数错（退出码 4），不是跑出来一排 validation_failed
    for (i, ps) in explicit.iter().enumerate() {
        if let Some((name, _)) = ps
            .graph
            .iter()
            .find(|(n, _)| !loaded.doc.params.contains_key(n))
        {
            let known: Vec<&String> = loaded.doc.params.keys().collect();
            line(
                err,
                &format!(
                    "unknown_param: --params 第 {i} 组的 {name} 不是图声明的顶层参数（有的是 {known:?}）"
                ),
            );
            return EXIT_USAGE;
        }
    }
    let param_sets = combine_param_sets(explicit, axes);
    for sample in &samples {
        if let Some(name) = sample
            .graph_params
            .keys()
            .find(|n| !loaded.doc.params.contains_key(*n))
        {
            line(
                err,
                &format!("unknown_param: 样本 {} 的 {name} 不是图参数", sample.id),
            );
            return EXIT_USAGE;
        }
        for (key, _) in &sample.set {
            if let Ok((node, param)) = split_target(key, "sample")
                && let Some(e) = crate::cli::set_conflict(&loaded.doc, &node, &param, key)
            {
                line(err, &e);
                return EXIT_USAGE;
            }
        }
    }
    for ps in &param_sets {
        for (node, param, _) in &ps.writes {
            if let Some(e) = crate::cli::set_conflict(&loaded.doc, node, param, "params") {
                line(err, &e);
                return EXIT_USAGE;
            }
        }
    }
    let pinned: Vec<String> = crate::cli::graph_param_specs(parsed)
        .into_iter()
        .cloned()
        .collect();

    let engine = Engine {
        parsed,
        out,
        progress_json: !list_only && parsed.has("progress-json"),
        core: &core,
        base: &loaded,
        pinned: &pinned,
        metrics: &metrics,
        emits: &emits,
        param_sets: &param_sets,
        samples: &samples,
        parallel,
        no_cache: parsed.has("no-cache"),
        // 默认关：gap 图一维 bundle 就 6 KB，51 帧 × 8 组
        // 参数 2.5 MB —— 一个「每行都带上」的默认值会把 eval 的输出撑成不可读。
        // `--no-summary` 留着当 no-op：老脚本照样跑得过。
        summary: parsed.has("summary"),
        jobs,
        group,
    };

    if list_only {
        return list_metric_paths(&engine, &samples, out, err);
    }

    let mut rows: Vec<Row> = match parsed.one("resume-rows") {
        Some(file) => match resume_rows(file, &param_sets, &samples, &metrics, &emits) {
            Ok(rows) => rows,
            Err(e) => {
                line(err, &e);
                return EXIT_USAGE;
            }
        },
        None => Vec::new(),
    };
    let completed: BTreeSet<(usize, usize)> =
        rows.iter().map(|r| (r.param_set, r.sample)).collect();
    let known: Vec<bool> = (0..metrics.len())
        .map(|i| rows.iter().any(|r| r.metrics[i].is_some()))
        .collect();
    let max_runs = match crate::cli::uint_opt(parsed, "max-runs", u32::MAX) {
        Ok(n) => n as usize,
        Err(e) => {
            line(err, &e);
            return EXIT_USAGE;
        }
    };
    let mut progress = Progress::new(err, param_sets.len() * samples.len());
    let result = {
        let mut on_row = |row: &Row| {
            let sample = &samples[row.sample];
            progress.row(&progress_text(row, Some(&sample.id), param_sets.len() > 1));
            let mut m = Map::new();
            for (metric, value) in metrics.iter().zip(&row.metrics) {
                m.insert(
                    metric.raw.clone(),
                    value.map(|v| json!(v)).unwrap_or(Value::Null),
                );
            }
            let mut line_json = json!({
                "kind": "eval_row",
                "snapshotId": row.snapshot_id,
                "paramSet": row.param_set,
                "params": Value::Object(param_sets[row.param_set].display.clone()),
                "sample": sample.id,
                "tags": sample.tags_json(),
                "holdout": grouping.is_holdout(sample),
                "status": row.status,
                "metrics": Value::Object(m),
                "errors": row.errors,
                "durationMs": row.duration_ms,
                "quality": row.quality,
                "split": sample.tags.get("split"),
                "graphParams": sample.graph_params,
            });
            // summary 是这一行的结论（ADR-0022）：status 三态与每个图输出的三态。
            // 默认不带，`--summary` 才有；没跑到执行期时也没有。
            if let (Some(s), Some(obj)) = (row.summary.as_ref(), line_json.as_object_mut()) {
                obj.insert("summary".to_string(), s.clone());
            }
            if let (false, Some(obj)) = (emits.is_empty(), line_json.as_object_mut()) {
                let values: Map<String, Value> = emits
                    .iter()
                    .zip(&row.values)
                    .map(|(p, v)| (p.raw.clone(), v.clone().unwrap_or(Value::Null)))
                    .collect();
                obj.insert("values".to_string(), Value::Object(values));
            }
            json_line(out, &line_json);
            // values 只为这一行的输出；统计用不到，不跟着整批常驻内存
            rows.push(Row {
                values: Vec::new(),
                errors: row.errors.clone(),
                summary: row.summary.clone(),
                quality: row.quality.clone(),
                snapshot_id: row.snapshot_id.clone(),
                metrics: row.metrics.clone(),
                skipped: row.skipped.clone(),
                status: row.status.clone(),
                ..*row
            });
        };
        engine.run_remaining(&mut on_row, &completed, known, max_runs)
    };
    progress.clear();
    let code = match result {
        Ok(c) => rows
            .iter()
            .fold(c, |worst, r| worst.max(row_exit(&r.status))),
        Err(e) => return report_engine_error(e, err),
    };

    if rows.len() < param_sets.len() * samples.len()
        && max_runs < param_sets.len() * samples.len() - completed.len()
    {
        json_line(
            out,
            &json!({"kind":"eval_budget","maxRuns":max_runs,"completed":rows.len(),"total":param_sets.len()*samples.len()}),
        );
    }
    for (pi, ps) in param_sets.iter().enumerate() {
        let of_set: Vec<Row> = rows.iter().filter(|r| r.param_set == pi).cloned().collect();
        if of_set.is_empty() {
            continue;
        }
        for (mi, metric) in metrics.iter().enumerate() {
            // Annotation metrics include execution failures in their denominators.
            let scored: Vec<Row> = of_set
                .iter()
                .cloned()
                .map(|mut r| {
                    if matches!(metric.kind, MetricKind::Quality(_)) {
                        r.status = "ok".into();
                    }
                    r
                })
                .collect();
            let groups = summarize(&samples, &grouping, mi, metric, &scored);
            let mut g = Map::new();
            for (name, stats) in &groups {
                g.insert(name.clone(), stats.to_json());
            }
            json_line(
                out,
                &json!({
                    "kind": "eval_summary",
                    "paramSet": pi,
                    "params": Value::Object(ps.display.clone()),
                    "metric": metric.raw,
                    "groups": Value::Object(g),
                }),
            );
        }
        json_line(
            out,
            &json!({"kind":"quality_summary","paramSet":pi,"groups":quality_groups(&samples,&grouping,&of_set)}),
        );
    }

    if let Some(csv_path) = parsed.one("csv") {
        let text = csv_text(&metrics, &param_sets, &samples, &grouping, &rows);
        if let Err(e) = std::fs::write(csv_path, text) {
            line(err, &format!("写入 {csv_path} 失败: {e}"));
            return EXIT_FAILED;
        }
        line(err, &format!("表格写到 {csv_path}"));
    }

    if let Some(digest) = snapshot_digest(&rows) {
        line(err, &digest);
    }
    let ok = rows.iter().filter(|r| r.status == "ok").count();
    line(
        err,
        &format!(
            "{} 组参数 × {} 个样本 = {} 次运行，{} 次 ok",
            param_sets.len(),
            samples.len(),
            rows.len(),
            ok
        ),
    );
    if let Some(digest) = failure_digest(&rows) {
        line(err, &digest);
    }
    code
}

fn resume_rows(
    file: &str,
    params: &[ParamSet],
    samples: &[Sample],
    metrics: &[MetricPath],
    emits: &[MetricPath],
) -> Result<Vec<Row>, String> {
    let text = std::fs::read_to_string(file).map_err(|e| e.to_string())?;
    let mut rows = BTreeMap::<(usize, usize), Row>::new();
    for raw in text.lines().filter(|s| !s.trim().is_empty()) {
        let v: Value = serde_json::from_str(raw).map_err(|e| format!("resume JSONL: {e}"))?;
        if v["kind"] != "eval_row" || v["status"] == "cancelled" {
            continue;
        }
        let pi = v["paramSet"].as_u64().ok_or("resume 缺 paramSet")? as usize;
        let si = samples
            .iter()
            .position(|s| v["sample"].as_str() == Some(s.id.as_str()))
            .ok_or("resume 样本不在当前冻结集")?;
        let ps = params.get(pi).ok_or("resume 参数组不存在")?;
        if v["params"] != Value::Object(ps.display.clone()) {
            return Err("resume 参数组已改变".into());
        }
        if metrics.iter().any(|m| v["metrics"].get(&m.raw).is_none()) {
            return Err("resume 指标集合已改变".into());
        }
        if emits.iter().any(|p| v["values"].get(&p.raw).is_none()) {
            return Err("resume 的 --emit 路径已改变".into());
        }
        let errors = v["errors"]
            .as_array()
            .into_iter()
            .flatten()
            .map(RowError::parse)
            .collect::<Option<Vec<_>>>()
            .ok_or("resume 行的 errors 不是 {nodeId, code, message} 对象，换用当前版本重跑")?;
        let row = Row {
            snapshot_id: v["snapshotId"].as_str().map(str::to_string),
            param_set: pi,
            sample: si,
            status: v["status"].as_str().ok_or("resume 缺 status")?.into(),
            metrics: metrics
                .iter()
                .map(|m| v["metrics"][&m.raw].as_f64())
                .collect(),
            values: Vec::new(),
            errors,
            duration_ms: v["durationMs"].as_f64().unwrap_or(0.0),
            skipped: Vec::new(),
            summary: v.get("summary").cloned(),
            quality: v.get("quality").cloned(),
        };
        if rows.insert((pi, si), row).is_some() {
            return Err("resume 中样本与参数组组合重复".into());
        }
    }
    Ok(rows.into_values().collect())
}

#[cfg(test)]
mod tests;

/// Engine 的两种失败：内部错误按执行失败退出；指标（或锚点）路径写错就列出这张图上可用的路径、按用法错误退出。
pub(crate) fn report_engine_error(e: EngineError, err: &Sink) -> i32 {
    match e {
        EngineError::Failed(e) => {
            line(err, &e);
            EXIT_FAILED
        }
        EngineError::Usage(message, available) => {
            line(err, &message);
            if available.is_empty() {
                line(err, "这张图跑完一次后没有任何标量路径可取");
            } else {
                line(err, "这张图上可用的标量路径：");
                for p in available.iter().take(MAX_LISTED_PATHS) {
                    line(err, &format!("  {p}"));
                }
                if available.len() > MAX_LISTED_PATHS {
                    line(
                        err,
                        &format!("  …还有 {} 条", available.len() - MAX_LISTED_PATHS),
                    );
                }
            }
            EXIT_USAGE
        }
    }
}
