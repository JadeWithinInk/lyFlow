use std::path::Path;

use rmcp::model::{CallToolRequestParams, ReadResourceRequestParams};
use rmcp::service::RunningService;
use rmcp::{RoleClient, ServiceExt};
use serde_json::{Value, json};

use super::Session;
use super::registry::{Tool, tools};
use super::server::Server;
use crate::cli::RunGroup;
use crate::cli::snapshot::CaptureOptions;
use crate::cli::test_support::{recipe_chain, write_recipe};

const TOOL_NAMES: [&str; 11] = [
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
        CaptureOptions::DEFAULT_MAX_TOTAL_BYTES,
    )
}

/// 返回 (isError, 正文 JSON)。
fn call(all: &[Tool], session: &Session, name: &str, args: Value) -> (bool, Value) {
    let tool = all.iter().find(|t| t.name == name).unwrap();
    let r = tool.call(session, args, &RunGroup::default());
    let body: Value = serde_json::from_str(&r.text).unwrap();
    if !r.is_error {
        assert_eq!(r.structured.as_ref(), Some(&body), "{name}");
    }
    (r.is_error, body)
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

async fn call_remote(
    client: &RunningService<RoleClient, ()>,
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
    let body: Value = serde_json::from_str(r["content"][0]["text"].as_str().unwrap()).unwrap();
    let is_error = r["isError"] == true;
    if !is_error {
        assert_eq!(r["structuredContent"], body, "{name}");
    }
    (is_error, body)
}

/// 经 rmcp 客户端走一遍：握手、列工具、查算子、校验、运行、按 runId 回读输出与 artifact、读资源。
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
    let client = ().serve(client_io).await.unwrap();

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

    let unknown = client
        .call_tool(CallToolRequestParams::new("no_such_tool"))
        .await;
    assert!(unknown.is_err());

    client.cancel().await.unwrap();
    server.await.unwrap();
}

/// 取值顺序 default ← recipe ← graphParams；set 撞上绑定参数、配方阻塞失配都不跑。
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
}
