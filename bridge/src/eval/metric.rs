use super::*;

const MAX_LEAF_DEPTH: usize = 6;

/// 数组末尾能写的归约，见 `numeric_at`。
const REDUCERS: [&str; 9] = [
    "count", "valid", "missing", "min", "max", "mean", "std", "p50", "p95",
];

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

    /// 不含字段部分的根：`outputs.<名字>` 或 `nodes.<节点>.<端口>`。
    pub(super) fn root(&self) -> Option<String> {
        match &self.kind {
            MetricKind::Output { name, .. } => Some(format!("outputs.{name}")),
            MetricKind::NodePort { node, port, .. } => Some(format!("nodes.{node}.{port}")),
            _ => None,
        }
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

fn reducible(items: &[Value]) -> bool {
    items.iter().all(|v| v.is_null() || scalar_of(v).is_some())
}

/// 取不到标量的路径，名字在这次运行里核对到哪一步。
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Reach {
    /// 名字对得上；值可以是空的（null、数组里没有有效数）。
    Found,
    /// 输出或端口在图上，这次没有值，后面的字段名还没法核对。
    Pending,
    /// 图上没有这个输出、节点或端口，或值里没有这个字段，或那里不是标量。
    Unknown,
}

fn field_reach(v: &Value, rest: &[String]) -> Reach {
    let known = |found| if found { Reach::Found } else { Reach::Unknown };
    let Some((key, tail)) = rest.split_first() else {
        return known(v.is_null() || v.get("value").is_some_and(Value::is_null));
    };
    match v {
        Value::Null => Reach::Pending,
        Value::Array(a) if tail.is_empty() && REDUCERS.contains(&key.as_str()) => {
            known(reducible(a))
        }
        // 数组多长由数据决定，下标超出是这次没有这一项
        Value::Array(a) => match key.parse::<usize>() {
            Ok(i) => a.get(i).map_or(Reach::Pending, |v| field_reach(v, tail)),
            Err(_) => Reach::Unknown,
        },
        _ => descend(v, std::slice::from_ref(key)).map_or(Reach::Unknown, |v| field_reach(v, tail)),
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

    fn port(&self, node: &str, port: &str) -> Option<&'a Value> {
        self.node_states(node).find_map(|e| {
            e["stats"]["outputs"]
                .as_array()?
                .iter()
                .find(|o| o["port"] == port)
        })
    }

    /// 路径的根在这次运行里的那一项。图上没有、输出没激活、节点没跑到时是 None。
    fn entry(&self, kind: &MetricKind) -> Option<&'a Value> {
        match kind {
            MetricKind::NodePort { node, port, .. } => self.port(node, port),
            MetricKind::Output { name, .. } => self
                .outputs?
                .get(name.as_str())
                .filter(|o| o["missing"] != true),
            _ => None,
        }
    }

    /// `--emit`：路径处的 JSON 原样。取不到（输出未激活、节点没跑、字段不存在）是 None。
    pub(crate) fn value(&self, path: &MetricPath) -> Option<Value> {
        match &path.kind {
            MetricKind::NodePort { rest, .. } | MetricKind::Output { rest, .. } => {
                descend(self.entry(&path.kind)?.get("value")?, rest).cloned()
            }
            _ => None,
        }
    }

    /// `roots`：图上全部的输出与节点端口（`Engine::roots`），用来认出这次没跑到的。
    pub(super) fn reach(&self, path: &MetricPath, roots: &BTreeSet<String>) -> Reach {
        if self.resolve(path).is_some() {
            return Reach::Found;
        }
        match &path.kind {
            MetricKind::Quality(_) | MetricKind::RunDuration => Reach::Found,
            // 没跑到的节点也有一条 skipped 的状态，所以有没有这个节点看事件就够
            MetricKind::NodeDuration(node) | MetricKind::NodeStat(node, _) => {
                match self.node_states(node).next() {
                    Some(_) => Reach::Found,
                    None => Reach::Unknown,
                }
            }
            MetricKind::NodePort { rest, .. } | MetricKind::Output { rest, .. } => {
                match self.entry(&path.kind) {
                    Some(entry) => entry
                        .get("value")
                        .map_or(Reach::Unknown, |v| field_reach(v, rest)),
                    None if path.root().is_some_and(|r| roots.contains(&r)) => Reach::Pending,
                    None => Reach::Unknown,
                }
            }
        }
    }

    /// `roots` 里这次没有值的那些。
    pub(super) fn idle_roots(&self, roots: &BTreeSet<String>) -> Vec<String> {
        roots
            .iter()
            .filter(|r| parse_emit(r).is_ok_and(|p| self.entry(&p.kind).is_none()))
            .cloned()
            .collect()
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
            MetricKind::NodePort { node, port, rest } => {
                // Bundle 的字段在事件里另有 `<端口>.<字段>` 一项，元素数记在那里
                if let Some((stat, fields)) = rest.split_last()
                    && (stat == "elementCount" || stat == "byteSize")
                    && let port = [std::slice::from_ref(port), fields].concat().join(".")
                    && let Some(v) = self.port(node, &port).and_then(|o| o[stat].as_f64())
                {
                    return Some(v);
                }
                numeric_at(self.entry(&metric.kind)?.get("value")?, rest)
            }
            MetricKind::Output { rest, .. } => {
                numeric_at(self.entry(&metric.kind)?.get("value")?, rest)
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
        Value::Array(a) if reducible(a) => {
            for reducer in REDUCERS {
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
