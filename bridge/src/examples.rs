//! 编辑器的「示例」面板：读随包附带的示例清单（SDK 的 examples/gallery.json），
//! 打开时把图和它读的数据一起复制到用户目录，图里的相对路径照常可用，改了也能直接存。

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// 随包附带的示例目录：exe 同目录的 `flow-examples/`（build.rs 按清单暂存）。
pub(crate) fn bundled_dir() -> PathBuf {
    crate::core_ffi::dll_file().with_file_name("flow-examples")
}

#[derive(Deserialize)]
struct Gallery {
    examples: Vec<Entry>,
}

#[derive(Deserialize)]
struct Entry {
    id: String,
    title: String,
    description: String,
    graph: String,
    files: Vec<String>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExampleInfo {
    pub id: String,
    pub title: String,
    pub description: String,
    /// 副本里图文件的路径；`copied` 为 false 时还不存在。
    pub path: String,
    pub copied: bool,
}

/// 没有清单（外部宿主、旧版 SDK）就是没有示例。
fn read_gallery(source: &Path) -> Result<Vec<Entry>, String> {
    let file = source.join("gallery.json");
    let text = match std::fs::read_to_string(&file) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("读取 {} 失败: {e}", file.display())),
    };
    let gallery: Gallery = serde_json::from_str(&text)
        .map_err(|e| format!("示例清单 {} 格式不对: {e}", file.display()))?;
    for entry in &gallery.examples {
        for name in [&entry.id, &entry.graph].into_iter().chain(&entry.files) {
            let path = Path::new(name);
            if path.file_name() != Some(path.as_os_str()) {
                return Err(format!(
                    "示例清单 {} 里的 {name} 不是单纯的文件名",
                    file.display()
                ));
            }
        }
    }
    Ok(gallery.examples)
}

pub fn list(source: &Path, target: &Path) -> Result<Vec<ExampleInfo>, String> {
    Ok(read_gallery(source)?
        .into_iter()
        .map(|entry| {
            let path = target.join(&entry.id).join(&entry.graph);
            ExampleInfo {
                copied: path.is_file(),
                path: path.to_string_lossy().into_owned(),
                id: entry.id,
                title: entry.title,
                description: entry.description,
            }
        })
        .collect())
}

/// 返回副本里图文件的路径。已有副本时原样留着（保留用户的改动），`reset` 时覆盖成附带的原件。
/// 图文件最后复制：中途失败时不会留下一份看起来完整的副本。
pub fn copy(source: &Path, target: &Path, id: &str, reset: bool) -> Result<String, String> {
    let entry = read_gallery(source)?
        .into_iter()
        .find(|entry| entry.id == id)
        .ok_or_else(|| format!("没有叫 {id} 的示例"))?;
    let dir = target.join(&entry.id);
    let graph = dir.join(&entry.graph);
    if reset || !graph.is_file() {
        std::fs::create_dir_all(&dir).map_err(|e| format!("创建 {} 失败: {e}", dir.display()))?;
        for name in entry.files.iter().chain([&entry.graph]) {
            std::fs::copy(source.join(name), dir.join(name))
                .map_err(|e| format!("复制示例文件 {name} 失败: {e}"))?;
        }
    }
    Ok(graph.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> tempfile::TempDir {
        let root = tempfile::Builder::new()
            .prefix("lyflow-examples")
            .tempdir()
            .unwrap();
        let source = root.path().join("source");
        std::fs::create_dir_all(&source).unwrap();
        std::fs::write(
            source.join("gallery.json"),
            r#"{"examples":[{"id":"plate","title":"平面度","description":"平板","graph":"plate.lyflow.json","files":["plate.pcd"]}]}"#,
        )
        .unwrap();
        std::fs::write(source.join("plate.lyflow.json"), "原图").unwrap();
        std::fs::write(source.join("plate.pcd"), "点云").unwrap();
        root
    }

    #[test]
    fn copies_once_keeps_edits_and_resets_on_request() {
        let root = fixture();
        let (source, target) = (root.path().join("source"), root.path().join("copies"));
        let graph = target.join("plate").join("plate.lyflow.json");
        assert!(!list(&source, &target).unwrap()[0].copied);

        let opened = copy(&source, &target, "plate", false).unwrap();
        assert_eq!(opened, graph.to_string_lossy());
        assert_eq!(
            std::fs::read_to_string(target.join("plate").join("plate.pcd")).unwrap(),
            "点云"
        );
        assert_eq!(
            list(&source, &target).unwrap(),
            vec![ExampleInfo {
                id: "plate".into(),
                title: "平面度".into(),
                description: "平板".into(),
                path: opened.clone(),
                copied: true,
            }]
        );

        std::fs::write(&graph, "改过").unwrap();
        copy(&source, &target, "plate", false).unwrap();
        assert_eq!(std::fs::read_to_string(&graph).unwrap(), "改过");
        copy(&source, &target, "plate", true).unwrap();
        assert_eq!(std::fs::read_to_string(&graph).unwrap(), "原图");

        assert!(copy(&source, &target, "missing", false).is_err());
    }

    #[test]
    fn missing_gallery_is_empty_and_paths_must_be_plain_names() {
        let root = fixture();
        assert!(
            list(&root.path().join("none"), root.path())
                .unwrap()
                .is_empty()
        );
        let source = root.path().join("source");
        std::fs::write(
            source.join("gallery.json"),
            r#"{"examples":[{"id":"x","title":"","description":"","graph":"../x.lyflow.json","files":[]}]}"#,
        )
        .unwrap();
        let error = list(&source, root.path()).unwrap_err();
        assert!(error.contains("../x.lyflow.json"), "{error}");
    }
}
