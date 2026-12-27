use lyflow_lib::core_ffi::{self, RunHandle, RunSpec};
use serde_json::{Value, json};
use std::process::Command;

#[test]
fn python_cli_and_embedded_execute_identical_graph_and_refresh_without_touching_native_nodes() {
    let exe = std::env::current_exe().unwrap();
    let source = exe.parent().unwrap();
    let root = tempfile::Builder::new()
        .prefix("lyflow-python-client-")
        .tempdir()
        .unwrap();
    let core = core_ffi::core().unwrap();
    let executable = std::env::var("LYFLOW_TEST_PYTHON").unwrap_or_else(|_| "python".into());
    let signature_file = root.path().join("signature.py");
    std::fs::write(&signature_file, r#"import hashlib
import numpy as np
from lyflow_python import node, PointCloud, Record

@node(id='py.test.fixture_cloud', version='1.0.0', label='Fixture cloud',
      outputs={'cloud':'PointCloud'})
def fixture(inputs, params, ctx):
    xyz = np.arange(3000, dtype=np.float32).reshape((1000, 3))
    intensity = np.arange(1000, dtype=np.float32)
    return {'cloud': PointCloud(xyz, intensity)}

@node(id='py.test.signature', version='1.0.0', label='Signature',
      inputs={'cloud':'PointCloud'}, outputs={'signature':'Record'})
def signature(inputs, params, ctx):
    return {'signature': Record({'sha256':hashlib.sha256(inputs['cloud'].xyz.tobytes()).hexdigest()})}
"#).unwrap();
    let config = json!({ "executable": executable,
        "packagePaths": [source.join("python/examples/offset.py"), signature_file],
        "timeoutMs": 60000, "sdkDir": source.join("python") });
    let status: Value =
        serde_json::from_str(&core.configure_python(&config.to_string()).unwrap()).unwrap();
    assert_eq!(status["ready"], true, "{status}");
    assert_eq!(status["operatorCount"], 3);
    let graph = json!({"schemaVersion":1,"id":"01J8XQZ4K7N3M2R5V8W1YB6DC1","name":"Python parity",
        "nodes":[{"id":"source","op":"py.test.fixture_cloud","params":{}},
                 {"id":"offset","op":"py.example.offset","opVersion":"1.0.0","params":{"offset":0.25}},
                 {"id":"signature","op":"py.test.signature","params":{}}],
        "edges":[{"id":"edge","from":{"node":"source","port":"cloud"},"to":{"node":"offset","port":"cloud"}},
                 {"id":"signature-edge","from":{"node":"offset","port":"cloud"},"to":{"node":"signature","port":"cloud"}}],
        "outputs":{"signature":{"node":"signature","port":"signature"}}});
    let graph_json = graph.to_string();
    let run = RunHandle::start_with(
        core.clone(),
        RunSpec::new(
            &graph_json,
            "python-parity",
            root.path().to_str().unwrap(),
            &[],
        ),
        |_| {},
    )
    .unwrap();
    run.join();
    let original = core
        .output_cloud(run.run_id(), "source", "cloud", 0)
        .unwrap();
    let shifted = core
        .output_cloud(run.run_id(), "offset", "cloud", 0)
        .unwrap();
    assert_eq!(shifted.point_count(), 1000);
    assert_eq!(original.intensity(), shifted.intensity());
    for (before, after) in original
        .xyz()
        .chunks_exact(3)
        .zip(shifted.xyz().chunks_exact(3))
    {
        assert_eq!(&before[..2], &after[..2]);
        assert_eq!(after[2], before[2] + 0.25f32);
    }
    let expected: Value = serde_json::from_str(&core.run_outputs(run.run_id()).unwrap()).unwrap();
    drop(original);
    drop(shifted);
    drop(run);
    let settings_file = root.path().join("settings.json");
    let graph_file = root.path().join("graph.lyflow.json");
    std::fs::write(&settings_file, config.to_string()).unwrap();
    std::fs::write(&graph_file, graph_json).unwrap();
    let result = Command::new(env!("CARGO_BIN_EXE_lyflow"))
        .arg("run")
        .arg(&graph_file)
        .arg("--outputs")
        .env("LYFLOW_PYTHON_CONFIG", &settings_file)
        .env_remove("LYFLOW_CACHE_DIR")
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&result.stdout),
        String::from_utf8_lossy(&result.stderr)
    );
    let actual: Value = String::from_utf8_lossy(&result.stdout)
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .next_back()
        .unwrap();
    assert!(
        expected["signature"]["value"]["data"]["sha256"]
            .as_str()
            .is_some_and(|value| value.len() == 64),
        "{expected}"
    );
    assert_eq!(actual, expected);
    let changed_file = root.path().join("changed.lyflow.json");
    let mut changed = graph.clone();
    changed["nodes"][1]["params"]["offset"] = json!(0.5);
    std::fs::write(&changed_file, changed.to_string()).unwrap();
    let comparison = Command::new(env!("CARGO_BIN_EXE_lyflow"))
        .arg("diff")
        .arg(&graph_file)
        .arg(&changed_file)
        .arg("--json")
        .env("LYFLOW_PYTHON_CONFIG", &settings_file)
        .output()
        .unwrap();
    assert!(
        comparison.status.success(),
        "{}",
        String::from_utf8_lossy(&comparison.stderr)
    );
    let difference: Value = serde_json::from_slice(&comparison.stdout).unwrap();
    assert_eq!(difference["empty"], false, "{difference}");
    assert!(difference.to_string().contains("offset"), "{difference}");
    let marker = root.path().join("imported.txt");
    let query_script = root.path().join("query.py");
    std::fs::write(&query_script, format!("from pathlib import Path\nPath({}).touch()\nraise RuntimeError('queries must not import this file')\n", serde_json::to_string(&marker.to_string_lossy()).unwrap())).unwrap();
    let mut query_config = config.clone();
    query_config["packagePaths"] = json!([query_script]);
    std::fs::write(&settings_file, query_config.to_string()).unwrap();
    for arguments in [
        &["python", "settings"][..],
        &["--help"][..],
        &["--version"][..],
    ] {
        let query = Command::new(env!("CARGO_BIN_EXE_lyflow"))
            .args(arguments)
            .env("LYFLOW_PYTHON_CONFIG", &settings_file)
            .output()
            .unwrap();
        assert!(
            query.status.success(),
            "{}",
            String::from_utf8_lossy(&query.stderr)
        );
        assert!(!marker.exists());
        if arguments == ["python", "settings"] {
            let settings: Value = serde_json::from_slice(&query.stdout).unwrap();
            let status = &settings["status"];
            assert_eq!(status["configured"], true, "{status}");
            assert_eq!(status["ready"], false, "{status}");
            assert_eq!(status["executable"], config["executable"]);
            assert_eq!(status["packagePaths"], query_config["packagePaths"]);
            assert!(
                status["problems"][0]["message"]
                    .as_str()
                    .is_some_and(|m| m.contains("没有启动 Python")),
                "{status}"
            );
        }
    }
    let requested = root.path().join("requested.json");
    let requested_s = requested.to_string_lossy();
    // 解释器起不来：退出码非零，stdout 仍给宿主结构化的 status；清空解释器是合法配置
    for (executable, arguments, code) in [
        (
            "missing-python.exe",
            &["python", "configure", "--config", &requested_s][..],
            2,
        ),
        ("missing-python.exe", &["python", "refresh"][..], 2),
        (
            "",
            &["python", "configure", "--config", &requested_s][..],
            0,
        ),
    ] {
        std::fs::write(&requested, json!({"executable": executable}).to_string()).unwrap();
        let output = Command::new(env!("CARGO_BIN_EXE_lyflow"))
            .args(arguments)
            .env("LYFLOW_PYTHON_CONFIG", &settings_file)
            .output()
            .unwrap();
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert_eq!(output.status.code(), Some(code), "{arguments:?}: {stderr}");
        let reply: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert!(reply["manifest"]["operators"].is_array());
        let status = &reply["status"];
        assert_eq!(status["ready"], false, "{status}");
        assert_eq!(status["configured"], code != 0, "{status}");
        let problems = status["problems"].as_array().unwrap();
        assert_eq!(problems.is_empty(), code == 0, "{status}");
        for problem in problems {
            let message = problem["message"].as_str().unwrap();
            assert!(stderr.contains(message), "{message}: {stderr}");
        }
    }
    let refreshed: Value = serde_json::from_str(&core.refresh_python().unwrap()).unwrap();
    assert_eq!(refreshed["ready"], true, "{refreshed}");
    core.configure_python("{}").unwrap();
    let manifest: Value = serde_json::from_str(&core.manifest_json().unwrap()).unwrap();
    assert!(
        manifest["operators"]
            .as_array()
            .unwrap()
            .iter()
            .any(|op| op["id"] == "util.reroute")
    );
    assert!(
        !manifest["operators"]
            .as_array()
            .unwrap()
            .iter()
            .any(|op| op["id"] == "py.example.offset")
    );
    root.close().unwrap();
}
