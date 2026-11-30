//! 库算子目录的用户设置（ADR-0010）。设置界面写、app 与 CLI 同读同一个文件 ——
//! 两边各算一份目录列表迟早漂开，就会出现「界面里能跑、CLI 里报缺算子」。
//!
//! 文件：`<app data>/library-dirs.json`，`{ "extraDirs": ["D:/libs", …] }`。
//! 完整列表的顺序：app data 下的 `library/`（「保存到库」写这里）→ 设置里加的 → 环境变量 `LYFLOW_LIBRARY_DIRS`
//! （分号分隔），去重（Windows 上不分大小写、不分斜杠方向）。

use std::path::{Path, PathBuf};

use serde_json::Value;

pub(crate) const FILE_NAME: &str = "library-dirs.json";
pub(crate) const ENV: &str = "LYFLOW_LIBRARY_DIRS";

/// 桌面壳在 `tauri.conf.json` 里的 identifier，也是 app data 下的目录名。
const APP_IDENTIFIER: &str = "com.lyflow.app";

/// 环境变量 `LYFLOW_APP_DATA_DIR`：整个换掉 app data 目录（库目录设置、`library/`、`snippets/`、Python 配置、
/// 最近文件、未存盘图的自动备份都在它下面）。给并行的验收与测试用，每次运行各用一个临时目录；
/// 不设或为空时用系统默认位置，桌面正式运行的路径不变。
pub(crate) const APP_DATA_ENV: &str = "LYFLOW_APP_DATA_DIR";

/// 环境变量指定的 app data 目录。桌面壳（取不到 AppHandle 的路径之外）与 CLI 都先看它。
pub(crate) fn app_data_override() -> Option<PathBuf> {
    resolve_app_data_dir(std::env::var_os(APP_DATA_ENV))
}

fn resolve_app_data_dir(configured: Option<std::ffi::OsString>) -> Option<PathBuf> {
    configured.filter(|v| !v.is_empty()).map(PathBuf::from)
}

/// 桌面壳的 app data 目录（Tauri `app_data_dir` 的规则：系统数据目录下的 identifier；设了 `LYFLOW_APP_DATA_DIR` 时用它）。
/// CLI 没有 AppHandle，按同一规则自己算，两边才读写同一份设置。系统数据目录取不到时为 None。
pub(crate) fn app_data_dir() -> Option<PathBuf> {
    app_data_override().or_else(system_app_data_dir)
}

fn system_app_data_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    let base = std::env::var_os("APPDATA").map(PathBuf::from);
    #[cfg(target_os = "macos")]
    let base =
        std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Library/Application Support"));
    #[cfg(all(unix, not(target_os = "macos")))]
    let base = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")));
    base.map(|b| b.join(APP_IDENTIFIER))
}

pub(crate) fn settings_file(app_data: &Path) -> PathBuf {
    app_data.join(FILE_NAME)
}

/// 设置里加的目录。文件不在、读不懂都当空：设置坏了不该让库算子全挂。
pub(crate) fn read_extra(app_data: &Path) -> Vec<String> {
    let Ok(text) = std::fs::read_to_string(settings_file(app_data)) else {
        return Vec::new();
    };
    let Ok(value) = serde_json::from_str::<Value>(&text) else {
        return Vec::new();
    };
    value["extraDirs"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .map(|v: Vec<String>| normalize(&v))
        .unwrap_or_default()
}

/// 写设置。先规整（去空白、去空串、去重），写临时文件再改名。返回写进去的那一份。
/// 只有设置界面写它（`set_library_dirs`，在 IPC 层，跟着 host 走 —— 只开 host 的外部宿主也编它）；
/// CLI 只读，不带 host 的构建不编。
#[cfg(any(feature = "host", test))]
pub(crate) fn write_extra(app_data: &Path, dirs: &[String]) -> Result<Vec<String>, String> {
    let dirs = normalize(dirs);
    std::fs::create_dir_all(app_data)
        .map_err(|e| format!("创建 {} 失败: {e}", app_data.display()))?;
    let file = settings_file(app_data);
    let tmp = file.with_extension("json.tmp");
    let mut text = serde_json::to_string_pretty(&serde_json::json!({ "extraDirs": dirs }))
        .map_err(|e| e.to_string())?;
    text.push('\n');
    std::fs::write(&tmp, text).map_err(|e| format!("写入 {} 失败: {e}", tmp.display()))?;
    std::fs::rename(&tmp, &file).map_err(|e| format!("写入 {} 失败: {e}", file.display()))?;
    Ok(dirs)
}

/// 环境变量里的目录（分号分隔）。
pub(crate) fn env_dirs() -> Vec<String> {
    std::env::var(ENV)
        .map(|v| {
            v.split(';')
                .map(str::trim)
                .filter(|d| !d.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// 比较用的键：Windows 路径不分大小写、不分斜杠方向，末尾斜杠不算。
fn key(dir: &str) -> String {
    let d = dir.trim().replace('\\', "/");
    let d = d.trim_end_matches('/');
    if cfg!(windows) {
        d.to_lowercase()
    } else {
        d.to_string()
    }
}

fn normalize(dirs: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for d in dirs {
        let d = d.trim();
        if d.is_empty() || out.iter().any(|o| key(o) == key(d)) {
            continue;
        }
        out.push(d.to_string());
    }
    out
}

/// 完整列表：默认目录在前，然后是设置、环境变量；后面与前面重复的去掉。
pub(crate) fn compose(default_dir: &str, extra: &[String], env: &[String]) -> Vec<String> {
    let mut all = vec![default_dir.to_string()];
    all.extend(extra.iter().cloned());
    all.extend(env.iter().cloned());
    normalize(&all)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_round_trip_and_merge_in_a_fixed_order_without_duplicates() {
        let tmp = tempfile::Builder::new()
            .prefix("lyflow-libset-")
            .tempdir()
            .unwrap();
        let dir = tmp.path().join("settings");
        assert!(read_extra(&dir).is_empty(), "文件不在当空");

        let written = write_extra(
            &dir,
            &[
                " D:/libs ".into(),
                "".into(),
                "d:\\LIBS\\".into(),
                "E:/more".into(),
            ],
        )
        .unwrap();
        let expect_dedupe = if cfg!(windows) {
            vec!["D:/libs", "E:/more"]
        } else {
            vec!["D:/libs", "d:\\LIBS\\", "E:/more"]
        };
        assert_eq!(
            written, expect_dedupe,
            "去空白、去空串、（Windows）不分大小写与斜杠去重"
        );
        assert_eq!(read_extra(&dir), written);

        let all = compose(
            "C:/app/library",
            &written,
            &["E:/more".into(), "F:/env".into()],
        );
        let mut want = vec!["C:/app/library".to_string()];
        want.extend(written.iter().cloned());
        want.push("F:/env".to_string());
        assert_eq!(all, want, "默认 → 设置 → 环境变量，环境变量里重复的去掉");

        std::fs::write(settings_file(&dir), "not json").unwrap();
        assert!(read_extra(&dir).is_empty(), "读不懂当空");
    }

    #[test]
    fn app_data_override_is_used_only_when_non_empty() {
        assert_eq!(
            resolve_app_data_dir(Some("D:/e2e-data".into())),
            Some(PathBuf::from("D:/e2e-data"))
        );
        assert_eq!(resolve_app_data_dir(Some("".into())), None, "空值当没设");
        assert_eq!(resolve_app_data_dir(None), None);
    }
}
