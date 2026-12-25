//! 出图工具：view_outputs / compare_views / view_evaluation 从不可变的运行快照组 SceneSpec，view_output_image
//! 把一张图像输出与它的 overlay2d 叠画成 SVG。SVG 与 PNG 都由 `crate::scene` 生成，与编辑器同一个渲染器。

use std::collections::{BTreeMap, HashMap};
use std::num::NonZeroU32;
use std::path::{Path, PathBuf};

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::Session;
use super::evaluations::{digest, each_row};
use super::picture::{Picture, Raster, level_to_fit};
use super::registry::{Call, Effect, Outcome, Tool, bad, images, ok, output};
use super::session::is_id;
use super::summary::merge;
use super::tuning::row_metric;
use crate::cli::snapshot::SnapshotError;
use crate::core_ffi;
use crate::eval::{row_failed, snapshot_error};
use crate::scene::{
    GridOptions, js_num, js_string, raster, render_grid_svg, render_overlay_svg, render_svg,
    scene_bounds, scene_metadata, to_precision,
};

const PALETTE: [&str; 5] = ["#34b3e4", "#f6b44b", "#8dd47a", "#dc83ce", "#e47171"];
const DEFAULT_MAX_POINTS: u32 = 50_000;
/// 场景里图像图层的长边：再大 SVG 里内嵌的 PNG 就太占地方了。
const SCENE_IMAGE_EDGE: u32 = 2048;
const DEFAULT_IMAGE_EDGE: u32 = 768;

// ---------------------------------------------------------------- 输入

#[derive(Deserialize, Serialize, JsonSchema, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
enum YDirection {
    Up,
    Down,
}

#[derive(Deserialize, Serialize, JsonSchema, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct FrameInput {
    id: String,
    unit: String,
    axes: [String; 2],
    y_direction: YDirection,
}

#[derive(Deserialize, JsonSchema, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Axis {
    X,
    Y,
    Z,
}

#[derive(Deserialize, JsonSchema, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Points,
    Polyline,
    Segments,
    Circle,
    Box,
    Text,
    Overlay2d,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Kind::Points => "points",
            Kind::Polyline => "polyline",
            Kind::Segments => "segments",
            Kind::Circle => "circle",
            Kind::Box => "box",
            Kind::Text => "text",
            Kind::Overlay2d => "overlay2d",
        }
    }
}

#[derive(Deserialize, JsonSchema, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct LayerInput {
    node_id: String,
    port: String,
    label: Option<String>,
    color: Option<String>,
    frame: FrameInput,
    /// 点云投影到哪两个轴；必须显式给出
    axes: Option<[Axis; 2]>,
    /// 图层坐标到场景坐标的仿射 [a,b,c,d,e,f]：x' = a·x + c·y + e，y' = b·x + d·y + f
    transform: Option<[f64; 6]>,
    kind: Option<Kind>,
    /// 捕获的 output.value 里的 JSON pointer
    value_path: Option<String>,
    /// 几何字段 → 所选值里的 JSON pointer；坐标都来自保存的输出
    fields: Option<BTreeMap<String, String>>,
    /// 标量文字标签的显示位置
    position: Option<[f64; 2]>,
}

#[derive(Deserialize, Serialize, JsonSchema, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ViewInput {
    #[serde(skip_serializing_if = "Option::is_none")]
    bounds: Option<[f64; 4]>,
    /// 至少 320
    #[serde(skip_serializing_if = "Option::is_none")]
    width: Option<u32>,
    /// 至少 240
    #[serde(skip_serializing_if = "Option::is_none")]
    height: Option<u32>,
}

macro_rules! scene_input {
    ($name:ident { $($(#[$meta:meta])* $field:ident : $ty:ty,)* }) => {
        #[derive(Deserialize, JsonSchema)]
        #[serde(deny_unknown_fields, rename_all = "camelCase")]
        struct $name {
            $($(#[$meta])* $field: $ty,)*
            /// 共享的图像灰度范围 [lo, hi]；默认按捕获的图像计算
            image_range: Option<[f64; 2]>,
            frame: FrameInput,
            layers: Vec<LayerInput>,
            view: Option<ViewInput>,
            /// 点云每层最多取多少点，默认 50000
            max_points: Option<NonZeroU32>,
        }

        impl $name {
            fn scene_args(&self) -> Result<SceneArgs<'_>, String> {
                SceneArgs::new(
                    self.image_range,
                    &self.frame,
                    &self.layers,
                    self.view.as_ref(),
                    self.max_points,
                )
            }
        }
    };
}

#[derive(Clone, Copy)]
struct SceneArgs<'a> {
    image_range: Option<[f64; 2]>,
    frame: &'a FrameInput,
    layers: &'a [LayerInput],
    view: Option<&'a ViewInput>,
    max_points: u32,
}

impl<'a> SceneArgs<'a> {
    fn new(
        image_range: Option<[f64; 2]>,
        frame: &'a FrameInput,
        layers: &'a [LayerInput],
        view: Option<&'a ViewInput>,
        max_points: Option<NonZeroU32>,
    ) -> Result<Self, String> {
        let frames = std::iter::once(frame).chain(layers.iter().map(|l| &l.frame));
        if frames
            .flat_map(|f| [&f.id, &f.unit, &f.axes[0], &f.axes[1]])
            .any(String::is_empty)
        {
            return Err("frame 的 id、unit 与 axes 不能为空".into());
        }
        if layers.is_empty() {
            return Err("layers 至少要一层".into());
        }
        if view
            .is_some_and(|v| v.width.is_some_and(|w| w < 320) || v.height.is_some_and(|h| h < 240))
        {
            return Err("view.width 至少 320，view.height 至少 240".into());
        }
        Ok(SceneArgs {
            image_range,
            frame,
            layers,
            view,
            max_points: max_points.map_or(DEFAULT_MAX_POINTS, NonZeroU32::get),
        })
    }
}

// ---------------------------------------------------------------- 小工具

/// 结果里的任意值写成文本：对象与数组写 JSON，其余同 JS 的 String。
fn as_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Object(_) | Value::Array(_) => v.to_string(),
        v => js_string(v),
    }
}

fn display_number(v: &Value) -> String {
    match v.as_f64() {
        Some(x) => js_num(to_precision(x, 6)),
        None => js_string(v),
    }
}

/// `valuePath` / `fields` 的 JSON pointer，空串是整个值。
fn pointer<'a>(value: &'a Value, p: Option<&str>) -> Result<&'a Value, String> {
    match p {
        None | Some("") => Ok(value),
        Some(p) if !p.starts_with('/') => {
            Err("valuePath / fields 要以 / 开头的 JSON pointer".into())
        }
        Some(p) => value
            .pointer(p)
            .ok_or_else(|| format!("保存的输出里没有字段 {p}")),
    }
}

fn object(v: &Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

fn obj(v: Value) -> Map<String, Value> {
    match v {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}

/// 两次运行是否同一份输入：各输入文件的 (sha256, 字节数) 排序后的摘要。
fn input_identity(snapshot: &Value) -> Result<String, String> {
    let inputs = snapshot["inputs"].as_array().map_or(&[][..], Vec::as_slice);
    if inputs.is_empty() {
        return Err("快照没有可核对的输入身份".into());
    }
    let mut ids = inputs
        .iter()
        .map(|i| {
            if !i["sha256"].is_string() || i["unchangedDuringRun"] != true {
                return Err("输入身份不可用，或运行期间输入文件变了".to_string());
            }
            Ok(json!([i["sha256"], i["bytes"]]))
        })
        .collect::<Result<Vec<_>, _>>()?;
    ids.sort_by_key(Value::to_string);
    Ok(digest(&Value::Array(ids)))
}

/// 快照里一个输出文件的路径：文件名不许带目录。
fn output_file(dir: &Path, output: &Value) -> Result<PathBuf, String> {
    let name = output["file"].as_str().unwrap_or_default();
    if name.is_empty() || Path::new(name).file_name().and_then(|n| n.to_str()) != Some(name) {
        return Err(format!("快照里的输出文件名不合法：{name}"));
    }
    Ok(dir.join(name))
}

// ---------------------------------------------------------------- 组场景

/// overlay2d Record 的每一项变成一个图层（像素坐标）。
fn overlay_layers(value: &Value, base: &Map<String, Value>) -> Result<Vec<Value>, String> {
    let data = &value["data"];
    let items = data["items"].as_array();
    let (true, Some(items)) = (
        value["type"] == "lyflow.overlay2d" && data["frame"] == "image",
        items,
    ) else {
        return Err("要的是捕获的 lyflow.overlay2d（frame=image）".into());
    };
    items
        .iter()
        .enumerate()
        .map(|(i, item)| {
            let kind = item["kind"].clone();
            let mut layer = base.clone();
            layer.insert("id".into(), json!(format!("{}-{i}", as_text(&base["id"]))));
            layer.insert("kind".into(), kind.clone());
            let label = [&item["label"], &item["role"]]
                .into_iter()
                .find(|v| !v.is_null())
                .unwrap_or(&base["label"]);
            layer.insert("label".into(), label.clone());
            match kind.as_str() {
                Some("segments") => {
                    let points = item["points"]
                        .as_array()
                        .filter(|p| p.len() % 2 == 0)
                        .ok_or("保存的 segments 不合法")?;
                    let segments: Vec<Value> =
                        points.chunks(2).map(|c| json!([c[0], c[1]])).collect();
                    layer.insert("segments".into(), Value::Array(segments));
                }
                Some("box") => {
                    let (a, b) = (&item["min"], &item["max"]);
                    layer.insert("bounds".into(), json!([a[0], a[1], b[0], b[1]]));
                }
                Some("text") => {
                    layer.insert("position".into(), item["at"].clone());
                    layer.insert("text".into(), item["text"].clone());
                }
                _ => {
                    let mut merged = object(item);
                    merged.extend(layer);
                    return Ok(Value::Object(merged));
                }
            }
            Ok(Value::Object(layer))
        })
        .collect()
}

fn field_geometry(value: &Value, spec: &LayerInput) -> Result<Map<String, Value>, String> {
    let selected = pointer(value, spec.value_path.as_deref())?;
    if let Some(fields) = &spec.fields {
        return fields
            .iter()
            .map(|(name, p)| Ok((name.clone(), pointer(selected, Some(p))?.clone())))
            .collect();
    }
    if spec.kind == Some(Kind::Text) {
        let mut m = Map::new();
        m.insert("text".into(), json!(as_text(selected)));
        m.insert(
            "position".into(),
            json!(spec.position.unwrap_or([0.0, 0.0])),
        );
        return Ok(m);
    }
    if selected.is_array() {
        let mut m = Map::new();
        m.insert("points".into(), selected.clone());
        return Ok(m);
    }
    Ok(object(selected))
}

struct Built {
    scene: Value,
    snapshot: Value,
    missing: Vec<Value>,
    statistics: Vec<Value>,
    assessments: Vec<Value>,
}

fn cloud_layer(
    path: &Path,
    spec: &LayerInput,
    max_points: u32,
    mut layer: Map<String, Value>,
) -> Result<(Value, Value), String> {
    let axes = spec
        .axes
        .filter(|a| a[0] != a[1])
        .ok_or("点云图层要显式给出两个不同的投影轴")?;
    let cloud = crate::pcd::read_pcd(path)?;
    let total = cloud.xyz.len() / 3;
    let step = if max_points == 0 || total <= max_points as usize {
        1
    } else {
        total.div_ceil(max_points as usize)
    };
    let index = |a: Axis| match a {
        Axis::X => 0,
        Axis::Y => 1,
        Axis::Z => 2,
    };
    let (a, b) = (index(axes[0]), index(axes[1]));
    let mut points = Vec::new();
    let mut received = 0usize;
    let mut non_finite = 0usize;
    for i in (0..total).step_by(step) {
        received += 1;
        let (x, y) = (cloud.xyz[i * 3 + a], cloud.xyz[i * 3 + b]);
        if x.is_finite() && y.is_finite() {
            points.push(json!([f64::from(x), f64::from(y)]));
        } else {
            non_finite += 1;
        }
    }
    let shown = points.len();
    layer.insert("kind".into(), json!("points"));
    layer.insert("points".into(), Value::Array(points));
    layer.insert("totalPoints".into(), json!(total));
    layer.insert("radius".into(), json!(1.3));
    let axis_names: Vec<&str> = axes.iter().map(|a| ["x", "y", "z"][index(*a)]).collect();
    let stats = json!({
        "nodeId": spec.node_id, "port": spec.port, "totalPoints": total,
        "receivedPoints": received, "displayedPoints": shown, "nonFinite": non_finite,
        "downsampled": total > received, "axes": axis_names,
    });
    Ok((Value::Object(layer), stats))
}

/// 预览运行会在源头缩小大图：一个像素对应原图几个像素（边长），没缩小时是 1。
/// 参数、几何与坐标一律是原图像素，图像的尺寸要乘上它才对得齐。
fn source_scale(output: &Value) -> f64 {
    output["value"]["scale"]
        .as_f64()
        .filter(|s| *s > 1.0)
        .unwrap_or(1.0)
}

fn preview_note<'a>(statistics: impl IntoIterator<Item = &'a Value>) -> &'static str {
    if statistics
        .into_iter()
        .any(|s| s.get("previewScale").is_some())
    {
        " · preview image"
    } else {
        ""
    }
}

fn image_layer(
    path: &Path,
    scale: f64,
    spec: &LayerInput,
    range: Option<[f64; 2]>,
    mut layer: Map<String, Value>,
) -> Result<(Value, Value), String> {
    let bytes = std::fs::read(path).map_err(|e| format!("读取 {} 失败：{e}", path.display()))?;
    let raster = Raster::decode(&bytes)?;
    let picture = Picture::of(&raster, SCENE_IMAGE_EDGE, range)?;
    let width = f64::from(raster.full_width) * scale;
    let height = f64::from(raster.full_height) * scale;
    layer.insert("kind".into(), json!("image"));
    layer.insert("bounds".into(), json!([0, 0, width, height]));
    layer.insert("dataUrl".into(), json!(picture.data_url()?));
    let mut stats = json!({
        "nodeId": spec.node_id, "port": spec.port,
        "width": width, "height": height, "range": picture.range,
    });
    if scale > 1.0 {
        stats["previewScale"] = json!(scale);
    }
    Ok((Value::Object(layer), stats))
}

/// Measurement 的一行说明：值、单位、有效性与判定。
fn measurement_text(label: &str, value: &Value) -> String {
    let validity = match value["ok"] {
        Value::Bool(true) => "valid",
        Value::Bool(false) => "invalid",
        _ => "validity unknown",
    };
    let verdict = match value.get("verdict") {
        None => String::new(),
        Some(v) => format!("; verdict={}", as_text(v)),
    };
    let unit = value
        .get("unit")
        .filter(|u| !u.is_null())
        .map_or_else(String::new, as_text);
    format!(
        "{label}: {} {unit} ({validity}{verdict})",
        display_number(&value["value"])
    )
}

/// 用一次运行快照里保存的输出组场景：不重跑、不重新拟合，缺的输出列进 missing。
fn build_scene(id: &str, dir: &Path, snapshot: Value, a: SceneArgs) -> Result<Built, String> {
    let outputs = snapshot["outputs"]
        .as_array()
        .map_or(&[][..], Vec::as_slice);
    let mut layers = Vec::new();
    let mut missing = Vec::new();
    let mut statistics = Vec::new();
    let mut annotations: Vec<Value> = Vec::new();
    for (index, spec) in a.layers.iter().enumerate() {
        let found = outputs
            .iter()
            .find(|o| o["nodeId"] == spec.node_id.as_str() && o["port"] == spec.port.as_str());
        let Some(output) = found.filter(|o| {
            !o.get("missing")
                .is_some_and(|m| m != &Value::Null && m != false)
        }) else {
            let reason = found
                .and_then(|o| o.get("missing"))
                .cloned()
                .unwrap_or_else(|| json!("output_unavailable"));
            missing.push(json!({ "nodeId": spec.node_id, "port": spec.port, "reason": reason }));
            continue;
        };
        let label = spec
            .label
            .clone()
            .unwrap_or_else(|| format!("{}:{}", spec.node_id, spec.port));
        let mut base = obj(json!({
            "id": format!("{}:{}:{index}", spec.node_id, spec.port),
            "label": label,
            "frame": spec.frame,
            "color": spec.color.clone().unwrap_or_else(|| PALETTE[index % PALETTE.len()].into()),
            "source": { "snapshotId": id, "nodeId": spec.node_id, "port": spec.port },
        }));
        if let Some(t) = spec.transform {
            base.insert("transform".into(), json!(t));
        }
        let value = &output["value"];
        match output["type"].as_str() {
            Some("PointCloud") => {
                let (layer, stats) =
                    cloud_layer(&output_file(dir, output)?, spec, a.max_points, base)?;
                layers.push(layer);
                statistics.push(stats);
            }
            Some("Image") => {
                let path = output_file(dir, output)?;
                let (layer, stats) =
                    image_layer(&path, source_scale(output), spec, a.image_range, base)?;
                layers.push(layer);
                statistics.push(stats);
            }
            _ if spec.kind == Some(Kind::Overlay2d) => {
                if spec.frame.id != "image" || spec.frame.unit != "px" {
                    return Err("overlay2d 要求图像坐标系（frame.id=image、unit=px）".into());
                }
                layers.extend(overlay_layers(
                    pointer(value, spec.value_path.as_deref())?,
                    &base,
                )?);
            }
            _ => match spec.kind {
                Some(kind) => {
                    let mut layer = field_geometry(value, spec)?;
                    layer.extend(base);
                    layer.insert("kind".into(), json!(kind.name()));
                    layers.push(Value::Object(layer));
                }
                None => {
                    let kind = value
                        .get("kind")
                        .filter(|k| !k.is_null())
                        .unwrap_or(&output["type"]);
                    let mut layer = base;
                    match kind.as_str() {
                        Some("Line2D") if value["hasSegment"] == true => {
                            layer.insert("kind".into(), json!("segments"));
                            layer
                                .insert("segments".into(), json!([[value["start"], value["end"]]]));
                        }
                        Some("Circle2D") => {
                            layer.insert("kind".into(), json!("circle"));
                            layer.insert("center".into(), value["center"].clone());
                            layer.insert("radius".into(), value["radius"].clone());
                        }
                        Some("Point2D") => {
                            layer.insert("kind".into(), json!("points"));
                            layer.insert("points".into(), json!([value["p"]]));
                            layer.insert("radius".into(), json!(4));
                        }
                        Some("Measurement") => {
                            let text = measurement_text(&as_text(&layer["label"]), value);
                            match spec.position {
                                Some(p) => {
                                    layer.insert("kind".into(), json!("text"));
                                    layer.insert("position".into(), json!(p));
                                    layer.insert("text".into(), json!(text));
                                }
                                None => {
                                    annotations.push(json!(text));
                                    continue;
                                }
                            }
                        }
                        _ => {
                            return Err(format!(
                                "{}:{} 要显式选择几何 kind 与字段 pointer",
                                spec.node_id, spec.port
                            ));
                        }
                    }
                    layers.push(Value::Object(layer));
                }
            },
        }
    }
    let assessments: Vec<Value> = outputs
        .iter()
        .filter(|o| {
            a.layers
                .iter()
                .any(|l| o["nodeId"] == l.node_id.as_str() && o["port"] == l.port.as_str())
        })
        .filter_map(|o| {
            let value = &o["value"];
            let kind = value
                .get("kind")
                .filter(|k| !k.is_null())
                .unwrap_or(&o["type"]);
            (kind == "Measurement").then(|| {
                let mut m = obj(json!({
                    "nodeId": o["nodeId"], "port": o["port"],
                    "valid": value["ok"].as_bool(),
                }));
                if let Some(v) = value.get("verdict") {
                    m.insert("verdict".into(), v.clone());
                }
                m.insert("value".into(), value["value"].clone());
                m.insert("unit".into(), value["unit"].clone());
                Value::Object(m)
            })
        })
        .collect();
    let status = as_text(&snapshot["status"]);
    let preview = preview_note(&statistics);
    let suffix = if missing.is_empty() {
        String::new()
    } else {
        format!(" · {} missing outputs", missing.len())
    };
    let mut scene = obj(json!({
        "schemaVersion": 1,
        "title": format!("{id} · {status}{preview}{suffix}"),
        "frame": a.frame,
        "annotations": annotations,
        "layers": layers,
    }));
    if let Some(view) = a.view {
        scene.insert("view".into(), json!(view));
    }
    scene.insert(
        "provenance".into(),
        json!({
            "snapshotId": id, "status": snapshot["status"], "engine": snapshot["engine"],
            "statistics": statistics, "missing": missing, "assessments": assessments,
        }),
    );
    Ok(Built {
        scene: Value::Object(scene),
        snapshot,
        missing,
        statistics,
        assessments,
    })
}

fn snapshot_scene(session: &Session, id: &str, a: SceneArgs) -> Result<Built, String> {
    let (dir, snapshot) = session
        .snapshots
        .read(id)
        .map_err(|e| e.message().to_string())?;
    build_scene(id, &dir, snapshot, a)
}

// ---------------------------------------------------------------- 落盘与返回

struct Rendered {
    png: Vec<u8>,
    svg: String,
}

fn rasterize(svg: String) -> Result<Rendered, String> {
    Ok(Rendered {
        png: raster::png(&svg)?,
        svg,
    })
}

/// 高清 PNG、SVG 与 SceneSpec 落到工作目录的 visualizations/ 下，返回路径与 PNG 字节数。
fn save(session: &Session, png: &[u8], scene: &Value, svg: &str) -> Result<Value, String> {
    let root = session.work_dir().join("visualizations");
    std::fs::create_dir_all(&root).map_err(|e| format!("创建 {} 失败：{e}", root.display()))?;
    let base = root.join(crate::ulid::new());
    let file = |ext: &str| PathBuf::from(format!("{}{ext}", base.display()));
    let (image, scene_path, svg_path) = (file(".png"), file(".scene.json"), file(".svg"));
    super::artifacts::write_new(&image, png)?;
    super::artifacts::write_new(&scene_path, scene.to_string().as_bytes())?;
    super::artifacts::write_new(&svg_path, svg.as_bytes())?;
    let mut out = json!({
        "imagePath": image, "scenePath": scene_path, "svgPath": svg_path, "bytes": png.len(),
    });
    if !raster::fonts_available() {
        out["fontsUnavailable"] = json!(true);
    }
    Ok(out)
}

// ---------------------------------------------------------------- view_outputs

scene_input!(ViewOutputsInput {
    snapshot_id: String,
});

fn view_outputs(session: &Session, args: ViewOutputsInput, _: &Call) -> Outcome {
    let built = snapshot_scene(session, &args.snapshot_id, args.scene_args()?)?;
    let rendered = rasterize(render_svg(&built.scene)?)?;
    let mut details = json!({ "snapshotId": args.snapshot_id });
    merge(
        &mut details,
        save(session, &rendered.png, &built.scene, &rendered.svg)?,
    );
    merge(
        &mut details,
        json!({
            "missing": built.missing, "statistics": built.statistics,
            "assessments": built.assessments, "metadata": scene_metadata(&built.scene)?,
        }),
    );
    Ok(images(&[&rendered.png], details))
}

// ---------------------------------------------------------------- compare_views

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Side {
    snapshot_id: String,
    layers: Vec<LayerInput>,
}

#[derive(Deserialize, JsonSchema, Default, PartialEq)]
#[serde(rename_all = "kebab-case")]
enum Layout {
    #[default]
    SideBySide,
    Overlay,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CompareInput {
    a: Side,
    b: Side,
    frame: FrameInput,
    view: Option<ViewInput>,
    image_range: Option<[f64; 2]>,
    max_points: Option<NonZeroU32>,
    /// 默认 side-by-side；overlay 时 A 蓝 B 橙
    #[serde(default)]
    layout: Layout,
}

fn union(list: impl IntoIterator<Item = [f64; 4]>) -> Option<[f64; 4]> {
    list.into_iter().reduce(|a, b| {
        [
            a[0].min(b[0]),
            a[1].min(b[1]),
            a[2].max(b[2]),
            a[3].max(b[3]),
        ]
    })
}

fn compare_views(session: &Session, args: CompareInput, _: &Call) -> Outcome {
    fn args_of<'a>(
        args: &'a CompareInput,
        side: &'a Side,
        range: Option<[f64; 2]>,
    ) -> Result<SceneArgs<'a>, String> {
        SceneArgs::new(
            range,
            &args.frame,
            &side.layers,
            args.view.as_ref(),
            args.max_points,
        )
    }
    let build = |range: Option<[f64; 2]>| -> Result<(Built, Built), String> {
        Ok((
            snapshot_scene(
                session,
                &args.a.snapshot_id,
                args_of(&args, &args.a, range)?,
            )?,
            snapshot_scene(
                session,
                &args.b.snapshot_id,
                args_of(&args, &args.b, range)?,
            )?,
        ))
    };
    let (mut left, mut right) = build(args.image_range)?;
    if args.image_range.is_none() {
        let ranges: Vec<[f64; 2]> = left
            .statistics
            .iter()
            .chain(&right.statistics)
            .filter_map(|s| serde_json::from_value(s["range"].clone()).ok())
            .collect();
        if !ranges.is_empty() {
            let lo = ranges.iter().map(|r| r[0]).fold(f64::INFINITY, f64::min);
            let hi = ranges
                .iter()
                .map(|r| r[1])
                .fold(f64::NEG_INFINITY, f64::max);
            (left, right) = build(Some([lo, hi]))?;
        }
    }
    let identity = input_identity(&left.snapshot)?;
    if identity != input_identity(&right.snapshot)? {
        return Err("A/B 的输入不同，不是同一样本的对比".into());
    }
    let bounds = match args.view.as_ref().and_then(|v| v.bounds) {
        Some(b) => b,
        None => union([scene_bounds(&left.scene)?, scene_bounds(&right.scene)?])
            .unwrap_or([-1.0, -1.0, 1.0, 1.0]),
    };
    let overlay = args.layout == Layout::Overlay;
    let scenes: Vec<Value> = [&left.scene, &right.scene]
        .into_iter()
        .enumerate()
        .map(|(i, s)| {
            let tag = if i == 0 { "A" } else { "B" };
            let mut s = s.clone();
            s["title"] = json!(format!("{tag} · {}", as_text(&s["title"])));
            let mut view = object(&s["view"]);
            view.insert("bounds".into(), json!(bounds));
            s["view"] = Value::Object(view);
            if overlay {
                let color = if i == 0 { "#37aee0" } else { "#ed9b40" };
                for l in s["layers"].as_array_mut().into_iter().flatten() {
                    l["color"] = json!(color);
                }
            }
            s
        })
        .collect();
    let svg = if overlay {
        let mut merged = scenes[0].clone();
        let preview = preview_note(left.statistics.iter().chain(&right.statistics));
        merged["title"] = json!(format!("A / B · same input{preview}"));
        let mut notes = Vec::new();
        let mut layers = Vec::new();
        for (i, s) in scenes.iter().enumerate() {
            let tag = if i == 0 { "A" } else { "B" };
            for t in s["annotations"].as_array().into_iter().flatten() {
                notes.push(json!(format!("{tag} {}", as_text(t))));
            }
            for l in s["layers"].as_array().into_iter().flatten() {
                let mut l = l.clone();
                let name = l.get("label").filter(|v| !v.is_null()).unwrap_or(&l["id"]);
                l["label"] = json!(format!("{tag} {}", as_text(name)));
                l["id"] = json!(format!("{i}:{}", as_text(&l["id"])));
                layers.push(l);
            }
        }
        merged["annotations"] = Value::Array(notes);
        merged["layers"] = Value::Array(layers);
        render_svg(&merged)?
    } else {
        render_grid_svg(
            &scenes,
            &GridOptions {
                columns: Some(2.0),
                shared_bounds: Some(json!(true)),
                ..GridOptions::default()
            },
        )?
    };
    let rendered = rasterize(svg)?;
    let mut details =
        json!({ "a": args.a.snapshot_id, "b": args.b.snapshot_id, "inputIdentity": identity });
    merge(
        &mut details,
        save(session, &rendered.png, &Value::Array(scenes), &rendered.svg)?,
    );
    let pair = |f: fn(&Built) -> Value| json!({ "a": f(&left), "b": f(&right) });
    merge(
        &mut details,
        json!({
            "effectiveParams": pair(|b| b.snapshot["effectiveParams"].clone()),
            "summary": pair(|b| b.snapshot["summary"].clone()),
            "missing": pair(|b| json!(b.missing)),
            "statistics": pair(|b| json!(b.statistics)),
            "assessments": pair(|b| json!(b.assessments)),
            "bounds": bounds,
        }),
    );
    Ok(images(&[&rendered.png], details))
}

// ---------------------------------------------------------------- view_evaluation

#[derive(Deserialize, JsonSchema, Default, PartialEq, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum Order {
    Ascending,
    #[default]
    Descending,
}

scene_input!(ViewEvaluationInput {
    evaluation_id: String,
    /// 排序与指标图用的指标路径
    metric: Option<String>,
    /// 指标图的单位；不给时标 unspecified
    metric_unit: Option<String>,
    /// 给了就按相对它的绝对变化排序，并核对同一样本的输入身份
    baseline_evaluation_id: Option<String>,
    /// 基线取哪个参数组，默认 0
    #[serde(default)]
    baseline_param_set: u64,
    param_set: Option<u64>,
    #[serde(default)]
    failures_only: bool,
    sample: Option<String>,
    #[serde(default)]
    order: Order,
    #[serde(default)]
    offset: usize,
    /// 每页几个，默认 8
    limit: Option<NonZeroU32>,
});

fn view_evaluation(session: &Session, args: ViewEvaluationInput, _: &Call) -> Outcome {
    let scene_args = args.scene_args()?;
    let evaluations = &session.evaluations;
    let state = evaluations.load(&args.evaluation_id)?.state;
    let mut baseline: HashMap<String, Value> = HashMap::new();
    if let Some(base) = &args.baseline_evaluation_id {
        evaluations.load(base)?;
        each_row(&evaluations.dir(base)?.join("rows.jsonl"), |r, _| {
            if r["paramSet"] == args.baseline_param_set {
                baseline.insert(as_text(&r["sample"]), r.clone());
            }
        })?;
    }
    let mut rows = Vec::new();
    each_row(
        &evaluations.dir(&args.evaluation_id)?.join("rows.jsonl"),
        |r, _| {
            if args.param_set.is_none_or(|p| r["paramSet"] == p)
                && (!args.failures_only || row_failed(r))
                && args
                    .sample
                    .as_ref()
                    .is_none_or(|s| r["sample"] == s.as_str())
            {
                rows.push(r.clone());
            }
        },
    )?;
    let metric = args.metric.as_deref();
    let baseline_value = |r: &Value| -> Option<f64> {
        let m = metric?;
        row_metric(baseline.get(&as_text(&r["sample"]))?, m)
    };
    let score = |r: &Value| -> Option<f64> {
        let v = row_metric(r, metric?)?;
        if args.baseline_evaluation_id.is_none() {
            return Some(v);
        }
        Some((v - baseline_value(r)?).abs())
    };
    if metric.is_some() {
        rows.sort_by(|x, y| match (score(x), score(y)) {
            (None, None) => std::cmp::Ordering::Equal,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (Some(_), None) => std::cmp::Ordering::Less,
            (Some(u), Some(v)) => match args.order {
                Order::Ascending => u.total_cmp(&v),
                Order::Descending => v.total_cmp(&u),
            },
        });
    }
    let limit = args.limit.map_or(8, |n| n.get() as usize);
    let page: Vec<&Value> = rows.iter().skip(args.offset).take(limit).collect();
    let mut scenes = Vec::new();
    let mut entries = Vec::new();
    let unit = args
        .metric_unit
        .as_deref()
        .map_or_else(String::new, |u| format!(" {u}"));
    for row in &page {
        let title = format!(
            "{} · set {} · {}",
            as_text(&row["sample"]),
            as_text(&row["paramSet"]),
            as_text(&row["status"])
        );
        let mut entry = obj(json!({
            "sample": row["sample"], "paramSet": row["paramSet"],
            "snapshotId": row.get("snapshotId").cloned().unwrap_or(Value::Null),
            "status": row["status"], "summaryStatus": row["summaryStatus"],
            "quality": row["quality"], "metrics": row["metrics"], "sortValue": score(row),
        }));
        let note = match row["snapshotId"].as_str() {
            None => {
                let (missing, text) = match snapshot_error(row) {
                    Some(e) => (json!({ "reason": "snapshot_unavailable", "message": e }), e),
                    None => {
                        let text =
                            "snapshot_not_captured; explicitly run a new evaluation with capture";
                        (json!(text), text)
                    }
                };
                entry.insert("missing".into(), missing);
                Some(text.to_string())
            }
            Some(id) => match session.snapshots.read(id) {
                Err(e @ (SnapshotError::NotFound(_) | SnapshotError::Gone(_))) => {
                    entry.insert(
                        "missing".into(),
                        json!({
                            "reason": "snapshot_unavailable", "httpStatus": e.status(),
                            "message": e.message(),
                        }),
                    );
                    entry.insert("comparisonVerified".into(), json!(false));
                    Some(e.message().to_string())
                }
                Err(e) => return Err(e.message().to_string()),
                Ok((dir, snapshot)) => {
                    let mut built = build_scene(id, &dir, snapshot, scene_args)?;
                    built.scene["title"] = json!(title);
                    if let Some(m) = metric {
                        let value = row_metric(row, m);
                        let prior = baseline_value(row);
                        let delta = value.zip(prior).map(|(v, b)| v - b);
                        let mut note = format!(
                            "{m}: {}",
                            value.map_or_else(
                                || "unavailable".into(),
                                |v| display_number(&json!(v)) + &unit
                            )
                        );
                        if args.baseline_evaluation_id.is_some() {
                            note += &match delta {
                                None => " · delta unavailable".into(),
                                Some(d) => format!(
                                    " · delta {}{}{unit} (|delta| {}{unit})",
                                    if d > 0.0 { "+" } else { "" },
                                    display_number(&json!(d)),
                                    display_number(&json!(d.abs())),
                                ),
                            };
                        }
                        let mut notes = vec![json!(note)];
                        notes.extend(
                            built.scene["annotations"]
                                .as_array()
                                .cloned()
                                .unwrap_or_default(),
                        );
                        built.scene["annotations"] = Value::Array(notes);
                        built.scene["provenance"]["evaluationMetric"] = json!({
                            "path": m, "value": value, "unit": args.metric_unit,
                            "baselineValue": prior, "delta": delta, "sortValue": score(row),
                        });
                    }
                    if let Some(old_id) = baseline
                        .get(&as_text(&row["sample"]))
                        .and_then(|b| b["snapshotId"].as_str())
                    {
                        entry.insert("baselineSnapshotId".into(), json!(old_id));
                        match session.snapshots.read(old_id) {
                            Err(e @ (SnapshotError::NotFound(_) | SnapshotError::Gone(_))) => {
                                entry.insert(
                                    "baselineMissing".into(),
                                    json!({
                                        "reason": "snapshot_unavailable", "httpStatus": e.status(),
                                        "message": e.message(),
                                    }),
                                );
                                entry.insert("comparisonVerified".into(), json!(false));
                            }
                            Err(e) => return Err(e.message().to_string()),
                            Ok((_, old)) => {
                                if input_identity(&old)? != input_identity(&built.snapshot)? {
                                    return Err(format!(
                                        "{} 与基线的输入不同",
                                        as_text(&row["sample"])
                                    ));
                                }
                            }
                        }
                    }
                    scenes.push(built.scene);
                    entry.insert("missing".into(), json!(built.missing));
                    entry.insert("statistics".into(), json!(built.statistics));
                    entry.insert("assessments".into(), json!(built.assessments));
                    None
                }
            },
        };
        if let Some(note) = note {
            scenes.push(json!({
                "schemaVersion": 1, "title": title, "frame": args.frame, "layers": [],
                "annotations": [note],
                "provenance": { "snapshotId": row["snapshotId"], "missing": entry["missing"] },
            }));
        }
        entries.push(Value::Object(entry));
    }
    let shown = page.len();
    let mut details = json!({
        "evaluationId": args.evaluation_id, "status": state.status, "total": rows.len(),
        "offset": args.offset, "limit": limit,
        "nextOffset": if args.offset + shown < rows.len() { json!(args.offset + shown) } else { Value::Null },
        "metric": metric,
        "sortMeaning": if args.baseline_evaluation_id.is_some() { "absolute metric delta" } else { "metric value" },
        "entries": entries,
    });
    if scenes.is_empty() {
        return Ok(ok(details));
    }
    let populated = scenes
        .iter()
        .filter(|s| s["layers"].as_array().is_some_and(|l| !l.is_empty()))
        .map(scene_bounds)
        .collect::<Result<Vec<_>, _>>()?;
    let shared = match (args.view.as_ref().and_then(|v| v.bounds), union(populated)) {
        (Some(b), _) | (None, Some(b)) => json!(b),
        (None, None) => json!(true),
    };
    let grid = |width: Option<f64>, cell: Option<f64>, title: String| GridOptions {
        columns: Some(2.0),
        width,
        cell_height: cell,
        title: Some(json!(title)),
        shared_bounds: Some(shared.clone()),
    };
    let full = rasterize(render_grid_svg(
        &scenes,
        &grid(
            None,
            None,
            format!(
                "{} · {}-{}/{}",
                args.evaluation_id,
                args.offset + 1,
                args.offset + shown,
                rows.len()
            ),
        ),
    )?)?;
    merge(
        &mut details,
        save(session, &full.png, &Value::Array(scenes.clone()), &full.svg)?,
    );
    // 一页多于 8 格时给客户端的是缩小的预览，高清图在 imagePath
    let preview = if scenes.len() > 8 {
        rasterize(render_grid_svg(
            &scenes,
            &grid(
                Some(900.0),
                Some(220.0),
                format!("{} · preview", args.evaluation_id),
            ),
        )?)?
        .png
    } else {
        full.png
    };
    let Some(metric) = metric else {
        return Ok(images(&[&preview], details));
    };
    let points: Vec<Value> = page
        .iter()
        .enumerate()
        .filter_map(|(i, r)| score(r).map(|v| json!([args.offset + i + 1, v])))
        .collect();
    if points.is_empty() {
        return Ok(images(&[&preview], details));
    }
    let unit_name = args.metric_unit.as_deref().unwrap_or("unspecified");
    let frame = json!({
        "id": "evaluation-metric", "unit": unit_name, "axisUnits": ["rank", unit_name],
        "axes": ["sample rank", metric], "yDirection": "up",
    });
    let plot = json!({
        "schemaVersion": 1,
        "title": format!("{metric}{}", if args.baseline_evaluation_id.is_some() { " |delta|" } else { "" }),
        "frame": frame,
        "view": { "equalAspect": false },
        "layers": [{ "id": "metric", "frame": frame, "kind": "points", "points": points, "color": "#34b3e4" }],
        "provenance": { "evaluationId": args.evaluation_id, "entries": details["entries"] },
    });
    let rendered = rasterize(render_svg(&plot)?)?;
    details["metricPlot"] = save(session, &rendered.png, &plot, &rendered.svg)?;
    Ok(images(&[&rendered.png, &preview], details))
}

// ---------------------------------------------------------------- view_output_image

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct OutputRef {
    node_id: String,
    port: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ImageInput {
    run_id: String,
    node_id: String,
    port: String,
    /// 同一次运行的 overlay2d 输出，画在原图像素坐标上
    overlays: Option<Vec<OutputRef>>,
    /// 原图 [x, y, width, height]；返回 origin / pixelScale 供坐标换算
    roi: Option<[f64; 4]>,
    /// PNG 的长边上限（像素），16..=4096，默认 768
    max_edge: Option<u32>,
}

/// 一次运行的输出：先读快照，没有快照时读进程内保留的最近一次运行。
enum Source {
    Snapshot(PathBuf, Value),
    Live,
}

fn source_of(session: &Session, run_id: &str) -> Result<Source, String> {
    if !is_id(run_id) {
        return Err(format!("不是有效的 runId：{run_id}"));
    }
    match session.snapshots.read(run_id) {
        Ok((dir, snapshot)) => Ok(Source::Snapshot(dir, snapshot)),
        Err(SnapshotError::NotFound(_)) => Ok(Source::Live),
        Err(e) => Err(e.message().to_string()),
    }
}

impl Source {
    fn outputs(
        &self,
        session: &Session,
        run_id: &str,
        node_id: &str,
    ) -> Result<Vec<Value>, String> {
        match self {
            Source::Snapshot(_, snapshot) => Ok(snapshot["outputs"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|o| o["nodeId"] == node_id)
                .cloned()
                .collect()),
            Source::Live => {
                let core = core_ffi::core()?;
                session
                    .with_run(run_id, || {
                        core.output_info(run_id, node_id)
                            .map_err(|e| e.to_string())
                            .and_then(|raw| core_ffi::parse_core_json(&raw, "输出信息"))
                    })
                    .unwrap_or_else(|| {
                        Err(format!(
                            "没有运行 {run_id} 的快照，进程内也只保留最近一次运行"
                        ))
                    })
            }
        }
    }

    /// 第 `level` 级的整张图。快照里只存了原图，返回的级别以 `Raster::level` 为准。
    fn image(
        &self,
        session: &Session,
        run_id: &str,
        output: &Value,
        level: u32,
    ) -> Result<Raster, String> {
        match self {
            Source::Snapshot(dir, _) => {
                if let Some(m) = output.get("missing").filter(|m| !m.is_null()) {
                    return Err(format!("这个输出没有捕获进快照：{}", as_text(m)));
                }
                let path = output_file(dir, output)?;
                let bytes = std::fs::read(&path)
                    .map_err(|e| format!("读取 {} 失败：{e}", path.display()))?;
                Raster::decode(&bytes)
            }
            Source::Live => {
                let core = core_ffi::core()?;
                let node = output["nodeId"].as_str().unwrap_or_default();
                let port = output["port"].as_str().unwrap_or_default();
                session
                    .with_run(run_id, || {
                        core.output_image(run_id, node, port, level, 0, 0)
                            .map_err(|e| e.to_string())
                            .and_then(|view| Raster::of_view(&view))
                    })
                    .unwrap_or_else(|| Err(format!("运行 {run_id} 的结果已不在进程内")))
            }
        }
    }
}

fn view_output_image(session: &Session, args: ImageInput, _: &Call) -> Outcome {
    let max_edge = args.max_edge.unwrap_or(DEFAULT_IMAGE_EDGE);
    if !(16..=4096).contains(&max_edge) {
        return Err("maxEdge 要在 16 到 4096 之间".into());
    }
    let source = source_of(session, &args.run_id)?;
    let infos = source.outputs(session, &args.run_id, &args.node_id)?;
    let Some(info) = infos.iter().find(|o| o["port"] == args.port.as_str()) else {
        let ports: Vec<&Value> = infos.iter().map(|o| &o["port"]).collect();
        return Ok(bad(
            &format!("节点 {} 上没有输出端口 {}", args.node_id, args.port),
            json!({ "ports": ports }),
        ));
    };
    if info["type"] != "Image" {
        let hint = (info["type"] == "Tensor").then_some("在图里接 tensor.to_image 再看");
        return Ok(bad(
            &format!(
                "端口 {} 是 {}，不是 Image",
                args.port,
                as_text(&info["type"])
            ),
            json!({ "hint": hint }),
        ));
    }
    let mut info = info.clone();
    info["nodeId"] = json!(args.node_id);
    let full_w = info["value"]["width"].as_u64().unwrap_or(0) as u32;
    let full_h = info["value"]["height"].as_u64().unwrap_or(0) as u32;
    let level = if args.roi.is_some() {
        0
    } else {
        level_to_fit(full_w, full_h, max_edge)
    };
    let raster = source.image(session, &args.run_id, &info, level)?;
    let source_scale = source_scale(&info);
    let input_scale = f64::from(1u32 << raster.level) * source_scale;
    let (mut x0, mut y0, mut width, mut height) = (0, 0, raster.width, raster.height);
    if let Some([rx, ry, rw, rh]) = args.roi {
        if rx < 0.0 || ry < 0.0 || rw <= 0.0 || rh <= 0.0 {
            return Err("roi 是 [x, y, width, height]：x、y 非负，宽高为正".into());
        }
        let fit = |start: f64, extent: f64, size: u32| -> (u32, u32) {
            let first = (start / input_scale).floor() as i64;
            let end = (((start + extent) / input_scale).ceil() as i64).min(i64::from(size));
            let first = first.min(i64::from(size));
            (first as u32, (end - first).max(0) as u32)
        };
        (x0, width) = fit(rx, rw, raster.width);
        (y0, height) = fit(ry, rh, raster.height);
        if width == 0 || height == 0 {
            return Ok(bad("ROI 不在图像范围内", Value::Null));
        }
    }
    let crop = raster.crop(x0, y0, width, height);
    let picture = Picture::of(&crop, max_edge, None)?;
    let step = f64::from(Picture::step(&crop, max_edge));
    let origin = [f64::from(x0) * input_scale, f64::from(y0) * input_scale];
    let pixel_scale = step * input_scale;
    let frame = json!({ "id": "image", "unit": "px", "axes": ["u", "v"], "yDirection": "down" });
    let mut layers = vec![json!({
        "id": "image", "frame": frame, "kind": "image",
        "bounds": [0, 0, picture.width, picture.height], "dataUrl": picture.data_url()?,
    })];
    let mut labels = Vec::new();
    let mut items = 0usize;
    // 原图像素 → PNG 像素
    let transform = json!([
        1.0 / pixel_scale,
        0,
        0,
        1.0 / pixel_scale,
        -origin[0] / pixel_scale,
        -origin[1] / pixel_scale
    ]);
    for (index, r) in args.overlays.iter().flatten().enumerate() {
        let outputs = source.outputs(session, &args.run_id, &r.node_id)?;
        let Some(o) = outputs.iter().find(|o| o["port"] == r.port.as_str()) else {
            return Ok(bad(
                &format!("没有叠画输出 {}:{}", r.node_id, r.port),
                Value::Null,
            ));
        };
        let base = obj(json!({
            "id": format!("{}:{}:{index}", r.node_id, r.port),
            "label": format!("{}:{}", r.node_id, r.port),
            "frame": { "id": "image-source", "unit": "px", "axes": ["x", "y"], "yDirection": "down" },
            "color": PALETTE[index % PALETTE.len()],
            "transform": transform,
        }));
        let layer_list = overlay_layers(&o["value"], &base)
            .map_err(|_| "叠画必须是 frame=image 的 lyflow.overlay2d Record".to_string())?;
        for item in o["value"]["data"]["items"].as_array().into_iter().flatten() {
            if truthy_label(item) {
                let at = anchor(item);
                labels.push(json!({
                    "id": labels.len() + 1, "role": item["role"],
                    "text": if item["text"].is_null() { &item["label"] } else { &item["text"] },
                    "at": at,
                }));
            }
            items += 1;
        }
        layers.extend(layer_list);
        // 非文字项的说明画在它的锚点旁
        for (k, item) in o["value"]["data"]["items"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
        {
            let Some(text) = item["label"]
                .as_str()
                .filter(|t| !t.is_empty() && item["kind"] != "text")
            else {
                continue;
            };
            let mut label = base.clone();
            label.insert(
                "id".into(),
                json!(format!("{}-{k}-label", as_text(&base["id"]))),
            );
            label.insert("kind".into(), json!("text"));
            label.insert("position".into(), anchor(item));
            label.insert("text".into(), json!(text));
            layers.push(Value::Object(label));
        }
    }
    let scene = json!({ "schemaVersion": 1, "frame": frame, "layers": layers });
    let svg = render_overlay_svg(&scene, f64::from(picture.width), f64::from(picture.height))?;
    let rendered = rasterize(svg)?;
    let mut meta = json!({
        "runId": args.run_id, "nodeId": args.node_id, "port": args.port,
        "size": [f64::from(raster.full_width) * source_scale, f64::from(raster.full_height) * source_scale],
    });
    if source_scale > 1.0 {
        meta["previewScale"] = json!(source_scale);
    }
    merge(
        &mut meta,
        json!({
            "channels": raster.channels, "depth": raster.depth_name(),
            "shown": [picture.width, picture.height], "range": picture.range,
            "origin": origin, "pixelScale": [pixel_scale, pixel_scale],
            "overlayItems": items, "labels": labels,
            "note": "坐标：左上角原点、y 向下；原图像素 = origin + PNG 像素 × pixelScale。缩放仅用于展示。\
                     叠画的文字与说明画在图上，labels 列出带说明的项。",
        }),
    );
    Ok(images(&[&rendered.png], meta))
}

/// 叠画项的锚点：at、center、min，都没有时取第一个点。
fn anchor(item: &Value) -> Value {
    ["at", "center", "min"]
        .iter()
        .map(|k| &item[*k])
        .find(|v| !v.is_null())
        .cloned()
        .unwrap_or_else(|| item["points"][0].clone())
}

fn truthy_label(item: &Value) -> bool {
    item["kind"] == "text" || item["label"].as_str().is_some_and(|s| !s.is_empty())
}

// ---------------------------------------------------------------- 注册

fn saved_files() -> Value {
    json!({
        "imagePath": { "type": "string" }, "scenePath": { "type": "string" },
        "svgPath": { "type": "string" }, "bytes": { "type": "number" },
        "fontsUnavailable": { "type": "boolean" },
    })
}

fn with(mut base: Value, extra: Value) -> Value {
    merge(&mut base, extra);
    base
}

pub(crate) fn tools() -> Vec<Tool> {
    vec![
        Tool::new(
            "view_output_image",
            "把一张图像输出拿来看",
            "返回一张缩小的 PNG（MCP 的 image 内容）和一段元信息，让调用方真的看见中间结果：\
             二值化分得对不对、框落在哪里、推理的掩膜长什么样。先读这次运行的快照，没有快照时读进程内保留的最近一次运行。\
             u16 / f32 按这张图的有限值范围拉伸到 8 位（元信息里写明范围）。只收 Image 端口；张量先在图里接 tensor.to_image。\
             overlays 给出同一次运行的 overlay2d 输出，与图像一起画成 SVG 再栅格化，说明文字直接画在图上。",
            output(
                json!({
                    "runId": { "type": "string" }, "nodeId": { "type": "string" },
                    "port": { "type": "string" }, "size": { "type": "array" },
                    "previewScale": { "type": "number" }, "channels": { "type": "number" },
                    "depth": { "enum": ["u8", "u16", "f32"] }, "shown": { "type": "array" },
                    "range": { "type": "array" }, "origin": { "type": "array" }, "pixelScale": { "type": "array" },
                    "overlayItems": { "type": "number" }, "labels": { "type": "array" },
                    "note": { "type": "string" },
                }),
                &[
                    "runId",
                    "nodeId",
                    "port",
                    "size",
                    "channels",
                    "depth",
                    "shown",
                    "range",
                    "origin",
                    "pixelScale",
                    "overlayItems",
                    "labels",
                    "note",
                ],
            ),
            Effect::ReadOnly,
            view_output_image,
        ),
        Tool::new(
            "view_outputs",
            "从不可变运行快照出图",
            "从同次运行保存的点云、图像和实际几何输出原生渲染。必须声明坐标系、单位及投影轴；不重新执行或重新拟合。\
             缺失输出明确列出；预览运行里缩小过的图像按原图坐标画，statistics 带 previewScale。直接返回 PNG 与高清文件、SVG、SceneSpec 的路径。",
            output(
                with(
                    json!({
                        "snapshotId": { "type": "string" }, "missing": { "type": "array" },
                        "statistics": { "type": "array" }, "assessments": { "type": "array" },
                        "metadata": {},
                    }),
                    saved_files(),
                ),
                &[
                    "snapshotId",
                    "imagePath",
                    "scenePath",
                    "svgPath",
                    "bytes",
                    "missing",
                    "statistics",
                    "assessments",
                ],
            ),
            Effect::ReadOnly,
            view_outputs,
        ),
        Tool::new(
            "compare_views",
            "同输入快照 A/B 原生对比",
            "核对输入内容身份并使用统一坐标范围。a/b 的 layers 可以分别映射不同节点端口；几何从保存结果读取。\
             overlay 时 A 蓝 B 橙。",
            output(
                with(
                    json!({
                        "a": { "type": "string" }, "b": { "type": "string" },
                        "inputIdentity": { "type": "string" }, "effectiveParams": { "type": "object" },
                        "summary": { "type": "object" }, "missing": { "type": "object" },
                        "statistics": { "type": "object" }, "assessments": { "type": "object" },
                        "bounds": { "type": "array" },
                    }),
                    saved_files(),
                ),
                &[
                    "a",
                    "b",
                    "inputIdentity",
                    "imagePath",
                    "scenePath",
                    "svgPath",
                    "bytes",
                    "effectiveParams",
                    "summary",
                    "missing",
                    "statistics",
                    "assessments",
                    "bounds",
                ],
            ),
            Effect::ReadOnly,
            compare_views,
        ),
        Tool::new(
            "view_evaluation",
            "分页查看批量复测图像",
            "读取已有 eval 的逐样本快照，不补跑。按指标或相对基线的绝对变化排序，筛选失败、sample 与参数组；\
             PNG 缩略图及指标图保留 snapshotId 可下钻。",
            output(
                with(
                    json!({
                        "evaluationId": { "type": "string" }, "status": { "type": "string" },
                        "total": { "type": "number" }, "offset": { "type": "number" },
                        "limit": { "type": "number" }, "nextOffset": { "type": ["number", "null"] },
                        "metric": { "type": ["string", "null"] }, "sortMeaning": { "type": "string" },
                        "entries": { "type": "array" }, "metricPlot": { "type": "object" },
                    }),
                    saved_files(),
                ),
                &[
                    "evaluationId",
                    "status",
                    "total",
                    "offset",
                    "limit",
                    "nextOffset",
                    "metric",
                    "sortMeaning",
                    "entries",
                ],
            ),
            Effect::ReadOnly,
            view_evaluation,
        ),
    ]
}
