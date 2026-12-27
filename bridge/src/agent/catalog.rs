use std::num::NonZeroU32;

use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::{Value, json};

use super::Session;
use super::artifacts::Page;
use super::registry::{Call, Effect, Outcome, Tool, bad, ok, output};
use crate::core_ffi;

/// 进程内 core 当前那一份 OperatorManifestBundle。
pub(crate) fn manifest() -> Result<Value, String> {
    let raw = core_ffi::core()?
        .manifest_json()
        .map_err(|e| e.to_string())?;
    core_ffi::parse_core_json(&raw, " manifest ")
}

fn operators(manifest: &Value) -> &[Value] {
    manifest["operators"].as_array().map_or(&[], Vec::as_slice)
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

const MAX_SENTENCE: usize = 160;

/// doc 的第一句：到第一个句末标点、「. 」或换行为止，过长截断。
pub(crate) fn first_sentence(doc: &str) -> String {
    let doc = doc.trim();
    let chars: Vec<char> = doc.chars().collect();
    let end = (0..chars.len()).find(|&i| match chars[i] {
        '。' | '！' | '？' | '!' | '?' | '\n' => true,
        '.' => chars.get(i + 1).is_some_and(|c| c.is_whitespace()),
        _ => false,
    });
    let head: String = match end {
        Some(i) if i > 0 => chars[..i].iter().collect(),
        _ => doc.to_string(),
    };
    let head = head.trim();
    if head.chars().count() > MAX_SENTENCE {
        format!("{}…", head.chars().take(MAX_SENTENCE).collect::<String>())
    } else {
        head.to_string()
    }
}

fn distance(a: &[char], b: &[char]) -> usize {
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    let mut cur = vec![0; b.len() + 1];
    for (i, ca) in a.iter().enumerate() {
        cur[0] = i + 1;
        for (j, cb) in b.iter().enumerate() {
            let cost = usize::from(ca != cb);
            cur[j + 1] = (prev[j + 1] + 1).min(cur[j] + 1).min(prev[j] + cost);
        }
        std::mem::swap(&mut prev, &mut cur);
    }
    prev[b.len()]
}

/// 编辑距离最近的 `count` 个；互相包含的优先。
pub(crate) fn nearest<'a>(target: &str, candidates: &[&'a str], count: usize) -> Vec<&'a str> {
    let needle = target.to_lowercase();
    let needle_chars: Vec<char> = needle.chars().collect();
    let mut scored: Vec<(i64, &str)> = candidates
        .iter()
        .map(|&id| {
            let lower = id.to_lowercase();
            let contains = lower.contains(&needle) || needle.contains(&lower);
            let d = distance(&needle_chars, &lower.chars().collect::<Vec<_>>()) as i64;
            (d - if contains { 100 } else { 0 }, id)
        })
        .collect();
    scored.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(b.1)));
    scored.into_iter().take(count).map(|(_, id)| id).collect()
}

fn matches(query: &str, fields: &[&str]) -> bool {
    let needle = query.trim().to_lowercase();
    needle.is_empty() || fields.iter().any(|f| f.to_lowercase().contains(&needle))
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct NoInput {}

fn get_environment(session: &Session, _: NoInput, _: &Call) -> Outcome {
    let core = core_ffi::core()?;
    let core_info = crate::cli::core_info(&core)?;
    let manifest = manifest()?;
    let mut packs: Vec<&str> = Vec::new();
    for op in operators(&manifest) {
        let pack = op["pack"].as_str().unwrap_or("core");
        if !packs.contains(&pack) {
            packs.push(pack);
        }
    }
    Ok(ok(json!({
        "core": core_info,
        "typeCount": manifest["types"].as_array().map_or(0, Vec::len),
        "packs": packs,
        "root": session.root(),
        "workDir": session.work_dir(),
    })))
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct ListOperators {
    /// 只看这个算子包，例如 std-pointcloud
    pack: Option<String>,
    /// 分类前缀，例如 滤波
    category: Option<String>,
    /// 在 id / label / keywords / doc 上做子串匹配
    query: Option<String>,
}

fn list_operators(_: &Session, args: ListOperators, _: &Call) -> Outcome {
    let manifest = manifest()?;
    let all = operators(&manifest);
    let rows: Vec<Value> = all
        .iter()
        .filter(|op| args.pack.as_deref().is_none_or(|p| op["pack"] == p))
        .filter(|op| {
            args.category
                .as_deref()
                .is_none_or(|c| text(&op["category"]).starts_with(c))
        })
        .filter(|op| {
            args.query.as_deref().is_none_or(|q| {
                let mut fields = vec![text(&op["id"]), text(&op["label"]), text(&op["doc"])];
                fields.extend(op["keywords"].as_array().into_iter().flatten().map(text));
                matches(q, &fields)
            })
        })
        .map(|op| {
            let mut row = json!({
                "id": op["id"], "label": op["label"], "category": op["category"],
                "doc": first_sentence(text(&op["doc"])),
            });
            if op["pack"].is_string() {
                row["pack"] = op["pack"].clone();
            }
            row
        })
        .collect();
    Ok(ok(
        json!({ "count": rows.len(), "total": all.len(), "operators": rows }),
    ))
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct GetOperator {
    /// 算子 id，例如 filter.voxel_grid
    id: String,
}

fn get_operator(_: &Session, args: GetOperator, _: &Call) -> Outcome {
    let manifest = manifest()?;
    let all = operators(&manifest);
    let found = all
        .iter()
        .find(|o| o["id"] == args.id.as_str())
        .or_else(|| {
            all.iter().find(|o| {
                o["aliases"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|x| x == args.id.as_str()))
            })
        });
    Ok(match found {
        Some(op) => ok(op.clone()),
        None => {
            let ids: Vec<&str> = all.iter().map(|o| text(&o["id"])).collect();
            bad(
                &format!("没有算子 {}", args.id),
                json!({ "nearest": nearest(&args.id, &ids, 3) }),
            )
        }
    })
}

fn list_port_types(_: &Session, _: NoInput, _: &Call) -> Outcome {
    let manifest = manifest()?;
    let bundles = match &manifest["bundles"] {
        Value::Null => json!([]),
        b => b.clone(),
    };
    Ok(ok(
        json!({ "types": manifest["types"], "bundles": bundles }),
    ))
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct ReadArtifact {
    artifact_id: String,
    /// 只取这些值路径（点分，键名里的点照原样写，如 metrics.nodes.v.elementCount），路径不存在时报错；
    /// jsonl 作用在每一行上，某一行没有的路径在那一行里省略，所有行都没有才报错
    fields: Option<Vec<String>>,
    /// json：每个数组从第几个开始；jsonl：从第几行开始。默认 0
    offset: Option<u32>,
    /// json：每个数组给几个，默认 8；jsonl：给几行（整行给出，行内数组不裁），默认 20
    limit: Option<NonZeroU32>,
}

fn read_artifact(session: &Session, args: ReadArtifact, _: &Call) -> Outcome {
    let page = Page {
        fields: args.fields,
        offset: args.offset.map(|n| n as usize),
        limit: args.limit.map(|n| n.get() as usize),
    };
    Ok(ok(session.artifacts.read(&args.artifact_id, page)?))
}

pub(crate) fn artifact_ref() -> Value {
    json!({
        "type": "object",
        "properties": {
            "artifactId": { "type": "string" }, "path": { "type": "string" },
            "kind": { "enum": ["json", "jsonl"] }, "bytes": { "type": "number" }, "sha256": { "type": "string" },
        },
        "required": ["artifactId", "path", "kind", "bytes", "sha256"],
    })
}

pub(crate) fn tools() -> Vec<Tool> {
    vec![
        Tool::new(
            "get_environment",
            "检查执行环境",
            "进程内 core 的版本、ABI、构建身份、源码修订与 DLL 路径，算子与类型个数，加载的算子包、库算子目录，\
             以及工作区根与工作目录。",
            output(
                json!({
                    "core": { "type": "object" }, "typeCount": { "type": "number" },
                    "packs": { "type": "array", "items": { "type": "string" } },
                    "root": { "type": "string" }, "workDir": { "type": "string" },
                }),
                &["core", "typeCount", "packs", "root", "workDir"],
            ),
            Effect::ReadOnly,
            get_environment,
        ),
        Tool::new(
            "read_artifact",
            "分页读取完整结果",
            "用返回的 artifactId 读取完整结果。json 的嵌套数组按 offset/limit 分页；jsonl（如评估的逐行结果）\
             按行分页，返回 rows/offset/total/truncated。fields 选择值路径。",
            artifact_ref(),
            Effect::ReadOnly,
            read_artifact,
        ),
        Tool::new(
            "list_operators",
            "列出算子",
            "按包、分类、关键词过滤算子，每个只给一行。先用它找到 id，再用 get_operator 看细节。",
            output(
                json!({
                    "count": { "type": "number" }, "total": { "type": "number" },
                    "operators": { "type": "array", "items": { "type": "object" } },
                }),
                &["count", "total", "operators"],
            ),
            Effect::ReadOnly,
            list_operators,
        ),
        Tool::new(
            "get_operator",
            "看一个算子",
            "算子的全量描述（端口、参数、doc）。找不到时给最接近的几个 id。",
            output(json!({ "id": { "type": "string" } }), &["id"]),
            Effect::ReadOnly,
            get_operator,
        ),
        Tool::new(
            "list_port_types",
            "列出端口类型",
            "端口类型表：名字、颜色、可隐式转换到哪些类型、一句说明；另附 bundles —— \
             端口类型 Bundle<kind> 的字段表（取字段时写 <port>.<field>）。",
            output(
                json!({ "types": { "type": "array" }, "bundles": { "type": "array" } }),
                &["types", "bundles"],
            ),
            Effect::ReadOnly,
            list_port_types,
        ),
    ]
}
