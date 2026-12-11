use std::num::{NonZeroU32, NonZeroU64};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::time::Duration;

use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::Session;
use super::catalog::artifact_ref;
use super::graph::{Prepared, graph_input, prepare};
use super::registry::{Effect, Outcome, Tool, bad, ok, output};
use super::session::is_id;
use super::summary::{
    Projection, assessment, indices_head, project_value, summarize_cloud, tensor_head,
};
use crate::cli::snapshot::{Capture, CaptureOptions};
use crate::cli::{RunGroup, RunRequest, RunResult, diagnostics_of, execute, has_errors};
use crate::core_ffi::{self, Core};

const DEFAULT_RUN_TIMEOUT_MS: u64 = 300_000;
const DEFAULT_MAX_POINTS: u32 = 200_000;
const DEFAULT_HEAD: usize = 8;

graph_input!(ValidateInput {});

graph_input!(PlanInput {
    /// 只编译到这些节点的上游闭包
    targets: Option<Vec<String>>,
});

#[derive(Deserialize, JsonSchema, Clone, Copy, Default, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Policy {
    #[default]
    All,
    Selected,
    Failures,
    Metrics,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct OutputRef {
    node_id: String,
    port: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CaptureInput {
    /// 默认 all；metrics 不保留点云 / 图像 / Profile；selected 只存 outputs 里列的
    #[serde(default)]
    policy: Policy,
    outputs: Option<Vec<OutputRef>>,
    /// 这次快照的输出载荷总字节上限，默认 256 MiB
    max_bytes: Option<u64>,
}

#[derive(Deserialize, JsonSchema, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Detail {
    Full,
    Compact,
}

#[derive(Deserialize, JsonSchema, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Mode {
    Full,
    Preview,
}

graph_input!(RunInput {
    /// 保存当次运行的输出快照，默认 all；metrics 不保留点云 / 图像
    capture: Option<CaptureInput>,
    /// 只跑到这些节点
    targets: Option<Vec<String>>,
    /// 这些节点跳过缓存重新计算，适合核对实际耗时
    force: Option<Vec<String>>,
    /// 仅执行这些节点；上游需要已有当前参数的缓存
    isolate: Option<Vec<String>>,
    /// 默认 full；compact 裁数组并把完整 summary 存成 artifact
    detail: Option<Detail>,
    /// preview 下源算子先抽稀
    mode: Option<Mode>,
    /// 等运行结束的上限（毫秒），默认 300000；到点取消这次运行，status 为 timeout
    timeout_ms: Option<NonZeroU64>,
});

fn validate_graph(session: &Session, args: ValidateInput, _: &RunGroup) -> Outcome {
    let p = match prepare(session, &args.source()) {
        Ok(p) => p,
        Err(r) => return Ok(r),
    };
    let diagnostics = diagnostics_of(&core_ffi::core()?, &p.loaded)?;
    let valid = diagnostics.is_empty();
    Ok(ok(json!({ "diagnostics": diagnostics, "ok": valid })))
}

fn plan_graph(session: &Session, args: PlanInput, _: &RunGroup) -> Outcome {
    let p = match prepare(session, &args.source()) {
        Ok(p) => p,
        Err(r) => return Ok(r),
    };
    let targets = args.targets.unwrap_or_default();
    let raw = core_ffi::core()?
        .plan(&p.loaded.json, &p.loaded.base_dir, &targets)
        .map_err(|e| e.to_string())?;
    let plan: Value = core_ffi::parse_core_json(&raw, "计划")?;
    Ok(ok(json!({ "plan": plan })))
}

/// 没有 run summary 时（运行没交到 core 手里就结束了）从事件流里整理出的状态。
fn event_summary(events: &[Value]) -> (Vec<Value>, Vec<Value>) {
    let mut nodes: Vec<Value> = Vec::new();
    let mut diagnostics = Vec::new();
    for e in events {
        match e["kind"].as_str() {
            Some("node_state") => {
                let Some(id) = e["nodeId"].as_str() else {
                    continue;
                };
                let errors = match &e["errors"] {
                    Value::Array(list) => list.clone(),
                    _ if e["error"].is_object() => vec![e["error"].clone()],
                    _ => Vec::new(),
                };
                let node = json!({
                    "id": id,
                    "state": e["state"].as_str().unwrap_or("unknown"),
                    "outputsAvailable": e["stats"]["outputsAvailable"],
                    "durationMs": e["durationMs"],
                    "elementCount": e["stats"]["elementCount"],
                    "errors": errors,
                });
                match nodes.iter_mut().find(|n| n["id"] == id) {
                    Some(slot) => *slot = node,
                    None => nodes.push(node),
                }
            }
            Some("run_finished") if e["error"].is_object() => diagnostics.push(e["error"].clone()),
            _ => {}
        }
    }
    (nodes, diagnostics)
}

fn finished_duration(events: &[Value]) -> Value {
    events
        .iter()
        .rev()
        .find(|e| e["kind"] == "run_finished")
        .map_or(Value::Null, |e| e["durationMs"].clone())
}

fn capture_options(
    session: &Session,
    capture: Option<&CaptureInput>,
) -> Result<CaptureOptions, String> {
    let policy = capture.map_or(Policy::All, |c| c.policy);
    CaptureOptions {
        policy: match policy {
            Policy::All => "all",
            Policy::Selected => "selected",
            Policy::Failures => "failures",
            Policy::Metrics => "metrics",
        }
        .to_string(),
        selected: capture
            .and_then(|c| c.outputs.as_ref())
            .into_iter()
            .flatten()
            .map(|o| (o.node_id.clone(), o.port.clone()))
            .collect(),
        max_bytes: capture
            .and_then(|c| c.max_bytes)
            .unwrap_or(CaptureOptions::DEFAULT_MAX_BYTES),
        max_total_bytes: session.snapshot_max_total_bytes(),
    }
    .checked()
}

/// 跑完返回：timeout 时 `timed_out` 为 true。到点和客户端取消都经 `group` 取消这次运行，不留后台执行。
fn execute_within(
    core: &std::sync::Arc<Core>,
    req: RunRequest<'_>,
    group: &RunGroup,
    timeout: Duration,
) -> (Result<RunResult, String>, bool) {
    let timed_out = AtomicBool::new(false);
    let (done, wait) = mpsc::channel::<()>();
    let result = std::thread::scope(|scope| {
        let timed_out = &timed_out;
        scope.spawn(move || {
            if wait.recv_timeout(timeout) == Err(mpsc::RecvTimeoutError::Timeout) {
                timed_out.store(true, Ordering::SeqCst);
                group.cancel();
            }
        });
        let result = execute(core, req);
        drop(done);
        result
    });
    (result, timed_out.load(Ordering::SeqCst))
}

fn run_graph(session: &Session, args: RunInput, group: &RunGroup) -> Outcome {
    let p = match prepare(session, &args.source()) {
        Ok(p) => p,
        Err(r) => return Ok(r),
    };
    let core = core_ffi::core()?;
    let diagnostics = diagnostics_of(&core, &p.loaded)?;
    if has_errors(&diagnostics) {
        return Ok(ok(p.with_recipe(json!({
            "runId": null, "status": "invalid", "runStatus": "invalid", "durationMs": null,
            "outputs": {}, "nodes": {}, "decisions": {}, "contractViolations": [],
            "diagnostics": diagnostics,
        }))));
    }
    let options = capture_options(session, args.capture.as_ref())?;
    let (capture, mut snapshot_error) =
        match Capture::pending(&session.snapshots(), options, &[], &core, &p.loaded) {
            Ok(c) => (Some(c), None),
            Err(e) => (None, Some(e)),
        };
    let targets = args.targets.unwrap_or_default();
    let force = args.force.unwrap_or_default();
    let isolate = args.isolate.unwrap_or_default();
    let timeout = Duration::from_millis(
        args.timeout_ms
            .map_or(DEFAULT_RUN_TIMEOUT_MS, NonZeroU64::get),
    );
    let (result, timed_out) = execute_within(
        &core,
        RunRequest {
            graph_json: &p.loaded.json,
            base_dir: &p.loaded.base_dir,
            targets: &targets,
            force: &force,
            isolate: &isolate,
            parallel: 0,
            preview_points: 0,
            preview: args.mode == Some(Mode::Preview),
            no_cache: false,
            stream: None,
            params_json: None,
            inputs: &[],
            group: Some(group),
            on_event: None,
        },
        group,
        timeout,
    );
    let result = result?;
    let mut snapshot_id = None;
    if let Some(capture) = capture {
        match capture.save_pending(&core, &p.loaded, &result) {
            Ok(id) => snapshot_id = Some(id),
            Err(e) => snapshot_error = Some(e),
        }
    }
    let status_override = if timed_out {
        Some("timeout")
    } else if group.cancelled() {
        Some("cancelled")
    } else {
        None
    };
    let mut body = run_body(session, &core, &p, &result, status_override, args.detail)?;
    body["snapshotId"] = json!(snapshot_id);
    body["snapshotStatus"] = json!(if snapshot_id.is_some() {
        "ready"
    } else {
        "unavailable"
    });
    if let Some(e) = snapshot_error {
        body["snapshotError"] = json!(e);
    }
    session.keep_run(result);
    Ok(ok(body))
}

/// core 的 run summary 外加 runId / runStatus / diagnostics。没有 summary 时退回事件流的形状。
fn run_body(
    session: &Session,
    core: &std::sync::Arc<Core>,
    p: &Prepared,
    result: &RunResult,
    status_override: Option<&str>,
    detail: Option<Detail>,
) -> Result<Value, String> {
    let (nodes, diagnostics) = event_summary(&result.events);
    let Some(summary) = result.summary() else {
        let outputs = core
            .run_outputs(result.run_id())
            .ok()
            .and_then(|raw| serde_json::from_str::<Map<String, Value>>(&raw).ok())
            .unwrap_or_default();
        let outputs: Map<String, Value> = outputs
            .into_iter()
            .map(|(name, o)| {
                let mut item = json!({ "node": o["node"], "port": o["port"], "type": o["type"] });
                for key in ["elementCount", "value"] {
                    if !o[key].is_null() {
                        item[key] = o[key].clone();
                    }
                }
                if o["missing"] == true {
                    item["missing"] = json!(true);
                }
                (name, item)
            })
            .collect();
        return Ok(p.with_recipe(json!({
            "runId": result.run_id(),
            "status": status_override.unwrap_or(&result.status),
            "runStatus": result.status,
            "durationMs": finished_duration(&result.events),
            "outputs": outputs,
            "nodes": nodes,
            "diagnostics": diagnostics,
        })));
    };
    let assessments: Map<String, Value> = summary["outputs"]
        .as_object()
        .into_iter()
        .flatten()
        .map(|(name, o)| (name.clone(), assessment(&o["value"])))
        .collect();
    let mut body = json!({
        "runId": result.run_id(),
        // 三态来自 core；超时与取消是这一层的事
        "status": status_override.map_or_else(|| summary["status"].clone(), |s| json!(s)),
        "executionStatus": summary["status"],
        "assessments": assessments,
        // run_finished 的 ok / error / cancelled，与 status 不是一回事，两个都留着
        "runStatus": result.status,
        "durationMs": match &summary["durationMs"] {
            Value::Null => finished_duration(&result.events),
            d => d.clone(),
        },
        "outputs": summary["outputs"],
        "nodes": summary["nodes"],
        "decisions": summary["decisions"],
        "contractViolations": summary["contractViolations"],
        "diagnostics": diagnostics,
    });
    if detail == Some(Detail::Compact) {
        body["outputs"] =
            project_value(&summary["outputs"], &Projection::default())["value"].take();
        body["artifact"] = session.artifacts.put(summary)?;
    }
    Ok(p.with_recipe(body))
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct NodeRef {
    run_id: String,
    node_id: String,
}

fn get_node_outputs(session: &Session, args: NodeRef, _: &RunGroup) -> Outcome {
    if !is_id(&args.run_id) {
        return Err(format!("不是有效的 runId：{}", args.run_id));
    }
    let manifest = session.snapshots().join(&args.run_id).join("snapshot.json");
    if manifest.is_file() {
        let text = std::fs::read_to_string(&manifest)
            .map_err(|e| format!("读取 {} 失败：{e}", manifest.display()))?;
        let snapshot: Value = serde_json::from_str(&text)
            .map_err(|e| format!("{} 不是合法 JSON：{e}", manifest.display()))?;
        let outputs: Vec<&Value> = snapshot["outputs"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|o| o["nodeId"] == args.node_id.as_str())
            .collect();
        return Ok(ok(
            json!({ "snapshotId": snapshot["snapshotId"], "outputs": outputs }),
        ));
    }
    let core = core_ffi::core()?;
    let live = session.with_run(&args.run_id, || {
        core.output_info(&args.run_id, &args.node_id)
            .map_err(|e| e.to_string())
            .and_then(|raw| core_ffi::parse_core_json::<Vec<Value>>(&raw, "输出信息"))
    });
    match live {
        Some(outputs) => Ok(ok(json!({ "snapshotId": null, "outputs": outputs? }))),
        None => Err(format!(
            "没有运行 {} 的快照，进程内也只保留最近一次运行",
            args.run_id
        )),
    }
}

fn released(run_id: &str) -> String {
    format!(
        "运行 {run_id} 的结果不在进程内：只保留最近一次运行。重跑一次，或用 get_node_outputs 读它的快照"
    )
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SummarizeInput {
    run_id: String,
    node_id: String,
    port: String,
    /// 取点云时的抽稀上限，0 表示不抽稀，默认 200000
    max_points: Option<u32>,
    /// 前几个值，默认 8
    head: Option<u32>,
    /// Record/Bundle 选择字段（点分路径），data 可省略
    fields: Option<Vec<String>>,
    /// 复杂值每个数组从第几个开始
    offset: Option<u32>,
    /// 复杂值每个数组的分页大小，默认 8
    limit: Option<NonZeroU32>,
}

fn summarize_output(session: &Session, args: SummarizeInput, _: &RunGroup) -> Outcome {
    if !is_id(&args.run_id) {
        return Err(format!("不是有效的 runId：{}", args.run_id));
    }
    let core = core_ffi::core()?;
    let run_id = args.run_id.clone();
    session
        .with_run(&run_id, || summarize_live(session, &core, args))
        .unwrap_or_else(|| Err(released(&run_id)))
}

fn summarize_live(session: &Session, core: &std::sync::Arc<Core>, args: SummarizeInput) -> Outcome {
    let raw = core
        .output_info(&args.run_id, &args.node_id)
        .map_err(|e| e.to_string())?;
    let infos: Vec<Value> = core_ffi::parse_core_json(&raw, "输出信息")?;
    let Some(info) = infos.iter().find(|o| o["port"] == args.port.as_str()) else {
        let ports: Vec<&Value> = infos.iter().map(|o| &o["port"]).collect();
        return Ok(bad(
            &format!("节点 {} 上没有输出端口 {}", args.node_id, args.port),
            json!({ "ports": ports }),
        ));
    };
    let ty = info["type"].as_str().unwrap_or_default();
    let head = args.head.map_or(DEFAULT_HEAD, |h| h as usize);
    let mut body = json!({
        "runId": args.run_id, "nodeId": args.node_id, "port": args.port,
        "type": ty, "elementCount": info["elementCount"],
    });
    let value = &info["value"];
    let extra = match ty {
        "PointCloud" => {
            let max_points = args.max_points.unwrap_or(DEFAULT_MAX_POINTS);
            let view = core
                .output_cloud(&args.run_id, &args.node_id, &args.port, max_points)
                .map_err(|e| e.to_string())?;
            body["maxPoints"] = json!(max_points);
            summarize_cloud(&view, head)
        }
        "Tensor" => {
            let count = match &value["count"] {
                Value::Null => &info["elementCount"],
                c => c,
            };
            let mut out = json!({
                "kind": "tensor", "shape": value["shape"], "count": count,
                "min": value["min"], "max": value["max"], "mean": value["mean"],
            });
            if head > 0 {
                match core.output_tensor(&args.run_id, &args.node_id, &args.port, 0, head as u32) {
                    Ok(view) => merge(&mut out, tensor_head(&view)),
                    Err(e) => out["headUnavailable"] = json!(e.to_string()),
                }
            }
            out
        }
        "Indices" => {
            let mut out = json!({ "kind": "indices", "count": info["elementCount"] });
            if head > 0 {
                match core.output_indices(&args.run_id, &args.node_id, &args.port, 0, head as u32) {
                    Ok(view) => merge(&mut out, indices_head(&view)),
                    Err(e) => out["headUnavailable"] = json!(e.to_string()),
                }
            }
            out
        }
        // 像素不搬，valueJson 里已经有逐通道统计
        "Image" => json!({
            "kind": "image", "width": value["width"], "height": value["height"],
            "channels": value["channels"], "depth": value["depth"],
            "min": value["min"], "max": value["max"], "mean": value["mean"],
        }),
        _ if ty == "Record" || ty.starts_with("Bundle<") => {
            let projection = Projection {
                fields: args.fields,
                offset: args.offset.unwrap_or(0) as usize,
                limit: args
                    .limit
                    .map_or(Projection::default().limit, |n| n.get() as usize),
            };
            let mut out = json!({ "kind": "value" });
            merge(&mut out, project_value(value, &projection));
            out["assessment"] = assessment(value);
            out["artifact"] = session.artifacts.put(value)?;
            out
        }
        _ => json!({ "kind": "value", "value": value }),
    };
    merge(&mut body, extra);
    Ok(ok(body))
}

fn merge(into: &mut Value, from: Value) {
    if let (Some(into), Value::Object(from)) = (into.as_object_mut(), from) {
        into.extend(from);
    }
}

pub(crate) fn tools() -> Vec<Tool> {
    vec![
        Tool::new(
            "validate_graph",
            "校验图",
            "图合法时返回空数组，否则原样返回诊断。跑之前先校验。",
            output(
                json!({ "diagnostics": { "type": "array" }, "ok": { "type": "boolean" } }),
                &["diagnostics", "ok"],
            ),
            Effect::ReadOnly,
            validate_graph,
        ),
        Tool::new(
            "plan_graph",
            "编译计划",
            "每个节点的 cacheKey、缓存命中、层级。校验没过时返回的是诊断数组。",
            output(json!({ "plan": {} }), &[]),
            Effect::ReadOnly,
            plan_graph,
        ),
        Tool::new(
            "run_graph",
            "跑一次图",
            "在本进程里跑完整张图，返回 core 产出的 run summary（ADR-0022）。\
             先看 status：ok / degraded（有节点坏了但每一维都拿到了）/ failed。\
             再看 outputs：每一维三态 value / inactive（本来就没有）/ failed（本该有、崩了，带 from）。\
             decisions 是全图每一个 fallback 选了哪一路。\
             给了 recipe 就按那个配方跑（与 lyflow run --recipe 同一个结果），返回里多一个 recipe。\
             不要自己从 nodes 重建成败判定 —— 那正是这个工具存在的理由。\
             返回 runId 与 snapshotId；统计用 summarize_output，端口清单用 get_node_outputs。",
            output(
                json!({
                    "runId": { "type": ["string", "null"] },
                    "status": { "type": "string" },
                    "runStatus": { "type": "string" },
                    "durationMs": { "type": ["number", "null"] },
                    "outputs": {}, "nodes": {},
                    "diagnostics": { "type": "array" },
                    "snapshotId": { "type": ["string", "null"] },
                    "snapshotStatus": { "enum": ["ready", "unavailable"] },
                    "executionStatus": { "type": "string" },
                    "assessments": { "type": "object" },
                    "decisions": { "type": "object" },
                    "contractViolations": { "type": "array" },
                    "artifact": artifact_ref(),
                    "recipe": { "type": "object" },
                }),
                &["runId", "status", "runStatus", "diagnostics"],
            ),
            Effect::Writes {
                destructive: false,
                idempotent: false,
            },
            run_graph,
        ),
        Tool::new(
            "get_node_outputs",
            "看一个节点的输出端口",
            "某次运行里该节点每个输出端口的类型、元素数、字节数与非点云的值。先读这次运行的快照，\
             没有快照时读进程内保留的最近一次运行。",
            output(
                json!({
                    "snapshotId": { "type": ["string", "null"] },
                    "outputs": { "type": "array", "items": { "type": "object" } },
                }),
                &["snapshotId", "outputs"],
            ),
            Effect::ReadOnly,
            get_node_outputs,
        ),
        Tool::new(
            "summarize_output",
            "把一个输出压成统计量",
            "点云给点数、包围盒、每通道 min/max/mean 与前几个点；张量给形状、统计量与前几个值；\
             下标给个数、指向哪片云与前几个下标；图像给尺寸、通道、位深与逐通道 min/max/mean；\
             Record/Bundle 可选字段、分页并给全量分布与 artifact。只对进程内保留的最近一次运行可用。",
            output(
                json!({
                    "runId": { "type": "string" }, "nodeId": { "type": "string" },
                    "port": { "type": "string" }, "type": { "type": "string" },
                    "elementCount": { "type": ["number", "null"] }, "kind": { "type": "string" },
                    "artifact": artifact_ref(),
                }),
                &["runId", "nodeId", "port", "type", "elementCount", "kind"],
            ),
            Effect::ReadOnly,
            summarize_output,
        ),
    ]
}
