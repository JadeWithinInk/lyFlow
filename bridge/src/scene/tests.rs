use serde_json::{Value, json};

use super::*;

fn frame() -> Value {
    json!({ "id": "sensor", "unit": "mm", "axes": ["u", "h"], "yDirection": "down" })
}

/// 非有限点经 JSON 是 null（编辑器 JSON.stringify 的 NaN 就是它）。
fn scene() -> Value {
    json!({ "schemaVersion": 1, "frame": frame(), "layers": [{
        "id": "cloud", "kind": "points", "frame": frame(),
        "points": [[0, 0], [10, 20], [null, 2]], "totalPoints": 100,
    }]})
}

fn with_layer(patch: Value) -> Value {
    let mut s = scene();
    let layer = s["layers"][0].as_object_mut().unwrap();
    layer.extend(patch.as_object().unwrap().clone());
    s
}

#[test]
fn bounds_transforms_and_metadata() {
    assert_eq!(scene_bounds(&scene()).unwrap(), [-0.8, -0.8, 10.8, 20.8]);
    let meta = scene_metadata(&scene()).unwrap();
    assert_eq!(meta["layers"][0]["nonFinitePoints"], 1);
    assert_eq!(meta["layers"][0]["displayedPoints"], 2);
    let mut metric = with_layer(json!({ "points": [[0, 0.006], [19, 0.066]] }));
    metric["view"] = json!({ "equalAspect": false });
    let b = scene_bounds(&metric).unwrap();
    assert!(b[1] > 0.0 && b[3] < 0.07, "{b:?}");
    let other = json!({ "id": "sensor", "unit": "m", "axes": ["u", "h"], "yDirection": "down" });
    let err = render_svg(&with_layer(json!({ "frame": other }))).unwrap_err();
    assert!(err.contains("没有给出变换"), "{err}");
    let moved = scene_bounds(&with_layer(
        json!({ "frame": other, "transform": [2, 0, 0, 2, 1, 2] }),
    ))
    .unwrap();
    for (got, want) in moved.iter().zip([-0.6, 0.4, 22.6, 43.6]) {
        assert!((got - want).abs() < 1e-12, "{moved:?}");
    }
    let singular = scene_bounds(&with_layer(json!({ "transform": [0, 0, 0, 0, 0, 0] })));
    assert!(singular.unwrap_err().contains("奇异"));
    let mut reversed = scene();
    reversed["view"] = json!({ "bounds": [2, 0, 1, 0] });
    assert!(render_svg(&reversed).unwrap_err().contains("bounds"));
}

#[test]
fn svg_escaping_layers_grid_and_js_numbers() {
    let f = frame();
    let mut all = scene();
    all["title"] = json!("<script>");
    all["layers"].as_array_mut().unwrap().extend([
        json!({ "id": "fit", "kind": "circle", "frame": f, "center": [5, 10], "radius": 2 }),
        json!({ "id": "roi", "kind": "box", "frame": f, "bounds": [1, 2, 3, 4] }),
        json!({ "id": "measure", "kind": "segments", "frame": f, "segments": [[[1, 2], [3, 4]]] }),
        json!({ "id": "path", "kind": "polyline", "frame": f, "points": [[0, 0], [null, 1], [1, 1]] }),
        json!({ "id": "label", "kind": "text", "frame": f, "position": [2, 2], "text": "<b>" }),
    ]);
    let svg = render_svg(&all).unwrap();
    assert!(svg.contains("&lt;script&gt;") && svg.contains("&lt;b&gt;"));
    assert!(svg.contains("1 non-finite") && !svg.contains("NaN"));
    let mut empty = scene();
    empty["layers"] = json!([]);
    assert!(
        render_svg(&empty)
            .unwrap()
            .contains("No finite output data")
    );
    let mut annotated = all.clone();
    annotated["annotations"] = json!(["result = 1.2 mm"]);
    let options = GridOptions {
        shared_bounds: Some(json!(true)),
        ..GridOptions::default()
    };
    let cells = grid_scenes(&[scene(), annotated], &options).unwrap();
    assert_eq!(
        cells[0]["view"]["annotationRows"],
        cells[1]["view"]["annotationRows"]
    );
    assert_eq!(
        cells[0]["view"]["legendRows"],
        cells[1]["view"]["legendRows"]
    );
    let grid = render_grid_svg(&[scene(), all.clone()], &options).unwrap();
    assert!(grid.contains(r#"<svg x="800" y="0" "#) && grid.contains("url(#plot-1)"));
    let mut elsewhere = scene();
    elsewhere["frame"]["id"] = json!("other");
    let err = render_grid_svg(&[scene(), elsewhere], &options).unwrap_err();
    assert!(err.contains("坐标系完全相同"), "{err}");
    let px = json!({ "id": "image", "unit": "px", "axes": ["u", "v"], "yDirection": "down" });
    let remote = json!({ "schemaVersion": 1, "frame": px, "layers": [{
        "id": "image", "kind": "image", "frame": px, "bounds": [0, 0, 1, 1],
        "dataUrl": "https://example.com/image.png",
    }]});
    assert!(render_svg(&remote).unwrap_err().contains("data URL"));
    assert!(
        render_overlay_svg(&remote, 100.0, 80.0)
            .unwrap_err()
            .contains("data URL")
    );
    // 刻度是 Number(x.toPrecision(5))：JS 恰好一半时进位，Rust 的格式化取偶
    assert_eq!(js_num(to_precision(100.125, 5)), "100.13");
    assert_eq!(js_num(to_precision(12345.5, 5)), "12346");
    assert_eq!(js_num(to_precision(0.15, 1)), "0.1");
    assert_eq!(js_num(to_precision(99999.5, 5)), "100000");
    assert_eq!(js_num(1.5e-7), "1.5e-7");
    assert_eq!(js_num(-0.0), "0");
}
