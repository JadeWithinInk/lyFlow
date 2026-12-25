//! patch.rs 的单元测试（从 patch.rs 里搬出来：原文件四成是测试）。

use std::io::Write;
use std::sync::{Barrier, Mutex, mpsc};
use std::time::Duration;

use super::*;
use crate::cli::test_support::cli;
use crate::cli::{run_cli, sink_of};

fn workspace(name: &str) -> tempfile::TempDir {
    tempfile::Builder::new()
        .prefix(&format!("lyflow-patch-{name}-"))
        .tempdir()
        .unwrap()
}

/// 一张有「主路径 + 一个 b_ 开头的旁支」的图。b_alt 挂在 g 上（边 e3）、谁也不喂，
/// 删掉它连同 e3 之后图仍然合法 —— 这样测的是 patch 自己，不是算子的输入要求。
fn graph(dir: &Path, outputs: bool) -> String {
    let mut doc = json!({
        "schemaVersion": 1,
        "id": "01J8XQZ4K7N3M2R5V8W1YB6TCD",
        "name": "patch",
        "nodes": [
            {"id": "g", "op": "gen.synthetic",
             "params": {"pointCount": 500, "seed": 11},
             "ui": {"position": {"x": 0, "y": 0}}},
            {"id": "b_alt", "op": "filter.passthrough",
             "ui": {"position": {"x": 0, "y": 200}}},
            {"id": "a", "op": "filter.voxel_grid",
             "params": {"leafSize": [0.02, 0.02, 0.02]},
             "ui": {"position": {"x": 260, "y": 0}}},
            {"id": "sink", "op": "filter.passthrough",
             "ui": {"position": {"x": 520, "y": 0}}}
        ],
        "edges": [
            {"id": "e1", "from": {"node": "g", "port": "cloud"},
                         "to": {"node": "a", "port": "cloud"}},
            {"id": "e2", "from": {"node": "a", "port": "cloud"},
                         "to": {"node": "sink", "port": "cloud"}},
            {"id": "e3", "from": {"node": "g", "port": "cloud"},
                         "to": {"node": "b_alt", "port": "cloud"}}
        ]
    });
    if outputs {
        doc["outputs"] = json!({ "cloud": { "node": "sink", "port": "cloud" } });
    }
    let file = dir.join("g.lyflow.json");
    std::fs::write(&file, serde_json::to_string_pretty(&doc).unwrap()).unwrap();
    file.to_string_lossy().into_owned()
}

fn read(path: &str) -> Value {
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn ids(v: &Value) -> Vec<String> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|x| x.as_str().unwrap().to_string())
        .collect()
}

#[test]
fn add_gives_a_new_node_a_corner_of_its_own() {
    let dir = workspace("add");
    let path = graph(dir.path(), false);
    let r = cli(&[
        "patch",
        &path,
        "--add-node",
        r#"{"id":"g2","op":"gen.synthetic","params":{"pointCount":7,"seed":3}}"#,
        "--json",
    ]);
    assert_eq!(r.code, EXIT_OK, "{}", r.err);
    assert_eq!(ids(&r.result()["applied"]["added"]), vec!["g2"]);
    let doc = read(&path);
    let added = doc["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["id"] == "g2")
        .unwrap()
        .clone();
    assert_eq!(added["params"]["pointCount"], 7);
    // 右下角：最大的 x 是 520（sink），最大的 y 是 200（b_alt）
    assert_eq!(added["ui"]["position"]["x"], json!(780.0));
    assert_eq!(added["ui"]["position"]["y"], json!(340.0));

    // 没有一个节点带位置时，右下角就是原点
    let bare: GraphDoc = serde_json::from_str(
        r#"{"schemaVersion":1,"id":"g","nodes":[{"id":"n","op":"gen.synthetic"}],"edges":[]}"#,
    )
    .unwrap();
    assert_eq!(free_corner(&bare), json!({"x": 0.0, "y": 0.0}));
}

/// 真实用途是「短接一段」：让 a 的下游改从 a 的上游取值，a 自己留在图里。
#[test]
fn rewire_moves_every_edge_off_the_left_port() {
    let dir = workspace("rewire");
    let path = graph(dir.path(), false);
    let r = cli(&["patch", &path, "--rewire", "a:cloud=g:cloud", "--json"]);
    assert_eq!(r.code, EXIT_OK, "{}", r.err);
    assert_eq!(
        ids(&r.result()["applied"]["rewired"]),
        vec!["a:cloud=g:cloud"]
    );
    let doc = read(&path);
    let e2 = doc["edges"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["id"] == "e2")
        .unwrap()
        .clone();
    assert_eq!(e2["from"]["node"], "g");
    assert_eq!(e2["from"]["port"], "cloud");
    assert_eq!(r.result()["diff"]["edgesAdded"][0], "g.cloud -> sink.cloud");
}

/// 一条命令里删、改接、改参数：删节点带走它的边；同一条命令跑第二遍三个动作全是 no-op，diff 为空。
#[test]
fn running_the_same_patch_twice_changes_nothing_the_second_time() {
    let dir = workspace("idempotent");
    let path = graph(dir.path(), false);
    let args = [
        "patch",
        &path,
        "--remove-node",
        "b_*",
        "--rewire",
        "a:cloud=g:cloud",
        "--set",
        "a.leafSize=[0.05,0.05,0.05]",
        "--json",
    ];
    let first = cli(&args);
    assert_eq!(first.code, EXIT_OK, "{}", first.err);
    let res = first.result();
    assert_eq!(res["diff"]["empty"], false);
    assert_eq!(res["wrote"].as_str().unwrap(), path);
    assert_eq!(ids(&res["applied"]["removed"]), vec!["b_alt"]);
    assert_eq!(ids(&res["applied"]["set"]), vec!["a.leafSize"]);
    assert_eq!(
        res["diff"]["nodesChanged"][0]["params"]["leafSize"]["to"],
        json!([0.05, 0.05, 0.05])
    );
    // 删的是节点连同它的全部边：b_alt 的入边 e3 跟着走，主路径的 e1 / e2 不动
    assert_eq!(res["diff"]["nodesRemoved"][0]["id"], "b_alt");
    let doc = read(&path);
    let node_ids: Vec<&str> = doc["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n["id"].as_str().unwrap())
        .collect();
    assert_eq!(node_ids, ["g", "a", "sink"]);
    let edge_ids: Vec<&str> = doc["edges"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["id"].as_str().unwrap())
        .collect();
    assert_eq!(edge_ids, ["e1", "e2"]);
    assert_eq!(
        doc["nodes"][1]["params"]["leafSize"],
        json!([0.05, 0.05, 0.05])
    );
    let after_first = std::fs::read_to_string(&path).unwrap();

    let second = cli(&args);
    assert_eq!(second.code, EXIT_OK, "{}", second.err);
    let res = second.result();
    assert_eq!(res["diff"]["empty"], true, "{}", second.out);
    for key in ["removed", "added", "rewired", "set"] {
        assert!(
            res["applied"][key].as_array().unwrap().is_empty(),
            "{key} 不该有东西：{}",
            second.out
        );
    }
    assert_eq!(res["wrote"], Value::Null, "全 no-op 的原地覆写不该落盘");
    let reasons: Vec<String> = res["noops"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n["reason"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(reasons, vec!["no_match", "no_outgoing_edge", "same_value"]);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), after_first);

    // 同一件事用 diff 再问一遍：两次之后的文件与第一次之后的文件没有差别
    let copy = dir.path().join("after-first.lyflow.json");
    std::fs::write(&copy, &after_first).unwrap();
    let d = cli(&["diff", copy.to_str().unwrap(), &path, "--json"]);
    assert_eq!(d.code, EXIT_OK, "{}", d.err);
    assert_eq!(d.lines()[0]["empty"], true, "{}", d.out);
}

#[test]
fn dry_run_prints_the_same_diff_and_touches_nothing() {
    let dir = workspace("dryrun");
    let path = graph(dir.path(), false);
    let before = std::fs::read_to_string(&path).unwrap();
    let r = cli(&[
        "patch",
        &path,
        "--remove-node",
        "b_*",
        "--set",
        "a.leafSize=[0.05,0.05,0.05]",
        "--dry-run",
        "--json",
    ]);
    assert_eq!(r.code, EXIT_OK, "{}", r.err);
    assert_eq!(r.result()["wrote"], Value::Null);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), before, "不该写盘");

    // 不带 --json 时 stdout 与 lyflow diff 是同一套人读的行
    let human = cli(&[
        "patch",
        &path,
        "--remove-node",
        "b_*",
        "--set",
        "a.leafSize=[0.05,0.05,0.05]",
        "--dry-run",
    ]);
    assert_eq!(human.code, EXIT_OK, "{}", human.err);
    assert!(human.out.contains("- 节点 \"b_alt\""), "{}", human.out);
    assert!(human.out.contains("leafSize"), "{}", human.out);

    // 真写一次，再对原图与写出来的图跑 diff，输出应当一模一样
    let out_path = dir.path().join("patched.lyflow.json");
    let wrote = cli(&[
        "patch",
        &path,
        "--remove-node",
        "b_*",
        "--set",
        "a.leafSize=[0.05,0.05,0.05]",
        "-o",
        out_path.to_str().unwrap(),
    ]);
    assert_eq!(wrote.code, EXIT_OK, "{}", wrote.err);
    let d = cli(&["diff", &path, out_path.to_str().unwrap()]);
    assert_eq!(d.out, human.out);
    assert_eq!(
        std::fs::read_to_string(&path).unwrap(),
        before,
        "-o 时不动原图"
    );
}

#[test]
fn writing_goes_through_a_temp_file_and_leaves_none_behind() {
    let dir = workspace("atomic");
    let dest = dir.path().join("out.lyflow.json");
    std::fs::write(&dest, "老内容").unwrap();
    write_atomic(&dest, "新内容\n").unwrap();
    assert_eq!(std::fs::read_to_string(&dest).unwrap(), "新内容\n");
    let left: Vec<String> = std::fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(left, vec!["out.lyflow.json".to_string()], "{left:?}");

    // 同一进程里并发写同一个目标：各用各的临时文件，都成功，结果是其中一份完整内容
    let texts: Vec<String> = (0..8).map(|i| format!("{i}\n").repeat(4096)).collect();
    std::thread::scope(|s| {
        for text in &texts {
            let dest = &dest;
            s.spawn(move || write_atomic(dest, text).unwrap());
        }
    });
    assert!(texts.contains(&std::fs::read_to_string(&dest).unwrap()));
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);

    // 目标目录还不存在时也要能写（-o 指到新目录下）
    let nested = dir.path().join("sub").join("deep.lyflow.json");
    write_atomic(&nested, "x").unwrap();
    assert_eq!(std::fs::read_to_string(&nested).unwrap(), "x");

    // 换不上去（目标是个目录）：报出目标路径，临时文件也不留
    let taken = dir.path().join("sub");
    let err = write_atomic(&taken, "x").unwrap_err();
    assert!(
        err.contains(&format!("写入 {} 失败", taken.display())),
        "{err}"
    );
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);

    // 替换后权限与原文件一致，比 umask 严或宽都一样；经符号链接保存时取它指向的文件的权限
    #[cfg(unix)]
    {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        let link = dir.path().join("link.lyflow.json");
        for want in [0o600, 0o666] {
            std::fs::set_permissions(&dest, PermissionsExt::from_mode(want)).unwrap();
            symlink(&dest, &link).unwrap();
            for path in [&link, &dest] {
                write_atomic(path, "x").unwrap();
                assert_eq!(mode(path), want, "{}", path.display());
            }
            std::fs::remove_file(&link).unwrap();
        }
    }
}

/// 不成立的 patch 一张表：说清哪里不对、退出码 1、原图一个字节不动。两层校验各拦一次：
/// 形状（自环、单连接）在 Rust 这一层，参数范围在 core 那一层。
/// 顺序是定死的 remove → add → rewire → set，所以 rewire 引用一个刚被删掉的节点就是错，不是「后面再补上」。
#[test]
fn a_rejected_patch_says_why_and_writes_nothing() {
    let dir = workspace("rejected");
    let path = graph(dir.path(), false);
    let with_outputs_dir = dir.path().join("outputs");
    std::fs::create_dir_all(&with_outputs_dir).unwrap();
    let with_outputs = graph(&with_outputs_dir, true);
    let cases: &[(&str, &[&str], &[&str], &str)] = &[
        (
            &path,
            &["--add-node", r#"{"id":"g","op":"gen.synthetic"}"#],
            &["已经有这个 id"],
            "",
        ),
        (
            &path,
            &[
                "--add-node",
                r#"{"id":"g3","op":"gen.synthetic","parms":{"seed":1}}"#,
            ],
            &["不认识的字段 parms"],
            "",
        ),
        (
            &path,
            &["--rewire", "ghost:cloud=a:cloud"],
            &["图里没有节点 ghost"],
            "",
        ),
        (&path, &["--rewire", "g:cloud"], &[], ""),
        (
            &path,
            &["--remove-node", "b_alt", "--rewire", "g:cloud=b_alt:cloud"],
            &["图里没有节点 b_alt"],
            "",
        ),
        (
            &with_outputs,
            &["--remove-node", "sink"],
            &["图级输出", "cloud -> sink:cloud"],
            "",
        ),
        (
            &path,
            &["--rewire", "g:cloud=a:cloud"],
            &["自环", "rewire 之后"],
            "",
        ),
        (
            &path,
            &["--set", "a.leafSize=[0,0.01,0.01]"],
            &["没有写任何文件"],
            "bad_param",
        ),
        // sink 的输入已经接着 a：--connect 不替人顶掉，由「单连接」拦住（要换源用 --rewire）
        (
            &path,
            &["--connect", "g:cloud=sink:cloud"],
            &["connect 之后"],
            "",
        ),
    ];
    for (file, actions, want_err, want_out) in cases {
        let before = std::fs::read_to_string(file).unwrap();
        let args: Vec<&str> = ["patch", *file]
            .into_iter()
            .chain(actions.iter().copied())
            .chain(["--json"])
            .collect();
        let r = cli(&args);
        assert_eq!(r.code, EXIT_INVALID, "{actions:?}: {} / {}", r.out, r.err);
        for want in *want_err {
            assert!(
                r.err.contains(want),
                "{actions:?} 的 stderr 缺「{want}」：{}",
                r.err
            );
        }
        assert!(r.out.contains(want_out), "{actions:?}: {}", r.out);
        assert_eq!(
            std::fs::read_to_string(file).unwrap(),
            before,
            "{actions:?} 不该写盘"
        );
    }
}

/// `--add-node` 单独用只对源算子成立（ADR-0023）；配上 `--connect`，一条命令就能挂上一个要输入的节点。
/// 同一条 `--connect` 再跑一遍是 no-op（same_edge），文件一个字节不动。
#[test]
fn connect_wires_a_node_added_in_the_same_patch_and_is_idempotent() {
    let dir = workspace("connect");
    let path = graph(dir.path(), false);
    let first = cli(&[
        "patch",
        &path,
        "--add-node",
        r#"{"id":"v2","op":"filter.voxel_grid","params":{"leafSize":[0.05,0.05,0.05]}}"#,
        "--connect",
        "g:cloud=v2:cloud",
        "--json",
    ]);
    assert_eq!(first.code, EXIT_OK, "{}", first.err);
    assert_eq!(
        ids(&first.result()["applied"]["connected"]),
        vec!["g:cloud=v2:cloud"]
    );
    let doc = read(&path);
    let wired = doc["edges"].as_array().unwrap().iter().any(|e| {
        e["from"] == json!({"node": "g", "port": "cloud"})
            && e["to"] == json!({"node": "v2", "port": "cloud"})
    });
    assert!(wired, "{}", doc["edges"]);
    let after_first = std::fs::read_to_string(&path).unwrap();

    let again = cli(&["patch", &path, "--connect", "g:cloud=v2:cloud", "--json"]);
    assert_eq!(again.code, EXIT_OK, "{}", again.err);
    let res = again.result();
    assert_eq!(res["noops"][0]["reason"], "same_edge", "{}", again.out);
    assert_eq!(res["wrote"], Value::Null, "全 no-op 的原地覆写不该落盘");
    assert_eq!(std::fs::read_to_string(&path).unwrap(), after_first);
}

/// 同时改同一张图：排队依次读图、改、写回，每一处改动都留在文件里。
#[test]
fn patches_racing_on_one_file_all_land() {
    let dir = workspace("race");
    let path = graph(dir.path(), false);
    let ids: Vec<String> = (0..8).map(|i| format!("extra{i}")).collect();
    let start = Barrier::new(ids.len());
    let before = std::fs::read(&path).unwrap();
    // 替别的进程占着图旁边的锁：位置只由图决定，各进程的临时目录不同也排得上队
    let held = File::create(dir.path().join(".g.lyflow.json.patch.lock")).unwrap();
    held.lock().unwrap();
    std::thread::scope(|s| {
        for id in &ids {
            let (path, start) = (&path, &start);
            s.spawn(move || {
                let node = json!({ "id": id, "op": "gen.synthetic" }).to_string();
                start.wait();
                let r = cli(&["patch", path, "--add-node", &node, "--json"]);
                assert_eq!(r.code, EXIT_OK, "{}", r.err);
            });
        }
        std::thread::sleep(Duration::from_millis(500));
        let waiting = std::fs::read(&path).unwrap() == before;
        drop(held);
        assert!(waiting, "锁还被占着就写了图");
    });
    let doc = read(&path);
    let kept: HashSet<&str> = doc["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n["id"].as_str().unwrap())
        .collect();
    let lost: Vec<&String> = ids
        .iter()
        .filter(|id| !kept.contains(id.as_str()))
        .collect();
    assert!(lost.is_empty(), "报了成功却不在文件里：{lost:?}");
}

/// 夹在读图与写回之间的一步：替别的程序把第二条的内容存进第一条的文件。
fn saved_by_someone_else(
    _: &mut GraphDoc,
    specs: &[String],
    _: &mut Applied,
) -> Result<(), String> {
    std::fs::write(&specs[0], &specs[1]).map_err(|e| e.to_string())
}

/// 编辑器等不排队的程序在读图与写回之间存了要写的文件：不覆盖它，报错要求重新读图。
/// 原地覆写、`-o` 指回原图、`-o` 指到别的文件（原来有没有都算）都一样。
#[test]
fn a_file_saved_by_someone_else_meanwhile_is_not_overwritten() {
    let dir = workspace("meanwhile");
    let path = graph(dir.path(), false);
    let original = std::fs::read_to_string(&path).unwrap();
    let theirs = original.replace("\"seed\": 11", "\"seed\": 12");
    assert_ne!(theirs, original);
    let beside = |name: &str| dir.path().join(name).to_string_lossy().into_owned();
    let other = beside("other.lyflow.json");
    std::fs::write(&other, &original).unwrap();
    let core = crate::core_ffi::core().unwrap();
    let set = ["a.leafSize=[0.05,0.05,0.05]".to_string()];
    for out in [
        None,
        Some(path.clone()),
        Some(other),
        Some(beside("new.lyflow.json")),
    ] {
        std::fs::write(&path, &original).unwrap();
        let dest = out.clone().unwrap_or_else(|| path.clone());
        let parsed = Parsed {
            positional: vec![path.clone()],
            values: out
                .map(|o| ("output".into(), vec![o]))
                .into_iter()
                .collect(),
            flags: HashSet::new(),
        };
        let saved = [dest.clone(), theirs.clone()];
        let actions: [Action; 2] = [
            ("set", apply_sets, &set),
            ("", saved_by_someone_else, &saved),
        ];
        let (why, code) = edit(
            &core,
            &parsed,
            &path,
            &actions,
            &mut Applied::default(),
            &mut Vec::new(),
        )
        .expect_err(&dest);
        assert!(code == EXIT_FAILED && why.contains("重新读图"), "{why}");
        assert_eq!(std::fs::read_to_string(&dest).unwrap(), theirs, "{why}");
    }
    let half_written = std::fs::read_dir(dir.path())
        .unwrap()
        .filter(|e| e.as_ref().unwrap().path().extension() == Some("tmp".as_ref()))
        .count();
    assert_eq!(half_written, 0);
}

/// 第一次被写时，等另一次 patch 改完同一张图；等不到就记 None。
struct Unread {
    path: Option<String>,
    others: Arc<Mutex<Vec<Option<i32>>>>,
}

impl Write for Unread {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if let Some(path) = self.path.take() {
            let (done, code) = mpsc::channel();
            std::thread::spawn(move || {
                let other = cli(&["patch", &path, "--set", "g.pointCount=600"]);
                let _ = done.send(other.code);
            });
            let code = code.recv_timeout(Duration::from_secs(20)).ok();
            self.others.lock().unwrap().push(code);
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// 输出没人读（管道堵住）时不占着图：往 stdout、stderr 写第一个字时，另一次 patch 已经能改同一张图。
#[test]
fn nothing_is_printed_while_the_graph_is_still_held() {
    let dir = workspace("unread");
    let path = graph(dir.path(), false);
    let cases: [(&[&str], i32); 3] = [
        (
            &["--remove-node", "nobody_*", "--set", "g.seed=12"],
            EXIT_OK,
        ),
        (&["--set", "a.leafSize=[-1,-1,-1]"], EXIT_INVALID),
        (&["--set", "nobody.seed=1", "--json"], EXIT_INVALID),
    ];
    for (actions, want) in cases {
        let others = Arc::new(Mutex::new(Vec::new()));
        let unread = || {
            sink_of(Unread {
                path: Some(path.clone()),
                others: Arc::clone(&others),
            })
        };
        let args: Vec<String> = ["patch", &path]
            .iter()
            .chain(actions)
            .map(ToString::to_string)
            .collect();
        assert_eq!(run_cli(&args, &unread(), &unread()), want, "{actions:?}");
        let others = others.lock().unwrap();
        assert!(!others.is_empty(), "{actions:?}");
        assert!(
            others.iter().all(|code| *code == Some(EXIT_OK)),
            "{actions:?}：另一次 patch 等不到这张图 {others:?}"
        );
    }
}
