//! 图工具共用的输入：图从哪来、基准目录、图参数 / 配方 / 节点参数覆盖，以及把它们合成一张待跑的图。
//! 取值顺序与 CLI 的 `load_graph` 一致：基础（default）→ recipe → graphParams → set。

use std::path::PathBuf;

use serde_json::{Map, Value, json};

use super::Session;
use super::registry::{ToolResult, bad};
use crate::cli::{Loaded, binding_graph_param, read_graph, set_graph_param, set_node_param};
use crate::graph::GraphDoc;
use crate::recipe;

/// 带图的工具的输入结构：共用的六个字段加上各自的字段。serde 的 `flatten` 与 `deny_unknown_fields`
/// 不能一起用，所以字段由这个宏逐个展开。
macro_rules! graph_input {
    ($name:ident { $($(#[$meta:meta])* $field:ident : $ty:ty,)* }) => {
        #[derive(serde::Deserialize, schemars::JsonSchema)]
        #[serde(deny_unknown_fields, rename_all = "camelCase")]
        pub(crate) struct $name {
            /// 内联的 GraphDoc。与 graphPath 二选一
            graph: Option<serde_json::Map<String, serde_json::Value>>,
            /// 图文件路径，相对路径从工作区根解析。与 graph 二选一
            graph_path: Option<String>,
            /// 图里相对路径参数的基准目录，相对工作区根。默认是图文件所在目录；内联的图默认是工作区根
            base_dir: Option<String>,
            /// 顶层图参数取值：default ← recipe ← graphParams；绑定参数通过这里修改
            graph_params: Option<serde_json::Map<String, serde_json::Value>>,
            /// 本次节点参数覆盖，键为 <节点>.<参数>，语义与 CLI --set 相同；绑定参数请用 graphParams
            set: Option<serde_json::Map<String, serde_json::Value>>,
            /// 配方文件路径（<名字>.lyflow-recipe.json）。图参数取「default ← 配方」；
            /// 失配 ①多出 ②类型不符 ③越界 时不跑并报错，④规格变了只在返回里提示
            recipe: Option<String>,
            $($(#[$meta])* $field: $ty,)*
        }

        impl $name {
            fn source(&self) -> $crate::agent::graph::GraphSource<'_> {
                $crate::agent::graph::GraphSource {
                    graph: self.graph.as_ref(),
                    graph_path: self.graph_path.as_deref(),
                    base_dir: self.base_dir.as_deref(),
                    graph_params: self.graph_params.as_ref(),
                    set: self.set.as_ref(),
                    recipe: self.recipe.as_deref(),
                }
            }
        }
    };
}
pub(crate) use graph_input;

pub(crate) struct GraphSource<'a> {
    pub graph: Option<&'a Map<String, Value>>,
    pub graph_path: Option<&'a str>,
    pub base_dir: Option<&'a str>,
    pub graph_params: Option<&'a Map<String, Value>>,
    pub set: Option<&'a Map<String, Value>>,
    pub recipe: Option<&'a str>,
}

/// 合成好的图。`params` 是取值之前图里声明的顶层参数；`recipe` 是 `{name, file, values, warnings?}`。
pub(crate) struct Prepared {
    pub loaded: Loaded,
    pub params: Map<String, Value>,
    pub recipe: Option<Value>,
}

impl Prepared {
    /// 给返回值补上 `recipe`。
    pub(crate) fn with_recipe(&self, mut body: Value) -> Value {
        if let Some(info) = &self.recipe {
            body["recipe"] = info.clone();
        }
        body
    }
}

fn mismatch_items(report: &recipe::Report) -> Vec<Value> {
    report
        .items
        .iter()
        .map(|m| json!({ "kind": m.kind.code(), "param": m.param, "message": m.message, "fixLabel": m.fix_label }))
        .collect()
}

/// 配方失配 ①–③ 时返回的就是这个错误结果（带条目），其余问题是一句文字。
pub(crate) fn prepare(session: &Session, src: &GraphSource<'_>) -> Result<Prepared, ToolResult> {
    let fail = |e: String| bad(&e, Value::Null);
    let (mut doc, path) = match (src.graph, src.graph_path) {
        (Some(_), Some(_)) => return Err(fail("graph 与 graphPath 只能给一个".into())),
        (None, None) => {
            return Err(fail(
                "给 graph（内联的 GraphDoc）或 graphPath（图文件）其中一个".into(),
            ));
        }
        (Some(inline), None) => {
            let doc: GraphDoc =
                serde_json::from_value(Value::Object(inline.clone())).map_err(|e| {
                    fail(format!(
                        "graph 不是合法的 GraphDoc：{e}（见 lyflow://schema/graph-doc）"
                    ))
                })?;
            doc.validate_structure().map_err(|e| fail(e.to_string()))?;
            (doc, None)
        }
        (None, Some(p)) => {
            let path = session.resolve(p).map_err(fail)?;
            (read_graph(&path).map_err(fail)?, Some(path))
        }
    };
    let params = doc.params.clone();

    let mut recipe_info = None;
    if let Some(file) = src.recipe {
        let file = session.resolve(file).map_err(fail)?;
        let r = recipe::read_recipe_file(&file)
            .map_err(|e| fail(format!("读不出配方文件 {}：{e}", file.display())))?;
        let report = recipe::report_of(&doc, &r);
        if report.blocking > 0 {
            // 与 CLI 的退出码 4、编辑器「有失配的配方不能运行」同一条规则：一个节点都不跑
            return Err(bad(
                &format!("配方「{}」有 {} 处失配，不能运行", r.name, report.blocking),
                json!({ "recipe": {
                    "name": r.name, "file": r.path, "blocking": report.blocking,
                    "items": mismatch_items(&report),
                } }),
            ));
        }
        recipe::write_as_defaults(&mut doc, &r.values);
        let mut info = json!({ "name": r.name, "file": r.path, "values": r.values.len() });
        if !report.items.is_empty() {
            info["warnings"] = json!(mismatch_items(&report));
        }
        recipe_info = Some(info);
    }

    for (name, value) in src.graph_params.into_iter().flatten() {
        set_graph_param(&mut doc, name, value.clone()).map_err(fail)?;
    }
    for (key, value) in src.set.into_iter().flatten() {
        let Some((node, param)) = key
            .rsplit_once('.')
            .filter(|(n, p)| !n.is_empty() && !p.is_empty())
        else {
            return Err(fail(format!("set 的键写法是 <节点>.<参数>，收到 {key}")));
        };
        if let Some(name) = binding_graph_param(&doc, node, param) {
            return Err(fail(format!(
                "param_conflict: set.{key} 命中的参数由顶层参数 '{name}' 绑定；改用 graphParams.{name}"
            )));
        }
        set_node_param(&mut doc, node, param, value.clone()).map_err(fail)?;
    }

    let base_dir = match (src.base_dir, &path) {
        (Some(dir), _) => session.resolve(dir).map_err(fail)?,
        (None, Some(file)) => file
            .parent()
            .map_or_else(|| session.root().to_path_buf(), PathBuf::from),
        (None, None) => session.root().to_path_buf(),
    };
    let loaded = Loaded::new(
        doc,
        path.unwrap_or_default(),
        base_dir.to_string_lossy().into_owned(),
    )
    .map_err(fail)?;
    Ok(Prepared {
        loaded,
        params,
        recipe: recipe_info,
    })
}
