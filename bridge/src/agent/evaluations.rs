//! 冻结评估：把图、样本集、划分、参数组与构建身份落成快照，按快照在本进程里跑 `lyflow eval`，记下预算与状态；
//! 续跑之前核对快照与输入，漂移就拒绝。目录是 `<工作目录>/evaluations/<evaluationId>/`，
//! snapshot.json 与 state.json 的格式在这里定义并带 schemaVersion，版本不符的记录不读。

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::File;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use schemars::JsonSchema;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use super::artifacts::ArtifactStore;
use super::catalog::manifest;
use super::invoke::{
    Line, classify, diagnostics, graph_params_argv, invoke, invoke_collect, objects, of_kind,
    push_opt, repeated, row_progress, stderr_tail,
};
use super::registry::Progress;
use super::run::{CaptureInput, cancel_after, capture_options};
use super::session::is_id;
use super::summary::{Projection, project_value};
use super::tuning::{Parameter, Tuning, generate_candidates, param_spec, parameter_roles};
use crate::cli::snapshot::{StoreLimits, is_input_path};
use crate::cli::{EXIT_OK, EXIT_USAGE, RunGroup, core_info, defaults_by_op, read_graph, sink_of};
use crate::eval::{
    Sample, axis_param_sets, collect_samples, combine_param_sets, parse_param_file, parse_samples,
    row_failed, samples_jsonl, snapshot_error,
};

const SCHEMA_VERSION: u64 = 1;
const DEFAULT_TIME_BUDGET_MS: u64 = 600_000;
/// get_evaluation 回传的统计条数与每条的组数；完整的在 summariesArtifact。
const MAX_SUMMARIES: usize = 100;
const MAX_GROUPS: usize = 20;
const MAX_ASSIGNMENTS: usize = 30;
const MAX_STDERR_CHARS: usize = 2000;

/// 值的 SHA-256，对 canonical_json 的文本算（与 inspect_graph 的 graphHash 同一种算法）。
pub(crate) fn digest(value: &Value) -> String {
    crate::hex::lower(Sha256::digest(
        crate::recipe::canonical_json(value).as_bytes(),
    ))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        v => v.to_string(),
    }
}

/// 文件或目录的身份。
#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub(crate) struct Identity {
    pub path: PathBuf,
    pub bytes: u64,
    pub sha256: String,
}

fn file_identity(p: &Path) -> Result<(u64, String), String> {
    let v =
        crate::cli::snapshot::identity(p).map_err(|e| format!("读取 {} 失败：{e}", p.display()))?;
    Ok((v["bytes"].as_u64().unwrap_or(0), text(&v["sha256"])))
}

fn visit_dir(dir: &Path, relative: &str, hash: &mut Sha256, bytes: &mut u64) -> Result<(), String> {
    let read = |e: std::io::Error| format!("读取目录 {} 失败：{e}", dir.display());
    let mut entries = std::fs::read_dir(dir)
        .map_err(read)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(read)?;
    entries.sort_by_key(std::fs::DirEntry::file_name);
    for entry in entries {
        let kind = entry.file_type().map_err(read)?;
        let name = format!("{relative}/{}", entry.file_name().to_string_lossy());
        if kind.is_symlink() {
            return Err(format!("输入目录里有符号链接：{}", entry.path().display()));
        }
        if kind.is_dir() {
            hash.update(format!("directory:{name}\n"));
            visit_dir(&entry.path(), &name, hash, bytes)?;
        } else {
            let (n, sha) = file_identity(&entry.path())?;
            hash.update(format!("file:{name}:{n}:{sha}\n"));
            *bytes += n;
        }
    }
    Ok(())
}

/// 目录按相对路径排序，逐个文件计入它的大小与哈希；目录里有符号链接时报错。
pub(crate) fn identity(path: &Path) -> Result<Identity, String> {
    let path = std::path::absolute(path).map_err(|e| format!("{}：{e}", path.display()))?;
    if !path.is_dir() {
        let (bytes, sha256) = file_identity(&path)?;
        return Ok(Identity {
            path,
            bytes,
            sha256,
        });
    }
    let mut hash = Sha256::new();
    let mut bytes = 0;
    visit_dir(&path, "", &mut hash, &mut bytes)?;
    Ok(Identity {
        path,
        bytes,
        sha256: crate::hex::lower(hash.finalize()),
    })
}

/// 本进程的可执行文件：执行与评分都编在里面。运行中的可执行文件不会变，算一次就记住。
fn executable() -> Result<Identity, String> {
    static EXE: OnceLock<Result<Identity, String>> = OnceLock::new();
    EXE.get_or_init(|| {
        std::env::current_exe()
            .map_err(|e| format!("找不到本进程的可执行文件：{e}"))
            .and_then(|p| identity(&p))
    })
    .clone()
}

#[derive(Deserialize, Serialize, JsonSchema, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Split {
    /// 分组标签键，例如 workpiece：同一组的帧只落在一个划分里
    pub group_tag: String,
    /// 分组排序的种子，默认 lyflow-v1；同一种子、同一批组得到同一个划分，与样本顺序无关
    #[serde(default = "default_seed")]
    pub seed: String,
    /// 三者之和为 1，默认 0.6 / 0.2 / 0.2
    #[serde(default = "default_train")]
    pub train: f64,
    #[serde(default = "default_rest")]
    pub validation: f64,
    #[serde(default = "default_rest")]
    pub holdout: f64,
}

fn default_seed() -> String {
    "lyflow-v1".into()
}

fn default_train() -> f64 {
    0.6
}

fn default_rest() -> f64 {
    0.2
}

#[derive(Deserialize, Serialize, JsonSchema, Clone, Copy, PartialEq, Default)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Partition {
    #[default]
    All,
    Train,
    Validation,
    Holdout,
}

impl Partition {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Partition::All => "all",
            Partition::Train => "train",
            Partition::Validation => "validation",
            Partition::Holdout => "holdout",
        }
    }
}

#[derive(Deserialize, Serialize, JsonSchema, Clone, Copy, PartialEq, Default)]
#[serde(rename_all = "lowercase")]
pub(crate) enum CachePolicy {
    #[default]
    Cold,
    Warm,
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Status {
    Prepared,
    Running,
    Complete,
    Cancelled,
    Timeout,
    Interrupted,
    Failed,
    BudgetExhausted,
}

/// 冻结进快照、每次运行都照着它拼 `lyflow eval` 的选项。
#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Args {
    pub metric: Vec<String>,
    pub holdout: Option<String>,
    pub group_by: Option<String>,
    pub csv: Option<PathBuf>,
    pub graph_params: Map<String, Value>,
    pub summary: bool,
    pub jobs: Option<u32>,
    pub capture: Option<CaptureInput>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Overrides {
    pub set: Vec<String>,
    pub graph_params: Map<String, Value>,
    pub recipe: Option<PathBuf>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Snapshot {
    pub schema_version: u64,
    pub id: String,
    /// Unix 毫秒
    pub created_at: u64,
    pub source_graph: PathBuf,
    pub source_overrides: Overrides,
    /// 冻结的图：源图的副本，已经写进 set / recipe / graphParams
    pub graph_path: PathBuf,
    pub base_dir: PathBuf,
    pub graph_hash: String,
    pub dataset_hash: String,
    pub split: Option<Split>,
    pub split_assignment: BTreeMap<String, String>,
    pub partition: Partition,
    /// core 身份（get_environment 的 core）加本进程可执行文件的身份
    pub build: Value,
    pub manifest_hash: String,
    /// 路径参数与库算子目录里的文件
    pub dependencies: Vec<Identity>,
    /// `<节点>.<参数>` 与顶层图参数 → 调参角色、冻结时的生效值、绑定到的顶层参数
    pub parameters: BTreeMap<String, Parameter>,
    pub args: Args,
    pub sample_count: usize,
    pub param_sets: Vec<Map<String, Value>>,
    pub snapshot_files: Vec<Identity>,
    pub cache_policy: CachePolicy,
    pub tuning: Option<Tuning>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct State {
    pub schema_version: u64,
    pub evaluation_id: String,
    pub status: Status,
    pub snapshot_hash: String,
    pub row_count: u64,
    pub attempts: u32,
    pub started_runs: u64,
    pub elapsed_ms: u64,
    pub run_budget: u64,
    pub time_budget_ms: u64,
    /// Unix 毫秒
    pub started_at: Option<u64>,
    /// 运行中 elapsedMs 最近一次记下的时刻
    pub checkpoint_at: Option<u64>,
    pub finished_at: Option<u64>,
    pub exit_code: Option<i32>,
    pub argv: Option<Vec<String>>,
    pub summaries: Vec<Value>,
    pub quality_summaries: Vec<Value>,
    pub stderr: Option<String>,
    pub integrity: Vec<String>,
    pub rows_artifact: Option<Value>,
    pub snapshot_artifact: Value,
    pub summaries_artifact: Option<Value>,
}

pub(crate) struct Record {
    pub snapshot: Snapshot,
    pub state: State,
}

pub(crate) enum Samples {
    /// 内联的样本，格式与样本集 JSONL 的一行相同（lyflow://schema/eval-sample）
    Inline(Vec<Map<String, Value>>),
    /// `lyflow samples` 的样本集选项；空的就是「按图本身跑一次」
    Selectors(Vec<String>),
}

/// 一次冻结评估要的全部输入，路径都已按工作区解析。
pub(crate) struct Request {
    pub graph_path: PathBuf,
    pub base_dir: Option<PathBuf>,
    pub set: Vec<String>,
    pub recipe: Option<PathBuf>,
    pub samples: Samples,
    pub split: Option<Split>,
    pub partition: Partition,
    /// 显式参数组；带 tuning 时由搜索空间生成，这里不用
    pub params: Vec<Map<String, Value>>,
    /// 轴展开 `<节点>.<参数>=<起>:<止>:<档数>`
    pub axes: Vec<String>,
    pub args: Args,
    pub cache_policy: CachePolicy,
    pub max_runs: Option<u64>,
    pub timeout_ms: Option<u64>,
    /// 参数组自己会写的顶层参数不再用 graphParams 钉住（调参时候选要能改基线）
    pub vary_baseline: bool,
    pub tuning: Option<Tuning>,
}

/// resume_job 追加的预算。
#[derive(Default, Clone, Copy)]
pub(crate) struct Grant {
    pub runs: u64,
    pub ms: u64,
}

#[derive(Default)]
pub(crate) struct Query {
    pub offset: usize,
    pub limit: usize,
    pub failures_only: bool,
    pub sample: Option<String>,
    pub param_set: Option<u64>,
}

/// 按工件分组冻结 train / validation / holdout：一组只进一个划分，组的次序由种子哈希决定，与样本顺序无关。
/// 每个样本的 tags.split 写上它的划分，返回 组 → 划分。
pub(crate) fn freeze_splits(
    samples: &mut [Sample],
    spec: Option<&Split>,
) -> Result<BTreeMap<String, String>, String> {
    let Some(spec) = spec else {
        return Ok(BTreeMap::new());
    };
    let fractions = [spec.train, spec.validation, spec.holdout];
    if !fractions.iter().all(|f| f.is_finite() && *f >= 0.0)
        || (fractions.iter().sum::<f64>() - 1.0).abs() > 1e-9
    {
        return Err("split 的 train + validation + holdout 必须等于 1".into());
    }
    let mut groups = BTreeSet::new();
    for s in samples.iter() {
        let group = s
            .tags
            .get(&spec.group_tag)
            .ok_or_else(|| format!("样本 {} 缺分组标签 {}", s.id, spec.group_tag))?;
        groups.insert(group.clone());
    }
    let mut groups: Vec<String> = groups.into_iter().collect();
    groups.sort_by_cached_key(|g| digest(&json!([spec.seed, g])));
    let n = groups.len();
    if n < fractions.iter().filter(|f| **f > 0.0).count() {
        return Err("工件组数不足，无法划分所有非零 partition".into());
    }
    let mut counts = fractions.map(|f| (n as f64 * f).floor() as usize);
    while counts.iter().sum::<usize>() < n {
        let remainder = |i: usize| n as f64 * fractions[i] - counts[i] as f64;
        let i = (0..3)
            .max_by(|&a, &b| remainder(a).total_cmp(&remainder(b)).then(b.cmp(&a)))
            .unwrap_or(0);
        counts[i] += 1;
    }
    for i in 0..3 {
        if fractions[i] > 0.0 && counts[i] == 0 {
            let donor = (0..3)
                .max_by(|&a, &b| counts[a].cmp(&counts[b]).then(b.cmp(&a)))
                .unwrap_or(0);
            counts[donor] -= 1;
            counts[i] += 1;
        }
    }
    let assignment: BTreeMap<String, String> = groups
        .into_iter()
        .enumerate()
        .map(|(i, g)| {
            let side = if i < counts[0] {
                "train"
            } else if i < counts[0] + counts[1] {
                "validation"
            } else {
                "holdout"
            };
            (g, side.to_string())
        })
        .collect();
    for s in samples.iter_mut() {
        let side = assignment[&s.tags[&spec.group_tag]].clone();
        s.tags.insert("split".into(), side);
    }
    Ok(assignment)
}

/// 先写同目录的临时文件再改名，读的一方不会看到写了一半的状态。
fn save(file: &Path, value: &impl Serialize) -> Result<(), String> {
    let text = serde_json::to_string(value).map_err(|e| e.to_string())?;
    crate::patch::write_atomic(file, &text)
}

fn write(file: &Path, text: &str) -> Result<(), String> {
    std::fs::write(file, text).map_err(|e| format!("写入 {} 失败：{e}", file.display()))
}

fn copy(from: &Path, to: &Path) -> Result<(), String> {
    std::fs::copy(from, to)
        .map(|_| ())
        .map_err(|e| format!("复制 {} 失败：{e}", from.display()))
}

fn read_versioned<T: DeserializeOwned>(file: &Path, id: &str) -> Result<T, String> {
    let name = file.file_name().unwrap_or_default().to_string_lossy();
    let text =
        std::fs::read_to_string(file).map_err(|e| format!("读取评估 {id} 的 {name} 失败：{e}"))?;
    let value: Value = serde_json::from_str(&text)
        .map_err(|e| format!("评估 {id} 的 {name} 不是合法 JSON：{e}"))?;
    if value.get("schemaVersion") != Some(&json!(SCHEMA_VERSION)) {
        return Err(format!(
            "评估 {id} 的 {name} 不是当前格式（schemaVersion {}，当前 {SCHEMA_VERSION}）：\
             旧版写下的评估记录不再读取，需要重新评估",
            value["schemaVersion"]
        ));
    }
    serde_json::from_value(value)
        .map_err(|e| format!("评估 {id} 的 {name} 与当前格式不符（{e}），需要重新评估"))
}

fn snapshot_hash(snapshot: &Snapshot) -> Result<String, String> {
    Ok(digest(
        &serde_json::to_value(snapshot).map_err(|e| e.to_string())?,
    ))
}

/// 文件里的每一行 eval_row：`visit(行, 原文)`。文件还没有时什么都不做。
/// 没有换行结尾的末行是追加到一半（进程中途退出或正在写）的，不算；续跑重写文件时随之丢掉。
pub(crate) fn each_row(path: &Path, mut visit: impl FnMut(&Value, &str)) -> Result<(), String> {
    let Ok(file) = File::open(path) else {
        return Ok(());
    };
    let mut reader = std::io::BufReader::new(file);
    let mut bytes = Vec::new();
    for i in 0.. {
        bytes.clear();
        reader
            .read_until(b'\n', &mut bytes)
            .map_err(|e| format!("读取 {} 失败：{e}", path.display()))?;
        let Some(complete) = bytes.strip_suffix(b"\n") else {
            break;
        };
        let line = std::str::from_utf8(complete)
            .map_err(|e| format!("{} 第 {} 行不是 UTF-8：{e}", path.display(), i + 1))?;
        let line = line.strip_suffix('\r').unwrap_or(line);
        if line.trim().is_empty() {
            continue;
        }
        let row: Value = serde_json::from_str(line)
            .map_err(|e| format!("{} 第 {} 行不是合法 JSON：{e}", path.display(), i + 1))?;
        if row["kind"] == "eval_row" {
            visit(&row, line);
        }
    }
    Ok(())
}

fn row_key(row: &Value) -> String {
    format!("{}:{}", row["paramSet"], text(&row["sample"]))
}

/// 参数组的冻结写法：节点参数写成 `<节点>.<参数>`、值是实际写进图的（向量参数已展开），顶层参数写名字。
fn frozen(ps: &crate::eval::ParamSet) -> Map<String, Value> {
    let mut out = ps.display.clone();
    for (node, param, value) in &ps.writes {
        out.insert(format!("{node}.{param}"), value.clone());
    }
    out
}

pub(crate) fn path_text(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

/// 运行要读的路径参数引用的文件，加上库算子目录里的图定义：它们变了，冻结的结果就不再成立。
/// 路径参数指向的文件：相对路径从 baseDir 解析。
pub(crate) fn input_path(base_dir: &Path, value: &str) -> PathBuf {
    let path = base_dir.join(value);
    std::path::absolute(&path).unwrap_or(path)
}

/// 一个样本在某个参数组下、节点参数 `key` 实际取的值，与 eval 的叠加顺序一致：绑定到顶层参数的取
/// 样本 graphParams > 固定的 graphParams > 参数组 > 冻结图，其余取 样本 set > 参数组 > 冻结图。
pub(crate) fn applied<'a>(
    key: &str,
    parameter: &'a Parameter,
    pinned: &'a Map<String, Value>,
    candidate: &'a Map<String, Value>,
    set: &'a Map<String, Value>,
    graph_params: &'a Map<String, Value>,
) -> &'a Value {
    match &parameter.bound {
        Some(b) => graph_params
            .get(b)
            .or_else(|| pinned.get(b))
            .or_else(|| candidate.get(b)),
        None => set.get(key).or_else(|| candidate.get(key)),
    }
    .unwrap_or(&parameter.value)
}

/// 每个样本在每个参数组下真正读的路径参数文件（被样本或参数组覆盖掉的基线路径不算），加上库算子目录里的文件。
fn dependencies(
    paths: &BTreeSet<String>,
    parameters: &BTreeMap<String, Parameter>,
    pinned: &Map<String, Value>,
    samples: &[Sample],
    param_sets: &[Map<String, Value>],
    base_dir: &Path,
    library_dirs: &Value,
) -> Result<Vec<Identity>, String> {
    let mut files = BTreeSet::new();
    for s in samples {
        let set: Map<String, Value> = s.set.iter().cloned().collect();
        for candidate in param_sets {
            for key in paths {
                let Some(parameter) = parameters.get(key) else {
                    continue;
                };
                let value = applied(key, parameter, pinned, candidate, &set, &s.graph_params);
                if let Some(v) = value.as_str().filter(|v| !v.is_empty()) {
                    files.insert(input_path(base_dir, v));
                }
            }
        }
    }
    fn walk(dir: &Path, files: &mut BTreeSet<PathBuf>) {
        for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let path = entry.path();
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let name = entry.file_name().to_string_lossy().into_owned();
            if kind.is_dir() {
                walk(&path, files);
            } else if kind.is_file()
                && (name.ends_with(".lyflow-op.json") || name.ends_with(".lyflow.json"))
            {
                files.insert(path);
            }
        }
    }
    for dir in library_dirs.as_array().into_iter().flatten() {
        if let Some(dir) = dir.as_str() {
            walk(Path::new(dir), &mut files);
        }
    }
    files.iter().map(|f| identity(f)).collect()
}

/// 一次运行占着 `active` 里的一格，收尾（或线程中途崩溃）时让出来。
struct Active {
    store: Evaluations,
    id: String,
    group: Arc<RunGroup>,
    _lock: File,
}

/// 评估目录里的运行锁：跑它的进程一直拿着，进程退出时由系统放掉。拿不到（`None`）说明另一个进程正在跑它。
fn run_lock(dir: &Path) -> Result<Option<File>, String> {
    let path = dir.join("run.lock");
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&path)
        .map_err(|e| format!("打开 {} 失败：{e}", path.display()))?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(e)) => Err(format!("锁 {} 失败：{e}", path.display())),
    }
}

impl Drop for Active {
    fn drop(&mut self) {
        lock(&self.store.0.active).remove(&self.id);
    }
}

/// 处理记着 running、本进程没在跑的记录。拿不到运行锁就是另一个进程正在跑，原样返回。
/// 拿到了也要重读：它可能在 `state` 读出来之后才写完收尾状态、放掉锁。重读仍是 running 才改成 interrupted，锁拿到写完为止。
pub(super) fn settle_abandoned(dir: &Path, id: &str, state: State) -> Result<State, String> {
    let Some(_lock) = run_lock(dir)? else {
        return Ok(state);
    };
    let file = dir.join("state.json");
    let mut state: State = read_versioned(&file, id)?;
    if state.status == Status::Running {
        state.status = Status::Interrupted;
        save(&file, &state)?;
    }
    Ok(state)
}

/// 一次运行中随 stdout 逐行更新的东西。
struct Tracker {
    state: State,
    state_path: PathBuf,
    seen: BTreeSet<String>,
    rows: File,
    attempt: File,
    lines: Vec<Value>,
    emitted: u64,
    progress: Option<Progress>,
    budget: bool,
    error: Option<String>,
    /// 这次开跑前已经用掉的时长与这次的起点：每次落盘都记上，进程中途退出后续跑不会白得预算
    elapsed_before: u64,
    started: Instant,
}

impl Tracker {
    fn line(&mut self, text: &str) {
        if let Err(e) = writeln!(self.attempt, "{text}") {
            self.error.get_or_insert(e.to_string());
        }
        let Some(Line::Object(value)) = classify(text) else {
            return;
        };
        match value["kind"].as_str() {
            Some("eval_started") => {
                self.state.started_runs += 1;
                self.persist();
            }
            Some("eval_row") => {
                if !self.seen.insert(row_key(&value)) {
                    self.error
                        .get_or_insert("eval 重复交出同一个参数组 × 样本".into());
                    return;
                }
                if let Err(e) = writeln!(self.rows, "{text}") {
                    self.error.get_or_insert(e.to_string());
                }
                self.state.row_count += 1;
                self.persist();
                self.emitted += 1;
                if let Some(report) = &self.progress {
                    row_progress(report, self.emitted, &value);
                }
            }
            Some("eval_budget") => self.budget = true,
            _ => self.lines.push(value),
        }
    }

    fn elapsed_ms(&self) -> u64 {
        self.elapsed_before + self.started.elapsed().as_millis() as u64
    }

    fn persist(&mut self) {
        self.state.elapsed_ms = self.elapsed_ms();
        self.state.checkpoint_at = Some(now_ms());
        if let Err(e) = save(&self.state_path, &self.state) {
            self.error.get_or_insert(e);
        }
    }
}

/// 评估记录与在跑的评估。克隆是同一份：后台任务的线程各拿一份。
#[derive(Clone)]
pub(crate) struct Evaluations(Arc<Inner>);

struct Inner {
    root: PathBuf,
    artifacts: ArtifactStore,
    snapshots: PathBuf,
    snapshot_limits: StoreLimits,
    /// 在跑的评估 → 它的取消范围（cancel_job 取消它）
    active: Mutex<HashMap<String, Arc<RunGroup>>>,
    threads: Mutex<Vec<JoinHandle<()>>>,
}

impl Evaluations {
    pub(crate) fn new(
        work_dir: &Path,
        artifacts: ArtifactStore,
        snapshots: PathBuf,
        snapshot_limits: StoreLimits,
    ) -> Self {
        Evaluations(Arc::new(Inner {
            root: work_dir.join("evaluations"),
            artifacts,
            snapshots,
            snapshot_limits,
            active: Mutex::default(),
            threads: Mutex::default(),
        }))
    }

    pub(crate) fn artifacts(&self) -> &ArtifactStore {
        &self.0.artifacts
    }

    pub(crate) fn dir(&self, id: &str) -> Result<PathBuf, String> {
        if !is_id(id) {
            return Err(format!(
                "不是有效的 evaluationId：{id}（旧版 MCP 的评估记录不再读取，需要重新评估）"
            ));
        }
        Ok(self.0.root.join(id))
    }

    /// 读一条记录，核对快照哈希。记着 running、本进程没在跑、也没有别的进程拿着运行锁的（跑它的进程退出过）改成 interrupted。
    pub(crate) fn load(&self, id: &str) -> Result<Record, String> {
        let dir = self.dir(id)?;
        if !dir.join("state.json").is_file() {
            return Err(format!("没有评估 {id}"));
        }
        // 拿着 active 的锁读状态：在跑的那次收尾时先写完状态再让出 active，不会被误标成 interrupted
        let active = lock(&self.0.active);
        let snapshot: Snapshot = read_versioned(&dir.join("snapshot.json"), id)?;
        let mut state: State = read_versioned(&dir.join("state.json"), id)?;
        if snapshot_hash(&snapshot)? != state.snapshot_hash {
            return Err(format!("评估 {id} 的快照已改变；拒绝续跑、比较与导出"));
        }
        if state.status == Status::Running && !active.contains_key(id) {
            state = settle_abandoned(&dir, id, state)?;
        }
        Ok(Record { snapshot, state })
    }

    /// 冻结一次评估，返回 evaluationId。`check` 在快照落盘之前看一眼（调参的角色锁定）；不过就整个删掉。
    pub(crate) fn prepare(
        &self,
        request: Request,
        check: impl FnOnce(&Snapshot, &[Sample]) -> Result<(), String>,
    ) -> Result<String, String> {
        let id = crate::ulid::new();
        let dir = self.dir(&id)?;
        std::fs::create_dir_all(&dir).map_err(|e| format!("建目录 {} 失败：{e}", dir.display()))?;
        let budgets = (request.max_runs, request.timeout_ms);
        let done = self
            .freeze(&id, &dir, request)
            .and_then(|(snapshot, samples)| {
                check(&snapshot, &samples)?;
                self.commit(&dir, &snapshot, budgets)
            });
        if done.is_err() {
            let _ = std::fs::remove_dir_all(&dir);
        }
        done.map(|()| id)
    }

    fn freeze(
        &self,
        id: &str,
        dir: &Path,
        req: Request,
    ) -> Result<(Snapshot, Vec<Sample>), String> {
        let mut samples = match &req.samples {
            Samples::Inline(items) => {
                let text: String = items
                    .iter()
                    .map(|s| format!("{}\n", Value::Object(s.clone())))
                    .collect();
                parse_samples(&text, "samples")?
            }
            Samples::Selectors(argv) => {
                let parsed = crate::cli::parse_command("samples", argv)?;
                collect_samples(&parsed, &sink_of(std::io::sink()))?
            }
        };
        let split_assignment = freeze_splits(&mut samples, req.split.as_ref())?;
        let selected: Vec<Sample> = samples
            .iter()
            .filter(|s| {
                req.partition == Partition::All
                    || s.tags.get("split").map(String::as_str) == Some(req.partition.name())
            })
            .cloned()
            .collect();
        if selected.is_empty() {
            return Err(format!(
                "划分 {} 没有样本；检查工件组数和比例",
                req.partition.name()
            ));
        }
        let dataset = samples_jsonl(&samples);
        let dataset_hash = crate::hex::lower(Sha256::digest(dataset.as_bytes()));
        write(&dir.join("samples.jsonl"), &samples_jsonl(&selected))?;
        write(&dir.join("dataset.jsonl"), &dataset)?;

        let graph_path = dir.join("graph.lyflow.json");
        copy(&req.graph_path, &graph_path)?;
        copy(&req.graph_path, &dir.join("source.lyflow.json"))?;
        let base_dir = match &req.base_dir {
            Some(d) => d.clone(),
            None => req
                .graph_path
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_default(),
        };
        let recipe = match &req.recipe {
            Some(r) => {
                let to = dir.join("recipe.lyflow-recipe.json");
                copy(r, &to)?;
                Some(to)
            }
            None => None,
        };
        let mut args = req.args;
        if recipe.is_some() || !req.set.is_empty() || !args.graph_params.is_empty() {
            let mut argv = vec![
                "patch".to_string(),
                path_text(&graph_path),
                "--base-dir".into(),
                path_text(&base_dir),
            ];
            repeated(&mut argv, "--set", Some(&req.set));
            push_opt(&mut argv, "--recipe", recipe.as_deref().map(path_text));
            graph_params_argv(&mut argv, Some(&args.graph_params));
            argv.push("--json".into());
            let (invoked, lines) = invoke_collect(&argv, crate::patch::cmd_patch)?;
            if invoked.code != EXIT_OK {
                return Err(format!(
                    "把 set / recipe / graphParams 写进冻结的图失败（退出码 {}）：{} {}",
                    invoked.code,
                    stderr_tail(&invoked.stderr),
                    Value::from(diagnostics(&lines))
                ));
            }
        }
        let doc = read_graph(&graph_path)?;
        let graph_hash = digest(&serde_json::to_value(&doc).map_err(|e| e.to_string())?);

        let core = crate::core_ffi::core()?;
        let mut build = core_info(&core)?;
        if build["buildIdentity"].as_str().is_none_or(str::is_empty) {
            return Err("core 没有构建身份，冻结的评估没法核对构建".into());
        }
        build["executable"] = serde_json::to_value(executable()?).map_err(|e| e.to_string())?;
        let manifest = manifest()?;
        let argv = vec![
            "params".to_string(),
            path_text(&graph_path),
            "--base-dir".into(),
            path_text(&base_dir),
            "--json".into(),
        ];
        let (invoked, lines) = invoke_collect(&argv, crate::cli::cmd_params)?;
        if invoked.code != EXIT_OK {
            return Err(format!(
                "读不出冻结的图的生效参数（退出码 {}）：{} {}",
                invoked.code,
                stderr_tail(&invoked.stderr),
                Value::from(diagnostics(&lines))
            ));
        }
        let effective: Vec<Value> = objects(&lines).cloned().collect();

        let parameters = parameter_roles(&effective, &manifest);
        let requested = match &req.tuning {
            // 单因素里与基线相同的取值就是 {}；基线取 set / recipe / graphParams 之后的生效值
            Some(t) => {
                let baseline: Map<String, Value> = t
                    .space
                    .keys()
                    .filter_map(|k| parameters.get(k).map(|p| (k.clone(), p.value.clone())))
                    .collect();
                generate_candidates(&t.space, &baseline, t.mode)?
            }
            None => req.params,
        };
        let explicit = if requested.is_empty() {
            Vec::new()
        } else {
            parse_param_file(&Value::from(requested).to_string(), "params")?
        };
        let axes = axis_param_sets(&doc, &defaults_by_op(&core)?, &req.axes)?;
        let param_sets: Vec<Map<String, Value>> = combine_param_sets(explicit, axes)
            .iter()
            .map(frozen)
            .collect();
        write(
            &dir.join("paramsets.json"),
            &Value::from(param_sets.clone()).to_string(),
        )?;

        let source_overrides = Overrides {
            set: req.set,
            graph_params: args.graph_params.clone(),
            recipe: req.recipe,
        };
        if req.vary_baseline {
            args.graph_params
                .retain(|k, _| !param_sets.iter().any(|p| p.contains_key(k)));
        }
        let paths: BTreeSet<String> = effective
            .iter()
            .filter(|row| {
                let op = row["op"].as_str().unwrap_or_default();
                let param = row["param"].as_str().unwrap_or_default();
                param_spec(&manifest, op, param).is_some_and(|s| is_input_path(op, s))
            })
            .map(|row| format!("{}.{}", text(&row["node"]), text(&row["param"])))
            .collect();
        let dependencies = dependencies(
            &paths,
            &parameters,
            &args.graph_params,
            &samples,
            &param_sets,
            &base_dir,
            &build["libraryDirs"],
        )?;
        let mut frozen_files = vec![
            graph_path.clone(),
            dir.join("source.lyflow.json"),
            dir.join("samples.jsonl"),
            dir.join("paramsets.json"),
            dir.join("dataset.jsonl"),
        ];
        frozen_files.extend(recipe);
        let snapshot = Snapshot {
            schema_version: SCHEMA_VERSION,
            id: id.to_string(),
            created_at: now_ms(),
            source_graph: req.graph_path,
            source_overrides,
            graph_path,
            base_dir,
            graph_hash,
            dataset_hash,
            split: req.split,
            split_assignment,
            partition: req.partition,
            build,
            manifest_hash: digest(&manifest),
            dependencies,
            parameters,
            args,
            sample_count: selected.len(),
            param_sets,
            snapshot_files: frozen_files
                .iter()
                .map(|f| identity(f))
                .collect::<Result<_, _>>()?,
            cache_policy: req.cache_policy,
            tuning: req.tuning,
        };
        Ok((snapshot, samples))
    }

    fn commit(
        &self,
        dir: &Path,
        snapshot: &Snapshot,
        (max_runs, timeout_ms): (Option<u64>, Option<u64>),
    ) -> Result<(), String> {
        save(&dir.join("snapshot.json"), snapshot)?;
        let state = State {
            schema_version: SCHEMA_VERSION,
            evaluation_id: snapshot.id.clone(),
            status: Status::Prepared,
            snapshot_hash: snapshot_hash(snapshot)?,
            row_count: 0,
            attempts: 0,
            started_runs: 0,
            elapsed_ms: 0,
            run_budget: max_runs
                .unwrap_or((snapshot.sample_count * snapshot.param_sets.len()) as u64),
            time_budget_ms: timeout_ms.unwrap_or(DEFAULT_TIME_BUDGET_MS),
            started_at: None,
            checkpoint_at: None,
            finished_at: None,
            exit_code: None,
            argv: None,
            summaries: Vec::new(),
            quality_summaries: Vec::new(),
            stderr: None,
            integrity: Vec::new(),
            rows_artifact: None,
            snapshot_artifact: self
                .0
                .artifacts
                .put(&serde_json::to_value(snapshot).map_err(|e| e.to_string())?)?,
            summaries_artifact: None,
        };
        save(&dir.join("state.json"), &state)
    }

    /// 冻结的文件、依赖、可执行文件、core 构建与 manifest 里变了的那些。
    pub(crate) fn verify(&self, snapshot: &Snapshot) -> Vec<String> {
        let mut changed: Vec<String> = snapshot
            .snapshot_files
            .iter()
            .chain(&snapshot.dependencies)
            .filter(|f| !identity(&f.path).is_ok_and(|now| now.sha256 == f.sha256))
            .map(|f| f.path.display().to_string())
            .collect();
        if !executable().is_ok_and(|e| snapshot.build["executable"]["sha256"] == e.sha256) {
            changed.push("executable".into());
        }
        let build = crate::core_ffi::core().and_then(|c| core_info(&c));
        if !build.is_ok_and(|b| b["buildIdentity"] == snapshot.build["buildIdentity"]) {
            changed.push("core.buildIdentity".into());
        }
        if !manifest().is_ok_and(|m| digest(&m) == snapshot.manifest_hash) {
            changed.push("core.manifest".into());
        }
        changed
    }

    fn begin(&self, id: &str, parent: Option<&RunGroup>) -> Result<Active, String> {
        let mut active = lock(&self.0.active);
        if active.contains_key(id) {
            return Err(format!("评估 {id} 已经在运行"));
        }
        let lock =
            run_lock(&self.dir(id)?)?.ok_or_else(|| format!("评估 {id} 正在另一个进程里运行"))?;
        let group = Arc::new(parent.map(RunGroup::child).unwrap_or_default());
        active.insert(id.to_string(), Arc::clone(&group));
        Ok(Active {
            store: self.clone(),
            id: id.to_string(),
            group,
            _lock: lock,
        })
    }

    /// 在调用方的线程上跑到收尾。`parent` 取消时这次运行跟着取消。
    pub(crate) fn execute(
        &self,
        id: &str,
        parent: &RunGroup,
        progress: Option<Progress>,
    ) -> Result<State, String> {
        let active = self.begin(id, Some(parent))?;
        self.run(&active, progress, Grant::default())
    }

    /// 在后台线程上跑，立即返回；cancel_job 取消它，进程退出前 shutdown 等它收尾。
    pub(crate) fn launch(&self, id: &str, grant: Grant) -> Result<(), String> {
        let active = self.begin(id, None)?;
        let dir = self.dir(id)?;
        let mut state: State = read_versioned(&dir.join("state.json"), id)?;
        state.status = Status::Prepared;
        save(&dir.join("state.json"), &state)?;
        let store = self.clone();
        let handle = std::thread::spawn(move || {
            if let Err(e) = store.run(&active, None, grant) {
                let file = dir.join("state.json");
                if let Ok(mut state) = read_versioned::<State>(&file, &active.id) {
                    state.status = Status::Failed;
                    state.stderr = Some(e);
                    state.finished_at = Some(now_ms());
                    let _ = save(&file, &state);
                }
            }
        });
        let mut threads = lock(&self.0.threads);
        threads.retain(|t| !t.is_finished());
        threads.push(handle);
        Ok(())
    }

    /// 取消在跑的那次；没在跑返回 false。
    pub(crate) fn cancel(&self, id: &str) -> bool {
        lock(&self.0.active).get(id).map(|g| g.cancel()).is_some()
    }

    /// 连接断开：取消全部在跑的评估，等后台线程把状态写完。
    pub(crate) fn shutdown(&self) {
        for group in lock(&self.0.active).values() {
            group.cancel();
        }
        let threads = std::mem::take(&mut *lock(&self.0.threads));
        for t in threads {
            let _ = t.join();
        }
    }

    fn run(
        &self,
        active: &Active,
        progress: Option<Progress>,
        grant: Grant,
    ) -> Result<State, String> {
        let id = &active.id;
        let group = &active.group;
        let dir = self.dir(id)?;
        let Record {
            snapshot,
            mut state,
        } = self.load(id)?;
        if state.status == Status::Complete {
            return Err("评估已完成；要重新跑请重新评估，得到新的 evaluationId".into());
        }
        state.run_budget += grant.runs;
        state.time_budget_ms += grant.ms;
        let max_runs = state.run_budget.saturating_sub(state.started_runs);
        let remaining = state.time_budget_ms.saturating_sub(state.elapsed_ms);
        if max_runs == 0 || remaining == 0 {
            return Err(
                "运行次数或时长预算已用尽；resume_job 可以显式追加 additionalRuns / additionalMs"
                    .into(),
            );
        }
        let changed = self.verify(&snapshot);
        if !changed.is_empty() {
            return Err(format!("冻结的输入或构建已改变：{}", changed.join(", ")));
        }
        let state_path = dir.join("state.json");
        state.status = Status::Running;
        state.attempts += 1;
        state.started_at = Some(now_ms());
        state.checkpoint_at = state.started_at;
        save(&state_path, &state)?;

        // 续跑：取消掉的行不算完成，同一参数组 × 样本只留第一行
        let rows_path = dir.join("rows.jsonl");
        let mut seen = BTreeSet::new();
        let mut kept = String::new();
        each_row(&rows_path, |row, line| {
            if row["status"] != "cancelled" && seen.insert(row_key(row)) {
                kept.push_str(line);
                kept.push('\n');
            }
        })?;
        let resume = if seen.is_empty() {
            None
        } else {
            let previous = dir.join(format!("resume-{}.jsonl", state.attempts));
            write(&previous, &kept)?;
            Some(previous)
        };
        write(&rows_path, &kept)?;
        let argv = self.argv(&snapshot, &dir, resume.as_deref(), max_runs)?;
        let attempt_path = dir.join(format!("attempt-{}.jsonl", state.attempts));
        state.argv = Some(argv.clone());
        state.row_count = seen.len() as u64;

        let open = |p: &Path, append: bool| {
            std::fs::OpenOptions::new()
                .create(true)
                .append(append)
                .write(true)
                .truncate(!append)
                .open(p)
                .map_err(|e| format!("打开 {} 失败：{e}", p.display()))
        };
        let elapsed_before = state.elapsed_ms;
        let tracker = Arc::new(Mutex::new(Tracker {
            state,
            state_path: state_path.clone(),
            seen,
            rows: open(&rows_path, true)?,
            attempt: open(&attempt_path, false)?,
            lines: Vec::new(),
            emitted: 0,
            progress,
            budget: false,
            error: None,
            elapsed_before,
            started: Instant::now(),
        }));
        let sink = Arc::clone(&tracker);
        // 到点只取消这一次 eval；调用方或 cancel_job 取消的是外层的 group
        let run = group.child();
        let (invoked, timed_out) = cancel_after(&run, Duration::from_millis(remaining), || {
            invoke(
                &argv,
                move |text| lock(&sink).line(text),
                |p, o, e| crate::eval::cmd_eval(p, o, e, Some(&run)),
            )
        });
        // invoke 返回时 stdout 的汇已经放掉，这里是最后一个引用
        let mut t = Arc::try_unwrap(tracker)
            .map_err(|_| "eval 的输出还被占着".to_string())?
            .into_inner()
            .unwrap_or_else(|e| e.into_inner());
        let total = (snapshot.sample_count * snapshot.param_sets.len()) as u64;
        let summaries = of_kind(&t.lines, "eval_summary");
        let quality_summaries = of_kind(&t.lines, "quality_summary");
        let elapsed_ms = t.elapsed_ms();
        let mut state = t.state;
        state.row_count = t.seen.len() as u64;
        match invoked {
            Ok(invoked) => {
                state.exit_code = Some(invoked.code);
                state.stderr = Some(invoked.stderr);
                state.status = if group.cancelled() {
                    Status::Cancelled
                } else if timed_out {
                    Status::Timeout
                } else if t.budget {
                    Status::BudgetExhausted
                } else if invoked.code == EXIT_USAGE || t.error.is_some() || state.row_count < total
                {
                    Status::Failed
                } else {
                    Status::Complete
                };
            }
            Err(e) => {
                state.status = Status::Failed;
                state.stderr = Some(e);
            }
        }
        if let Some(e) = t.error.take() {
            state.stderr = Some(format!("{}\n{e}", state.stderr.unwrap_or_default()));
        }
        state.summaries = summaries;
        state.quality_summaries = quality_summaries;
        let artifacts = &self.0.artifacts;
        let stored = artifacts
            .put(&json!({ "summaries": state.summaries, "qualitySummaries": state.quality_summaries }))
            .and_then(|s| Ok((s, artifacts.put_jsonl(&rows_path)?)));
        match stored {
            Ok((summaries, rows)) => {
                state.summaries_artifact = Some(summaries);
                state.rows_artifact = Some(rows);
            }
            Err(e) => {
                state.status = Status::Failed;
                state.stderr = Some(format!("{}\n{e}", state.stderr.unwrap_or_default()));
            }
        }
        state.integrity = self.verify(&snapshot);
        if !state.integrity.is_empty() {
            state.status = Status::Failed;
            state.stderr = Some(format!(
                "{}\n评估期间冻结的输入或构建已改变：{}。结果不能用于比较和导出；等它们不再变化后重新评估",
                state.stderr.unwrap_or_default(),
                state.integrity.join(", ")
            ));
        }
        state.elapsed_ms = elapsed_ms;
        state.finished_at = Some(now_ms());
        save(&state_path, &state)?;
        Ok(state)
    }

    fn argv(
        &self,
        snapshot: &Snapshot,
        dir: &Path,
        resume: Option<&Path>,
        max_runs: u64,
    ) -> Result<Vec<String>, String> {
        let a = &snapshot.args;
        let mut argv = vec![
            "eval".to_string(),
            path_text(&snapshot.graph_path),
            "--base-dir".into(),
            path_text(&snapshot.base_dir),
            "--samples".into(),
            path_text(&dir.join("samples.jsonl")),
            "--params".into(),
            path_text(&dir.join("paramsets.json")),
        ];
        repeated(&mut argv, "--metric", Some(&a.metric));
        push_opt(&mut argv, "--holdout", a.holdout.clone());
        push_opt(&mut argv, "--group-by", a.group_by.clone());
        push_opt(&mut argv, "--csv", a.csv.as_deref().map(path_text));
        graph_params_argv(&mut argv, Some(&a.graph_params));
        if snapshot.cache_policy == CachePolicy::Cold {
            argv.push("--no-cache".into());
        }
        if a.summary {
            argv.push("--summary".into());
        }
        push_opt(&mut argv, "--jobs", a.jobs.map(|n| n.to_string()));
        let capture = capture_options(self.0.snapshot_limits, a.capture.as_ref())?;
        argv.extend([
            "--snapshot-root".into(),
            path_text(&self.0.snapshots),
            "--capture-policy".into(),
            capture.policy,
            "--snapshot-max-total-bytes".into(),
            capture.limits.max_total_bytes.to_string(),
            "--snapshot-retention-days".into(),
            capture.limits.retention_days.to_string(),
            "--capture-max-bytes".into(),
            capture.max_bytes.to_string(),
        ]);
        for (node, port) in capture.selected {
            argv.push("--capture-output".into());
            argv.push(format!("{node}:{port}"));
        }
        push_opt(&mut argv, "--resume-rows", resume.map(path_text));
        argv.push("--max-runs".into());
        argv.push(max_runs.min(u64::from(u32::MAX)).to_string());
        argv.push("--progress-json".into());
        Ok(argv)
    }

    /// 冻结的全部样本（含不在本次划分里的），一行一个。
    pub(crate) fn dataset(&self, id: &str) -> Result<Vec<Value>, String> {
        let file = self.dir(id)?.join("dataset.jsonl");
        let text = std::fs::read_to_string(&file)
            .map_err(|e| format!("读取 {} 失败：{e}", file.display()))?;
        text.lines()
            .filter(|l| !l.trim().is_empty())
            .map(|l| serde_json::from_str(l).map_err(|e| e.to_string()))
            .collect()
    }

    /// 身份、预算、统计（有界）与按条件筛出的一页样本行；每行带一份 replay，可以直接交给 run_graph。
    pub(crate) fn describe(&self, id: &str, q: &Query) -> Result<Value, String> {
        let Record { snapshot, state } = self.load(id)?;
        let dir = self.dir(id)?;
        let dataset: HashMap<String, Value> = if q.limit > 0 {
            self.dataset(id)?
                .into_iter()
                .map(|s| (text(&s["id"]), s))
                .collect()
        } else {
            HashMap::new()
        };
        let mut rows = Vec::new();
        let mut total = 0usize;
        let mut without_snapshot = 0usize;
        let mut first_snapshot_error = None;
        each_row(&dir.join("rows.jsonl"), |r, _| {
            if let Some(e) = snapshot_error(r) {
                without_snapshot += 1;
                first_snapshot_error.get_or_insert_with(|| e.to_string());
            }
            if (q.failures_only && !row_failed(r))
                || q.sample.as_ref().is_some_and(|s| r["sample"] != *s)
                || q.param_set.is_some_and(|p| r["paramSet"] != p)
            {
                return;
            }
            if total >= q.offset && rows.len() < q.limit {
                let mut row = project_value(r, &Projection::default())["value"].take();
                row["replay"] = replay(&snapshot, &dataset, r);
                rows.push(row);
            }
            total += 1;
        })?;
        let elapsed_ms = state.elapsed_ms
            + match (state.status, state.checkpoint_at) {
                (Status::Running, Some(at)) => now_ms().saturating_sub(at),
                _ => 0,
            };
        let of_set = |list: &[Value]| -> Vec<Value> {
            list.iter()
                .filter(|s| q.param_set.is_none_or(|p| s["paramSet"] == p))
                .cloned()
                .collect()
        };
        let summaries = of_set(&state.summaries);
        let quality = of_set(&state.quality_summaries);
        let many_groups = summaries.iter().chain(&quality).any(|s| {
            s["groups"]
                .as_object()
                .is_some_and(|g| g.len() > MAX_GROUPS)
        });
        let bounded = |list: &[Value]| -> Vec<Value> {
            list.iter()
                .take(MAX_SUMMARIES)
                .map(|s| {
                    let mut s = s.clone();
                    let groups = s["groups"].as_object().cloned().unwrap_or_default();
                    s["groups"] =
                        Value::Object(groups.clone().into_iter().take(MAX_GROUPS).collect());
                    s["groupCount"] = json!(groups.len());
                    s["groupsTruncated"] = json!(groups.len() > MAX_GROUPS);
                    s
                })
                .collect()
        };
        let mut body = serde_json::to_value(&state).map_err(|e| e.to_string())?;
        let stderr = state.stderr.as_deref().map(|s| {
            let n = s.chars().count();
            s.chars()
                .skip(n.saturating_sub(MAX_STDERR_CHARS))
                .collect::<String>()
        });
        let assignments = &snapshot.split_assignment;
        if let Some(obj) = body.as_object_mut() {
            obj.remove("schemaVersion");
            obj.extend([
                ("summaries".into(), json!(bounded(&summaries))),
                ("qualitySummaries".into(), json!(bounded(&quality))),
                ("summaryCount".into(), json!(summaries.len())),
                ("qualitySummaryCount".into(), json!(quality.len())),
                (
                    "summariesTruncated".into(),
                    json!(summaries.len() > MAX_SUMMARIES || quality.len() > MAX_SUMMARIES || many_groups),
                ),
                ("elapsedMs".into(), json!(elapsed_ms)),
                (
                    "remainingRuns".into(),
                    json!(state.run_budget.saturating_sub(state.started_runs)),
                ),
                (
                    "remainingMs".into(),
                    json!(state.time_budget_ms.saturating_sub(elapsed_ms)),
                ),
                ("stderr".into(), json!(stderr)),
                (
                    "snapshot".into(),
                    json!({
                        "createdAt": snapshot.created_at,
                        "graphHash": snapshot.graph_hash,
                        "datasetHash": snapshot.dataset_hash,
                        "build": snapshot.build,
                        "manifestHash": snapshot.manifest_hash,
                        "split": snapshot.split,
                        "splitAssignment": assignments.iter().take(MAX_ASSIGNMENTS).collect::<BTreeMap<_, _>>(),
                        "splitGroupCount": assignments.len(),
                        "splitAssignmentTruncated": assignments.len() > MAX_ASSIGNMENTS,
                        "partition": snapshot.partition,
                        "sampleCount": snapshot.sample_count,
                        "candidateCount": snapshot.param_sets.len(),
                        "cachePolicy": snapshot.cache_policy,
                    }),
                ),
                (
                    "snapshotUnavailableCount".into(),
                    json!(without_snapshot),
                ),
                ("rows".into(), json!(rows)),
                ("total".into(), json!(total)),
                ("offset".into(), json!(q.offset)),
                ("truncated".into(), json!(total > q.offset + rows.len())),
            ]);
            if let Some(e) = first_snapshot_error {
                obj.insert("snapshotError".into(), json!(e));
            }
        }
        Ok(body)
    }
}

/// 一行的重现参数：冻结的图，加这一行的参数组与样本自己的 set / graphParams。
fn replay(snapshot: &Snapshot, dataset: &HashMap<String, Value>, row: &Value) -> Value {
    let candidate = row["paramSet"]
        .as_u64()
        .and_then(|i| snapshot.param_sets.get(i as usize))
        .cloned()
        .unwrap_or_default();
    let (mut set, mut graph_params): (Map<String, Value>, Map<String, Value>) =
        candidate.into_iter().partition(|(k, _)| k.contains('.'));
    let sample = dataset.get(&text(&row["sample"]));
    let of = |key: &str| {
        sample
            .and_then(|s| s[key].as_object())
            .cloned()
            .unwrap_or_default()
    };
    set.extend(of("set"));
    graph_params.extend(snapshot.args.graph_params.clone());
    graph_params.extend(of("graphParams"));
    json!({
        "graphPath": snapshot.graph_path, "baseDir": snapshot.base_dir,
        "set": set, "graphParams": graph_params, "mode": "full", "detail": "compact",
    })
}
