//! rmcp 适配层：把工具注册表与 resources 接到 MCP 协议上。业务逻辑都在注册表的处理函数里。

use std::sync::Arc;

use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation,
    ListResourceTemplatesResult, ListResourcesResult, ListToolsResult, PaginatedRequestParams,
    ProgressNotificationParam, ReadResourceRequestParams, ReadResourceResponse, ReadResourceResult,
    Resource, ResourceContents, ResourceTemplate, ServerCapabilities, ServerConfig,
    ToolAnnotations,
};
use rmcp::service::RequestContext;
use rmcp::{ErrorData, RoleServer, ServerHandler, ServiceExt};
use serde_json::Value;

use super::Session;
use super::registry::{Call, Effect, Progress, Tool, ToolResult, tools};
use super::resources;

const INSTRUCTIONS: &str = "LyFlow 算子图平台。先 get_environment 核对 core 版本与加载的算子包，\
inspect_graph 查看生效参数与绑定，validate_graph、plan_graph、run_graph 使用同一组 graphParams/recipe/set。\
绑定参数只改 graphParams。执行状态、定位/量测有效性、产品 OK/NG 分别查看。\
复杂值用 summarize_output 分页，完整结果经 artifact 用 read_artifact 续读。\
显式声明坐标系、单位和投影轴；缺失输出不能重跑冒充旧结果。量测类结论只用 full 运行，不用预览图。";

#[derive(Clone)]
pub(crate) struct Server {
    session: Arc<Session>,
    tools: Arc<Vec<Tool>>,
}

impl Server {
    pub(crate) fn new(session: Session) -> Self {
        Server {
            session: Arc::new(session),
            tools: Arc::new(tools()),
        }
    }
}

fn describe(tool: &Tool) -> rmcp::model::Tool {
    let annotations = match tool.effect {
        Effect::ReadOnly => ToolAnnotations::new().read_only(true),
        Effect::Writes {
            destructive,
            idempotent,
        } => ToolAnnotations::new()
            .read_only(false)
            .destructive(destructive)
            .idempotent(idempotent),
    }
    .open_world(false);
    rmcp::model::Tool::new(
        tool.name,
        tool.description,
        Arc::new(tool.input_schema.clone()),
    )
    .with_title(tool.title)
    .with_raw_output_schema(Arc::new(tool.output_schema.clone()))
    .with_annotations(annotations)
}

fn to_result(r: ToolResult) -> CallToolResult {
    let mut content: Vec<ContentBlock> = r
        .images
        .into_iter()
        .map(|data| ContentBlock::image(data, "image/png"))
        .collect();
    content.push(ContentBlock::text(r.body.to_string()));
    if r.is_error {
        CallToolResult::error(content)
    } else {
        let mut out = CallToolResult::success(content);
        out.structured_content = Some(r.body);
        out
    }
}

impl ServerHandler for Server {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(
            ServerCapabilities::builder()
                .enable_tools()
                .enable_resources()
                .build(),
        )
        .with_server_info(Implementation::new("lyflow", env!("CARGO_PKG_VERSION")))
        .with_instructions(INSTRUCTIONS)
    }

    async fn list_tools(
        &self,
        _: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        Ok(ListToolsResult::with_all_items(
            self.tools.iter().map(describe).collect(),
        ))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let Some(index) = self.tools.iter().position(|t| t.name == request.name) else {
            return Err(ErrorData::invalid_params(
                format!("没有工具 {}", request.name),
                None,
            ));
        };
        let args = Value::Object(request.arguments.unwrap_or_default());
        let token = context.meta.get_progress_token();
        let (sender, mut progress) = tokio::sync::mpsc::unbounded_channel::<(u64, String)>();
        let call = Call {
            group: Arc::default(),
            progress: token.is_some().then(|| -> Progress {
                Arc::new(move |step, message| {
                    let _ = sender.send((step, message));
                })
            }),
        };
        let group = Arc::clone(&call.group);
        let server = self.clone();
        let mut job = tokio::task::spawn_blocking(move || {
            server.tools[index].call(&server.session, args, &call)
        });
        let notify = |(step, message): (u64, String)| {
            let token = token.clone();
            let peer = context.peer.clone();
            async move {
                if let Some(token) = token {
                    let param =
                        ProgressNotificationParam::new(token, step as f64).with_message(message);
                    let _ = peer.notify_progress(param).await;
                }
            }
        };
        // 客户端取消：取消这次调用起的运行，等处理函数收尾，不留后台执行
        let mut cancelled = false;
        let joined = loop {
            tokio::select! {
                r = &mut job => break r,
                Some(step) = progress.recv() => notify(step).await,
                () = context.ct.cancelled(), if !cancelled => {
                    cancelled = true;
                    group.cancel();
                }
            }
        };
        while let Ok(step) = progress.try_recv() {
            notify(step).await;
        }
        let result = joined.map_err(|e| {
            ErrorData::internal_error(format!("工具 {} 中途崩溃：{e}", request.name), None)
        })?;
        Ok(to_result(result).into())
    }

    async fn list_resources(
        &self,
        _: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListResourcesResult, ErrorData> {
        Ok(ListResourcesResult::with_all_items(
            resources::list()
                .into_iter()
                .map(|e| {
                    Resource::new(e.uri, e.name)
                        .with_title(e.title)
                        .with_description(e.description)
                        .with_mime_type(e.mime_type)
                })
                .collect(),
        ))
    }

    async fn list_resource_templates(
        &self,
        _: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListResourceTemplatesResult, ErrorData> {
        Ok(ListResourceTemplatesResult::with_all_items(vec![
            ResourceTemplate::new(resources::PACK_TEMPLATE, "pack-readme")
                .with_title("算子包 README")
                .with_description("packs/<name>/README.md。")
                .with_mime_type("text/markdown"),
        ]))
    }

    async fn read_resource(
        &self,
        request: ReadResourceRequestParams,
        _: RequestContext<RoleServer>,
    ) -> Result<ReadResourceResponse, ErrorData> {
        let uri = request.uri;
        let (mime, text) =
            resources::read(&uri).map_err(|e| ErrorData::resource_not_found(e, None))?;
        Ok(
            ReadResourceResult::new(vec![ResourceContents::text(text, uri).with_mime_type(mime)])
                .into(),
        )
    }
}

/// 在 stdio 上服务到客户端断开。stdout 只写协议消息。
/// 断开后取消还在跑的后台任务，等它们把状态写完再退出，resume_job 才能接着跑。
pub(crate) async fn serve_stdio(session: Session) -> Result<(), String> {
    let evaluations = session.evaluations.clone();
    let running = Server::new(session)
        .serve(rmcp::transport::stdio())
        .await
        .map_err(|e| format!("MCP 握手失败：{e}"))?;
    let waited = running.waiting().await;
    let _ = tokio::task::spawn_blocking(move || evaluations.shutdown()).await;
    waited.map_err(|e| format!("MCP 服务异常退出：{e}"))?;
    Ok(())
}
