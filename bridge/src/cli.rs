//! headless CLI（ADR-0012）。与 app 共用 `core_ffi` 与 GraphDoc 校验，不依赖 Tauri。
//! stdout 是 JSON Lines（`run` 输出 ExecutionEvent 原样），stderr 给人看。

use std::collections::{BTreeMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};

use crate::core_ffi::{self, Core, RunHandle, RunInput, RunProfileInput, RunSpec};
use crate::eval;
use crate::graph::GraphDoc;
use crate::patch;
use crate::perturb;
use crate::recipe;
use crate::ulid;

pub const EXIT_OK: i32 = 0;
pub const EXIT_INVALID: i32 = 1;
pub const EXIT_FAILED: i32 = 2;
pub const EXIT_CANCELLED: i32 = 3;
pub const EXIT_USAGE: i32 = 4;

/// 输出汇。测试把它接到内存缓冲上，真跑时接 stdout/stderr。
pub type Sink = Arc<Mutex<Output>>;

pub struct Output {
    writer: Box<dyn Write + Send>,
    failure: Option<std::io::Error>,
}

impl Output {
    /// 第一次写失败之后不再写：中途恢复时接着写，会在结果中间留下看不出来的缺行。
    pub(crate) fn write(&mut self, text: std::fmt::Arguments<'_>) {
        if self.failure.is_none() {
            self.failure = self
                .writer
                .write_fmt(text)
                .and_then(|()| self.writer.flush())
                .err();
        }
    }
}

pub fn sink_of<W: Write + Send + 'static>(w: W) -> Sink {
    Arc::new(Mutex::new(Output {
        writer: Box::new(w),
        failure: None,
    }))
}

pub(crate) fn line(sink: &Sink, text: &str) {
    if let Ok(mut w) = sink.lock() {
        w.write(format_args!("{text}\n"));
    }
}

/// 这个汇是不是已经写不出去了。结果只去 stdout 的批量命令据此不再起新的运行。
pub(crate) fn write_failed(sink: &Sink) -> bool {
    sink.lock().is_ok_and(|w| w.failure.is_some())
}

pub(crate) fn json_line(sink: &Sink, value: &Value) {
    line(sink, &value.to_string());
}

mod args;
mod cmd;
mod delivery;
mod load;
mod run;
pub(crate) mod snapshot;

pub(crate) use args::Parsed;
use args::{USAGE, command_spec, parse_args, usage_of};
use cmd::{
    MAX_EXPLAINED, cmd_dump, cmd_import, cmd_info, cmd_manifest, cmd_migrate, cmd_plan, cmd_python,
    cmd_render, cmd_run, cmd_samples, cmd_sweep, cmd_validate, explain_diagnostics, explain_line,
    input_diagnostics, report_python_problems,
};
pub(crate) use cmd::{
    cmd_diff, cmd_params, component_count, defaults_by_op, diagnostics_of, diff_docs, has_errors,
    parse_axis, render_diff,
};
#[cfg(feature = "mcp")]
pub(crate) use cmd::{cmd_mcp, core_info, param_row};
pub(crate) use load::{
    Loaded, apply_graph_param, axis_param_specs, graph_param_specs, jobs_of, load_exit, load_graph,
    parallel_of, set_conflict, uint_opt,
};
#[cfg(feature = "mcp")]
pub(crate) use load::{binding_graph_param, read_graph, set_graph_param, set_node_param};
#[cfg(feature = "host")]
pub(crate) use run::read_cloud_file;
use run::{
    EventFilter, LoadedInputs, RunProgress, console, execute_frame, execute_with_profiles,
    is_error_event, load_inputs,
};
pub(crate) use run::{EventHook, RunGroup, RunRequest, RunResult, execute, stderr_width};

// ---------------------------------------------------------------------- 入口

pub(crate) fn fail(err: &Sink, message: &str, code: i32) -> i32 {
    line(err, message);
    code
}

/// 按子命令自己的选项表解析参数（MCP 工具先把输入写成命令行参数，再在进程内调对应命令）。
#[cfg(feature = "mcp")]
pub(crate) fn parse_command(command: &str, args: &[String]) -> Result<Parsed, String> {
    let spec = command_spec(command).ok_or_else(|| format!("不认识的子命令 {command}"))?;
    parse_args(spec, args)
}

/// stdout 有写失败时一律按执行失败退出：命令自己算成了，结果也没有完整交出去。
pub fn run_cli(args: &[String], out: &Sink, err: &Sink) -> i32 {
    let code = dispatch(args, out, err);
    let failure = out.lock().ok().and_then(|w| {
        w.failure.as_ref().map(|e| match e.kind() {
            std::io::ErrorKind::BrokenPipe => {
                "标准输出的接收端已关闭，后面的结果没有写到标准输出".to_string()
            }
            _ => format!("标准输出写入失败：{e}。标准输出上的结果不完整，请检查输出位置的剩余空间和连接后重跑"),
        })
    });
    match failure {
        Some(message) => fail(err, &message, EXIT_FAILED),
        None => code,
    }
}

fn dispatch(args: &[String], out: &Sink, err: &Sink) -> i32 {
    let Some(command) = args.first().cloned() else {
        line(err, USAGE);
        return EXIT_USAGE;
    };
    if command == "--help" || command == "-h" || command == "help" {
        line(err, USAGE);
        return EXIT_OK;
    }
    if command == "--version" {
        line(out, &json!({ "core": core_ffi::version() }).to_string());
        return EXIT_OK;
    }
    let Some(spec) = command_spec(&command) else {
        if args[1..].iter().any(|a| a == "--help") {
            line(err, USAGE);
            return EXIT_OK;
        }
        line(err, &format!("不认识的子命令 {command}"));
        line(err, USAGE);
        return EXIT_USAGE;
    };
    let parsed = match parse_args(spec, &args[1..]) {
        Ok(p) => p,
        Err(e) => {
            line(err, &e);
            line(err, USAGE);
            return EXIT_USAGE;
        }
    };
    if parsed.has("help") {
        match usage_of(&command) {
            Some(section) => line(err, &section),
            None => line(err, USAGE),
        }
        return EXIT_OK;
    }
    match command.as_str() {
        "record" | "replay" | "publish" | "log" => delivery::command(&command, &parsed, out, err),
        "run" => cmd_run(&parsed, out, err),
        "validate" => cmd_validate(&parsed, out, err),
        "plan" => cmd_plan(&parsed, out, err),
        "params" => cmd_params(&parsed, out, err),
        "migrate" => cmd_migrate(&parsed, out, err),
        "manifest" => cmd_manifest(&parsed, out, err),
        "python" => cmd_python(&parsed, out, err),
        "samples" => cmd_samples(&parsed, out, err),
        "info" => cmd_info(out, err),
        "import" => cmd_import(&parsed, out, err),
        "dump" => cmd_dump(&parsed, out, err),
        "sweep" => cmd_sweep(&parsed, out, err),
        "eval" => eval::cmd_eval(&parsed, out, err, None),
        "perturb" => perturb::cmd_perturb(&parsed, out, err, None),
        "diff" => cmd_diff(&parsed, out, err),
        "patch" => patch::cmd_patch(&parsed, out, err),
        "recipes" => recipe::cmd_recipes(&parsed, out, err),
        "recipe-rules" => recipe::cmd_recipe_rules(&parsed, out, err),
        "render" => cmd_render(&parsed, out, err),
        "cache" => crate::disk_cache::cmd_cache(&parsed, out, err),
        #[cfg(feature = "mcp")]
        "mcp" => cmd_mcp(&parsed, err),
        other => unreachable!("COMMANDS 里有 {other}，这里却没有分发"),
    }
}

/// 库算子目录。CLI 与 app 用同一份列表，否则会出现「界面里能跑、CI 里报缺算子」。
/// 顺序与 app 一致：app data 下的 library/，再加 LYFLOW_LIBRARY_DIRS（分号分隔）。
pub fn library_dirs() -> Vec<String> {
    use crate::library_settings as ls;
    // 设置界面加的目录存在 app 的 app data 里（library-dirs.json），CLI 读同一个文件
    let Some(app_data) = ls::app_data_dir() else {
        return ls::env_dirs();
    };
    let default = app_data.join("library").to_string_lossy().into_owned();
    ls::compose(&default, &ls::read_extra(&app_data), &ls::env_dirs())
}

/// 进程启动时装一次库算子。目录不存在时什么都不做。
pub fn load_library(dirs: &[String]) -> Vec<String> {
    let Ok(core) = core_ffi::core() else {
        return Vec::new();
    };
    let existing: Vec<String> = dirs
        .iter()
        .filter(|d| Path::new(d).is_dir())
        .cloned()
        .collect();
    if existing.is_empty() {
        return Vec::new();
    }
    core.set_library_dirs(&existing).unwrap_or_default()
}

/// stderr 是终端、stdout 不是（`lyflow eval … > rows.jsonl`）：这时 eval / sweep / perturb 才在 stderr 上
/// 画一行进度（eval::Progress）。只有真正的 `lyflow` 进程（main）会打开：run_cli 的测试、MCP 的管道、
/// `lyflow mcp` 进程内跑的命令里永远是关的；stdout 也在终端上时 JSON 行本身就在滚，再插一行进度只会把两者搅在一起。
static PROGRESS_LINE: AtomicBool = AtomicBool::new(false);

pub(crate) fn progress_line() -> bool {
    PROGRESS_LINE.load(Ordering::Relaxed)
}

pub fn main() -> i32 {
    use std::io::IsTerminal;
    let args: Vec<String> = std::env::args().skip(1).collect();
    #[cfg(target_os = "linux")]
    if let Err(error) = ctrlc::try_set_handler(|| {
        if !run::cancel_active() {
            std::process::exit(EXIT_CANCELLED);
        }
    }) {
        eprintln!("无法注册 Ctrl+C 取消处理器：{error}");
    }
    PROGRESS_LINE.store(
        std::io::stderr().is_terminal()
            && !std::io::stdout().is_terminal()
            && args.first().is_none_or(|a| a != "mcp"),
        Ordering::Relaxed,
    );
    let out = sink_of(std::io::stdout());
    let err = sink_of(std::io::stderr());
    for problem in load_library(&library_dirs()) {
        line(&err, &format!("库算子: {problem}"));
    }
    let needs_catalog = args.first().is_some_and(|arg| {
        matches!(
            arg.as_str(),
            "run"
                | "validate"
                | "plan"
                | "params"
                | "manifest"
                | "info"
                | "import"
                | "dump"
                | "sweep"
                | "eval"
                | "perturb"
                | "patch"
                | "recipes"
                | "diff"
                | "migrate"
                | "mcp"
        )
    }) && !args
        .iter()
        .any(|arg| matches!(arg.as_str(), "--help" | "-h"));
    if needs_catalog {
        match crate::python_settings::read().and_then(|config| {
            if config.executable.is_empty() {
                return Ok(());
            }
            let status = crate::python_settings::apply(&config)?;
            report_python_problems(&status, &err);
            Ok(())
        }) {
            Ok(()) => {}
            Err(error) => line(&err, &format!("Python 节点: {error}")),
        }
    }
    run_cli(&args, &out, &err)
}

/// cli、patch 与 agent 的测试共用：进程内跑一遍 `run_cli` 收下 stdout / stderr，以及带配方的示例图。
#[cfg(test)]
pub(crate) mod test_support {
    use super::*;

    #[derive(Clone)]
    struct SharedBuf(Arc<Mutex<Vec<u8>>>);

    impl Write for SharedBuf {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    pub(crate) struct Ran {
        pub(crate) code: i32,
        pub(crate) out: String,
        pub(crate) err: String,
    }

    impl Ran {
        /// stdout 是 JSON Lines：一行一个对象。
        pub(crate) fn lines(&self) -> Vec<Value> {
            self.out
                .lines()
                .filter(|l| !l.trim().is_empty())
                .map(|l| serde_json::from_str(l).unwrap_or_else(|e| panic!("不是 JSON: {l} ({e})")))
                .collect()
        }
        pub(crate) fn first(&self) -> Value {
            self.lines().into_iter().next().expect("stdout 是空的")
        }
        /// `patch --json` 的 patch_result 那一行。
        pub(crate) fn result(&self) -> Value {
            self.lines()
                .into_iter()
                .find(|v| v["kind"] == "patch_result")
                .unwrap_or_else(|| panic!("stdout 里没有 patch_result：{}\n{}", self.out, self.err))
        }
    }

    pub(crate) fn cli(args: &[&str]) -> Ran {
        let owned: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
        cli_owned(&owned)
    }

    pub(crate) fn cli_owned(owned: &[String]) -> Ran {
        let obuf = Arc::new(Mutex::new(Vec::new()));
        let (code, err) = cli_into(owned, &sink_of(SharedBuf(Arc::clone(&obuf))));
        let out = String::from_utf8_lossy(&obuf.lock().unwrap()).into_owned();
        Ran { code, out, err }
    }

    /// stdout 接到给定的汇上跑一遍，返回退出码与 stderr。
    pub(crate) fn cli_into(owned: &[String], out: &Sink) -> (i32, String) {
        let ebuf = Arc::new(Mutex::new(Vec::new()));
        let err = sink_of(SharedBuf(Arc::clone(&ebuf)));
        let code = run_cli(owned, out, &err);
        let err_text = String::from_utf8_lossy(&ebuf.lock().unwrap()).into_owned();
        (code, err_text)
    }

    /// g → v 的直链外加 h；count 绑 g.pointCount，leaf 绑 v.leafSize，都有完整规格。
    /// 返回图路径；配方写进旁边的 `r.recipes/`（目录约定，`lyflow recipes` 列它）。
    pub(crate) fn recipe_chain(dir: &Path, seed: i64) -> String {
        let doc = json!({
            "schemaVersion": 1,
            "id": "01J8XQZ4K7N3M2R5V8W1YB6RCP",
            "name": "cli-recipe",
            "params": {
                "count": {"type": "int", "default": 20000, "binds": ["g.pointCount"], "min": 1, "max": 100000},
                "leaf": {"type": "vec3f", "default": [0.02, 0.02, 0.02], "binds": ["v.leafSize"],
                         "min": 0.001, "max": 1}
            },
            "nodes": [
                {"id": "g", "op": "gen.synthetic", "params": {"seed": seed}},
                {"id": "v", "op": "filter.voxel_grid"},
                {"id": "h", "op": "gen.synthetic", "params": {"pointCount": 500, "seed": seed + 1}}
            ],
            "edges": [
                {"id": "e1", "from": {"node": "g", "port": "cloud"}, "to": {"node": "v", "port": "cloud"}}
            ]
        });
        let file = dir.join("r.lyflow.json");
        std::fs::write(&file, serde_json::to_string_pretty(&doc).unwrap()).unwrap();
        file.to_string_lossy().into_owned()
    }

    /// 在图旁的配方目录里写一个配方文件。graph_ref = None 时记成当前图（id 与摘要都对）。
    pub(crate) fn write_recipe(
        graph: &str,
        name: &str,
        values: Value,
        graph_ref: Option<Value>,
    ) -> String {
        let doc: GraphDoc = serde_json::from_str(&std::fs::read_to_string(graph).unwrap()).unwrap();
        let dir = recipe::recipe_dir_of(Path::new(graph));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(format!("{name}.lyflow-recipe.json"));
        let g = graph_ref.unwrap_or_else(
            || json!({"id": doc.id, "specDigest": recipe::spec_digest(&doc.params)}),
        );
        let body = json!({"schemaVersion": 1, "name": name, "graph": g, "values": values,
                          "updatedAt": "2026-09-25T00:00:00.000Z"});
        std::fs::write(&file, serde_json::to_string_pretty(&body).unwrap()).unwrap();
        file.to_string_lossy().into_owned()
    }
}

#[cfg(test)]
mod tests;
