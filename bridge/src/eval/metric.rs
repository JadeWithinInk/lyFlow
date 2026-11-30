use super::*;

const MAX_LEAF_DEPTH: usize = 6;

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum MetricKind {
    Quality(String),
    RunDuration,
    NodeDuration(String),
    NodeStat(String, String),
    NodePort {
        node: String,
        port: String,
        rest: Vec<String>,
    },
    Output {
        name: String,
        rest: Vec<String>,
    },
}

#[derive(Clone, Debug)]
pub(crate) struct MetricPath {
    pub raw: String,
    pub kind: MetricKind,
}

impl MetricPath {
    pub(super) fn needs_outputs(&self) -> bool {
        matches!(
            self.kind,
            MetricKind::Output { .. } | MetricKind::Quality(_)
        )
    }
}

fn bad_metric(spec: &str) -> String {
    format!(
        "看不懂的指标路径 {spec}。写法是 outputs.<名字>[.字段...] / nodes.<节点>.<端口>[.字段...] / \
nodes.<节点>.durationMs|elementCount|byteSize / run.durationMs"
    )
}

/// `--emit` 的路径：只认图输出与节点端口，取到的是那一处的 JSON 原样，不归约成标量。
pub(crate) fn parse_emit(spec: &str) -> Result<MetricPath, String> {
    let kind = path_metric(spec).map_err(|_| bad_emit(spec))?;
    match kind {
        MetricKind::Output { .. } | MetricKind::NodePort { .. } => Ok(MetricPath {
            raw: spec.to_string(),
            kind,
        }),
        _ => Err(bad_emit(spec)),
    }
}

fn bad_emit(spec: &str) -> String {
    format!(
        "看不懂的 --emit 路径 {spec}。写法是 outputs.<名字>[.字段...] / nodes.<节点>.<端口>[.字段...]"
    )
}

pub(crate) fn parse_metric(spec: &str) -> Result<MetricPath, String> {
    let kind = if spec.contains(':') {
        legacy_metric(spec)?
    } else {
        path_metric(spec)?
    };
    Ok(MetricPath {
        raw: spec.to_string(),
        kind,
    })
}

fn legacy_metric(spec: &str) -> Result<MetricKind, String> {
    let (target, field) = spec.rsplit_once('.').ok_or_else(|| bad_metric(spec))?;
    let (node, port) = target.split_once(':').ok_or_else(|| bad_metric(spec))?;
    if node.is_empty() || port.is_empty() {
        return Err(bad_metric(spec));
    }
    match field {
        "durationMs" => Ok(MetricKind::NodeDuration(node.to_string())),
        "byteSize" => Ok(MetricKind::NodeStat(
            node.to_string(),
            "byteSize".to_string(),
        )),
        "elementCount" => Ok(MetricKind::NodePort {
            node: node.to_string(),
            port: port.to_string(),
            rest: vec!["elementCount".to_string()],
        }),
        other => Err(format!(
            "--metric 的旧写法 nodeId:port.field 只认 elementCount / byteSize / durationMs，收到 {other}"
        )),
    }
}

fn path_metric(spec: &str) -> Result<MetricKind, String> {
    let segs: Vec<&str> = spec.split('.').collect();
    if segs.len() < 2 || segs.iter().any(|s| s.is_empty()) {
        return Err(bad_metric(spec));
    }
    let owned = |s: &[&str]| s.iter().map(|x| (*x).to_string()).collect::<Vec<String>>();
    match segs[0] {
        "quality" if segs.len() == 2 && quality::METRICS.contains(&segs[1]) => {
            Ok(MetricKind::Quality(segs[1].to_string()))
        }
        "run" => {
            if segs.len() == 2 && segs[1] == "durationMs" {
                Ok(MetricKind::RunDuration)
            } else {
                Err(format!("run 下面只有 durationMs，收到 {spec}"))
            }
        }
        "nodes" => {
            if segs.len() < 3 {
                return Err(bad_metric(spec));
            }
            let node = segs[1].to_string();
            let rest = &segs[2..];
            if rest.len() == 1 {
                match rest[0] {
                    "durationMs" => return Ok(MetricKind::NodeDuration(node)),
                    "elementCount" | "byteSize" => {
                        return Ok(MetricKind::NodeStat(node, rest[0].to_string()));
                    }
                    _ => {}
                }
            }
            Ok(MetricKind::NodePort {
                node,
                port: rest[0].to_string(),
                rest: owned(&rest[1..]),
            })
        }
        "outputs" => Ok(MetricKind::Output {
            name: segs[1].to_string(),
            rest: owned(&segs[2..]),
        }),
        _ => Err(bad_metric(spec)),
    }
}

pub(crate) struct RunView<'a> {
    pub events: &'a [Value],
    pub outputs: Option<&'a Value>,
}

pub(super) fn descend<'a>(start: &'a Value, rest: &[String]) -> Option<&'a Value> {
    let mut cur = start;
    for key in rest {
        // 数组按数字段取下标：Point2D 的 `p.0`、Plane 的 `normal.2`（pointFrom 拿它们当锚点）
        if let Some(items) = cur.as_array() {
            cur = items.get(key.parse::<usize>().ok()?)?;
            continue;
        }
        let obj = cur.as_object()?;
        cur = match obj.get(key) {
            Some(v) => v,
            None => obj.get("data").and_then(|d| d.get(key)).or_else(|| {
                obj.get("fields")?
                    .as_array()?
                    .iter()
                    .find(|f| f["name"] == key.as_str())?
                    .get("value")
            })?,
        };
    }
    Some(cur)
}

fn scalar_of(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        Value::Object(o) => match o.get("value") {
            Some(Value::Number(n)) => n.as_f64(),
            Some(Value::Bool(b)) => Some(if *b { 1.0 } else { 0.0 }),
            _ => None,
        },
        _ => None,
    }
}

pub(super) fn quantile(values: &[f64], p: f64) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(f64::total_cmp);
    let index = (sorted.len() - 1) as f64 * p;
    let lo = index.floor() as usize;
    Some(sorted[lo] + (sorted[index.ceil() as usize] - sorted[lo]) * index.fract())
}

fn numeric_at(v: &Value, rest: &[String]) -> Option<f64> {
    if let Some((last, path)) = rest.split_last()
        && let Some(array) = descend(v, path).and_then(Value::as_array)
    {
        let values: Vec<f64> = array
            .iter()
            .filter_map(scalar_of)
            .filter(|v| v.is_finite())
            .collect();
        let n = values.len();
        let mean = || values.iter().sum::<f64>() / n as f64;
        return match last.as_str() {
            "count" => Some(array.len() as f64),
            "valid" => Some(n as f64),
            "missing" => Some((array.len() - n) as f64),
            "mean" if n > 0 => Some(mean()),
            "min" => values.iter().copied().reduce(f64::min),
            "max" => values.iter().copied().reduce(f64::max),
            "p50" => quantile(&values, 0.5),
            "p95" => quantile(&values, 0.95),
            "std" if n > 1 => Some(
                (values.iter().map(|v| (v - mean()).powi(2)).sum::<f64>() / (n - 1) as f64).sqrt(),
            ),
            _ => scalar_of(descend(v, rest)?),
        };
    }
    scalar_of(descend(v, rest)?)
}

impl<'a> RunView<'a> {
    pub(super) fn node_states(&self, node: &str) -> impl Iterator<Item = &'a Value> + use<'a> {
        let node = node.to_string();
        self.events
            .iter()
            .rev()
            .filter(move |e| e["kind"] == "node_state" && e["nodeId"] == node.as_str())
    }

    /// 能 `--emit` 的根：每个图输出 `outputs.<名字>`、每个跑过的节点端口 `nodes.<节点>.<端口>`。
    pub(super) fn emit_roots(&self) -> Vec<String> {
        let mut out = BTreeSet::new();
        if let Some(outputs) = self.outputs.and_then(Value::as_object) {
            out.extend(outputs.keys().map(|k| format!("outputs.{k}")));
        }
        for e in self.events {
            if e["kind"] != "node_state" {
                continue;
            }
            let (Some(node), Some(ports)) =
                (e["nodeId"].as_str(), e["stats"]["outputs"].as_array())
            else {
                continue;
            };
            for port in ports.iter().filter_map(|p| p["port"].as_str()) {
                out.insert(format!("nodes.{node}.{port}"));
            }
        }
        out.into_iter().collect()
    }

    /// `--emit`：路径处的 JSON 原样。取不到（输出未激活、节点没跑、字段不存在）是 None。
    pub(crate) fn value(&self, path: &MetricPath) -> Option<Value> {
        match &path.kind {
            MetricKind::NodePort { node, port, rest } => self.node_states(node).find_map(|e| {
                let entry = e["stats"]["outputs"]
                    .as_array()?
                    .iter()
                    .find(|o| o["port"] == port.as_str())?;
                descend(entry.get("value")?, rest).cloned()
            }),
            MetricKind::Output { name, rest } => {
                let entry = self.outputs?.get(name.as_str())?;
                descend(entry.get("value")?, rest).cloned()
            }
            _ => None,
        }
    }

    pub(crate) fn resolve(&self, metric: &MetricPath) -> Option<f64> {
        match &metric.kind {
            MetricKind::Quality(_) => None, // Engine scores these against each sample's annotation.
            MetricKind::RunDuration => self
                .events
                .iter()
                .rev()
                .find(|e| e["kind"] == "run_finished")
                .and_then(|e| e["durationMs"].as_f64()),
            MetricKind::NodeDuration(node) => self
                .node_states(node)
                .find_map(|e| e["durationMs"].as_f64()),
            MetricKind::NodeStat(node, field) => self
                .node_states(node)
                .find_map(|e| e["stats"][field.as_str()].as_f64()),
            MetricKind::NodePort { node, port, rest } => self.node_states(node).find_map(|e| {
                let entry = e["stats"]["outputs"]
                    .as_array()?
                    .iter()
                    .find(|o| o["port"] == port.as_str())?;
                if rest.len() == 1
                    && (rest[0] == "elementCount" || rest[0] == "byteSize")
                    && let Some(v) = entry[rest[0].as_str()].as_f64()
                {
                    return Some(v);
                }
                numeric_at(entry.get("value")?, rest)
            }),
            MetricKind::Output { name, rest } => {
                let entry = self.outputs?.get(name.as_str())?;
                numeric_at(entry.get("value")?, rest)
            }
        }
    }
}

fn collect_leaves(prefix: &str, v: &Value, depth: usize, out: &mut BTreeSet<String>) {
    if depth > MAX_LEAF_DEPTH {
        return;
    }
    let Some(obj) = v.as_object() else { return };
    if let Some(Value::Object(data)) = obj.get("data") {
        for (k, x) in data {
            leaf_or_recurse(prefix, k, x, depth, out);
        }
    }
    for (k, x) in obj {
        if k == "kind" || k == "data" {
            continue;
        }
        leaf_or_recurse(prefix, k, x, depth, out);
    }
    if let Some(fields) = obj.get("fields").and_then(Value::as_array) {
        for f in fields {
            if let (Some(name), Some(v)) = (f["name"].as_str(), f.get("value")) {
                leaf_or_recurse(prefix, name, v, depth, out);
            }
        }
    }
}

fn leaf_or_recurse(prefix: &str, key: &str, v: &Value, depth: usize, out: &mut BTreeSet<String>) {
    let path = format!("{prefix}.{key}");
    match v {
        Value::Number(_) | Value::Bool(_) => {
            out.insert(path);
        }
        Value::Object(_) => collect_leaves(&path, v, depth + 1, out),
        Value::Array(a) if a.iter().all(|v| v.is_null() || scalar_of(v).is_some()) => {
            for reducer in [
                "count", "valid", "missing", "min", "max", "mean", "std", "p50", "p95",
            ] {
                out.insert(format!("{path}.{reducer}"));
            }
        }
        _ => {}
    }
}

pub(crate) fn available_paths(view: &RunView) -> Vec<String> {
    let mut out = BTreeSet::new();
    if view
        .events
        .iter()
        .any(|e| e["kind"] == "run_finished" && e["durationMs"].is_number())
    {
        out.insert("run.durationMs".to_string());
    }
    let mut seen: Vec<String> = Vec::new();
    for e in view.events {
        if e["kind"] != "node_state" {
            continue;
        }
        let Some(id) = e["nodeId"].as_str() else {
            continue;
        };
        if seen.iter().any(|s| s == id) {
            continue;
        }
        seen.push(id.to_string());
    }
    for id in &seen {
        for e in view.node_states(id) {
            if e["durationMs"].is_number() {
                out.insert(format!("nodes.{id}.durationMs"));
            }
            for field in ["elementCount", "byteSize"] {
                if e["stats"][field].is_number() {
                    out.insert(format!("nodes.{id}.{field}"));
                }
            }
            let Some(outputs) = e["stats"]["outputs"].as_array() else {
                continue;
            };
            for o in outputs {
                let Some(port) = o["port"].as_str() else {
                    continue;
                };
                let prefix = format!("nodes.{id}.{port}");
                if o["elementCount"].is_number() {
                    out.insert(format!("{prefix}.elementCount"));
                }
                if let Some(value) = o.get("value") {
                    if scalar_of(value).is_some() {
                        out.insert(prefix.clone());
                    }
                    collect_leaves(&prefix, value, 0, &mut out);
                }
            }
        }
    }
    if let Some(Value::Object(named)) = view.outputs {
        for (name, entry) in named {
            let prefix = format!("outputs.{name}");
            let Some(value) = entry.get("value") else {
                continue;
            };
            if scalar_of(value).is_some() {
                out.insert(prefix.clone());
            }
            collect_leaves(&prefix, value, 0, &mut out);
        }
    }
    out.into_iter().collect()
}
