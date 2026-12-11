use std::io::Write;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::session::is_id;
use super::summary::{Projection, project_value};

/// 完整结果落盘，工具只回传有界的摘要和引用；之后用 read_artifact 分页读。写下的文件不再改。
pub(crate) struct ArtifactStore {
    dir: PathBuf,
}

impl ArtifactStore {
    pub(crate) fn new(work_dir: &Path) -> Self {
        ArtifactStore {
            dir: work_dir.join("artifacts"),
        }
    }

    /// 存一份 JSON，返回引用 `{artifactId, path, kind, bytes, sha256}`。
    pub(crate) fn put(&self, value: &Value) -> Result<Value, String> {
        std::fs::create_dir_all(&self.dir)
            .map_err(|e| format!("建 artifact 目录 {} 失败：{e}", self.dir.display()))?;
        let id = crate::ulid::new();
        let file = self.dir.join(format!("{id}.json"));
        write_new(
            &file,
            &serde_json::to_vec(value).map_err(|e| e.to_string())?,
        )?;
        let identity = crate::cli::snapshot::identity(&file)?;
        let reference = json!({
            "artifactId": id,
            "path": file,
            "kind": "json",
            "bytes": identity["bytes"],
            "sha256": identity["sha256"],
        });
        write_new(
            &self.dir.join(format!("{id}.meta.json")),
            reference.to_string().as_bytes(),
        )?;
        Ok(reference)
    }

    /// 引用加上按 `projection` 裁过的值（`{value, arrays, truncated}`）。
    pub(crate) fn read(&self, id: &str, projection: &Projection) -> Result<Value, String> {
        if !is_id(id) {
            return Err(format!("不是有效的 artifactId：{id}"));
        }
        let meta = self.dir.join(format!("{id}.meta.json"));
        let text =
            std::fs::read_to_string(&meta).map_err(|e| format!("没有 artifact {id}：{e}"))?;
        let mut reference: Value =
            serde_json::from_str(&text).map_err(|e| format!("artifact {id} 的引用坏了：{e}"))?;
        let path = reference["path"].as_str().unwrap_or_default().to_string();
        let body = std::fs::read(&path).map_err(|e| format!("读取 {path} 失败：{e}"))?;
        let value: Value =
            serde_json::from_slice(&body).map_err(|e| format!("{path} 不是合法 JSON：{e}"))?;
        if let (Some(out), Value::Object(page)) =
            (reference.as_object_mut(), project_value(&value, projection))
        {
            out.extend(page);
        }
        Ok(reference)
    }
}

fn write_new(file: &Path, bytes: &[u8]) -> Result<(), String> {
    std::fs::File::create_new(file)
        .and_then(|mut f| f.write_all(bytes))
        .map_err(|e| format!("写入 {} 失败：{e}", file.display()))
}
