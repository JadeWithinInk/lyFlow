use super::*;
use sha2::{Digest, Sha256};
use std::io::Read;

pub(crate) struct Capture {
    dir: PathBuf,
    policy: String,
    selected: Vec<(String, String)>,
    max_bytes: u64,
    max_total_bytes: u64,
    effective: Value,
    inputs: Vec<Value>,
}

pub(crate) fn identity(path: &Path) -> Result<Value, String> {
    let mut file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut buf = [0u8; 65536];
    let mut bytes = 0u64;
    loop {
        let n = file.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
        bytes += n as u64;
    }
    Ok(json!({"path":path, "bytes":bytes, "sha256":crate::hex::lower(hash.finalize())}))
}

fn add_file(path: &Path, paths: &mut Vec<PathBuf>) -> Result<(), String> {
    let path = path.canonicalize().map_err(|e| e.to_string())?;
    if !paths.contains(&path) {
        paths.push(path);
    }
    Ok(())
}

/// 路径参数是不是运行要读的输入。保存路径与推理引擎的缓存目录由运行自己写，内容变了不代表输入变了；
/// manifest 的 mode 只说怎么选路径，缓存目录与输入目录同为 dir，只能点名。
pub(crate) fn is_input_path(op: &str, spec: &Value) -> bool {
    spec["type"] == "path"
        && spec["mode"] != "save"
        && !(op == "ml.onnx_run" && spec["name"] == "engineCacheDir")
}

fn collect_directory(dir: &Path, paths: &mut Vec<PathBuf>, depth: usize) -> Result<(), String> {
    if depth > 32 {
        return Err("input directory identity exceeds 32 levels".into());
    }
    for entry in std::fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let p = entry.path();
        if entry.file_type().map_err(|e| e.to_string())?.is_symlink() {
            continue;
        }
        if p.is_dir() {
            collect_directory(&p, paths, depth + 1)?;
        } else if p.is_file() {
            add_file(&p, paths)?;
            if paths.len() > 10000 {
                return Err(
                    "input identity exceeds 10000 files; narrow the input directory".into(),
                );
            }
        }
    }
    Ok(())
}

fn input_paths(value: &Value, base: &Path, paths: &mut Vec<PathBuf>) -> Result<(), String> {
    match value {
        Value::String(s) if !s.is_empty() => {
            let p = base.join(s);
            if p.is_dir() {
                collect_directory(&p, paths, 0)?;
            } else if p.is_file() {
                add_file(&p, paths)?;
            }
        }
        Value::Array(a) => {
            for v in a {
                input_paths(v, base, paths)?;
            }
        }
        Value::Object(o) => {
            for v in o.values() {
                input_paths(v, base, paths)?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// 快照存储的总配额与保留天数。CLI 从 `--snapshot-max-total-bytes` / `--snapshot-retention-days` 读，
/// 没给时看环境变量 `LYFLOW_SNAPSHOT_MAX_TOTAL_BYTES` / `LYFLOW_SNAPSHOT_RETENTION_DAYS`。
#[derive(Clone, Copy)]
pub(crate) struct StoreLimits {
    pub max_total_bytes: u64,
    /// 0 表示永久保留。
    pub retention_days: f64,
}

impl StoreLimits {
    pub(crate) const DEFAULT_MAX_TOTAL_BYTES: u64 = 10737418240;

    pub(crate) fn of(parsed: &Parsed) -> Result<Self, String> {
        let pick = |option: &str, var: &str| {
            parsed
                .one(option)
                .map(str::to_string)
                .or_else(|| std::env::var(var).ok())
        };
        let max_total_bytes = match pick(
            "snapshot-max-total-bytes",
            "LYFLOW_SNAPSHOT_MAX_TOTAL_BYTES",
        ) {
            None => Self::DEFAULT_MAX_TOTAL_BYTES,
            Some(v) => v.trim().parse::<u64>().map_err(|_| {
                "snapshot-max-total-bytes must be a nonnegative integer".to_string()
            })?,
        };
        let retention_days = match pick("snapshot-retention-days", "LYFLOW_SNAPSHOT_RETENTION_DAYS")
        {
            None => 0.0,
            Some(v) => v
                .trim()
                .parse::<f64>()
                .ok()
                .filter(|d| d.is_finite() && *d >= 0.0)
                .ok_or("snapshot-retention-days 必须是非负数")?,
        };
        Ok(Self {
            max_total_bytes,
            retention_days,
        })
    }

    fn retention(self) -> Option<std::time::Duration> {
        // 大到换算不成时长的天数等于永久保留
        std::time::Duration::try_from_secs_f64(self.retention_days * 86400.0)
            .ok()
            .filter(|d| !d.is_zero())
    }
}

/// 读快照的失败，按 HTTP 契约的状态码分（docs/http-transport.md「持久运行快照」）。
#[cfg(feature = "mcp")]
#[derive(Debug)]
pub(crate) enum SnapshotError {
    /// 400：快照 ID 不合法
    Invalid(String),
    /// 404：没有这个快照
    NotFound(String),
    /// 410：快照已过保留期，或这个输出没有捕获
    Gone(String),
    /// 500：读盘或解析失败
    Broken(String),
}

#[cfg(feature = "mcp")]
impl SnapshotError {
    pub(crate) fn status(&self) -> u16 {
        match self {
            SnapshotError::Invalid(_) => 400,
            SnapshotError::NotFound(_) => 404,
            SnapshotError::Gone(_) => 410,
            SnapshotError::Broken(_) => 500,
        }
    }

    pub(crate) fn message(&self) -> &str {
        match self {
            SnapshotError::Invalid(m)
            | SnapshotError::NotFound(m)
            | SnapshotError::Gone(m)
            | SnapshotError::Broken(m) => m,
        }
    }
}

/// 快照根的独占锁，线程之间、进程之间都有效。统计配额、改名发布和删除快照都要持锁：
/// Windows 上只要有人开着目录里的文件（查看 snapshot.json 也算），这个目录就改不了名。
fn lock_store(root: &Path) -> Result<std::fs::File, String> {
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(root.join(".snapshot-quota.lock"))
        .map_err(|e| e.to_string())?;
    lock.lock().map_err(|e| e.to_string())?;
    Ok(lock)
}

/// 改名或删除刚写好的快照文件和目录。杀毒软件会短暂打开刚写好的文件，Windows 上这时报拒绝访问（5）
/// 或文件被占用（32）：等它放手再试，2 秒还占着才报错。
pub(super) fn once_released(op: impl Fn() -> std::io::Result<()>) -> std::io::Result<()> {
    let started = std::time::Instant::now();
    loop {
        match op() {
            Err(e)
                if cfg!(windows)
                    && matches!(e.raw_os_error(), Some(5 | 32))
                    && started.elapsed() < std::time::Duration::from_secs(2) =>
            {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            done => return done,
        }
    }
}

/// 扫描配额时，别的捕获可能正在删自己的超额输出，宿主也可能在改名或清理：已经消失的不计入，
/// 其他读盘错误照报。
fn still_there<T>(found: std::io::Result<T>) -> Result<Option<T>, String> {
    match found {
        Ok(v) => Ok(Some(v)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// 一个快照根目录：`<root>/<snapshotId>/snapshot.json` 加输出文件。过期清理与读取都在这里。
pub(crate) struct SnapshotStore {
    root: PathBuf,
    limits: StoreLimits,
}

fn expired(manifest: &Path, retention: std::time::Duration) -> bool {
    std::fs::metadata(manifest)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.elapsed().ok())
        .is_some_and(|age| age > retention)
}

fn snapshot_id_ok(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

impl SnapshotStore {
    pub(crate) fn new(root: PathBuf, limits: StoreLimits) -> Self {
        SnapshotStore { root, limits }
    }

    #[cfg(feature = "mcp")]
    pub(crate) fn root(&self) -> &Path {
        &self.root
    }

    #[cfg(feature = "mcp")]
    pub(crate) fn limits(&self) -> StoreLimits {
        self.limits
    }

    /// 删掉过了保留期的快照（按 snapshot.json 的修改时间）。没设保留期时什么都不做；
    /// 暂存目录（还没有 snapshot.json 的）不动。删不掉的（别的进程正在读）留到下一次。
    pub(crate) fn prune(&self) {
        let Some(retention) = self.limits.retention() else {
            return;
        };
        let Ok(entries) = std::fs::read_dir(&self.root) else {
            return;
        };
        let Ok(_lock) = lock_store(&self.root) else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            if !name.to_str().is_some_and(snapshot_id_ok)
                || !entry.file_type().is_ok_and(|t| t.is_dir())
            {
                continue;
            }
            let manifest = entry.path().join("snapshot.json");
            if manifest.is_file() && expired(&manifest, retention) {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
    }

    /// 一个快照的目录与清单。
    #[cfg(feature = "mcp")]
    pub(crate) fn read(&self, id: &str) -> Result<(PathBuf, Value), SnapshotError> {
        if !snapshot_id_ok(id) {
            return Err(SnapshotError::Invalid(format!("不是有效的快照 ID：{id}")));
        }
        let dir = self.root.join(id);
        let manifest = dir.join("snapshot.json");
        if !manifest.is_file() {
            return Err(SnapshotError::NotFound(format!("没有快照 {id}")));
        }
        if self
            .limits
            .retention()
            .is_some_and(|r| expired(&manifest, r))
        {
            return Err(SnapshotError::Gone(format!("快照 {id} 已过保留期")));
        }
        let text = std::fs::read_to_string(&manifest)
            .map_err(|e| SnapshotError::Broken(format!("读取 {} 失败：{e}", manifest.display())))?;
        let value = serde_json::from_str(&text).map_err(|e| {
            SnapshotError::Broken(format!("{} 不是合法 JSON：{e}", manifest.display()))
        })?;
        Ok((dir, value))
    }
}

/// 快照取舍（policy、选中的输出、单次配额与存储上限）。CLI 从 `--capture-*` 读，MCP 从工具参数读。
pub(crate) struct CaptureOptions {
    pub policy: String,
    pub selected: Vec<(String, String)>,
    pub max_bytes: u64,
    pub limits: StoreLimits,
}

impl CaptureOptions {
    pub(crate) const DEFAULT_MAX_BYTES: u64 = 268435456;

    pub(crate) fn checked(self) -> Result<Self, String> {
        if !["all", "selected", "failures", "metrics"].contains(&self.policy.as_str()) {
            return Err("capture-policy must be all, selected, failures or metrics".into());
        }
        if self.policy == "selected" && self.selected.is_empty() {
            return Err("selected capture requires capture-output".into());
        }
        Ok(self)
    }

    fn from_parsed(parsed: &Parsed) -> Result<Self, String> {
        let max_bytes = match parsed.one("capture-max-bytes") {
            None => Self::DEFAULT_MAX_BYTES,
            Some(v) => v
                .parse::<u64>()
                .map_err(|_| "capture-max-bytes must be a nonnegative integer")?,
        };
        let limits = StoreLimits::of(parsed)?;
        let selected = parsed
            .many("capture-output")
            .iter()
            .map(|s| {
                s.split_once(':')
                    .filter(|(n, p)| !n.is_empty() && !p.is_empty())
                    .map(|(n, p)| (n.to_string(), p.to_string()))
                    .ok_or_else(|| format!("invalid capture-output: {s}"))
            })
            .collect::<Result<Vec<_>, _>>()?;
        Self {
            policy: parsed.one("capture-policy").unwrap_or("all").to_string(),
            selected,
            max_bytes,
            limits,
        }
        .checked()
    }
}

impl Capture {
    /// 选项写错是外层的 `Err`；开不了快照目录是里层的 `Err`，只影响这一次运行的快照。
    pub(crate) fn prepare_eval(
        parsed: &Parsed,
        core: &Arc<Core>,
        loaded: &Loaded,
    ) -> Result<Option<Result<Self, String>>, String> {
        let Some(root) = parsed.one("snapshot-root") else {
            return Ok(None);
        };
        let options = CaptureOptions::from_parsed(parsed)?;
        Ok(Some(Self::pending(Path::new(root), options, core, loaded)))
    }

    /// 在 `root` 下开一个 `pending-<ulid>` 目录，`save_pending` 存好之后改名成 runId。
    pub(crate) fn pending(
        root: &Path,
        options: CaptureOptions,
        core: &Arc<Core>,
        loaded: &Loaded,
    ) -> Result<Self, String> {
        let dir = root.join(format!("pending-{}", crate::ulid::new()));
        Self::create(&dir, options, &[], core, loaded)
    }

    /// 没存成时删掉 `pending-*` 目录：它计入总配额，留着会挤掉后面运行的快照。
    pub(crate) fn save_pending(
        self,
        core: &Arc<Core>,
        loaded: &Loaded,
        result: &RunResult,
    ) -> Result<String, String> {
        let dir = self.dir.clone();
        let root = dir.parent().unwrap().to_path_buf();
        let dest = root.join(result.run_id());
        if dest.exists() {
            return Err("snapshot already exists".into());
        }
        let published = self.write(core, loaded, result).and_then(|(_, _lock)| {
            once_released(|| std::fs::rename(&dir, &dest)).map_err(|e| e.to_string())
        });
        if let Err(e) = published {
            let _lock = lock_store(&root);
            let _ = once_released(|| std::fs::remove_dir_all(&dir));
            return Err(e);
        }
        Ok(result.run_id().to_string())
    }

    /// `input_files`：`--input` 实际读取的文件（`LoadedInputs::files`）。
    pub(crate) fn prepare(
        parsed: &Parsed,
        input_files: &[PathBuf],
        core: &Arc<Core>,
        loaded: &Loaded,
    ) -> Result<Option<Self>, String> {
        let Some(dir) = parsed.one("snapshot-dir") else {
            return Ok(None);
        };
        let options = CaptureOptions::from_parsed(parsed)?;
        Self::create(Path::new(dir), options, input_files, core, loaded).map(Some)
    }

    fn create(
        dir: &Path,
        options: CaptureOptions,
        input_files: &[PathBuf],
        core: &Arc<Core>,
        loaded: &Loaded,
    ) -> Result<Self, String> {
        let effective: Value = serde_json::from_str(
            &core
                .effective_params(&loaded.json, &loaded.base_dir)
                .map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
        let mut paths = Vec::new();
        let manifest: Value =
            serde_json::from_str(&core.manifest_json().map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
        for node in effective["nodes"].as_array().into_iter().flatten() {
            let op = manifest["operators"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|o| o["id"] == node["op"]);
            for param in node["params"].as_array().into_iter().flatten() {
                let desc = op
                    .and_then(|o| o["params"].as_array())
                    .into_iter()
                    .flatten()
                    .find(|p| p["name"] == param["param"]);
                let op = node["op"].as_str().unwrap_or_default();
                if desc.is_some_and(|p| is_input_path(op, p)) {
                    input_paths(&param["value"], Path::new(&loaded.base_dir), &mut paths)?;
                }
            }
        }
        for file in input_files {
            add_file(file, &mut paths)?;
        }
        let inputs = paths
            .iter()
            .map(|p| identity(p))
            .collect::<Result<Vec<_>, _>>()?;
        let dir = std::env::current_dir()
            .map_err(|e| e.to_string())?
            .join(dir);
        if let Some(parent) = dir.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            SnapshotStore::new(parent.to_path_buf(), options.limits).prune();
        }
        std::fs::create_dir(&dir)
            .map_err(|e| format!("snapshot directory must be new: {}: {e}", dir.display()))?;
        Ok(Self {
            dir,
            policy: options.policy,
            selected: options.selected,
            max_bytes: options.max_bytes,
            max_total_bytes: options.limits.max_total_bytes,
            effective,
            inputs,
        })
    }

    pub(crate) fn save(
        self,
        core: &Arc<Core>,
        loaded: &Loaded,
        result: &RunResult,
    ) -> Result<Value, String> {
        self.write(core, loaded, result)
            .map(|(manifest, _lock)| manifest)
    }

    /// 写好输出与清单，连同还没放开的配额锁一起返回：改名要在放锁之前做完，
    /// 否则别的捕获扫到一半目录就换了名字。
    fn write(
        self,
        core: &Arc<Core>,
        loaded: &Loaded,
        result: &RunResult,
    ) -> Result<(Value, std::fs::File), String> {
        let mut outputs = Vec::new();
        let mut used = 0u64;
        let mut node_ids: Vec<String> = loaded.doc.nodes.iter().map(|n| n.id.clone()).collect();
        for event in &result.events {
            if let Some(id) = event["nodeId"].as_str()
                && !node_ids.iter().any(|n| n == id)
            {
                node_ids.push(id.to_string());
            }
        }
        for node_id in &node_ids {
            let raw = core
                .output_info(result.run_id(), node_id)
                .map_err(|e| e.to_string())?;
            let info: Vec<Value> = core_ffi::parse_core_json(&raw, "输出信息")?;
            for mut item in info {
                let port = item["port"].as_str().unwrap_or_default().to_string();
                let ty = item["type"].as_str().unwrap_or_default().to_string();
                item["nodeId"] = json!(node_id);
                let binary = ty == "PointCloud" || ty == "Image" || ty == "Profile";
                let include = match self.policy.as_str() {
                    "selected" => self.selected.contains(&(node_id.clone(), port.clone())),
                    "failures" => {
                        result.status != "ok"
                            || result.summary().is_some_and(|s| {
                                s["status"]
                                    .as_str()
                                    .is_some_and(|v| v != "ok" && v != "pass")
                            })
                    }
                    "metrics" => !binary,
                    _ => true,
                };
                let missing = if !include {
                    Some("not_selected".to_string())
                } else if binary {
                    let name = format!(
                        "output-{}.{}",
                        outputs.len(),
                        if ty == "Image" {
                            "lyim"
                        } else if ty == "Profile" {
                            "lypr"
                        } else {
                            "pcd"
                        }
                    );
                    let file = self.dir.join(&name);
                    if item["byteSize"].as_u64().unwrap_or(0) > self.max_bytes.saturating_sub(used)
                    {
                        Some("quota_exceeded".to_string())
                    } else {
                        let saved = if ty == "Profile" {
                            core.output_profile(result.run_id(), node_id, &port, 0, 0)
                                .map_err(|e| e.to_string())
                                .and_then(|view| crate::profile_wire::encode_profile(&view))
                                .and_then(|bytes| {
                                    std::fs::write(&file, bytes).map_err(|e| e.to_string())
                                })
                        } else {
                            core.output_save(
                                result.run_id(),
                                node_id,
                                &port,
                                &file.to_string_lossy(),
                                "ascii",
                            )
                            .map_err(|e| e.to_string())
                        };
                        match saved {
                            Err(e) => {
                                let _ = std::fs::remove_file(&file);
                                Some(format!("capture_failed: {e}"))
                            }
                            Ok(()) => {
                                let size =
                                    std::fs::metadata(&file).map_err(|e| e.to_string())?.len();
                                if size > self.max_bytes.saturating_sub(used) {
                                    std::fs::remove_file(&file).map_err(|e| e.to_string())?;
                                    Some("quota_exceeded".to_string())
                                } else {
                                    used += size;
                                    item["file"] = json!(name);
                                    item["capturedBytes"] = json!(size);
                                    None
                                }
                            }
                        }
                    }
                } else if item.get("value").is_some_and(|v| !v.is_null()) {
                    let size = serde_json::to_vec(&item["value"])
                        .map_err(|e| e.to_string())?
                        .len() as u64;
                    if size > self.max_bytes.saturating_sub(used) {
                        Some("quota_exceeded".to_string())
                    } else {
                        used += size;
                        None
                    }
                } else {
                    Some("unsupported_type".to_string())
                };
                if let Some(reason) = missing {
                    item.as_object_mut().unwrap().remove("value");
                    item["missing"] = json!(reason);
                }
                outputs.push(item);
            }
        }
        for (node, port) in &self.selected {
            if !outputs
                .iter()
                .any(|o| o["nodeId"] == *node && o["port"] == *port)
            {
                outputs.push(json!({"nodeId":node,"port":port,"missing":"output_unavailable"}));
            }
        }
        let inputs: Vec<Value> = self
            .inputs
            .into_iter()
            .map(|mut before| {
                let after = identity(Path::new(before["path"].as_str().unwrap()));
                before["unchangedDuringRun"] = json!(
                    after
                        .as_ref()
                        .is_ok_and(|a| a["sha256"] == before["sha256"])
                );
                before
            })
            .collect();
        let manifest = json!({"schemaVersion":1,"snapshotId":result.run_id(),"runId":result.run_id(),
            "status":result.status,"graph":serde_json::from_str::<Value>(&loaded.json).map_err(|e|e.to_string())?,
            "baseDir":loaded.base_dir,"effectiveParams":self.effective,"engine":{"version":core.version(),"abiVersion":core.abi_version(),"buildIdentity":crate::disk_cache::build_identity(core).ok(),"corePath":core_ffi::dll_file()},
            "inputIdentityScope":"manifest path parameters except save mode and the inference engine cache; directories recursively enumerated, at most 10000 files / 32 levels; directory symlink entries excluded", "inputs":inputs,"outputs":outputs,"summary":result.summary(),
            "capture":{"policy":self.policy,"maxBytes":self.max_bytes,"capturedBytes":used,"budgetScope":"output payloads","maxTotalBytes":self.max_total_bytes}});
        let parent = self
            .dir
            .parent()
            .ok_or("snapshot directory has no parent")?;
        let lock = lock_store(parent)?;
        let mut total = manifest["outputs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|o| o["capturedBytes"].as_u64().unwrap_or(0))
            .sum::<u64>();
        for entry in std::fs::read_dir(parent).map_err(|e| e.to_string())? {
            let dir = entry.map_err(|e| e.to_string())?.path();
            let pending = dir
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("pending-"));
            if dir == self.dir || (!dir.join("snapshot.json").is_file() && !pending) {
                continue;
            }
            let Some(files) = still_there(std::fs::read_dir(dir))? else {
                continue;
            };
            for file in files {
                let Some(meta) = still_there(file.and_then(|f| f.metadata()))? else {
                    continue;
                };
                if meta.is_file() {
                    total = total.saturating_add(meta.len());
                }
            }
        }
        let bytes = serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?;
        if total.saturating_add(bytes.len() as u64) > self.max_total_bytes {
            let _ = once_released(|| std::fs::remove_dir_all(&self.dir));
            return Err(format!(
                "snapshot store quota exceeded ({} bytes); published snapshots and pending captures are counted; stop captures before manually inspecting/removing abandoned pending-* directories, or increase --snapshot-max-total-bytes",
                self.max_total_bytes
            ));
        }
        let tmp = self.dir.join("snapshot.json.tmp");
        std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
        once_released(|| std::fs::rename(&tmp, self.dir.join("snapshot.json")))
            .map_err(|e| e.to_string())?;
        Ok((manifest, lock))
    }
}

/// 杀毒软件扫描刚写完的快照时，Windows 不让删除、改名里面的文件，也不让给目录改名：等它放手后照常做完。
#[cfg(all(test, windows))]
#[test]
fn a_snapshot_is_moved_or_removed_once_a_scanner_lets_go_of_its_files() {
    use std::os::windows::fs::OpenOptionsExt;
    let dir = tempfile::tempdir().unwrap();
    let (from, to) = (dir.path().join("pending-1"), dir.path().join("1"));
    let file = from.join("snapshot.json");
    let ops: [&dyn Fn() -> std::io::Result<()>; 3] = [
        &|| std::fs::rename(&file, from.join("renamed")),
        &|| std::fs::rename(&from, &to),
        &|| std::fs::remove_dir_all(&from),
    ];
    for op in ops {
        let _ = std::fs::create_dir(&from);
        std::fs::write(&file, "{}").unwrap();
        let scanning = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(&file)
            .unwrap();
        assert!(op().is_err());
        let scanner = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(100));
            drop(scanning);
        });
        once_released(op).unwrap();
        scanner.join().unwrap();
    }
    assert!(to.join("snapshot.json").is_file() && !from.exists());
}
