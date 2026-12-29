//! cli.rs 的单元与集成测试（从 cli.rs 里搬出来：那一个文件原来四千多行，一半是测试）。

use super::run::read_cloud_file;
use super::test_support::*;
use super::*;

/// 每个测试一个目录：cargo 默认并行跑，共用目录会互相覆盖。
fn workspace(name: &str) -> tempfile::TempDir {
    tempfile::Builder::new()
        .prefix(&format!("lyflow-cli-{name}-"))
        .tempdir()
        .unwrap()
}

/// seed 参数化不是装饰：缓存是进程级的，两个测试用同一张图的话后跑的那个
/// 会拿到 skipped 而不是 done。
fn chain(dir: &Path, seed: i64) -> String {
    let doc = json!({
        "schemaVersion": 1,
        "id": "01J8XQZ4K7N3M2R5V8W1YB6TCD",
        "name": "cli",
        "nodes": [
            {"id": "g", "op": "gen.synthetic",
             "params": {"pointCount": 20000, "seed": seed}},
            {"id": "v", "op": "filter.voxel_grid",
             "params": {"leafSize": [0.02, 0.02, 0.02]}}
        ],
        "edges": [
            {"id": "e1", "from": {"node": "g", "port": "cloud"},
                         "to": {"node": "v", "port": "cloud"}}
        ]
    });
    let file = dir.join("g.lyflow.json");
    std::fs::write(&file, serde_json::to_string_pretty(&doc).unwrap()).unwrap();
    file.to_string_lossy().into_owned()
}

#[test]
fn pcd_inputs_match_the_native_reader_and_merge_at_the_assigned_ports() {
    let dir = workspace("pcdformats");
    let core = core_ffi::core().unwrap();
    for (format, count) in [("ascii", 777), ("binary", 777), ("binary_compressed", 512)] {
        let file = dir.path().join(format!("c_{format}.pcd"));
        let doc = json!({
            "schemaVersion": 1, "id": "01J8XQZ4K7N3M2R5V8W1YB6TCF", "name": "save",
            "nodes": [
                {"id": "g", "op": "gen.synthetic", "params": {"pointCount": count, "seed": 11}},
                {"id": "s", "op": "io.save_pcd",
                 "params": {"path": file.to_string_lossy(), "format": format}}
            ],
            "edges": [{"id": "e", "from": {"node": "g", "port": "cloud"}, "to": {"node": "s", "port": "cloud"}}]
        });
        let graph = dir.path().join(format!("save_{format}.lyflow.json"));
        std::fs::write(&graph, doc.to_string()).unwrap();
        let r = cli(&["run", &graph.to_string_lossy(), "--no-cache"]);
        assert_eq!(r.code, EXIT_OK, "{format}: {}", r.err);

        let ours = crate::pcd::read_pcd(&file).unwrap();
        let view = read_cloud_file(&core, &file, 0).unwrap();
        assert_eq!(ours.xyz.len(), count * 3, "{format}");
        assert_eq!(ours.xyz.as_slice(), view.xyz(), "{format}: xyz");
        if view.has_intensity() {
            assert_eq!(
                ours.intensity.as_slice(),
                view.intensity(),
                "{format}: intensity"
            );
        }
    }
    let a = dir.path().join("c_ascii.pcd");
    let b = dir.path().join("c_binary_compressed.pcd");
    let doc = json!({
        "schemaVersion": 1,
        "id": "01J8XQZ4K7N3M2R5V8W1YB6TCE",
        "name": "input",
        "nodes": [{"id": "m", "op": "util.merge"}],
        "edges": [],
        "outputs": {"merged": {"node": "m", "port": "cloud"}}
    });
    let file = dir.path().join("m.lyflow.json");
    std::fs::write(&file, doc.to_string()).unwrap();
    let graph = file.to_string_lossy().into_owned();

    // 没有 --input：两个必填输入都没接，校验期就拦下
    assert_eq!(cli(&["run", &graph, "--no-cache"]).code, EXIT_INVALID);

    let fa = format!("m.a={}", a.to_string_lossy());
    let fb = format!("m.b={}", b.to_string_lossy());
    let r = cli(&[
        "run",
        &graph,
        "--input",
        &fa,
        "--input",
        &fb,
        "--outputs",
        "--no-cache",
    ]);
    assert_eq!(r.code, EXIT_OK, "{}\n{}", r.err, r.out);
    let lines = r.lines();
    let done = lines
        .iter()
        .find(|e| e["kind"] == "node_state" && e["nodeId"] == "m" && e["state"] == "done")
        .expect("m 没有 done");
    // 输入注入：compute 真的跑了（不是 provided）
    assert!(done["stats"].get("provided").is_none(), "{done}");
    let outputs = lines
        .iter()
        .find(|e| e.get("merged").is_some())
        .expect("没有 --outputs 那一行");
    assert_eq!(outputs["merged"]["elementCount"], 777 + 512);

    // 端口名写错：带注入的预校验报 unknown_port，退出码 1；写法不对是参数错
    let wrong = format!("m.nope={}", a.to_string_lossy());
    let r = cli(&[
        "run",
        &graph,
        "--input",
        &fa,
        "--input",
        &fb,
        "--input",
        &wrong,
        "--no-cache",
    ]);
    assert_eq!(r.code, EXIT_INVALID, "{}", r.out);
    assert!(r.out.contains("unknown_port"), "{}", r.out);
    assert_eq!(cli(&["run", &graph, "--input", "m.a"]).code, EXIT_USAGE);
    let missing = format!("m.a={}", dir.path().join("nope.pcd").to_string_lossy());
    assert_eq!(cli(&["run", &graph, "--input", &missing]).code, EXIT_USAGE);
}

/// `lyflow params`：生效值来自 core，来源分得开
/// 「图里写了」与「合进来的默认值」；能按节点、按来源过滤，也有人读的表格。
#[test]
fn params_resolves_defaults_from_the_checked_manifest_and_validates_overrides() {
    let manifest = cli(&["manifest", "--check"]);
    assert_eq!(manifest.code, EXIT_OK, "{}", manifest.err);
    assert_eq!(manifest.first()["problems"], json!([]));

    let dir = workspace("params");
    let graph = chain(dir.path(), 313);
    let r = cli(&["params", &graph, "--json"]);
    assert_eq!(r.code, EXIT_OK, "{}", r.err);
    let rows = r.lines();
    assert!(!rows.is_empty(), "{}", r.out);

    let find = |node: &str, param: &str| {
        rows.iter()
            .find(|x| x["node"] == node && x["param"] == param)
            .unwrap_or_else(|| panic!("没有 {node}.{param}：{}", r.out))
            .clone()
    };
    // 图里写了的那三个
    let seed = find("g", "seed");
    assert_eq!(seed["source"], "explicit");
    assert_eq!(seed["value"], json!(313));
    assert_eq!(find("v", "leafSize")["source"], "explicit");
    assert_eq!(find("v", "leafSize")["value"], json!([0.02, 0.02, 0.02]));
    // 图里没写的：值必须与 manifest 的默认值逐字相同
    let defaults = defaults_by_op(&core_ffi::core().unwrap()).unwrap();
    for (node, op) in [("g", "gen.synthetic"), ("v", "filter.voxel_grid")] {
        for (name, def) in &defaults[op] {
            let row = find(node, name);
            if row["source"] == "default" {
                assert_eq!(&row["value"], def, "{node}.{name} 的默认值对不上");
            }
        }
    }
    assert!(rows.iter().any(|x| x["source"] == "default"), "{}", r.out);
    assert!(
        rows.iter().all(|x| x["source"] != "bound"),
        "这张图没有子图"
    );

    // --set 先应用再解析：问的是「这组 --set 之后生效值是什么」
    let after = cli(&["params", &graph, "--json", "--set", "g.seed=999"]);
    assert_eq!(after.code, EXIT_OK, "{}", after.err);
    let seed = after
        .lines()
        .into_iter()
        .find(|x| x["node"] == "g" && x["param"] == "seed")
        .unwrap();
    assert_eq!(seed["value"], json!(999));
    assert_eq!(seed["source"], "explicit");

    // 按节点、按来源过滤
    let one = cli(&["params", &graph, "--json", "--node", "v"]);
    assert_eq!(one.code, EXIT_OK, "{}", one.err);
    assert!(one.lines().iter().all(|x| x["node"] == "v"), "{}", one.out);

    let explicit = cli(&["params", &graph, "--json", "--only", "explicit"]);
    assert_eq!(explicit.code, EXIT_OK, "{}", explicit.err);
    let names: Vec<String> = explicit
        .lines()
        .iter()
        .map(|x| {
            format!(
                "{}.{}",
                x["node"].as_str().unwrap(),
                x["param"].as_str().unwrap()
            )
        })
        .collect();
    assert_eq!(names, vec!["g.pointCount", "g.seed", "v.leafSize"]);

    // 人读的那一份：表头 + 每个参数一行
    let human = cli(&["params", &graph, "--node", "v", "--only", "explicit"]);
    assert_eq!(human.code, EXIT_OK, "{}", human.err);
    assert!(human.out.contains("leafSize"), "{}", human.out);
    assert!(human.out.contains("explicit"), "{}", human.out);

    let r = cli(&["validate", &graph]);
    assert_eq!(r.code, EXIT_OK, "{}", r.err);
    assert_eq!(r.first(), json!([]));

    let bad = cli(&["validate", &graph, "--set", "v.leafSize=[0,0.01,0.01]"]);
    assert_eq!(bad.code, EXIT_INVALID);
    let diags = bad.first();
    assert_eq!(diags[0]["code"], "bad_param");
    assert_eq!(diags[0]["paramPath"], "leafSize");

    // run 在校验失败时退出 1，输出的是诊断而不是事件
    let run = cli(&["run", &graph, "--set", "v.leafSize=[0,0,0]"]);
    assert_eq!(run.code, EXIT_INVALID, "{}", run.err);
    assert_eq!(run.first()["kind"], "diagnostic");
}

fn subgraph(dir: &Path) -> String {
    let doc = json!({
        "schemaVersion": 1, "id": "01J8XQZ4K7N3M2R5V8W1YB6TCG",
        "nodes": [
            {"id": "g", "op": "gen.synthetic", "params": {"pointCount": 20000, "seed": 312}},
            {"id": "s", "op": "sub:clean", "params": {"leaf": [0.03, 0.03, 0.03]}}
        ],
        "edges": [
            {"id": "e1", "from": {"node": "g", "port": "cloud"},
                         "to": {"node": "s", "port": "cloud"}}
        ],
        "subgraphs": {
            "clean": {
                "name": "去噪",
                "nodes": [{"id": "v", "op": "filter.voxel_grid"}],
                "edges": [],
                "inputs": [{"name": "cloud", "type": "PointCloud",
                            "to": [{"node": "v", "port": "cloud"}]}],
                "outputs": [{"name": "cloud", "type": "PointCloud",
                             "from": {"node": "v", "port": "cloud"}}],
                "params": [{"name": "leaf", "type": "vec3f",
                            "default": [0.02, 0.02, 0.02],
                            "binds": [{"node": "v", "param": "leafSize"}]}]
            }
        }
    });
    let file = dir.join("sub.lyflow.json");
    std::fs::write(&file, doc.to_string()).unwrap();
    file.to_string_lossy().into_owned()
}

#[test]
fn run_events_follow_the_plan_including_subgraphs_preview_and_targets() {
    let dir = workspace("plan");
    let chain = chain(dir.path(), 303);
    let nested = subgraph(dir.path());

    for (graph, extra, plan, count) in [
        (&chain, &[][..], &["g", "v"][..], 20000),
        (
            &chain,
            &["--set", "g.pointCount=1234"][..],
            &["g", "v"][..],
            1234,
        ),
        (
            &chain,
            &["--preview", "--preview-points", "2000"][..],
            &["g", "v"][..],
            2000,
        ),
        (&chain, &["--to", "g"][..], &["g"][..], 20000),
        (&nested, &[][..], &["g", "s/v"][..], 20000),
    ] {
        let case = format!("{graph} {extra:?}");
        let r = cli(&[&["run", graph, "--no-cache"][..], extra].concat());
        assert_eq!(r.code, EXIT_OK, "{case}: {}", r.err);
        let lines = r.lines();
        assert_eq!(lines[0]["kind"], "run_started", "{case}");
        assert_eq!(lines[0]["plan"], json!(plan), "{case}");
        let finished = lines.last().unwrap();
        assert_eq!(finished["kind"], "run_finished", "{case}");
        assert_eq!(finished["status"], "ok", "{case}");
        assert!(finished["summary"].is_object(), "{case}");
        for (i, e) in lines.iter().enumerate() {
            assert_ne!(e["kind"], "run_summary", "{case}");
            assert_eq!(e["seq"], i as i64, "{case}: {e}");
            assert_eq!(e["schemaVersion"], 1, "{case}");
        }
        let done = |id: &str| {
            lines
                .iter()
                .find(|e| e["kind"] == "node_state" && e["nodeId"] == id && e["state"] == "done")
                .unwrap_or_else(|| panic!("{case}: {id} 没有 done"))
        };
        assert_eq!(done("g")["stats"]["elementCount"], count, "{case}");
        if extra.is_empty() {
            let planned = cli(&["plan", graph]);
            assert_eq!(planned.code, EXIT_OK, "{case}: {}", planned.err);
            let nodes = planned.first();
            assert_eq!(nodes[0]["nodeId"], "g", "{case}");
            assert_eq!(nodes[0]["cacheKey"].as_str().unwrap().len(), 32, "{case}");
            assert_eq!(nodes[1]["level"], 1, "{case}");
            for n in nodes.as_array().unwrap() {
                assert_eq!(n["lazy"], false, "{case}: {n}");
                assert_eq!(n["demandedBy"], json!([]), "{case}: {n}");
            }
            assert_eq!(plan_keys(&planned), run_started_keys(&lines), "{case}");
            assert!(
                done(plan[1])["stats"]["elementCount"].as_i64().unwrap() > 0,
                "{case}"
            );
        }
    }
}

#[test]
fn run_distinguishes_a_failed_node_from_successful_fallback_in_events_and_summary() {
    let dir = workspace("failrun");
    let mut doc = json!({
        "schemaVersion": 1, "id": "01J8XQZ4K7N3M2R5V8W1YB6TCE",
        "nodes": [
            {"id": "r", "op": "io.load_pcd", "params": {"path": "没有这个文件.pcd"}},
            {"id": "v", "op": "filter.voxel_grid", "params": {"leafSize": [0.02, 0.02, 0.02]}}
        ],
        "edges": [{"id": "e1", "from": {"node": "r", "port": "cloud"},
                               "to": {"node": "v", "port": "cloud"}}]
    });
    let file = dir.path().join("bad.lyflow.json");
    std::fs::write(&file, doc.to_string()).unwrap();
    let r = cli(&["run", &file.to_string_lossy()]);
    assert_eq!(r.code, EXIT_FAILED, "{} / {}", r.out, r.err);
    assert_eq!(r.lines().last().unwrap()["status"], "error");

    // --events errors：只剩出错的节点和收尾的 run_finished；下游因上游失败 cancelled 的 v 不写
    let r = cli(&["run", &file.to_string_lossy(), "--events", "errors"]);
    assert_eq!(r.code, EXIT_FAILED, "{} / {}", r.out, r.err);
    let lines = r.lines();
    assert_eq!(lines.len(), 2, "{}", r.out);
    assert_eq!(lines[0]["kind"], "node_state");
    assert_eq!(lines[0]["state"], "error");
    assert_eq!(lines[0]["nodeId"], "r");
    assert_eq!(lines[1]["kind"], "run_finished");
    assert!(lines[1].get("state").is_none());

    // --events none 一条事件都不写，--summary 照旧是最后一行；写法不对是参数错
    let r = cli(&[
        "run",
        &file.to_string_lossy(),
        "--events",
        "none",
        "--summary",
    ]);
    assert_eq!(r.code, EXIT_FAILED, "{} / {}", r.out, r.err);
    let lines = r.lines();
    assert_eq!(lines.len(), 1, "{}", r.out);
    assert_eq!(lines[0]["kind"], "run_summary");
    let r = cli(&["run", &file.to_string_lossy(), "--events", "some"]);
    assert_eq!(r.code, EXIT_USAGE, "{}", r.err);

    doc["nodes"][1] = json!({"id":"n_fb","op":"flow.fallback"});
    doc["nodes"].as_array_mut().unwrap().push(json!({
        "id": "n_b", "op": "gen.synthetic", "params": {"pointCount": 100, "seed": 3401}
    }));
    doc["edges"][0]["to"] = json!({"node":"n_fb","port":"a"});
    doc["edges"].as_array_mut().unwrap().push(json!({
        "id":"e2", "from":{"node":"n_b","port":"cloud"}, "to":{"node":"n_fb","port":"b"}
    }));
    doc["outputs"] = json!({"result": {"node": "n_fb", "port": "out"}});
    std::fs::write(&file, doc.to_string()).unwrap();
    let graph = file.to_string_lossy();
    let r = cli(&["run", &graph, "--summary", "--no-cache"]);
    assert_eq!(r.code, EXIT_OK, "{} / {}", r.out, r.err);

    let lines = r.lines();
    let last = lines.last().unwrap();
    assert_eq!(last["kind"], "run_summary");
    // run_finished 是 ok（失败被 acceptsError 接住了），summary 却是 degraded
    let finished = lines.iter().find(|e| e["kind"] == "run_finished").unwrap();
    assert_eq!(finished["status"], "ok");
    assert_eq!(last["status"], "degraded", "{last}");
    // 事件里那份与末尾这行是同一个对象（H1）
    let mut from_event = finished["summary"].clone();
    from_event["kind"] = json!("run_summary");
    assert_eq!(&from_event, last);

    assert_eq!(last["nodes"]["r"]["state"], "error");
    assert_eq!(last["outputs"]["result"]["state"], "value");
    assert_eq!(last["outputs"]["result"]["node"], "n_fb");
    assert_eq!(last["outputs"]["result"]["elementCount"], 100);
    assert_eq!(last["decisions"]["n_fb"]["choice"], "b");
    assert_eq!(last["decisions"]["n_fb"]["type"], "FallbackChoice");
    assert!(last["contractViolations"].as_array().unwrap().is_empty());
}

/// `lyflow run` 的进度行：数 plan 里的节点，算完一个（不管成没成）加一，正在算的按开跑先后列出来。
/// 开关只在 main 里设，这里只看计数与那一行的字（eval::Progress 的原地刷新在 eval.rs 里测）。
#[test]
fn the_run_progress_line_counts_nodes_and_names_the_running_ones() {
    let err = sink_of(std::io::sink());
    let mut p = RunProgress::new(&err);
    p.event(&json!({"kind": "run_started", "plan": ["a", "b", "c"]}));
    p.event(&json!({"kind": "node_state", "nodeId": "a", "state": "running"}));
    p.event(&json!({"kind": "node_state", "nodeId": "b", "state": "running"}));
    p.event(&json!({"kind": "node_state", "nodeId": "a", "state": "done"}));
    p.event(&json!({"kind": "node_state", "nodeId": "c", "state": "pending"}));
    assert!(
        p.text().starts_with("[1/3] 节点 · 正在算 b · 已过 "),
        "{}",
        p.text()
    );
    p.event(&json!({"kind": "node_state", "nodeId": "b", "state": "error"}));
    p.event(&json!({"kind": "node_state", "nodeId": "c", "state": "skipped"}));
    assert!(p.text().starts_with("[3/3] 节点 · 已过 "), "{}", p.text());
}

fn assert_documented_options(spec: &super::args::CommandSpec) {
    let section = super::args::usage_of(spec.name).unwrap_or_default();
    let options = section
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '-'))
        .filter_map(|w| w.strip_prefix("--"))
        .filter(|w| !w.is_empty());
    let capture = [
        "snapshot-root",
        "capture-policy",
        "capture-max-bytes",
        "capture-output",
        "snapshot-max-total-bytes",
        "snapshot-retention-days",
    ];
    let mut checked = std::collections::BTreeSet::new();
    for option in options.chain(
        capture
            .into_iter()
            .filter(|_| matches!(spec.name, "eval" | "sweep")),
    ) {
        if !checked.insert(option) {
            continue;
        }
        let mut probe = vec![format!("--{option}")];
        if !spec.flags.contains(&option) && option != "help" {
            probe.push("v".to_string());
        }
        let parsed = super::args::parse_args(spec, &probe);
        assert!(
            parsed.is_ok(),
            "lyflow {} 不认 --{option}: {:?}",
            spec.name,
            parsed.err()
        );
    }
}

#[test]
fn commands_accept_documented_options_and_report_invalid_usage() {
    let dir = workspace("usage");
    let graph = chain(dir.path(), 309);
    // 纯平台构建里也成立的两张图：一个不存在的算子、一张空图
    let unknown = dir.path().join("unknown-op.lyflow.json");
    std::fs::write(
        &unknown,
        r#"{"schemaVersion":1,"id":"u","nodes":[{"id":"a","op":"nope.op"}],"edges":[]}"#,
    )
    .unwrap();
    let unknown = unknown.to_string_lossy().into_owned();
    let empty = dir.path().join("empty.lyflow.json");
    std::fs::write(
        &empty,
        r#"{"schemaVersion":1,"id":"e","nodes":[],"edges":[]}"#,
    )
    .unwrap();
    let empty = empty.to_string_lossy().into_owned();
    let crop = crop_chain(dir.path(), 3403, 17007);
    let scene = samples_file(dir.path(), "scene.jsonl", &[r#"{"id":"a","scene":"sc_1"}"#]);
    let bound = recipe_chain(dir.path(), 7104);
    let mut doc: Value = serde_json::from_str(&std::fs::read_to_string(&bound).unwrap()).unwrap();
    doc["nodes"][0]["params"]["pointCount"] = json!(5);
    let conflict = dir.path().join("conflict.lyflow.json");
    std::fs::write(&conflict, doc.to_string()).unwrap();
    let conflict = conflict.to_string_lossy().into_owned();
    let run = cli(&["run", &bound, "--set", "g.pointCount=5"]);
    assert_eq!(run.code, EXIT_USAGE, "{}", run.err);
    assert!(
        run.err.contains("param_conflict") && run.err.contains("--param count="),
        "{}",
        run.err
    );
    let perturb = |after: &'static str, region: &'static str| {
        vec![
            "perturb",
            crop.as_str(),
            "--after",
            after,
            "--region",
            region,
            "--axis",
            "x=0:1:2",
            "--metric",
            "nodes.c.elementCount",
        ]
    };
    let mut cases: Vec<(Vec<&str>, i32, &str)> = vec![
        (vec![], EXIT_USAGE, "lyflow run"),
        (vec!["nope"], EXIT_USAGE, "不认识的子命令 nope"),
        (
            vec!["run", "x.json", "--nope"],
            EXIT_USAGE,
            "不认识的选项 --nope",
        ),
        // 别的子命令认、这个子命令不认的选项不再被静默忽略
        (
            vec!["validate", "x.json", "--samples", "s.jsonl"],
            EXIT_USAGE,
            "lyflow validate 不支持选项 --samples",
        ),
        (
            vec![
                "sweep",
                &graph,
                "--param",
                "v.x=1:2",
                "--metric",
                "v:cloud.elementCount",
            ],
            EXIT_USAGE,
            "start:end:steps",
        ),
        // 节点不存在是这张图套不上这条 --set，按「图不合法」报 1，不是写法错的 4
        (
            vec!["run", &graph, "--set", "nope.x=1"],
            EXIT_INVALID,
            "没有节点",
        ),
        (
            vec![
                "eval",
                &graph,
                "--samples",
                &scene,
                "--metric",
                "nodes.v.elementCount",
            ],
            EXIT_USAGE,
            "scene",
        ),
        (perturb("sub/g:cloud", HALFSPACE), EXIT_USAGE, "子图"),
        (
            perturb("g:cloud", r#"{"kind":"sphere"}"#),
            EXIT_USAGE,
            "kind",
        ),
        (perturb("nope:cloud", HALFSPACE), EXIT_USAGE, "没有节点"),
        // params：未知节点 / 未知参数按 unknown_node / unknown_param 报用法错 4，不与「图本身不合法」的 1 混在一起
        (
            vec!["params", &graph, "--node", "nope"],
            EXIT_USAGE,
            "unknown_node",
        ),
        (
            vec!["params", &graph, "--set", "nope.seed=1"],
            EXIT_USAGE,
            "unknown_node",
        ),
        (
            vec!["params", &graph, "--set", "g.nope=1"],
            EXIT_USAGE,
            "unknown_param",
        ),
        (
            vec!["params", &graph, "--only", "nope"],
            EXIT_USAGE,
            "--only",
        ),
        (vec!["params"], EXIT_USAGE, "lyflow params"),
        // 被图参数绑定的节点参数不能再 --set：改用 --param；图参数名写错是 unknown_param
        (
            vec!["params", &bound, "--set", "g.pointCount=5"],
            EXIT_USAGE,
            "param_conflict",
        ),
        (
            vec!["validate", &bound, "--param", "nope=1"],
            EXIT_USAGE,
            "unknown_param",
        ),
        // 图里自己写了被绑定的参数：core 的 validate 报 param_conflict
        (vec!["validate", &conflict], EXIT_INVALID, "param_conflict"),
        (vec!["patch", &graph], EXIT_USAGE, "至少给一个动作"),
        (vec!["patch"], EXIT_USAGE, "用法：lyflow patch"),
        // 数字选项写错：以前悄悄当成默认值
        (
            vec!["run", &graph, "--parallel", "4x"],
            EXIT_USAGE,
            "--parallel 要一个非负整数，收到 4x",
        ),
        (
            vec!["run", &graph, "--preview-points", "-5"],
            EXIT_USAGE,
            "--preview-points",
        ),
        (
            vec![
                "eval",
                &graph,
                "--metric",
                "run.durationMs",
                "--parallel",
                "abc",
            ],
            EXIT_USAGE,
            "--parallel",
        ),
        (
            vec!["eval", &graph, "--metric", "run.durationMs", "--jobs", "0"],
            EXIT_USAGE,
            "--jobs",
        ),
        (
            vec![
                "sweep",
                &graph,
                "--param",
                "v.minPointsPerVoxel=1:2:2",
                "--metric",
                "v:cloud.elementCount",
                "--jobs",
                "two",
            ],
            EXIT_USAGE,
            "--jobs",
        ),
        (
            perturb("g:cloud", HALFSPACE)
                .into_iter()
                .chain(["--jobs", "-1"])
                .collect(),
            EXIT_USAGE,
            "--jobs",
        ),
        // 失败的原因也写在 stderr 上：诊断在 stdout 的 JSON 行里，stdout 常被重定向进文件
        (
            vec!["run", &unknown],
            EXIT_INVALID,
            "a：当前 core 没有注册算子 'nope.op'（unknown_op）",
        ),
        (
            vec!["validate", &unknown],
            EXIT_INVALID,
            "1 条错误：\n  a：当前 core 没有注册算子",
        ),
        (
            vec!["run", &empty, "--to", "zzz"],
            EXIT_FAILED,
            "目标不存在: zzz（unknown_node）",
        ),
        (
            vec!["dump", &graph, "v:cloud", "out.pcd", "--format", "asci"],
            EXIT_USAGE,
            "--format 只认 binary / ascii / binary_compressed / profile，收到 asci",
        ),
        (
            vec!["dump", &empty, "zzz:cloud", "out.pcd"],
            EXIT_FAILED,
            "目标不存在: zzz（unknown_node）",
        ),
        // plan、import 没成也说为什么（以前只有「图当前不合法，编译不出计划」「导入失败」）
        (
            vec!["plan", &graph, "--to", "zzz"],
            EXIT_INVALID,
            "目标不存在: zzz（unknown_node）",
        ),
        (
            vec!["import", &graph, "--kind", "nosuchkind"],
            EXIT_INVALID,
            "没有注册 'nosuchkind' 这种导入器",
        ),
    ];
    for spec in super::args::COMMANDS {
        assert_documented_options(spec);
        let required = match spec.name {
            "run" => "--preview-points",
            "sweep" => "--jobs",
            _ => "退出码",
        };
        cases.push((vec![spec.name, "--help"], EXIT_OK, required));
    }
    for (args, code, want) in &cases {
        let r = cli(args);
        assert_eq!(r.code, *code, "{args:?}: {}", r.err);
        assert!(
            r.err.contains(want),
            "{args:?} 的 stderr 缺「{want}」：{}",
            r.err
        );
    }
}

/// sweep 的轴可以是 vec3f 参数（例如 leafSize）：一个标量扫描值要能广播到三个分量。
#[test]
fn sweep_broadcasts_a_scalar_onto_a_vector_param() {
    let dir = workspace("sweepvec");
    let graph = chain(dir.path(), 315);
    let csv = dir.path().join("out.csv");
    let r = cli(&[
        "sweep",
        &graph,
        "--param",
        "v.leafSize=0.01:0.05:5",
        "--metric",
        "v:cloud.elementCount",
        "--csv",
        &csv.to_string_lossy(),
    ]);
    assert_eq!(r.code, EXIT_OK, "{}", r.err);
    let rows = r.lines();
    assert_eq!(rows.len(), 5);
    for row in &rows {
        assert_eq!(row["status"], "ok", "{row}");
        assert!(row["value"].as_f64().unwrap() > 0.0, "{row}");
    }
    // leafSize 越大点越少
    assert!(rows[4]["value"].as_f64().unwrap() < rows[0]["value"].as_f64().unwrap());
    // 源头只算一次
    let reused = rows
        .iter()
        .filter(|r| r["skipped"].as_array().unwrap().iter().any(|v| v == "g"))
        .count();
    assert_eq!(reused, 4, "{}", r.out);

    let text = std::fs::read_to_string(&csv).unwrap();
    assert!(
        text.starts_with("v.leafSize,v:cloud.elementCount"),
        "{text}"
    );
    assert_eq!(text.lines().count(), 6);

    // 快照超出总配额：每组照常出数，stderr 说明几次没存下、为什么
    let r = cli(&[
        "sweep",
        &graph,
        "--param",
        "v.leafSize=0.01:0.05:2",
        "--metric",
        "v:cloud.elementCount",
        "--snapshot-root",
        &dir.path().join("snapshots").to_string_lossy(),
        "--snapshot-max-total-bytes",
        "1",
    ]);
    assert_eq!(r.code, EXIT_OK, "{}", r.err);
    let rows = r.lines();
    assert_eq!(rows.len(), 2, "{}", r.out);
    assert!(
        rows.iter()
            .all(|row| row["value"].is_number() && row["snapshotId"].is_null()),
        "{}",
        r.out
    );
    assert!(
        r.err.contains("2 次运行没有存下快照") && r.err.contains("quota"),
        "{}",
        r.err
    );

    // 扫一个不存在的参数：每组都没过校验。以前 stderr 只有「扫了 2 组」
    let r = cli(&[
        "sweep",
        &graph,
        "--param",
        "v.nope=1:2:2",
        "--metric",
        "v:cloud.elementCount",
    ]);
    assert_eq!(r.code, EXIT_INVALID, "{}", r.err);
    assert!(
        r.err
            .contains("没成的 2 次：validation_failed 2（unknown_param × 2）"),
        "{}",
        r.err
    );
}

/// 只移动了节点的两份图 diff 为空，改了参数、加了节点要报出来；默认值先合进来再比。
#[test]
fn diff_ignores_ui_and_catches_params() {
    let dir = workspace("diff");
    let graph = chain(dir.path(), 310);
    let mut doc: Value = serde_json::from_str(&std::fs::read_to_string(&graph).unwrap()).unwrap();
    for node in doc["nodes"].as_array_mut().unwrap() {
        node["ui"] = json!({"position": {"x": 999, "y": 42}, "title": "挪过的"});
    }
    let moved = dir.path().join("moved.lyflow.json");
    std::fs::write(&moved, doc.to_string()).unwrap();

    let r = cli(&["diff", &graph, &moved.to_string_lossy(), "--json"]);
    assert_eq!(r.code, EXIT_OK, "{}", r.err);
    assert_eq!(r.first()["empty"], true, "{}", r.out);

    doc["nodes"][1]["params"]["leafSize"] = json!([0.05, 0.05, 0.05]);
    doc["nodes"].as_array_mut().unwrap().push(json!({
        "id": "p", "op": "filter.passthrough"
    }));
    let changed = dir.path().join("changed.lyflow.json");
    std::fs::write(&changed, doc.to_string()).unwrap();

    let r = cli(&["diff", &graph, &changed.to_string_lossy(), "--json"]);
    let d = r.first();
    assert_eq!(d["empty"], false);
    assert_eq!(d["nodesAdded"][0]["id"], "p");
    assert_eq!(d["nodesChanged"][0]["id"], "v");
    assert_eq!(
        d["nodesChanged"][0]["params"]["leafSize"]["to"],
        json!([0.05, 0.05, 0.05])
    );

    // 稀疏存储：写一个等于默认值的参数不该被 diff 当成变化
    let mut doc = json!({
        "schemaVersion": 1, "id": "diff-default",
        "nodes": [{"id": "select", "op": "flow.select"}], "edges": []
    });
    let graph = dir.path().join("default.lyflow.json");
    std::fs::write(&graph, doc.to_string()).unwrap();
    // 默认值从 manifest 现取：写死一个数字会在算子调默认值那天变成假绿
    let manifest = cli(&["manifest"]).first();
    let default_path = manifest["operators"]
        .as_array()
        .unwrap()
        .iter()
        .find(|op| op["id"] == "flow.select")
        .and_then(|op| op["params"].as_array())
        .and_then(|ps| ps.iter().find(|p| p["name"] == "path"))
        .map(|p| p["default"].clone())
        .expect("manifest 里没有 flow.select.path");
    doc["nodes"][0]["params"]["path"] = default_path;
    let same = dir.path().join("same.lyflow.json");
    std::fs::write(&same, doc.to_string()).unwrap();
    let r = cli(&[
        "diff",
        &graph.to_string_lossy(),
        &same.to_string_lossy(),
        "--json",
    ]);
    assert_eq!(r.first()["empty"], true, "{}", r.out);

    // 子图实例上的提升参数按子图声明的默认值比；图输出按指向的节点与端口比，label 不算
    let base = json!({
        "schemaVersion": 1, "id": "diff-sub",
        "nodes": [{"id": "s", "op": "sub:clean"}, {"id": "t", "op": "cloud.statistics"}],
        "edges": [],
        "subgraphs": {"clean": {
            "name": "去噪", "nodes": [{"id": "v", "op": "filter.voxel_grid"}], "edges": [],
            "inputs": [], "outputs": [],
            "params": [{"name": "leaf", "type": "float", "default": 0.02,
                        "binds": [{"node": "v", "param": "leafSize"}]}]
        }},
        "outputs": {"r": {"node": "t", "port": "height"}}
    });
    let before = dir.path().join("before.lyflow.json");
    std::fs::write(&before, base.to_string()).unwrap();
    let cases = [
        (
            "/nodes/0/params",
            json!({"leaf": 0.5}),
            "/nodesChanged/0/params",
            json!({"leaf": {"from": 0.02, "to": 0.5}}),
            "leaf: 0.02 -> 0.5",
        ),
        (
            "/nodes/0/params",
            json!({"leaf": 0.02}),
            "/empty",
            json!(true),
            "",
        ),
        (
            "/nodes/1/params",
            json!({"nope": 1}),
            "/nodesChanged/0/params",
            json!({"nope": {"from": null, "to": 1}}),
            "nope: null -> 1",
        ),
        (
            "/outputs",
            json!({"r": {"node": "t", "port": "statistics"}}),
            "/outputs",
            json!([{"name": "r", "change": "modified",
                    "from": {"node": "t", "port": "height"},
                    "to": {"node": "t", "port": "statistics"}}]),
            "~ 图输出 \"r\": t:height -> t:statistics",
        ),
        (
            "/outputs",
            json!({"q": {"node": "t", "port": "height"}}),
            "/outputs",
            json!([{"name": "q", "change": "added"}, {"name": "r", "change": "removed"}]),
            "~ 图输出 \"q\" \"added\"",
        ),
        (
            "/outputs",
            json!({"r": {"node": "t", "port": "height", "label": "高度"}}),
            "/empty",
            json!(true),
            "",
        ),
    ];
    for (at, value, pointer, want, text) in cases {
        let mut doc = base.clone();
        let (parent, key) = at.rsplit_once('/').unwrap();
        doc.pointer_mut(parent).unwrap()[key] = value;
        let after = dir.path().join("after.lyflow.json");
        std::fs::write(&after, doc.to_string()).unwrap();
        let files = [before.to_string_lossy(), after.to_string_lossy()];
        let r = cli(&["diff", &files[0], &files[1], "--json"]);
        let d = r.first();
        assert_eq!(d.pointer(pointer), Some(&want), "{at}: {d}");
        assert_eq!(d["empty"], text.is_empty(), "{at}: {d}");
        let human = cli(&["diff", &files[0], &files[1]]);
        assert!(human.out.contains(text), "{at}: {}", human.out);
    }
    // 反过来比：删掉的参数也要报
    let mut doc = base.clone();
    doc["nodes"][1]["params"] = json!({"nope": 1});
    std::fs::write(dir.path().join("after.lyflow.json"), doc.to_string()).unwrap();
    let r = cli(&[
        "diff",
        &dir.path().join("after.lyflow.json").to_string_lossy(),
        &before.to_string_lossy(),
        "--json",
    ]);
    assert_eq!(
        r.first()["nodesChanged"][0]["params"],
        json!({"nope": {"from": 1, "to": null}}),
        "{}",
        r.out
    );
}

/// 旧节点只报手动修改说明：迁移诊断不让 migrate 失败，--write 也不改写旧节点；
/// 图里带契约升级请求时 plan / validate 要求先迁移，migrate 报错也不改写。
#[test]
fn migrate_reports_and_optionally_writes() {
    let dir = workspace("migrate");
    let doc = json!({
        "schemaVersion": 1, "id": "01J8XQZ4K7N3M2R5V8W1YB6TCF",
        "nodes": [
            {"id": "g", "op": "gen.synthetic", "params": {"pointCount": 1000}},
            {"id": "s", "op": "filter.random_sample", "opVersion": "1.0.0",
             "params": {"keepCount": 250, "seed": 3}}
        ],
        "edges": [
            {"id": "e", "from": {"node": "g", "port": "cloud"},
                        "to": {"node": "s", "port": "cloud"}}
        ]
    });
    let file = dir.path().join("old.lyflow.json");
    let before = serde_json::to_string_pretty(&doc).unwrap();
    std::fs::write(&file, &before).unwrap();
    let path = file.to_string_lossy().into_owned();

    for args in [vec!["migrate", &path], vec!["migrate", &path, "--write"]] {
        let r = cli(&args);
        assert_eq!(r.code, EXIT_OK, "{}", r.err);
        let report = r.first();
        let migrations = report["migrations"].as_array().unwrap();
        assert_eq!(migrations.len(), 1, "{report}");
        assert_eq!(migrations[0]["nodeId"], "s");
        assert!(!migrations[0]["notes"].as_array().unwrap().is_empty());
        assert_eq!(report["written"], Value::Null);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), before);
    }

    // 图里带着契约升级请求：plan / validate 要求先离线迁移，migrate --write 报错且不改写
    for request in [
        json!({"schemaVersion":999,"rules":[]}),
        Value::Null,
        json!([]),
    ] {
        let graph = json!({"schemaVersion":1,"id":"upgrade-forwarding","nodes":[{"id":"n","op":"value.number","params":{}}],"edges":[],"contractUpgrade":request});
        let before = graph.to_string();
        std::fs::write(&file, &before).unwrap();
        for command in ["plan", "validate"] {
            let r = cli(&[command, &path]);
            assert_ne!(r.code, EXIT_OK, "{command} accepted {request}");
            let diagnostics = r.first();
            assert!(
                diagnostics.as_array().unwrap().iter().any(|d| {
                    d["code"] == "migration_required" && d["nodeId"].as_str() == Some("")
                }),
                "{command}: {diagnostics}"
            );
        }
        let migrated = cli(&["migrate", &path, "--write"]);
        assert_ne!(migrated.code, EXIT_OK, "migrate accepted {request}");
        assert!(
            migrated.first()["diagnostics"]
                .as_array()
                .unwrap()
                .iter()
                .any(|d| d["severity"] == "error")
        );
        assert_eq!(std::fs::read_to_string(&file).unwrap(), before);
    }
}

fn samples_file(dir: &Path, name: &str, lines: &[&str]) -> String {
    let file = dir.join(name);
    std::fs::write(&file, format!("{}\n", lines.join("\n"))).unwrap();
    file.to_string_lossy().into_owned()
}

/// eval 每个样本一行、每个指标按 holdout 分组统计、写 CSV；`--summary` 时每行带这一次运行的结论。
#[test]
fn eval_reports_rows_and_per_group_statistics() {
    let dir = workspace("eval");
    let graph = chain(dir.path(), 320);
    let samples = samples_file(
        dir.path(),
        "s.jsonl",
        &[
            r#"{"id":"a","set":{"g.seed":3201},"tags":{"half":"a"}}"#,
            r#"{"id":"b","set":{"g.seed":3202},"tags":{"half":"a"}}"#,
            r#"{"id":"c","set":{"g.seed":3203},"tags":{"half":"b"}}"#,
        ],
    );
    let base = ["eval", &graph, "--samples", &samples];
    let paths = ["nodes.v.elementCount", "run.durationMs"];
    let listed = cli(&[&base[..], &["--list-metrics"]].concat());
    assert_eq!(listed.code, EXIT_OK, "{}", listed.err);
    let first = listed.first();
    assert_eq!(first["kind"], "metric_paths");
    assert_eq!(first["sample"], "a");
    let invalid = cli(&[&base[..], &["--metric", "outputs.gap"]].concat());
    assert_eq!(invalid.code, EXIT_USAGE, "{}", invalid.out);
    assert!(invalid.err.contains("outputs.gap"), "{}", invalid.err);
    for path in paths {
        assert!(
            first["paths"].as_array().unwrap().iter().any(|v| v == path),
            "{path}: {first}"
        );
        assert!(invalid.err.contains(path), "{path}: {}", invalid.err);
    }
    assert_eq!(
        cli(&[&base[..], &["--metric", "gap"]].concat()).code,
        EXIT_USAGE
    );

    let csv = dir.path().join("eval.csv");
    let r = cli(&[
        &base[..],
        &[
            "--metric",
            paths[0],
            "--metric",
            paths[1],
            "--holdout",
            "half=b",
            "--csv",
            &csv.to_string_lossy(),
        ],
    ]
    .concat());
    assert_eq!(r.code, EXIT_OK, "{}", r.err);
    let lines = r.lines();
    let rows: Vec<&Value> = lines.iter().filter(|l| l["kind"] == "eval_row").collect();
    let summaries: Vec<&Value> = lines
        .iter()
        .filter(|l| l["kind"] == "eval_summary")
        .collect();
    assert_eq!(rows.len(), 3);
    assert_eq!(summaries.len(), 2, "每个 metric 一行 summary");

    assert_eq!(rows[0]["sample"], "a");
    assert_eq!(rows[0]["status"], "ok");
    assert_eq!(rows[0]["holdout"], false);
    assert_eq!(rows[0]["tags"]["half"], "a");
    assert!(rows[0]["metrics"]["nodes.v.elementCount"].as_f64().unwrap() > 0.0);
    assert_eq!(rows[2]["holdout"], true);
    // ADR-0022：run summary 默认不带（体积是逐行的，一维 bundle 就 6 KB），--summary 时才带
    assert!(rows.iter().all(|r| r["summary"].is_null()), "{}", r.out);

    let first = summaries[0];
    assert_eq!(first["metric"], "nodes.v.elementCount");
    assert_eq!(first["groups"]["train"]["n"], 2);
    assert_eq!(first["groups"]["train"]["ok"], 2);
    assert_eq!(first["groups"]["holdout"]["n"], 1);
    assert!(
        first["groups"]["holdout"]["std"].is_null(),
        "n<2 时 std 是 null"
    );
    assert!(first["groups"]["train"]["std"].as_f64().unwrap() >= 0.0);

    let text = std::fs::read_to_string(&csv).unwrap();
    assert!(
        text.starts_with("paramSet,sample,holdout,status,nodes.v.elementCount,run.durationMs"),
        "{text}"
    );
    assert_eq!(text.lines().count(), 4);

    let r = cli(&[&base[..], &["--metric", paths[0], "--summary"]].concat());
    assert_eq!(r.code, EXIT_OK, "{}", r.err);
    let rows: Vec<Value> = r
        .lines()
        .into_iter()
        .filter(|l| l["kind"] == "eval_row")
        .collect();
    assert_eq!(rows.len(), 3);
    for row in &rows {
        assert_eq!(row["summary"]["status"], "ok", "{row}");
        // 同样的样本上一遍刚跑过，这一遍多半命中缓存
        let state = &row["summary"]["nodes"]["v"]["state"];
        assert!(state == "done" || state == "skipped", "{row}");
        assert!(row["summary"]["contractViolations"].is_array());
    }

    // 不给样本就跑一次图；sweep 那套老写法 `v:cloud.elementCount` eval 也认
    let once = cli(&["eval", &graph, "--metric", "v:cloud.elementCount"]);
    assert_eq!(once.code, EXIT_OK, "{}", once.err);
    let rows: Vec<Value> = once
        .lines()
        .into_iter()
        .filter(|l| l["kind"] == "eval_row")
        .collect();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["sample"], "-");
    assert!(
        rows[0]["metrics"]["v:cloud.elementCount"].as_f64().unwrap() > 0.0,
        "{}",
        rows[0]
    );
}

/// 参数组与样本相乘；`--jobs` 同时跑几次，输出与一次接一次时逐行相同（durationMs 除外），出错时停在同一行。
#[test]
fn eval_crosses_parameter_sets_with_samples() {
    let dir = workspace("evalparam");
    let graph = chain(dir.path(), 322);
    let samples = samples_file(
        dir.path(),
        "s.jsonl",
        &[
            r#"{"id":"a","set":{"g.seed":3221}}"#,
            r#"{"id":"b","set":{"g.seed":3222}}"#,
        ],
    );
    let args = [
        "eval",
        &graph,
        "--samples",
        &samples,
        "--param",
        "v.minPointsPerVoxel=1:3:3",
        "--metric",
        "nodes.v.elementCount",
    ];
    let r = cli(&args);
    assert_eq!(r.code, EXIT_OK, "{}", r.err);
    let lines = r.lines();
    let rows: Vec<&Value> = lines.iter().filter(|l| l["kind"] == "eval_row").collect();
    assert_eq!(rows.len(), 6);
    assert_eq!(rows[0]["paramSet"], 0);
    assert_eq!(rows[0]["params"]["v.minPointsPerVoxel"], 1.0);
    assert_eq!(rows[5]["paramSet"], 2);
    assert_eq!(rows[5]["params"]["v.minPointsPerVoxel"], 3.0);
    let summaries: Vec<&Value> = lines
        .iter()
        .filter(|l| l["kind"] == "eval_summary")
        .collect();
    assert_eq!(summaries.len(), 3);
    let mean = |s: &Value| s["groups"]["all"]["mean"].as_f64().unwrap();
    assert!(mean(summaries[2]) < mean(summaries[0]));

    // --jobs：同时跑几次，输出与一次接一次时逐行相同（durationMs 除外）
    let jobs = cli(&[&args[..], &["--jobs", "4"]].concat());
    assert_eq!(jobs.code, EXIT_OK, "{}", jobs.err);
    assert_eq!(without_durations(jobs.lines()), without_durations(lines));

    // 几次运行同时往一个快照根里存：一边统计配额，一边有别的快照在改名，或因过期被清理。
    // 配额够用时每行都有快照；用完时照常跑完，没存下的行写明是配额不够，存下的不超过配额
    let many: Vec<String> = (0..40)
        .map(|i| format!(r#"{{"id":"s{i}","set":{{"g.pointCount":500,"g.seed":{i}}}}}"#))
        .collect();
    let many = samples_file(
        dir.path(),
        "many.jsonl",
        &many.iter().map(String::as_str).collect::<Vec<_>>(),
    );
    const QUOTA: u64 = 300_000;
    for (name, option, value) in [
        ("keep", "--snapshot-retention-days", "0"),
        ("prune", "--snapshot-retention-days", "0.0000001"),
        ("quota", "--snapshot-max-total-bytes", &QUOTA.to_string()),
    ] {
        let root = dir.path().join(name);
        let r = cli(&[
            "eval",
            &graph,
            "--samples",
            &many,
            "--metric",
            "nodes.v.elementCount",
            "--no-cache",
            "--jobs",
            "4",
            "--snapshot-root",
            &root.to_string_lossy(),
            option,
            value,
        ]);
        assert_eq!(r.code, EXIT_OK, "{name}：{}", r.err);
        let lines = r.lines();
        let (saved, missing): (Vec<&Value>, Vec<&Value>) = lines
            .iter()
            .filter(|l| l["kind"] == "eval_row")
            .partition(|l| l["snapshotId"].is_string());
        assert_eq!(saved.len() + missing.len(), 40, "{name}");
        let dirs: Vec<PathBuf> = std::fs::read_dir(&root)
            .unwrap()
            .map(|e| e.unwrap().path())
            .filter(|p| p.is_dir())
            .collect();
        assert!(
            dirs.iter().all(|d| d.join("snapshot.json").is_file()
                && !d
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with("pending-")),
            "{name}：{dirs:?}"
        );
        if name != "quota" {
            assert!(missing.is_empty(), "{name}：{}", r.err);
        } else {
            let stored: u64 = dirs
                .iter()
                .flat_map(|d| std::fs::read_dir(d).unwrap())
                .map(|f| f.unwrap().metadata().unwrap().len())
                .sum();
            assert!(stored > 0 && stored <= QUOTA, "{stored}");
            assert!(
                !missing.is_empty()
                    && missing.iter().all(|l| {
                        l["errors"][0]["message"]
                            .as_str()
                            .unwrap()
                            .contains("quota exceeded")
                    }),
                "{missing:?}"
            );
            let told = format!("{} 次运行没有存下快照", missing.len());
            assert!(r.err.contains(&told), "{}", r.err);
        }
        if name != "prune" {
            assert_eq!(dirs.len(), saved.len(), "{name}");
            assert!(
                saved
                    .iter()
                    .all(|l| root.join(l["snapshotId"].as_str().unwrap()).is_dir())
            );
        }
    }

    // 某个样本自己就跑不起来（set 写到了不存在的节点）：--jobs 与一次接一次停在同一行 ——
    // 排在它前面的照常交出，然后报错退出 2；排在后面、已经起了的那几次结果丢掉
    let broken = samples_file(
        dir.path(),
        "broken.jsonl",
        &[
            r#"{"id":"a","set":{"g.seed":3271}}"#,
            r#"{"id":"b","set":{"g.seed":3272}}"#,
            r#"{"id":"c","set":{"nope.seed":1}}"#,
            r#"{"id":"d","set":{"g.seed":3274}}"#,
            r#"{"id":"e","set":{"g.seed":3275}}"#,
        ],
    );
    let args = [
        "eval",
        &graph,
        "--samples",
        &broken,
        "--metric",
        "nodes.v.elementCount",
    ];
    let serial = cli(&args);
    let jobs = cli(&[&args[..], &["--jobs", "3"]].concat());
    for r in [&serial, &jobs] {
        assert_eq!(r.code, EXIT_FAILED, "{} / {}", r.out, r.err);
        assert!(r.err.contains("nope"), "{}", r.err);
        let ids: Vec<Value> = r
            .lines()
            .into_iter()
            .filter(|l| l["kind"] == "eval_row")
            .map(|l| l["sample"].clone())
            .collect();
        assert_eq!(ids, vec![json!("a"), json!("b")]);
    }
}

/// 放行 `lines` 行，之后每次写都以 `kind` 失败。
struct FailingOut {
    lines: usize,
    kind: std::io::ErrorKind,
}

impl Write for FailingOut {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if self.lines == 0 {
            return Err(self.kind.into());
        }
        self.lines -= buf.iter().filter(|b| **b == b'\n').count();
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// stdout 写不出去时不能报成功：退出码非零，stderr 分清下游关闭与写入出错。批量命令的结果只去 stdout 时
/// 不再起新的运行；另写表格或快照的照常跑完，已有的完整表格不会被残缺的盖掉。
#[test]
fn a_failed_stdout_stops_new_runs_and_exits_nonzero() {
    use std::io::ErrorKind::{BrokenPipe, StorageFull};
    let dir = workspace("stdout-failure");
    let graph = chain(dir.path(), 330);
    let crop = crop_chain(dir.path(), 3405, 17009);
    let samples = samples_file(
        dir.path(),
        "s.jsonl",
        &[
            r#"{"id":"a","set":{"g.seed":3301}}"#,
            r#"{"id":"b","set":{"g.seed":3302}}"#,
            r#"{"id":"c","set":{"g.seed":3303}}"#,
            r#"{"id":"d","set":{"g.seed":3304}}"#,
        ],
    );
    let metric = ["--metric", "nodes.v.elementCount"];
    let eval = [&["eval", &graph, "--samples", &samples][..], &metric].concat();
    let sweep = [
        &["sweep", &graph, "--param", "v.leafSize=0.01:0.05:4"][..],
        &metric,
    ]
    .concat();
    let perturb = vec![
        "perturb",
        &crop,
        "--after",
        "g:cloud",
        "--region",
        HALFSPACE,
        "--axis",
        "x=-0.04:0.04:4",
        "--metric",
        "nodes.c.elementCount",
    ];
    let csv = dir.path().join("rows.csv");
    let to_csv = ["--csv", &csv.to_string_lossy()];
    let root = dir.path().join("snapshots");
    let to_snapshots = ["--snapshot-root", &root.to_string_lossy()];
    // 第一行写得出去、第二行写不出去：只去 stdout 的正好跑了两次，另有文件要写的四次跑满
    let cases: Vec<(Vec<&str>, &str)> = vec![
        (vec!["samples", "--samples", &samples], ""),
        (vec!["run", &graph, "--outputs"], "run ok"),
        (eval.clone(), "= 2 次运行"),
        ([&eval[..], &["--jobs", "2"]].concat(), "= 2 次运行"),
        (sweep.clone(), "扫了 2 组"),
        (perturb.clone(), "= 2 次运行"),
        ([&eval[..], &to_csv].concat(), "= 4 次运行"),
        (
            [&eval[..], &to_csv, &["--jobs", "2"]].concat(),
            "= 4 次运行",
        ),
        ([&sweep[..], &to_csv].concat(), "扫了 4 组"),
        ([&perturb[..], &to_csv].concat(), "= 4 次运行"),
        ([&eval[..], &to_snapshots].concat(), "= 4 次运行"),
        ([&sweep[..], &to_snapshots].concat(), "扫了 4 组"),
    ];
    for (kind, reason) in [
        (BrokenPipe, "标准输出的接收端已关闭"),
        (StorageFull, "标准输出写入失败"),
    ] {
        for (args, runs) in &cases {
            let owned: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
            let out = sink_of(FailingOut { lines: 1, kind });
            let (code, err) = cli_into(&owned, &out);
            assert_eq!(code, EXIT_FAILED, "{args:?}: {err}");
            assert!(err.contains(reason), "{args:?}: {err}");
            assert!(err.contains(runs), "{args:?}: {err}");
            if args.contains(&"--csv") {
                let table = std::fs::read_to_string(&csv).unwrap();
                assert_eq!(table.lines().count(), 5, "{args:?}: {table}");
                std::fs::remove_file(&csv).unwrap();
            }
        }
    }
}

fn without_durations(lines: Vec<Value>) -> Vec<Value> {
    lines
        .into_iter()
        .map(|mut l| {
            if let Some(obj) = l.as_object_mut() {
                obj.remove("durationMs");
            }
            l
        })
        .collect()
}

#[test]
fn eval_reads_dumped_clouds_by_glob_and_reports_missing_files_per_sample() {
    let dir = workspace("evalglob");
    let clouds = dir.path().join("clouds");
    std::fs::create_dir_all(&clouds).unwrap();
    let source = chain(dir.path(), 325);
    for name in ["one", "two"] {
        let target = clouds.join(format!("{name}.pcd"));
        let d = cli(&["dump", &source, "v:cloud", &target.to_string_lossy()]);
        assert_eq!(d.code, EXIT_OK, "{}", d.err);
        assert!(std::fs::metadata(&target).unwrap().len() > 1000);
        let last = d.lines().pop().unwrap();
        assert_eq!(last["kind"], "dump_written");
        assert!(last["elementCount"].as_f64().unwrap() > 0.0);
    }

    // 端口写错：说这个节点有哪些输出（以前只有「结果仓里没有 v.nope」）
    let r = cli(&[
        "dump",
        &source,
        "v:nope",
        &dir.path().join("out.pcd").to_string_lossy(),
    ]);
    assert_eq!(r.code, EXIT_USAGE, "{}", r.err);
    assert!(
        r.err
            .contains("节点 v 没有输出端口 nope（它的输出：cloud）"),
        "{}",
        r.err
    );

    let doc = json!({
        "schemaVersion": 1, "id": "01J8XQZ4K7N3M2R5V8W1YB6TD1",
        "nodes": [{"id": "r", "op": "io.load_pcd", "params": {"path": "placeholder.pcd"}}],
        "edges": []
    });
    let file = dir.path().join("load.lyflow.json");
    std::fs::write(&file, doc.to_string()).unwrap();
    let pattern = format!("{}/*.pcd", clouds.to_string_lossy().replace('\\', "/"));

    let r = cli(&[
        "eval",
        &file.to_string_lossy(),
        "--samples-glob",
        &pattern,
        "--bind",
        "r.path",
        "--metric",
        "nodes.r.elementCount",
    ]);
    assert_eq!(r.code, EXIT_OK, "{} / {}", r.out, r.err);
    let lines = r.lines();
    let rows: Vec<&Value> = lines.iter().filter(|l| l["kind"] == "eval_row").collect();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["sample"], "one");
    assert_eq!(rows[1]["sample"], "two");
    assert!(rows[0]["metrics"]["nodes.r.elementCount"].as_f64().unwrap() > 0.0);
    let no_bind = cli(&[
        "eval",
        &file.to_string_lossy(),
        "--samples-glob",
        &pattern,
        "--metric",
        "nodes.r.elementCount",
    ]);
    assert_eq!(no_bind.code, EXIT_USAGE);

    let samples = samples_file(
        dir.path(),
        "s.jsonl",
        &[r#"{"id":"missing","set":{"r.path":"没有这个文件.pcd"}}"#],
    );
    let r = cli(&[
        "eval",
        &file.to_string_lossy(),
        "--samples",
        &samples,
        "--metric",
        "nodes.r.elementCount",
    ]);
    assert_eq!(r.code, EXIT_FAILED, "{} / {}", r.out, r.err);
    let row = r
        .lines()
        .into_iter()
        .find(|l| l["kind"] == "eval_row")
        .unwrap();
    assert_eq!(row["status"], "failed");
    assert!(row["metrics"]["nodes.r.elementCount"].is_null());
    let error = &row["errors"][0];
    assert_eq!(error["nodeId"], "r", "{row}");
    assert!(
        error["code"].is_string() && error["message"].is_string(),
        "{row}"
    );
    let summary = r
        .lines()
        .into_iter()
        .find(|l| l["kind"] == "eval_summary")
        .unwrap();
    assert_eq!(summary["groups"]["all"]["ok"], 0);
    assert!(
        summary["groups"]["all"]["failCodes"]
            .as_object()
            .unwrap()
            .values()
            .any(|v| v == 1),
        "{summary}"
    );
}

/// 惰性分支没跑到的样本这次没有值，只记 null，排在第一个也不影响其余样本；
/// 路径写错仍退出 4 并列出能写的，字段名在第一个给得出值的样本上核对。
#[test]
fn eval_and_perturb_distinguish_inactive_values_from_wrong_paths() {
    let dir = workspace("evalinactive");
    let doc = json!({
        "schemaVersion": 1, "id": "01J8XQZ4K7N3M2R5V8W1YB6TD4",
        "nodes": [
            {"id": "on", "op": "value.boolean", "params": {"value": true}},
            {"id": "g", "op": "gen.synthetic", "params": {"pointCount": 500, "seed": 3311}},
            {"id": "sa", "op": "cloud.statistics"},
            {"id": "pick", "op": "flow.select", "params": {"path": "value"}}
        ],
        "edges": [
            {"id": "e1", "from": {"node": "g", "port": "cloud"}, "to": {"node": "sa", "port": "cloud"}},
            {"id": "e2", "from": {"node": "on", "port": "value"}, "to": {"node": "pick", "port": "cond"}},
            {"id": "e3", "from": {"node": "sa", "port": "statistics"}, "to": {"node": "pick", "port": "a"}},
            {"id": "e4", "from": {"node": "on", "port": "value"}, "to": {"node": "pick", "port": "b"}}
        ],
        "outputs": {"gap": {"node": "sa", "port": "height"}}
    });
    let graph = dir.path().join("select.lyflow.json");
    std::fs::write(&graph, doc.to_string()).unwrap();
    let graph = graph.to_string_lossy().into_owned();
    let off = r#"{"id":"off","set":{"on.value":false}}"#;
    let (on, on2) = (r#"{"id":"on"}"#, r#"{"id":"on2","set":{"g.seed":3312}}"#);
    let off_first = samples_file(dir.path(), "off.jsonl", &[off, on, on2]);
    let on_first = samples_file(dir.path(), "on.jsonl", &[on, off]);
    let eval = |samples: &str, extra: &[&str]| {
        // 不走缓存：pick 命中缓存时不再要上游，sa 就一直没跑到
        let base = ["eval", &graph, "--samples", samples, "--no-cache"];
        cli(&[&base[..], extra].concat())
    };
    let rows = |r: &Ran| -> Vec<Value> {
        r.lines()
            .into_iter()
            .filter(|l| l["kind"] == "eval_row")
            .collect()
    };

    let emitted = eval(
        &on_first,
        &[
            "--emit",
            "nodes.sa.statistics",
            "--emit",
            "outputs.gap.value",
            "--emit",
            "outputs.gap.nope",
        ],
    );
    assert_eq!(emitted.code, EXIT_OK, "{}", emitted.err);
    let lines = emitted.lines();
    let row = lines.iter().find(|l| l["kind"] == "eval_row").unwrap();
    assert!(row["values"]["nodes.sa.statistics"].is_object(), "{row}");
    assert!(row["values"]["outputs.gap.value"].is_number(), "{row}");
    assert!(row["values"]["outputs.gap.nope"].is_null(), "{row}");
    assert!(
        lines.iter().all(|l| l["kind"] != "eval_summary"),
        "只给 --emit 时没有指标统计"
    );

    let paths = [
        "outputs.gap",
        "nodes.sa.height.value",
        "nodes.sa.durationMs",
    ];
    let mut args = vec!["--emit", "nodes.sa.statistics", "--emit", "outputs.gap"];
    for p in paths {
        args.extend(["--metric", p]);
    }
    for jobs in ["1", "3"] {
        let r = eval(&off_first, &[&args[..], &["--jobs", jobs]].concat());
        assert_eq!(r.code, EXIT_OK, "jobs {jobs}: {} / {}", r.out, r.err);
        let got = rows(&r);
        assert_eq!(got.len(), 3, "{}", r.out);
        for p in paths {
            assert!(got[0]["metrics"][p].is_null(), "{p}: {}", got[0]);
            assert!(got[1]["metrics"][p].is_number(), "{p}: {}", got[1]);
        }
        assert!(got[0]["values"]["nodes.sa.statistics"].is_null());
        assert!(got[1]["values"]["nodes.sa.statistics"].is_object());
        let summary = r
            .lines()
            .into_iter()
            .find(|l| l["kind"] == "eval_summary" && l["metric"] == "outputs.gap")
            .unwrap();
        assert_eq!(
            summary["groups"]["all"]["failCodes"]["metric_missing"], 1,
            "{summary}"
        );
    }

    // 续跑与一次跑完一样：剩下的第一个样本没有值，或缺了前面样本已经对上的字段，都只记 null
    let args = [
        "--metric",
        "outputs.gap",
        "--metric",
        "nodes.pick.out.count",
    ];
    let whole = eval(&on_first, &args);
    let done = samples_file(dir.path(), "done.jsonl", &[&rows(&whole)[0].to_string()]);
    let resumed = eval(&on_first, &[&args[..], &["--resume-rows", &done]].concat());
    for r in [&whole, &resumed] {
        assert_eq!(r.code, EXIT_OK, "{} / {}", r.out, r.err);
        let last = &rows(r).pop().unwrap()["metrics"];
        assert_eq!(last["outputs.gap"], Value::Null);
        assert_eq!(last["nodes.pick.out.count"], Value::Null);
    }

    let old = samples_file(
        dir.path(),
        "old.jsonl",
        &[
            r#"{"kind":"eval_row","paramSet":0,"params":{},"sample":"on","status":"failed","metrics":{"run.durationMs":null},"errors":["io"]}"#,
        ],
    );
    let invalid = eval(
        &on_first,
        &["--metric", "run.durationMs", "--resume-rows", &old],
    );
    assert_eq!(invalid.code, EXIT_USAGE, "{}", invalid.out);
    assert!(invalid.err.contains("errors"), "{}", invalid.err);

    // 写错的路径：名字不在图上当场报；字段名要等第一个有值的样本，之前的行照常交出
    for (flag, typo, right, before) in [
        ("--metric", "outputs.gpa", "outputs.gap", 0),
        ("--metric", "nodes.sa.hieght", "nodes.sa.height", 0),
        (
            "--metric",
            "nodes.nope.durationMs",
            "nodes.on.durationMs",
            0,
        ),
        ("--metric", "outputs.gap.vaule", "outputs.gap.value", 1),
        ("--emit", "nodes.sa.hieght", "nodes.sa.height", 0),
        ("--emit", "outputs.gpa", "nodes.sa.statistics", 0),
    ] {
        for jobs in ["1", "3"] {
            let r = eval(&off_first, &[flag, typo, "--jobs", jobs]);
            assert_eq!(r.code, EXIT_USAGE, "{typo}: {} / {}", r.out, r.err);
            assert!(
                r.err.contains(typo) && r.err.contains(right),
                "{typo}: {}",
                r.err
            );
            assert_eq!(rows(&r).len(), before, "{typo}: {}", r.out);
        }
    }

    // perturb 读锚点那一遍走同一条路：取不到锚点的样本判失败，其余照常扫
    let region = r#"{"kind":"halfspace","point":[0,0,0],"normal":[1,0,0],
                     "pointFrom":{"x":{"path":"outputs.gap"}}}"#;
    let r = cli(&[
        "perturb",
        &graph,
        "--after",
        "g:cloud",
        "--region",
        region,
        "--axis",
        "x=-0.01:0.01:3",
        "--metric",
        "nodes.pick.out.count",
        "--samples",
        &off_first,
        "--no-cache",
    ]);
    assert_eq!(r.code, EXIT_FAILED, "{} / {}", r.out, r.err);
    let anchors: Vec<Value> = r
        .lines()
        .into_iter()
        .filter(|l| l["kind"] == "perturb_anchor")
        .map(|l| l["status"].clone())
        .collect();
    assert_eq!(anchors, ["anchor_missing", "ok", "ok"], "{}", r.out);
}

fn crop_chain(dir: &Path, seed: i64, count: i64) -> String {
    let doc = json!({
        "schemaVersion": 1,
        "id": "01J8XQZ4K7N3M2R5V8W1YB6TP1",
        "name": "perturb",
        "nodes": [
            {"id": "g", "op": "gen.synthetic",
             "params": {"pointCount": count, "seed": seed, "outlierRatio": 0.0}},
            {"id": "c", "op": "filter.crop_box",
             "params": {"min": [0.05, -10.0, -10.0], "max": [10.0, 10.0, 10.0]}}
        ],
        "edges": [
            {"id": "e1", "from": {"node": "g", "port": "cloud"},
                         "to": {"node": "c", "port": "cloud"}}
        ]
    });
    let file = dir.join("p.lyflow.json");
    std::fs::write(&file, serde_json::to_string_pretty(&doc).unwrap()).unwrap();
    file.to_string_lossy().into_owned()
}

const HALFSPACE: &str = r#"{"kind":"halfspace","point":[0,0,0],"normal":[1,0,0]}"#;

/// perturb 在端口后插入平移节点、逐个位移跑一遍、按样本拟合斜率；读数不动时 --expect 判失败。
#[test]
fn perturb_measures_the_slope_at_fixed_and_per_sample_anchors() {
    let dir = workspace("perturb");
    let graph = crop_chain(dir.path(), 3401, 17003);
    let run = |region: &str, metric: &str, options: &[&str]| {
        let base = [
            "perturb",
            &graph,
            "--after",
            "g:cloud",
            "--region",
            region,
            "--axis",
            "x=-0.04:0.04:5",
            "--metric",
            metric,
        ];
        cli(&[&base[..], options].concat())
    };
    let r = run(HALFSPACE, "nodes.c.elementCount", &[]);
    assert_eq!(r.code, EXIT_OK, "{} / {}", r.out, r.err);
    let lines = r.lines();
    let rows: Vec<&Value> = lines
        .iter()
        .filter(|l| l["kind"] == "perturb_row")
        .collect();
    assert_eq!(rows.len(), 5);
    assert!((rows[0]["displacement"].as_f64().unwrap() + 0.04).abs() < 1e-12);
    assert!(rows[2]["displacement"].as_f64().unwrap().abs() < 1e-12);
    assert!((rows[4]["displacement"].as_f64().unwrap() - 0.04).abs() < 1e-12);
    assert_eq!(rows[0]["sample"], "-");

    let counts: Vec<f64> = rows
        .iter()
        .map(|r| r["metrics"]["nodes.c.elementCount"].as_f64().unwrap())
        .collect();
    assert!(counts[0] < counts[4], "{counts:?}");

    let per: Vec<&Value> = lines
        .iter()
        .filter(|l| l["kind"] == "perturb_sample")
        .collect();
    assert_eq!(per.len(), 1);
    assert_eq!(per[0]["n"], 5);
    assert!(per[0]["slope"].as_f64().unwrap() > 0.0, "{}", per[0]);
    assert!(per[0]["slopeNeg"].as_f64().unwrap() > 0.0, "{}", per[0]);
    assert!(per[0]["slopePos"].as_f64().unwrap() > 0.0, "{}", per[0]);
    assert!(per[0]["pass"].is_null(), "没给 --expect 时不判定");

    let sum = lines
        .iter()
        .find(|l| l["kind"] == "perturb_summary")
        .unwrap();
    assert_eq!(sum["samples"], 1);
    assert_eq!(sum["signFold"], 0);
    assert_eq!(sum["nonResponsive"], 0);
    assert_eq!(sum["metric"], "nodes.c.elementCount");
    assert!(r.err.contains("__perturb"), "{}", r.err);

    // 读数不随位移动（源头点数）：给了 --expect 就判不过、计入 nonResponsive，退出 2
    let r = run(HALFSPACE, "nodes.g.elementCount", &["--expect", "1"]);
    assert_eq!(r.code, EXIT_FAILED, "{} / {}", r.out, r.err);
    let lines = r.lines();
    let per = lines
        .iter()
        .find(|l| l["kind"] == "perturb_sample")
        .unwrap();
    assert_eq!(per["slope"], 0.0);
    assert_eq!(per["pass"], false);
    let sum = lines
        .iter()
        .find(|l| l["kind"] == "perturb_summary")
        .unwrap();
    assert_eq!(sum["pass"], 0);
    assert_eq!(sum["nonResponsive"], 1);

    let samples = samples_file(
        dir.path(),
        "s.jsonl",
        &[
            r#"{"id":"f1","set":{}}"#,
            r#"{"id":"bad","set":{"g.pointCount":-5}}"#,
        ],
    );
    let region = r#"{"kind":"halfspace","point":[0,0,0],"normal":[1,0,0],
                         "pointFrom":{"x":{"path":"nodes.g.elementCount","scale":0.00001}}}"#;
    let r = run(region, "nodes.c.elementCount", &["--samples", &samples]);
    assert_eq!(
        r.code, EXIT_FAILED,
        "取不到锚点的样本判失败：{} / {}",
        r.out, r.err
    );
    let lines = r.lines();
    let anchor = |id: &str| {
        lines
            .iter()
            .find(|l| l["kind"] == "perturb_anchor" && l["sample"] == id)
            .cloned()
            .unwrap_or_else(|| panic!("没有 {id} 的 perturb_anchor：{}", r.out))
    };
    let f1 = anchor("f1");
    assert_eq!(f1["status"], "ok");
    let point: Vec<f64> = f1["point"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_f64().unwrap())
        .collect();
    assert!(
        (point[0] - 0.17003).abs() < 1e-9 && point[1] == 0.0 && point[2] == 0.0,
        "{point:?}"
    );
    assert_eq!(f1["paths"], json!(["nodes.g.elementCount"]));
    let bad = anchor("bad");
    assert_eq!(
        [&bad["status"], &bad["point"]],
        [&json!("anchor_missing"), &Value::Null]
    );

    let rows: Vec<&Value> = lines
        .iter()
        .filter(|l| l["kind"] == "perturb_row")
        .collect();
    assert_eq!(rows.len(), 5, "只有取到锚点的 f1 跑第二遍");
    assert!(rows.iter().all(|r| r["sample"] == "f1"));
    let per = |id: &str| {
        lines
            .iter()
            .find(|l| l["kind"] == "perturb_sample" && l["sample"] == id)
            .unwrap()
    };
    assert_eq!(per("f1")["slope"], 0.0, "刀口跟着锚点走到 0.17，读数不响应");
    assert_eq!(per("bad")["n"], 0);
}

// ------------------------------------------------------------ 顶层图参数

fn plan_keys(r: &Ran) -> BTreeMap<String, String> {
    r.first()
        .as_array()
        .unwrap()
        .iter()
        .map(|n| {
            (
                n["nodeId"].as_str().unwrap().to_string(),
                n["cacheKey"].as_str().unwrap().to_string(),
            )
        })
        .collect()
}

fn run_started_keys(events: &[Value]) -> BTreeMap<String, String> {
    let started = events
        .iter()
        .find(|e| e["kind"] == "run_started")
        .expect("没有 run_started");
    started["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| {
            (
                n["id"].as_str().unwrap().to_string(),
                n["cacheKey"].as_str().unwrap().to_string(),
            )
        })
        .collect()
}

fn done_count(events: &[Value], node: &str) -> Option<i64> {
    events
        .iter()
        .filter(|e| e["kind"] == "node_state" && e["nodeId"] == node)
        .rfind(|e| e["state"] == "done" || e["state"] == "skipped")
        .and_then(|e| e["stats"]["elementCount"].as_i64())
}

#[test]
fn cli_params_recipes_and_abi_agree_and_overrides_persist_as_defaults() {
    let dir = workspace("recipe-run");
    let graph = recipe_chain(dir.path(), 7201);
    let values = json!({"count": 1234, "leaf": [0.05, 0.05, 0.05]});
    let a = write_recipe(&graph, "车型A", values.clone(), None);
    let v = cli(&["validate", &graph, "--recipe", &a]);
    assert_eq!(v.code, EXIT_OK, "{}", v.err);
    for (extra, count, leaf) in [
        (&[][..], 20000, 0.02),
        (&["--param", "count=1234"][..], 1234, 0.02),
        (&["--recipe", &a][..], 1234, 0.05),
    ] {
        let params = cli(&[&["params", &graph, "--json", "--only", "graph"][..], extra].concat());
        assert_eq!(params.code, EXIT_OK, "{extra:?}: {}", params.err);
        let rows = params.lines();
        assert_eq!(rows.len(), 2, "{extra:?}: {}", params.out);
        for (node, param, name, expected) in [
            ("g", "pointCount", "count", json!(count)),
            ("v", "leafSize", "leaf", json!([leaf, leaf, leaf])),
        ] {
            let row = rows
                .iter()
                .find(|x| x["node"] == node && x["param"] == param)
                .unwrap_or_else(|| panic!("{extra:?}: 没有 {node}.{param}"));
            assert_eq!(row["value"], expected, "{extra:?}: {row}");
            assert_eq!(row["source"], "graph", "{extra:?}: {row}");
            assert_eq!(row["graphParam"], name, "{extra:?}: {row}");
        }
    }

    let core = core_ffi::core().unwrap();
    let text = std::fs::read_to_string(&graph).unwrap();
    let execute_params = |params| {
        execute(
            &core,
            RunRequest {
                graph_json: &text,
                base_dir: &dir.path().to_string_lossy(),
                targets: &[],
                force: &[],
                isolate: &[],
                parallel: 0,
                preview_points: 0,
                preview: false,
                no_cache: true,
                stream: None,
                params_json: Some(params),
                inputs: &[],
                group: None,
                on_event: None,
            },
        )
        .unwrap()
    };
    let input = values.to_string();
    let abi = execute_params(&input);
    assert_eq!(abi.status, "ok");
    assert_eq!(done_count(&abi.events, "g"), Some(1234));
    let bad = execute_params(r#"{"nope":1}"#);
    assert_eq!(bad.status, "error");
    let finished = bad
        .events
        .iter()
        .find(|e| e["kind"] == "run_finished")
        .unwrap();
    assert_eq!(finished["error"]["code"], "unknown_param", "{finished}");

    for extra in [
        &["--recipe", &a][..],
        &["--param", "count=1234", "--param", "leaf=[0.05,0.05,0.05]"][..],
    ] {
        let r = cli(&[&["run", &graph, "--no-cache"][..], extra].concat());
        assert_eq!(r.code, EXIT_OK, "{extra:?}: {}", r.err);
        if extra[0] == "--recipe" {
            assert!(
                r.err.contains("配方「车型A」：2 个值，2 个与基础不同"),
                "{}",
                r.err
            );
        }
        let events = r.lines();
        assert_eq!(done_count(&events, "g"), Some(1234), "{extra:?}");
        assert_eq!(
            done_count(&events, "v"),
            done_count(&abi.events, "v"),
            "{extra:?}"
        );
        assert_eq!(
            run_started_keys(&events),
            run_started_keys(&abi.events),
            "{extra:?}"
        );
    }

    // --param 优先：配方里的 count 被盖掉，leaf 仍是配方的
    let both = cli(&[
        "run",
        &graph,
        "--recipe",
        &a,
        "--param",
        "count=999",
        "--no-cache",
    ]);
    assert_eq!(both.code, EXIT_OK, "{}", both.err);
    assert_eq!(done_count(&both.lines(), "g"), Some(999));
    let plan_both = cli(&["plan", &graph, "--recipe", &a, "--param", "count=999"]);
    let plan_param = cli(&[
        "plan",
        &graph,
        "--param",
        "count=999",
        "--param",
        "leaf=[0.05,0.05,0.05]",
    ]);
    assert_eq!(plan_keys(&plan_both), plan_keys(&plan_param));
    // 没绑到配方参数的 h 不受影响
    assert_eq!(
        plan_keys(&plan_both)["h"],
        plan_keys(&cli(&["plan", &graph]))["h"]
    );

    let out = dir
        .path()
        .join("baked.lyflow.json")
        .to_string_lossy()
        .into_owned();
    let r = cli(&[
        "patch",
        &graph,
        "--recipe",
        &a,
        "--param",
        "count=999",
        "-o",
        &out,
        "--json",
    ]);
    assert_eq!(r.code, EXIT_OK, "{}", r.err);
    assert_eq!(r.first()["applied"]["recipe"], json!(["count", "leaf"]));
    assert_eq!(r.first()["applied"]["param"], json!(["count"]));
    let changed = r.first()["diff"]["graphParams"].clone();
    let count = changed
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["name"] == "count")
        .expect("diff 里没有 count");
    assert_eq!(count["from"], 20000, "{changed}");
    assert_eq!(count["to"], 999, "{changed}");
    let written: Value = serde_json::from_str(&std::fs::read_to_string(&out).unwrap()).unwrap();
    assert_eq!(written["params"]["count"]["default"], 999);
    assert_eq!(
        written["params"]["leaf"]["default"],
        json!([0.05, 0.05, 0.05])
    );

    let again = cli(&[
        "patch",
        &out,
        "--recipe",
        &a,
        "--param",
        "count=999",
        "--dry-run",
        "--json",
    ]);
    assert_eq!(again.code, EXIT_OK, "{}", again.err);
    assert_eq!(again.first()["diff"]["empty"], true);
}

/// eval：配方作用于所有样本；参数组里不含「.」的键写图参数，叠在配方上面；--param 最后说了算。
#[test]
fn eval_layers_base_recipe_paramsets_then_param() {
    let dir = workspace("recipe-eval");
    let graph = recipe_chain(dir.path(), 7204);
    let a = write_recipe(&graph, "A", json!({"count": 1234}), None);
    let samples = dir.path().join("samples.jsonl");
    std::fs::write(
        &samples,
        "{\"id\":\"s1\",\"set\":{\"h.seed\":1}}\n{\"id\":\"s2\",\"set\":{\"h.seed\":2}}\n",
    )
    .unwrap();
    let sets = dir.path().join("sets.json");
    std::fs::write(&sets, r#"[{"count": 3000}, {"h.pointCount": 600}]"#).unwrap();
    let (samples, sets) = (
        samples.to_string_lossy().into_owned(),
        sets.to_string_lossy().into_owned(),
    );
    let rows = |r: &Ran| -> Vec<(u64, String, f64)> {
        r.lines()
            .into_iter()
            .filter(|l| l["kind"] == "eval_row")
            .map(|l| {
                (
                    l["paramSet"].as_u64().unwrap(),
                    l["sample"].as_str().unwrap().to_string(),
                    l["metrics"]["nodes.g.elementCount"]
                        .as_f64()
                        .unwrap_or(-1.0),
                )
            })
            .collect()
    };
    let base = [
        "eval",
        graph.as_str(),
        "--samples",
        samples.as_str(),
        "--metric",
        "nodes.g.elementCount",
    ];

    for (extra, counts) in [
        (&["--recipe", a.as_str()][..], &[1234.0][..]),
        (
            &["--recipe", &a, "--params", &sets][..],
            &[3000.0, 1234.0][..],
        ),
        (
            &["--recipe", &a, "--params", &sets, "--param", "count=500"][..],
            &[500.0, 500.0][..],
        ),
        (
            &["--param", "count=3000", "--param", "h.pointCount=500:600:2"][..],
            &[3000.0, 3000.0][..],
        ),
    ] {
        let r = cli(&[&base[..], extra].concat());
        assert_eq!(r.code, EXIT_OK, "{extra:?}: {}", r.err);
        let expected: Vec<_> = counts
            .iter()
            .enumerate()
            .flat_map(|(set, &n)| ["s1", "s2"].map(|id| (set as u64, id.to_owned(), n)))
            .collect();
        assert_eq!(rows(&r), expected, "{extra:?}");
    }

    let typo = dir.path().join("typo.json");
    std::fs::write(&typo, r#"[{"cuont": 1}]"#).unwrap();
    let typo = typo.to_string_lossy().into_owned();
    let t = cli(&[&base[..], &["--params", typo.as_str()]].concat());
    assert_eq!(t.code, EXIT_USAGE, "{}", t.err);
    assert!(t.err.contains("unknown_param"), "{}", t.err);
    let budget = cli(&[
        &base[..],
        &[
            "--params",
            sets.as_str(),
            "--max-runs",
            "1",
            "--progress-json",
        ],
    ]
    .concat());
    assert_eq!(rows(&budget).len(), 1);
    assert_eq!(
        budget
            .lines()
            .iter()
            .filter(|l| l["kind"] == "eval_started")
            .count(),
        1
    );
    let checkpoint = dir.path().join("partial.jsonl");
    std::fs::write(&checkpoint, &budget.out).unwrap();
    let resumed = cli(&[
        &base[..],
        &[
            "--params",
            sets.as_str(),
            "--resume-rows",
            checkpoint.to_str().unwrap(),
        ],
    ]
    .concat());
    assert_eq!(resumed.code, EXIT_OK, "{}", resumed.err);
    assert_eq!(rows(&resumed).len(), 3);
    let final_summary = resumed
        .lines()
        .into_iter()
        .find(|l| l["kind"] == "eval_summary" && l["paramSet"] == 0)
        .unwrap();
    assert_eq!(final_summary["groups"]["all"]["n"], json!(2));
    assert!(final_summary["groups"]["all"]["p95"].is_number());
    std::fs::write(
        &samples,
        r#"{"id":"s1","graphParams":{"count":321},"tags":{"split":"train"}}"#,
    )
    .unwrap();
    let per_sample = cli(&[&base[..], &["--param", "count=500"]].concat());
    assert_eq!(rows(&per_sample)[0].2, 321.0);
    std::fs::write(&samples, r#"{"id":"s1","set":{"g.pointCount":321}}"#).unwrap();
    let conflict = cli(&base);
    assert_eq!(conflict.code, EXIT_USAGE);
    assert!(conflict.err.contains("param_conflict"));
}

#[test]
fn recipe_reports_distinguish_advisory_and_blocking_mismatches_across_commands() {
    let dir = workspace("recipe-mismatch");
    let graph = recipe_chain(dir.path(), 7202);
    let none = cli(&["recipes", &graph, "--json"]);
    assert_eq!(none.code, EXIT_OK, "{}", none.err);
    assert_eq!(none.first()["exists"], false);
    assert_eq!(none.first()["count"], 0);

    let bad = write_recipe(
        &graph,
        "坏",
        json!({"count": 0, "leaf": "abc", "nope": 1}),
        None,
    );
    let before = std::fs::read_to_string(&graph).unwrap();
    for args in [
        vec!["patch", graph.as_str(), "--recipe", bad.as_str()],
        vec!["run", graph.as_str(), "--recipe", bad.as_str()],
        vec!["validate", graph.as_str(), "--recipe", bad.as_str()],
        vec!["plan", graph.as_str(), "--recipe", bad.as_str()],
        vec!["params", graph.as_str(), "--recipe", bad.as_str()],
        vec![
            "eval",
            graph.as_str(),
            "--recipe",
            bad.as_str(),
            "--metric",
            "nodes.g.elementCount",
        ],
    ] {
        let r = cli(&args);
        assert_eq!(r.code, EXIT_USAGE, "{args:?}: {}", r.err);
        assert!(r.out.trim().is_empty(), "{args:?} 不该有 stdout：{}", r.out);
        for want in [
            "配方「坏」有 3 处失配，不能运行",
            "[越界] count：不能小于 1 → 夹到限位：1",
            "[类型不符] leaf：应当是 3 个数的数组，实际是 \"abc\" → 删除这个值（用基础）",
            "[多出] nope：图里没有图参数 nope（改名或删掉了？） → 删除这个值",
        ] {
            assert!(r.err.contains(want), "{args:?} 缺「{want}」：\n{}", r.err);
        }
    }
    assert_eq!(
        std::fs::read_to_string(&graph).unwrap(),
        before,
        "失配时不该写图"
    );

    let duplicate = cli(&["run", &graph, "--recipe", &bad, "--recipe", &bad]);
    assert_eq!(duplicate.code, EXIT_USAGE, "{}", duplicate.err);
    assert!(
        duplicate.err.contains("--recipe 只能给一个"),
        "{}",
        duplicate.err
    );
    let nowhere = dir
        .path()
        .join("没有.lyflow-recipe.json")
        .to_string_lossy()
        .into_owned();
    let missing = cli(&["run", &graph, "--recipe", &nowhere]);
    assert_eq!(missing.code, EXIT_USAGE, "{}", missing.err);
    assert!(missing.err.contains("bad_recipe"), "{}", missing.err);

    // ④ 规格变了只提示：退出码照旧，stderr 一行「提示：…」，值照常用上
    let other = write_recipe(
        &graph,
        "别的图",
        json!({"count": 4321}),
        Some(
            json!({"id": "01JSOMEOTHERGRAPH000000000", "specDigest": format!("sha256:{}", "0".repeat(64))}),
        ),
    );
    let r = cli(&["run", &graph, "--recipe", &other, "--no-cache"]);
    assert_eq!(r.code, EXIT_OK, "{}", r.err);
    assert!(
        r.err.contains(
            "提示：配方「别的图」[规格变了] 图 id 不同（配方记的是 01JSOMEOTHERGRAPH000000000）"
        ),
        "{}",
        r.err
    );
    assert_eq!(done_count(&r.lines(), "g"), Some(4321));

    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("../schema/fixtures/recipes");
    let graph = fixtures
        .join("graph.lyflow.json")
        .to_string_lossy()
        .into_owned();
    let expected: Value =
        serde_json::from_str(&std::fs::read_to_string(fixtures.join("expected.json")).unwrap())
            .unwrap();
    let r = cli(&["recipes", &graph, "--json"]);
    assert_eq!(r.code, EXIT_OK, "{}", r.err);
    let lines = r.lines();
    let (rows, tail) = lines.split_at(lines.len() - 1);
    let names: Vec<&str> = rows.iter().map(|x| x["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["ok", "extra", "type", "range", "spec", "nograph"]);
    for row in rows {
        let file = format!("{}.lyflow-recipe.json", row["name"].as_str().unwrap());
        let want = &expected["recipes"][&file];
        assert_eq!(row["blocking"], want["blocking"], "{file}");
        assert_eq!(
            row["items"].as_array().unwrap().len(),
            want["items"].as_array().unwrap().len(),
            "{file}"
        );
        assert_eq!(row["default"], row["name"] == "ok");
        assert!(row.get("params").is_none());
        let path = fixtures
            .join("graph.recipes")
            .join(&file)
            .to_string_lossy()
            .into_owned();
        let r = cli(&["validate", &graph, "--recipe", &path]);
        if want["blocking"].as_u64().unwrap() == 0 {
            // 没失配时交给 core 校验（夹具图的 test.param_showcase 只在 LYFLOW_TEST_OPS=1 时注册），退出码不是 4
            assert_ne!(r.code, EXIT_USAGE, "{file}: {}", r.err);
            continue;
        }
        assert_eq!(r.code, EXIT_USAGE, "{file}: {}", r.err);
        for item in want["items"].as_array().unwrap() {
            let label = match item["kind"].as_str().unwrap() {
                "extra" => "多出",
                "type" => "类型不符",
                "range" => "越界",
                _ => "规格变了",
            };
            let (message, fix) = (
                item["message"].as_str().unwrap(),
                item["fixLabel"].as_str().unwrap(),
            );
            let line = match item["param"].as_str() {
                Some(p) => format!("[{label}] {p}：{message} → {fix}"),
                None => format!("[{label}] {message} → {fix}"),
            };
            assert!(r.err.contains(&line), "{file} 缺「{line}」：\n{}", r.err);
        }
    }
    assert_eq!(tail[0]["kind"], "recipe_dir");
    assert_eq!(tail[0]["default"], "ok");
    assert_eq!(tail[0]["count"], 6);
    assert_eq!(tail[0]["specDigest"], expected["specDigest"]);

    let ok = fixtures
        .join("graph.recipes/ok.lyflow-recipe.json")
        .to_string_lossy()
        .into_owned();
    let one = cli(&["recipes", &graph, "--recipe", &ok, "--json"]);
    assert_eq!(one.code, EXIT_OK, "{}", one.err);
    let row = one.first();
    assert_eq!(row["params"]["cutMax"], json!(2.5));
    assert_eq!(row["params"]["pointCount"], json!(20000));
    assert_eq!(row["params"]["legacyMin"], json!("随便什么都不查"));
}
