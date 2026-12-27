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
/// 默认目录里的文件只有就是库里注册的那份、并且从发起保存到写入都没变才覆盖；不是或者变了的，原文件不动。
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

    // 引擎转存后再读回来，这个数差最后一位
    let leaf = 964.6480102539062;
    // closed 没有输入也没有输出，引擎不注册这样的算子
    let voxel = |name: &str| {
        json!({
            "name": name, "edges": [],
            "nodes": [{"id": "v", "op": "filter.voxel_grid", "params": {"leafSize": [leaf, leaf, leaf]}}],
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
    let start = |id: &str, subgraph: &str, overwrite: bool| {
        save_as_library(
            app.handle().clone(),
            app.state::<RunManager>(),
            serde_json::from_value(doc.clone()).unwrap(),
            subgraph.into(),
            serde_json::from_value(json!({ "id": id, "overwrite": overwrite })).unwrap(),
        )
    };
    let save = |id: &str, subgraph: &str| {
        tauri::async_runtime::block_on(start(id, subgraph, true)).map(drop)
    };
    let registered = |id: &str| -> Option<String> {
        let raw = core_ffi::core()
            .unwrap()
            .library_definition(&format!("lib.{id}"))
            .unwrap()?;
        let def: Value = serde_json::from_str(&raw).unwrap();
        Some(def["name"].as_str().unwrap().to_string())
    };
    let read = |path: &Path| std::fs::read_to_string(path).unwrap();
    let rescan = || {
        rescan_library(app.handle()).unwrap();
    };
    let body = |id: &str, name: &str| {
        let mut def = voxel(name);
        def["id"] = json!(id);
        def.to_string()
    };
    let put = |path: &Path, id: &str| {
        std::fs::write(path, body(id, "old")).unwrap();
        rescan();
        assert_eq!(registered(id).as_deref(), Some("old"));
    };
    let at = |id: &str| root.join(format!("{id}.lyflow-op.json"));
    let elsewhere = |id: &str| extra.join(format!("{id}.lyflow-op.json"));
    let half = "{ \"half\":";

    // 第一次保存没被采用：文件撤回，改好的子图用同一个 id 存得进去
    let file = root.join("whole.lyflow-op.json");
    let err = save("whole", "closed").unwrap_err();
    assert!(err.contains("neither inputs nor outputs"), "{err}");
    assert!(!file.exists(), "没被采用的文件还留着");
    tauri::async_runtime::block_on(start("whole", "old", false)).unwrap();
    assert_eq!(registered("whole").as_deref(), Some("old"));

    // 覆盖没被采用：原来的文件和算子都回来
    let before = read(&file);
    let err = tauri::async_runtime::block_on(start("whole", "new", false))
        .err()
        .unwrap();
    assert!(err.contains("没有覆盖"), "{err}");
    assert_eq!(read(&file), before);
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

    // 手写的库文件可以不写 id（引擎用文件名）、可以带 BOM，它也是库里注册的那份
    std::fs::write(at("byhand"), format!("\u{feff}{}", voxel("old"))).unwrap();
    rescan();
    assert_eq!(registered("byhand").as_deref(), Some("old"));
    save("byhand", "new").unwrap();
    assert_eq!(registered("byhand").as_deref(), Some("new"));

    // 默认目录里排在前面的另一个文件写着同一个 id：生效的仍是它，不能报保存成功
    put(&root.join("a_renamed.lyflow-op.json"), "foo");
    let err = save("foo", "new").unwrap_err();
    assert!(err.contains("id 重复: lib.foo"), "{err}");
    assert!(!root.join("foo.lyflow-op.json").exists());
    assert_eq!(registered("foo").as_deref(), Some("old"));

    // 原来那份在额外目录：默认目录排在前面，新写的生效；额外目录那份报 id 重复不算这次没存上
    let shared = elsewhere("shared");
    put(&shared, "shared");
    let before = read(&shared);
    save("shared", "new").unwrap();
    assert_eq!(registered("shared").as_deref(), Some("new"));
    assert_eq!(read(&shared), before);

    // 文件在而没注册：编辑器没法先问用户，拒绝，原文件不动。窗口被占着也当场返回：拒绝不停掉在跑的运行
    std::fs::write(at("draft"), half).unwrap();
    let window = app.state::<RunManager>().pause(PauseMode::KeepResults);
    let err = save("draft", "new").unwrap_err();
    drop(window);
    assert!(
        err.contains("draft.lyflow-op.json") && err.contains("重扫"),
        "{err}"
    );
    assert_eq!(read(&at("draft")), half);

    // 同 id 的算子来自额外目录，默认目录的同名文件里写着别的 id 或者改坏了：编辑器问的不是这个文件，同样拒绝
    put(&elsewhere("pair"), "pair");
    put(&at("pair"), "other");
    put(&elsewhere("team"), "team");
    std::fs::write(at("team"), half).unwrap();
    rescan();
    for (id, kept) in [("pair", body("other", "old")), ("team", half.into())] {
        assert_eq!(registered(id).as_deref(), Some("old"));
        let err = save(id, "new").expect_err("覆盖了不是库里那份的文件");
        assert!(err.contains("重扫"), "{err}");
        assert_eq!(read(&at(id)), kept);
    }
    assert_eq!(registered("other").as_deref(), Some("old"));

    // 别的重扫占着窗口时发起保存，窗口放掉之前库变了
    let save_while = |id: &str, change: &dyn Fn()| {
        let window = app.state::<RunManager>().pause(PauseMode::KeepResults);
        let mut saving = std::pin::pin!(start(id, "new", true));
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
    for id in ["late", "swapped"] {
        put(&elsewhere(id), id);
    }
    put(&at("edited"), "edited");
    // 窗口放掉之前写进默认目录的内容、扫没扫过、之后库里注册的是哪份（mid 是用户没被问过的）
    for (id, text, scanned, name) in [
        ("scanned", body("scanned", "mid"), true, Some("mid")),
        ("swapped", body("swapped", "mid"), true, Some("mid")),
        ("appeared", half.into(), true, None),
        ("whole", half.into(), true, None),
        ("late", half.into(), true, Some("old")),
        ("edited", body("edited", "mid"), false, Some("old")),
    ] {
        let result = save_while(id, &|| {
            std::fs::write(at(id), &text).unwrap();
            if scanned {
                rescan();
            }
        });
        let Err(err) = result else {
            panic!("{id}: 覆盖了用户没被问过的内容");
        };
        let hint = if name == Some("mid") {
            "再保存一次"
        } else {
            "重扫"
        };
        assert!(err.contains(hint), "{id}: {err}");
        assert_eq!(read(&at(id)), text, "{id}");
        assert_eq!(registered(id).as_deref(), name, "{id}");
    }

    // 只有浮点数的最后一位变了，仍是用户确认过的那份
    put(&at("nudged"), "nudged");
    save_while("nudged", &|| {
        let text = read(&at("nudged")).replace("964.6480102539062", "964.6480102539064");
        std::fs::write(at("nudged"), text).unwrap();
        rescan();
    })
    .unwrap();
    assert_eq!(registered("nudged").as_deref(), Some("new"));
}
