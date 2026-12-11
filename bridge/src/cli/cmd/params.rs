use crate::cli::*;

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

/// core 参数视图里的一个参数，摊成 `{ node, op, param, value, source, graphParam?, unit?, min?, max? }`。
pub(crate) fn param_row(node_id: &str, op: &str, p: &Value) -> Value {
    let mut row = serde_json::Map::new();
    row.insert("node".into(), json!(node_id));
    row.insert("op".into(), json!(op));
    row.insert("param".into(), p["param"].clone());
    row.insert("value".into(), p["value"].clone());
    row.insert("source".into(), p["source"].clone());
    for key in ["graphParam", "unit", "min", "max"] {
        if !p[key].is_null() {
            row.insert(key.into(), p[key].clone());
        }
    }
    Value::Object(row)
}

/// `lyflow params <graph>` —— 每节点每参数的生效值与来源。
///
/// 稀疏存储是对的（GraphDoc 只存改过的键），但「这组 `--set` 之后到底跑的是什么值」
/// 要有一条命令能问，否则每次都得拿 manifest 的默认值去和图 join 一遍。
/// **生效值一律由 core 给**（`lyflow_effective_params`）：在这里重算一遍默认值合并、
/// 类型规整与参数迁移，迟早会与执行器真正用的那份漂开，而漂开的表现是
/// 「参数明明改了，结果没变」—— 最难查的一类。
pub(crate) fn cmd_params(parsed: &Parsed, out: &Sink, err: &Sink) -> i32 {
    let Some(path) = parsed.positional.first().cloned() else {
        line(
            err,
            "用法：lyflow params <graph> [--node <id>]... [--only explicit|default|bound|graph] \
             [--set <节点>.<参数>=<json>]... [--param <名字>=<json>]... [--base-dir <dir>] [--json]",
        );
        return EXIT_USAGE;
    };
    let only = parsed.one("only").map(str::to_string);
    if let Some(o) = &only
        && !PARAM_SOURCES.contains(&o.as_str())
    {
        return fail(
            err,
            &format!("--only 只认 {}，收到 {o}", PARAM_SOURCES.join(" / ")),
            EXIT_USAGE,
        );
    }
    let core = match core_ffi::core() {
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
    let view: Value = match core_ffi::parse_core_json(&raw, "参数视图") {
        Ok(v) => v,
        Err(e) => return fail(err, &e, EXIT_FAILED),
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
            if let Some(o) = &only
                && source != o
            {
                continue;
            }
            rows.push(param_row(&node_id, &op, &p));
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
