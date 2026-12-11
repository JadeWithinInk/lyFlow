//! SceneSpec → SVG（ADR-0033 第 5 条）。编辑器（经 transport）、MCP 出图与 `lyflow render` 共用这一份。
//! 输入是 SceneSpec 的 JSON；数字按 JS 的 `String(number)` 写出，输出与原先的 JS 渲染器逐元素一致。

#[cfg(feature = "mcp")]
pub(crate) mod raster;
#[cfg(test)]
mod tests;

use std::f64::consts::PI;
use std::fmt::Write;

use serde::Deserialize;
use serde_json::{Value, json};

pub(crate) use crate::js_number::{js_num, to_precision};

pub(crate) type Bounds = [f64; 4];
type Point = [f64; 2];

const PALETTE: [&str; 6] = [
    "#2563eb", "#e65c20", "#188554", "#b633b8", "#d49b00", "#0094a8",
];
const KINDS: [&str; 7] = [
    "points", "polyline", "segments", "circle", "box", "text", "image",
];
/// 每个点一个 `<circle>`：两百万点的 SVG 已有上百 MB，再多宿主与栅格化都吃不消。
const MAX_POINTS: usize = 2_000_000;
const MAX_LAYERS: usize = 16384;
/// 像素叠画的位图面积上限：4096×4096。
const MAX_OVERLAY_PIXELS: f64 = 16_777_216.0;

/// 编辑器与 HTTP 宿主的渲染请求（docs/http-transport.md「出图」）。
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
pub enum RenderRequest {
    Scene {
        scene: Value,
    },
    Overlay {
        scene: Value,
        width: f64,
        height: f64,
    },
    Grid {
        scenes: Vec<Value>,
        #[serde(default)]
        options: GridOptions,
    },
}

impl RenderRequest {
    pub fn svg(&self) -> Result<String, String> {
        match self {
            RenderRequest::Scene { scene } => render_svg(scene),
            RenderRequest::Overlay {
                scene,
                width,
                height,
            } => render_overlay_svg(scene, *width, *height),
            RenderRequest::Grid { scenes, options } => render_grid_svg(scenes, options),
        }
    }
}

#[derive(Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GridOptions {
    pub columns: Option<f64>,
    pub width: Option<f64>,
    pub cell_height: Option<f64>,
    pub title: Option<Value>,
    /// `true`：取各场景范围的并集（坐标系必须相同）；`[x0,y0,x1,y1]`：直接用它。
    pub shared_bounds: Option<Value>,
}

// ---------------------------------------------------------------- JS 语义的小工具

/// `a ?? b` 的左边：缺字段与 null 都算没有。
fn get<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    v.get(key).filter(|x| !x.is_null())
}

fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|x| x != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `String(value)`。
pub(crate) fn js_string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => js_num(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => s.clone(),
        Value::Array(a) => a
            .iter()
            .map(|x| {
                if x.is_null() {
                    String::new()
                } else {
                    js_string(x)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

fn esc(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            c => out.push(c),
        }
    }
    out
}

/// 字符串长度按 UTF-16 码元算（与 JS 的 length 一致）。
fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn shorten(s: &str, count: i64) -> String {
    if (js_len(s) as i64) <= count {
        return s.to_string();
    }
    let keep = (count - 3).max(1) as usize;
    let mut used = 0;
    let mut out = String::new();
    for c in s.chars() {
        used += c.len_utf16();
        if used > keep {
            break;
        }
        out.push(c);
    }
    out + "..."
}

fn finite(v: Option<&Value>) -> Option<f64> {
    v.and_then(Value::as_f64).filter(|x| x.is_finite())
}

fn finite_point(p: &Value) -> Option<Point> {
    let a = p.as_array().filter(|a| a.len() >= 2)?;
    Some([finite(a.first())?, finite(a.get(1))?])
}

fn valid_bounds(b: Option<&Value>) -> Option<Bounds> {
    let a = b?.as_array().filter(|a| a.len() == 4)?;
    let b = [
        finite(a.first())?,
        finite(a.get(1))?,
        finite(a.get(2))?,
        finite(a.get(3))?,
    ];
    (b[2] >= b[0] && b[3] >= b[1]).then_some(b)
}

fn array(v: Option<&Value>) -> &[Value] {
    v.and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn local_color(c: &str) -> bool {
    let lower = c.to_ascii_lowercase();
    if let Some(hex) = lower.strip_prefix('#') {
        return (3..=8).contains(&hex.len()) && hex.bytes().all(|b| b.is_ascii_hexdigit());
    }
    if !lower.is_empty() && lower.bytes().all(|b| b.is_ascii_lowercase()) {
        return true;
    }
    let inner = lower
        .strip_prefix("rgba(")
        .or_else(|| lower.strip_prefix("rgb("))
        .and_then(|r| r.strip_suffix(')'));
    inner.is_some_and(|s| {
        !s.is_empty()
            && s.bytes().all(|b| {
                b.is_ascii_digit() || matches!(b, b'.' | b',' | b'%' | b' ' | b'\t' | b'+' | b'-')
            })
    })
}

fn embedded_image(url: &str) -> bool {
    ["png", "jpeg", "webp"].iter().any(|kind| {
        url.strip_prefix(&format!("data:image/{kind};base64,"))
            .is_some_and(|data| {
                !data.is_empty()
                    && data
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
            })
    })
}

// ---------------------------------------------------------------- 校验

fn check_frame(f: Option<&Value>) -> Result<(), String> {
    let ok = f.is_some_and(|f| {
        truthy(f.get("id"))
            && truthy(f.get("unit"))
            && f["axes"].as_array().is_some_and(|a| {
                a.len() == 2 && a.iter().all(|x| x.as_str().is_some_and(|s| !s.is_empty()))
            })
            && matches!(f["yDirection"].as_str(), Some("up" | "down"))
    });
    if ok {
        Ok(())
    } else {
        Err("必须显式给出坐标系 frame 的 id、unit、axes 与 yDirection".into())
    }
}

fn layer_name(l: &Value) -> String {
    l.get("id").map_or_else(|| "undefined".into(), js_string)
}

/// 场景的合法性：坐标系、颜色、预算、变换、图层种类与各种类的必填几何。
fn check(scene: &Value) -> Result<(), String> {
    if scene["schemaVersion"] != 1 || !scene["layers"].is_array() {
        return Err("不是合法的 SceneSpec".into());
    }
    check_frame(scene.get("frame"))?;
    let layers = array(scene.get("layers"));
    if layers.len() > MAX_LAYERS {
        return Err(format!("场景图层超过 {MAX_LAYERS} 个"));
    }
    if truthy(scene.get("view").and_then(|v| v.get("bounds")))
        && valid_bounds(scene["view"].get("bounds")).is_none()
    {
        return Err("view.bounds 不合法".into());
    }
    let frame = &scene["frame"];
    let mut budget = 0usize;
    for l in layers {
        for c in l.get("color").into_iter().chain(array(l.get("colors"))) {
            if !local_color(&js_string(c)) {
                return Err("颜色必须是本地的 CSS 颜色值".into());
            }
        }
        budget += array(l.get("points")).len() + array(l.get("segments")).len() * 2;
        if budget > MAX_POINTS {
            return Err(format!("场景点数超过 {MAX_POINTS}"));
        }
        check_frame(l.get("frame"))?;
        let lf = &l["frame"];
        let same = lf["axes"] == frame["axes"]
            && lf["id"] == frame["id"]
            && lf["unit"] == frame["unit"]
            && lf.get("axisUnits") == frame.get("axisUnits")
            && lf["yDirection"] == frame["yDirection"];
        let name = layer_name(l);
        let has_transform = truthy(l.get("transform"));
        if !same && !has_transform {
            return Err(format!("图层 {name}：坐标系不同又没有给出变换"));
        }
        if has_transform {
            let t = layer_transform(l).ok_or_else(|| format!("图层 {name}：变换不合法"))?;
            if (t[0] * t[3] - t[1] * t[2]).abs() < 1e-15 {
                return Err(format!("图层 {name}：变换奇异"));
            }
        }
        let kind = l["kind"].as_str().unwrap_or_default();
        if !KINDS.contains(&kind) {
            return Err(format!("不支持的图层种类 {}", js_string(&l["kind"])));
        }
        if kind == "circle"
            && (l.get("center").and_then(finite_point).is_none()
                || !finite(l.get("radius")).is_some_and(|r| r >= 0.0))
        {
            return Err(format!("图层 {name}：圆不合法"));
        }
        if (kind == "box" || kind == "image") && valid_bounds(l.get("bounds")).is_none() {
            return Err(format!("图层 {name}：bounds 不合法"));
        }
        if kind == "image" && !l["dataUrl"].as_str().is_some_and(embedded_image) {
            return Err("图像必须是内嵌的 PNG/JPEG/WebP data URL".into());
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- 几何

/// 合法的六元仿射 `[a,b,c,d,e,f]`；没有（或为假值）时是 None。
fn layer_transform(l: &Value) -> Option<[f64; 6]> {
    let a = l.get("transform")?.as_array().filter(|a| a.len() == 6)?;
    let mut t = [0.0; 6];
    for (slot, v) in t.iter_mut().zip(a) {
        *slot = finite(Some(v))?;
    }
    Some(t)
}

fn apply(t: Option<&[f64; 6]>, p: Point) -> Point {
    match t {
        Some(t) => [
            t[0] * p[0] + t[2] * p[1] + t[4],
            t[1] * p[0] + t[3] * p[1] + t[5],
        ],
        None => p,
    }
}

/// 圆按 72 段折线画，首尾相接。
fn circle_points(center: Point, r: f64) -> Vec<Option<Point>> {
    let mut q: Vec<Option<Point>> = (0..72)
        .map(|i| {
            let t = (f64::from(i) * PI) / 36.0;
            Some([center[0] + r * t.cos(), center[1] + r * t.sin()])
        })
        .collect();
    q.push(q[0]);
    q
}

/// 图层的折线：None 是非有限点（断开处）。
fn paths(l: &Value) -> Vec<Vec<Option<Point>>> {
    let pts = |list: &[Value]| list.iter().map(finite_point).collect::<Vec<_>>();
    match l["kind"].as_str().unwrap_or_default() {
        "circle" => {
            let center = l.get("center").and_then(finite_point).unwrap_or([0.0, 0.0]);
            vec![circle_points(
                center,
                finite(l.get("radius")).unwrap_or(0.0),
            )]
        }
        "segments" => array(l.get("segments"))
            .iter()
            .map(|s| pts(array(Some(s))))
            .collect(),
        "box" | "image" => {
            let [a, b, c, d] = valid_bounds(l.get("bounds")).unwrap_or([0.0; 4]);
            vec![vec![
                Some([a, b]),
                Some([c, b]),
                Some([c, d]),
                Some([a, d]),
                Some([a, b]),
            ]]
        }
        "text" => vec![vec![l.get("position").and_then(finite_point)]],
        _ => vec![pts(array(l.get("points")))],
    }
}

/// 场景范围 `[x0,y0,x1,y1]`：view.bounds 优先，否则是全部有限点的包围盒外扩 4%。
pub(crate) fn scene_bounds(scene: &Value) -> Result<Bounds, String> {
    check(scene)?;
    if let Some(b) = valid_bounds(scene.get("view").and_then(|v| v.get("bounds"))) {
        return Ok(b);
    }
    let mut b = [
        f64::INFINITY,
        f64::INFINITY,
        f64::NEG_INFINITY,
        f64::NEG_INFINITY,
    ];
    for l in array(scene.get("layers")) {
        let t = layer_transform(l);
        for path in paths(l) {
            for p in path.into_iter().flatten() {
                let [x, y] = apply(t.as_ref(), p);
                if !x.is_finite() || !y.is_finite() {
                    continue;
                }
                b = [b[0].min(x), b[1].min(y), b[2].max(x), b[3].max(y)];
            }
        }
    }
    if !b.iter().all(|v| v.is_finite()) {
        return Ok([-1.0, -1.0, 1.0, 1.0]);
    }
    let or = |v: f64, other: f64| if v == 0.0 || v.is_nan() { other } else { v };
    let size = or((b[2] - b[0]).max(b[3] - b[1]), 1.0);
    let free = scene["view"]["equalAspect"] == false;
    let pad_x = if free {
        or(or(b[2] - b[0], b[0].abs()), 1.0)
    } else {
        size
    } * 0.04;
    let pad_y = if free {
        or(or(b[3] - b[1], b[1].abs()), 1.0)
    } else {
        size
    } * 0.04;
    Ok([b[0] - pad_x, b[1] - pad_y, b[2] + pad_x, b[3] + pad_y])
}

/// 出图的元信息：范围、坐标系、来源，以及每层显示了多少点、有多少非有限点。
#[cfg(any(feature = "mcp", test))]
pub(crate) fn scene_metadata(scene: &Value) -> Result<Value, String> {
    let bounds = scene_bounds(scene)?;
    let mut out = serde_json::Map::new();
    out.insert("bounds".into(), json!(bounds));
    out.insert("frame".into(), scene["frame"].clone());
    for key in ["provenance", "annotations"] {
        if let Some(v) = scene.get(key) {
            out.insert(key.into(), v.clone());
        }
    }
    out.insert(
        "equalAspect".into(),
        json!(scene["view"]["equalAspect"] != false),
    );
    let layers: Vec<Value> = array(scene.get("layers"))
        .iter()
        .map(|l| {
            let mut m = serde_json::Map::new();
            for key in ["id", "source", "missing"] {
                if let Some(v) = l.get(key) {
                    m.insert(key.into(), v.clone());
                }
            }
            let points = array(l.get("points"));
            let shown = points.iter().filter(|p| finite_point(p).is_some()).count();
            if l["kind"] == "points" {
                m.insert("displayedPoints".into(), json!(shown));
            }
            if let Some(v) = l.get("totalPoints") {
                m.insert("totalPoints".into(), v.clone());
            }
            if l["kind"] == "points" {
                m.insert("nonFinitePoints".into(), json!(points.len() - shown));
            }
            Value::Object(m)
        })
        .collect();
    out.insert("layers".into(), Value::Array(layers));
    Ok(Value::Object(out))
}

// ---------------------------------------------------------------- 渲染

fn dimensions(scene: &Value) -> Result<(f64, f64), String> {
    let view = &scene["view"];
    let pick = |key: &str, default: f64| get(view, key).map_or(Some(default), Value::as_f64);
    match (pick("width", 1100.0), pick("height", 700.0)) {
        (Some(w), Some(h))
            if w.fract() == 0.0
                && h.fract() == 0.0
                && (200.0..=8192.0).contains(&w)
                && (160.0..=8192.0).contains(&h) =>
        {
            Ok((w, h))
        }
        _ => Err("图像尺寸必须是 200×160 到 8192×8192 之间的整数".into()),
    }
}

fn number_or(v: Option<&Value>, default: f64) -> f64 {
    v.and_then(Value::as_f64).unwrap_or(default)
}

/// 带坐标轴、网格、图例的场景图。
pub(crate) fn render_svg(scene: &Value) -> Result<String, String> {
    render_cell(scene, "plot", None)
}

fn render_cell(scene: &Value, clip: &str, at: Option<(f64, f64)>) -> Result<String, String> {
    let b = scene_bounds(scene)?;
    let (w, h) = dimensions(scene)?;
    let n = js_num;
    let view = &scene["view"];
    let layers = array(scene.get("layers"));
    let legend_rows = number_or(get(view, "legendRows"), (layers.len() as f64 / 3.0).ceil());
    let legend = legend_rows.min(8.0) * 19.0;
    let bottom = 65.0 + legend;
    let left = 85.0;
    let annotation_rows = get(view, "annotationRows").map_or_else(
        || array(scene.get("annotations")).len() as f64,
        |v| v.as_f64().unwrap_or(0.0),
    );
    let top = 55.0 + annotation_rows.min(8.0) * 16.0;
    let pw = w - left - 35.0;
    let ph = (h - top - bottom).max(30.0);
    let scale = (pw / (b[2] - b[0]).max(1e-12)).min(ph / (b[3] - b[1]).max(1e-12));
    let free = view["equalAspect"] == false;
    let scale_x = if free {
        pw / (b[2] - b[0]).max(1e-12)
    } else {
        scale
    };
    let scale_y = if free {
        ph / (b[3] - b[1]).max(1e-12)
    } else {
        scale
    };
    let cx = (b[0] + b[2]) / 2.0;
    let cy = (b[1] + b[3]) / 2.0;
    let flip = if scene["frame"]["yDirection"] == "down" {
        1.0
    } else {
        -1.0
    };
    let project = |[x, y]: Point| -> Point {
        [
            left + pw / 2.0 + (x - cx) * scale_x,
            top + ph / 2.0 + (y - cy) * scale_y * flip,
        ]
    };
    let mut s = String::new();
    let title = get(scene, "title").map_or_else(|| "LyFlow output".into(), js_string);
    let _ = write!(
        s,
        r##"<rect width="{w}" height="{h}" fill="#ffffff"/><text x="24" y="30" font-size="18" font-weight="600">{title}</text><defs><clipPath id="{clip}"><rect x="{left}" y="{top}" width="{pw}" height="{ph}"/></clipPath></defs>"##,
        w = n(w),
        h = n(h),
        title = esc(&shorten(&title, ((w - 48.0) / 10.0).floor() as i64)),
        left = n(left),
        top = n(top),
        pw = n(pw),
        ph = n(ph),
    );
    for (i, a) in array(scene.get("annotations")).iter().take(8).enumerate() {
        let _ = write!(
            s,
            r#"<text x="24" y="{}" font-size="12">{}</text>"#,
            n(48.0 + i as f64 * 16.0),
            esc(&shorten(&js_string(a), ((w - 48.0) / 7.0).floor() as i64)),
        );
    }
    for i in 0..=5 {
        let i = f64::from(i);
        let x = b[0] + ((b[2] - b[0]) * i) / 5.0;
        let y = b[1] + ((b[3] - b[1]) * i) / 5.0;
        let px = project([x, cy])[0];
        let py = project([cx, y])[1];
        let _ = write!(
            s,
            r##"<path d="M{px},{top}V{bottom_edge}M{left},{py}H{right}" stroke="#e8edf3"/><text x="{px}" y="{tick_y}" text-anchor="middle" font-size="11">{tx}</text><text x="{tick_x}" y="{py4}" text-anchor="end" font-size="11">{ty}</text>"##,
            px = n(px),
            top = n(top),
            bottom_edge = n(top + ph),
            left = n(left),
            py = n(py),
            right = n(left + pw),
            tick_y = n(top + ph + 20.0),
            tx = n(to_precision(x, 5)),
            tick_x = n(left - 8.0),
            py4 = n(py + 4.0),
            ty = n(to_precision(y, 5)),
        );
    }
    let frame = &scene["frame"];
    let unit_of = |i: usize| {
        frame
            .get("axisUnits")
            .and_then(|u| u.get(i))
            .filter(|v| !v.is_null())
            .map_or_else(|| js_string(&frame["unit"]), js_string)
    };
    let _ = write!(
        s,
        r##"<rect x="{left}" y="{top}" width="{pw}" height="{ph}" fill="none" stroke="#aab5c4"/><text x="{mid_x}" y="{label_y}" text-anchor="middle" font-size="12">{ax0} ({u0})</text><text x="18" y="{mid_y}" transform="rotate(-90 18 {mid_y})" text-anchor="middle" font-size="12">{ax1} ({u1})</text><g clip-path="url(#{clip})">"##,
        left = n(left),
        top = n(top),
        pw = n(pw),
        ph = n(ph),
        mid_x = n(left + pw / 2.0),
        label_y = n(top + ph + 40.0),
        ax0 = esc(&js_string(&frame["axes"][0])),
        u0 = esc(&unit_of(0)),
        mid_y = n(top + ph / 2.0),
        ax1 = esc(&js_string(&frame["axes"][1])),
        u1 = esc(&unit_of(1)),
    );
    for (i, l) in layers.iter().enumerate() {
        let fallback = PALETTE[i % PALETTE.len()];
        let color = get(l, "color").map_or_else(|| fallback.to_string(), js_string);
        let t = layer_transform(l);
        let project_layer = |p: Point| project(apply(t.as_ref(), p));
        let opacity = finite(l.get("opacity")).map_or(1.0, |o| o.clamp(0.0, 1.0));
        let width = finite(l.get("lineWidth")).map_or(1.7, |v| v.clamp(0.1, 20.0));
        let _ = write!(
            s,
            r#"<g opacity="{}" stroke="{}" fill="none" stroke-width="{}">"#,
            n(opacity),
            esc(&color),
            n(width),
        );
        match l["kind"].as_str().unwrap_or_default() {
            "image" => {
                let [x0, y0, x1, y1] = valid_bounds(l.get("bounds")).unwrap_or([0.0; 4]);
                let p = project_layer([x0, y0]);
                let q = project_layer([x1, y0]);
                let r = project_layer([x0, y1]);
                let _ = write!(
                    s,
                    r#"<image href="{}" width="1" height="1" preserveAspectRatio="none" transform="matrix({} {} {} {} {} {})"/>"#,
                    l["dataUrl"].as_str().unwrap_or_default(),
                    n(q[0] - p[0]),
                    n(q[1] - p[1]),
                    n(r[0] - p[0]),
                    n(r[1] - p[1]),
                    n(p[0]),
                    n(p[1]),
                );
            }
            "text" => {
                if let Some(p) = l.get("position").and_then(finite_point) {
                    let [x, y] = project_layer(p);
                    let _ = write!(
                        s,
                        r#"<text x="{}" y="{}" fill="{}" stroke="none" font-size="12">{}</text>"#,
                        n(x),
                        n(y),
                        esc(&color),
                        esc(&get(l, "text").map_or_else(String::new, js_string)),
                    );
                }
            }
            "points" => {
                let radius = finite(l.get("radius")).map_or(1.5, |r| r.clamp(0.2, 20.0));
                let colors = l.get("colors");
                for (k, p) in array(l.get("points")).iter().enumerate() {
                    let Some(p) = finite_point(p) else {
                        continue;
                    };
                    let [x, y] = project_layer(p);
                    let fill = colors
                        .and_then(|c| c.get(k))
                        .filter(|c| !c.is_null())
                        .map_or_else(|| color.clone(), js_string);
                    let _ = write!(
                        s,
                        r#"<circle cx="{}" cy="{}" r="{}" fill="{}" stroke="none"/>"#,
                        n(x),
                        n(y),
                        n(radius),
                        esc(&fill),
                    );
                }
            }
            _ => {
                let closed = truthy(l.get("closed"));
                for points in paths(l) {
                    let d = path_data(&points, closed, project_layer, 0.0);
                    let _ = write!(s, r#"<path d="{d}"/>"#);
                }
            }
        }
        s.push_str("</g>");
    }
    s.push_str("</g>");
    if !layers
        .iter()
        .any(|l| paths(l).iter().any(|p| p.iter().any(Option::is_some)))
    {
        let _ = write!(
            s,
            r##"<text x="{}" y="{}" text-anchor="middle" fill="#a13b22">No finite output data</text>"##,
            n(left + pw / 2.0),
            n(top + ph / 2.0),
        );
    }
    for (i, l) in layers.iter().take(24).enumerate() {
        let x = 24.0 + ((i % 3) as f64 * (w - 48.0)) / 3.0;
        let y = h - legend + (i / 3) as f64 * 19.0;
        let points = array(l.get("points"));
        let shown = points.iter().filter(|p| finite_point(p).is_some()).count();
        let counts = if l["kind"] == "points" {
            let total = get(l, "totalPoints").map_or_else(|| points.len().to_string(), js_string);
            format!(" ({shown}/{total})")
        } else {
            String::new()
        };
        let bad = points.len() - shown;
        let name = get(l, "label")
            .or_else(|| l.get("id"))
            .map_or_else(|| "undefined".into(), js_string);
        let room = ((w - 48.0) / 3.0 / 6.0).floor() as i64 - js_len(&counts) as i64 - 8;
        let mut text = shorten(&name, room.max(8)) + &counts;
        if bad > 0 {
            let _ = write!(text, " | {bad} non-finite");
        }
        if truthy(l.get("missing")) {
            text.push_str(" | MISSING");
        }
        let fill =
            get(l, "color").map_or_else(|| PALETTE[i % PALETTE.len()].to_string(), js_string);
        let _ = write!(
            s,
            r#"<text x="{}" y="{}" fill="{}" font-size="11">{}</text>"#,
            n(x),
            n(y),
            esc(&fill),
            esc(&text),
        );
    }
    let position = at.map_or_else(String::new, |(x, y)| {
        format!(r#"x="{}" y="{}" "#, n(x), n(y))
    });
    Ok(format!(
        r##"<svg {position}xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}" font-family="Arial, sans-serif" fill="#253247">{s}</svg>"##,
        w = n(w),
        h = n(h),
    ))
}

/// 折线的 `d`：非有限点处断开；`closed` 且没有断点时补 Z。
fn path_data(
    points: &[Option<Point>],
    closed: bool,
    project: impl Fn(Point) -> Point,
    offset: f64,
) -> String {
    let mut d = String::new();
    let mut broken = true;
    for p in points {
        let Some(p) = p else {
            broken = true;
            continue;
        };
        let [x, y] = project(*p);
        let _ = write!(
            d,
            "{}{},{}",
            if broken { 'M' } else { 'L' },
            js_num(x + offset),
            js_num(y + offset)
        );
        broken = false;
    }
    if closed && points.iter().all(Option::is_some) {
        d.push('Z');
    }
    d
}

/// 画在图像像素坐标上的叠画层（不带坐标轴），`width`×`height` 是底图尺寸。
pub(crate) fn render_overlay_svg(scene: &Value, width: f64, height: f64) -> Result<String, String> {
    check(scene)?;
    let int = |v: f64| v.fract() == 0.0 && v >= 1.0;
    if scene["frame"]["unit"] != "px"
        || scene["frame"]["yDirection"] != "down"
        || !int(width)
        || !int(height)
        || width * height > MAX_OVERLAY_PIXELS
    {
        return Err(format!(
            "像素叠画要求图像坐标系（unit=px、yDirection=down），底图不超过 {MAX_OVERLAY_PIXELS} 像素"
        ));
    }
    let n = js_num;
    let mut s = String::new();
    for l in array(scene.get("layers")) {
        let color = get(l, "color").map_or_else(|| "#5ec9d8".to_string(), js_string);
        let t = layer_transform(l);
        let _ = write!(
            s,
            r#"<g data-instance-id="{}" stroke="{}" fill="none" stroke-width="{}" opacity="{}">"#,
            esc(&get(l, "instanceId").map_or_else(String::new, js_string)),
            esc(&color),
            n(finite(l.get("lineWidth")).map_or(2.0, |v| v.clamp(0.1, 20.0))),
            n(finite(l.get("opacity")).map_or(1.0, |o| o.clamp(0.0, 1.0))),
        );
        match l["kind"].as_str().unwrap_or_default() {
            "image" => {
                let [x0, y0, x1, y1] = valid_bounds(l.get("bounds")).unwrap_or([0.0; 4]);
                let _ = write!(
                    s,
                    r#"<image href="{}" x="{}" y="{}" width="{}" height="{}" preserveAspectRatio="none"/>"#,
                    l["dataUrl"].as_str().unwrap_or_default(),
                    n(x0),
                    n(y0),
                    n(x1 - x0),
                    n(y1 - y0),
                );
            }
            "text" => {
                let p = array(l.get("position"));
                let raw = [0, 1].map(|i| p.get(i).and_then(Value::as_f64).unwrap_or(f64::NAN));
                let [x, y] = apply(t.as_ref(), raw);
                let _ = write!(
                    s,
                    r#"<text x="{}" y="{}" fill="{}" stroke="none" font-family="sans-serif" font-size="12">{}</text>"#,
                    n(x + 0.5),
                    n(y + 0.5),
                    esc(&color),
                    esc(&get(l, "text").map_or_else(String::new, js_string)),
                );
            }
            "points" => {
                let colors = l.get("colors");
                for (k, p) in array(l.get("points")).iter().enumerate() {
                    let Some(p) = finite_point(p) else {
                        continue;
                    };
                    let [x, y] = apply(t.as_ref(), p);
                    let fill = colors
                        .and_then(|c| c.get(k))
                        .filter(|c| !c.is_null())
                        .map_or_else(|| color.clone(), js_string);
                    let _ = write!(
                        s,
                        r#"<circle cx="{}" cy="{}" r="1" fill="{}" stroke="none"/>"#,
                        n(x + 0.5),
                        n(y + 0.5),
                        esc(&fill),
                    );
                }
            }
            _ => {
                let closed = truthy(l.get("closed"));
                for points in paths(l) {
                    let d = path_data(&points, closed, |p| apply(t.as_ref(), p), 0.5);
                    let _ = write!(s, r#"<path d="{d}"/>"#);
                }
            }
        }
        s.push_str("</g>");
    }
    Ok(format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}">{s}</svg>"#,
        w = n(width),
        h = n(height),
    ))
}

struct Grid {
    columns: f64,
    width: f64,
    cell_width: f64,
    cell_height: f64,
    header: f64,
    height: f64,
}

fn grid_layout(count: usize, options: &GridOptions) -> Result<Grid, String> {
    if count == 0 || count > 100 {
        return Err("网格要 1 到 100 个场景".into());
    }
    let columns = options.columns.unwrap_or((count as f64).min(2.0));
    let width = options.width.unwrap_or(1600.0);
    let cell_height = options.cell_height.unwrap_or(500.0);
    let int = |v: f64, lo: f64, hi: f64| v.fract() == 0.0 && (lo..=hi).contains(&v);
    if !int(columns, 1.0, 8.0) || !int(width, 400.0, 8192.0) || !int(cell_height, 160.0, 2048.0) {
        return Err("网格尺寸不合法".into());
    }
    let header = if truthy(options.title.as_ref()) {
        45.0
    } else {
        0.0
    };
    let height = header + (count as f64 / columns).ceil() * cell_height;
    if height > 32768.0 {
        return Err("网格太高，请分页".into());
    }
    Ok(Grid {
        columns,
        width,
        cell_width: (width / columns).floor(),
        cell_height,
        header,
        height,
    })
}

/// 网格里的各格：统一尺寸、注释与图例行数，按需共享坐标范围。
pub(crate) fn grid_scenes(scenes: &[Value], options: &GridOptions) -> Result<Vec<Value>, String> {
    let grid = grid_layout(scenes.len(), options)?;
    let mut bounds = options
        .shared_bounds
        .as_ref()
        .filter(|b| b.is_array())
        .cloned();
    if options.shared_bounds.as_ref() == Some(&Value::Bool(true)) {
        if scenes.iter().any(|s| s["frame"] != scenes[0]["frame"]) {
            return Err("共享坐标范围要求各场景的坐标系完全相同".into());
        }
        let mut union = scene_bounds(&scenes[0])?;
        for s in &scenes[1..] {
            let b = scene_bounds(s)?;
            union = [
                union[0].min(b[0]),
                union[1].min(b[1]),
                union[2].max(b[2]),
                union[3].max(b[3]),
            ];
        }
        bounds = Some(json!(union));
    }
    let annotation_rows = scenes
        .iter()
        .map(|s| array(s.get("annotations")).len())
        .max()
        .unwrap_or(0);
    let legend_rows = scenes
        .iter()
        .map(|s| array(s.get("layers")).len().div_ceil(3))
        .max()
        .unwrap_or(0);
    Ok(scenes
        .iter()
        .map(|s| {
            let mut s = s.clone();
            let mut view = s
                .get("view")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            if let Some(b) = &bounds {
                view.insert("bounds".into(), b.clone());
            }
            view.insert("width".into(), json!(grid.cell_width));
            view.insert("height".into(), json!(grid.cell_height));
            view.insert("annotationRows".into(), json!(annotation_rows));
            view.insert("legendRows".into(), json!(legend_rows));
            if let Some(o) = s.as_object_mut() {
                o.insert("view".into(), Value::Object(view));
            }
            s
        })
        .collect())
}

/// 多个场景排成网格，可带总标题。
pub(crate) fn render_grid_svg(scenes: &[Value], options: &GridOptions) -> Result<String, String> {
    let prepared = grid_scenes(scenes, options)?;
    let grid = grid_layout(scenes.len(), options)?;
    let columns = grid.columns as usize;
    let mut items = String::new();
    for (i, s) in prepared.iter().enumerate() {
        let x = (i % columns) as f64 * grid.cell_width;
        let y = grid.header + (i / columns) as f64 * grid.cell_height;
        items += &render_cell(s, &format!("plot-{i}"), Some((x, y)))?;
    }
    let title = if truthy(options.title.as_ref()) {
        format!(
            r#"<text x="24" y="29" font-size="20">{}</text>"#,
            esc(&js_string(options.title.as_ref().unwrap_or(&Value::Null)))
        )
    } else {
        String::new()
    };
    Ok(format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="{}" height="{}" font-family="Arial, sans-serif"><rect width="100%" height="100%" fill="white"/>{title}{items}</svg>"#,
        js_num(grid.width),
        js_num(grid.height),
    ))
}
