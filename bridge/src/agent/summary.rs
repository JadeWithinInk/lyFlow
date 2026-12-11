//! core 值的呈现：有界的分页投影、数组分布、领域判定摘要与点云 / 张量 / 下标统计。
//! 判定只读原始记录里的字段，不改写也不重算。

use serde_json::{Map, Value, json};

use crate::core_ffi::{CloudView, IndicesView, TensorView};

pub(crate) fn value_at<'a>(value: &'a Value, path: &str) -> Option<&'a Value> {
    let mut current = value;
    if path.is_empty() {
        return Some(current);
    }
    for key in path.split('.') {
        current = match current {
            Value::Array(items) => key.parse::<usize>().ok().and_then(|i| items.get(i))?,
            Value::Object(o) => o
                .get(key)
                .or_else(|| {
                    o.get("data")
                        .and_then(|d| d.get(key))
                        .filter(|v| !v.is_null())
                })
                .or_else(|| {
                    o.get("fields")
                        .and_then(Value::as_array)?
                        .iter()
                        .find(|f| f["name"] == key)?
                        .get("value")
                })?,
            _ => return None,
        };
    }
    Some(current)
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

/// 复杂值的分页：`fields` 选值路径，每个数组只给 `offset` 起的 `limit` 个（嵌套数组不再按页裁），
/// 数值 / 类别数组另给全量分布。
pub(crate) struct Projection {
    pub fields: Option<Vec<String>>,
    pub offset: usize,
    pub limit: usize,
}

impl Default for Projection {
    fn default() -> Self {
        Projection {
            fields: None,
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
                    let mut counts: Vec<(String, usize)> = Vec::new();
                    for x in items {
                        let key = x.as_str().map_or_else(|| x.to_string(), str::to_string);
                        match counts.iter_mut().find(|(k, _)| *k == key) {
                            Some((_, n)) => *n += 1,
                            None => counts.push((key, 1)),
                        }
                    }
                    let distinct = counts.len();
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
pub(crate) fn project_value(value: &Value, projection: &Projection) -> Value {
    let chosen = match &projection.fields {
        Some(fields) => Value::Object(
            fields
                .iter()
                .map(|p| {
                    (
                        p.clone(),
                        value_at(value, p).cloned().unwrap_or(Value::Null),
                    )
                })
                .collect(),
        ),
        None => value.clone(),
    };
    let mut walk = Walk {
        projection,
        arrays: Map::new(),
        truncated: false,
    };
    let shown = walk.walk(&chosen, "", 0, false);
    json!({ "value": shown, "arrays": walk.arrays, "truncated": walk.truncated })
}

fn status(flag: &Value, yes: &str, no: &str) -> Value {
    match flag.as_bool() {
        Some(true) => json!(yes),
        Some(false) => json!(no),
        None => json!("unknown"),
    }
}

/// 空串、`false`、`0` 这类假值当成没有（与 `||` 同义）。
fn truthy(v: &Value) -> Value {
    let empty = match v {
        Value::Null => true,
        Value::Bool(b) => !b,
        Value::Number(n) => n.as_f64() == Some(0.0),
        Value::String(s) => s.is_empty(),
        _ => false,
    };
    if empty { Value::Null } else { v.clone() }
}

/// 领域判定（定位、量测有效性与产品 OK/NG），与引擎的执行状态分开。
pub(crate) fn assessment(value: &Value) -> Value {
    let d = &value["data"];
    match value["type"].as_str() {
        // Pose2D 有自己的原因码（low_score / ambiguous / at_search_edge …），reason 给它；中文说明放 message
        Some("glue.Pose2D") => json!({
            "detectionStatus": status(&d["ok"], "valid", "invalid"),
            "reason": truthy(&d["reason"]),
            "message": truthy(&d["message"]),
            "score": d["score"],
            "peakRatio": d["peakRatio"],
            // false：看不出角度，angle 报 0、转角没补偿（不是「零件没转」）
            "angleObservable": d["angleObservable"].as_bool(),
        }),
        Some("glue.PathInfo") => json!({
            "detectionStatus": status(&d["ok"], "valid", "invalid"),
            "reason": d["message"],
            "score": d["score"],
        }),
        Some("glue.StationMeasure") => {
            let counts = d["counts"].as_object().cloned().unwrap_or_default();
            let measurement = match (
                counts.get("ok").and_then(Value::as_f64),
                d["count"].as_f64(),
            ) {
                (Some(ok), Some(count)) if ok == count => "complete",
                (Some(_), Some(_)) => "incomplete",
                _ => "unknown",
            };
            json!({ "measurementStatus": measurement, "counts": counts, "unit": d["unit"] })
        }
        Some(kind @ ("glue.BeadInfo" | "glue.Breaks")) => {
            let mut out = json!({
                "detectionStatus": status(&d["pathOk"], "valid", "invalid"),
                "reason": d["message"],
                "unit": d["unit"],
            });
            if kind == "glue.BeadInfo" {
                out["coverage"] = d["coverage"].clone();
            } else {
                out["breakCount"] = d["count"].clone();
            }
            out
        }
        Some("glue.Verdict") => json!({
            "productVerdict": status(&d["ok"], "ok", "ng"),
            "counts": d["counts"],
            "reason": d["message"],
            "unit": d["unit"],
        }),
        _ if value["kind"] == "Bundle" => match value["fields"].as_array() {
            Some(fields) => Value::Object(
                fields
                    .iter()
                    .map(|f| {
                        let name = f["name"]
                            .as_str()
                            .map_or_else(|| f["name"].to_string(), str::to_string);
                        (name, assessment(&f["value"]))
                    })
                    .collect(),
            ),
            None => {
                let fields = if value["fields"].is_null() {
                    d
                } else {
                    &value["fields"]
                };
                Value::Object(
                    fields
                        .as_object()
                        .into_iter()
                        .flatten()
                        .map(|(k, x)| (k.clone(), assessment(x)))
                        .collect(),
                )
            }
        },
        _ => json!({}),
    }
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
