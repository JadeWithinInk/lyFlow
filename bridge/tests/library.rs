//! 「保存到库」接真实引擎走一遍。重扫会重建进程级注册表，与正在跑图的用例放在一起会让它们手里的
//! 算子指针失效，所以单独占一个测试进程。

#![cfg(feature = "host")]

use std::future::Future;
use std::path::Path;
use std::task::{Context, Waker};
use std::time::Duration;

use lyflow_lib::commands::{rescan_library, save_as_library};
use lyflow_lib::core_ffi;
use lyflow_lib::execution::{PauseMode, RunManager};
use lyflow_lib::host::{self, HostConfig};
use serde_json::{Value, json};
use tauri::Manager;
use tauri::test::{mock_builder, mock_context, noop_assets};

/// 库文件被引擎采用才算保存成功：覆盖时整份替换；没被采用的撤回，原来的文件和算子不变，同一个 id 改好后还能再存。
/// 默认目录里没注册的文件、用户没被问过的同 id 算子不覆盖，等维护窗口期间才出现的也一样。
#[test]
fn save_as_library_succeeds_only_when_the_engine_adopts_the_file() {
    let tmp = tempfile::Builder::new()
        .prefix("lyflow-test-library-")
        .tempdir()
        .unwrap();
    let (root, extra) = (tmp.path().join("library"), tmp.path().join("extra"));
    for dir in [&root, &extra] {
        std::fs::create_dir(dir).unwrap();
    }
    let app = host::attach(
        mock_builder(),
        HostConfig {
            library_dirs: Some(vec![root.clone(), extra.clone()]),
            hot_reload: false,
            ..HostConfig::default()
        },
    )
    .build(mock_context(noop_assets()))
    .expect("建 mock app 失败");

    // closed 没有输入也没有输出，引擎不注册这样的算子
    let voxel = |name: &str| {
        json!({
            "name": name, "nodes": [{"id": "v", "op": "filter.voxel_grid"}], "edges": [],
            "inputs": [{"name": "cloud", "type": "PointCloud", "to": [{"node": "v", "port": "cloud"}]}],
            "outputs": [{"name": "cloud", "type": "PointCloud", "from": {"node": "v", "port": "cloud"}}]
        })
    };
    let doc = json!({
        "schemaVersion": 1, "id": "g", "nodes": [], "edges": [],
        "subgraphs": {
            "closed": {"name": "closed", "nodes": [{"id": "g", "op": "gen.synthetic"}], "edges": []},
            "old": voxel("old"), "new": voxel("new")
        }
    });
    let start = |id: &str, subgraph: &str| {
        save_as_library(
            app.handle().clone(),
            app.state::<RunManager>(),
            serde_json::from_value(doc.clone()).unwrap(),
            subgraph.into(),
            serde_json::from_value(json!({ "id": id })).unwrap(),
        )
    };
    let save =
        |id: &str, subgraph: &str| tauri::async_runtime::block_on(start(id, subgraph)).map(drop);
    let registered = |id: &str| -> Option<String> {
        let raw = core_ffi::core()
            .unwrap()
            .library_definition(&format!("lib.{id}"))
            .unwrap()?;
        let def: Value = serde_json::from_str(&raw).unwrap();
        Some(def["name"].as_str().unwrap().to_string())
    };
    let read = |path: &Path| std::fs::read_to_string(path).unwrap();
    let put = |path: &Path, id: &str| {
        let mut def = voxel("old");
        def["id"] = json!(id);
        std::fs::write(path, def.to_string()).unwrap();
        rescan_library(app.handle()).unwrap();
        assert_eq!(registered(id).as_deref(), Some("old"));
    };

    // 第一次保存没被采用：文件撤回，改好的子图用同一个 id 存得进去
    let file = root.join("whole.lyflow-op.json");
    let err = save("whole", "closed").unwrap_err();
    assert!(err.contains("neither inputs nor outputs"), "{err}");
    assert!(!file.exists(), "没被采用的文件还留着");
    save("whole", "old").unwrap();
    assert_eq!(registered("whole").as_deref(), Some("old"));

    // 覆盖没被采用：原来的文件和算子都回来
    let before = read(&file);
    save("whole", "closed").unwrap_err();
    assert_eq!(read(&file), before);
    assert_eq!(registered("whole").as_deref(), Some("old"));

    // 覆盖成功时整份替换，不就地改写：就地截断会让硬链接跟着变
    let kept = root.join("kept");
    std::fs::hard_link(&file, &kept).unwrap();
    save("whole", "new").unwrap();
    assert_eq!(registered("whole").as_deref(), Some("new"));
    assert_eq!(read(&kept), before, "就地改写了旧文件");
    let left = std::fs::read_dir(&root).unwrap().count();
    assert_eq!(left, 2, "留下了临时文件");

    // 默认目录里排在前面的另一个文件写着同一个 id：生效的仍是它，不能报保存成功
    put(&root.join("a_renamed.lyflow-op.json"), "foo");
    let err = save("foo", "new").unwrap_err();
    assert!(err.contains("id 重复: lib.foo"), "{err}");
    assert!(!root.join("foo.lyflow-op.json").exists());
    assert_eq!(registered("foo").as_deref(), Some("old"));

    // 原来那份在额外目录：默认目录排在前面，新写的生效；额外目录那份报 id 重复不算这次没存上
    let shared = extra.join("shared.lyflow-op.json");
    put(&shared, "shared");
    let before = read(&shared);
    save("shared", "new").unwrap();
    assert_eq!(registered("shared").as_deref(), Some("new"));
    assert_eq!(read(&shared), before);

    // 文件在而没注册：编辑器没法先问用户，拒绝，原文件不动。窗口被占着也当场返回：拒绝不停掉在跑的运行
    let foreign = root.join("draft.lyflow-op.json");
    std::fs::write(&foreign, "{ \"half\":").unwrap();
    let window = app.state::<RunManager>().pause(PauseMode::KeepResults);
    let err = save("draft", "new").unwrap_err();
    drop(window);
    assert!(
        err.contains("draft.lyflow-op.json") && err.contains("重扫"),
        "{err}"
    );
    assert_eq!(read(&foreign), "{ \"half\":");

    // 别的重扫占着窗口时发起保存，窗口放掉之前库变了
    let save_while = |id: &str, change: &dyn Fn()| {
        let window = app.state::<RunManager>().pause(PauseMode::KeepResults);
        let mut saving = std::pin::pin!(start(id, "new"));
        let first = saving
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()));
        assert!(first.is_pending());
        // 让保存走到等窗口那一步再改；没走到只是漏测，不会误报
        std::thread::sleep(Duration::from_millis(200));
        change();
        drop(window);
        tauri::async_runtime::block_on(saving).map(drop)
    };
    let at = |id: &str| root.join(format!("{id}.lyflow-op.json"));

    let result = save_while("scanned", &|| put(&at("scanned"), "scanned"));
    let err = result.expect_err("覆盖了刚扫进来、用户没被问过的算子");
    assert!(err.contains("lib.scanned"), "{err}");
    assert_eq!(registered("scanned").as_deref(), Some("old"));

    for id in ["appeared", "whole"] {
        let result = save_while(id, &|| {
            std::fs::write(at(id), "{ \"half\":").unwrap();
            rescan_library(app.handle()).unwrap();
        });
        result.expect_err("覆盖了没注册的文件");
        assert_eq!(read(&at(id)), "{ \"half\":");
    }
}
