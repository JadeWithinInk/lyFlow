use std::path::Path;

use serde_json::{Value, json};

use super::Session;
use super::catalog::{artifact_ref, manifest};
use super::evaluations::digest;
use super::graph::{graph_input, prepare};
use super::registry::{Call, Effect, Outcome, Tool, bad, ok, output};
use crate::cli::param_row;
use crate::cli::snapshot::is_input_path;
use crate::core_ffi;

graph_input!(InspectInput {});

/// 参数的调参角色：算子描述里的 tuningRole；没写时读文件的路径参数算 input，其余（含运行自己写的路径）算 unspecified。
pub(crate) fn tuning_role(op: &str, spec: &Value) -> String {
    match spec["tuningRole"].as_str() {
        Some(role) => role.to_string(),
        None if is_input_path(op, spec) => "input".to_string(),
        None => "unspecified".to_string(),
    }
}

/// 参数行补上算子描述里的规格、调参角色、改它该走哪条路，以及单位从哪来。
fn annotate(row: Value, spec: &Value) -> Value {
    let mut out = spec.as_object().cloned().unwrap_or_default();
    if let Value::Object(row) = &row {
        out.extend(row.clone());
    }
    let role = tuning_role(row["op"].as_str().unwrap_or_default(), spec);
    let edit = match row["graphParam"].as_str() {
        Some(name) => format!("graphParams.{name}"),
        None => format!(
            "set.{}.{}",
            row["node"].as_str().unwrap_or_default(),
            row["param"].as_str().unwrap_or_default()
        ),
    };
    let unit = if spec["unitSource"].is_null() {
        let fixed = if row["unit"].is_null() {
            &spec["unit"]
        } else {
            &row["unit"]
        };
        json!({ "fixed": fixed })
    } else {
        json!({ "source": spec["unitSource"], "resolved": null, "requiresRun": true })
    };
    out.insert("role".into(), json!(role));
    out.insert("editPath".into(), json!(edit));
    out.insert("unitResolution".into(), unit);
    Value::Object(out)
}

fn inspect_graph(session: &Session, args: InspectInput, _: &Call) -> Outcome {
    let p = match prepare(session, &args.source()) {
        Ok(p) => p,
        Err(r) => return Ok(r),
    };
    let core = core_ffi::core()?;
    let raw = core
        .effective_params(&p.loaded.json, &p.loaded.base_dir)
        .map_err(|e| e.to_string())?;
    // 校验没过时 core 返回的是诊断数组（与 lyflow params 同一套区分）
    if raw.trim_start().starts_with('[') {
        let diagnostics: Value = core_ffi::parse_core_json(&raw, "诊断")?;
        return Ok(bad(
            "图当前不合法，读不出生效参数",
            json!({ "diagnostics": diagnostics }),
        ));
    }
    let view: Value = core_ffi::parse_core_json(&raw, "参数视图")?;
    let manifest = manifest()?;
    let op_of = |id: &Value| {
        manifest["operators"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|o| o["id"] == *id)
    };
    let mut params = Vec::new();
    for node in view["nodes"].as_array().into_iter().flatten() {
        let op = op_of(&node["op"]);
        for param in node["params"].as_array().into_iter().flatten() {
            let row = param_row(
                node["node"].as_str().unwrap_or_default(),
                node["op"].as_str().unwrap_or_default(),
                param,
            );
            let spec = op
                .and_then(|o| o["params"].as_array())
                .into_iter()
                .flatten()
                .find(|s| s["name"] == row["param"])
                .cloned()
                .unwrap_or(Value::Null);
            params.push(annotate(row, &spec));
        }
    }
    let base = Path::new(&p.loaded.base_dir);
    let dependencies: Vec<Value> = params
        .iter()
        .filter(|row| is_input_path(row["op"].as_str().unwrap_or_default(), row))
        .filter_map(|row| {
            let value = row["value"].as_str().filter(|v| !v.is_empty())?;
            let local = base.join(value);
            Some(json!({
                "node": row["node"], "param": row["param"], "value": value,
                "localPath": local, "localExists": local.exists(),
            }))
        })
        .collect();
    let doc = serde_json::to_value(&p.loaded.doc).map_err(|e| e.to_string())?;
    let graph_hash = digest(&doc);
    let nodes: Vec<Value> = p
        .loaded
        .doc
        .nodes
        .iter()
        .map(|n| {
            let capabilities =
                op_of(&json!(n.op)).map_or_else(|| json!({}), |o| o["capabilities"].clone());
            json!({ "id": n.id, "op": n.op, "capabilities": capabilities })
        })
        .collect();
    let artifact = session
        .artifacts
        .put(&json!({ "graph": doc, "effectiveParams": params }))?;
    Ok(ok(json!({
        "id": p.loaded.doc.id,
        "graphHash": graph_hash,
        "graphParams": p.params,
        "nodes": nodes,
        "edges": doc["edges"],
        "outputs": doc.get("outputs").cloned().unwrap_or_else(|| json!({})),
        "params": params,
        "dependencies": dependencies,
        "artifact": artifact,
        "note": "生效值来自 core，取值顺序 default ← recipe ← graphParams ← set；graphHash 按这些取值都应用之后的图算。\
                 localExists 检查的是本进程的文件系统。质量规格 acceptance 默认锁定。",
    })))
}

pub(crate) fn tool() -> Tool {
    Tool::new(
        "inspect_graph",
        "检查图与调参入口",
        "图拓扑、core 生效参数、绑定、单位、参数角色、外部文件和算子运行能力。取值由 core 给出，不自行合并默认值。",
        output(
            json!({
                "id": {}, "graphHash": { "type": "string" },
                "graphParams": { "type": "object" },
                "nodes": { "type": "array", "items": { "type": "object" } },
                "edges": { "type": "array" }, "outputs": {},
                "params": { "type": "array", "items": { "type": "object" } },
                "dependencies": { "type": "array", "items": { "type": "object" } },
                "artifact": artifact_ref(), "note": { "type": "string" },
            }),
            &[
                "graphHash",
                "graphParams",
                "nodes",
                "edges",
                "params",
                "dependencies",
                "artifact",
                "note",
            ],
        ),
        Effect::ReadOnly,
        inspect_graph,
    )
}
