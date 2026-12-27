//! core 值的呈现：有界的分页投影、数组分布与点云 / 张量 / 下标统计。只读原始值，不改写也不重算。

use std::collections::HashMap;

use serde_json::{Map, Value, json};

use crate::core_ffi::{CloudView, IndicesView, TensorView};

/// 一层对象里的键：`data` 可省略，Bundle 按字段名取。点云字段没有值，给出它的类型与元素数。
fn member<'a>(o: &'a Map<String, Value>, key: &str) -> Option<&'a Value> {
    let data = o.get("data").and_then(|d| d.get(key));
    o.get(key)
        .or(data.filter(|v| !v.is_null()))
        .or_else(|| {
            let fields = o.get("fields")?.as_array()?;
            let field = fields.iter().find(|f| f["name"] == key)?;
            Some(field.get("value").unwrap_or(field))
        })
        .or(data)
}

/// 点分路径上的值，路径不存在时是 None。指标、参数这类键名本身带点，每一层先按最长的键名匹配。
fn value_at<'a>(value: &'a Value, path: &str) -> Option<&'a Value> {
    if path.is_empty() {
        return Some(value);
    }
    let rest = |end: usize| path.get(end + 1..).unwrap_or_default();
    match value {
        Value::Array(items) => {
            let end = path.find('.').unwrap_or(path.len());
            value_at(items.get(path[..end].parse::<usize>().ok()?)?, rest(end))
        }
        Value::Object(o) => std::iter::once(path.len())
            .chain(path.rmatch_indices('.').map(|(at, _)| at))
            .find_map(|end| value_at(member(o, &path[..end])?, rest(end))),
        _ => None,
    }
}

fn statistics(values: &[Value]) -> Value {
    let mut finite: Vec<f64> = values
        .iter()
        .filter_map(Value::as_f64)
        .filter(|v| v.is_finite())
        .collect();
    finite.sort_by(f64::total_cmp);
    let n = finite.len();
    let mean = (n > 0).then(|| finite.iter().sum::<f64>() / n as f64);
    let quantile = |p: f64| {
        (n > 0).then(|| {
            let at = (n - 1) as f64 * p;
            let lo = at.floor() as usize;
            finite[lo] + (finite[at.ceil() as usize] - finite[lo]) * (at - lo as f64)
        })
    };
    let std = mean
        .filter(|_| n > 1)
        .map(|m| (finite.iter().map(|v| (v - m).powi(2)).sum::<f64>() / (n - 1) as f64).sqrt());
    json!({
        "count": values.len(), "valid": n, "missing": values.len() - n,
        "min": finite.first(), "max": finite.last(), "mean": mean,
        "p50": quantile(0.5), "p95": quantile(0.95), "std": std,
    })
}

/// 复杂值的分页：每个数组只给 `offset` 起的 `limit` 个（嵌套数组不再按页裁），数值 / 类别数组另给全量分布。
pub(crate) struct Projection {
    pub offset: usize,
    pub limit: usize,
}

impl Default for Projection {
    fn default() -> Self {
        Projection {
            offset: 0,
            limit: 8,
        }
    }
}

const MAX_DEPTH: usize = 12;

struct Walk<'a> {
    projection: &'a Projection,
    arrays: Map<String, Value>,
    truncated: bool,
}

impl Walk<'_> {
    fn walk(&mut self, v: &Value, path: &str, depth: usize, nested: bool) -> Value {
        if depth > MAX_DEPTH {
            self.truncated = true;
            return json!({ "omitted": "depth_limit" });
        }
        match v {
            Value::Array(items) => {
                // 外层分页不再裁每个坐标向量或嵌套列表
                let start = if nested { 0 } else { self.projection.offset };
                let size = if nested && items.len() <= 4 && items.iter().all(Value::is_number) {
                    items.len()
                } else {
                    self.projection.limit
                };
                let mut details = json!({
                    "count": items.len(),
                    "offset": start,
                    "shown": size.min(items.len().saturating_sub(start)),
                });
                if items.iter().all(|x| x.is_null() || x.is_number()) {
                    details["statistics"] = statistics(items);
                }
                if items
                    .iter()
                    .all(|x| x.is_null() || x.is_string() || x.is_boolean())
                {
                    let mut tally: HashMap<String, usize> = HashMap::new();
                    for x in items {
                        let key = x.as_str().map_or_else(|| x.to_string(), str::to_string);
                        *tally.entry(key).or_default() += 1;
                    }
                    let distinct = tally.len();
                    let mut counts: Vec<(String, usize)> = tally.into_iter().collect();
                    counts.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
                    counts.truncate(self.projection.limit);
                    details["counts"] =
                        Value::Object(counts.into_iter().map(|(k, n)| (k, json!(n))).collect());
                    details["distinct"] = json!(distinct);
                    details["countsTruncated"] = json!(distinct > self.projection.limit);
                }
                self.arrays.insert(path.to_string(), details);
                if start > 0 || start + size < items.len() {
                    self.truncated = true;
                }
                Value::Array(
                    items
                        .iter()
                        .enumerate()
                        .skip(start)
                        .take(size)
                        .map(|(i, x)| self.walk(x, &format!("{path}.{i}"), depth + 1, true))
                        .collect(),
                )
            }
            Value::Object(o) => Value::Object(
                o.iter()
                    .map(|(k, x)| {
                        let at = if path.is_empty() {
                            k.clone()
                        } else {
                            format!("{path}.{k}")
                        };
                        (k.clone(), self.walk(x, &at, depth + 1, nested))
                    })
                    .collect(),
            ),
            _ => v.clone(),
        }
    }
}

/// `{value, arrays, truncated}`：每个数组都有界，数值与类别分布保留全量。
/// 把 `from` 的字段并进对象 `into`。
pub(crate) fn merge(into: &mut Value, from: Value) {
    if let (Some(into), Value::Object(from)) = (into.as_object_mut(), from) {
        into.extend(from);
    }
}

/// 只留 `fields` 里的值路径（点分），键就是路径本身；取不到的路径不写进结果，没给 `fields` 就是整个值。
pub(crate) fn select(value: &Value, fields: Option<&[String]>) -> Value {
    match fields {
        Some(fields) => Value::Object(
            fields
                .iter()
                .filter_map(|p| Some((p.clone(), value_at(value, p)?.clone())))
                .collect(),
        ),
        None => value.clone(),
    }
}

/// 同 `select`，有取不到的路径就报错。
pub(crate) fn select_all(value: &Value, fields: Option<&[String]>) -> Result<Value, String> {
    let chosen = select(value, fields);
    let missing: Vec<&str> = fields
        .into_iter()
        .flatten()
        .map(String::as_str)
        .filter(|p| chosen.get(p).is_none())
        .collect();
    refuse_missing(&missing)?;
    Ok(chosen)
}

pub(crate) fn refuse_missing(paths: &[&str]) -> Result<(), String> {
    if paths.is_empty() {
        return Ok(());
    }
    Err(format!(
        "fields 里有不存在的路径：{}。去掉 fields 再读一次，按返回的键名改写（键名里的点照原样写）",
        paths.join("、")
    ))
}

pub(crate) fn project_value(value: &Value, projection: &Projection) -> Value {
    let mut walk = Walk {
        projection,
        arrays: Map::new(),
        truncated: false,
    };
    let shown = walk.walk(value, "", 0, false);
    json!({ "value": shown, "arrays": walk.arrays, "truncated": walk.truncated })
}

fn channel(values: impl Iterator<Item = f32>) -> Value {
    let (mut min, mut max, mut sum, mut count) = (f32::INFINITY, f32::NEG_INFINITY, 0f64, 0usize);
    for v in values.filter(|v| v.is_finite()) {
        min = min.min(v);
        max = max.max(v);
        sum += f64::from(v);
        count += 1;
    }
    if count == 0 {
        return json!({ "min": null, "max": null, "mean": null });
    }
    json!({ "min": min, "max": max, "mean": sum / count as f64 })
}

fn strided(values: &[f32], stride: usize, offset: usize) -> impl Iterator<Item = f32> + '_ {
    values.iter().skip(offset).step_by(stride).copied()
}

/// 点数、全量包围盒、每通道 min/max/mean 与前 `head` 个点。
pub(crate) fn summarize_cloud(view: &CloudView, head: usize) -> Value {
    let xyz = view.xyz();
    let mut channels = Map::new();
    for (i, name) in ["x", "y", "z"].into_iter().enumerate() {
        channels.insert(name.into(), channel(strided(xyz, 3, i)));
    }
    let intensity = view.has_intensity().then(|| view.intensity());
    let normals = view.has_normals().then(|| view.normals());
    let rgb = view.has_rgb().then(|| view.rgb());
    if let Some(values) = intensity {
        channels.insert("intensity".into(), channel(values.iter().copied()));
    }
    if let Some(values) = normals {
        for (i, name) in ["nx", "ny", "nz"].into_iter().enumerate() {
            channels.insert(name.into(), channel(strided(values, 3, i)));
        }
    }
    if let Some(values) = rgb {
        for (i, name) in ["r", "g", "b"].into_iter().enumerate() {
            let column = values.iter().skip(i).step_by(3).map(|&v| f32::from(v));
            channels.insert(name.into(), channel(column));
        }
    }
    let count = view.point_count() as usize;
    let points: Vec<Value> = (0..head.min(count))
        .map(|i| {
            let mut point = json!({ "x": xyz[i * 3], "y": xyz[i * 3 + 1], "z": xyz[i * 3 + 2] });
            if let Some(values) = intensity {
                point["intensity"] = json!(values[i]);
            }
            if let Some(values) = rgb {
                point["rgb"] = json!(&values[i * 3..i * 3 + 3]);
            }
            if let Some(values) = normals {
                point["normal"] = json!(&values[i * 3..i * 3 + 3]);
            }
            point
        })
        .collect();
    let b = view.bounds();
    json!({
        "kind": "cloud",
        "pointCount": view.point_count(),
        "totalPoints": view.total_points(),
        "bbox": { "min": [b[0], b[1], b[2]], "max": [b[3], b[4], b[5]] },
        "channels": channels,
        "head": points,
    })
}

/// 张量的前几个值：形状是完整形状，不随切片变。
pub(crate) fn tensor_head(view: &TensorView) -> Value {
    json!({ "shape": view.shape(), "count": view.total(), "head": view.data() })
}

/// 下标的前几个值。sourceCloudId 是 u64，写成十进制字符串，超出 JS 安全整数也不丢精度。
pub(crate) fn indices_head(view: &IndicesView) -> Value {
    json!({
        "count": view.total(),
        "sourceCloudId": view.source_cloud_id().to_string(),
        "head": view.values(),
    })
}
