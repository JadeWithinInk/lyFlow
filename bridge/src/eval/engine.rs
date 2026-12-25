use super::*;

#[derive(Clone, Debug)]
pub(crate) struct Row {
    pub snapshot_id: Option<String>,
    pub param_set: usize,
    pub sample: usize,
    pub status: String,
    pub metrics: Vec<Option<f64>>,
    /// 与 `Engine::emits` 一一对应。
    pub values: Vec<Option<Value>>,
    pub errors: Vec<RowError>,
    pub duration_ms: f64,
    pub skipped: Vec<String>,
    /// 这一次运行的 run summary（ADR-0022）。没给 `--summary`、或校验就没过时是 None。
    pub summary: Option<Value>,
    pub quality: Option<Value>,
}

/// 这次运行没存下快照时记进 errors 的错误码，message 是原因；行的状态与指标不受影响。
const SNAPSHOT_UNAVAILABLE: &str = "snapshot_unavailable";

/// eval_row 里没存下快照的原因。
#[cfg(feature = "mcp")]
pub(crate) fn snapshot_error(row: &Value) -> Option<&str> {
    row["errors"]
        .as_array()?
        .iter()
        .find(|e| e["code"] == SNAPSHOT_UNAVAILABLE)?["message"]
        .as_str()
}

/// 一行里的一个错误：出错节点（图级诊断没有节点时为 None）、错误码与说明。完全相同的一条只记一次。
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub(crate) struct RowError {
    #[serde(rename = "nodeId")]
    pub node: Option<String>,
    pub code: String,
    pub message: String,
}

impl RowError {
    fn push(list: &mut Vec<RowError>, node: Option<&str>, code: &str, message: Option<&str>) {
        if list.iter().any(|e| {
            e.code == code && e.node.as_deref() == node && e.message == message.unwrap_or_default()
        }) {
            return;
        }
        list.push(RowError {
            node: node.map(str::to_string),
            code: code.to_string(),
            message: message.unwrap_or_default().to_string(),
        });
    }

    pub(super) fn parse(v: &Value) -> Option<RowError> {
        Some(RowError {
            node: v.get("nodeId")?.as_str().map(str::to_string),
            code: v["code"].as_str()?.to_string(),
            message: v["message"].as_str().unwrap_or_default().to_string(),
        })
    }
}

impl Row {
    /// 这一行出现过的错误码，各一次。上游失败时下游节点各带一条 upstream_failed，
    /// 按行计数才不会让它盖过根因。没存下快照不是运行失败的原因，不算在内。
    pub(crate) fn error_codes(&self) -> BTreeSet<&str> {
        self.errors
            .iter()
            .map(|e| e.code.as_str())
            .filter(|c| *c != SNAPSHOT_UNAVAILABLE)
            .collect()
    }

    pub(crate) fn snapshot_error(&self) -> Option<&str> {
        self.errors
            .iter()
            .find(|e| e.code == SNAPSHOT_UNAVAILABLE)
            .map(|e| e.message.as_str())
    }
}

pub(crate) enum EngineError {
    Usage(String, Vec<String>),
    Failed(String),
}

pub(crate) struct Engine<'a> {
    pub parsed: &'a Parsed,
    /// 结果行写到哪。
    pub out: &'a Sink,
    /// `--progress-json`：每次开跑前往 `out` 写一行 eval_started。
    pub progress_json: bool,
    pub core: &'a Arc<Core>,
    /// 已经叠好「基础 → --recipe → --param」的图（load_graph）。
    pub base: &'a Loaded,
    /// 命令行上的 `--param <名字>=<json>`：参数组写完图参数之后再写一遍，`--param` 永远最后说了算。
    pub pinned: &'a [String],
    pub metrics: &'a [MetricPath],
    /// `--emit`：每行原样带出的 JSON 路径。
    pub emits: &'a [MetricPath],
    pub param_sets: &'a [ParamSet],
    pub samples: &'a [Sample],
    pub parallel: i32,
    pub no_cache: bool,
    /// 每行带一份 run summary（ADR-0022）。**默认关**，`--summary` 打开 ——
    /// 体积是逐行的，一维 bundle 就 6 KB。
    pub summary: bool,
    /// `--jobs`：同时跑几次。1 = 一次接一次。多于 1 时行仍按顺序交出（run_jobs）。
    pub jobs: usize,
    /// 调用方的取消范围（MCP 的一次工具调用）。None 时只有 Ctrl+C 能停。
    pub group: Option<&'a RunGroup>,
}

/// 一行的状态对应的退出码。
pub(super) fn row_exit(status: &str) -> i32 {
    match status {
        "ok" => EXIT_OK,
        "validation_failed" => EXIT_INVALID,
        "cancelled" => EXIT_CANCELLED,
        _ => EXIT_FAILED,
    }
}

struct Attempt {
    row: Row,
    /// 与 `Engine::metrics` 一一对应；没跑成的行是空的，它说明不了路径对不对。
    reach: Vec<Reach>,
    /// 这次取得到的标量路径。只在 `--list-metrics` 或有指标路径对不上时列。
    available: Vec<String>,
    /// 有指标路径对不上时，图上有、这次没有值的输出与节点端口。
    idle: Vec<String>,
}

/// `Engine::roots` 的结果。由图决定，整批只问一次 core。
type Roots = OnceLock<BTreeSet<String>>;

impl<'a> Engine<'a> {
    fn variant(&self, ps: &ParamSet, sample: &Sample) -> Result<GraphDoc, String> {
        let mut doc = self.base.doc.clone();
        // 叠加顺序：基础 → 配方（已在 base 里）→ 参数组里的图参数 → --param
        for (name, value) in &ps.graph {
            let decl = doc
                .params
                .get_mut(name)
                .and_then(Value::as_object_mut)
                .ok_or_else(|| format!("unknown_param: 参数组里的 {name} 不是图声明的顶层参数"))?;
            decl.insert("default".to_string(), value.clone());
        }
        if !ps.graph.is_empty() {
            for spec in self.pinned {
                crate::cli::apply_graph_param(&mut doc, spec)?;
            }
        }
        // Sample inputs/geometry are applied last, just like sample.set. They are frozen by the evaluator.
        for (name, value) in &sample.graph_params {
            crate::cli::apply_graph_param(&mut doc, &format!("{name}={value}"))?;
        }
        let mut write = |node_id: &str, param: &str, value: &Value| -> Result<(), String> {
            if let Some(e) = crate::cli::set_conflict(&doc, node_id, param, "eval override") {
                return Err(e);
            }
            let node = doc
                .nodes
                .iter_mut()
                .find(|n| n.id == node_id)
                .ok_or_else(|| format!("图里没有节点 {node_id}"))?;
            node.params.insert(param.to_string(), value.clone());
            Ok(())
        };
        for (node, param, value) in &ps.writes {
            write(node, param, value)?;
        }
        for (key, value) in &sample.set {
            let (node, param) = split_target(key, "样本的 set")?;
            write(&node, &param, value)?;
        }
        Ok(doc)
    }

    /// 图上能写的根：每个图输出 `outputs.<名字>`、每个节点（子图已展开）的每个输出端口
    /// `nodes.<节点>.<端口>`，不管这次有没有跑到。
    fn roots<'r>(&self, loaded: &Loaded, cell: &'r Roots) -> Result<&'r BTreeSet<String>, String> {
        if let Some(roots) = cell.get() {
            return Ok(roots);
        }
        let raw = self
            .core
            .effective_params(&loaded.json, &loaded.base_dir)
            .map_err(|e| e.to_string())?;
        let view: Value = parse_core_json(&raw, "参数视图")?;
        let raw = self.core.manifest_json().map_err(|e| e.to_string())?;
        let manifest: Value = parse_core_json(&raw, " manifest ")?;
        let list = |v: &Value| v.as_array().cloned().unwrap_or_default();
        let operators = list(&manifest["operators"]);
        let mut roots: BTreeSet<String> = loaded
            .doc
            .outputs
            .keys()
            .map(|name| format!("outputs.{name}"))
            .collect();
        for node in list(&view["nodes"]) {
            let op = operators.iter().find(|op| op["id"] == node["op"]);
            for port in op.map(|op| list(&op["outputs"])).unwrap_or_default() {
                if let (Some(node), Some(port)) = (node["node"].as_str(), port["name"].as_str()) {
                    roots.insert(format!("nodes.{node}.{port}"));
                }
            }
        }
        Ok(cell.get_or_init(|| roots))
    }

    /// `enumerate`：列出这次取得到的全部标量路径（`--list-metrics`）。
    fn attempt(
        &self,
        pi: usize,
        si: usize,
        enumerate: bool,
        roots: &Roots,
        group: Option<&RunGroup>,
    ) -> Result<Attempt, String> {
        let ps = &self.param_sets[pi];
        let sample = &self.samples[si];
        if self.progress_json {
            json_line(
                self.out,
                &json!({"kind":"eval_started","paramSet":pi,"sample":sample.id}),
            );
        }
        let doc = self.variant(ps, sample)?;
        let graph_json = serde_json::to_string(&doc).map_err(|e| e.to_string())?;
        let loaded = Loaded {
            doc,
            json: graph_json,
            base_dir: self.base.base_dir.clone(),
            path: self.base.path.clone(),
        };
        let diags = diagnostics_of(self.core, &loaded)?;
        if has_errors(&diags) {
            let quality = quality::score(
                &RunView {
                    events: &[],
                    outputs: None,
                },
                sample.truth.as_ref(),
                "validation_failed",
            );
            let mut errors: Vec<RowError> = Vec::new();
            for d in &diags {
                if d["severity"] != "error" {
                    continue;
                }
                if let Some(code) = d["code"].as_str() {
                    RowError::push(
                        &mut errors,
                        d["nodeId"].as_str(),
                        code,
                        d["message"].as_str(),
                    );
                }
            }
            return Ok(Attempt {
                row: Row {
                    snapshot_id: None,
                    param_set: pi,
                    sample: si,
                    status: "validation_failed".to_string(),
                    metrics: self
                        .metrics
                        .iter()
                        .map(|m| match &m.kind {
                            MetricKind::Quality(k) => quality["metrics"][k.as_str()].as_f64(),
                            _ => None,
                        })
                        .collect(),
                    values: vec![None; self.emits.len()],
                    errors,
                    duration_ms: 0.0,
                    skipped: Vec::new(),
                    summary: None,
                    quality: Some(quality),
                },
                reach: Vec::new(),
                available: Vec::new(),
                idle: Vec::new(),
            });
        }
        let capture = crate::cli::snapshot::Capture::prepare_eval(self.parsed, self.core, &loaded)?;
        let result = execute(
            self.core,
            RunRequest {
                graph_json: &loaded.json,
                base_dir: &loaded.base_dir,
                targets: &[],
                force: &[],
                isolate: &[],
                parallel: self.parallel,
                preview_points: 0,
                preview: false,
                no_cache: self.no_cache,
                stream: None,
                params_json: None,
                inputs: &[],
                group,
                on_event: None,
            },
        )?;
        let snapshot = capture.map(|c| c.and_then(|c| c.save_pending(self.core, &loaded, &result)));
        let wants_outputs = enumerate
            || sample.truth.is_some()
            || self.metrics.iter().any(MetricPath::needs_outputs)
            || self.emits.iter().any(MetricPath::needs_outputs);
        let fetch_outputs = || -> Option<Value> {
            let raw = self.core.run_outputs(result.run_id()).ok()?;
            serde_json::from_str(&raw).ok()
        };
        let outputs = if wants_outputs { fetch_outputs() } else { None };
        let view = RunView {
            events: &result.events,
            outputs: outputs.as_ref(),
        };
        let quality = quality::score(&view, sample.truth.as_ref(), &result.status);
        let values: Vec<Option<f64>> = self
            .metrics
            .iter()
            .map(|m| match &m.kind {
                MetricKind::Quality(k) => quality["metrics"][k.as_str()].as_f64(),
                _ => view.resolve(m),
            })
            .collect();
        let emitted: Vec<Option<Value>> = self.emits.iter().map(|p| view.value(p)).collect();
        let ok = result.status == "ok";
        let none = BTreeSet::new();
        let roots = if ok && (!self.emits.is_empty() || values.contains(&None)) {
            self.roots(&loaded, roots)?
        } else {
            &none
        };
        let reach: Vec<Reach> = if ok {
            self.metrics.iter().map(|m| view.reach(m, roots)).collect()
        } else {
            Vec::new()
        };
        let mut available = Vec::new();
        let mut idle = Vec::new();
        if enumerate || reach.contains(&Reach::Unknown) {
            let fetched = if wants_outputs { None } else { fetch_outputs() };
            let view = RunView {
                events: &result.events,
                outputs: outputs.as_ref().or(fetched.as_ref()),
            };
            available = available_paths(&view);
            available.extend(
                quality["metrics"]
                    .as_object()
                    .unwrap()
                    .keys()
                    .map(|k| format!("quality.{k}")),
            );
            idle = view.idle_roots(roots);
        }
        let mut errors: Vec<RowError> = Vec::new();
        for e in &result.events {
            if e["kind"] != "node_state" {
                continue;
            }
            let node = e["nodeId"].as_str();
            if let Some(code) = e["error"]["code"].as_str() {
                RowError::push(&mut errors, node, code, e["error"]["message"].as_str());
            }
            if let Some(list) = e["errors"].as_array() {
                for item in list {
                    if let Some(code) = item["code"].as_str() {
                        RowError::push(&mut errors, node, code, item["message"].as_str());
                    }
                }
            }
        }
        // 排在节点错误之后：看第一条错误的人和脚本要先看到根因
        let snapshot_id = match snapshot {
            Some(Ok(id)) => Some(id),
            Some(Err(e)) => {
                RowError::push(&mut errors, None, SNAPSHOT_UNAVAILABLE, Some(&e));
                None
            }
            None => None,
        };
        let status = match result.status.as_str() {
            "ok" => "ok",
            "cancelled" => "cancelled",
            _ => "failed",
        };
        Ok(Attempt {
            row: Row {
                param_set: pi,
                sample: si,
                status: status.to_string(),
                snapshot_id,
                metrics: values,
                values: emitted,
                errors,
                duration_ms: result.duration_ms(),
                skipped: result.skipped_nodes(),
                summary: if self.summary {
                    result.summary().cloned()
                } else {
                    None
                },
                quality: Some(quality),
            },
            reach,
            available,
            idle,
        })
    }

    /// `--list-metrics`：只跑第一个参数组 × 第一个样本，列出这张图在这批样本上能取的全部标量路径。
    /// 路径只有跑过才知道（Record 的字段、图输出的值都是运行期的），所以不做静态推导 ——
    /// 与 eval 真跑时是同一条路（`attempt`），列出来的 eval 都认。
    pub(crate) fn metric_paths(&self) -> Result<(Row, Vec<String>), String> {
        if self.param_sets.is_empty() || self.samples.is_empty() {
            return Err("没有参数组或样本，跑不了第一次运行".to_string());
        }
        let a = self.attempt(0, 0, true, &Roots::new(), self.group)?;
        Ok((a.row, a.available))
    }

    /// 第 k 次运行是哪组参数 × 哪个样本。参数组在外层：同时在跑的几次多半是同一组参数的不同样本，
    /// 与一次接一次时的顺序也一致。
    fn split(&self, k: usize) -> (usize, usize) {
        (k / self.samples.len(), k % self.samples.len())
    }

    pub(crate) fn run(&self, on_row: &mut dyn FnMut(&Row)) -> Result<i32, EngineError> {
        let known = vec![false; self.metrics.len()];
        self.run_remaining(on_row, &BTreeSet::new(), known, usize::MAX)
    }

    /// 路径写错是用法错误。`known`：已经对上过的指标路径，之后的样本取不到它只记 null。
    /// 还没对上的，这次没有值就留给下一个样本核对。
    fn check_paths(
        &self,
        a: &Attempt,
        roots: Option<&BTreeSet<String>>,
        known: &mut [bool],
    ) -> Result<(), EngineError> {
        let mut unknown: Vec<&str> = Vec::new();
        for ((metric, reach), known) in self.metrics.iter().zip(&a.reach).zip(known) {
            match reach {
                Reach::Unknown if !*known => unknown.push(&metric.raw),
                Reach::Found => *known = true,
                _ => {}
            }
        }
        if !unknown.is_empty() {
            // 清单打印时会截断，没有值的排在前面才看得到。
            let mut listed: Vec<String> = a
                .idle
                .iter()
                .map(|r| format!("{r}（这次没有值）"))
                .collect();
            listed.extend(a.available.iter().cloned());
            return Err(EngineError::Usage(
                format!(
                    "这些指标路径在图上不存在，或那里不是标量：{}",
                    unknown.join(", ")
                ),
                listed,
            ));
        }
        let Some(roots) = roots.filter(|_| a.row.status == "ok") else {
            return Ok(());
        };
        let unknown: Vec<&str> = self
            .emits
            .iter()
            .filter(|p| !p.root().is_some_and(|r| roots.contains(&r)))
            .map(|p| p.raw.as_str())
            .collect();
        if unknown.is_empty() {
            return Ok(());
        }
        Err(EngineError::Usage(
            format!(
                "这些 --emit 路径的图输出或节点端口在图上不存在：{}",
                unknown.join(", ")
            ),
            roots.iter().cloned().collect(),
        ))
    }

    pub(super) fn run_remaining(
        &self,
        on_row: &mut dyn FnMut(&Row),
        completed: &BTreeSet<(usize, usize)>,
        mut known: Vec<bool>,
        max_runs: usize,
    ) -> Result<i32, EngineError> {
        let indices: Vec<usize> = (0..self.param_sets.len() * self.samples.len())
            .filter(|&k| !completed.contains(&self.split(k)))
            .take(max_runs)
            .collect();
        let roots = Roots::new();
        let total = indices.len();
        let mut worst = EXIT_OK;
        // 另写表格或快照的，stdout 写不出去也要跑完：中途停下会拿残缺的表格盖掉已有的完整文件
        let only_stdout =
            self.parsed.one("csv").is_none() && self.parsed.one("snapshot-root").is_none();
        // 交出一行。Some(退出码) = 到此为止：这一行被取消了（Ctrl+C）或写不出去，后面的不再跑
        let mut emit = |a: &Attempt| -> Result<Option<i32>, EngineError> {
            self.check_paths(a, roots.get(), &mut known)?;
            on_row(&a.row);
            if only_stdout && write_failed(self.out) {
                return Ok(Some(EXIT_FAILED));
            }
            Ok(match row_exit(&a.row.status) {
                EXIT_CANCELLED => Some(EXIT_CANCELLED),
                code => {
                    worst = worst.max(code);
                    None
                }
            })
        };
        let mut start = 0;
        if let Some(&k) = indices.first() {
            let (pi, si) = self.split(k);
            let a = self
                .attempt(pi, si, false, &roots, self.group)
                .map_err(EngineError::Failed)?;
            if let Some(code) = emit(&a)? {
                return Ok(code);
            }
            start = 1;
        }
        let stopped = if self.jobs > 1 && total.saturating_sub(start) > 1 {
            self.run_jobs(&indices[start..], &roots, &mut emit)?
        } else {
            let mut stopped = None;
            for &index in &indices[start..] {
                // 校验没过的行不经过执行，取消要在起下一次之前看
                if self.group.is_some_and(RunGroup::cancelled) {
                    stopped = Some(EXIT_CANCELLED);
                    break;
                }
                let (pi, si) = self.split(index);
                let a = self
                    .attempt(pi, si, false, &roots, self.group)
                    .map_err(EngineError::Failed)?;
                stopped = emit(&a)?;
                if stopped.is_some() {
                    break;
                }
            }
            stopped
        };
        Ok(stopped.unwrap_or(worst))
    }

    /// `--jobs`：第 start..total 次分给 jobs 个线程跑，行仍按顺序交给 emit —— 输出与一次接一次时
    /// 逐行相同（durationMs 除外）。core 允许几次运行同时在算，线程预算按整个进程在算的节点数分。
    /// 有一次回来是 cancelled（Ctrl+C 把在跑的都取消了）就整批取消：之后才起的那次一登记就取消。
    fn run_jobs(
        &self,
        indices: &[usize],
        roots: &Roots,
        emit: &mut dyn FnMut(&Attempt) -> Result<Option<i32>, EngineError>,
    ) -> Result<Option<i32>, EngineError> {
        let group = self.group.map_or_else(RunGroup::default, RunGroup::child);
        let work = |k: usize| -> Result<Attempt, String> {
            let (pi, si) = self.split(indices[k]);
            let a = self.attempt(pi, si, false, roots, Some(&group))?;
            if a.row.status == "cancelled" {
                group.cancel();
            }
            Ok(a)
        };
        let mut emitted = 0;
        let stopped = ordered_parallel(
            0..indices.len(),
            self.jobs,
            &group,
            &work,
            &mut |a: Attempt| {
                emitted += 1;
                emit(&a).transpose()
            },
        )
        .map_err(EngineError::Failed)?
        .transpose()?;
        // 起池之前就已取消时没有哪一行回来是 cancelled，按没跑完的行数判定
        Ok(stopped.or((emitted < indices.len() && group.cancelled()).then_some(EXIT_CANCELLED)))
    }
}

/// 把 range 里的任务分给 jobs 个线程做，结果按序号顺序交给 take —— 交出的顺序与一个接一个做时相同。
/// 收场也与一个接一个时停在同一处：
/// - take 返回 Some（这一行被取消了）：不再起新的，group 里还在跑的取消，排在后面的结果丢掉。
/// - 某个任务返回 Err：不再起新的；排在它前面、还在做的照常做完交出，然后返回这个 Err，
///   排在它后面的取消、丢掉。
pub(super) fn ordered_parallel<T: Send, R>(
    range: std::ops::Range<usize>,
    jobs: usize,
    group: &RunGroup,
    work: &(dyn Fn(usize) -> Result<T, String> + Sync),
    take: &mut dyn FnMut(T) -> Option<R>,
) -> Result<Option<R>, String> {
    let end = range.end;
    let next = AtomicUsize::new(range.start);
    let stop = AtomicBool::new(false);
    let (tx, rx) = mpsc::channel::<(usize, Result<T, String>)>();
    std::thread::scope(|scope| {
        for _ in 0..jobs.min(range.len()) {
            let tx = tx.clone();
            let (next, stop) = (&next, &stop);
            scope.spawn(move || {
                while !stop.load(Ordering::SeqCst) && !group.cancelled() {
                    let k = next.fetch_add(1, Ordering::SeqCst);
                    if k >= end {
                        break;
                    }
                    let result = work(k);
                    if result.is_err() {
                        stop.store(true, Ordering::SeqCst);
                    }
                    if tx.send((k, result)).is_err() {
                        break;
                    }
                }
            });
        }
        drop(tx);
        let mut ready: BTreeMap<usize, Result<T, String>> = BTreeMap::new();
        let mut want = range.start;
        for (k, result) in rx.iter() {
            ready.insert(k, result);
            while let Some(result) = ready.remove(&want) {
                want += 1;
                let done = match result {
                    Err(e) => Err(e),
                    Ok(t) => match take(t) {
                        Some(r) => Ok(Some(r)),
                        None => continue,
                    },
                };
                stop.store(true, Ordering::SeqCst);
                group.cancel();
                return done;
            }
        }
        Ok(None)
    })
}
