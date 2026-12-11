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
            let p = p.canonicalize().map_err(|e| e.to_string())?;
            if !paths.contains(&p) {
                paths.push(p);
            }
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
                let p = p.canonicalize().map_err(|e| e.to_string())?;
                if !paths.contains(&p) {
                    paths.push(p);
                }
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

/// 快照取舍（policy、选中的输出、单次与总量配额）。CLI 从 `--capture-*` 读，MCP 从工具参数读。
pub(crate) struct CaptureOptions {
    pub policy: String,
    pub selected: Vec<(String, String)>,
    pub max_bytes: u64,
    pub max_total_bytes: u64,
}

impl CaptureOptions {
    pub(crate) const DEFAULT_MAX_BYTES: u64 = 268435456;
    pub(crate) const DEFAULT_MAX_TOTAL_BYTES: u64 = 10737418240;

    pub(crate) fn checked(self) -> Result<Self, String> {
        if !["all", "selected", "failures", "metrics"].contains(&self.policy.as_str()) {
            return Err("capture-policy must be all, selected, failures or metrics".into());
        }
        if self.policy == "selected" && self.selected.is_empty() {
            return Err("selected capture requires capture-output".into());
        }
        Ok(self)
    }

    /// `--snapshot-max-total-bytes`，没给时看环境变量 `LYFLOW_SNAPSHOT_MAX_TOTAL_BYTES`，都没有用默认值。
    pub(crate) fn max_total_bytes_of(parsed: &Parsed) -> Result<u64, String> {
        let env = std::env::var("LYFLOW_SNAPSHOT_MAX_TOTAL_BYTES").ok();
        match parsed.one("snapshot-max-total-bytes").or(env.as_deref()) {
            None => Ok(Self::DEFAULT_MAX_TOTAL_BYTES),
            Some(v) => v
                .trim()
                .parse::<u64>()
                .map_err(|_| "snapshot-max-total-bytes must be a nonnegative integer".to_string()),
        }
    }

    fn from_parsed(parsed: &Parsed) -> Result<Self, String> {
        let max_bytes = match parsed.one("capture-max-bytes") {
            None => Self::DEFAULT_MAX_BYTES,
            Some(v) => v
                .parse::<u64>()
                .map_err(|_| "capture-max-bytes must be a nonnegative integer")?,
        };
        let max_total_bytes = Self::max_total_bytes_of(parsed)?;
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
            max_total_bytes,
        }
        .checked()
    }
}

impl Capture {
    pub(crate) fn prepare_eval(
        parsed: &Parsed,
        core: &Arc<Core>,
        loaded: &Loaded,
    ) -> Result<Option<Self>, String> {
        let Some(root) = parsed.one("snapshot-root") else {
            return Ok(None);
        };
        let options = CaptureOptions::from_parsed(parsed)?;
        Self::pending(Path::new(root), options, parsed.many("input"), core, loaded).map(Some)
    }

    /// 在 `root` 下开一个 `pending-<ulid>` 目录，`save_pending` 存好之后改名成 runId。
    pub(crate) fn pending(
        root: &Path,
        options: CaptureOptions,
        input_specs: &[String],
        core: &Arc<Core>,
        loaded: &Loaded,
    ) -> Result<Self, String> {
        let dir = root.join(format!("pending-{}", crate::ulid::new()));
        Self::create(&dir, options, input_specs, core, loaded)
    }

    pub(crate) fn save_pending(
        self,
        core: &Arc<Core>,
        loaded: &Loaded,
        result: &RunResult,
    ) -> Result<String, String> {
        let dir = self.dir.clone();
        let dest = dir.parent().unwrap().join(result.run_id());
        if dest.exists() {
            return Err("snapshot already exists".into());
        }
        self.save(core, loaded, result)?;
        std::fs::rename(dir, dest).map_err(|e| e.to_string())?;
        Ok(result.run_id().to_string())
    }

    pub(crate) fn prepare(
        parsed: &Parsed,
        core: &Arc<Core>,
        loaded: &Loaded,
    ) -> Result<Option<Self>, String> {
        let Some(dir) = parsed.one("snapshot-dir") else {
            return Ok(None);
        };
        let options = CaptureOptions::from_parsed(parsed)?;
        Self::create(Path::new(dir), options, parsed.many("input"), core, loaded).map(Some)
    }

    fn create(
        dir: &Path,
        options: CaptureOptions,
        input_specs: &[String],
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
                if desc.is_some_and(|p| p["type"] == "path" && p["mode"] != "save") {
                    input_paths(&param["value"], Path::new(&loaded.base_dir), &mut paths)?;
                }
            }
        }
        for spec in input_specs {
            if let Some((_, file)) = spec.split_once('=') {
                input_paths(&json!(file), Path::new(&loaded.base_dir), &mut paths)?;
            }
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
        }
        std::fs::create_dir(&dir)
            .map_err(|e| format!("snapshot directory must be new: {}: {e}", dir.display()))?;
        Ok(Self {
            dir,
            policy: options.policy,
            selected: options.selected,
            max_bytes: options.max_bytes,
            max_total_bytes: options.max_total_bytes,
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
            "inputIdentityScope":"manifest path parameters except save mode; directories recursively enumerated, at most 10000 files / 32 levels; directory symlink entries excluded", "inputs":inputs,"outputs":outputs,"summary":result.summary(),
            "capture":{"policy":self.policy,"maxBytes":self.max_bytes,"capturedBytes":used,"budgetScope":"output payloads","maxTotalBytes":self.max_total_bytes}});
        let parent = self
            .dir
            .parent()
            .ok_or("snapshot directory has no parent")?;
        let lock = std::fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(parent.join(".snapshot-quota.lock"))
            .map_err(|e| e.to_string())?;
        lock.lock().map_err(|e| e.to_string())?;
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
            for file in std::fs::read_dir(dir).map_err(|e| e.to_string())? {
                let file = file.map_err(|e| e.to_string())?;
                if file.file_type().map_err(|e| e.to_string())?.is_file() {
                    total = total.saturating_add(file.metadata().map_err(|e| e.to_string())?.len());
                }
            }
        }
        let bytes = serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?;
        if total.saturating_add(bytes.len() as u64) > self.max_total_bytes {
            std::fs::remove_dir_all(&self.dir).map_err(|e| e.to_string())?;
            return Err(format!(
                "snapshot store quota exceeded ({} bytes); published snapshots and pending captures are counted; stop captures before manually inspecting/removing abandoned pending-* directories, or increase --snapshot-max-total-bytes",
                self.max_total_bytes
            ));
        }
        let tmp = self.dir.join("snapshot.json.tmp");
        std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
        std::fs::rename(tmp, self.dir.join("snapshot.json")).map_err(|e| e.to_string())?;
        Ok(manifest)
    }
}
