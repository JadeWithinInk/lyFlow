//! 与协议无关的工具注册表：名字、说明、输入输出 Schema、annotations 与同步处理函数。
//! 输入用 serde 结构严格反序列化（`deny_unknown_fields`），拼错或多出的字段直接拒收；
//! 输入 Schema 由 schemars 从同一个结构生成，两者不会漂开。

use std::sync::Arc;

use schemars::JsonSchema;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};

use super::Session;
use crate::cli::RunGroup;

/// 一次工具调用的结果：若干张 PNG（base64），之后是 `body` 的 JSON 文本，成功时 `body` 另作 structuredContent。
pub(crate) struct ToolResult {
    pub images: Vec<String>,
    pub body: Value,
    pub is_error: bool,
}

pub(crate) fn ok(value: Value) -> ToolResult {
    ToolResult {
        images: Vec::new(),
        body: value,
        is_error: false,
    }
}

/// 先给图（MCP 的 image 内容，PNG），再给 `details` 的 JSON。
pub(crate) fn images(pngs: &[&[u8]], details: Value) -> ToolResult {
    ToolResult {
        images: pngs
            .iter()
            .map(|p| crate::scene::raster::base64(p))
            .collect(),
        ..ok(details)
    }
}

/// `{error, ...extra}`，isError = true。
pub(crate) fn bad(message: &str, extra: Value) -> ToolResult {
    let mut body = json!({ "error": message });
    if let (Some(body), Value::Object(extra)) = (body.as_object_mut(), extra) {
        body.extend(extra);
    }
    ToolResult {
        images: Vec::new(),
        body,
        is_error: true,
    }
}

/// 工具对环境的影响，映射成 MCP 的 annotations。
#[derive(Clone, Copy)]
pub(crate) enum Effect {
    ReadOnly,
    Writes { destructive: bool, idempotent: bool },
}

/// 处理函数的返回：`Err(文本)` 变成 `bad(文本)`；需要带附加字段的错误直接返回 `Ok(bad(..))`。
pub(crate) type Outcome = Result<ToolResult, String>;

/// 进度回调：第几步、一句说明。由适配层转成协议的进度通知，发不出去不影响调用。
pub(crate) type Progress = Arc<dyn Fn(u64, String) + Send + Sync>;

/// 一次调用的上下文：`group` 在客户端取消时被取消；客户端要进度时才有 `progress`。
#[derive(Default)]
pub(crate) struct Call {
    pub group: Arc<RunGroup>,
    pub progress: Option<Progress>,
}

type Handler = Box<dyn Fn(&Session, Value, &Call) -> ToolResult + Send + Sync>;

pub(crate) struct Tool {
    pub name: &'static str,
    pub title: &'static str,
    pub description: &'static str,
    pub input_schema: Map<String, Value>,
    pub output_schema: Map<String, Value>,
    pub effect: Effect,
    handler: Handler,
}

impl Tool {
    /// `output` 列主要字段，允许附加字段。`run` 在 `spawn_blocking` 的线程上跑。
    pub(crate) fn new<I>(
        name: &'static str,
        title: &'static str,
        description: &'static str,
        output: Value,
        effect: Effect,
        run: fn(&Session, I, &Call) -> Outcome,
    ) -> Self
    where
        I: DeserializeOwned + JsonSchema + 'static,
    {
        let Value::Object(output_schema) = output else {
            panic!("{name} 的输出 Schema 不是对象");
        };
        Tool {
            name,
            title,
            description,
            input_schema: input_schema::<I>(),
            output_schema,
            effect,
            handler: Box::new(move |session, args, call| {
                let input = match serde_json::from_value::<I>(args) {
                    Ok(input) => input,
                    Err(e) => return bad(&format!("输入不合法：{e}"), Value::Null),
                };
                run(session, input, call).unwrap_or_else(|e| bad(&e, Value::Null))
            }),
        }
    }

    pub(crate) fn call(&self, session: &Session, args: Value, call: &Call) -> ToolResult {
        (self.handler)(session, args, call)
    }
}

fn input_schema<I: JsonSchema>() -> Map<String, Value> {
    let schema = schemars::generate::SchemaSettings::draft2020_12()
        .into_generator()
        .into_root_schema_for::<I>();
    let Ok(Value::Object(mut schema)) = serde_json::to_value(schema) else {
        unreachable!("schemars 生成的 Schema 总是对象");
    };
    schema.remove("title");
    schema.remove("description");
    schema
}

/// 输出 Schema：`properties` 列主要字段，`required` 是一定在的那些，其余字段允许出现。
pub(crate) fn output(properties: Value, required: &[&str]) -> Value {
    json!({ "type": "object", "properties": properties, "required": required })
}

/// 全部工具，同一个名字只注册一次。
pub(crate) fn tools() -> Vec<Tool> {
    let mut all = super::catalog::tools();
    all.extend(super::run::tools());
    all.push(super::inspect::tool());
    all.extend(super::batch::tools());
    all.extend(super::graph_tools::tools());
    all.extend(super::experiments::tools());
    all.extend(super::visual::tools());
    all
}
