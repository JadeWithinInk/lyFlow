use super::*;

#[derive(Clone, Debug, Default)]
pub(crate) struct ParamSet {
    pub display: Map<String, Value>,
    pub writes: Vec<(String, String, Value)>,
    /// 写顶层图参数的那些（`--params` 里不含「.」的键，与 `--param` 同一条区分规则）：
    /// 落成图参数的 default，叠在 `--recipe` 之上、`--param` 之下（param-recipe P4.1）。
    pub graph: Vec<(String, Value)>,
}

pub(super) fn split_target(key: &str, what: &str) -> Result<(String, String), String> {
    key.rsplit_once('.')
        .map(|(n, p)| (n.to_string(), p.to_string()))
        .ok_or_else(|| format!("{what} 的键 {key} 不是 <节点>.<参数>"))
}

pub(crate) fn parse_param_file(text: &str, origin: &str) -> Result<Vec<ParamSet>, String> {
    let value: Value =
        serde_json::from_str(text).map_err(|e| format!("{origin} 不是合法 JSON: {e}"))?;
    let Some(items) = value.as_array() else {
        return Err(format!("{origin} 要是一个 JSON 数组"));
    };
    let mut out = Vec::new();
    for (i, item) in items.iter().enumerate() {
        let Some(obj) = item.as_object() else {
            return Err(format!("{origin} 第 {i} 项不是对象"));
        };
        let mut ps = ParamSet::default();
        for (k, v) in obj {
            ps.display.insert(k.clone(), v.clone());
            if k.contains('.') {
                let (node, param) = split_target(k, origin)?;
                ps.writes.push((node, param, v.clone()));
            } else {
                ps.graph.push((k.clone(), v.clone()));
            }
        }
        out.push(ps);
    }
    if out.is_empty() {
        return Err(format!("{origin} 是空数组"));
    }
    Ok(out)
}

pub(crate) fn axis_param_sets(
    doc: &GraphDoc,
    defaults: &BTreeMap<String, BTreeMap<String, Value>>,
    specs: &[String],
) -> Result<Vec<ParamSet>, String> {
    if specs.is_empty() {
        return Ok(Vec::new());
    }
    let mut axes = Vec::new();
    for spec in specs {
        let mut axis = parse_axis(spec)?;
        if !doc.nodes.iter().any(|n| n.id == axis.node) {
            return Err(format!("图里没有节点 {}", axis.node));
        }
        axis.components = component_count(doc, defaults, &axis.node, &axis.param);
        axes.push(axis);
    }
    let total: usize = axes.iter().map(|a| a.values.len()).product();
    let mut out = Vec::with_capacity(total);
    for index in 0..total {
        let mut ps = ParamSet::default();
        let mut rest = index;
        for axis in &axes {
            let pick = rest % axis.values.len();
            rest /= axis.values.len();
            let value = axis.values[pick];
            let written = if axis.components > 0 {
                json!(vec![value; axis.components])
            } else {
                json!(value)
            };
            ps.display
                .insert(format!("{}.{}", axis.node, axis.param), json!(value));
            ps.writes
                .push((axis.node.clone(), axis.param.clone(), written));
        }
        out.push(ps);
    }
    Ok(out)
}

pub(crate) fn combine_param_sets(explicit: Vec<ParamSet>, axes: Vec<ParamSet>) -> Vec<ParamSet> {
    if explicit.is_empty() && axes.is_empty() {
        return vec![ParamSet::default()];
    }
    if axes.is_empty() {
        return explicit;
    }
    if explicit.is_empty() {
        return axes;
    }
    let mut out = Vec::with_capacity(explicit.len() * axes.len());
    for e in &explicit {
        for a in &axes {
            let mut merged = e.clone();
            for (k, v) in &a.display {
                merged.display.insert(k.clone(), v.clone());
            }
            for (node, param, v) in &a.writes {
                merged.writes.retain(|(n, p, _)| !(n == node && p == param));
                merged.writes.push((node.clone(), param.clone(), v.clone()));
            }
            out.push(merged);
        }
    }
    out
}
