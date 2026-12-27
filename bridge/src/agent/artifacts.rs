use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::session::is_id;
use super::summary::{Projection, project_value, refuse_missing, select, select_all};

/// 引用文件（`<id>.meta.json`）的格式版本。版本不符的引用不读，要重新生成。
const SCHEMA_VERSION: u64 = 1;
/// jsonl 一页默认几行。
const DEFAULT_ROWS: usize = 20;

/// 读一页：json 的嵌套数组、jsonl 的行都按 offset / limit 分页（jsonl 的行整行给出），fields 选值路径。
#[derive(Default)]
pub(crate) struct Page {
    pub fields: Option<Vec<String>>,
    pub offset: Option<usize>,
    pub limit: Option<usize>,
}

/// 完整结果落盘，工具只回传有界的摘要和引用；之后用 read_artifact 分页读。写下的文件不再改。
#[derive(Clone)]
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
        self.create_dir()?;
        let id = crate::ulid::new();
        let file = self.dir.join(format!("{id}.json"));
        write_new(
            &file,
            &serde_json::to_vec(value).map_err(|e| e.to_string())?,
        )?;
        self.reference(&id, &file, "json")
    }

    /// 把一个 JSON Lines 文件复制进来再登记：原文件之后还会追加（续跑），引用指向的内容不变。
    pub(crate) fn put_jsonl(&self, source: &Path) -> Result<Value, String> {
        self.create_dir()?;
        let id = crate::ulid::new();
        let file = self.dir.join(format!("{id}.jsonl"));
        std::fs::copy(source, &file)
            .map_err(|e| format!("复制 {} 到 {} 失败：{e}", source.display(), file.display()))?;
        self.reference(&id, &file, "jsonl")
    }

    fn create_dir(&self) -> Result<(), String> {
        std::fs::create_dir_all(&self.dir)
            .map_err(|e| format!("建 artifact 目录 {} 失败：{e}", self.dir.display()))
    }

    fn reference(&self, id: &str, file: &Path, kind: &str) -> Result<Value, String> {
        let identity = crate::cli::snapshot::identity(file)?;
        let reference = json!({
            "artifactId": id,
            "path": file,
            "kind": kind,
            "bytes": identity["bytes"],
            "sha256": identity["sha256"],
        });
        let mut meta = json!({ "schemaVersion": SCHEMA_VERSION });
        if let (Some(meta), Value::Object(r)) = (meta.as_object_mut(), &reference) {
            meta.extend(r.clone());
        }
        write_new(
            &self.dir.join(format!("{id}.meta.json")),
            meta.to_string().as_bytes(),
        )?;
        Ok(reference)
    }

    /// 引用加上一页内容：json 是按 `page` 裁过的值（`{value, arrays, truncated}`），
    /// jsonl 是 `{rows, offset, total, truncated}`，每行再按 fields 投影。各行的键可以不同：
    /// 某一行没有的路径在那一行里省略，所有行都没有才报错。
    pub(crate) fn read(&self, id: &str, page: Page) -> Result<Value, String> {
        if !is_id(id) {
            return Err(format!("不是有效的 artifactId：{id}"));
        }
        let meta = self.dir.join(format!("{id}.meta.json"));
        let text =
            std::fs::read_to_string(&meta).map_err(|e| format!("没有 artifact {id}：{e}"))?;
        let mut reference: Value =
            serde_json::from_str(&text).map_err(|e| format!("artifact {id} 的引用坏了：{e}"))?;
        if reference["schemaVersion"] != SCHEMA_VERSION {
            return Err(format!(
                "artifact {id} 不是当前格式（schemaVersion {}，当前 {SCHEMA_VERSION}），需要重新生成",
                reference["schemaVersion"]
            ));
        }
        if let Some(r) = reference.as_object_mut() {
            r.remove("schemaVersion");
        }
        let path = reference["path"].as_str().unwrap_or_default().to_string();
        let body = if reference["kind"] == "jsonl" {
            read_rows(&path, page)?
        } else {
            let bytes = std::fs::read(&path).map_err(|e| format!("读取 {path} 失败：{e}"))?;
            let value: Value =
                serde_json::from_slice(&bytes).map_err(|e| format!("{path} 不是合法 JSON：{e}"))?;
            let default = Projection::default();
            let projection = Projection {
                offset: page.offset.unwrap_or(default.offset),
                limit: page.limit.unwrap_or(default.limit),
            };
            project_value(&select_all(&value, page.fields.as_deref())?, &projection)
        };
        if let (Some(out), Value::Object(body)) = (reference.as_object_mut(), body) {
            out.extend(body);
        }
        Ok(reference)
    }
}

fn read_rows(path: &str, page: Page) -> Result<Value, String> {
    let offset = page.offset.unwrap_or(0);
    let limit = page.limit.unwrap_or(DEFAULT_ROWS);
    let file = std::fs::File::open(path).map_err(|e| format!("读取 {path} 失败：{e}"))?;
    let fields = page.fields.as_deref();
    let mut unseen: Vec<&str> = fields.into_iter().flatten().map(String::as_str).collect();
    let mut rows = Vec::new();
    let mut total = 0usize;
    for line in std::io::BufReader::new(file).lines() {
        let line = line.map_err(|e| format!("读取 {path} 失败：{e}"))?;
        if line.trim().is_empty() {
            continue;
        }
        let on_page = total >= offset && rows.len() < limit;
        if on_page || !unseen.is_empty() {
            let row: Value = serde_json::from_str(&line)
                .map_err(|e| format!("{path} 第 {} 行不是合法 JSON：{e}", total + 1))?;
            let chosen = select(&row, fields);
            unseen.retain(|p| chosen.get(p).is_none());
            if on_page {
                rows.push(chosen);
            }
        }
        total += 1;
    }
    if total > 0 {
        refuse_missing(&unseen)?;
    }
    Ok(json!({
        "rows": rows, "offset": offset, "total": total,
        "truncated": offset + rows.len() < total,
    }))
}

/// 新建并写入，文件已经在就报错，不覆盖。
pub(crate) fn write_new(file: &Path, bytes: &[u8]) -> Result<(), String> {
    std::fs::File::create_new(file)
        .and_then(|mut f| f.write_all(bytes))
        .map_err(|e| format!("写入 {} 失败：{e}", file.display()))
}
