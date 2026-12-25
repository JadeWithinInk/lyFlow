use std::path::Path;
use std::sync::Arc;

use rmcp::model::{CallToolRequestParams, ProgressNotificationParam, ReadResourceRequestParams};
use rmcp::service::{NotificationContext, RunningService};
use rmcp::{ClientHandler, RoleClient, ServiceExt};
use serde_json::{Value, json};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};

use super::Session;
use super::evaluations::{State, Status, settle_abandoned};
use super::registry::{Call, Tool, tools};
use super::server::Server;
use super::tuning::{Constraint, Objective, Scores};
use crate::cli::RunGroup;
use crate::cli::snapshot::{SnapshotStore, StoreLimits};
use crate::cli::test_support::{recipe_chain, write_recipe};

const TOOL_NAMES: [&str; 29] = [
    "get_environment",
    "list_operators",
    "get_operator",
    "list_port_types",
    "read_artifact",
    "validate_graph",
    "plan_graph",
    "run_graph",
    "get_node_outputs",
    "summarize_output",
    "inspect_graph",
    "eval",
    "perturb",
    "list_metrics",
    "diff_graphs",
    "get_params",
    "list_recipes",
    "patch_graph",
    "get_evaluation",
    "compare_evaluations",
    "export_candidate",
    "start_tuning",
    "get_job",
    "cancel_job",
    "resume_job",
    "view_output_image",
    "view_outputs",
    "compare_views",
    "view_evaluation",
];

fn workspace(name: &str) -> tempfile::TempDir {
    tempfile::Builder::new()
        .prefix(&format!("lyflow-mcp-{name}-"))
        .tempdir()
        .unwrap()
}

fn session_in(dir: &Path) -> Session {
    Session::new(
        dir.to_path_buf(),
        dir.join("work"),
        StoreLimits {
            max_total_bytes: StoreLimits::DEFAULT_MAX_TOTAL_BYTES,
            retention_days: 0.0,
        },
    )
}

/// 返回 (isError, 正文 JSON)。
fn call(all: &[Tool], session: &Session, name: &str, args: Value) -> (bool, Value) {
    let tool = all.iter().find(|t| t.name == name).unwrap();
    let r = tool.call(session, args, &Call::default());
    (r.is_error, r.body)
}

#[test]
fn tools_are_unique_and_reject_unknown_or_misspelled_input() {
    let dir = workspace("strict");
    let session = session_in(dir.path());
    let all = tools();
    let mut names: Vec<&str> = all.iter().map(|t| t.name).collect();
    names.sort_unstable();
    let mut expected = TOOL_NAMES.to_vec();
    expected.sort_unstable();
    assert_eq!(names, expected);

    for tool in &all {
        assert_eq!(tool.input_schema["type"], "object", "{}", tool.name);
        assert_eq!(
            tool.input_schema["additionalProperties"], false,
            "{}",
            tool.name
        );
        assert_eq!(tool.output_schema["type"], "object", "{}", tool.name);
        let (is_error, body) = call(&all, &session, tool.name, json!({ "bogus": 1 }));
        assert!(is_error, "{}: {body}", tool.name);
        assert!(
            body["error"].as_str().unwrap().starts_with("输入不合法"),
            "{body}"
        );
    }
    // 字段名是 camelCase：snake_case 写法当成未知字段拒收，不悄悄忽略
    let (is_error, body) = call(
        &all,
        &session,
        "run_graph",
        json!({ "graphPath": "g.lyflow.json", "timeout_ms": 5 }),
    );
    assert!(
        is_error && body["error"].as_str().unwrap().contains("timeout_ms"),
        "{body}"
    );
    let (is_error, body) = call(
        &all,
        &session,
        "validate_graph",
        json!({ "graphPath": "../outside.lyflow.json" }),
    );
    assert!(
        is_error && body["error"].as_str().unwrap().contains("逃出"),
        "{body}"
    );
}

fn graph_file(dir: &Path, seed: i64) {
    let doc = json!({
        "schemaVersion": 1,
        "id": "01J8XQZ4K7N3M2R5V8W1YB6MCP",
        "name": "mcp",
        "nodes": [
            {"id": "g", "op": "gen.synthetic", "params": {"pointCount": 5000, "seed": seed}},
            {"id": "v", "op": "filter.voxel_grid", "params": {"leafSize": [0.05, 0.05, 0.05]}}
        ],
        "edges": [
            {"id": "e1", "from": {"node": "g", "port": "cloud"}, "to": {"node": "v", "port": "cloud"}}
        ],
        "outputs": {"cloud": {"node": "v", "port": "cloud"}}
    });
    std::fs::write(dir.join("g.lyflow.json"), doc.to_string()).unwrap();
}

/// 收下服务端发来的进度通知。
struct Client(UnboundedSender<ProgressNotificationParam>);

impl ClientHandler for Client {
    async fn on_progress(
        &self,
        params: ProgressNotificationParam,
        _: NotificationContext<RoleClient>,
    ) {
        let _ = self.0.send(params);
    }
}

/// 等到 `n` 条进度通知：通知在客户端另起任务处理，可能比工具结果晚到一点。
async fn progress(
    rx: &mut UnboundedReceiver<ProgressNotificationParam>,
    n: usize,
) -> Vec<ProgressNotificationParam> {
    let mut got = Vec::new();
    while got.len() < n {
        let next = tokio::time::timeout(std::time::Duration::from_secs(10), rx.recv()).await;
        got.push(next.expect("等进度通知超时").unwrap());
    }
    got
}

/// `s.jsonl`：count 个样本 s0、s1…，各换一个 g.seed。
fn samples_file(dir: &Path, count: usize) {
    let lines: String = (0..count)
        .map(|i| {
            format!(
                "{}\n",
                json!({ "id": format!("s{i}"), "set": { "g.seed": 7310 + i } })
            )
        })
        .collect();
    std::fs::write(dir.join("s.jsonl"), lines).unwrap();
}

async fn call_remote(
    client: &RunningService<RoleClient, Client>,
    name: &str,
    args: Value,
) -> (bool, Value) {
    let Value::Object(args) = args else {
        unreachable!()
    };
    let r = client
        .call_tool(CallToolRequestParams::new(name.to_string()).with_arguments(args))
        .await
        .unwrap();
    let r = serde_json::to_value(&r).unwrap();
    let content = r["content"].as_array().unwrap();
    let text = content.last().unwrap()["text"].as_str().unwrap();
    let body: Value = serde_json::from_str(text).unwrap();
    // 出图工具先给 PNG，再给元信息
    for image in &content[..content.len() - 1] {
        assert_eq!(image["type"], "image", "{name}");
        assert_eq!(image["mimeType"], "image/png", "{name}");
        assert!(
            image["data"].as_str().unwrap().starts_with("iVBORw0KGgo"),
            "{name}"
        );
    }
    let is_error = r["isError"] == true;
    if !is_error {
        assert_eq!(r["structuredContent"], body, "{name}");
    }
    (is_error, body)
}

/// 经 rmcp 客户端走一遍：握手、列工具、查算子、校验、运行、按 runId 回读输出与 artifact、读资源；
/// eval / perturb 逐行报进度、结果落盘；patch_graph 默认只给差异，dryRun:false 才写文件。
#[tokio::test]
async fn a_client_runs_a_graph_and_reads_it_back_over_mcp() {
    let dir = workspace("client");
    graph_file(dir.path(), 7301);
    let session = session_in(dir.path());
    let (server_io, client_io) = tokio::io::duplex(64 * 1024);
    let server = tokio::spawn(async move {
        let running = Server::new(session).serve(server_io).await.unwrap();
        running.waiting().await.unwrap();
    });
    let (sender, mut notes) = unbounded_channel();
    let client = Client(sender).serve(client_io).await.unwrap();

    let info = client.peer_info().unwrap();
    let server_info = info.server_info.as_ref().unwrap();
    assert_eq!(server_info.name, "lyflow");
    assert_eq!(server_info.version, env!("CARGO_PKG_VERSION"));
    assert!(
        info.instructions
            .as_deref()
            .is_some_and(|s| s.contains("run_graph"))
    );

    let listed = client.list_all_tools().await.unwrap();
    assert_eq!(listed.len(), TOOL_NAMES.len());
    let read_only = |name: &str| {
        let tool = listed.iter().find(|t| t.name == name).unwrap();
        assert!(tool.output_schema.is_some(), "{name}");
        tool.annotations.as_ref().unwrap().read_only_hint
    };
    assert_eq!(read_only("get_operator"), Some(true));
    assert_eq!(read_only("run_graph"), Some(false));
    assert_eq!(read_only("list_recipes"), Some(true));
    let destructive = |name: &str| {
        let tool = listed.iter().find(|t| t.name == name).unwrap();
        tool.annotations.as_ref().unwrap().destructive_hint
    };
    assert_eq!(destructive("eval"), Some(true));
    assert_eq!(destructive("patch_graph"), Some(true));

    let (is_error, op) = call_remote(
        &client,
        "get_operator",
        json!({ "id": "filter.voxel_grid" }),
    )
    .await;
    assert!(!is_error && op["id"] == "filter.voxel_grid", "{op}");
    let (is_error, missing) = call_remote(
        &client,
        "get_operator",
        json!({ "id": "filter.voxel_gird" }),
    )
    .await;
    assert!(is_error, "{missing}");
    assert!(
        missing["nearest"]
            .as_array()
            .unwrap()
            .iter()
            .any(|n| n == "filter.voxel_grid"),
        "{missing}"
    );

    let graph = json!({ "graphPath": "g.lyflow.json" });
    let (_, valid) = call_remote(&client, "validate_graph", graph.clone()).await;
    assert_eq!(valid["ok"], true, "{valid}");

    let mut args = graph.clone();
    args["detail"] = json!("compact");
    let (is_error, ran) = call_remote(&client, "run_graph", args).await;
    assert!(!is_error, "{ran}");
    assert_eq!(ran["runStatus"], "ok", "{ran}");
    assert_eq!(ran["snapshotStatus"], "ready", "{ran}");
    let run_id = ran["runId"].as_str().unwrap().to_string();
    assert_eq!(ran["snapshotId"], run_id.as_str());
    let artifact = ran["artifact"]["artifactId"].as_str().unwrap().to_string();

    let (_, outputs) = call_remote(
        &client,
        "get_node_outputs",
        json!({ "runId": run_id, "nodeId": "v" }),
    )
    .await;
    assert_eq!(outputs["outputs"][0]["port"], "cloud", "{outputs}");
    let (is_error, cloud) = call_remote(
        &client,
        "summarize_output",
        json!({ "runId": run_id, "nodeId": "v", "port": "cloud", "head": 2 }),
    )
    .await;
    assert!(!is_error && cloud["kind"] == "cloud", "{cloud}");
    assert_eq!(cloud["head"].as_array().unwrap().len(), 2, "{cloud}");
    let (is_error, page) =
        call_remote(&client, "read_artifact", json!({ "artifactId": artifact })).await;
    assert!(!is_error && page["value"].is_object(), "{page}");
    let frame = json!({ "id": "sensor", "unit": "m", "axes": ["X", "Y"], "yDirection": "up" });
    let layer = json!({ "nodeId": "v", "port": "cloud", "frame": frame, "axes": ["x", "y"] });
    let (is_error, view) = call_remote(
        &client,
        "view_outputs",
        json!({ "snapshotId": run_id, "frame": frame, "layers": [layer, { "nodeId": "v", "port": "nope", "frame": frame }] }),
    )
    .await;
    assert!(!is_error, "{view}");
    assert_eq!(view["missing"][0]["reason"], "output_unavailable", "{view}");
    assert!(
        view["statistics"][0]["displayedPoints"].as_u64() > Some(0),
        "{view}"
    );
    let png = std::fs::read(view["imagePath"].as_str().unwrap()).unwrap();
    assert_eq!(png.len() as u64, view["bytes"].as_u64().unwrap());
    let svg = std::fs::read_to_string(view["svgPath"].as_str().unwrap()).unwrap();
    assert!(
        svg.contains("<circle") && svg.contains("X (m)"),
        "{svg:.200}"
    );
    let (is_error, not_image) = call_remote(
        &client,
        "view_output_image",
        json!({ "runId": run_id, "nodeId": "v", "port": "cloud" }),
    )
    .await;
    assert!(
        is_error && not_image["error"].as_str().unwrap().contains("不是 Image"),
        "{not_image}"
    );
    // 过了保留期：读到 410 语义的错误，下一次清理删掉
    let store = SnapshotStore::new(
        dir.path().join("work").join("snapshots"),
        StoreLimits {
            max_total_bytes: StoreLimits::DEFAULT_MAX_TOTAL_BYTES,
            retention_days: 1.0,
        },
    );
    let manifest = store.root().join(&run_id).join("snapshot.json");
    let old = std::time::SystemTime::now() - std::time::Duration::from_secs(2 * 86400);
    std::fs::File::options()
        .write(true)
        .open(&manifest)
        .unwrap()
        .set_modified(old)
        .unwrap();
    assert_eq!(store.read(&run_id).unwrap_err().status(), 410);
    store.prune();
    assert_eq!(store.read(&run_id).unwrap_err().status(), 404);

    let manifest = client
        .read_resource(ReadResourceRequestParams::new("lyflow://manifest"))
        .await
        .unwrap();
    let manifest = serde_json::to_value(&manifest.contents[0]).unwrap();
    let manifest: Value = serde_json::from_str(manifest["text"].as_str().unwrap()).unwrap();
    assert!(
        manifest["operators"]
            .as_array()
            .is_some_and(|o| !o.is_empty())
    );

    samples_file(dir.path(), 3);
    let (is_error, evaluated) = call_remote(
        &client,
        "eval",
        json!({ "graphPath": "g.lyflow.json", "samplesPath": "s.jsonl", "metric": ["nodes.v.elementCount"] }),
    )
    .await;
    assert!(!is_error, "{evaluated}");
    assert_eq!(evaluated["exitCode"], 0, "{evaluated}");
    assert_eq!(evaluated["cancelled"], false);
    let summary = &evaluated["summaries"][0];
    assert_eq!(
        (&summary["group"], &summary["n"], &summary["ok"]),
        (&json!("all"), &json!(3), &json!(3)),
        "{evaluated}"
    );
    assert!(summary["mean"].as_f64().unwrap() > 0.0, "{evaluated}");
    assert_eq!(
        (&evaluated["rowCount"], &evaluated["failureCount"]),
        (&json!(3), &json!(0))
    );
    let rows = std::fs::read_to_string(evaluated["rowsPath"].as_str().unwrap()).unwrap();
    assert_eq!(rows.matches(r#""kind":"eval_row""#).count(), 3, "{rows}");
    let notes_of_eval = progress(&mut notes, 3).await;
    assert_eq!(notes_of_eval[2].progress, 3.0);
    assert_eq!(notes_of_eval[0].message.as_deref(), Some("第 1 行：s0 ok"));

    // 冻结的评估：按 evaluationId 分页回读，逐行结果的 artifact 按行分页
    assert_eq!(evaluated["status"], "complete", "{evaluated}");
    let baseline = evaluated["evaluationId"].as_str().unwrap().to_string();
    let (is_error, page) = call_remote(
        &client,
        "get_evaluation",
        json!({ "evaluationId": baseline, "offset": 1, "limit": 1 }),
    )
    .await;
    assert!(!is_error, "{page}");
    assert_eq!(
        (
            &page["total"],
            &page["truncated"],
            &page["rows"][0]["sample"]
        ),
        (&json!(3), &json!(true), &json!("s1")),
        "{page}"
    );
    assert_eq!(page["rows"][0]["replay"]["set"]["g.seed"], 7311, "{page}");
    let (is_error, lines) = call_remote(
        &client,
        "read_artifact",
        json!({ "artifactId": evaluated["rowsArtifact"]["artifactId"], "offset": 2 }),
    )
    .await;
    assert!(!is_error && lines["kind"] == "jsonl", "{lines}");
    assert_eq!(
        (
            &lines["total"],
            &lines["rows"][0]["sample"],
            &lines["truncated"]
        ),
        (&json!(3), &json!("s2"), &json!(false)),
        "{lines}"
    );

    let (is_error, second) = call_remote(
        &client,
        "eval",
        json!({
            "graphPath": "g.lyflow.json", "samplesPath": "s.jsonl", "metric": ["nodes.v.elementCount"],
            "params": [{}, { "g.pointCount": 4000 }], "failuresLimit": 0,
        }),
    )
    .await;
    assert!(!is_error && second["status"] == "complete", "{second}");
    progress(&mut notes, 6).await;
    let (is_error, compared) = call_remote(
        &client,
        "compare_evaluations",
        json!({
            "baselineId": baseline, "candidateId": second["evaluationId"],
            "objectives": [{ "metric": "nodes.v.elementCount", "direction": "maximize" }],
        }),
    )
    .await;
    assert!(!is_error, "{compared}");
    assert_eq!(
        (
            &compared["comparable"],
            &compared["unchanged"],
            &compared["group"]
        ),
        (&json!(true), &json!(3), &json!("all")),
        "{compared}"
    );
    let export =
        json!({ "evaluationId": second["evaluationId"], "paramSet": 1, "out": "cand.lyflow.json" });
    let (is_error, exported) = call_remote(&client, "export_candidate", export.clone()).await;
    assert!(!is_error, "{exported}");
    let written: Value = serde_json::from_str(
        &std::fs::read_to_string(dir.path().join("cand.lyflow.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(
        written["nodes"][0]["params"]["pointCount"], 4000,
        "{written}"
    );
    assert!(Path::new(exported["provenancePath"].as_str().unwrap()).is_file());
    let (is_error, refused) = call_remote(&client, "export_candidate", export).await;
    assert!(
        is_error && refused["error"].as_str().unwrap().contains("已存在"),
        "{refused}"
    );

    let (is_error, perturbed) = call_remote(
        &client,
        "perturb",
        json!({
            "graphPath": "g.lyflow.json", "after": "g:cloud",
            "region": { "kind": "halfspace", "point": [0, 0, 0], "normal": [1, 0, 0] },
            "axis": "x=-0.04:0.04:3", "metric": ["nodes.v.elementCount"],
        }),
    )
    .await;
    assert!(!is_error && perturbed["exitCode"] == 0, "{perturbed}");
    assert_eq!(perturbed["sampleCount"], 1, "{perturbed}");
    assert_eq!(perturbed["summaries"][0]["kind"], "perturb_summary");
    assert!(Path::new(perturbed["samplesPath"].as_str().unwrap()).is_file());
    assert_eq!(progress(&mut notes, 3).await[2].progress, 3.0);

    let original = std::fs::read_to_string(dir.path().join("g.lyflow.json")).unwrap();
    let edit = json!({ "graphPath": "g.lyflow.json", "set": ["g.pointCount=4000"] });
    let (is_error, dry) = call_remote(&client, "patch_graph", edit.clone()).await;
    assert!(!is_error && dry["wrote"].is_null(), "{dry}");
    assert_eq!(dry["diff"]["empty"], false, "{dry}");
    let mut to_copy = edit.clone();
    to_copy["out"] = json!("g2.lyflow.json");
    let (is_error, refused) = call_remote(&client, "patch_graph", to_copy.clone()).await;
    assert!(
        is_error && refused["error"].as_str().unwrap().contains("dryRun:false"),
        "{refused}"
    );
    to_copy["dryRun"] = json!(false);
    let (is_error, wrote) = call_remote(&client, "patch_graph", to_copy).await;
    assert!(!is_error && wrote["wrote"].is_string(), "{wrote}");
    assert_eq!(
        std::fs::read_to_string(dir.path().join("g.lyflow.json")).unwrap(),
        original
    );
    let (_, diff) = call_remote(
        &client,
        "diff_graphs",
        json!({ "a": "g.lyflow.json", "b": "g2.lyflow.json" }),
    )
    .await;
    assert_eq!(diff["diff"], dry["diff"], "{diff}");

    let unknown = client
        .call_tool(CallToolRequestParams::new("no_such_tool"))
        .await;
    assert!(unknown.is_err());

    client.cancel().await.unwrap();
    server.await.unwrap();
}

/// 只有警告的图（节点存的次版本号与当前算子不同）：校验、运行、改图都放行，都把警告列出来。
#[test]
fn warnings_are_listed_without_failing_the_graph() {
    let dir = workspace("warnings");
    graph_file(dir.path(), 7330);
    let file = dir.path().join("g.lyflow.json");
    let text = std::fs::read_to_string(&file).unwrap();
    let mut doc: Value = serde_json::from_str(&text).unwrap();
    doc["nodes"][0]["opVersion"] = json!("1.9.0");
    std::fs::write(&file, doc.to_string()).unwrap();
    let session = session_in(dir.path());
    let all = tools();
    let cases = [
        ("validate_graph", json!({}), "ok", json!(true)),
        ("run_graph", json!({}), "status", json!("ok")),
        (
            "patch_graph",
            json!({ "set": ["g.pointCount=4000"] }),
            "exitCode",
            json!(0),
        ),
    ];
    for (tool, mut args, key, want) in cases {
        args["graphPath"] = json!("g.lyflow.json");
        let (is_error, body) = call(&all, &session, tool, args);
        assert!(!is_error && body[key] == want, "{tool}: {body}");
        let listed: Vec<(&Value, &Value)> = body["diagnostics"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|d| (&d["code"], &d["severity"]))
            .collect();
        assert_eq!(
            listed,
            [(&json!("version_mismatch"), &json!("warning"))],
            "{tool}: {body}"
        );
    }
}

/// 调用方取消时 eval 停下：--jobs 的几个线程里在跑的一起取消、不再起新的，返回 cancelled。
#[test]
fn eval_stops_all_jobs_when_the_caller_cancels() {
    let dir = workspace("cancel");
    graph_file(dir.path(), 7320);
    samples_file(dir.path(), 8);
    let session = session_in(dir.path());
    let group = Arc::new(RunGroup::default());
    let cancel = Arc::clone(&group);
    let call = Call {
        group,
        progress: Some(Arc::new(move |row, _| {
            if row == 2 {
                cancel.cancel();
            }
        })),
    };
    let all = tools();
    let tool = all.iter().find(|t| t.name == "eval").unwrap();
    let args = json!({
        "graphPath": "g.lyflow.json", "samplesPath": "s.jsonl",
        "metric": ["nodes.v.elementCount"], "jobs": 2,
    });
    let r = tool.call(&session, args, &call);
    let body = r.body;
    assert!(!r.is_error && body["cancelled"] == true, "{body}");
    let rows = body["rowCount"].as_u64().unwrap();
    assert!(rows < 8, "{body}");
    let text = std::fs::read_to_string(body["rowsPath"].as_str().unwrap()).unwrap();
    assert_eq!(
        text.matches(r#""kind":"eval_row""#).count() as u64,
        rows,
        "{text}"
    );
}

/// 取值顺序 default ← recipe ← graphParams；set 撞上绑定参数、配方阻塞失配都不跑；
/// list_recipes 标出不能跑的配方，get_params 给出按配方跑时的生效值。
#[test]
fn run_graph_layers_recipe_under_graph_params_and_refuses_mismatches() {
    let dir = workspace("recipe");
    let graph = recipe_chain(dir.path(), 7302);
    let recipe = write_recipe(&graph, "A", json!({ "count": 3000 }), None);
    let session = session_in(dir.path());
    let all = tools();
    let count_of = |ran: &Value| {
        let (_, out) = call(
            &all,
            &session,
            "get_node_outputs",
            json!({ "runId": ran["runId"], "nodeId": "g" }),
        );
        out["outputs"][0]["elementCount"].clone()
    };

    let (is_error, ran) = call(
        &all,
        &session,
        "run_graph",
        json!({ "graphPath": graph, "recipe": recipe }),
    );
    assert!(!is_error && ran["recipe"]["name"] == "A", "{ran}");
    assert_eq!(count_of(&ran), 3000);
    let (_, ran) = call(
        &all,
        &session,
        "run_graph",
        json!({ "graphPath": graph, "recipe": recipe, "graphParams": { "count": 4000 } }),
    );
    assert_eq!(count_of(&ran), 4000, "{ran}");

    let (is_error, conflict) = call(
        &all,
        &session,
        "run_graph",
        json!({ "graphPath": graph, "set": { "g.pointCount": 10 } }),
    );
    assert!(is_error, "{conflict}");
    assert!(
        conflict["error"]
            .as_str()
            .unwrap()
            .contains("graphParams.count"),
        "{conflict}"
    );

    let broken = write_recipe(&graph, "坏", json!({ "count": 0, "nope": 1 }), None);
    let (is_error, refused) = call(
        &all,
        &session,
        "run_graph",
        json!({ "graphPath": graph, "recipe": broken }),
    );
    assert!(is_error, "{refused}");
    assert_eq!(refused["recipe"]["blocking"], 2, "{refused}");
    assert_eq!(
        refused["recipe"]["items"].as_array().unwrap().len(),
        2,
        "{refused}"
    );

    let (is_error, listed) = call(
        &all,
        &session,
        "list_recipes",
        json!({ "graphPath": graph }),
    );
    assert!(!is_error && listed["count"] == 2, "{listed}");
    let runnable: Vec<(&Value, &Value)> = listed["recipes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| (&r["name"], &r["runnable"]))
        .collect();
    assert!(runnable.contains(&(&json!("A"), &json!(true))), "{listed}");
    assert!(
        runnable.contains(&(&json!("坏"), &json!(false))),
        "{listed}"
    );
    let (is_error, params) = call(
        &all,
        &session,
        "get_params",
        json!({ "graphPath": graph, "recipe": recipe, "only": "graph", "node": ["g"] }),
    );
    assert!(!is_error, "{params}");
    assert_eq!(params["params"][0]["param"], "pointCount", "{params}");
    assert_eq!(params["params"][0]["value"], 3000, "{params}");
}

/// io.load_image → image.board_calib，读一张没有标定板的小图：每次运行都很快地失败，够走完调参的流程。
/// 旁支带上两种由运行自己写的路径：保存图像，以及推理引擎的缓存目录（模型文件是坏的，加载即失败）。
fn board_graph(dir: &Path) {
    let mut pgm = b"P5\n8 8\n255\n".to_vec();
    pgm.extend([0u8; 64]);
    std::fs::write(dir.join("f.pgm"), &pgm).unwrap();
    std::fs::write(dir.join("g.pgm"), &pgm).unwrap();
    std::fs::write(dir.join("m.onnx"), "not a model").unwrap();
    let doc = json!({
        "schemaVersion": 1, "id": "01J8XQZ4K7N3M2R5V8W1YB6TUN", "name": "t",
        "nodes": [
            {"id": "l", "op": "io.load_image", "params": {"source": "file", "path": "f.pgm"}},
            {"id": "c", "op": "image.board_calib", "params": {"square": 5}},
            {"id": "s", "op": "io.save_image", "params": {"path": "out.png"}},
            {"id": "t", "op": "image.to_tensor"},
            {"id": "m", "op": "ml.onnx_run", "params": {"modelPath": "m.onnx", "engineCacheDir": "cache"}}
        ],
        "edges": [
            {"id": "e1", "from": {"node": "l", "port": "image"}, "to": {"node": "c", "port": "image"}},
            {"id": "e2", "from": {"node": "l", "port": "image"}, "to": {"node": "s", "port": "image"}},
            {"id": "e3", "from": {"node": "l", "port": "image"}, "to": {"node": "t", "port": "image"}},
            {"id": "e4", "from": {"node": "t", "port": "tensor"}, "to": {"node": "m", "port": "input"}}
        ]
    });
    std::fs::write(dir.join("t.lyflow.json"), doc.to_string()).unwrap();
}

/// 轮询到任务不在跑。
fn settled(all: &[Tool], session: &Session, job: &str) -> Value {
    for _ in 0..3000 {
        let (is_error, body) = call(all, session, "get_job", json!({ "jobId": job }));
        assert!(!is_error, "{body}");
        if body["status"] != "running" && body["status"] != "prepared" {
            return body;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    panic!("任务 {job} 没有结束");
}

/// 角色锁定；候选按覆盖后的生效基线生成；预算到期停下、追加预算续跑到完成；冻结的输入变了拒绝续跑；
/// 输入不同的两个参数组不比较；被样本覆盖掉的基线路径不算依赖。
#[test]
fn tuning_runs_in_the_background_within_budget_and_refuses_drifted_inputs() {
    let dir = workspace("tuning");
    board_graph(dir.path());
    let session = session_in(dir.path());
    let all = tools();
    let samples: Vec<Value> = (0..5)
        .map(|i| json!({ "id": format!("s{i}"), "tags": { "workpiece": format!("w{i}") } }))
        .collect();
    let mut args = json!({
        "graphPath": "t.lyflow.json", "samples": samples, "split": { "groupTag": "workpiece" },
        "set": ["c.square=6"], "space": { "c.square": [5, 6] },
        "objectives": [{ "metric": "run.durationMs", "direction": "minimize" }],
        "maxRuns": 1,
    });
    let (is_error, locked) = call(&all, &session, "start_tuning", args.clone());
    assert!(
        is_error
            && locked["error"]
                .as_str()
                .unwrap()
                .contains("geometry 已锁定"),
        "{locked}"
    );

    args["allowedRoles"] = json!(["geometry"]);
    let (is_error, started) = call(&all, &session, "start_tuning", args);
    assert!(!is_error, "{started}");
    assert_eq!(
        (
            &started["candidateCount"],
            &started["sampleCount"],
            &started["plannedRuns"]
        ),
        (&json!(2), &json!(3), &json!(6)),
        "{started}"
    );
    let job = started["jobId"].as_str().unwrap().to_string();
    let first = settled(&all, &session, &job);
    assert_eq!(
        (
            &first["status"],
            &first["rowCount"],
            &first["remainingRuns"]
        ),
        (&json!("budget_exhausted"), &json!(1), &json!(0)),
        "{first}"
    );
    let (_, cancel) = call(&all, &session, "cancel_job", json!({ "jobId": job }));
    assert_eq!(cancel["cancellationRequested"], false, "{cancel}");
    let (is_error, refused) = call(&all, &session, "resume_job", json!({ "jobId": job }));
    assert!(
        is_error && refused["error"].as_str().unwrap().contains("预算"),
        "{refused}"
    );

    let image = dir.path().join("f.pgm");
    let original = std::fs::read(&image).unwrap();
    std::fs::write(&image, b"P5\n1 1\n255\n\x01").unwrap();
    let resume = json!({ "jobId": job, "additionalRuns": 5 });
    let (is_error, drifted) = call(&all, &session, "resume_job", resume.clone());
    assert!(
        is_error && drifted["error"].as_str().unwrap().contains("f.pgm"),
        "{drifted}"
    );
    std::fs::write(&image, original).unwrap();
    // 上次退出时最后一行只写了一半：续跑丢掉它，照常补齐
    let rows = dir
        .path()
        .join("work")
        .join("evaluations")
        .join(&job)
        .join("rows.jsonl");
    let mut partial = std::fs::OpenOptions::new()
        .append(true)
        .open(&rows)
        .unwrap();
    std::io::Write::write_all(&mut partial, br#"{"kind":"eval_row","paramSet":"#).unwrap();
    drop(partial);
    let (is_error, resumed) = call(&all, &session, "resume_job", resume);
    assert!(!is_error && resumed["resumed"] == true, "{resumed}");
    let done = settled(&all, &session, &job);
    assert_eq!(
        (&done["status"], &done["rowCount"]),
        (&json!("complete"), &json!(6)),
        "{done}"
    );
    // 源图里的 5 被 set 覆盖成 6：基线 {} 跑的是 6，5 仍是候选
    assert_eq!(
        done["candidates"][1]["params"],
        json!({ "c.square": 5 }),
        "{done}"
    );
    assert_eq!(done["sensitivity"][0]["param"], "c.square", "{done}");
    assert_eq!(done["validationArgs"], Value::Null, "{done}");

    let (is_error, inputs) = call(
        &all,
        &session,
        "eval",
        json!({
            "graphPath": "t.lyflow.json", "metric": ["run.durationMs"],
            "params": [{}, { "l.path": "g.pgm" }],
        }),
    );
    assert!(!is_error && inputs["status"] == "complete", "{inputs}");
    let (is_error, mixed) = call(
        &all,
        &session,
        "compare_evaluations",
        json!({
            "baselineId": inputs["evaluationId"], "candidateId": inputs["evaluationId"],
            "candidateParamSet": 1,
            "objectives": [{ "metric": "run.durationMs", "direction": "minimize" }],
        }),
    );
    assert!(
        is_error
            && mixed["error"]
                .as_str()
                .unwrap()
                .contains("所选参数组的输入"),
        "{mixed}"
    );
    // 另一边只有参数组 0：同样的输入，别的参数组才读的 g.pgm 不妨碍比较
    let (is_error, plain) = call(
        &all,
        &session,
        "eval",
        json!({ "graphPath": "t.lyflow.json", "metric": ["run.durationMs"] }),
    );
    assert!(!is_error && plain["status"] == "complete", "{plain}");
    let (is_error, same_inputs) = call(
        &all,
        &session,
        "compare_evaluations",
        json!({
            "baselineId": plain["evaluationId"], "candidateId": inputs["evaluationId"],
            "objectives": [{ "metric": "run.durationMs", "direction": "minimize" }],
        }),
    );
    assert!(
        !is_error && same_inputs["comparable"] == true,
        "{same_inputs}"
    );
    let (is_error, absent) = call(
        &all,
        &session,
        "compare_evaluations",
        json!({
            "baselineId": plain["evaluationId"], "candidateId": inputs["evaluationId"], "group": "validation",
            "objectives": [{ "metric": "run.durationMs", "direction": "minimize" }],
        }),
    );
    assert!(
        is_error && absent["error"].as_str().unwrap().contains("都没有行"),
        "{absent}"
    );

    // 基线这一样本的快照没了：只把这一项标成无法核对，图照常出
    let rows = std::fs::read_to_string(plain["rowsPath"].as_str().unwrap()).unwrap();
    let first: Value = serde_json::from_str(rows.lines().next().unwrap()).unwrap();
    let lost = first["snapshotId"].as_str().unwrap();
    let frame = json!({ "id": "pixel", "unit": "px", "axes": ["u", "v"], "yDirection": "down" });
    let gallery = json!({
        "evaluationId": inputs["evaluationId"], "paramSet": 0, "baselineEvaluationId": plain["evaluationId"],
        "frame": frame, "layers": [{ "nodeId": "l", "port": "image", "frame": frame }],
    });
    let (is_error, verified) = call(&all, &session, "view_evaluation", gallery.clone());
    assert!(
        !is_error && verified["entries"][0]["comparisonVerified"].is_null(),
        "{verified}"
    );
    std::fs::remove_dir_all(dir.path().join("work").join("snapshots").join(lost)).unwrap();
    let (is_error, unverified) = call(&all, &session, "view_evaluation", gallery);
    assert!(!is_error, "{unverified}");
    let entry = &unverified["entries"][0];
    assert_eq!(
        (
            &entry["comparisonVerified"],
            &entry["baselineSnapshotId"],
            &entry["baselineMissing"]["httpStatus"]
        ),
        (&json!(false), &json!(lost), &json!(404)),
        "{unverified}"
    );

    // 图里的路径不存在，但每个样本都覆盖了它：不要求被覆盖的文件存在
    let (is_error, covered) = call(
        &all,
        &session,
        "eval",
        json!({
            "graphPath": "t.lyflow.json", "metric": ["run.durationMs"],
            "set": ["l.path=\"missing.pgm\""], "samples": [{ "id": "a", "set": { "l.path": "f.pgm" } }],
        }),
    );
    assert!(
        !is_error && covered["status"] == "complete" && covered["rowCount"] == 1,
        "{covered}"
    );

    // 有样本缺目标或约束的指标时，其余样本算出的统计量不拿来判合格或打分
    let mut state = session.evaluations.load(&job).unwrap().state;
    let summary = |fail_codes: Value| {
        json!({ "paramSet": 0, "metric": "run.durationMs",
                "groups": { "train": { "n": 3, "ok": 2, "mean": 1.0, "max": 1.0, "failCodes": fail_codes } } })
    };
    state.quality_summaries = vec![json!({
        "paramSet": 0, "groups": { "train": { "metrics": { "executionOk": { "mean": 1.0 } } } },
    })];
    let objectives: Vec<Objective> =
        serde_json::from_value(json!([{ "metric": "run.durationMs", "direction": "minimize" }]))
            .unwrap();
    let constraints: Vec<Constraint> =
        serde_json::from_value(json!([{ "metric": "run.durationMs", "max": 5, "stat": "max" }]))
            .unwrap();
    state.summaries = vec![summary(json!({}))];
    assert!(
        Scores::new(&state)
            .assess(0, "train", &objectives, &constraints)
            .qualified
    );
    state.summaries = vec![summary(json!({ "metric_missing": 1 }))];
    for constraints in [&constraints[..], &[]] {
        let partial = Scores::new(&state).assess(0, "train", &objectives, constraints);
        assert!(partial.score.is_none(), "{}", json!(partial));
        assert!(
            partial
                .violations
                .iter()
                .all(|v| v["reason"] == "metric_missing"),
            "{}",
            json!(partial)
        );
    }

    // 读到 running 之后、拿到运行锁之前，另一个进程刚好写完收尾状态：以磁盘上的为准，不改写它
    let record = dir.path().join("work").join("evaluations").join(&job);
    let finished = std::fs::read_to_string(record.join("state.json")).unwrap();
    let mut running: Value = serde_json::from_str(&finished).unwrap();
    running["status"] = json!("running");
    let stale: State = serde_json::from_value(running.clone()).unwrap();
    let kept = settle_abandoned(&record, &job, stale).unwrap();
    assert_eq!(kept.status, Status::Complete);
    assert_eq!(
        std::fs::read_to_string(record.join("state.json")).unwrap(),
        finished
    );

    // 另一个进程拿着运行锁时：记着 running 的不改成 interrupted，也不续跑
    std::fs::write(record.join("state.json"), running.to_string()).unwrap();
    let other = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(record.join("run.lock"))
        .unwrap();
    other.lock().unwrap();
    let (_, owned) = call(&all, &session, "get_job", json!({ "jobId": job }));
    assert_eq!(owned["status"], "running", "{owned}");
    let (is_error, refused) = call(
        &all,
        &session,
        "resume_job",
        json!({ "jobId": job, "additionalRuns": 1 }),
    );
    assert!(
        is_error && refused["error"].as_str().unwrap().contains("另一个进程"),
        "{refused}"
    );
    drop(other);
    let (_, released) = call(&all, &session, "get_job", json!({ "jobId": job }));
    assert_eq!(released["status"], "interrupted", "{released}");
    session.evaluations.shutdown();
}

/// 图自己写的文件不算冻结的输入：还不存在、评估期间被改写都照常完成。真正的输入在评估期间变了才判失败，
/// 返回里直接写明变的是哪个文件。
#[test]
fn eval_ignores_files_the_graph_writes_and_names_the_input_that_changed() {
    let dir = workspace("writes");
    board_graph(dir.path());
    let session = session_in(dir.path());
    let all = tools();
    let (is_error, inspected) = call(
        &all,
        &session,
        "inspect_graph",
        json!({ "graphPath": "t.lyflow.json" }),
    );
    assert!(!is_error, "{inspected}");
    let role = |node: &str, param: &str| {
        inspected["params"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["node"] == node && p["param"] == param)
            .unwrap()["role"]
            .clone()
    };
    assert_eq!(
        [
            role("l", "path"),
            role("m", "modelPath"),
            role("s", "path"),
            role("m", "engineCacheDir")
        ],
        ["input", "input", "unspecified", "unspecified"]
    );
    let read: Vec<&Value> = inspected["dependencies"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| &d["value"])
        .collect();
    assert_eq!(read, ["f.pgm", "m.onnx"], "{inspected}");

    let tool = all.iter().find(|t| t.name == "eval").unwrap();
    for (touched, status) in [
        ("out.png", "complete"),
        ("cache/engine.bin", "complete"),
        ("f.pgm", "failed"),
    ] {
        let file = dir.path().join(touched);
        let written = file.clone();
        let during = Call {
            progress: Some(Arc::new(move |row, _| {
                if row == 1 {
                    std::fs::create_dir_all(written.parent().unwrap()).unwrap();
                    std::fs::write(&written, "changed").unwrap();
                }
            })),
            ..Call::default()
        };
        let args = json!({
            "graphPath": "t.lyflow.json", "metric": ["run.durationMs"],
            "samples": [{ "id": "a" }, { "id": "b" }],
        });
        let body = tool.call(&session, args, &during).body;
        assert_eq!(
            (&body["status"], &body["rowCount"]),
            (&json!(status), &json!(2)),
            "{touched}: {body}"
        );
        let tail = body["stderrTail"].as_str().unwrap();
        if status == "failed" {
            let changed = json!([file.display().to_string()]);
            assert_eq!(body["integrity"], changed, "{body}");
            assert!(tail.contains("已改变") && tail.contains(touched), "{tail}");
        } else {
            assert!(body.get("integrity").is_none(), "{touched}: {body}");
            assert!(!tail.contains("已改变"), "{touched}: {tail}");
        }
    }
    let saved = std::fs::read(dir.path().join("out.png")).unwrap();
    assert!(saved.starts_with(b"\x89PNG"), "保存节点没有执行");
}

/// 快照存不下时评估与续跑照常跑完：行里保留指标并写明没有快照的原因，汇总给出这样的行数。
#[test]
fn eval_keeps_the_metrics_of_rows_whose_snapshot_does_not_fit() {
    let dir = workspace("quota");
    graph_file(dir.path(), 7340);
    samples_file(dir.path(), 3);
    let limits = StoreLimits {
        max_total_bytes: 1,
        retention_days: 0.0,
    };
    let session = Session::new(dir.path().to_path_buf(), dir.path().join("work"), limits);
    let all = tools();
    let (is_error, first) = call(
        &all,
        &session,
        "eval",
        json!({
            "graphPath": "g.lyflow.json", "samplesPath": "s.jsonl",
            "metric": ["nodes.v.elementCount"], "maxRuns": 1,
        }),
    );
    assert!(!is_error, "{first}");
    assert_eq!(
        (
            &first["status"],
            &first["rowCount"],
            &first["snapshotUnavailableCount"]
        ),
        (&json!("budget_exhausted"), &json!(1), &json!(1)),
        "{first}"
    );
    let reason = first["snapshotError"].as_str().unwrap();
    assert!(reason.contains("quota"), "{first}");

    let id = &first["evaluationId"];
    let (is_error, resumed) = call(
        &all,
        &session,
        "resume_job",
        json!({ "jobId": id, "additionalRuns": 2 }),
    );
    assert!(!is_error, "{resumed}");
    let done = settled(&all, &session, id.as_str().unwrap());
    assert_eq!(
        (
            &done["status"],
            &done["exitCode"],
            &done["snapshotUnavailableCount"]
        ),
        (&json!("complete"), &json!(0), &json!(3)),
        "{done}"
    );
    assert!(
        done["stderr"]
            .as_str()
            .unwrap()
            .contains("3 次运行没有存下快照"),
        "{done}"
    );
    let (_, page) = call(
        &all,
        &session,
        "get_evaluation",
        json!({ "evaluationId": id }),
    );
    let summary = &page["summaries"][0]["groups"]["all"];
    assert_eq!((&summary["n"], &summary["ok"]), (&json!(3), &json!(3)));
    assert_eq!(summary["failCodes"], json!({}), "{page}");
    let rows = page["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 3, "{page}");
    for row in rows {
        assert!(
            row["snapshotId"].is_null() && row["status"] == "ok",
            "{row}"
        );
        assert!(
            row["metrics"]["nodes.v.elementCount"].as_f64() > Some(0.0),
            "{row}"
        );
        assert_eq!(
            row["errors"],
            json!([{ "nodeId": null, "code": "snapshot_unavailable", "message": reason }]),
            "{row}"
        );
    }
    let frame = json!({ "id": "sensor", "unit": "m", "axes": ["X", "Y"], "yDirection": "up" });
    let (is_error, gallery) = call(
        &all,
        &session,
        "view_evaluation",
        json!({
            "evaluationId": id, "limit": 1, "frame": frame,
            "layers": [{ "nodeId": "v", "port": "cloud", "frame": frame, "axes": ["x", "y"] }],
        }),
    );
    assert!(!is_error, "{gallery}");
    assert_eq!(
        gallery["entries"][0]["missing"],
        json!({ "reason": "snapshot_unavailable", "message": reason }),
        "{gallery}"
    );

    // 运行本身失败时先列出错节点，按第一条错误找得到根因
    board_graph(dir.path());
    let (_, failed) = call(
        &all,
        &session,
        "eval",
        json!({
            "graphPath": "t.lyflow.json", "metric": ["run.durationMs"], "samples": [{ "id": "a" }],
        }),
    );
    let errors = failed["failures"][0]["errors"].as_array().unwrap();
    assert!(errors[0]["nodeId"].is_string(), "{failed}");
    assert_eq!(errors.last().unwrap()["code"], "snapshot_unavailable");
}

/// 旧版写下的评估记录、旧 id、没有格式版本的 artifact 引用都不读，提示重新评估或重新生成。
#[test]
fn records_in_an_older_format_are_refused() {
    let dir = workspace("legacy");
    let session = session_in(dir.path());
    let all = tools();
    let id = crate::ulid::new();
    let record = dir.path().join("work").join("evaluations").join(&id);
    std::fs::create_dir_all(&record).unwrap();
    std::fs::write(
        record.join("snapshot.json"),
        json!({ "id": id, "graphHash": "x" }).to_string(),
    )
    .unwrap();
    std::fs::write(
        record.join("state.json"),
        json!({ "status": "complete" }).to_string(),
    )
    .unwrap();
    let (is_error, old) = call(
        &all,
        &session,
        "get_evaluation",
        json!({ "evaluationId": id }),
    );
    assert!(
        is_error && old["error"].as_str().unwrap().contains("重新评估"),
        "{old}"
    );
    let (is_error, uuid) = call(
        &all,
        &session,
        "get_job",
        json!({ "jobId": "4f9a3c1e-8b2d-4e5f-9a7b-1c2d3e4f5a6b" }),
    );
    assert!(
        is_error && uuid["error"].as_str().unwrap().contains("重新评估"),
        "{uuid}"
    );

    let artifacts = dir.path().join("work").join("artifacts");
    std::fs::create_dir_all(&artifacts).unwrap();
    let artifact = crate::ulid::new();
    let data = artifacts.join(format!("{artifact}.json"));
    std::fs::write(&data, "{}").unwrap();
    std::fs::write(
        artifacts.join(format!("{artifact}.meta.json")),
        json!({ "artifactId": artifact, "path": data, "kind": "json" }).to_string(),
    )
    .unwrap();
    let (is_error, stale) = call(
        &all,
        &session,
        "read_artifact",
        json!({ "artifactId": artifact }),
    );
    assert!(
        is_error && stale["error"].as_str().unwrap().contains("重新生成"),
        "{stale}"
    );
}

/// fields 取值：键名本身带点也取得到，值为 null 与路径不存在分得开。jsonl 按行分页，行内的数组整份给出。
#[test]
fn artifact_fields_reach_dotted_keys_and_refuse_unknown_paths() {
    let dir = workspace("fields");
    let session = session_in(dir.path());
    let all = tools();
    let errors: Vec<u32> = (0..10).collect();
    let row = json!({
        "sample": "a", "errors": errors, "params": { "g.seed": 1 },
        "metrics": { "nodes.v.elementCount": 2384, "outputs.gap": null, "nodes": { "v": { "ok": true } } },
        "data": { "line": null, "score": 0.5 },
        "fields": [
            { "name": "line", "value": { "points": [[1, 2], [3, 4]] } },
            { "name": "cloud", "type": "PointCloud" },
        ],
    });
    let failed = json!({ "sample": "b", "errors": [], "metrics": {} });
    let rows = dir.path().join("rows.jsonl");
    std::fs::write(&rows, format!("{row}\n{failed}\n")).unwrap();
    let json_id = session.artifacts.put(&row).unwrap()["artifactId"].clone();
    let rows_id = session.artifacts.put_jsonl(&rows).unwrap()["artifactId"].clone();
    let read = |id: &Value, fields: Value, offset: u32| {
        call(
            &all,
            &session,
            "read_artifact",
            json!({ "artifactId": id, "fields": fields, "offset": offset }),
        )
    };

    for (path, expected) in [
        ("metrics.nodes.v.elementCount", json!(2384)),
        ("params.g.seed", json!(1)),
        ("metrics.nodes.v.ok", json!(true)),
        ("metrics.outputs.gap", Value::Null),
        ("data.line", Value::Null),
        ("cloud.type", json!("PointCloud")),
        ("score", json!(0.5)),
        ("line.points.1", json!([3, 4])),
    ] {
        let (is_error, page) = read(&json_id, json!([path]), 0);
        assert!(!is_error, "{path}: {page}");
        assert_eq!(page["value"], json!({ path: expected }), "{path}");
    }
    let (is_error, page) = read(&rows_id, json!(["errors", "metrics.outputs.gap"]), 0);
    assert!(!is_error, "{page}");
    assert_eq!(
        page["rows"],
        json!([{ "errors": errors, "metrics.outputs.gap": null }, { "errors": [] }]),
        "某一行没有的路径不写成 null"
    );
    // 路径只在这一页之外的行里有，不算写错
    let (is_error, page) = read(&rows_id, json!(["params.g.seed"]), 1);
    assert!(!is_error && page["rows"] == json!([{}]), "{page}");

    for id in [&json_id, &rows_id] {
        let (is_error, refused) = read(id, json!(["sample", "metrics.nodes.v.elementCoun"]), 0);
        let error = refused["error"].as_str().unwrap_or_default();
        assert!(
            is_error && error.contains("metrics.nodes.v.elementCoun") && !error.contains("sample"),
            "{refused}"
        );
    }
}

/// 预览运行把大图在源头缩小；出图时图像仍铺满原图坐标，与正式运行的范围一致，并注明预览倍数。
#[test]
fn preview_snapshots_are_drawn_in_source_pixels() {
    let dir = workspace("preview");
    let svg = r#"<svg xmlns="http://www.w3.org/2000/svg" width="2400" height="2000"/>"#;
    std::fs::write(
        dir.path().join("big.png"),
        crate::scene::raster::png(svg).unwrap(),
    )
    .unwrap();
    let doc = json!({
        "schemaVersion": 1, "id": "01J8XQZ4K7N3M2R5V8W1YB6MCP", "name": "preview",
        "nodes": [{ "id": "i", "op": "io.load_image", "params": { "path": "big.png" } }],
        "edges": [], "outputs": { "image": { "node": "i", "port": "image" } },
    });
    std::fs::write(dir.path().join("p.lyflow.json"), doc.to_string()).unwrap();
    let session = session_in(dir.path());
    let all = tools();
    let ok = |name: &str, args: Value| {
        let (is_error, body) = call(&all, &session, name, args);
        assert!(!is_error, "{name}: {body}");
        body
    };
    let scene_of = |view: &Value| -> Value {
        let text = std::fs::read_to_string(view["scenePath"].as_str().unwrap()).unwrap();
        serde_json::from_str(&text).unwrap()
    };
    let frame = json!({ "id": "image", "unit": "px", "axes": ["u", "v"], "yDirection": "down" });
    let layers = json!([{ "nodeId": "i", "port": "image", "frame": frame }]);
    let numbers = |v: &Value| -> Vec<f64> { serde_json::from_value(v.clone()).unwrap() };
    let source = [0.0, 0.0, 2400.0, 2000.0];

    let mut runs = Vec::new();
    for (mode, scale) in [("full", None), ("preview", Some(2.0))] {
        let ran = ok(
            "run_graph",
            json!({ "graphPath": "p.lyflow.json", "mode": mode }),
        );
        let view = ok(
            "view_outputs",
            json!({ "snapshotId": ran["runId"], "frame": frame, "layers": layers }),
        );
        let scene = scene_of(&view);
        assert_eq!(numbers(&scene["layers"][0]["bounds"]), source, "{mode}");
        let stats = &view["statistics"][0];
        assert_eq!(
            numbers(&json!([stats["width"], stats["height"]])),
            [2400.0, 2000.0],
            "{mode}"
        );
        assert_eq!(stats["previewScale"].as_f64(), scale, "{mode}: {stats}");
        let title = scene["title"].as_str().unwrap();
        assert_eq!(title.contains("preview"), mode == "preview", "{title}");
        runs.push(ran["runId"].clone());
    }
    for layout in ["side-by-side", "overlay"] {
        let compared = ok(
            "compare_views",
            json!({
                "frame": frame,
                "layout": layout,
                "a": { "snapshotId": runs[0], "layers": layers },
                "b": { "snapshotId": runs[1], "layers": layers },
            }),
        );
        for scene in scene_of(&compared).as_array().unwrap() {
            assert_eq!(numbers(&scene["layers"][0]["bounds"]), source, "{scene}");
        }
        assert_eq!(
            compared["statistics"]["b"][0]["previewScale"], 2.0,
            "{compared}"
        );
        let svg = std::fs::read_to_string(compared["svgPath"].as_str().unwrap()).unwrap();
        assert!(svg.contains("preview image"), "{layout}");
    }
}
