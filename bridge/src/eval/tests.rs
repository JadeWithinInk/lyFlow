//! eval.rs 的单元测试（从 eval.rs 里搬出来）。

use super::engine::ordered_parallel;
use super::report::{display_width, human_seconds};
use super::samples::{
    DirSpec, SortBy, glob_files, parse_dir_timestamp, parse_samples, samples_from_dir,
    samples_from_files, wildcard_match,
};
use super::*;

fn metric(spec: &str) -> MetricPath {
    parse_metric(spec).unwrap_or_else(|e| panic!("{spec}: {e}"))
}

fn events() -> Vec<Value> {
    vec![
        json!({"kind": "run_started", "seq": 0}),
        json!({
            "kind": "node_state", "nodeId": "n_fit", "state": "done", "durationMs": 4.5,
            "stats": {
                "elementCount": 12, "byteSize": 480,
                "outputs": [
                    {"port": "line", "type": "Line2D", "elementCount": 1,
                     "value": {"kind": "Line2D", "hasSegment": true}},
                    {"port": "quality", "type": "Record", "elementCount": 1,
                     "value": {"kind": "Record", "type": "fit",
                               "data": {"rmsResidualMm": 0.03, "inlierCount": 9}}}
                ]
            }
        }),
        json!({
            "kind": "node_state", "nodeId": "n_off", "state": "done", "durationMs": 0.2,
            "stats": {
                "elementCount": 1, "byteSize": 8,
                "outputs": [
                    {"port": "dx", "type": "Measurement", "elementCount": 1,
                     "value": {"kind": "Measurement", "value": 1.25, "ok": true}},
                    {"port": "at", "type": "Point2D", "elementCount": 1,
                     "value": {"kind": "Point2D", "p": [0.5, -2.0]}},
                    {"port": "rois", "type": "Bundle<b>", "elementCount": 1,
                     "value": {"kind": "Bundle<b>", "fields": [
                        {"name": "datum", "value": {"kind": "Record", "data": {"w": 3}}}]}},
                    {"port": "rois.datum", "type": "Record", "elementCount": 7}
                ]
            }
        }),
        json!({"kind": "node_state", "nodeId": "n_idle", "state": "skipped",
               "stats": {"elementCount": 0, "byteSize": 0, "reason": "not_demanded"}}),
        json!({"kind": "run_finished", "status": "ok", "durationMs": 9.75}),
    ]
}

fn named() -> Value {
    json!({
        "gap": {"node": "n_off", "port": "dx", "type": "Measurement", "elementCount": 1,
                "value": {"kind": "Measurement", "value": 1.25, "ok": true}},
        "bundle": {"node": "n_b", "port": "bundle", "type": "Record", "elementCount": 1,
                   "value": {"kind": "Record", "type": "gap",
                             "data": {"point_counts": {"left": 640, "right": 512},
                                      "widths": [null, null], "hits": [], "best": null}}},
        "empty": {"node": "n_off", "port": "dy", "type": "Measurement", "elementCount": 1,
                  "value": {"kind": "Measurement", "value": null, "ok": false}},
        "flush": {"node": "n_idle", "port": "out", "type": "None", "missing": true},
        "cloud": {"node": "n_c", "port": "cloud", "type": "PointCloud", "elementCount": 99}
    })
}

#[derive(Clone, Default)]
struct Buf(Arc<std::sync::Mutex<Vec<u8>>>);

impl std::io::Write for Buf {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(b);
        Ok(b.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// 进度行：同一行原地刷新（短的那次补空格盖掉长的），清掉之后是一行空白、光标在行首；
/// 关着的时候（管道、MCP、测试）一个字节都不写。
#[test]
fn progress_and_failure_reports_distinguish_success_and_group_row_errors() {
    let buf = Buf::default();
    let sink = crate::cli::sink_of(buf.clone());
    let ok = Row {
        duration_ms: 3.0,
        ..row(0, None, "ok", &[])
    };
    let failure = Row {
        duration_ms: 12.0,
        ..row(1, None, "validation_failed", &["unknown_op"])
    };
    let text = || String::from_utf8(buf.0.lock().unwrap().clone()).unwrap();

    let mut off = Progress::with(&sink, 2, false, Some(80));
    off.row(&progress_text(&ok, Some("a"), false));
    off.clear();
    assert_eq!(text(), "");

    let mut p = Progress::with(&sink, 2, true, None);
    p.row(&progress_text(&failure, Some("一个很长的样本名"), true));
    let first = text();
    assert!(
        first.starts_with(
            "\r[1/2] 一个很长的样本名 · 参数组 0 · validation_failed · 12 ms · 还要约 "
        ),
        "{first}"
    );
    p.row(&progress_text(&ok, Some("b"), false));
    let second = text()[first.len()..].to_string();
    assert!(second.starts_with("\r[2/2] b · ok · 3 ms"), "{second}");
    assert!(!second.contains("还要约"), "最后一行不报剩余时间");
    assert_eq!(
        display_width(&second),
        display_width(&first),
        "短的这次补空格盖掉上一行"
    );
    p.clear();
    let cleared = text()[first.len() + second.len()..].to_string();
    assert!(cleared.starts_with('\r') && cleared.ends_with('\r') && cleared.trim().is_empty());

    // 比终端窄一列以内：写满一整行会折行，\r 就回不到这一行了
    let mut narrow = Progress::with(&sink, 9, true, Some(20));
    let before = text().len();
    narrow.row(&progress_text(&ok, Some("一个很长的样本名"), true));
    let shown = text()[before..].to_string();
    let w = display_width(shown.trim_start_matches('\r'));
    assert!(w <= 19 && shown.ends_with('…'), "{shown:?} {w}");

    assert_eq!(human_seconds(42.4), "42 秒");
    assert_eq!(human_seconds(125.0), "2 分 5 秒");
    assert_eq!(human_seconds(7300.0), "2 小时 1 分");

    assert_eq!(failure_digest(std::slice::from_ref(&ok)), None);
    let rows = [
        ok,
        row(1, None, "failed", &["io"]),
        row(2, None, "failed", &["bad_param", "io"]),
        row(3, None, "failed", &["io", "snapshot_unavailable"]),
        failure,
        row(5, None, "cancelled", &[]),
    ];
    // 上游失败时下游节点各带一条 upstream_failed：按行计数，不让它盖过根因
    let mut cascade = row(0, None, "failed", &["io"]);
    for node in ["v1", "v2", "v3"] {
        cascade.errors.push(RowError {
            node: Some(node.to_string()),
            code: "upstream_failed".to_string(),
            message: String::new(),
        });
    }
    assert_eq!(
        failure_digest(&[cascade]).as_deref(),
        Some("没成的 1 次：failed 1（io × 1、upstream_failed × 1）")
    );
    assert_eq!(
        failure_digest(&rows).as_deref(),
        Some(
            "没成的 5 次：cancelled 1、failed 3（io × 3、bad_param × 1）、validation_failed 1（unknown_op × 1）"
        )
    );
}

/// 第 k 个任务睡 (n - k) × 2 ms：越靠后的越先做完，交出的顺序仍是 0..n。
/// 出错或 take 说到此为止时，交到那一行为止、整批取消、不再起新的。
#[test]
fn ordered_parallel_hands_over_in_order_and_stops_where_told() {
    let n = 12;
    let group = RunGroup::default();
    let work = |k: usize| -> Result<usize, String> {
        std::thread::sleep(std::time::Duration::from_millis(((n - k) * 2) as u64));
        Ok(k)
    };
    let mut got = Vec::new();
    let r = ordered_parallel(2..n, 4, &group, &work, &mut |k: usize| {
        got.push(k);
        None::<()>
    });
    assert_eq!(r, Ok(None));
    assert_eq!(got, (2..n).collect::<Vec<_>>());
    assert!(!group.cancelled());
    // 任务比线程少也照常
    let mut few = Vec::new();
    assert_eq!(
        ordered_parallel(0..2, 8, &group, &work, &mut |k| {
            few.push(k);
            None::<()>
        }),
        Ok(None)
    );
    assert_eq!(few, vec![0, 1]);

    // 第 5 个出错：0..5 照常交出（4 比 5 晚做完也一样），然后报这个错；之后不再起新的
    let group = RunGroup::default();
    let started = AtomicUsize::new(0);
    let work = |k: usize| -> Result<usize, String> {
        started.fetch_add(1, Ordering::SeqCst);
        if k == 4 {
            std::thread::sleep(std::time::Duration::from_millis(30));
        }
        if k == 5 {
            return Err("第 5 个坏了".to_string());
        }
        Ok(k)
    };
    let mut got = Vec::new();
    let r = ordered_parallel(0..40, 3, &group, &work, &mut |k: usize| {
        got.push(k);
        None::<()>
    });
    assert_eq!(r, Err("第 5 个坏了".to_string()));
    assert_eq!(got, vec![0, 1, 2, 3, 4]);
    assert!(
        started.load(Ordering::SeqCst) < 40,
        "出错之后不该把剩下的都起完"
    );
    assert!(group.cancelled(), "排在后面、还在跑的要取消");

    // take 说到此为止（这一行被取消了）
    let group = RunGroup::default();
    let started = AtomicUsize::new(0);
    let work = |k: usize| -> Result<usize, String> {
        started.fetch_add(1, Ordering::SeqCst);
        std::thread::sleep(std::time::Duration::from_millis(2));
        Ok(k)
    };
    let mut got = Vec::new();
    let r = ordered_parallel(0..1000, 4, &group, &work, &mut |k: usize| {
        got.push(k);
        (k == 6).then_some("cancelled")
    });
    assert_eq!(r, Ok(Some("cancelled")));
    assert_eq!(got, (0..=6).collect::<Vec<_>>());
    assert!(group.cancelled());
    assert!(started.load(Ordering::SeqCst) < 100, "停了之后不该再起新的");
}

#[test]
fn metric_and_emit_paths_parse_resolve_and_list_only_available_values() {
    let ev = events();
    let out = named();
    let view = RunView {
        events: &ev,
        outputs: Some(&out),
    };
    for (path, expected) in [
        ("run.durationMs", 9.75),
        ("nodes.n_fit.durationMs", 4.5),
        ("nodes.n_fit.elementCount", 12.0),
        ("nodes.n_fit.byteSize", 480.0),
        ("nodes.n_fit.quality.rmsResidualMm", 0.03),
        ("nodes.n_fit.line.elementCount", 1.0),
        ("nodes.n_fit.line.hasSegment", 1.0),
        ("nodes.n_off.dx", 1.25),
        ("nodes.n_off.rois.datum.w", 3.0),
        ("nodes.n_off.rois.datum.elementCount", 7.0),
        ("outputs.gap", 1.25),
        ("outputs.gap.ok", 1.0),
        ("outputs.bundle.point_counts.left", 640.0),
        ("nodes.n_off.at.p.1", -2.0),
    ] {
        assert_eq!(view.resolve(&metric(path)), Some(expected), "{path}");
    }
    for path in [
        "outputs.cloud",
        "outputs.nope",
        "nodes.n_fit.nope.x",
        "nodes.n_off.at.p.2",
        "nodes.n_off.at.p.x",
    ] {
        assert_eq!(view.resolve(&metric(path)), None, "{path}");
    }
    for (legacy, standard) in [
        ("n_fit:line.elementCount", "nodes.n_fit.line.elementCount"),
        ("n_fit:line.durationMs", "nodes.n_fit.durationMs"),
        ("n_fit:line.byteSize", "nodes.n_fit.byteSize"),
    ] {
        let parsed = metric(legacy);
        assert_eq!(parsed.raw, legacy);
        assert_eq!(parsed.kind, metric(standard).kind, "{legacy}");
    }

    // --emit 取的是同一处的 JSON 原样：对象、数组、标量都不归约，取不到是 None
    let emit = |spec: &str| view.value(&parse_emit(spec).unwrap());
    assert_eq!(
        emit("outputs.bundle.point_counts"),
        Some(json!({"left": 640, "right": 512}))
    );
    assert_eq!(emit("outputs.gap.ok"), Some(json!(true)));
    assert_eq!(emit("nodes.n_off.at.p"), Some(json!([0.5, -2.0])));
    assert_eq!(emit("nodes.n_off.at.p.1"), Some(json!(-2.0)));
    assert_eq!(
        emit("nodes.n_fit.quality")
            .unwrap()
            .pointer("/data/inlierCount"),
        Some(&json!(9))
    );
    assert_eq!(emit("outputs.cloud"), None);
    assert_eq!(emit("nodes.n_off.at.p.2"), None);

    // 取不到标量时，名字对得上（这次没有值）与写错要分开
    let roots = ["nodes.n_idle.out", "outputs.flush", "outputs.gap"]
        .map(String::from)
        .into();
    for (spec, want) in [
        ("outputs.gap", Reach::Found),
        ("outputs.empty", Reach::Found),
        ("outputs.empty.value", Reach::Found),
        ("outputs.bundle.widths.mean", Reach::Found),
        ("outputs.bundle.hits.0.score", Reach::Pending),
        ("outputs.bundle.best.score", Reach::Pending),
        ("outputs.flush.value", Reach::Pending),
        ("nodes.n_idle.out", Reach::Pending),
        ("nodes.n_idle.durationMs", Reach::Found),
        ("nodes.n_idle.nope", Reach::Unknown),
        ("nodes.nope.durationMs", Reach::Unknown),
        ("outputs.nope", Reach::Unknown),
        ("outputs.cloud", Reach::Unknown),
        ("outputs.gap.vaule", Reach::Unknown),
        ("outputs.gap.value.x", Reach::Unknown),
        ("outputs.bundle", Reach::Unknown),
        ("outputs.bundle.widths.avg", Reach::Unknown),
    ] {
        assert_eq!(view.reach(&metric(spec), &roots), want, "{spec}");
    }
    assert_eq!(
        view.idle_roots(&roots),
        ["nodes.n_idle.out", "outputs.flush"]
    );

    let paths = available_paths(&view);
    for want in [
        "run.durationMs",
        "nodes.n_fit.durationMs",
        "nodes.n_fit.elementCount",
        "nodes.n_fit.byteSize",
        "nodes.n_fit.line.elementCount",
        "nodes.n_fit.line.hasSegment",
        "nodes.n_fit.quality.rmsResidualMm",
        "nodes.n_fit.quality.inlierCount",
        "nodes.n_off.dx",
        "nodes.n_off.dx.value",
        "outputs.gap",
        "outputs.gap.ok",
        "outputs.bundle.point_counts.left",
        "outputs.bundle.point_counts.right",
    ] {
        assert!(paths.iter().any(|p| p == want), "少了 {want}: {paths:?}");
    }
    assert!(!paths.iter().any(|p| p == "outputs.cloud"));
    assert!(!paths.iter().any(|p| p.contains(".data.")));

    for bad in [
        "gap",
        "stuff.gap",
        "run.elementCount",
        "nodes.n_fit",
        "outputs.",
        "v:cloud.nope",
    ] {
        assert!(parse_metric(bad).is_err(), "{bad} 应当被拒");
    }
    // --emit 只认图输出与节点端口：时长、计数、质量分不是 JSON 子树
    for bad in [
        "run.durationMs",
        "nodes.n_fit.durationMs",
        "nodes.n_fit.elementCount",
        "quality.executionOk",
        "gap",
    ] {
        assert!(parse_emit(bad).is_err(), "--emit {bad} 应当被拒");
    }
}

fn annotation_from_samples(truth: &Value) -> Value {
    let e = parse_samples(concat!(r#"{"id":"f1","scene":"s1"}"#, "\n"), "t.jsonl").unwrap_err();
    assert!(e.contains("scene"), "{e}");
    let sample = json!({"id":"x","graphParams":{"template":"t.png"},"truth":truth});
    let annotated = parse_samples(&sample.to_string(), "t").unwrap();
    assert!(annotated[0].tags.is_empty());
    assert_eq!(annotated[0].graph_params["template"], json!("t.png"));
    assert_eq!(annotated[0].truth.as_ref(), Some(truth));
    for bad in [
        r#"{"set":{}}"#,
        r#"{"id":"f","set":{"nodot":1}}"#,
        r#"{"id":"x","truth":{"unknown":1}}"#,
        r#"{"id":"x","truth":{"measurements":[{"path":"outputs.width","value":1}]}}"#,
        "{\"id\":\"x\"}\n{\"id\":\"x\"}",
    ] {
        assert!(parse_samples(bad, "bad").is_err(), "{bad}");
    }
    let mut decoded = parse_samples(&samples_jsonl(&annotated), "roundtrip").unwrap();
    assert_eq!(decoded[0].truth, annotated[0].truth);
    decoded[0].truth.take().unwrap()
}

#[test]
fn annotations_separate_failures_units_and_one_to_one_defects() {
    let outputs = json!({"pose":{"value":{"kind":"Record","data":{"ok":false}}},
        "verdict":{"value":{"data":{"ok":true}}},
        "stations":{"value":{"data":{"width":[2.0,null,4.0],"unit":"mm"}}},
        "breaks":{"value":{"data":{"pathOk":true,"breaks":[{"sStart":9,"sEnd":31},{"sStart":10,"sEnd":30},{"sStart":80,"sEnd":90}]}}}});
    let view = RunView {
        events: &[],
        outputs: Some(&outputs),
    };
    let truth = json!({"pose":{"output":"pose","ok":true},"verdict":{"output":"verdict","ok":false},
        "measurements":[{"path":"outputs.stations.width.0","value":2.5,"unit":"mm","unitPath":"outputs.stations.unit","tolerance":0.6},
            {"path":"outputs.stations.width.1","value":3,"unit":"mm","unitPath":"outputs.stations.unit"},
            {"path":"outputs.stations.width.2","value":4,"unit":"px","unitPath":"outputs.stations.unit"}],
        "breaks":{"output":"breaks","intervals":[{"sStart":10,"sEnd":30},{"sStart":50,"sEnd":70}],"minIou":0.5,"endpointTolerance":2}});
    let truth = annotation_from_samples(&truth);
    let q = quality::score(&view, Some(&truth), "ok");
    for (key, value) in [
        ("executionOk", 1.0),
        ("poseFail", 1.0),
        ("measurementMissing", 2.0),
        ("measurementMae", 0.5),
        ("productFalseAccept", 1.0),
        ("defectTp", 1.0),
        ("defectFn", 1.0),
        ("defectFp", 2.0),
        ("defectRecall", 0.5),
    ] {
        assert_eq!(q["metrics"][key].as_f64(), Some(value), "{key}");
    }
    assert_eq!(q["missingReasons"].as_array().unwrap().len(), 2);
    assert_eq!(q["evidence"]["measurementErrorUnits"], json!(["mm"]));
    let mixed_outputs = json!({"physical":{"value":{"data":{"width":2.0,"unit":"mm"}}},
        "pixel":{"value":{"data":{"width":20.0,"unit":"px"}}}});
    let mixed_truth = json!({"measurements":[
        {"path":"outputs.physical.width","value":2.5,"unit":"mm","unitPath":"outputs.physical.unit","tolerance":0.6},
        {"path":"outputs.pixel.width","value":22.0,"unit":"px","unitPath":"outputs.pixel.unit","tolerance":1.0}]});
    let mixed_view = RunView {
        events: &[],
        outputs: Some(&mixed_outputs),
    };
    let mixed = quality::score(&mixed_view, Some(&mixed_truth), "ok");
    assert!(mixed["metrics"]["measurementMae"].is_null());
    assert!(mixed["metrics"]["measurementMaxError"].is_null());
    assert_eq!(mixed["metrics"]["measurementMissing"], json!(0));
    assert_eq!(mixed["metrics"]["measurementWithinTolerance"], json!(0.5));
    assert_eq!(
        mixed["evidence"]["measurementErrorUnits"],
        json!(["mm", "px"])
    );
    assert_eq!(mixed["evidence"]["measurements"][1]["absError"], json!(2.0));
    assert_eq!(
        mixed["missingReasons"][0]["reason"],
        json!("mixed_error_units")
    );
    let split_quality: Vec<Value> = mixed_truth["measurements"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| quality::score(&mixed_view, Some(&json!({"measurements":[m]})), "ok"))
        .collect();
    let unit_samples = vec![
        sample("mm", &[("unit", "mm")]),
        sample("px", &[("unit", "px")]),
    ];
    let unit_rows: Vec<Row> = split_quality
        .into_iter()
        .enumerate()
        .map(|(i, q)| {
            let mut r = row(i, q["metrics"]["measurementMae"].as_f64(), "ok", &[]);
            r.quality = Some(q);
            r
        })
        .collect();
    let ungrouped = Grouping {
        holdout: None,
        group_by: None,
    };
    let mae = metric("quality.measurementMae");
    let aggregate = summarize(&unit_samples, &ungrouped, 0, &mae, &unit_rows)["all"].to_json();
    assert!(aggregate["mean"].is_null());
    assert!(aggregate["p95"].is_null());
    assert_eq!(aggregate["missing"], json!(2));
    assert_eq!(aggregate["incomparableReason"], json!("mixed_units"));
    let quality_aggregate = quality_groups(&unit_samples, &ungrouped, &unit_rows);
    for key in quality::MEASUREMENT_ERROR_METRICS {
        let stats = &quality_aggregate["all"]["metrics"][*key];
        assert!(stats["mean"].is_null());
        assert_eq!(stats["incomparableReason"], json!("mixed_units"));
    }
    assert_eq!(
        quality_aggregate["all"]["metrics"]["measurementWithinTolerance"]["mean"],
        json!(0.5)
    );
    let by_unit = Grouping {
        holdout: None,
        group_by: Some("unit".into()),
    };
    let grouped = summarize(&unit_samples, &by_unit, 0, &mae, &unit_rows);
    assert_eq!(grouped["mm"].to_json()["mean"], json!(0.5));
    assert_eq!(grouped["mm"].to_json()["unit"], json!("mm"));
    assert_eq!(grouped["px"].to_json()["mean"], json!(2.0));
    let grouped_quality = quality_groups(&unit_samples, &by_unit, &unit_rows);
    assert_eq!(
        grouped_quality["px"]["metrics"]["measurementMae"]["mean"],
        json!(2.0)
    );
    let absent = quality::score(
        &RunView {
            events: &[],
            outputs: None,
        },
        Some(&truth),
        "failed",
    );
    assert_eq!(absent["metrics"]["defectFn"], json!(2));
    assert!(absent["metrics"]["defectFp"].is_null());
    assert_eq!(
        view.resolve(&metric("outputs.stations.width.mean")),
        Some(3.0)
    );
    assert_eq!(
        view.resolve(&metric("outputs.stations.width.missing")),
        Some(1.0)
    );
    assert!((view.resolve(&metric("outputs.stations.width.p95")).unwrap() - 3.9).abs() < 1e-9);
    let spatial = json!({"breaks":{"output":"breaks","coordinate":"image_px","lineOutput":"line",
        "maxProjectionDistance":2,"intervals":[{"start":[120,200],"end":[140,200]}]}});
    quality::validate(&spatial).unwrap();
    let image_outputs = json!({"line":{"value":{"data":{"points":[[100,200],[150,200]],"s":[0,50]}}},
        "breaks":{"value":{"data":{"pathOk":true,"breaks":[{"sStart":20,"sEnd":40}]}}}});
    let image_view = RunView {
        events: &[],
        outputs: Some(&image_outputs),
    };
    let image_score = quality::score(&image_view, Some(&spatial), "ok");
    assert_eq!(image_score["metrics"]["defectTp"], json!(1));
    assert_eq!(image_score["metrics"]["breakEndpointMae"], json!(0.0));
    let mut far = spatial.clone();
    far["breaks"]["intervals"][0]["start"] = json!([120, 210]);
    let unavailable = quality::score(&image_view, Some(&far), "ok");
    assert_eq!(unavailable["metrics"]["breakOutputMissing"], json!(1));
    assert_eq!(unavailable["metrics"]["defectFn"], json!(1));
}

/// 通配出的文件变成样本：文件名不分大小写，节点 id 的通配分；同名的文件用目录区分。
#[test]
fn glob_turns_matching_files_into_samples() {
    let tmp = tree(
        "glob",
        &[
            ("f1", &["f1_master.pcd", "f1_slave.pcd"]),
            ("f2", &["f2_master.pcd", "f2_slave.pcd"]),
        ],
        Some("p4"),
    );
    let dir = tmp.path();
    let root = dir.to_string_lossy().replace('\\', "/");
    let files = glob_files(&format!("{root}/*/p4/*master.pcd")).unwrap();
    assert_eq!(files.len(), 2, "{files:?}");
    let samples = samples_from_files(&files, "n_load.primaryFile");
    assert_eq!(samples[0].id, "f1_master");
    assert_eq!(samples[1].id, "f2_master");
    assert_eq!(samples[0].set.len(), 1);
    assert_eq!(samples[0].set[0].0, "n_load.primaryFile");
    assert!(
        samples[0].set[0]
            .1
            .as_str()
            .unwrap()
            .ends_with("f1/p4/f1_master.pcd")
    );

    assert!(glob_files(&format!("{root}/*/p4/*.tif")).is_err());
    assert!(wildcard_match("*master*.pcd", "f1_master_0.pcd"));
    assert!(!wildcard_match("*master*.pcd", "f1_slave_0.pcd"));
    assert!(wildcard_match("a?c", "abc"));
    // 文件名那份刻意不敏感：采集端写过 Master 也写过 master
    assert!(wildcard_match("*Master*.pcd", "f1_master_0.pcd"));
    // 节点 id 那份敏感：同一对输入差别只在这一条规则上
    assert!(wildcard_match_cs("n_fb_*", "n_fb_line"));
    assert!(!wildcard_match_cs("N_FB_*", "n_fb_line"));
    assert!(!wildcard_match_cs("n_fb_*", "N_FB_LINE"));
    assert!(wildcard_match_cs("b_*", "b_alt"));
    assert!(!wildcard_match_cs("B_*", "b_alt"));
    // 同一对输入在文件名那份上是匹配的 —— 差别只在这一条规则上
    assert!(wildcard_match("N_FB_*", "n_fb_line"));

    // 文件名撞了：带上目录区分
    for frame in ["f1", "f2"] {
        std::fs::write(dir.join(frame).join("scan.pcd"), "x").unwrap();
    }
    let paired = pair_spec(dir, Some("p4"), None, SortBy::Name);
    let (frames, note) = samples_from_dir(&paired).unwrap();
    assert_eq!(frames[0].id, "f1");
    assert_eq!(frames[1].id, "f2");
    assert!(frames[0].tags.is_empty());
    assert_eq!(frames[0].set[0], samples[0].set[0]);
    assert_eq!(frames[1].set[0], samples[1].set[0]);
    let note = note.expect("要在 stderr 说一句");
    assert!(note.contains("dd-MM-yyyy-HH-mm-ss"), "{note}");
    let spec = DirSpec {
        root: dir.to_path_buf(),
        subdir: None,
        binds: vec!["r.path".to_string()],
        patterns: vec!["*.pcd".to_string()],
        sort_by: SortBy::Name,
        split_half: None,
    };
    let (single, _) = samples_from_dir(&spec).unwrap();
    assert_eq!(single.len(), 2);
    assert_eq!(single[0].set.len(), 1);
    assert_eq!(single[0].set[0].0, "r.path");
    let files = glob_files(&format!("{root}/*/scan.pcd")).unwrap();
    let samples = samples_from_files(&files, "r.path");
    assert_eq!(samples[0].set, single[0].set);
    assert_eq!(samples[1].set, single[1].set);
    assert_eq!(samples[0].id, "f1/scan");
    assert_eq!(samples[1].id, "f2/scan");
}

fn error(code: &str) -> RowError {
    RowError {
        node: Some("n".to_string()),
        code: code.to_string(),
        message: String::new(),
    }
}

fn row(sample: usize, value: Option<f64>, status: &str, errors: &[&str]) -> Row {
    Row {
        snapshot_id: None,
        param_set: 0,
        sample,
        status: status.to_string(),
        metrics: vec![value],
        values: Vec::new(),
        errors: errors.iter().map(|e| error(e)).collect(),
        duration_ms: 1.0,
        skipped: Vec::new(),
        summary: None,
        quality: None,
    }
}

fn sample(id: &str, tags: &[(&str, &str)]) -> Sample {
    Sample {
        id: id.to_string(),
        set: Vec::new(),
        graph_params: Map::new(),
        truth: None,
        tags: tags
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect(),
    }
}

#[test]
fn holdout_and_group_statistics_are_the_hand_computed_numbers() {
    let samples = parse_samples(
        r#"{"id":"f1","set":{"n.path":"a.pcd"},"tags":{"half":"a"}}
           {"id":"f2","set":{"n.path":"b.pcd"},"tags":{"half":"a"}}
           {"id":"f3","tags":{"half":"a"}}
           {"id":"f4","tags":{"half":"a"}}
           {"id":"f5","tags":{"half":"a"}}
           {"id":"f6","tags":{"half":"b"}}
           {"id":"f7","tags":{"half":"b"}}"#,
        "t.jsonl",
    )
    .unwrap();
    assert_eq!(samples.len(), 7);
    assert_eq!(samples[0].id, "f1");
    assert_eq!(samples[0].set, vec![("n.path".to_string(), json!("a.pcd"))]);
    assert_eq!(samples[0].tags.get("half").map(String::as_str), Some("a"));
    let rows = vec![
        row(0, Some(2.0), "ok", &[]),
        row(1, Some(4.0), "ok", &[]),
        row(2, Some(4.0), "ok", &[]),
        row(3, Some(4.0), "ok", &[]),
        row(4, Some(5.0), "ok", &[]),
        row(5, Some(7.0), "ok", &[]),
        // 快照没存下不是运行失败的原因，不进 failCodes
        row(6, None, "failed", &["io", "snapshot_unavailable"]),
    ];
    let grouping = Grouping {
        holdout: Some(parse_holdout("half=b").unwrap()),
        group_by: None,
    };
    let g = summarize(&samples, &grouping, 0, &metric("run.durationMs"), &rows);
    let train = &g["train"];
    assert_eq!((train.n, train.ok), (5, 5));
    assert_eq!(train.mean(), Some(3.8));
    assert!(
        (train.std().unwrap() - 1.2f64.sqrt()).abs() < 1e-12,
        "{:?}",
        train.std()
    );
    assert_eq!(train.min(), Some(2.0));
    assert_eq!(train.max(), Some(5.0));
    assert_eq!(train.to_json()["p2p"], json!(3.0));
    assert!(train.fail_codes.is_empty());

    let hold = &g["holdout"];
    assert_eq!((hold.n, hold.ok), (2, 1));
    assert_eq!(hold.mean(), Some(7.0));
    assert_eq!(hold.std(), None);
    assert_eq!(hold.fail_codes, BTreeMap::from([("io".to_string(), 1)]));

    let both = Grouping {
        holdout: Some(("half".to_string(), "b".to_string())),
        group_by: Some("half".to_string()),
    };
    let g2 = summarize(&samples, &both, 0, &metric("run.durationMs"), &rows);
    assert_eq!(g2["train/a"].n, 5);
    assert_eq!(g2["holdout/b"].n, 2);

    let plain = Grouping {
        holdout: None,
        group_by: None,
    };
    assert_eq!(
        summarize(&samples, &plain, 0, &metric("run.durationMs"), &rows)["all"].n,
        7
    );
    // 没有这个标签的样本归到 (none)
    let by_lot = Grouping {
        holdout: None,
        group_by: Some("lot".to_string()),
    };
    let g3 = summarize(&samples, &by_lot, 0, &metric("run.durationMs"), &rows);
    assert_eq!(g3.len(), 1);
    assert_eq!(g3["(none)"].n, 7);

    // 运行成功却取不到指标：算一次失败（metric_missing）
    let missing = [row(0, Some(1.0), "ok", &[]), row(1, None, "ok", &[])];
    let g = summarize(
        &samples[..2],
        &plain,
        0,
        &metric("run.durationMs"),
        &missing,
    );
    assert_eq!((g["all"].n, g["all"].ok), (2, 1));
    assert_eq!(g["all"].fail_codes.get("metric_missing"), Some(&1));

    assert_eq!(
        parse_holdout("half=b").unwrap(),
        ("half".to_string(), "b".to_string())
    );
    assert!(parse_holdout("half").is_err());
    assert!(parse_holdout("=b").is_err());
}

#[test]
fn explicit_param_sets_and_axes_multiply() {
    let explicit = parse_param_file(r#"[{"a.x": 1}, {"a.x": 2}]"#, "p.json").unwrap();
    assert_eq!(explicit.len(), 2);
    let axis = |v: f64| ParamSet {
        display: [("b.y".to_string(), json!(v))].into_iter().collect(),
        writes: vec![("b".to_string(), "y".to_string(), json!(v))],
        graph: Vec::new(),
    };
    let merged = combine_param_sets(explicit, vec![axis(10.0), axis(20.0)]);
    assert_eq!(merged.len(), 4);
    assert_eq!(merged[0].display["a.x"], json!(1));
    assert_eq!(merged[0].display["b.y"], json!(10.0));
    assert_eq!(merged[3].display["a.x"], json!(2));
    assert_eq!(merged[3].display["b.y"], json!(20.0));
    assert_eq!(merged[3].writes.len(), 2);
    assert_eq!(combine_param_sets(Vec::new(), Vec::new()).len(), 1);
}

fn tree(tag: &str, frames: &[(&str, &[&str])], subdir: Option<&str>) -> tempfile::TempDir {
    let root = tempfile::Builder::new()
        .prefix(&format!("lyflow-eval-{tag}-"))
        .tempdir()
        .unwrap();
    for (frame, files) in frames {
        let dir = match subdir {
            Some(sub) => root.path().join(frame).join(sub),
            None => root.path().join(frame),
        };
        std::fs::create_dir_all(&dir).expect("建目录");
        for f in *files {
            std::fs::write(dir.join(f), b"").expect("建文件");
        }
    }
    root
}

fn pair_spec(root: &Path, subdir: Option<&str>, split: Option<&str>, sort: SortBy) -> DirSpec {
    DirSpec {
        root: root.to_path_buf(),
        subdir: subdir.map(str::to_string),
        binds: vec![
            "n_load.primaryFile".to_string(),
            "n_load.secondaryFile".to_string(),
        ],
        patterns: vec!["*Master*.pcd".to_string(), "*Slave*.pcd".to_string()],
        sort_by: sort,
        split_half: split.map(str::to_string),
    }
}

const MASTER: &str = "LaserProfile_L0_Master_4_x_0.pcd";
const SLAVE: &str = "LaserProfile_R1_Slave_4_x_0.pcd";

/// 每帧一个目录、两份通配各配上一个文件，按目录名里的时间排，
/// 配不上或配上两个时报出是哪一帧。
#[test]
fn a_samples_dir_pairs_globs_and_splits_by_frame_time_before_jsonl_roundtrip() {
    let files: &[&str] = &[MASTER, SLAVE, "notes.txt"];
    let t = tree(
        "pair",
        &[
            ("vin_15-09-2026-08-00-00", files),
            ("vin_15-09-2026-08-01-00", files),
            ("alpha_09-10-2026-08-00-00", files),
            ("beta_10-10-2026-08-00-00", files),
            ("vin_14-09-2026-03-44-38", files),
        ],
        Some("4"),
    );
    let (samples, note) =
        samples_from_dir(&pair_spec(t.path(), Some("4"), Some("half"), SortBy::Name))
            .expect("配对");
    assert!(note.is_none());
    assert_eq!(samples.len(), 5);
    assert_eq!(samples[0].id, "vin_14-09-2026-03-44-38");
    assert_eq!(samples[2].id, "vin_15-09-2026-08-01-00");
    assert_eq!(samples[0].set.len(), 2);
    assert_eq!(samples[0].set[0].0, "n_load.primaryFile");
    assert!(
        samples[0].set[0]
            .1
            .as_str()
            .unwrap()
            .ends_with(&format!("vin_14-09-2026-03-44-38/4/{MASTER}"))
    );
    assert_eq!(samples[0].set[1].0, "n_load.secondaryFile");
    assert!(samples[0].set[1].1.as_str().unwrap().ends_with(SLAVE));
    assert_eq!(samples[3].id, "alpha_09-10-2026-08-00-00");
    assert_eq!(samples[4].id, "beta_10-10-2026-08-00-00");
    let tags: Vec<&str> = samples
        .iter()
        .map(|s| s.tags.get("half").map(String::as_str).unwrap_or(""))
        .collect();
    assert_eq!(tags, vec!["a", "a", "a", "b", "b"]);
    let back = parse_samples(&samples_jsonl(&samples), "<mem>").expect("回读");
    assert_eq!(back.len(), 5);
    assert_eq!(back[0].id, samples[0].id);
    assert_eq!(back[0].set, samples[0].set);
    assert_eq!(back[0].tags.get("half").map(String::as_str), Some("a"));
    assert_eq!(back[4].tags.get("half").map(String::as_str), Some("b"));

    assert_eq!(
        parse_dir_timestamp("12345678998765432_14-09-2026-03-44-38"),
        Some([2026, 9, 14, 3, 44, 38])
    );
    assert_eq!(parse_dir_timestamp("frame-001"), None);
    assert_eq!(parse_dir_timestamp("1-09-2026-03-44-38"), None);

    let t = tree("zero", &[("f_15-09-2026-08-00-00", &[SLAVE])], None);
    let e = samples_from_dir(&pair_spec(t.path(), None, None, SortBy::Name)).unwrap_err();
    assert!(e.contains("f_15-09-2026-08-00-00"), "{e}");
    assert!(e.contains("*Master*.pcd"), "{e}");
    let t2 = tree(
        "two",
        &[(
            "f_15-09-2026-08-00-00",
            &["a_Master_1.pcd", "b_Master_2.pcd", SLAVE],
        )],
        None,
    );
    let e2 = samples_from_dir(&pair_spec(t2.path(), None, None, SortBy::Name)).unwrap_err();
    assert!(e2.contains("f_15-09-2026-08-00-00"), "{e2}");
    assert!(e2.contains("a_Master_1.pcd"), "{e2}");
    assert!(e2.contains("b_Master_2.pcd"), "{e2}");
}
