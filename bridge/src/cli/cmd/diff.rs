use crate::cli::*;

// ---------------------------------------------------------------------- diff

/// 合并默认值之后的参数。稀疏存储让「没写」和「写了个等于默认的值」在文件里长得不一样。
/// 子图实例的默认值在图自己的子图声明里，不在 manifest 里。
fn effective_params(
    defaults: &BTreeMap<String, BTreeMap<String, Value>>,
    doc: &GraphDoc,
    op: &str,
    node: &crate::graph::Node,
) -> BTreeMap<String, Value> {
    let mut out = match op.strip_prefix("sub:") {
        Some(id) => doc
            .subgraphs
            .get(id)
            .map(|def| default_params(&def["params"]))
            .unwrap_or_default(),
        None => defaults.get(op).cloned().unwrap_or_default(),
    };
    out.extend(node.params.clone());
    out
}

/// 参数声明数组 → 名字对默认值。manifest 的算子与图里的子图用同一种写法。
fn default_params(decls: &Value) -> BTreeMap<String, Value> {
    decls
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| Some((p["name"].as_str()?.to_string(), p["default"].clone())))
        .collect()
}

pub(crate) fn defaults_by_op(
    core: &Arc<Core>,
) -> Result<BTreeMap<String, BTreeMap<String, Value>>, String> {
    let raw = core.manifest_json().map_err(|e| e.to_string())?;
    let manifest: Value = core_ffi::parse_core_json(&raw, " manifest ")?;
    let mut out = BTreeMap::new();
    for op in manifest["operators"]
        .as_array()
        .cloned()
        .unwrap_or_default()
    {
        let Some(id) = op["id"].as_str() else {
            continue;
        };
        out.insert(id.to_string(), default_params(&op["params"]));
    }
    Ok(out)
}

fn edge_key(e: &crate::graph::Edge) -> String {
    format!(
        "{}.{} -> {}.{}",
        e.from.node, e.from.port, e.to.node, e.to.port
    )
}

pub(crate) fn cmd_diff(parsed: &Parsed, out: &Sink, err: &Sink) -> i32 {
    if parsed.positional.len() < 2 {
        line(err, "用法：lyflow diff <a> <b> [--json]");
        return EXIT_USAGE;
    }
    let core = match core_ffi::core() {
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
                let pa = effective_params(defaults, a, &node.op, old);
                let pb = effective_params(defaults, b, &node.op, node);
                let mut params = serde_json::Map::new();
                for k in pa.keys().chain(pb.keys()) {
                    let (before, after) = (pa.get(k), pb.get(k));
                    if before != after {
                        params.insert(k.clone(), json!({ "from": before, "to": after }));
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

    // 图输出是宿主按名字取值的入口，换了指向就是换了结果；label 只是显示名。
    let target = |o: &crate::graph::GraphOutput| json!({ "node": o.node, "port": o.port });
    let mut outputs = Vec::new();
    for (name, output) in &b.outputs {
        match a.outputs.get(name) {
            None => outputs.push(json!({ "name": name, "change": "added" })),
            Some(old) if target(old) != target(output) => outputs.push(json!({
                "name": name,
                "change": "modified",
                "from": target(old),
                "to": target(output),
            })),
            _ => {}
        }
    }
    for name in a.outputs.keys() {
        if !b.outputs.contains_key(name) {
            outputs.push(json!({ "name": name, "change": "removed" }));
        }
    }

    let empty_diff = added.is_empty()
        && removed.is_empty()
        && changed.is_empty()
        && edges_added.is_empty()
        && edges_removed.is_empty()
        && subgraphs.is_empty()
        && graph_params.is_empty()
        && outputs.is_empty();

    json!({
        "nodesAdded": added,
        "nodesRemoved": removed,
        "nodesChanged": changed,
        "edgesAdded": edges_added,
        "edgesRemoved": edges_removed,
        "subgraphs": subgraphs,
        "graphParams": graph_params,
        "outputs": outputs,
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
    let target = |v: &Value| {
        let of = |key: &str| v[key].as_str().unwrap_or_default();
        format!("{}:{}", of("node"), of("port"))
    };
    for o in &list("outputs") {
        if o["change"] == "modified" {
            let (from, to) = (target(&o["from"]), target(&o["to"]));
            line(out, &format!("~ 图输出 {}: {from} -> {to}", o["name"]));
        } else {
            line(out, &format!("~ 图输出 {} {}", o["name"], o["change"]));
        }
    }
}
