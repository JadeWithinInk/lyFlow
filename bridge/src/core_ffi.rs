//! 进程级的 core：DLL 路径解析、单例、热重载（ADR-0004 / ADR-0009）。
//!
//! C ABI 边界本身在 `lyflow-client` crate 里 —— 它是 `lyflow/client.hpp` 的 Rust 对应物
//! （docs/embedding.md）：不含路径解析、不含全局状态、没有 build.rs，宿主自己给 DLL 路径。
//! 这里把它整个 re-export 出去，桥接层其余模块写 `core_ffi::Core` / `core_ffi::RunSpec`
//! 照旧，不用关心它住在哪个 crate。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, OnceLock, RwLock};

pub use lyflow_client::*;

const DLL_NAME: &str = if cfg!(windows) {
    "lyflow_core.dll"
} else {
    "liblyflow_core.so"
};

/// exe 同目录。不搜 PATH（会加载到无关的同名 DLL），也不看工作目录
/// （双击启动时那不是安装目录）。
fn exe_dir() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("."))
}

/// 进程实际加载的 core DLL。
pub(crate) fn dll_file() -> PathBuf {
    exe_dir().join(DLL_NAME)
}

/// 调试构建可监视独立引擎仓的输出 DLL。
pub fn watch_source() -> Option<PathBuf> {
    if !cfg!(debug_assertions) {
        return None;
    }
    std::env::var_os("LYFLOW_WATCH_DLL")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute() && path.is_file())
}

/// 带 pid：`deps/` 是所有 cargo 测试进程共用的，重名会撞上另一个进程还映射着的
/// 那一份，copy 直接 os error 32（sharing violation）。
fn generation_path(n: u32) -> PathBuf {
    let stem = DLL_NAME.trim_end_matches(".dll").trim_end_matches(".so");
    let ext = if cfg!(windows) { "dll" } else { "so" };
    exe_dir().join(format!("{stem}.gen{n}.p{}.{ext}", std::process::id()))
}

/// 上一代的 gen DLL 还被自己锁着，删不掉是常态 —— 所以清理放在下次启动。
pub fn cleanup_old_generations() -> usize {
    cleanup_generations_in(&exe_dir())
}

/// 还被哪个进程映射着的那些删不掉，`remove_file` 会失败，跳过就是了。
fn cleanup_generations_in(dir: &Path) -> usize {
    let stem = DLL_NAME.trim_end_matches(".dll").trim_end_matches(".so");
    let prefix = format!("{stem}.gen");
    let mut removed = 0;
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with(&prefix) && std::fs::remove_file(entry.path()).is_ok() {
            removed += 1;
        }
    }
    removed
}

struct Slot {
    current: RwLock<Result<Arc<Core>, String>>,
    generation: AtomicU32,
}

fn slot() -> &'static Slot {
    static SLOT: OnceLock<Slot> = OnceLock::new();
    SLOT.get_or_init(|| Slot {
        current: RwLock::new(
            Core::load_from(&dll_file())
                .map(Arc::new)
                .map_err(|e| e.to_string()),
        ),
        generation: AtomicU32::new(0),
    })
}

/// 进程内当前那一份 core。热重载只是换掉这个 Arc（ADR-0004 / ADR-0009）。
pub fn core() -> Result<Arc<Core>, String> {
    slot()
        .current
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

/// 当前是第几代。manifest 缓存靠它判断要不要重读。
pub fn generation() -> u32 {
    slot().generation.load(Ordering::Acquire)
}

/// 换一代 core：复制成 `lyflow_core.gen<N>.dll` 再加载（Windows 会锁住原文件）。
/// 自检不过就保留旧代返回 Err —— 半坏的一代比旧的一代难查得多。
pub fn reload_from(source: &Path) -> Result<u32, String> {
    // 名字带 pid 之后每个进程留下自己的一份，不顺手扫 deps/ 会越攒越多
    cleanup_generations_in(&exe_dir());
    let next = generation().wrapping_add(1);
    let staged = generation_path(next);
    std::fs::copy(source, &staged)
        .map_err(|e| format!("复制 {} → {} 失败: {e}", source.display(), staged.display()))?;

    let candidate = Core::load_from(&staged).map_err(|e| e.to_string())?;
    candidate.self_check().map_err(|e| e.to_string())?;

    let mut guard = slot().current.write().unwrap_or_else(|e| e.into_inner());
    // 旧的 Arc<Core> 在这一行被丢掉。调用方必须已经放掉所有 RunHandle，
    // 否则旧 DLL 只是引用计数没归零，不会真的卸载。
    *guard = Ok(Arc::new(candidate));
    slot().generation.store(next, Ordering::Release);
    Ok(next)
}

/// 解析 core 返回的 JSON 文本。core 的 JSON 是手写 writer 产出的，在边界上解析一次，
/// 坏了就在这里报出是哪一份，而不是让调用方拿到半截 JSON 去猜。
pub(crate) fn parse_core_json<T: serde::de::DeserializeOwned>(
    raw: &str,
    what: &str,
) -> Result<T, String> {
    serde_json::from_str(raw).map_err(|e| format!("core 返回的{what}不是合法 JSON: {e}"))
}

/// manifest 里的算子个数。
pub(crate) fn operator_count(manifest: &serde_json::Value) -> usize {
    manifest["operators"].as_array().map_or(0, Vec::len)
}

// 下面两个是给不需要拿 Arc 的调用点用的便捷包装。

pub fn version() -> String {
    core().map(|c| c.version()).unwrap_or_default()
}

pub fn manifest_json() -> Result<String, String> {
    core()?.manifest_json().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_is_valid_json_with_expected_shape() {
        let raw = manifest_json().expect("读不到 manifest");
        let v: serde_json::Value = serde_json::from_str(&raw).expect("manifest 不是合法 JSON");

        assert_eq!(v["schemaVersion"], 1);
        let ops = v["operators"].as_array().expect("operators 不是数组");
        assert!(
            ops.len() >= 15,
            "标准包至少有 15 个算子，实际 {}",
            ops.len()
        );

        // 每个算子引用的端口类型都必须在类型表里 —— C++ 侧 validate() 已经查过，
        // 这里再查一遍是为了确认「查过的那份」和「导出的那份」是同一份。
        let types: Vec<&str> = v["types"]
            .as_array()
            .expect("types 不是数组")
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        // Bundle<kind>：kind 必须在 bundles 段里声明，字段类型必须在类型表里
        let bundles: Vec<&str> = v["bundles"]
            .as_array()
            .map(|a| a.iter().map(|b| b["kind"].as_str().unwrap()).collect())
            .unwrap_or_default();
        for b in v["bundles"].as_array().into_iter().flatten() {
            for f in b["fields"].as_array().unwrap() {
                let ty = f["type"].as_str().unwrap();
                assert!(
                    types.contains(&ty),
                    "bundle {} 的字段类型 {ty} 不在类型表里",
                    b["kind"]
                );
            }
        }
        for op in ops {
            for side in ["inputs", "outputs"] {
                for port in op[side].as_array().unwrap() {
                    let ty = port["type"].as_str().unwrap();
                    let known = match ty.strip_prefix("Bundle<").and_then(|t| t.strip_suffix('>')) {
                        Some(kind) => bundles.contains(&kind),
                        None => types.contains(&ty),
                    };
                    assert!(known, "{} 的端口类型 {ty} 不在类型表里", op["id"]);
                }
            }
        }
        // D10：PointCloudXYZI 已经删除，Plane 已经加入
        assert!(!types.contains(&"PointCloudXYZI"));
        assert!(types.contains(&"Plane"));
        // 2D 量测域的六种通用载荷（ADR-0013）。算子包的端口全指着它们，
        // 少一个的表现是「包里的算子注册不上」，而报错离现场很远。
        for ty in [
            "Box2D",
            "Line2D",
            "Circle2D",
            "Point2D",
            "Measurement",
            "Record",
            "Tensor",
            // 第二个数据域（docs/image-plan.md）
            "Image",
        ] {
            assert!(types.contains(&ty), "类型表里少了 {ty}");
        }
        // 每个类型都得有颜色：前端给端口和连线着色时没有兜底
        for t in v["types"].as_array().unwrap() {
            let color = t["color"].as_str().unwrap_or("");
            assert!(
                color.starts_with('#') && color.len() == 7,
                "{} 的颜色不合法: {color:?}",
                t["name"]
            );
        }
        // /utf-8 编译开关掉了的话，中文 doc 会变成乱码 —— 而且只在前端才看得出来。挡在 Rust 层
        assert!(
            raw.contains("降采样"),
            "manifest 里找不到预期的中文，多半是 MSVC 少了 /utf-8"
        );
    }

    #[test]
    fn generation_dll_names_are_distinct_and_cleanup_is_safe() {
        assert_ne!(generation_path(1), generation_path(2));
        let name = generation_path(7)
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        assert!(name.contains("gen7"), "{name}");
        // 同一个 deps/ 下可能有别的测试进程在换代，名字必须带 pid 才不会撞上
        assert!(name.contains(&format!("p{}", std::process::id())), "{name}");

        // 扫的是本测试自己的空目录：cleanup 是进程外可见的动作，
        // 对着共用的 deps/ 扫会删掉并行跑着的另一个测试刚落地的那一代。
        let dir = tempfile::Builder::new()
            .prefix("lyflow-gen-cleanup-")
            .tempdir()
            .unwrap();
        assert_eq!(cleanup_generations_in(dir.path()), 0);
        std::fs::write(
            dir.path().join(generation_path(9).file_name().unwrap()),
            b"x",
        )
        .unwrap();
        assert_eq!(cleanup_generations_in(dir.path()), 1);
    }

    #[test]
    fn validate_reports_all_diagnostics_not_just_the_first() {
        let core = core().unwrap();
        let doc = serde_json::json!({
            "schemaVersion": 1, "id": "t",
            "nodes": [
                {"id": "a", "op": "flow.select", "params": {"path": 42}},
                {"id": "b", "op": "no.such.op"}
            ],
            "edges": []
        });
        let raw = core.validate(&doc.to_string(), "").unwrap();
        let diags: Vec<serde_json::Value> = serde_json::from_str(&raw).unwrap();
        assert!(diags.len() >= 2, "校验要一次返回全部诊断: {raw}");
        assert!(diags.iter().any(|d| d["code"] == "bad_param"));
        assert!(diags.iter().any(|d| d["code"] == "unknown_op"));
    }
}
