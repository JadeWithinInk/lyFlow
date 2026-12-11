use super::*;

// -------------------------------------------------------------------- 运行

/// 一次运行的事件去向：原样写到 sink、解析后交给 hook、收进 events 供跑完后汇总。
struct RunCtx {
    sink: Option<Sink>,
    events: Mutex<Vec<Value>>,
    hook: Option<EventHook>,
}

impl RunCtx {
    fn on_event(&self, text: &str) {
        if let Some(sink) = &self.sink {
            line(sink, text);
        }
        if let Ok(value) = serde_json::from_str::<Value>(text) {
            if let Some(hook) = &self.hook {
                hook(&value);
            }
            if let Ok(mut v) = self.events.lock() {
                v.push(value);
            }
        }
    }
}

/// 正在跑的那几次（`eval --jobs` 同时有好几次）。Ctrl+C 的处理器在别的线程上，只能从这里拿句柄。
static ACTIVE_RUNS: Mutex<Vec<Arc<RunHandle>>> = Mutex::new(Vec::new());

/// 一起收场的一批运行（`eval --jobs` 的那几个线程）。`cancel()` 取消已经在跑的，之后才登记上的
/// 一登记就取消 —— Ctrl+C 的那一刻正好在两次运行之间的线程，起的下一次也逃不掉。
/// 只管这一批：同一进程里别的运行（单测并行跑的别的用例）不受影响。
/// `child()` 分出的子批随父批一起取消，子批自己取消不影响父批（`eval --jobs` 里一个出错只停这一批线程）。
#[derive(Default)]
pub(crate) struct RunGroup {
    state: Arc<Mutex<GroupState>>,
}

#[derive(Default)]
struct GroupState {
    runs: Vec<Arc<RunHandle>>,
    cancelled: bool,
    children: Vec<std::sync::Weak<Mutex<GroupState>>>,
}

fn cancel_state(state: &Mutex<GroupState>) {
    let children = match state.lock() {
        Ok(mut st) => {
            st.cancelled = true;
            for run in &st.runs {
                run.cancel();
            }
            std::mem::take(&mut st.children)
        }
        Err(_) => return,
    };
    for child in children.iter().filter_map(std::sync::Weak::upgrade) {
        cancel_state(&child);
    }
}

impl RunGroup {
    pub(crate) fn cancel(&self) {
        cancel_state(&self.state);
    }

    pub(crate) fn cancelled(&self) -> bool {
        self.state.lock().map(|st| st.cancelled).unwrap_or(true)
    }

    pub(crate) fn child(&self) -> RunGroup {
        let child = RunGroup::default();
        match self.state.lock() {
            Ok(mut st) if !st.cancelled => {
                st.children.retain(|c| c.strong_count() > 0);
                st.children.push(Arc::downgrade(&child.state));
            }
            _ => child.cancel(),
        }
        child
    }

    fn enter(&self, run: &Arc<RunHandle>) {
        if let Ok(mut st) = self.state.lock() {
            if st.cancelled {
                run.cancel();
            }
            st.runs.push(Arc::clone(run));
        }
    }

    fn leave(&self, run: &Arc<RunHandle>) {
        if let Ok(mut st) = self.state.lock() {
            st.runs.retain(|r| !Arc::ptr_eq(r, run));
        }
    }
}

#[cfg(windows)]
pub(super) mod console {
    use std::sync::atomic::{AtomicBool, Ordering};

    use windows_sys::Win32::System::Console::{
        CONSOLE_SCREEN_BUFFER_INFO, GetConsoleScreenBufferInfo, GetStdHandle, STD_ERROR_HANDLE,
        SetConsoleCtrlHandler,
    };
    use windows_sys::core::BOOL;

    pub static INSTALLED: AtomicBool = AtomicBool::new(false);

    unsafe extern "system" fn on_break(_kind: u32) -> BOOL {
        let delivery_cancelled = super::delivery::cancel_active();
        if let Ok(runs) = super::ACTIVE_RUNS.lock()
            && !runs.is_empty()
        {
            for run in runs.iter() {
                run.cancel();
            }
            // 返回 1 = 我们处理了，别让默认处理器直接杀进程；
            // 取消是协作式的，主线程还要把 run_finished 发完。
            return 1;
        }
        BOOL::from(delivery_cancelled)
    }

    pub fn install() {
        if INSTALLED.swap(true, Ordering::SeqCst) {
            return;
        }
        // SAFETY: on_break 是签名匹配的 extern "system" 函数，进程活多久它就在多久；
        // 它只取消运行、不做阻塞操作，可以在系统起的控制台线程上执行。
        unsafe {
            SetConsoleCtrlHandler(Some(on_break), 1);
        }
    }

    /// stderr 所在控制台窗口有多宽（列数）。不是控制台时 None。
    pub fn stderr_width() -> Option<usize> {
        // SAFETY: CONSOLE_SCREEN_BUFFER_INFO 是只含整数的 #[repr(C)] 结构，全零是合法值。
        let mut info: CONSOLE_SCREEN_BUFFER_INFO = unsafe { std::mem::zeroed() };
        // SAFETY: GetStdHandle 失败时返回无效句柄，GetConsoleScreenBufferInfo 对它返回 0 而不是 UB；
        // info 是本函数里的栈上对象，调用期间一直有效。
        let ok = unsafe { GetConsoleScreenBufferInfo(GetStdHandle(STD_ERROR_HANDLE), &mut info) };
        let cols = i32::from(info.srWindow.Right) - i32::from(info.srWindow.Left) + 1;
        (ok != 0 && cols > 0).then_some(cols as usize)
    }
}

/// 原生 SDK 和 CLI 只发布 Windows x64 版本，其他平台没有发布产物，所以这里不装 Ctrl+C 处理器：
/// 按系统默认直接结束进程，不走协作式取消。
#[cfg(not(windows))]
pub(super) mod console {
    pub fn install() {}

    /// 没有控制台 API 可问：认 shell 导出的 COLUMNS，没有就 None（进度行不截断）。
    pub fn stderr_width() -> Option<usize> {
        std::env::var("COLUMNS").ok()?.parse().ok()
    }
}

/// stderr 所在终端有多宽（列数）。进度行按它截断：比窗口宽就会折行，原地刷新就不灵了。
pub(crate) fn stderr_width() -> Option<usize> {
    console::stderr_width()
}

pub(crate) struct RunResult {
    pub events: Vec<Value>,
    pub status: String,
    /// 句柄活着结果仓的索引才在（Drop 会 freeRun）。dump 要在这之后取输出。
    _handle: Arc<RunHandle>,
}

impl RunResult {
    pub(crate) fn run_id(&self) -> &str {
        self._handle.run_id()
    }

    /// 本次运行的 run summary（ADR-0022）。事件里那份与 `lyflow_run_summary`
    /// 拿到的是同一个对象，所以直接从 run_finished 上取 —— 不必再过一次 FFI。
    pub(crate) fn summary(&self) -> Option<&Value> {
        self.events
            .iter()
            .rev()
            .find(|e| e["kind"] == "run_finished")
            .map(|e| &e["summary"])
            .filter(|s| s.is_object())
    }

    pub(crate) fn exit_code(&self) -> i32 {
        match self.status.as_str() {
            "ok" => EXIT_OK,
            "cancelled" => EXIT_CANCELLED,
            _ => EXIT_FAILED,
        }
    }

    /// 某节点最后一次 node_state 的 state。
    fn final_state(&self, node_id: &str) -> Option<String> {
        self.events
            .iter()
            .rfind(|e| e["kind"] == "node_state" && e["nodeId"] == node_id)
            .and_then(|e| e["state"].as_str().map(str::to_owned))
    }

    pub(crate) fn skipped_nodes(&self) -> Vec<String> {
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for e in &self.events {
            if e["kind"] != "node_state" {
                continue;
            }
            let Some(id) = e["nodeId"].as_str() else {
                continue;
            };
            if !seen.insert(id.to_string()) {
                continue;
            }
            if self.final_state(id).as_deref() == Some("skipped") {
                out.push(id.to_string());
            }
        }
        out.sort();
        out
    }

    pub(super) fn metric(&self, node_id: &str, port: &str, field: &str) -> Option<f64> {
        for e in self.events.iter().rev() {
            if e["kind"] != "node_state" || e["nodeId"] != node_id {
                continue;
            }
            if field == "durationMs" {
                if let Some(v) = e["durationMs"].as_f64() {
                    return Some(v);
                }
                continue;
            }
            let outputs = e["stats"]["outputs"].as_array()?;
            for o in outputs {
                if o["port"] == port {
                    return o[field].as_f64();
                }
            }
        }
        None
    }

    /// 这个节点这次产出了哪些输出端口（最后一条带 stats 的 node_state）。节点没跑、没有 stats 时是 None。
    pub(super) fn output_ports(&self, node_id: &str) -> Option<Vec<String>> {
        let e = self.events.iter().rev().find(|e| {
            e["kind"] == "node_state" && e["nodeId"] == node_id && e["stats"]["outputs"].is_array()
        })?;
        let ports = e["stats"]["outputs"].as_array()?;
        Some(
            ports
                .iter()
                .filter_map(|o| o["port"].as_str().map(str::to_string))
                .collect(),
        )
    }

    pub(crate) fn duration_ms(&self) -> f64 {
        self.events
            .iter()
            .rev()
            .find(|e| e["kind"] == "run_finished")
            .and_then(|e| e["durationMs"].as_f64())
            .unwrap_or(0.0)
    }

    /// 这次运行为什么没成，给 stderr 看：run_finished 自己带的错（编译期，例如 --to 写了不存在的节点），
    /// 再是每个出错节点的第一条错误。被上游连带取消的（upstream_failed）不列 —— 根因已经在上面了。
    pub(super) fn failure_lines(&self) -> Vec<String> {
        let mut out = Vec::new();
        if let Some(e) = self
            .events
            .iter()
            .rev()
            .find(|e| e["kind"] == "run_finished")
            .map(|e| &e["error"])
            .filter(|e| e.is_object())
        {
            out.push(explain_line(None, e));
        }
        let mut failed: Vec<&Value> = Vec::new();
        for e in &self.events {
            if e["kind"] != "node_state" || e["state"] != "error" {
                continue;
            }
            if failed.iter().any(|f| f["nodeId"] == e["nodeId"]) {
                continue;
            }
            failed.push(e);
        }
        for e in failed.iter().take(MAX_EXPLAINED) {
            let first = e["errors"]
                .as_array()
                .and_then(|a| a.first())
                .unwrap_or(&e["error"]);
            out.push(explain_line(e["nodeId"].as_str(), first));
        }
        if failed.len() > MAX_EXPLAINED {
            out.push(format!(
                "  …还有 {} 个节点出错",
                failed.len() - MAX_EXPLAINED
            ));
        }
        out
    }
}

pub(crate) struct RunRequest<'a> {
    pub graph_json: &'a str,
    pub base_dir: &'a str,
    pub targets: &'a [String],
    /// 跳过缓存重算这些节点（C ABI 的 force）。
    pub force: &'a [String],
    /// 只执行这些节点，上游必须已有缓存（C ABI 的 isolate）。
    pub isolate: &'a [String],
    pub parallel: i32,
    pub preview_points: u32,
    pub preview: bool,
    /// `--no-cache`：本次运行不吃缓存。不清进程级结果仓 —— 那会连累别的 run。
    pub no_cache: bool,
    pub stream: Option<Sink>,
    /// 顶层图参数的取值，经 C ABI 的 `params_json` 交给 core（宿主的那条路）。
    /// CLI 自己的 `--param` 走 load_graph 改 default，两条路给出同一个结果。
    pub params_json: Option<&'a str>,
    /// 运行时注入的点云（`--input`），经 C ABI 的 run inputs 交给 core（ADR-0017）。
    pub inputs: &'a [RunInput],
    /// 这次运行归哪一批（`eval --jobs`）：那一批取消时它也取消。
    pub group: Option<&'a RunGroup>,
    /// 每条事件解析出来之后再交给它一份（`lyflow run` 的进度行）。在 core 的线程上调。
    pub on_event: Option<EventHook>,
}

/// RunRequest::on_event 的类型。
pub(crate) type EventHook = Arc<dyn Fn(&Value) + Send + Sync>;

/// 用 core 自己的 `io.load_pcd` 读一个点云文件：跑一个单节点的图，按 `max_points`（0 = 全量）
/// 取回。编辑器的 2D 拖框底图（模板云，Tauri 的 load_cloud_file）走它，PCD / PLY 都认；
/// 取回的视图没有 rgb 通道，所以 CLI 的 `--input` 读 PCD 时不用它（见 load_inputs）。
pub(crate) fn read_cloud_file(
    core: &Arc<Core>,
    path: &Path,
    max_points: u32,
) -> Result<core_ffi::CloudView, String> {
    if !path.is_file() {
        return Err(format!("文件不存在 {}", path.display()));
    }
    let graph = json!({
        "schemaVersion": 1,
        "id": ulid::new(),
        "name": "read_cloud_file",
        "nodes": [{ "id": "load", "op": "io.load_pcd",
                    "params": { "path": path.to_string_lossy() } }],
        "edges": [],
    })
    .to_string();
    let result = execute(
        core,
        RunRequest {
            graph_json: &graph,
            base_dir: "",
            targets: &[],
            force: &[],
            isolate: &[],
            parallel: 1,
            preview_points: 0,
            preview: false,
            no_cache: true,
            stream: None,
            params_json: None,
            inputs: &[],
            group: None,
            on_event: None,
        },
    )?;
    if result.status != "ok" {
        let why = result
            .events
            .iter()
            .find_map(|e| e["error"]["message"].as_str().map(str::to_owned))
            .unwrap_or_else(|| result.status.clone());
        return Err(format!("读不了 {}：{why}", path.display()));
    }
    // 取回的那一份是拷贝，RunResult 在这里释放掉结果仓的索引也不影响它
    core.output_cloud(result.run_id(), "load", "cloud", max_points)
        .map_err(|e| e.to_string())
}

#[derive(Default)]
pub(super) struct LoadedInputs {
    pub(super) clouds: Vec<RunInput>,
    pub(super) profiles: Vec<RunProfileInput>,
}

impl LoadedInputs {
    pub(super) fn is_empty(&self) -> bool {
        self.clouds.is_empty() && self.profiles.is_empty()
    }

    pub(super) fn plan(
        &self,
        core: &Arc<Core>,
        loaded: &Loaded,
        targets: &[String],
    ) -> Result<String, String> {
        core.plan_with_profiles(
            &loaded.json,
            &loaded.base_dir,
            targets,
            None,
            &self.clouds,
            &[],
            &self.profiles,
        )
        .map_err(|e| e.to_string())
    }
}

pub(super) fn load_inputs(core: &Arc<Core>, parsed: &Parsed) -> Result<LoadedInputs, String> {
    use std::io::Read;
    const PROFILE_INPUT_MAX_BYTES: usize = 256 * 1024 * 1024;
    let mut out = LoadedInputs::default();
    for spec in parsed.many("input") {
        let bad = || format!("--input 的写法是 <节点>.<端口>=<file.pcd|file.lypr>，收到 {spec}");
        let (left, file) = spec.split_once('=').ok_or_else(bad)?;
        let (node, port) = left.rsplit_once('.').ok_or_else(bad)?;
        if node.is_empty() || port.is_empty() || file.is_empty() {
            return Err(bad());
        }
        let path = std::path::absolute(file).map_err(|e| format!("--input {spec}: {e}"))?;
        if !path.is_file() {
            return Err(format!("--input {spec}: 文件不存在 {}", path.display()));
        }
        let mut magic = [0; 4];
        let mut source = std::fs::File::open(&path).map_err(|e| format!("--input {spec}: {e}"))?;
        let magic_len = source
            .read(&mut magic)
            .map_err(|e| format!("--input {spec}: {e}"))?;
        let is_profile = path
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("lypr"))
            || (magic_len == 4 && &magic == b"LYPR");
        if is_profile {
            out.profiles.push(
                core.load_profile_input(&path, node, port, PROFILE_INPUT_MAX_BYTES)
                    .map_err(|e| format!("--input {spec}: {e}"))?,
            );
            continue;
        }
        let is_pcd = path
            .extension()
            .is_some_and(|e| e.to_string_lossy().eq_ignore_ascii_case("pcd"));
        let input = if is_pcd {
            // PCD 自己读：要带上 rgb（gap 的强度在 R 上），core 的取数视图没有这个通道
            let c = crate::pcd::read_pcd(&path).map_err(|e| format!("--input {spec}: {e}"))?;
            RunInput {
                node_id: node.to_string(),
                port: port.to_string(),
                xyz: c.xyz,
                intensity: c.intensity,
                normals: c.normals,
                rgb: c.rgb,
            }
        } else {
            // 其余格式（PLY）借 core 的 io.load_pcd：没有 rgb 通道
            let view =
                read_cloud_file(core, &path, 0).map_err(|e| format!("--input {spec}: {e}"))?;
            RunInput {
                node_id: node.to_string(),
                port: port.to_string(),
                xyz: view.xyz().to_vec(),
                intensity: if view.has_intensity() {
                    view.intensity().to_vec()
                } else {
                    Vec::new()
                },
                normals: if view.has_normals() {
                    view.normals().to_vec()
                } else {
                    Vec::new()
                },
                rgb: Vec::new(),
            }
        };
        out.clouds.push(input);
    }
    Ok(out)
}

pub(crate) fn execute(core: &Arc<Core>, req: RunRequest<'_>) -> Result<RunResult, String> {
    execute_frame(core, req, None, &[])
}

pub(super) fn execute_with_profiles(
    core: &Arc<Core>,
    req: RunRequest<'_>,
    profiles: &[RunProfileInput],
) -> Result<RunResult, String> {
    execute_frame(core, req, None, profiles)
}

pub(super) fn execute_frame(
    core: &Arc<Core>,
    req: RunRequest<'_>,
    frame: Option<(&lyflow_client::Frame, &str)>,
    profiles: &[RunProfileInput],
) -> Result<RunResult, String> {
    console::install();
    let run_id = ulid::new();
    let ctx = Arc::new(RunCtx {
        sink: req.stream,
        events: Mutex::new(Vec::new()),
        hook: req.on_event,
    });
    let sink = Arc::clone(&ctx);
    let on_event = move |text: &str| sink.on_event(text);
    let mut spec = RunSpec::new(req.graph_json, &run_id, req.base_dir, req.targets);
    spec.max_parallel = req.parallel;
    spec.no_reuse = req.no_cache;
    spec.params_json = req.params_json;
    spec.inputs = req.inputs;
    spec.profile_inputs = profiles;
    spec.force = req.force;
    spec.isolate = req.isolate;
    if req.preview {
        spec.mode = 1;
        spec.preview_max_points = req.preview_points;
    }
    let handle = Arc::new(
        match frame {
            Some((frame, bindings)) => core.run_with_frame(spec, frame, bindings, on_event),
            None => RunHandle::start_with(Arc::clone(core), spec, on_event),
        }
        .map_err(|e| e.to_string())?,
    );
    if let Ok(mut runs) = ACTIVE_RUNS.lock() {
        runs.push(Arc::clone(&handle));
    }
    if let Some(group) = req.group {
        group.enter(&handle);
    }
    handle.join();
    if let Some(group) = req.group {
        group.leave(&handle);
    }
    if let Ok(mut runs) = ACTIVE_RUNS.lock() {
        runs.retain(|r| !Arc::ptr_eq(r, &handle));
    }
    // join 返回后 core 不再回调，收集到的事件已经齐了
    let events = std::mem::take(&mut *ctx.events.lock().map_err(|e| e.to_string())?);
    let status = events
        .iter()
        .rev()
        .find(|e| e["kind"] == "run_finished")
        .and_then(|e| e["status"].as_str().map(str::to_owned))
        .unwrap_or_else(|| "error".to_string());
    Ok(RunResult {
        events,
        status,
        _handle: handle,
    })
}

/// `lyflow run` 的进度行（与 eval 的同一行机制，eval::Progress）：几个节点算完了、正在算哪几个、已过多久。
/// 一次运行里各节点耗时差得太远，不报剩余时间。事件在 core 的线程上来，所以包在 Mutex 里。
pub(super) struct RunProgress {
    pub(super) line: eval::Progress,
    started: std::time::Instant,
    planned: usize,
    finished: usize,
    running: Vec<String>,
}

impl RunProgress {
    pub(super) fn new(err: &Sink) -> Self {
        Self {
            line: eval::Progress::new(err, 0),
            started: std::time::Instant::now(),
            planned: 0,
            finished: 0,
            running: Vec::new(),
        }
    }

    pub(super) fn event(&mut self, e: &Value) {
        match e["kind"].as_str() {
            Some("run_started") => {
                self.planned = e["plan"].as_array().map_or(0, Vec::len);
            }
            Some("node_state") => {
                let Some(id) = e["nodeId"].as_str() else {
                    return;
                };
                match e["state"].as_str() {
                    Some("running") => {
                        if !self.running.iter().any(|r| r == id) {
                            self.running.push(id.to_string());
                        }
                    }
                    Some("done" | "skipped" | "error" | "cancelled") => {
                        self.running.retain(|r| r != id);
                        self.finished += 1;
                    }
                    _ => return,
                }
                self.line.show(&self.text());
            }
            _ => {}
        }
    }

    pub(super) fn text(&self) -> String {
        let mut s = format!("[{}/{}] 节点", self.finished, self.planned);
        if !self.running.is_empty() {
            s.push_str(&format!(" · 正在算 {}", self.running.join("、")));
        }
        s.push_str(&format!(
            " · 已过 {:.1} 秒",
            self.started.elapsed().as_secs_f64()
        ));
        s
    }
}

/// `run --events`：stdout 上写哪些执行事件。
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum EventFilter {
    All,
    Errors,
    None,
}

/// `--events errors` 留下的事件：出错的节点、error 级日志和收尾的 run_finished。
/// 因上游失败没跑的节点是 cancelled，不写 —— 根因在出错的那个节点上。
pub(super) fn is_error_event(e: &Value) -> bool {
    match e["kind"].as_str() {
        Some("node_state") => e["state"] == "error",
        Some("log") => e["level"] == "error",
        Some("run_finished") => true,
        _ => false,
    }
}
