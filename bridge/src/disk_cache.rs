//! CLI 磁盘缓存按产品版本和源码修订隔离；未提交构建不启用跨进程复用。

use std::path::{Path, PathBuf};

use serde_json::json;

use crate::cli::{EXIT_FAILED, EXIT_OK, EXIT_USAGE, Parsed, Sink, fail, json_line, line};
use crate::core_ffi::{self, Core};

/// MCP 起的每个 CLI 进程都继承它 —— 在 MCP server 的环境里配一次，工具参数不用变。
pub(crate) const ENV: &str = "LYFLOW_CACHE_DIR";

const FORMAT: &str = "lfc1";

/// `--cache-dir` 优先，其次环境变量；空串等于没给。
pub(crate) fn dir_of(parsed: &Parsed) -> Option<String> {
    parsed
        .one("cache-dir")
        .map(str::to_string)
        .or_else(|| std::env::var(ENV).ok())
        .filter(|d| !d.trim().is_empty())
}

fn is_number(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())
}

fn is_version(text: &str, separator: char) -> bool {
    text.split(separator).count() == 3 && text.split(separator).all(is_number)
}

fn is_revision(text: &str) -> bool {
    text.len() == 40
        && text
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// 目录名是不是 `identity_for` 拼出来的，不限缓存格式号和引擎版本：旧格式、旧版本留下的也归缓存管。
fn is_identity(name: &str) -> bool {
    name.strip_prefix("lfc")
        .and_then(|rest| rest.split_once("-v"))
        .and_then(|(format, rest)| Some((format, rest.split_once("-source-")?)))
        .is_some_and(|(format, (version, revision))| {
            is_number(format) && is_version(version, '_') && is_revision(revision)
        })
}

fn identity_for(version: &str, revision: &str) -> Result<String, String> {
    if !lyflow_client::abi_compatible(version) || !is_version(version, '.') {
        return Err("缓存需要与客户端 ABI 兼容的完整引擎版本 X.Y.Z".into());
    }
    if !is_revision(revision) {
        return Err("跨进程缓存需要干净构建的明确源码修订；请先提交源码并重新构建".into());
    }
    let directory_version = version.replace('.', "_");
    Ok(format!("{FORMAT}-v{directory_version}-source-{revision}"))
}

pub(crate) fn build_identity(core: &Core) -> Result<String, String> {
    identity_for(&core.version(), &core.source_revision())
}

/// 给了目录就打开落盘缓存；没给什么都不做（默认关）。stderr 记一行实际用的目录。
pub(crate) fn enable(parsed: &Parsed, core: &Core, err: &Sink) -> Result<(), String> {
    let Some(dir) = dir_of(parsed) else {
        return Ok(());
    };
    let identity = build_identity(core)?;
    core.cache_set_dir(&dir, &identity)
        .map_err(|e| format!("--cache-dir: {e}"))?;
    line(
        err,
        &format!("落盘缓存：{}", Path::new(&dir).join(&identity).display()),
    );
    Ok(())
}

fn tally(dir: &Path) -> (u64, u64) {
    let mut files = 0u64;
    let mut bytes = 0u64;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        for entry in std::fs::read_dir(&d).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if path.extension().is_some_and(|e| e == "lfc") {
                files += 1;
                bytes += entry.metadata().map(|m| m.len()).unwrap_or(0);
            }
        }
    }
    (files, bytes)
}

/// 缓存根下各构建身份的目录。其余目录可能是用户的数据，不算缓存，只在 stderr 列出名字。
fn identity_dirs(root: &Path, err: &Sink) -> Result<Vec<(String, PathBuf)>, String> {
    let failed = |e: std::io::Error| format!("读取缓存目录 {} 失败: {e}", root.display());
    let entries = match std::fs::read_dir(root) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(failed(e)),
    };
    let mut dirs = Vec::new();
    let mut skipped = Vec::new();
    for entry in entries {
        let entry = entry.map_err(failed)?;
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if is_identity(&name) {
            dirs.push((name, path));
        } else {
            skipped.push(name);
        }
    }
    dirs.sort();
    skipped.sort();
    if !skipped.is_empty() {
        line(
            err,
            &format!(
                "跳过 {} 个不是结果缓存的目录：{}。确认不再需要的请自行删除",
                skipped.len(),
                skipped.join("、")
            ),
        );
    }
    Ok(dirs)
}

/// `lyflow cache info|clear --cache-dir <dir> [--stale]`。不做自动淘汰：占用靠 info 看、靠 clear 清。
pub(crate) fn cmd_cache(parsed: &Parsed, out: &Sink, err: &Sink) -> i32 {
    let action = parsed.positional.first().map(String::as_str);
    let Some(dir) = dir_of(parsed) else {
        line(
            err,
            "lyflow cache 要 --cache-dir <dir>（或环境变量 LYFLOW_CACHE_DIR）",
        );
        return EXIT_USAGE;
    };
    let current = match core_ffi::Core::load_from(&core_ffi::dll_file())
        .map_err(|e| e.to_string())
        .and_then(|core| build_identity(&core))
    {
        Ok(f) => f,
        Err(e) => {
            line(err, &e);
            return EXIT_FAILED;
        }
    };
    let root = PathBuf::from(&dir);
    match action {
        Some("info") => {
            let dirs = match identity_dirs(&root, err) {
                Ok(dirs) => dirs,
                Err(e) => return fail(err, &e, EXIT_FAILED),
            };
            let entries: Vec<_> = dirs
                .into_iter()
                .map(|(name, path)| {
                    let (files, bytes) = tally(&path);
                    json!({ "buildIdentity": name, "files": files, "bytes": bytes, "current": name == current })
                })
                .collect();
            json_line(
                out,
                &json!({ "kind": "cache_info", "dir": dir, "current": current, "entries": entries }),
            );
            EXIT_OK
        }
        Some("clear") => {
            let stale_only = parsed.has("stale");
            let dirs = match identity_dirs(&root, err) {
                Ok(dirs) => dirs,
                Err(e) => return fail(err, &e, EXIT_FAILED),
            };
            let mut removed = Vec::new();
            let mut code = EXIT_OK;
            for (name, path) in dirs {
                if stale_only && name == current {
                    continue;
                }
                match std::fs::remove_dir_all(&path) {
                    Ok(()) => removed.push(name),
                    Err(e) => {
                        code = fail(err, &format!("删不掉 {}: {e}", path.display()), EXIT_FAILED)
                    }
                }
            }
            json_line(
                out,
                &json!({ "kind": "cache_cleared", "dir": dir, "removed": removed }),
            );
            code
        }
        _ => {
            line(
                err,
                "用法：lyflow cache info|clear --cache-dir <dir> [--stale]",
            );
            EXIT_USAGE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_identity_needs_a_declared_revision_and_matching_version() {
        let revision = "0123456789abcdef0123456789abcdef01234567";
        let (series, patch) = lyflow_client::ABI_VERSION.rsplit_once('.').unwrap();
        let next_patch = format!("{series}.{}", patch.parse::<u64>().unwrap() + 1);
        for version in [next_patch.as_str(), lyflow_client::ABI_VERSION] {
            assert_eq!(
                identity_for(version, revision).unwrap(),
                format!("lfc1-v{}-source-{revision}", version.replace('.', "_")),
                "{version}"
            );
        }
        assert_ne!(
            identity_for(lyflow_client::ABI_VERSION, revision).unwrap(),
            identity_for(
                lyflow_client::ABI_VERSION,
                "1123456789abcdef0123456789abcdef01234567"
            )
            .unwrap()
        );
        for revision in ["", "dirty", "../outside", "a15-0123456789abcdef"] {
            assert!(
                identity_for(lyflow_client::ABI_VERSION, revision).is_err(),
                "{revision}"
            );
        }
        let wrong_version = format!("{}.mismatch", lyflow_client::ABI_VERSION);
        assert!(identity_for(&wrong_version, revision).is_err());
    }
}
