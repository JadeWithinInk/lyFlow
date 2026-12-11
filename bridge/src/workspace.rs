//! 工作区根下的路径解析。Tauri 宿主（`HostConfig.workspace_root`）与 `lyflow mcp --root` 用同一条规则：
//! 绝对路径原样放行，相对路径 join 到根上并消掉 `..`，结果不在根下就拒绝。

use std::path::{Component, Path, PathBuf};

/// 纯文本地消掉 `.` 与 `..`，不碰文件系统。
///
/// 不用 `canonicalize()`：它要求路径存在（save_graph 写的是还不存在的文件），
/// 而且在 Windows 上会带出 `\\?\` 扩展长度前缀，`starts_with` 立刻就对不上了。
fn lexically_normal(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::CurDir => {}
            // 弹不动（已经到根，或者开头就是一串 `..`）时保留它，
            // 这样下面的 starts_with 一定判它逃逸，而不是悄悄吃掉。
            Component::ParentDir => {
                if !out.pop() {
                    out.push("..");
                }
            }
            c => out.push(c.as_os_str()),
        }
    }
    out
}

pub(crate) fn resolve_in(root: &Path, s: &str) -> Result<PathBuf, String> {
    let raw = PathBuf::from(s);
    if raw.is_absolute() {
        return Ok(raw);
    }
    let root = lexically_normal(root);
    // 注意 `root.join("D:x")`：带盘符前缀的「相对」路径会把 root 整个换掉，
    // 于是它自然落到下面这条 starts_with 上被拒 —— 不用单独判一次盘符。
    let joined = lexically_normal(&root.join(&raw));
    if !joined.starts_with(&root) {
        return Err(format!("路径逃出了工作区: {s}"));
    }
    Ok(joined)
}
