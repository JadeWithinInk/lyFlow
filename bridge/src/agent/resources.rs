//! MCP resources：schema、文档与示例图在构建时嵌入，算子清单从进程内 core 现取。

use super::catalog::manifest;

pub(crate) struct Entry {
    pub uri: String,
    pub name: String,
    pub title: String,
    pub description: &'static str,
    pub mime_type: &'static str,
}

struct File {
    uri: &'static str,
    name: &'static str,
    title: &'static str,
    description: &'static str,
    mime_type: &'static str,
    text: &'static str,
}

const JSON: &str = "application/json";
const MARKDOWN: &str = "text/markdown";

const FILES: &[File] = &[
    File {
        uri: "lyflow://schema/eval-sample",
        name: "schema-eval-sample",
        title: "标注样本 schema",
        description: "eval JSONL 每一行的 graphParams、工件标签、定位/量测/断口/判定真值。",
        mime_type: JSON,
        text: include_str!("../../../schema/eval-sample.schema.json"),
    },
    File {
        uri: "lyflow://schema/overlay2d",
        name: "schema-overlay2d",
        title: "像素叠画 schema",
        description: "core 输出的原图坐标 overlay2d Record。",
        mime_type: JSON,
        text: include_str!("../../../schema/overlay2d.schema.json"),
    },
    File {
        uri: "lyflow://docs/mcp-glue-tuning",
        name: "docs-mcp-glue-tuning",
        title: "glue MCP 调参流程",
        description: "随动/飞拍样本、冻结分组、质量约束、任务预算、失败叠画与候选导出。",
        mime_type: MARKDOWN,
        text: include_str!("../../../docs/mcp-glue-tuning.md"),
    },
    File {
        uri: "lyflow://schema/operator-manifest",
        name: "schema-operator-manifest",
        title: "算子清单 schema",
        description: "OperatorManifestBundle 的 JSON Schema。",
        mime_type: JSON,
        text: include_str!("../../../schema/operator-manifest.schema.json"),
    },
    File {
        uri: "lyflow://schema/graph-doc",
        name: "schema-graph-doc",
        title: "图文档 schema",
        description: "GraphDoc 的 JSON Schema —— 写图之前先看它。",
        mime_type: JSON,
        text: include_str!("../../../schema/graph-doc.schema.json"),
    },
    File {
        uri: "lyflow://schema/execution-event",
        name: "schema-execution-event",
        title: "执行事件 schema",
        description: "ExecutionEvent 与诊断的 JSON Schema。",
        mime_type: JSON,
        text: include_str!("../../../schema/execution-event.schema.json"),
    },
    File {
        uri: "lyflow://examples/graph",
        name: "example-graph",
        title: "图文档样例",
        description: "一份合法的 GraphDoc，含图级命名输出。",
        mime_type: JSON,
        text: include_str!("../../../schema/examples/graph.example.lyflow.json"),
    },
    File {
        uri: "lyflow://docs/agent-tuning",
        name: "docs-agent-tuning",
        title: "调参工作法",
        description: "eval / perturb / 留出集的工作法，含两个真实的切错案例。",
        mime_type: MARKDOWN,
        text: include_str!("../../../docs/agent-tuning.md"),
    },
    File {
        uri: "lyflow://docs/http-transport",
        name: "docs-http-transport",
        title: "HTTP 传输契约",
        description: "/lyflow/* 的 REST + WebSocket 契约。",
        mime_type: MARKDOWN,
        text: include_str!("../../../docs/http-transport.md"),
    },
];

/// `packs/*/README.md`：`(包名, 内容)`，由 build.rs 在构建时列出并嵌入。
const PACK_READMES: &[(&str, &str)] = include!(concat!(env!("OUT_DIR"), "/pack_readmes.rs"));

const MANIFEST_URI: &str = "lyflow://manifest";
pub(crate) const PACK_TEMPLATE: &str = "lyflow://packs/{name}/readme";

fn pack_uri(name: &str) -> String {
    PACK_TEMPLATE.replace("{name}", name)
}

pub(crate) fn list() -> Vec<Entry> {
    let mut out = vec![Entry {
        uri: MANIFEST_URI.into(),
        name: "manifest".into(),
        title: "算子清单".into(),
        description: "进程内 core 当前这一份完整 OperatorManifestBundle。",
        mime_type: JSON,
    }];
    out.extend(FILES.iter().map(|f| Entry {
        uri: f.uri.into(),
        name: f.name.into(),
        title: f.title.into(),
        description: f.description,
        mime_type: f.mime_type,
    }));
    out.extend(PACK_READMES.iter().map(|(name, _)| Entry {
        uri: pack_uri(name),
        name: format!("pack-{name}"),
        title: format!("{name} 包的 README"),
        description: "packs/<name>/README.md。",
        mime_type: MARKDOWN,
    }));
    out
}

/// `(mimeType, 文本)`。
pub(crate) fn read(uri: &str) -> Result<(&'static str, String), String> {
    if uri == MANIFEST_URI {
        return Ok((JSON, manifest()?.to_string()));
    }
    if let Some(f) = FILES.iter().find(|f| f.uri == uri) {
        return Ok((f.mime_type, f.text.to_string()));
    }
    PACK_READMES
        .iter()
        .find(|(name, _)| pack_uri(name) == uri)
        .map(|(_, text)| (MARKDOWN, (*text).to_string()))
        .ok_or_else(|| format!("没有资源 {uri}"))
}
