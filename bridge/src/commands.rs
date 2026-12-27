//! Tauri commands —— 前端能调到的全部东西。错误一律是 String：
//! 前端拿到错误只显示给人看，不做程序化分支。
//!
//! 每条命令都对 `R: tauri::Runtime` 泛型：外部宿主（docs/embedding.md「Rust/Tauri 宿主」）
//! 与测试里的 `MockRuntime` 都不是 `Wry`，写死 `AppHandle` 就只有 LyFlow 自己能用。

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use tauri::{Manager, Runtime};

use crate::core_ffi;
use crate::execution::{
    PauseMode, PreviewOptions, RunManager, StartOptions, encode_cloud, encode_image,
    encode_indices, encode_tensor,
};
use crate::graph::GraphDoc;
use crate::host::{self, HostConfig};
use crate::library_settings;
use crate::python_settings::{self, PythonRuntimeConfig};
use crate::recipe::{self, RECIPE_AUTOSAVE, RECIPE_EXT, RECIPE_INDEX};

/// 解析过的 manifest，连同它属于第几代 core。热重载换代后这份要作废（ADR-0009）。
static MANIFEST: RwLock<Option<(u32, u64, Arc<serde_json::Value>)>> = RwLock::new(None);
static MANIFEST_REVISION: AtomicU64 = AtomicU64::new(0);

#[derive(Serialize)]
pub struct CoreInfo {
    pub version: String,
    #[serde(rename = "operatorCount")]
    pub operator_count: usize,
    #[serde(rename = "typeCount")]
    pub type_count: usize,
    /// 热重载换了几代。前端拿它判断 manifest 要不要重取。
    pub generation: u32,
    /// 调试构建且 LYFLOW_WATCH_DLL 指向一个存在的 DLL 时才是 true。
    #[serde(rename = "hotReload")]
    pub hot_reload: bool,
}

/// `load_graph` 的回包：读盘、过结构校验的原图，不改写（旧节点由实时校验报出，用户手动修改）。
#[derive(Serialize)]
pub struct LoadedGraph {
    pub doc: GraphDoc,
}

fn manifest_value() -> Result<Arc<serde_json::Value>, String> {
    loop {
        let generation = core_ffi::generation();
        let revision = MANIFEST_REVISION.load(Ordering::Acquire);
        if let Some((cached, cached_revision, value)) =
            MANIFEST.read().unwrap_or_else(|e| e.into_inner()).as_ref()
            && *cached == generation
            && *cached_revision == revision
        {
            return Ok(Arc::clone(value));
        }
        let raw = core_ffi::manifest_json()?;
        // 在边界上解析一次，等于顺手验证了 C++ 那个手写 JSON writer 的输出。
        // 它坏掉的话应该在这里炸，而不是让前端拿到半截 JSON 去猜。
        let value = Arc::new(core_ffi::parse_core_json(&raw, " manifest ")?);
        let mut cache = MANIFEST.write().unwrap_or_else(|e| e.into_inner());
        if MANIFEST_REVISION.load(Ordering::Acquire) != revision {
            continue;
        }
        *cache = Some((generation, revision, Arc::clone(&value)));
        return Ok(value);
    }
}

fn invalidate_manifest() {
    MANIFEST_REVISION.fetch_add(1, Ordering::AcqRel);
    *MANIFEST.write().unwrap_or_else(|e| e.into_inner()) = None;
}

#[derive(Serialize)]
pub struct PythonSettings {
    supported: bool,
    editable: bool,
    config: PythonRuntimeConfig,
    status: serde_json::Value,
}

#[derive(Serialize)]
pub struct PythonRefresh {
    pub status: serde_json::Value,
    pub manifest: serde_json::Value,
}

fn python_config<R: Runtime>(app: &tauri::AppHandle<R>) -> Result<PythonRuntimeConfig, String> {
    match host::config(app).python.as_ref() {
        Some(config) => config.clone().normalized(),
        None => python_settings::read(),
    }
}

fn apply_python_catalog(config: &PythonRuntimeConfig) -> Result<serde_json::Value, String> {
    let status = python_settings::apply(config)?;
    invalidate_manifest();
    Ok(status)
}

fn configure_python_catalog<R: Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<PythonRefresh, String> {
    Ok(PythonRefresh {
        status: apply_python_catalog(&python_config(app)?)?,
        manifest: manifest_value()?.as_ref().clone(),
    })
}

#[tauri::command]
pub async fn get_python_settings<R: Runtime>(
    app: tauri::AppHandle<R>,
) -> Result<PythonSettings, String> {
    off_main(move || {
        let (config, error) = match python_config(&app) {
            Ok(config) => (config, None),
            Err(error) => (PythonRuntimeConfig::default(), Some(error)),
        };
        let mut status = python_settings::status()?;
        if let Some(message) = error {
            status["problems"].as_array_mut().ok_or("Python 问题列表格式无效")?
                .push(serde_json::json!({"path": python_settings::settings_file(), "message": message}));
        }
        Ok(PythonSettings { supported: true, editable: host::config(&app).python.is_none(), config, status })
    }).await
}

#[tauri::command]
pub async fn set_python_settings<R: Runtime>(
    app: tauri::AppHandle<R>,
    runs: tauri::State<'_, RunManager>,
    config: PythonRuntimeConfig,
) -> Result<PythonRefresh, String> {
    if host::config(&app).python.is_some() {
        return Err("Python 节点由宿主配置，此处只读".into());
    }
    let config = config.normalized()?;
    let runs = runs.inner().clone();
    off_main(move || {
        let mut paused = runs.pause(PauseMode::KeepResults);
        paused.drain();
        python_settings::write(config)?;
        configure_python_catalog(&app)
    })
    .await
}

#[tauri::command]
pub async fn refresh_python_nodes<R: Runtime>(
    app: tauri::AppHandle<R>,
    runs: tauri::State<'_, RunManager>,
) -> Result<PythonRefresh, String> {
    let runs = runs.inner().clone();
    off_main(move || {
        let mut paused = runs.pause(PauseMode::KeepResults);
        paused.drain();
        configure_python_catalog(&app)
    })
    .await
}

#[tauri::command]
pub async fn get_manifest() -> Result<serde_json::Value, String> {
    off_main(|| manifest_value().map(|m| m.as_ref().clone())).await
}

#[tauri::command]
pub async fn get_core_info() -> Result<CoreInfo, String> {
    off_main(|| {
        let m = manifest_value()?;
        Ok(CoreInfo {
            version: core_ffi::version(),
            operator_count: core_ffi::operator_count(&m),
            type_count: m["types"].as_array().map_or(0, Vec::len),
            generation: core_ffi::generation(),
            hot_reload: core_ffi::watch_source().is_some(),
        })
    })
    .await
}

#[tauri::command]
pub async fn get_runtime_capabilities() -> Result<serde_json::Value, String> {
    off_main(|| {
        let raw = core_ffi::core()?
            .runtime_capabilities()
            .map_err(|e| e.to_string())?;
        core_ffi::parse_core_json(&raw, "运行时能力")
    })
    .await
}

#[tauri::command]
pub async fn get_run_bindings(run_id: String) -> Result<serde_json::Value, String> {
    off_main(move || {
        let core = core_ffi::core()?;
        let raw = core.run_bindings(&run_id).map_err(|e| e.to_string())?;
        core_ffi::parse_core_json(&raw, "运行结果绑定")
    })
    .await
}

#[tauri::command]
pub async fn save_graph<R: Runtime>(
    app: tauri::AppHandle<R>,
    path: String,
    doc: GraphDoc,
) -> Result<(), String> {
    off_main(move || save_graph_at(&host::resolve_path(&host::config(&app), &path)?, &doc)).await
}

/// `save_graph` 去掉 Tauri 那一层。
fn save_graph_at(path: &Path, doc: &GraphDoc) -> Result<(), String> {
    doc.validate_structure().map_err(|e| e.to_string())?;

    // pretty 两空格 + 结尾换行：图文件是要进 git 的，diff 必须可读。
    let mut text = serde_json::to_string_pretty(doc).map_err(|e| e.to_string())?;
    text.push('\n');
    crate::patch::write_atomic(path, &text)
}

#[tauri::command]
pub async fn load_graph<R: Runtime>(
    app: tauri::AppHandle<R>,
    path: String,
) -> Result<LoadedGraph, String> {
    off_main(move || load_graph_at(&host::resolve_path(&host::config(&app), &path)?)).await
}

/// `load_graph` 去掉 Tauri 那一层。`read_backup` 与测试都走它。
fn load_graph_at(path: &Path) -> Result<LoadedGraph, String> {
    let shown = path.display();
    let text = std::fs::read_to_string(path).map_err(|e| format!("读取 {shown} 失败: {e}"))?;
    let doc: GraphDoc =
        serde_json::from_str(&text).map_err(|e| format!("{shown} 不是合法的 GraphDoc: {e}"))?;
    doc.validate_structure().map_err(|e| e.to_string())?;
    Ok(LoadedGraph { doc })
}

// --------------------------------------------------------------------- 执行

/// 图文件所在目录，相对路径参数靠它解析。图没保存时为空 —— 不替用户猜一个目录，
/// 猜错的表现是「读到了另一个文件夹里的同名 pcd」，比直接报错难查。
///
/// 收的是**已经过 `resolve_path`** 的路径：工作区语义只有一处实现，
/// 两处就会出现「save 拦得住、run 拦不住」。
fn base_dir_of(graph_path: Option<&Path>) -> String {
    graph_path
        .and_then(Path::parent)
        .map(|d| d.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// 顶层图参数的取值（编辑器合成的「default + 当前配方覆盖」）→ C ABI 的
/// `params_json`。没给或是空对象都当作「全用 default」，与老调用方逐字节同一条路。
pub(crate) fn params_json_of(
    params: Option<&serde_json::Map<String, serde_json::Value>>,
) -> Result<Option<String>, String> {
    match params {
        Some(p) if !p.is_empty() => serde_json::to_string(p)
            .map(Some)
            .map_err(|e| e.to_string()),
        _ => Ok(None),
    }
}

/// `graphPath` 这类可选路径参数的统一入口。
fn resolve_opt(cfg: &HostConfig, path: Option<String>) -> Result<Option<PathBuf>, String> {
    path.map(|p| host::resolve_path(cfg, &p)).transpose()
}

/// 权威校验（C++ 侧）。返回全部诊断，不是第一条。
/// `params` 是这次要校验的图参数取值：诊断反映的是当前配方的值。
#[tauri::command]
pub async fn validate_graph<R: Runtime>(
    app: tauri::AppHandle<R>,
    doc: GraphDoc,
    graph_path: Option<String>,
    params: Option<serde_json::Map<String, serde_json::Value>>,
) -> Result<serde_json::Value, String> {
    off_main(move || {
        let graph_path = resolve_opt(&host::config(&app), graph_path)?;
        validate_graph_at(&doc, graph_path.as_deref(), params.as_ref())
    })
    .await
}

/// `validate_graph` 去掉 Tauri 那一层。
fn validate_graph_at(
    doc: &GraphDoc,
    graph_path: Option<&Path>,
    params: Option<&serde_json::Map<String, serde_json::Value>>,
) -> Result<serde_json::Value, String> {
    let core = core_ffi::core()?;
    let json = serde_json::to_string(doc).map_err(|e| e.to_string())?;
    let params_json = params_json_of(params)?;
    let raw = core
        .validate_with_params(&json, &base_dir_of(graph_path), params_json.as_deref())
        .map_err(|e| e.to_string())?;
    core_ffi::parse_core_json(&raw, "诊断")
}

/// 启动一次运行。立刻返回 run id，状态通过 `execution-event` 事件流推。
/// `mode = "preview"` 时源算子的输出先抽稀，结果进独立的缓存命名空间（ADR-0011）。
/// `isolate` 非空是单节点运行（docs/node-run-plan.md）：上游只取缓存。
/// `force` 里的节点跳过缓存强制重算，可与 targets / isolate / preview 组合。
#[tauri::command]
#[expect(
    clippy::too_many_arguments,
    reason = "Tauri 命令的参数就是前端 invoke 的字段"
)]
pub fn run_graph<R: Runtime>(
    app: tauri::AppHandle<R>,
    runs: tauri::State<'_, RunManager>,
    doc: GraphDoc,
    graph_path: Option<String>,
    targets: Option<Vec<String>>,
    isolate: Option<Vec<String>>,
    force: Option<Vec<String>>,
    mode: Option<String>,
    preview_max_points: Option<u32>,
    preview_budget_ms: Option<u32>,
    params: Option<serde_json::Map<String, serde_json::Value>>,
    scene_id: Option<String>,
) -> Result<String, String> {
    // 结构校验挡在前面：C++ 也会查一遍，但那要等到事件流里才看得见，
    // 而一个悬空的边根本不该走到执行器。
    doc.validate_structure().map_err(|e| e.to_string())?;
    let cfg = host::config(&app);
    let graph_path = resolve_opt(&cfg, graph_path)?;

    let inputs = match scene_id {
        Some(id) => {
            let provider = cfg
                .scenes
                .as_ref()
                .ok_or("这个宿主没有配置 SceneProvider，无法注入场景数据")?;
            provider.scene_inputs(&id, &doc, &*manifest_value()?)?
        }
        None => host::SceneInputs::default(),
    };

    let core = core_ffi::core()?;
    let json = serde_json::to_string(&doc).map_err(|e| e.to_string())?;
    let preview = if mode.as_deref() == Some("preview") {
        Some(PreviewOptions {
            max_points: preview_max_points.unwrap_or(0),
            budget_ms: preview_budget_ms.unwrap_or(0),
        })
    } else {
        None
    };
    let targets = targets.unwrap_or_default();
    let isolate = isolate.unwrap_or_default();
    let force = force.unwrap_or_default();
    let params_json = params_json_of(params.as_ref())?;
    runs.start(
        &app,
        core,
        &json,
        &base_dir_of(graph_path.as_deref()),
        StartOptions {
            targets: &targets,
            isolate: &isolate,
            force: &force,
            preview,
            params_json: params_json.as_deref(),
            inputs: &inputs.clouds,
            profile_inputs: &inputs.profiles,
        },
    )
}

#[tauri::command]
pub fn cancel_run(runs: tauri::State<'_, RunManager>, run_id: String) {
    runs.cancel(&run_id);
}

/// 编译一次但不执行，报告每节点的 cacheKey 与是否已缓存（ADR-0007）。
/// 前端的 stale 标记只读它的结论 —— 自己推一定会在 IO 算子上错。
#[tauri::command]
pub async fn plan_graph<R: Runtime>(
    app: tauri::AppHandle<R>,
    doc: GraphDoc,
    graph_path: Option<String>,
    targets: Option<Vec<String>>,
    params: Option<serde_json::Map<String, serde_json::Value>>,
) -> Result<serde_json::Value, String> {
    off_main(move || {
        let graph_path = resolve_opt(&host::config(&app), graph_path)?;
        plan_graph_at(
            &doc,
            graph_path.as_deref(),
            &targets.unwrap_or_default(),
            params.as_ref(),
        )
    })
    .await
}

/// `plan_graph` 去掉 Tauri 那一层。
fn plan_graph_at(
    doc: &GraphDoc,
    graph_path: Option<&Path>,
    targets: &[String],
    params: Option<&serde_json::Map<String, serde_json::Value>>,
) -> Result<serde_json::Value, String> {
    let core = core_ffi::core()?;
    let json = serde_json::to_string(doc).map_err(|e| e.to_string())?;
    let params_json = params_json_of(params)?;
    let raw = core
        .plan_with_params(
            &json,
            &base_dir_of(graph_path),
            targets,
            params_json.as_deref(),
        )
        .map_err(|e| e.to_string())?;
    core_ffi::parse_core_json(&raw, "计划")
}

#[tauri::command]
pub async fn clear_cache() -> Result<(), String> {
    off_main(|| {
        core_ffi::core()?.cache_clear();
        Ok(())
    })
    .await
}

/// 按「图 + 节点」清缓存（C ABI `lyflow_cache_evict`）。给 core 的是节点，cacheKey 仍由它算
/// （ADR-0007 E1）；`downstream` 连同全部下游。回 `{ removed, skippedPinned, nodes }`。
#[tauri::command]
pub async fn evict_cache<R: Runtime>(
    app: tauri::AppHandle<R>,
    doc: GraphDoc,
    graph_path: Option<String>,
    node_ids: Vec<String>,
    downstream: Option<bool>,
    params: Option<serde_json::Map<String, serde_json::Value>>,
) -> Result<serde_json::Value, String> {
    off_main(move || {
        let graph_path = resolve_opt(&host::config(&app), graph_path)?;
        evict_cache_at(
            &doc,
            graph_path.as_deref(),
            &node_ids,
            downstream.unwrap_or(false),
            params.as_ref(),
        )
    })
    .await
}

/// `evict_cache` 去掉 Tauri 那一层。
fn evict_cache_at(
    doc: &GraphDoc,
    graph_path: Option<&Path>,
    node_ids: &[String],
    downstream: bool,
    params: Option<&serde_json::Map<String, serde_json::Value>>,
) -> Result<serde_json::Value, String> {
    let core = core_ffi::core()?;
    let json = serde_json::to_string(doc).map_err(|e| e.to_string())?;
    let params_json = params_json_of(params)?;
    let raw = core
        .cache_evict(
            &json,
            &base_dir_of(graph_path),
            node_ids,
            downstream,
            params_json.as_deref(),
        )
        .map_err(|e| e.to_string())?;
    let value: serde_json::Value = core_ffi::parse_core_json(&raw, "清缓存结果")?;
    // 图编不过时 core 回的是诊断数组：清不了，把第一条说出来
    if let Some(diags) = value.as_array() {
        let first = diags
            .first()
            .and_then(|d| d["message"].as_str())
            .unwrap_or("图校验不过");
        return Err(format!("图有错，清不了缓存：{first}"));
    }
    Ok(value)
}

#[tauri::command]
pub async fn cache_stats() -> Result<serde_json::Value, String> {
    off_main(|| {
        let raw = core_ffi::core()?.cache_stats().map_err(|e| e.to_string())?;
        core_ffi::parse_core_json(&raw, "缓存统计")
    })
    .await
}

/// 某节点全部输出的 { port, type, elementCount, byteSize }。
#[tauri::command]
pub async fn get_output_info(run_id: String, node_id: String) -> Result<serde_json::Value, String> {
    off_main(move || {
        let core = core_ffi::core()?;
        let raw = core
            .output_info(&run_id, &node_id)
            .map_err(|e| e.to_string())?;
        core_ffi::parse_core_json(&raw, "输出信息")
    })
    .await
}

/// 图级命名输出（ADR-0017）。`{ 名字: { node, port, type, elementCount, byteSize, value? } }`。
#[tauri::command]
pub async fn get_run_outputs(run_id: String) -> Result<serde_json::Value, String> {
    off_main(move || {
        let core = core_ffi::core()?;
        let raw = core.run_outputs(&run_id).map_err(|e| e.to_string())?;
        core_ffi::parse_core_json(&raw, "图输出")
    })
    .await
}

/// 走注册好的导入器把一段文本变成图（ADR-0017）。可用的 kind 见 manifest 的 importers。
#[tauri::command]
pub async fn import_graph(
    kind: String,
    text: String,
    base_dir: Option<String>,
) -> Result<GraphDoc, String> {
    off_main(move || {
        let core = core_ffi::core()?;
        let raw = core
            .import(&kind, &text, base_dir.as_deref().unwrap_or(""))
            .map_err(|diags| format!("导入失败: {diags}"))?;
        serde_json::from_str(&raw).map_err(|e| format!("导入器产出的不是合法 GraphDoc: {e}"))
    })
    .await
}

/// 点云走二进制，绝不 JSON（ADR-0006）。布局见 `execution::encode_cloud`。
#[tauri::command]
pub async fn get_output_cloud(
    run_id: String,
    node_id: String,
    port: String,
    max_points: Option<u32>,
) -> Result<tauri::ipc::Response, String> {
    off_main(move || {
        let core = core_ffi::core()?;
        let view = core
            .output_cloud(&run_id, &node_id, &port, max_points.unwrap_or(2_000_000))
            .map_err(|e| e.to_string())?;
        Ok(tauri::ipc::Response::new(encode_cloud(&view)))
    })
    .await
}

#[tauri::command]
pub async fn get_output_profile(
    run_id: String,
    node_id: String,
    port: String,
) -> Result<tauri::ipc::Response, String> {
    off_main(move || {
        let core = core_ffi::core()?;
        let view = core
            .output_profile(&run_id, &node_id, &port, 0, 0)
            .map_err(|e| e.to_string())?;
        Ok(tauri::ipc::Response::new(
            crate::profile_wire::encode_profile(&view)?,
        ))
    })
    .await
}

/// 读一个磁盘上的点云文件（不属于任何一次运行）。编辑器的 2D 拖框要把模板云画在框底下，
/// 而那时 locate_template 多半还没跑过 —— 框没填好它根本过不了校验。
/// 相对路径按图文件所在目录解析，与图里的 path 参数同一口径。布局同 `get_output_cloud`。
#[tauri::command]
pub async fn load_cloud_file<R: Runtime>(
    app: tauri::AppHandle<R>,
    runs: tauri::State<'_, RunManager>,
    path: String,
    graph_path: Option<String>,
    max_points: Option<u32>,
) -> Result<tauri::ipc::Response, String> {
    let runs = runs.inner().clone();
    off_main(move || {
        let graph_path = resolve_opt(&host::config(&app), graph_path)?;
        let raw = PathBuf::from(&path);
        let file = if raw.is_absolute() {
            raw
        } else {
            let base = base_dir_of(graph_path.as_deref());
            if base.is_empty() {
                return Err(format!("{path} 是相对路径，图还没保存，不知道相对哪个目录"));
            }
            Path::new(&base).join(raw)
        };
        // 声明在 core 与 view 之前，最后才放掉
        let _aux = runs.aux_run();
        let core = core_ffi::core()?;
        let view = crate::cli::read_cloud_file(&core, &file, max_points.unwrap_or(500_000))?;
        Ok(tauri::ipc::Response::new(encode_cloud(&view)))
    })
    .await
}

/// 片段库里用户自己的那一部分：app data 下的 `snippets/` 与 `LYFLOW_SNIPPET_DIRS`
/// （分号分隔）里的每个 `*.lyflow-snippet.json`。算子包随附的片段在 manifest 的 snippets 段，不在这里。
#[derive(Serialize)]
pub struct SnippetScan {
    pub dirs: Vec<String>,
    pub snippets: Vec<serde_json::Value>,
    pub problems: Vec<String>,
}

pub fn snippet_dirs<R: Runtime>(app: &tauri::AppHandle<R>) -> Result<Vec<String>, String> {
    let dir = app_data_dir(app)?.join("snippets");
    let mut dirs = vec![dir.to_string_lossy().into_owned()];
    if let Ok(extra) = std::env::var("LYFLOW_SNIPPET_DIRS") {
        for d in extra.split(';').filter(|d| !d.is_empty()) {
            dirs.push(d.to_string());
        }
    }
    Ok(dirs)
}

/// 扫一组目录。只查文件形状的最低要求（是 JSON 对象、有 id / label / nodes）；
/// 算子缺失这类问题由编辑器在插入时按当前 manifest 说清楚。
pub fn scan_snippets(dirs: &[String]) -> SnippetScan {
    let mut snippets = Vec::new();
    let mut problems = Vec::new();
    for dir in dirs {
        let Ok(entries) = std::fs::read_dir(dir) else {
            continue;
        };
        let mut files: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.to_string_lossy().ends_with(".lyflow-snippet.json"))
            .collect();
        files.sort();
        for file in files {
            let parsed = std::fs::read_to_string(&file)
                .map_err(|e| e.to_string())
                .and_then(|t| {
                    serde_json::from_str::<serde_json::Value>(&t).map_err(|e| e.to_string())
                });
            match parsed {
                Ok(mut v)
                    if v["id"].is_string() && v["label"].is_string() && v["nodes"].is_array() =>
                {
                    v["source"] = serde_json::json!(file.to_string_lossy());
                    snippets.push(v);
                }
                Ok(_) => problems.push(format!("{}：缺 id / label / nodes", file.display())),
                Err(e) => problems.push(format!("{}：{e}", file.display())),
            }
        }
    }
    SnippetScan {
        dirs: dirs.to_vec(),
        snippets,
        problems,
    }
}

#[tauri::command]
pub fn list_snippets<R: Runtime>(app: tauri::AppHandle<R>) -> Result<SnippetScan, String> {
    Ok(scan_snippets(&snippet_dirs(&app)?))
}

const SLICE_LIMIT: u32 = 4_194_304;

fn clamp_slice(count: Option<u32>) -> u32 {
    match count {
        Some(0) | None => SLICE_LIMIT,
        Some(n) => n.min(SLICE_LIMIT),
    }
}

#[tauri::command]
pub async fn get_output_tensor(
    run_id: String,
    node_id: String,
    port: String,
    offset: Option<u64>,
    count: Option<u32>,
) -> Result<tauri::ipc::Response, String> {
    off_main(move || {
        let core = core_ffi::core()?;
        let view = core
            .output_tensor(
                &run_id,
                &node_id,
                &port,
                offset.unwrap_or(0),
                clamp_slice(count),
            )
            .map_err(|e| e.to_string())?;
        Ok(tauri::ipc::Response::new(encode_tensor(&view)))
    })
    .await
}

#[tauri::command]
pub async fn get_output_indices(
    run_id: String,
    node_id: String,
    port: String,
    offset: Option<u64>,
    count: Option<u32>,
) -> Result<tauri::ipc::Response, String> {
    off_main(move || {
        let core = core_ffi::core()?;
        let view = core
            .output_indices(
                &run_id,
                &node_id,
                &port,
                offset.unwrap_or(0),
                clamp_slice(count),
            )
            .map_err(|e| e.to_string())?;
        Ok(tauri::ipc::Response::new(encode_indices(&view)))
    })
    .await
}

/// 一次图像请求最多带多少字节的像素（与张量切片的 4M 个 f32 同一个量级）。
const IMAGE_BYTES_LIMIT: usize = 16 * 1024 * 1024;

/// 图像：`level` 级、从 `row` 起 `rows` 行（缺省 / 0 = 到底）。超过 16 MB 就少给几行 ——
/// 帧头里的 row_count 是实际给的，前端据此接着要下一段（docs/http-transport.md「图像」）。
#[tauri::command]
pub async fn get_output_image(
    run_id: String,
    node_id: String,
    port: String,
    level: Option<u32>,
    row: Option<u32>,
    rows: Option<u32>,
) -> Result<tauri::ipc::Response, String> {
    off_main(move || {
        Ok(tauri::ipc::Response::new(output_image_payload(
            &run_id,
            &node_id,
            &port,
            level.unwrap_or(0),
            row.unwrap_or(0),
            rows.unwrap_or(0),
        )?))
    })
    .await
}

/// 取一段图像并编码成 LYIM 载荷，按 16 MB 收行数。
fn output_image_payload(
    run_id: &str,
    node_id: &str,
    port: &str,
    level: u32,
    row: u32,
    rows: u32,
) -> Result<Vec<u8>, String> {
    let core = core_ffi::core()?;
    let view = core
        .output_image(run_id, node_id, port, level, row, rows)
        .map_err(|e| e.to_string())?;
    let row_bytes = view.row_bytes().max(1) as usize;
    let fit = (IMAGE_BYTES_LIMIT / row_bytes).max(1) as u32;
    if view.row_count() <= fit {
        return Ok(encode_image(&view));
    }
    drop(view);
    let clipped = core
        .output_image(run_id, node_id, port, level, row, fit)
        .map_err(|e| e.to_string())?;
    Ok(encode_image(&clipped))
}

/// 写一段二进制到磁盘。3D 视图导出 PNG 与「把结果另存」都走它 ——
/// 装 fs 插件要开一整片 ACL，而前端真正需要的只有「写用户刚选的那个文件」。
#[tauri::command]
pub async fn write_file_bytes<R: Runtime>(
    app: tauri::AppHandle<R>,
    path: String,
    contents: Vec<u8>,
) -> Result<(), String> {
    off_main(move || {
        let target = host::resolve_path(&host::config(&app), &path)?;
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
        }
        std::fs::write(&target, contents)
            .map_err(|e| format!("写入 {} 失败: {e}", target.display()))
    })
    .await
}

// ---- 库算子目录（ADR-0010）

#[derive(Serialize, Clone)]
pub struct LibraryStatus {
    /// 扫描过的目录，第一个是 app data 下的默认库。
    pub dirs: Vec<String>,
    pub count: usize,
    pub problems: Vec<String>,
}

/// 默认库目录：app data 下的 `library/`。设置里的额外目录排在它后面。
/// 宿主在 `HostConfig::library_dirs` 里给了清单时以它为准（连 app data 都不碰 ——
/// 外部宿主的 app data 是它自己的标识符，往里塞一个 LyFlow 的 library/ 很唐突）。
pub fn library_dirs<R: Runtime>(app: &tauri::AppHandle<R>) -> Result<Vec<String>, String> {
    if let Some(dirs) = host::config(app).library_dirs.as_ref() {
        return Ok(dirs
            .iter()
            .map(|d| d.to_string_lossy().into_owned())
            .collect());
    }
    let app_data = app_data_dir(app)?;
    let dir = app_data.join("library");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建 {} 失败: {e}", dir.display()))?;
    // 默认目录 → 设置界面加的（library-dirs.json，CLI 读同一个文件）→ 环境变量 LYFLOW_LIBRARY_DIRS
    Ok(library_settings::compose(
        &dir.to_string_lossy(),
        &library_settings::read_extra(&app_data),
        &library_settings::env_dirs(),
    ))
}

/// app data 目录：设了 `LYFLOW_APP_DATA_DIR`（见 library_settings）时用它，否则是 Tauri 按 identifier 算出的系统位置。
fn app_data_dir<R: Runtime>(app: &tauri::AppHandle<R>) -> Result<PathBuf, String> {
    if let Some(dir) = library_settings::app_data_override() {
        return Ok(dir);
    }
    app.path()
        .app_data_dir()
        .map_err(|e| format!("拿不到 app data 目录: {e}"))
}

/// 库目录的设置（设置界面用）。宿主经 HostConfig 整个指定了目录时只读。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibrarySettings {
    /// 「保存到库」写进的那个目录（app data 下的 library/）。
    pub default_dir: String,
    /// 设置里加的目录（可增删）。
    pub extra_dirs: Vec<String>,
    /// 环境变量 LYFLOW_LIBRARY_DIRS 里的目录（只读，界面上标出来）。
    pub env_dirs: Vec<String>,
    /// false = 目录由宿主配置，这里改不了。
    pub editable: bool,
}

#[tauri::command]
pub fn get_library_settings<R: Runtime>(
    app: tauri::AppHandle<R>,
) -> Result<LibrarySettings, String> {
    if let Some(dirs) = host::config(&app).library_dirs.as_ref() {
        let mut all = dirs.iter().map(|d| d.to_string_lossy().into_owned());
        return Ok(LibrarySettings {
            default_dir: all.next().unwrap_or_default(),
            extra_dirs: all.collect(),
            env_dirs: Vec::new(),
            editable: false,
        });
    }
    let app_data = app_data_dir(&app)?;
    Ok(LibrarySettings {
        default_dir: app_data.join("library").to_string_lossy().into_owned(),
        extra_dirs: library_settings::read_extra(&app_data),
        env_dirs: library_settings::env_dirs(),
        editable: true,
    })
}

/// 写设置里的额外目录并立刻重扫（设置界面「添加 / 删除」）。拿回新 manifest，与 refresh_library 同形。
/// 三个库命令都是 async：重扫要等被抢占的运行退出，那可能是一个停不下来的算子（`rescan_library_paused`）。
#[tauri::command]
pub async fn set_library_dirs<R: Runtime>(
    app: tauri::AppHandle<R>,
    runs: tauri::State<'_, RunManager>,
    extra_dirs: Vec<String>,
) -> Result<LibraryRefresh, String> {
    if host::config(&app).library_dirs.is_some() {
        return Err("库目录由宿主配置（HostConfig.library_dirs），在这里改不了".into());
    }
    library_settings::write_extra(&app_data_dir(&app)?, &extra_dirs)?;
    let runs = runs.inner().clone();
    off_main(move || rescan_library_paused(&app, &runs)).await
}

/// 在 Tauri 的阻塞线程池上跑：同步命令在主线程上执行，在那里等一个停不下来的算子，
/// 整个窗口就跟着卡（ADR-0027：运行卡在 3 s 的算子里时「重扫库目录」让最轻的 IPC 等了 2.9 s）。
/// 调 core、读写图与结果数据的命令都走它；`run_graph` / `cancel_run` 留在主线程，靠它按发起顺序回复。
async fn off_main<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| format!("后台任务没跑完: {e}"))?
}

#[derive(Default)]
struct LibraryScan {
    readable_dirs: Vec<String>,
    files: Vec<(PathBuf, u64, Option<std::time::SystemTime>)>,
    problems: Vec<String>,
}

static LAST_SCAN: Mutex<Option<LibraryScan>> = Mutex::new(None);

fn last_scan() -> std::sync::MutexGuard<'static, Option<LibraryScan>> {
    LAST_SCAN.lock().unwrap_or_else(|e| e.into_inner())
}

fn inspect_library_dirs(dirs: &[String]) -> LibraryScan {
    let mut scan = LibraryScan::default();
    for dir in dirs {
        let entries = match std::fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(e) => {
                scan.problems.push(format!(
                    "打不开库目录 {dir}，里面的库算子没有加载: {e}。能访问之后点「重扫」；不再用它就从库目录里去掉"
                ));
                continue;
            }
        };
        scan.readable_dirs.push(dir.clone());
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.to_string_lossy().ends_with(".lyflow-op.json") {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.is_file() {
                scan.files.push((path, meta.len(), meta.modified().ok()));
            }
        }
    }
    scan.files.sort();
    scan
}

/// 库目录自上一次重扫以来有没有变过。存库、手动重扫都是先写盘再扫，
/// 400 ms 之后 watcher 还会为同一次写盘再来一遍 —— 那一遍什么都换不来，
/// 却会把这 400 ms 里刚开跑的 run 停掉。
pub fn library_changed_since_scan(dirs: &[String]) -> bool {
    let now = inspect_library_dirs(dirs);
    last_scan()
        .as_ref()
        .is_none_or(|scan| scan.files != now.files || scan.readable_dirs != now.readable_dirs)
}

/// 在 setup 返回前占好窗口。库和 Python 分两次占窗口会取消刚从队列里开跑的运行。
pub(crate) fn start_catalogs<R: Runtime>(app: &tauri::AppHandle<R>) {
    let Some(runs) = app.try_state::<RunManager>() else {
        return;
    };
    let mut paused = runs.pause(PauseMode::KeepResults);
    let app = app.clone();
    std::thread::spawn(move || {
        paused.drain();
        if load_catalogs(&app, |error| eprintln!("{error}")) {
            match manifest_value() {
                Ok(manifest) => crate::watcher::emit_manifest_updated(
                    &app,
                    core_ffi::generation(),
                    manifest.as_ref().clone(),
                ),
                Err(e) => eprintln!("读取算子清单失败: {e}"),
            }
        }
    });
}

/// 启动和 DLL 换代都在各自的维护窗口内调用。任一来源不可用时仍加载另一方。
pub(crate) fn load_catalogs<R: Runtime>(
    app: &tauri::AppHandle<R>,
    report: impl Fn(String),
) -> bool {
    let mut changed = false;
    match rescan_library(app) {
        Ok(status) => {
            changed = status.count > 0;
            for problem in status.problems {
                eprintln!("库算子: {problem}");
            }
        }
        Err(e) => eprintln!("库算子目录不可用: {e}"),
    }
    match python_config(app) {
        Ok(config) if !config.executable.is_empty() => match apply_python_catalog(&config) {
            Ok(_) => changed = true,
            Err(e) => report(format!("Python 节点: {e}")),
        },
        Ok(_) => {}
        Err(e) => report(format!("Python 节点: {e}")),
    }
    changed
}

/// 维护窗口里的重扫（ADR-0027）：停下运行、等它们退出、重扫并取新 manifest、恢复 ——
/// 窗口里发起的运行排着队，恢复后按最新的那个开跑。
///
/// 等的可能是一个停不下来的算子或连不上的网络盘，所以**不在主线程上调**
/// （库命令经 `off_main`，watcher 在自己的线程上）。
pub fn rescan_library_paused<R: Runtime>(
    app: &tauri::AppHandle<R>,
    runs: &RunManager,
) -> Result<LibraryRefresh, String> {
    let dirs = library_dirs(app)?;
    let mut paused = runs.pause(PauseMode::KeepResults);
    paused.drain();
    rescan_in_window(dirs)
}

/// 按当前配置的库目录重扫。调用方已持有维护窗口。
pub fn rescan_library<R: Runtime>(app: &tauri::AppHandle<R>) -> Result<LibraryStatus, String> {
    rescan_library_dirs(library_dirs(app)?)
}

/// 重扫并取新 manifest。只在维护窗口里调：放掉窗口之后再取，就可能撞上下一次重扫。
fn rescan_in_window(dirs: Vec<String>) -> Result<LibraryRefresh, String> {
    let status = rescan_library_dirs(dirs)?;
    Ok(LibraryRefresh {
        status,
        manifest: manifest_value()?.as_ref().clone(),
    })
}

/// 重扫这几个目录、替换全部库算子（不碰运行）。调用方在维护窗口里，此刻没有运行握着算子描述；
/// 别的线程上的 validate / plan / manifest 由 core 的注册表锁挡开。
pub fn rescan_library_dirs(dirs: Vec<String>) -> Result<LibraryStatus, String> {
    // 扫之前取：扫的途中文件又变了的话，记下的是旧样子，watcher 会再扫一遍
    let mut scan = inspect_library_dirs(&dirs);
    let core = core_ffi::core()?;
    // 不让引擎持有注册表写锁时再等一次离线目录的超时。
    scan.problems.extend(
        core.set_library_dirs(&scan.readable_dirs)
            .map_err(|e| e.to_string())?,
    );
    let problems = scan.problems.clone();
    *last_scan() = Some(scan);
    // 算子集合变了，缓存的 manifest 立刻作废
    invalidate_manifest();
    Ok(LibraryStatus {
        dirs,
        count: core.library_count(),
        problems,
    })
}

#[tauri::command]
pub async fn get_library_status<R: Runtime>(
    app: tauri::AppHandle<R>,
    runs: tauri::State<'_, RunManager>,
) -> Result<LibraryStatus, String> {
    let runs = runs.inner().clone();
    off_main(move || {
        // 正在扫就等它扫完：个数和问题出自同一次扫描，启动后第一次来问也不会拿到扫之前的空状态
        let _aux = runs.aux_run();
        let dirs = library_dirs(&app)?;
        let core = core_ffi::core()?;
        Ok(LibraryStatus {
            dirs,
            count: core.library_count(),
            problems: last_scan()
                .as_ref()
                .map_or_else(Vec::new, |scan| scan.problems.clone()),
        })
    })
    .await
}

/// 库算子 `lib.<id>` 的定义：库文件原样去掉 `id`，形状同图文档里的 `subgraphs.<id>`。
/// 编辑器「展开为内联子图」直接写进 doc（docs/library-inline-plan.md）。找不到返回 null。
#[tauri::command]
pub async fn get_library_definition(op_id: String) -> Result<Option<serde_json::Value>, String> {
    off_main(move || library_definition(&op_id)).await
}

#[derive(Serialize)]
pub struct LibraryRefresh {
    pub status: LibraryStatus,
    pub manifest: serde_json::Value,
}

#[tauri::command]
pub async fn refresh_library<R: Runtime>(
    app: tauri::AppHandle<R>,
    runs: tauri::State<'_, RunManager>,
) -> Result<LibraryRefresh, String> {
    let runs = runs.inner().clone();
    off_main(move || rescan_library_paused(&app, &runs)).await
}

#[derive(Deserialize)]
pub struct LibraryMeta {
    pub id: String,
    #[serde(default)]
    pub overwrite: bool,
    #[serde(default)]
    pub category: String,
    #[serde(default)]
    pub keywords: Vec<String>,
    #[serde(default)]
    pub version: Option<String>,
}

/// 把 doc 里的一个子图存成库文件。文件名就是 `<id>.lyflow-op.json`。
/// 已注册的同 id 库算子由编辑器按 manifest 先问用户；这里只覆盖问过的那一份（`check_library_overwrite`）。
/// 引擎没采用写出的文件时撤回并报错：留着它，界面报了成功却没有这个算子，改好后用同一个 id 又存不进去。
#[tauri::command]
pub async fn save_as_library<R: Runtime>(
    app: tauri::AppHandle<R>,
    runs: tauri::State<'_, RunManager>,
    doc: GraphDoc,
    subgraph_id: String,
    meta: LibraryMeta,
) -> Result<LibraryStatus, String> {
    let dirs = library_dirs(&app)?;
    let root = PathBuf::from(dirs.first().ok_or("没有可写的库目录")?);
    let runs = runs.inner().clone();
    let op_id = format!("lib.{}", meta.id);
    let confirmed = if meta.overwrite {
        library_definition(&op_id)?
    } else {
        None
    };
    off_main(move || {
        let (file, text) = library_file(&root, &doc, &subgraph_id, meta)?;
        // 该拒绝的在停掉运行之前就拒绝；等窗口期间库和文件都可能变，进了窗口再查一遍
        check_library_overwrite(&file, &op_id, confirmed.as_ref())?;

        // 写盘、重扫、撤回在同一个窗口里：中间不会有运行开跑，watcher 也不会拿没被采用的文件去重扫
        let mut paused = runs.pause(PauseMode::KeepResults);
        paused.drain();
        let previous = check_library_overwrite(&file, &op_id, confirmed.as_ref())?;
        crate::patch::write_atomic(&file, &text)?;
        let saved = rescan_in_window(dirs.clone()).and_then(|refresh| {
            // 引擎不采用一个文件时，问题里写着它的路径。只看注册没注册不够：
            // 默认目录里排在前面的另一个文件写着同一个 id 时，注册的是那一份
            let status = refresh.status;
            let path = file.to_string_lossy();
            let mut why = status.problems.clone();
            why.retain(|p| p.contains(&*path));
            if why.is_empty() {
                if library_definition(&op_id)?.is_some() {
                    return Ok(status);
                }
                why = status.problems;
            }
            Err(format!(
                "引擎没有采用写出的库文件：{}。改好子图再保存；报 id 重复时，是默认库目录里另一个文件已经写着这个 id，\
                 换一个 id 或先移走那个文件",
                why.join("；")
            ))
        });
        saved.map_err(|why| {
            let undone = match &previous {
                Some(text) => crate::patch::write_atomic(&file, text),
                None => std::fs::remove_file(&file)
                    .map_err(|e| format!("删除 {} 失败: {e}", file.display())),
            };
            match undone.and_then(|()| rescan_in_window(dirs).map(drop)) {
                Ok(()) => format!("没有保存到库，库目录已恢复原样。{why}"),
                Err(e) => format!("没有保存到库，恢复库目录也失败了（{e}）。{why}"),
            }
        })
    })
    .await
}

fn library_definition(op_id: &str) -> Result<Option<serde_json::Value>, String> {
    let def = core_ffi::core()?.library_definition(op_id);
    def.map_err(|e| e.to_string())?
        .map(|text| core_ffi::parse_core_json(&text, "库定义"))
        .transpose()
}

/// 能不能写进 `file`；能写时返回它现在的内容，没有这个文件是 None。`confirmed` 是用户确认覆盖的那份定义。
/// 库里换成了别的定义、或者 `file` 不是库里注册的那份（同 id 的来自别的目录时，用户没被问过这个文件），都不覆盖。
fn check_library_overwrite(
    file: &Path,
    op_id: &str,
    confirmed: Option<&serde_json::Value>,
) -> Result<Option<String>, String> {
    let current = library_definition(op_id)?;
    if let Some(def) = &current
        && !confirmed.is_some_and(|confirmed| same_json(def, confirmed))
    {
        return Err(format!(
            "库里的 {op_id} 刚刚变了，没有覆盖它。再保存一次会先问要不要覆盖，或者换一个 id"
        ));
    }
    let text = match std::fs::read_to_string(file) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("读不出 {}，没有覆盖它: {e}", file.display())),
    };
    if current.is_some_and(|def| is_library_source(&text, op_id, &def)) {
        return Ok(Some(text));
    }
    Err(format!(
        "{} 已经存在，但它不是库里注册的 {op_id}（可能刚放进来或刚改过还没扫到、内容有误、里面写的是别的 id，\
         或者库里那份来自别的目录），没有覆盖它。先在工具栏「库 ▾」里点「重扫」再保存；还是这样就换一个 id，\
         或者把这个文件移走",
        file.display()
    ))
}

/// `<id>.lyflow-op.json` 的内容就是库里注册的 `op_id`：id 对得上，其余与定义（引擎只去掉了 `id`）相同。
fn is_library_source(text: &str, op_id: &str, def: &serde_json::Value) -> bool {
    let text = text.trim_start_matches('\u{feff}');
    let Ok(mut body) = serde_json::from_str::<serde_json::Value>(text) else {
        return false;
    };
    // 没写 id 时引擎用文件名，那就是 op_id
    let id = body.as_object_mut().and_then(|o| o.remove("id"));
    id.is_none_or(|id| id == "" || op_id.strip_prefix("lib.") == id.as_str())
        && same_json(&body, def)
}

/// 两份 JSON 内容相同。引擎转存浮点数、这里再读回来，都可能差最后一位，差几个 ULP 算同一个数。
fn same_json(a: &serde_json::Value, b: &serde_json::Value) -> bool {
    use serde_json::Value;
    match (a, b) {
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same_json(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(key, a)| b.get(key).is_some_and(|b| same_json(a, b)))
        }
        (Value::Number(x), Value::Number(y)) if x.is_f64() && y.is_f64() => {
            let (x, y) = (
                x.as_f64().unwrap_or(f64::NAN),
                y.as_f64().unwrap_or(f64::NAN),
            );
            (x - y).abs() <= 4.0 * f64::EPSILON * x.abs().max(y.abs())
        }
        _ => a == b,
    }
}

/// 把子图拼成自包含的库文件，返回写到哪里和内容，不写盘。
fn library_file(
    root: &Path,
    doc: &GraphDoc,
    subgraph_id: &str,
    meta: LibraryMeta,
) -> Result<(PathBuf, String), String> {
    if meta.id.trim().is_empty() {
        return Err("库算子的 id 不能为空".into());
    }
    if !meta
        .id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.')
    {
        return Err("库算子的 id 只能用字母、数字、下划线、短横线和点".into());
    }
    let def = doc
        .subgraphs
        .get(subgraph_id)
        .ok_or_else(|| format!("doc 里没有子图 {subgraph_id}"))?
        .clone();
    // 库文件是自包含的：里面再引用别的子图就没人解得开了
    if let Some(nodes) = def.get("nodes").and_then(|n| n.as_array()) {
        for n in nodes {
            if let Some(op) = n.get("op").and_then(|o| o.as_str())
                && op.starts_with("sub:")
            {
                return Err(format!(
                    "子图里还嵌着 {op}，库文件必须自包含 —— 先把内层也保存到库，或者解散它"
                ));
            }
        }
    }

    let mut body = def;
    if let Some(obj) = body.as_object_mut() {
        obj.insert("id".into(), serde_json::json!(meta.id));
        obj.insert(
            "version".into(),
            serde_json::json!(meta.version.unwrap_or_else(|| "1.0.0".into())),
        );
        if !meta.category.is_empty() {
            obj.insert("category".into(), serde_json::json!(meta.category));
        }
        if !meta.keywords.is_empty() {
            obj.insert("keywords".into(), serde_json::json!(meta.keywords));
        }
    }

    let file = root.join(format!("{}.lyflow-op.json", meta.id));
    let mut text = serde_json::to_string_pretty(&body).map_err(|e| e.to_string())?;
    text.push('\n');
    Ok((file, text))
}

// ---- 最近文件与备份

/// 备份文件名：`<file>~`。编辑器的老约定，一眼看得出是什么，也不会被
/// `*.lyflow.json` 的通配符扫到。
fn backup_path(path: &Path) -> PathBuf {
    PathBuf::from(format!("{}~", path.display()))
}

fn modified_ms(path: &Path) -> Option<u64> {
    let meta = std::fs::metadata(path).ok()?;
    let t = meta.modified().ok()?;
    Some(t.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as u64)
}

#[derive(Serialize, Deserialize, Clone)]
pub struct RecentEntry {
    pub path: String,
    /// 毫秒时间戳，前端按它排序与显示。
    #[serde(rename = "openedAt")]
    pub opened_at: u64,
}

fn recent_file<R: Runtime>(app: &tauri::AppHandle<R>) -> Result<PathBuf, String> {
    let dir = app_data_dir(app)?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建 {} 失败: {e}", dir.display()))?;
    Ok(dir.join("recent.json"))
}

/// 最多 10 条。读不出来就当空列表 —— 最近文件坏了不该拦住用户开 app。
#[tauri::command]
pub fn get_recent_files<R: Runtime>(app: tauri::AppHandle<R>) -> Vec<RecentEntry> {
    let Ok(path) = recent_file(&app) else {
        return Vec::new();
    };
    std::fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str::<Vec<RecentEntry>>(&t).ok())
        .unwrap_or_default()
}

#[tauri::command]
pub fn push_recent_file<R: Runtime>(
    app: tauri::AppHandle<R>,
    path: String,
) -> Result<Vec<RecentEntry>, String> {
    let mut list = get_recent_files(app.clone());
    list.retain(|e| e.path != path);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    list.insert(
        0,
        RecentEntry {
            path,
            opened_at: now,
        },
    );
    list.truncate(10);
    let file = recent_file(&app)?;
    std::fs::write(
        &file,
        serde_json::to_string_pretty(&list).map_err(|e| e.to_string())?,
    )
    .map_err(|e| format!("写入 {} 失败: {e}", file.display()))?;
    Ok(list)
}

/// 定时备份。只在有文件路径时才有意义 —— 没存过盘的图没有 `<file>~` 可写。
/// 与 `discard_backup` 一样同步执行：两者在主线程上按发起顺序完成，保存或丢弃之后
/// 不会再被一次迟到的定时备份重新写出。
#[tauri::command]
pub fn write_backup<R: Runtime>(
    app: tauri::AppHandle<R>,
    path: String,
    doc: GraphDoc,
) -> Result<(), String> {
    write_backup_at(&host::resolve_path(&host::config(&app), &path)?, &doc)
}

/// `write_backup` 去掉 Tauri 那一层。
fn write_backup_at(path: &Path, doc: &GraphDoc) -> Result<(), String> {
    let text = serde_json::to_string(doc).map_err(|e| e.to_string())?;
    crate::patch::write_atomic(&backup_path(path), &text)
}

#[derive(Serialize)]
pub struct BackupStatus {
    pub exists: bool,
    /// 备份比正文新 —— 上次是崩溃或强杀退出的，值得问一句要不要恢复。
    pub newer: bool,
    #[serde(rename = "backupModified")]
    pub backup_modified: Option<u64>,
    #[serde(rename = "fileModified")]
    pub file_modified: Option<u64>,
}

#[tauri::command]
pub fn backup_status<R: Runtime>(
    app: tauri::AppHandle<R>,
    path: String,
) -> Result<BackupStatus, String> {
    let path = host::resolve_path(&host::config(&app), &path)?;
    let backup = backup_path(&path);
    let backup_modified = modified_ms(&backup);
    let file_modified = modified_ms(&path);
    Ok(BackupStatus {
        exists: backup_modified.is_some(),
        newer: match (backup_modified, file_modified) {
            (Some(b), Some(f)) => b > f + 1000,
            (Some(_), None) => true,
            _ => false,
        },
        backup_modified,
        file_modified,
    })
}

#[tauri::command]
pub async fn read_backup<R: Runtime>(
    app: tauri::AppHandle<R>,
    path: String,
) -> Result<LoadedGraph, String> {
    off_main(move || {
        load_graph_at(&backup_path(&host::resolve_path(
            &host::config(&app),
            &path,
        )?))
    })
    .await
}

/// 没存过盘的图的定时备份放在哪：`<app data>/untitled.lyflow.json`。这个文件本身从不存在，备份写的是
/// 它旁边的 `~` —— 于是 write_backup / backup_status / read_backup / discard_backup 原样能用，「备份在、
/// 正文不在」天然就是「备份比正文新」。同时开两个窗口、都在画没存过的图时只留后写的那一份。
#[tauri::command]
pub fn untitled_backup_path<R: Runtime>(app: tauri::AppHandle<R>) -> Result<String, String> {
    let dir = app_data_dir(&app)?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建 {} 失败: {e}", dir.display()))?;
    Ok(dir
        .join("untitled.lyflow.json")
        .to_string_lossy()
        .into_owned())
}

/// 示例副本放在「文档/LyFlow/示例」下；设了 LYFLOW_APP_DATA_DIR（测试、隔离运行）时放在它下面，不碰用户的文档目录。
fn examples_target<R: Runtime>(app: &tauri::AppHandle<R>) -> Result<PathBuf, String> {
    if let Some(dir) = library_settings::app_data_override() {
        return Ok(dir.join("examples"));
    }
    app.path()
        .document_dir()
        .map(|dir| dir.join("LyFlow").join("示例"))
        .map_err(|e| format!("拿不到文档目录: {e}"))
}

#[tauri::command]
pub fn list_examples<R: Runtime>(
    app: tauri::AppHandle<R>,
) -> Result<Vec<crate::examples::ExampleInfo>, String> {
    crate::examples::list(&crate::examples::bundled_dir(), &examples_target(&app)?)
}

#[tauri::command]
pub fn open_example<R: Runtime>(
    app: tauri::AppHandle<R>,
    id: String,
    reset: bool,
) -> Result<String, String> {
    crate::examples::copy(
        &crate::examples::bundled_dir(),
        &examples_target(&app)?,
        &id,
        reset,
    )
}

#[tauri::command]
pub fn discard_backup<R: Runtime>(app: tauri::AppHandle<R>, path: String) -> Result<(), String> {
    let backup = backup_path(&host::resolve_path(&host::config(&app), &path)?);
    match std::fs::remove_file(&backup) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("删除 {} 失败: {e}", backup.display())),
    }
}

// ---- 配方
//
// 规则（格式、目录、规格摘要、失配）只有 recipe.rs 一份，编辑器经 `recipe_rules` 调；
// 下面五个命令只管读写与路径约束 —— 前端能调到的只有这几种文件，任意路径读写口不开：
// - 配方目录（名字以 `.recipes` 结尾的目录，图文件旁边的 `<图名>.recipes/`）里的
//   `*.lyflow-recipe.json`、`index.json`、`autosave~.json`：读、写、删；`*.lyflow-recipe.json` 之间改名；
// - 任意位置的 `*.lyflow-recipe.json`：读（导入）、写（导出，路径是用户在对话框里选的）。
// 路径一律要绝对路径、不许有 `..`。

const RECIPE_DIR_SUFFIX: &str = ".recipes";

/// 配方规则：解析、序列化配方文件与 index.json，算失配报告与配方目录。纯计算，不碰盘。
#[tauri::command]
pub fn recipe_rules(request: recipe::RulesRequest) -> serde_json::Value {
    recipe::rules(request)
}

/// SceneSpec 渲染成 SVG（docs/http-transport.md「SceneSpec 渲染」）。渲染只有 scene 模块一份，编辑器经它取图。
#[tauri::command]
pub async fn render_svg(request: crate::scene::RenderRequest) -> Result<String, String> {
    off_main(move || request.svg()).await
}

#[derive(Serialize, Debug)]
pub struct RecipeDirEntry {
    pub name: String,
    pub modified: Option<u64>,
}

#[derive(Serialize, Debug)]
pub struct RecipeDirListing {
    pub exists: bool,
    pub files: Vec<RecipeDirEntry>,
}

fn ends_with_ci(s: &str, suffix: &str) -> bool {
    s.len() > suffix.len() && s.to_lowercase().ends_with(suffix)
}

fn is_recipe_file_name(name: &str) -> bool {
    recipe::recipe_stem(name).is_some()
}

/// 目录里除了配方文件之外认的两个：索引与自动备份。
fn is_recipe_aux_name(name: &str) -> bool {
    name.eq_ignore_ascii_case(RECIPE_INDEX) || name.eq_ignore_ascii_case(RECIPE_AUTOSAVE)
}

fn is_recipe_dir(dir: &Path) -> bool {
    dir.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| ends_with_ci(n, RECIPE_DIR_SUFFIX))
}

fn plain_absolute(raw: &str) -> Result<PathBuf, String> {
    let p = PathBuf::from(raw);
    if !p.is_absolute() {
        return Err(format!("配方文件要给绝对路径：{raw}"));
    }
    if p.components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(format!("路径里不能有 ..：{raw}"));
    }
    Ok(p)
}

#[derive(Clone, Copy, PartialEq)]
enum RecipeAccess {
    /// 读、写：配方目录里的三种文件，或任意位置的配方文件（导入 / 导出）。
    ReadWrite,
    /// 删、改名：只在配方目录里。
    InDir,
}

fn check_recipe_path(raw: &str, access: RecipeAccess) -> Result<PathBuf, String> {
    let p = plain_absolute(raw)?;
    let name = p
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| format!("不是文件路径：{raw}"))?;
    let in_dir = p.parent().is_some_and(is_recipe_dir);
    let ok = match access {
        RecipeAccess::ReadWrite => {
            is_recipe_file_name(name) || (in_dir && is_recipe_aux_name(name))
        }
        RecipeAccess::InDir => in_dir && (is_recipe_file_name(name) || is_recipe_aux_name(name)),
    };
    if ok {
        Ok(p)
    } else {
        Err(format!(
            "这里只能读写配方文件（*{RECIPE_EXT}，或 *{RECIPE_DIR_SUFFIX}/ 里的 {RECIPE_INDEX}、{RECIPE_AUTOSAVE}）：{raw}"
        ))
    }
}

/// 列配方目录。目录还不存在不是错误（图旁边从没建过配方）。
#[tauri::command]
pub fn list_recipe_dir(dir: String) -> Result<RecipeDirListing, String> {
    let p = plain_absolute(&dir)?;
    if !is_recipe_dir(&p) {
        return Err(format!(
            "不是配方目录（名字要以 {RECIPE_DIR_SUFFIX} 结尾）：{dir}"
        ));
    }
    if !p.is_dir() {
        return Ok(RecipeDirListing {
            exists: false,
            files: Vec::new(),
        });
    }
    let mut files = Vec::new();
    for entry in std::fs::read_dir(&p).map_err(|e| format!("读目录 {dir} 失败: {e}"))? {
        let entry = entry.map_err(|e| e.to_string())?;
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if !(is_recipe_file_name(&name) || is_recipe_aux_name(&name)) {
            continue;
        }
        if !entry.file_type().is_ok_and(|t| t.is_file()) {
            continue;
        }
        files.push(RecipeDirEntry {
            modified: modified_ms(&entry.path()),
            name,
        });
    }
    files.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(RecipeDirListing {
        exists: true,
        files,
    })
}

#[tauri::command]
pub fn read_recipe_file(path: String) -> Result<String, String> {
    let p = check_recipe_path(&path, RecipeAccess::ReadWrite)?;
    std::fs::read_to_string(&p).map_err(|e| format!("读取 {path} 失败: {e}"))
}

/// 写配方文件。先确认是一个 JSON 对象（格式由编辑器定，这里只挡住明显写坏的），
/// 再写到同目录的临时文件、改名覆盖 —— 写到一半断电不会留下半截配方。
#[tauri::command]
pub fn write_recipe_file(path: String, text: String) -> Result<(), String> {
    let p = check_recipe_path(&path, RecipeAccess::ReadWrite)?;
    let value: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("{path} 的内容不是合法 JSON: {e}"))?;
    if !value.is_object() {
        return Err(format!("{path} 的内容应当是一个 JSON 对象"));
    }
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    let tmp = PathBuf::from(format!("{}.tmp~", p.to_string_lossy()));
    std::fs::write(&tmp, text).map_err(|e| format!("写入 {} 失败: {e}", tmp.display()))?;
    std::fs::rename(&tmp, &p).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("写入 {path} 失败: {e}")
    })
}

#[tauri::command]
pub fn delete_recipe_file(path: String) -> Result<(), String> {
    let p = check_recipe_path(&path, RecipeAccess::InDir)?;
    match std::fs::remove_file(&p) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("删除 {path} 失败: {e}")),
    }
}

/// 同一个配方目录里改名。目标已经存在时拒绝（只差大小写的改名除外：Windows 上那是同一个文件）。
#[tauri::command]
pub fn rename_recipe_file(from: String, to: String) -> Result<(), String> {
    let a = check_recipe_path(&from, RecipeAccess::InDir)?;
    let b = check_recipe_path(&to, RecipeAccess::InDir)?;
    let names_ok = a
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(is_recipe_file_name)
        && b.file_name()
            .and_then(|n| n.to_str())
            .is_some_and(is_recipe_file_name);
    if !names_ok {
        return Err("只有配方文件（*.lyflow-recipe.json）能改名".into());
    }
    if a.parent() != b.parent() {
        return Err(format!("改名只能在同一个配方目录里：{from} → {to}"));
    }
    let case_only = from.to_lowercase() == to.to_lowercase();
    if b.exists() && !case_only {
        return Err(format!("{to} 已经存在"));
    }
    std::fs::rename(&a, &b).map_err(|e| format!("改名 {from} → {to} 失败: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// watcher 跳过「已经扫过的那次写盘」全靠它：只认库文件，增、删、改都看得出来。
    #[test]
    fn library_fingerprint_sees_add_change_and_delete() {
        let tmp = tempfile::Builder::new()
            .prefix("lyflow-lib-fp-")
            .tempdir()
            .unwrap();
        let dir = tmp.path();
        let dirs = vec![dir.to_string_lossy().into_owned()];
        let look = || inspect_library_dirs(&dirs).files;
        let empty = look();
        assert!(empty.is_empty());

        std::fs::write(dir.join("notes.txt"), "x").unwrap();
        assert_eq!(look(), empty, "不是库文件的不算");

        let file = dir.join("a.lyflow-op.json");
        std::fs::write(&file, "{}").unwrap();
        let one = look();
        assert_eq!(one.len(), 1);
        assert_eq!(look(), one, "没动就一样");

        std::fs::write(&file, "{ }").unwrap();
        assert_ne!(look(), one, "内容变了");

        std::fs::remove_file(&file).unwrap();
        assert_eq!(look(), empty, "删掉了");
    }

    /// 存盘再读回：节点、边、参数与 ui 原样回来，17 位有效数字的浮点数一位不差，存成可 diff 的 pretty JSON；
    /// 带完整规格的图参数与老格式的图参数一个字段都不丢、键顺序不变；结构坏了的图不写盘；
    /// 保存图、备份覆盖已有文件时都是整份替换。
    #[test]
    fn graph_survives_a_save_load_roundtrip() {
        let tmp = tempfile::Builder::new()
            .prefix("lyflow-test-roundtrip-")
            .tempdir()
            .unwrap();
        let path = tmp.path().join("roundtrip").join("g.lyflow.json");

        let raw = r#"{
            "schemaVersion": 1,
            "id": "01J8XQZ4K7N3M2R5V8W1YB6TCD",
            "name": "roundtrip",
            "nodes": [
                {"id": "n1", "op": "io.load_pcd", "opVersion": "1.0.0",
                 "params": {"path": "a.pcd"},
                 "ui": {"position": {"x": 0, "y": 0}}},
                {"id": "n2", "op": "filter.voxel_grid", "opVersion": "1.0.0",
                 "params": {"leafSize": [0.10101787042252375, 0.005, 0.005]},
                 "ui": {"position": {"x": 280, "y": 0}, "title": "粗降采样"}}
            ],
            "edges": [
                {"id": "e1", "from": {"node": "n1", "port": "cloud"},
                             "to": {"node": "n2", "port": "cloud"}}
            ]
        }"#;
        let doc: GraphDoc = serde_json::from_str(raw).unwrap();

        save_graph_at(&path, &doc).expect("save_graph 失败");
        let loaded = load_graph_at(&path).expect("load_graph 失败");
        let back = loaded.doc;

        assert_eq!(back.nodes.len(), 2);
        assert_eq!(back.edges.len(), 1);
        assert_eq!(back.nodes[1].params["leafSize"][1], 0.005);
        // ui 是纯 UI 状态，桥接层原样透传不解释（ADR-0002）
        assert_eq!(back.nodes[1].ui.as_ref().unwrap()["title"], "粗降采样");

        // 存盘格式必须是可 diff 的：缩进 + 结尾换行
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("\n  \"id\""), "存盘不是 pretty JSON");
        assert!(text.ends_with('\n'), "存盘缺结尾换行");
        assert!(
            text.contains("0.10101787042252375"),
            "没碰过的浮点参数变了：{text}"
        );

        // 夹具就是 pnpm check 对着 schema 校验的那一份
        let fixture = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../schema/examples/graph-params.example.lyflow.json");
        let raw = std::fs::read_to_string(&fixture).expect("读不到图参数样例");
        let original: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let doc: GraphDoc = serde_json::from_str(&raw).unwrap();
        let path = tmp.path().join("params.lyflow.json");
        save_graph_at(&path, &doc).expect("save_graph 失败");
        let loaded = load_graph_at(&path).expect("load_graph 失败");
        let back = serde_json::to_value(&loaded.doc).unwrap();
        assert_eq!(back["params"], original["params"], "图参数有字段丢了或变了");
        let keys = |v: &serde_json::Value| -> Vec<String> {
            v.as_object().unwrap().keys().cloned().collect()
        };
        assert_eq!(keys(&back["params"]), keys(&original["params"]));
        assert_eq!(
            keys(&back["params"]["leafSize"]),
            keys(&original["params"]["leafSize"])
        );
        // core 认这份图：完整规格与老格式都能过校验
        let diags = validate_graph_at(&loaded.doc, None, None).unwrap();
        assert_eq!(diags, serde_json::json!([]), "{diags}");

        let broken: GraphDoc = serde_json::from_str(
            r#"{
            "schemaVersion": 1, "id": "bad",
            "nodes": [{"id": "n1", "op": "io.load_pcd"}],
            "edges": [{"id": "e1", "from": {"node": "n1", "port": "cloud"},
                                   "to": {"node": "ghost", "port": "cloud"}}]
        }"#,
        )
        .unwrap();
        let path = tmp.path().join("broken.lyflow.json");
        let err = save_graph_at(&path, &broken).unwrap_err();
        assert!(err.contains("目标节点不存在"), "{err}");
        assert!(!path.exists(), "校验失败却还是写盘了");

        // 覆盖已有文件时整份替换，不就地改写：给旧文件留一个硬链接，就地截断会让它跟着变
        type Write = fn(&Path, &GraphDoc) -> Result<(), String>;
        let writes: [(&str, &str, Write); 2] = [
            ("保存图", "g.lyflow.json", |dir, doc| {
                save_graph_at(&dir.join("g.lyflow.json"), doc)
            }),
            ("备份", "g.lyflow.json~", |dir, doc| {
                write_backup_at(&dir.join("g.lyflow.json"), doc)
            }),
        ];
        for (what, name, write) in writes {
            let dir = tmp.path().join(what);
            std::fs::create_dir(&dir).unwrap();
            let (file, kept) = (dir.join(name), dir.join("kept"));
            let named = |name: &str| -> GraphDoc {
                serde_json::from_value(serde_json::json!({
                    "schemaVersion": 1, "id": "g", "name": name, "nodes": [], "edges": []
                }))
                .unwrap()
            };
            write(&dir, &named("旧内容")).unwrap();
            std::fs::hard_link(&file, &kept).unwrap();
            write(&dir, &named("新内容")).unwrap();
            let read = |path: &Path| std::fs::read_to_string(path).unwrap();
            assert!(read(&file).contains("新内容"), "{what}");
            assert!(read(&kept).contains("旧内容"), "{what}：就地改写了旧文件");
            let left = std::fs::read_dir(&dir).unwrap().count();
            assert_eq!(left, 2, "{what}：留下了临时文件");
        }
    }

    fn graph_with(nodes: serde_json::Value, edges: serde_json::Value) -> GraphDoc {
        serde_json::from_value(serde_json::json!({
            "schemaVersion": 1, "id": "01J8XQZ4K7N3M2R5V8W1YB6TCD",
            "nodes": nodes, "edges": edges
        }))
        .unwrap()
    }

    /// ADR-0007：stale 标记的权威在 C++。前端只对 cacheKey，不自己推；校验不过时给诊断。
    #[test]
    fn plan_graph_reports_cache_keys_and_levels() {
        // seed 77 是本测试专属：靠它拿到 cached=false，不能清进程级缓存 ——
        // 那会把并行跑着的别的测试刚放进结果仓的结果一并清掉。
        let doc = graph_with(
            serde_json::json!([
                {"id": "g", "op": "gen.synthetic", "params": {"pointCount": 3000, "seed": 77}},
                {"id": "v", "op": "filter.voxel_grid"}
            ]),
            serde_json::json!([
                {"id": "e", "from": {"node": "g", "port": "cloud"},
                            "to": {"node": "v", "port": "cloud"}}
            ]),
        );

        let plan = plan_graph_at(&doc, None, &[], None).expect("plan_graph 失败");
        let nodes = plan.as_array().expect("计划不是数组");
        assert_eq!(nodes.len(), 2);
        assert_eq!(nodes[0]["nodeId"], "g");
        assert_eq!(nodes[0]["level"], 0);
        assert_eq!(nodes[1]["level"], 1);
        assert_eq!(nodes[0]["cached"], false);
        assert_eq!(nodes[0]["cacheKey"].as_str().unwrap().len(), 32);
        // 同一张图两次编译必须给出同一批 cacheKey，否则 stale 标记会自己闪
        let again = plan_graph_at(&doc, None, &[], None).unwrap();
        assert_eq!(again, plan);

        // 校验不过时返回的是诊断，不是计划
        let doc = graph_with(
            serde_json::json!([{"id": "a", "op": "no.such.op"}]),
            serde_json::json!([]),
        );
        let out = plan_graph_at(&doc, None, &[], None).unwrap();
        let items = out.as_array().unwrap();
        assert_eq!(items[0]["kind"], "diagnostic");
        assert_eq!(items[0]["code"], "unknown_op");
    }

    /// validate 与 plan 带上编辑器合成的图参数取值，经 C ABI 的
    /// params_json 交给 core —— 诊断与 cacheKey 反映的是这组值，不是 doc 里的 default。
    #[test]
    fn validate_and_plan_carry_graph_param_values() {
        let mut doc = graph_with(
            serde_json::json!([
                {"id": "g", "op": "gen.synthetic", "params": {"seed": 7711}},
                {"id": "v", "op": "filter.voxel_grid"}
            ]),
            serde_json::json!([
                {"id": "e", "from": {"node": "g", "port": "cloud"},
                            "to": {"node": "v", "port": "cloud"}}
            ]),
        );
        doc.params = serde_json::from_value(serde_json::json!({
            "count": {"type": "int", "label": "点数", "min": 10, "max": 5000,
                      "default": 3000, "binds": ["g.pointCount"]}
        }))
        .unwrap();
        let values = |v: serde_json::Value| -> serde_json::Map<String, serde_json::Value> {
            serde_json::from_value(v).unwrap()
        };

        assert_eq!(
            validate_graph_at(&doc, None, None).unwrap(),
            serde_json::json!([])
        );
        let bad = validate_graph_at(
            &doc,
            None,
            Some(&values(serde_json::json!({"count": 9000}))),
        )
        .unwrap();
        let d = &bad.as_array().unwrap()[0];
        assert_eq!(d["code"], "bad_param", "{bad}");
        assert_eq!(d["paramPath"], "count");
        assert!(
            d.get("nodeId").is_none_or(|n| n == "" || n.is_null()),
            "{d}"
        );
        // 空对象 = 全用 default，与不给一样
        assert_eq!(
            validate_graph_at(&doc, None, Some(&values(serde_json::json!({})))).unwrap(),
            serde_json::json!([])
        );

        let key_of = |plan: &serde_json::Value, id: &str| -> String {
            plan.as_array()
                .unwrap()
                .iter()
                .find(|n| n["nodeId"] == id)
                .unwrap()["cacheKey"]
                .as_str()
                .unwrap()
                .to_string()
        };
        let base = plan_graph_at(&doc, None, &[], None).unwrap();
        let same = plan_graph_at(
            &doc,
            None,
            &[],
            Some(&values(serde_json::json!({"count": 3000}))),
        )
        .unwrap();
        let other = plan_graph_at(
            &doc,
            None,
            &[],
            Some(&values(serde_json::json!({"count": 2500}))),
        )
        .unwrap();
        assert_eq!(
            key_of(&base, "g"),
            key_of(&same, "g"),
            "传回 default 键不变"
        );
        assert_ne!(
            key_of(&base, "g"),
            key_of(&other, "g"),
            "被绑定节点的键跟着值变"
        );
        assert_ne!(key_of(&base, "v"), key_of(&other, "v"), "下游跟着变");
        // 越界值连计划都编不出来：返回诊断数组
        let blocked = plan_graph_at(
            &doc,
            None,
            &[],
            Some(&values(serde_json::json!({"count": 1}))),
        )
        .unwrap();
        assert_eq!(blocked[0]["code"], "bad_param");
    }

    #[test]
    fn cache_stats_has_the_documented_shape() {
        let stats = tauri::async_runtime::block_on(cache_stats()).expect("cache_stats 失败");
        for key in [
            "entries",
            "bytes",
            "budgetBytes",
            "hits",
            "misses",
            "evictions",
        ] {
            assert!(stats[key].is_number(), "{key} 不是数字: {stats}");
        }
        assert!(stats["budgetBytes"].as_u64().unwrap() > 0);
    }

    /// 配方文件的五个命令：在中文路径的配方目录里走一遍列、写、读、改名、删；配方目录以外、不是配方文件、
    /// 不是 JSON 对象的一律拒绝，只有导出能写到任意位置。
    #[test]
    fn recipe_files_list_write_read_rename_delete() {
        let root = tempfile::Builder::new()
            .prefix("lyflow 配方 ")
            .tempdir()
            .unwrap();
        let dir = root.path().join("车门.recipes");
        let s = |p: &Path| p.to_string_lossy().into_owned();

        // 目录还不存在：不是错误
        let listing = list_recipe_dir(s(&dir)).unwrap();
        assert!(!listing.exists && listing.files.is_empty());

        let a = dir.join("车型A·左前门.lyflow-recipe.json");
        write_recipe_file(
            s(&a),
            "{\"schemaVersion\":1,\"name\":\"车型A·左前门\",\"values\":{}}\n".into(),
        )
        .expect("写配方失败");
        write_recipe_file(
            s(&dir.join("index.json")),
            "{\"order\":[\"车型A·左前门\"]}\n".into(),
        )
        .unwrap();
        std::fs::write(dir.join("别的文件.txt"), "x").unwrap();
        let names: Vec<String> = list_recipe_dir(s(&dir))
            .unwrap()
            .files
            .into_iter()
            .map(|f| f.name)
            .collect();
        assert_eq!(
            names,
            vec![
                "index.json".to_string(),
                "车型A·左前门.lyflow-recipe.json".to_string()
            ]
        );
        assert!(read_recipe_file(s(&a)).unwrap().contains("车型A·左前门"));
        // 没留下临时文件
        assert!(!dir.join("车型A·左前门.lyflow-recipe.json.tmp~").exists());

        let b = dir.join("车型B.lyflow-recipe.json");
        rename_recipe_file(s(&a), s(&b)).expect("改名失败");
        assert!(!a.exists() && b.exists());
        // 目标已存在：拒绝
        write_recipe_file(s(&a), "{}".into()).unwrap();
        assert!(
            rename_recipe_file(s(&a), s(&b))
                .unwrap_err()
                .contains("已经存在")
        );
        // 只差大小写的改名放行
        let upper = dir.join("车型b.lyflow-recipe.json");
        rename_recipe_file(s(&b), s(&upper)).expect("大小写改名失败");

        delete_recipe_file(s(&a)).unwrap();
        delete_recipe_file(s(&a)).expect("删一个不存在的文件不算错");
        assert!(!a.exists());

        // 规则之外的路径一律拒绝
        let root = root.path();
        let dir = root.join("g.recipes");
        // 不是配方文件
        assert!(write_recipe_file(s(&dir.join("evil.json")), "{}".into()).is_err());
        assert!(read_recipe_file(s(&root.join("secret.txt"))).is_err());
        // index.json 只认配方目录里的
        assert!(write_recipe_file(s(&root.join("index.json")), "{}".into()).is_err());
        // 相对路径与 ..
        assert!(read_recipe_file("a.lyflow-recipe.json".into()).is_err());
        assert!(
            write_recipe_file(s(&dir.join("..").join("x.lyflow-recipe.json")), "{}".into())
                .is_err()
        );
        // 删与改名只在配方目录里
        assert!(delete_recipe_file(s(&root.join("x.lyflow-recipe.json"))).is_err());
        assert!(
            rename_recipe_file(
                s(&dir.join("a.lyflow-recipe.json")),
                s(&root.join("b.lyflow-recipe.json"))
            )
            .is_err()
        );
        assert!(list_recipe_dir(s(root)).is_err());
        // 内容不是 JSON 对象
        assert!(write_recipe_file(s(&dir.join("a.lyflow-recipe.json")), "[1,2]".into()).is_err());
        assert!(
            write_recipe_file(s(&dir.join("a.lyflow-recipe.json")), "not json".into()).is_err()
        );
        // 导出：任意位置的配方文件能写
        let out = root.join("导出").join("x.lyflow-recipe.json");
        write_recipe_file(s(&out), "{}".into()).expect("导出失败");
        assert!(out.exists());
    }
}
