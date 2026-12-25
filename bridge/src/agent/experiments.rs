//! get_evaluation / compare_evaluations / export_candidate / start_tuning / get_job / cancel_job / resume_job：
//! 冻结评估的查询、比较与导出，以及在本进程的后台线程上跑的有预算调参任务。

use std::num::{NonZeroU32, NonZeroU64};
use std::path::PathBuf;

use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::Session;
use super::artifacts::write_new;
use super::catalog::artifact_ref;
use super::evaluations::{
    Args, CachePolicy, Grant, Partition, Query, Record, Request, Samples, Split, Status, identity,
    path_text,
};
use super::invoke::{diagnostics, graph_params_argv, invoke_collect, path_of, stderr_tail};
use super::registry::{Call, Effect, Outcome, Tool, ok, output};
use super::tuning::{
    Constraint, Mode, Objective, Pair, Role, Scores, Tuning, check_objectives, compare, sensitivity,
};
use crate::cli::{EXIT_OK, read_graph};
use crate::recipe::{EntryInput, GraphInput, recipe_stem, serialize_recipe};

const DEFAULT_ROWS: u32 = 10;
const DEFAULT_MAX_RUNS: u64 = 1000;
const DEFAULT_TIMEOUT_MS: u64 = 600_000;
/// get_job 回传的候选与排名条数；全部候选都在快照里。
const MAX_CANDIDATES_SHOWN: usize = 100;
const MAX_RANKED: usize = 10;

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct GetEvaluationInput {
    evaluation_id: String,
    /// 从筛出来的第几行开始，默认 0
    offset: Option<u32>,
    /// 回传几行，默认 10
    limit: Option<u32>,
    /// 只看失败行：执行没成，或标注评分里有漏检、误判、缺输出、超差
    failures_only: Option<bool>,
    /// 只看这个样本 id
    sample: Option<String>,
    /// 只看这个参数组
    param_set: Option<u32>,
}

fn get_evaluation(session: &Session, args: GetEvaluationInput, _: &Call) -> Outcome {
    let query = Query {
        offset: args.offset.unwrap_or(0) as usize,
        limit: args.limit.unwrap_or(DEFAULT_ROWS) as usize,
        failures_only: args.failures_only.unwrap_or(false),
        sample: args.sample,
        param_set: args.param_set.map(u64::from),
    };
    Ok(ok(session
        .evaluations
        .describe(&args.evaluation_id, &query)?))
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CompareInput {
    baseline_id: String,
    candidate_id: String,
    /// 基线评估里的参数组，默认 0
    baseline_param_set: Option<u32>,
    /// 候选评估里的参数组，默认 0
    candidate_param_set: Option<u32>,
    objectives: Vec<Objective>,
    constraints: Option<Vec<Constraint>>,
    /// 统计组名；默认取候选评估的划分（没划分时 all，划分过而跑的是 all 时 validation）。两边都没有这个组时报错并列出有的组
    group: Option<String>,
}

fn compare_evaluations(session: &Session, args: CompareInput, _: &Call) -> Outcome {
    let constraints = args.constraints.unwrap_or_default();
    check_objectives(&args.objectives, &constraints)?;
    Ok(ok(compare(
        &session.evaluations,
        Pair {
            id: &args.baseline_id,
            param_set: args.baseline_param_set.unwrap_or(0) as usize,
        },
        Pair {
            id: &args.candidate_id,
            param_set: args.candidate_param_set.unwrap_or(0) as usize,
        },
        &args.objectives,
        &constraints,
        args.group,
    )?))
}

#[derive(Deserialize, JsonSchema, Clone, Copy, PartialEq, Default)]
#[serde(rename_all = "lowercase")]
enum Format {
    #[default]
    Graph,
    Recipe,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ExportInput {
    evaluation_id: String,
    /// 导出哪个参数组，默认 0
    param_set: Option<u32>,
    /// graph（默认）写一张新图；recipe 写一个配方，只能表达顶层图参数
    format: Option<Format>,
    /// 新文件路径，相对工作区根；已经存在就拒绝。默认写在评估目录的 exports/ 下
    out: Option<String>,
}

/// Unix 毫秒 → ISO 8601（UTC），配方文件的 updatedAt 用它。
fn iso_utc(ms: u64) -> String {
    let secs = ms / 1000;
    let z = (secs / 86_400) as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    let rem = secs % 86_400;
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60,
        ms % 1000
    )
}

fn export_candidate(session: &Session, args: ExportInput, _: &Call) -> Outcome {
    let store = &session.evaluations;
    let id = &args.evaluation_id;
    let Record { snapshot, state } = store.load(id)?;
    if state.status != Status::Complete || !state.integrity.is_empty() {
        return Err("只导出完整且身份一致的评估；先完成验证集评估".into());
    }
    let changed = store.verify(&snapshot);
    if !changed.is_empty() {
        return Err(format!("冻结的输入已改变：{}", changed.join(", ")));
    }
    let index = args.param_set.unwrap_or(0) as usize;
    let candidate = snapshot
        .param_sets
        .get(index)
        .ok_or_else(|| format!("没有参数组 {index}"))?;
    let format = args.format.unwrap_or_default();
    let dir = store.dir(id)?;
    let out = match &args.out {
        Some(p) => session.resolve(p)?,
        None => {
            let exports = dir.join("exports");
            std::fs::create_dir_all(&exports)
                .map_err(|e| format!("建目录 {} 失败：{e}", exports.display()))?;
            let ext = match format {
                Format::Graph => "lyflow.json",
                Format::Recipe => "lyflow-recipe.json",
            };
            exports.join(format!("{}.{ext}", crate::ulid::new()))
        }
    };
    let provenance_path = PathBuf::from(format!("{}.provenance.json", out.display()));
    if out.exists() || provenance_path.exists() {
        return Err(format!(
            "导出路径已存在：{}，请换一个新文件名",
            out.display()
        ));
    }
    let (nodes, mut values): (Map<String, Value>, Map<String, Value>) = candidate
        .clone()
        .into_iter()
        .partition(|(k, _)| k.contains('.'));
    values.extend(snapshot.args.graph_params.clone());
    let source = dir.join("source.lyflow.json");
    match format {
        Format::Graph if values.is_empty() && nodes.is_empty() => {
            let bytes = std::fs::read(&snapshot.graph_path)
                .map_err(|e| format!("读取 {} 失败：{e}", snapshot.graph_path.display()))?;
            write_new(&out, &bytes)?;
        }
        Format::Graph => {
            let mut argv = vec![
                "patch".to_string(),
                path_text(&snapshot.graph_path),
                "--base-dir".into(),
                path_text(&snapshot.base_dir),
            ];
            for (k, v) in &nodes {
                argv.push("--set".into());
                argv.push(format!("{k}={v}"));
            }
            graph_params_argv(&mut argv, Some(&values));
            let patched = dir.join(format!("{}.patched.lyflow.json", crate::ulid::new()));
            argv.extend(["-o".into(), path_text(&patched), "--json".into()]);
            let (invoked, lines) = invoke_collect(&argv, crate::patch::cmd_patch)?;
            if invoked.code != EXIT_OK {
                let _ = std::fs::remove_file(&patched);
                return Err(format!(
                    "lyflow patch 退出码 {}：{} {}",
                    invoked.code,
                    stderr_tail(&invoked.stderr),
                    Value::from(diagnostics(&lines))
                ));
            }
            let bytes = std::fs::read(&patched)
                .map_err(|e| format!("读取 {} 失败：{e}", patched.display()));
            let _ = std::fs::remove_file(&patched);
            write_new(&out, &bytes?)?;
        }
        Format::Recipe => {
            if !snapshot.source_overrides.set.is_empty() || !nodes.is_empty() {
                return Err("节点参数的覆盖不能表达为配方；改用 format:graph".into());
            }
            let frozen = read_graph(&snapshot.graph_path)?;
            let mut recipe_values: Map<String, Value> = frozen
                .params
                .iter()
                .map(|(k, d)| (k.clone(), d["default"].clone()))
                .collect();
            recipe_values.extend(values);
            let original = read_graph(&source)?;
            let file_name = out
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            let name = recipe_stem(&file_name).unwrap_or(&file_name).to_string();
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_millis() as u64);
            let text = serialize_recipe(
                &GraphInput {
                    id: original.id.clone(),
                    params: original.params.clone(),
                },
                EntryInput {
                    name,
                    values: recipe_values,
                    note: Some(format!("evaluationId={id}; paramSet={index}")),
                    graph: None,
                    updated_at: None,
                },
                &iso_utc(now),
            );
            write_new(&out, text.as_bytes())?;
        }
    }
    let provenance = json!({
        "schemaVersion": 1,
        "evaluationId": id, "paramSet": index,
        "graphHash": snapshot.graph_hash, "datasetHash": snapshot.dataset_hash,
        "build": snapshot.build, "split": snapshot.split, "partition": snapshot.partition,
        "cachePolicy": snapshot.cache_policy, "baseDir": snapshot.base_dir,
        "dependencies": snapshot.dependencies,
        "export": identity(&out)?,
        "evaluationArtifact": state.rows_artifact,
    });
    write_new(&provenance_path, provenance.to_string().as_bytes())?;
    Ok(ok(json!({
        "out": out,
        "provenancePath": provenance_path,
        "baseDir": snapshot.base_dir,
        "targetGraph": if format == Format::Recipe { snapshot.source_graph.clone() } else { out.clone() },
        "artifact": store.artifacts().put(&provenance)?,
    })))
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct StartTuningInput {
    /// 图文件路径，相对路径从工作区根解析
    graph_path: String,
    /// 图里相对路径参数的基准目录，相对工作区根；默认是图文件所在目录
    base_dir: Option<String>,
    /// 样本集 JSON Lines 的路径；与 samples 二选一
    samples_path: Option<String>,
    /// 内联样本，每个与样本集 JSONL 的一行相同（lyflow://schema/eval-sample），要带 split.groupTag 那个标签
    samples: Option<Vec<Map<String, Value>>>,
    /// 配方文件路径
    recipe: Option<String>,
    /// 顶层图参数取值：default ← recipe ← graphParams
    graph_params: Option<Map<String, Value>>,
    /// <节点>.<参数>=<json>，与 CLI --set 相同
    set: Option<Vec<String>>,
    split: Split,
    /// 参数 → 候选取值列表；键是 <节点>.<参数> 或顶层图参数名（被绑定的节点参数要写顶层参数名）
    space: Map<String, Value>,
    /// one_factor（默认）单因素，grid 全组合
    mode: Option<Mode>,
    /// 允许搜索的角色，默认只有 detection；acceptance / input 始终锁定
    allowed_roles: Option<Vec<Role>>,
    /// 额外锁定的参数
    locked_params: Option<Vec<String>>,
    objectives: Vec<Objective>,
    constraints: Option<Vec<Constraint>>,
    /// 运行次数预算，默认 1000
    max_runs: Option<NonZeroU64>,
    /// 时长预算（毫秒），默认 600000
    timeout_ms: Option<NonZeroU64>,
    /// 同时跑几次（CLI --jobs，默认 1）
    jobs: Option<NonZeroU32>,
}

fn start_tuning(session: &Session, args: StartTuningInput, _: &Call) -> Outcome {
    let constraints = args.constraints.unwrap_or_default();
    check_objectives(&args.objectives, &constraints)?;
    let samples = match (args.samples, &args.samples_path) {
        (Some(_), Some(_)) => return Err("samples 与 samplesPath 只能给一个".into()),
        (Some(s), None) => Samples::Inline(s),
        (None, Some(p)) => Samples::Selectors(vec!["--samples".into(), path_of(session, p)?]),
        (None, None) => return Err("调参需要带工件标签的样本集：samples 或 samplesPath".into()),
    };
    let graph_path = session.resolve(&args.graph_path)?;
    let mode = args.mode.unwrap_or_default();
    let mut metric = vec!["quality.executionOk".to_string()];
    for m in args
        .objectives
        .iter()
        .map(|o| &o.metric)
        .chain(constraints.iter().map(|c| &c.metric))
    {
        if !metric.contains(m) {
            metric.push(m.clone());
        }
    }
    let tuning = Tuning {
        space: args.space,
        mode,
        objectives: args.objectives,
        constraints,
        allowed_roles: args.allowed_roles.unwrap_or_else(|| vec![Role::Detection]),
        locked_params: args.locked_params.unwrap_or_default(),
    };
    let max_runs = args.max_runs.map_or(DEFAULT_MAX_RUNS, NonZeroU64::get);
    let timeout_ms = args.timeout_ms.map_or(DEFAULT_TIMEOUT_MS, NonZeroU64::get);
    let request = Request {
        graph_path,
        base_dir: args
            .base_dir
            .as_deref()
            .map(|d| session.resolve(d))
            .transpose()?,
        set: args.set.unwrap_or_default(),
        recipe: args
            .recipe
            .as_deref()
            .map(|r| session.resolve(r))
            .transpose()?,
        samples,
        split: Some(args.split),
        partition: Partition::Train,
        // 候选在冻结时按生效的基线生成
        params: Vec::new(),
        axes: Vec::new(),
        args: Args {
            metric,
            holdout: None,
            group_by: Some("split".into()),
            csv: None,
            graph_params: args.graph_params.unwrap_or_default(),
            summary: true,
            jobs: args.jobs.map(NonZeroU32::get),
            capture: None,
        },
        cache_policy: CachePolicy::Cold,
        max_runs: Some(max_runs),
        timeout_ms: Some(timeout_ms),
        vary_baseline: true,
        tuning: Some(tuning.clone()),
    };
    let store = &session.evaluations;
    let id = store.prepare(request, |snapshot, samples| {
        for key in tuning.space.keys() {
            let entry = snapshot
                .parameters
                .get(key)
                .ok_or_else(|| format!("未知参数 {key}"))?;
            if let Some(bound) = &entry.bound {
                return Err(format!(
                    "param_conflict: {key} 绑定到顶层参数 {bound}；space 改用 {bound}"
                ));
            }
            let allowed = tuning.allowed_roles.iter().any(|r| r.name() == entry.role);
            if !allowed || tuning.locked_params.contains(key) {
                return Err(format!("参数 {key} 的角色 {} 已锁定", entry.role));
            }
            if samples
                .iter()
                .any(|s| s.set.iter().any(|(k, _)| k == key) || s.graph_params.contains_key(key))
            {
                return Err(format!("样本覆盖了搜索参数 {key}，会使候选无效"));
            }
        }
        Ok(())
    })?;
    let snapshot = store.load(&id)?.snapshot;
    let (candidate_count, sample_count) = (snapshot.param_sets.len(), snapshot.sample_count);
    store.launch(&id, Grant::default())?;
    Ok(ok(json!({
        "jobId": id, "evaluationId": id, "status": "running",
        "candidateCount": candidate_count, "sampleCount": sample_count,
        "plannedRuns": candidate_count * sample_count,
        "maxRuns": max_runs, "timeoutMs": timeout_ms, "partition": "train",
    })))
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct JobInput {
    job_id: String,
}

fn get_job(session: &Session, args: JobInput, _: &Call) -> Outcome {
    let store = &session.evaluations;
    let mut body = store.describe(&args.job_id, &Query::default())?;
    let Record { snapshot, state } = store.load(&args.job_id)?;
    let Some(obj) = body.as_object_mut() else {
        unreachable!("describe 总是给对象");
    };
    obj.remove("summaries");
    obj.remove("qualitySummaries");
    let Some(tuning) = &snapshot.tuning else {
        return Ok(ok(body));
    };
    let scores = Scores::new(&state);
    let assessed: Vec<(usize, _)> = (0..snapshot.param_sets.len())
        .map(|i| {
            let a = scores.assess(i as u64, "train", &tuning.objectives, &tuning.constraints);
            (i, a)
        })
        .collect();
    let candidates: Vec<Value> = assessed
        .iter()
        .map(|(i, a)| {
            let mut c = json!(a);
            c["paramSet"] = json!(i);
            c["params"] = json!(snapshot.param_sets[*i]);
            c
        })
        .collect();
    let mut ranked: Vec<&Value> = candidates
        .iter()
        .filter(|c| c["qualified"] == true)
        .collect();
    ranked.sort_by(|a, b| {
        b["score"]
            .as_f64()
            .unwrap_or(f64::MIN)
            .total_cmp(&a["score"].as_f64().unwrap_or(f64::MIN))
    });
    let sensitivity = if tuning.mode == Mode::OneFactor {
        let scored: Vec<(usize, Option<f64>)> =
            assessed.iter().map(|(i, a)| (*i, a.score)).collect();
        sensitivity(&snapshot, tuning, &scored)
    } else {
        Vec::new()
    };
    let validation = ranked.first().map(|best| {
        json!({
            "graphPath": snapshot.graph_path, "baseDir": snapshot.base_dir,
            "samplesPath": store.dir(&args.job_id).map(|d| d.join("dataset.jsonl")).ok(),
            "params": [best["params"]], "metric": snapshot.args.metric,
            "graphParams": snapshot.args.graph_params, "split": snapshot.split,
            "partition": "validation", "cachePolicy": "cold", "summary": true,
        })
    });
    obj.extend([
        (
            "candidates".into(),
            json!(candidates.iter().take(MAX_CANDIDATES_SHOWN).collect::<Vec<_>>()),
        ),
        ("candidateCount".into(), json!(candidates.len())),
        (
            "ranking".into(),
            json!(ranked.iter().take(MAX_RANKED).collect::<Vec<_>>()),
        ),
        ("sensitivity".into(), json!(sensitivity)),
        ("validationArgs".into(), json!(validation)),
        (
            "note".into(),
            json!("排名只来自 train；validation 确认候选，holdout 最后验收一次。敏感度针对声明的评分尺度。"),
        ),
    ]);
    Ok(ok(body))
}

fn cancel_job(session: &Session, args: JobInput, _: &Call) -> Outcome {
    let store = &session.evaluations;
    let Record { state, .. } = store.load(&args.job_id)?;
    Ok(ok(json!({
        "jobId": args.job_id,
        "cancellationRequested": store.cancel(&args.job_id),
        "status": state.status,
    })))
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ResumeInput {
    job_id: String,
    /// 追加的运行次数预算
    additional_runs: Option<NonZeroU64>,
    /// 追加的时长预算（毫秒）
    additional_ms: Option<NonZeroU64>,
}

fn resume_job(session: &Session, args: ResumeInput, _: &Call) -> Outcome {
    let store = &session.evaluations;
    let Record { snapshot, state } = store.load(&args.job_id)?;
    if state.status == Status::Complete {
        return Err("任务已完成".into());
    }
    let changed = store.verify(&snapshot);
    if !changed.is_empty() {
        return Err(format!("冻结内容已变：{}", changed.join(", ")));
    }
    let grant = Grant {
        runs: args.additional_runs.map_or(0, NonZeroU64::get),
        ms: args.additional_ms.map_or(0, NonZeroU64::get),
    };
    if state.run_budget + grant.runs <= state.started_runs
        || state.time_budget_ms + grant.ms <= state.elapsed_ms
    {
        return Err("预算已用尽，需要追加相应的 additionalRuns / additionalMs".into());
    }
    store.launch(&args.job_id, grant)?;
    Ok(ok(
        json!({ "jobId": args.job_id, "status": "running", "resumed": true }),
    ))
}

const WRITES: Effect = Effect::Writes {
    destructive: false,
    idempotent: false,
};

pub(crate) fn tools() -> Vec<Tool> {
    let object = json!({ "type": "object" });
    let objects = json!({ "type": "array", "items": { "type": "object" } });
    vec![
        Tool::new(
            "get_evaluation",
            "读取评估记录",
            "冻结评估的身份、预算、统计与分页样本行；每行的 replay 可以直接交给 run_graph 重现。",
            output(
                json!({
                    "evaluationId": { "type": "string" }, "status": { "type": "string" },
                    "rows": objects, "total": { "type": "number" }, "offset": { "type": "number" },
                    "snapshotUnavailableCount": { "type": "number" },
                    "snapshotError": { "type": "string" },
                    "truncated": { "type": "boolean" }, "snapshot": object,
                    "snapshotArtifact": artifact_ref(),
                }),
                &[
                    "evaluationId",
                    "status",
                    "rows",
                    "total",
                    "offset",
                    "truncated",
                    "snapshot",
                    "snapshotArtifact",
                ],
            ),
            Effect::ReadOnly,
            get_evaluation,
        ),
        Tool::new(
            "compare_evaluations",
            "比较基线与候选",
            "同构建、同输入、同分组、同缓存策略、同验收规格才比较。给约束、指标方向和尺度权重，\
             返回改善 / 退化的样本及证据。默认用 validation。",
            output(
                json!({
                    "baselineId": { "type": "string" }, "candidateId": { "type": "string" },
                    "baselineParamSet": { "type": "number" }, "candidateParamSet": { "type": "number" },
                    "group": { "type": "string" }, "baseline": object, "candidate": object,
                    "improved": { "type": "number" }, "degraded": { "type": "number" },
                    "unchanged": { "type": "number" }, "unpaired": { "type": "number" },
                    "comparable": { "type": "boolean" }, "examples": objects,
                    "artifact": artifact_ref(),
                }),
                &[
                    "baselineId",
                    "candidateId",
                    "baselineParamSet",
                    "candidateParamSet",
                    "group",
                    "baseline",
                    "candidate",
                    "improved",
                    "degraded",
                    "unchanged",
                    "unpaired",
                    "comparable",
                    "examples",
                    "artifact",
                ],
            ),
            Effect::ReadOnly,
            compare_evaluations,
        ),
        Tool::new(
            "export_candidate",
            "导出评估过的候选",
            "把评估过的参数组导出成新图或顶层参数配方，另写 provenance（evaluationId、输入与构建哈希）。\
             只写新文件，不覆盖已有文件；配方不能包含节点参数覆盖。",
            output(
                json!({
                    "out": { "type": "string" }, "provenancePath": { "type": "string" },
                    "baseDir": { "type": "string" }, "targetGraph": { "type": "string" },
                    "artifact": artifact_ref(),
                }),
                &[
                    "out",
                    "provenancePath",
                    "baseDir",
                    "targetGraph",
                    "artifact",
                ],
            ),
            WRITES,
            export_candidate,
        ),
        Tool::new(
            "start_tuning",
            "启动有预算的调参",
            "按工件分组冻结 train / validation / holdout，在 train 上做单因素敏感度或网格搜索，在本进程的后台线程上跑。\
             默认只动 detection；acceptance / input 始终锁定。预算到期保留已跑的行，resume_job 追加预算续跑。",
            output(
                json!({
                    "jobId": { "type": "string" }, "evaluationId": { "type": "string" },
                    "status": { "const": "running" }, "candidateCount": { "type": "number" },
                    "sampleCount": { "type": "number" }, "plannedRuns": { "type": "number" },
                    "maxRuns": { "type": "number" }, "timeoutMs": { "type": "number" },
                    "partition": { "const": "train" },
                }),
                &[
                    "jobId",
                    "evaluationId",
                    "status",
                    "candidateCount",
                    "sampleCount",
                    "plannedRuns",
                    "maxRuns",
                    "timeoutMs",
                    "partition",
                ],
            ),
            WRITES,
            start_tuning,
        ),
        Tool::new(
            "get_job",
            "查询调参任务",
            "状态、预算消耗、约束合格的训练集候选与单因素敏感度；validation 与 holdout 仍要用 eval 单独确认。",
            output(
                json!({
                    "evaluationId": { "type": "string" }, "status": { "type": "string" },
                    "candidates": objects, "candidateCount": { "type": "number" },
                    "snapshotUnavailableCount": { "type": "number" },
                    "snapshotError": { "type": "string" },
                    "ranking": objects, "sensitivity": objects, "validationArgs": {},
                }),
                &["evaluationId", "status"],
            ),
            Effect::ReadOnly,
            get_job,
        ),
        Tool::new(
            "cancel_job",
            "取消后台任务",
            "取消在跑的评估或调参，已经落盘的行保留；之后用 get_job 确认收尾。",
            output(
                json!({
                    "jobId": { "type": "string" }, "cancellationRequested": { "type": "boolean" },
                    "status": { "type": "string" },
                }),
                &["jobId", "cancellationRequested", "status"],
            ),
            Effect::Writes {
                destructive: false,
                idempotent: true,
            },
            cancel_job,
        ),
        Tool::new(
            "resume_job",
            "续跑冻结任务",
            "核对冻结的输入与构建，跳过已完成的行，沿用原来的候选和分组。预算用尽时显式追加 additionalRuns / additionalMs。",
            output(
                json!({
                    "jobId": { "type": "string" }, "status": { "const": "running" },
                    "resumed": { "const": true },
                }),
                &["jobId", "status", "resumed"],
            ),
            WRITES,
            resume_job,
        ),
    ]
}
