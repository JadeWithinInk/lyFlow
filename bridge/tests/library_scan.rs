//! 启动和重扫库目录接真实引擎走一遍。扫描会重建进程级注册表，与正在跑图的用例放在一起会让它们手里的
//! 算子指针失效，所以单独占一个测试进程。

#![cfg(feature = "host")]

use std::sync::mpsc;
use std::time::Duration;

use lyflow_lib::commands::{
    LibraryStatus, get_library_status, get_run_outputs, refresh_library, run_graph,
};
use lyflow_lib::execution::{EVENT_NAME, RunManager};
use lyflow_lib::host::{self, HostConfig};
use lyflow_lib::python_settings::PythonRuntimeConfig;
use lyflow_lib::watcher::EVENT_UPDATED;
use serde_json::{Value, json};
use tauri::test::{MockRuntime, mock_builder, mock_context, noop_assets};
use tauri::{AppHandle, Listener, Manager, RunEvent};

const LIMIT: Duration = Duration::from_secs(30);

/// 在线程池上跑一条命令，回包从通道取：主线程占着时它要是跑不完，用例报超时而不是卡死。
fn in_background<T: Send + 'static>(
    app: &AppHandle<MockRuntime>,
    command: impl FnOnce(AppHandle<MockRuntime>) -> Result<T, String> + Send + 'static,
) -> mpsc::Receiver<Result<T, String>> {
    let (tx, rx) = mpsc::channel();
    let app = app.clone();
    std::thread::spawn(move || tx.send(command(app)));
    rx
}

fn status_of(app: AppHandle<MockRuntime>) -> Result<LibraryStatus, String> {
    tauri::async_runtime::block_on(get_library_status(app.clone(), app.state::<RunManager>()))
}

/// 主线程一直被占着，启动扫描和手动重扫照样跑完，维护窗口在扫描期间一直开着。
/// 窗口里发起的运行等库算子和 Python 节点都装好才开跑，不会被启动的后半段取消。
/// 坏文件、重复的 id 和打不开的目录都带着文件名或目录报出来，之后查询状态还在。
#[test]
fn library_scans_run_off_the_main_thread_and_keep_their_problems() {
    let tmp = tempfile::Builder::new()
        .prefix("lyflow-test-library-scan-")
        .tempdir()
        .unwrap();
    let (library, offline) = (tmp.path().join("library"), tmp.path().join("offline"));
    std::fs::create_dir(&library).unwrap();
    let voxel = json!({
        "id": "clean", "name": "clean",
        "nodes": [{"id": "v", "op": "filter.voxel_grid"}], "edges": [],
        "inputs": [{"name": "cloud", "type": "PointCloud", "to": [{"node": "v", "port": "cloud"}]}],
        "outputs": [{"name": "cloud", "type": "PointCloud", "from": {"node": "v", "port": "cloud"}}]
    })
    .to_string();
    for (name, text) in [
        ("clean", voxel.as_str()),
        ("copy", voxel.as_str()),
        ("broken", "<<<<<<< HEAD"),
    ] {
        std::fs::write(library.join(format!("{name}.lyflow-op.json")), text).unwrap();
    }
    let ready = tmp.path().join("ready.py");
    let source = "\
from lyflow_python import node, Record

@node(id='py.test.ready', version='1.0.0', label='Ready', outputs={'value': 'Record'})
def ready(inputs, params, ctx):
    return {'value': Record({'ready': True})}
";
    std::fs::write(&ready, source).unwrap();

    let app = host::attach(
        mock_builder(),
        HostConfig {
            library_dirs: Some(vec![library, offline]),
            python: Some(PythonRuntimeConfig {
                executable: std::env::var("LYFLOW_TEST_PYTHON").unwrap_or_else(|_| "python".into()),
                package_paths: vec![ready.to_string_lossy().into_owned()],
                ..PythonRuntimeConfig::default()
            }),
            hot_reload: false,
            ..HostConfig::default()
        },
    )
    .build(mock_context(noop_assets()))
    .expect("建 mock app 失败");
    tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .expect("建 mock webview 失败");

    // 监听在发事件的线程上执行：堵住它，扫描就停在窗口里
    let (updated, scanned) = mpsc::channel();
    let (release, gate) = mpsc::channel::<()>();
    app.listen(EVENT_UPDATED, move |e| {
        let _ = updated.send(e.payload().to_string());
        let _ = gate.recv();
    });
    let mut release = Some(release);
    let (finished, outcome) = mpsc::channel();
    app.listen(EVENT_NAME, move |e| {
        let event: Value = serde_json::from_str(e.payload()).unwrap();
        if event["kind"] == "run_finished" {
            let _ = finished.send(event);
        }
    });

    app.run(move |app, event| {
        if !matches!(event, RunEvent::Ready) {
            return;
        }
        // setup 已经返回；从这里到回调结束，主线程都不处理别的事
        let payload = scanned
            .recv_timeout(LIMIT)
            .expect("启动扫描没有在后台扫完并通知");
        let payload: Value = serde_json::from_str(&payload).unwrap();
        let operators = payload["manifest"]["operators"].as_array().unwrap();
        assert!(operators.iter().any(|o| o["id"] == "lib.clean"));
        assert!(operators.iter().any(|o| o["id"] == "py.test.ready"));

        let pending = in_background(app, status_of);
        assert!(
            pending.recv_timeout(Duration::from_millis(300)).is_err(),
            "窗口还没结束就回了库状态"
        );
        let graph = serde_json::from_value(json!({
            "schemaVersion": 1, "id": "startup", "name": "startup",
            "nodes": [{"id": "ready", "op": "py.test.ready"}], "edges": [],
            "outputs": {"result": {"node": "ready", "port": "value"}}
        }))
        .unwrap();
        #[rustfmt::skip]
        let run_id = run_graph(
            app.clone(), app.state(), graph,
            None, None, None, None, None, None, None, None, None,
        )
        .unwrap();
        drop(release.take());
        let run = outcome.recv_timeout(LIMIT).expect("启动后没有开跑");
        assert_eq!(run["runId"], run_id);
        assert_eq!(run["status"], "ok", "{run}");
        let started = pending.recv_timeout(LIMIT).unwrap().unwrap();
        let refreshed = in_background(app, |app| {
            tauri::async_runtime::block_on(refresh_library(app.clone(), app.state::<RunManager>()))
        })
        .recv_timeout(LIMIT)
        .expect("重扫还在等主线程")
        .unwrap()
        .status;
        let outputs = tauri::async_runtime::block_on(get_run_outputs(run_id)).unwrap();
        assert_eq!(
            outputs["result"]["value"]["data"]["ready"], true,
            "{outputs}"
        );
        let queried = in_background(app, status_of)
            .recv_timeout(LIMIT)
            .unwrap()
            .unwrap();

        for (when, status) in [("启动", started), ("重扫", refreshed), ("查询", queried)] {
            assert_eq!(status.count, 1, "{when}");
            for name in ["broken.lyflow-op.json", "copy.lyflow-op.json", "offline"] {
                let named = status.problems.iter().filter(|p| p.contains(name)).count();
                assert_eq!(named, 1, "{when} {name}: {:?}", status.problems);
            }
        }
        app.get_webview_window("main").unwrap().close().unwrap();
    });
}
