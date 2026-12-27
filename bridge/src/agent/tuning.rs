//! 调参与比较的规则（与协议无关）：参数角色与锁定、候选生成、按约束与目标给候选打分、单因素敏感度、
//! 两次评估的同身份比较。统计量取 `lyflow eval` 给出的 eval_summary / quality_summary，不重算；
//! 默认的标注质量门槛与 eval 判定失败行用同一组指标。

use std::collections::{BTreeMap, BTreeSet, HashMap};

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::evaluations::{
    Evaluations, Record, Snapshot, State, Status, applied, digest, each_row, input_path,
};
use super::inspect::tuning_role;
use super::summary::{Projection, project_value};
use crate::eval::{ERROR_COUNTS, Grouping, MISSING_COUNTS, TOLERANCE_RATES, parse_holdout};

/// 候选全部写进 paramsets.json，每行 eval_row 都回显它的参数组；上万组时冻结文件与逐行结果已是几十 MB，
/// 这样的搜索空间应当拆开。
const MAX_CANDIDATES: usize = 10_000;
const TIE: f64 = 1e-12;
const MAX_EXAMPLES: usize = 10;

#[derive(Deserialize, Serialize, JsonSchema, Clone, Copy, PartialEq, Default)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Stat {
    #[default]
    Mean,
    P50,
    P95,
    Min,
    Max,
}

impl Stat {
    fn key(self) -> &'static str {
        match self {
            Stat::Mean => "mean",
            Stat::P50 => "p50",
            Stat::P95 => "p95",
            Stat::Min => "min",
            Stat::Max => "max",
        }
    }
}

#[derive(Deserialize, Serialize, JsonSchema, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Direction {
    Minimize,
    Maximize,
}

#[derive(Deserialize, Serialize, JsonSchema, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Objective {
    /// 指标路径，与 eval 的 metric 相同；quality.* 取标注评分
    pub metric: String,
    pub direction: Direction,
    /// 取哪个统计量，默认 mean
    #[serde(default)]
    pub stat: Stat,
    /// 尺度权重，正数，默认 1
    #[serde(default = "one")]
    pub weight: f64,
}

fn one() -> f64 {
    1.0
}

#[derive(Deserialize, Serialize, JsonSchema, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Constraint {
    pub metric: String,
    /// min / max 至少给一个，min ≤ max
    pub min: Option<f64>,
    pub max: Option<f64>,
    /// 默认 mean
    #[serde(default)]
    pub stat: Stat,
}

#[derive(Deserialize, Serialize, JsonSchema, Clone, Copy, PartialEq, Default)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Mode {
    /// 每个参数单独取值，其余保持基线
    #[default]
    OneFactor,
    Grid,
}

#[derive(Deserialize, Serialize, JsonSchema, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Role {
    Detection,
    Geometry,
}

impl Role {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Role::Detection => "detection",
            Role::Geometry => "geometry",
        }
    }
}

/// 调参任务的搜索定义，冻结在快照里。
#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Tuning {
    pub space: Map<String, Value>,
    pub mode: Mode,
    pub objectives: Vec<Objective>,
    pub constraints: Vec<Constraint>,
    pub allowed_roles: Vec<Role>,
    pub locked_params: Vec<String>,
}

/// 一个参数的调参角色、冻结时的生效值，以及（节点参数被顶层参数绑定时）绑定到的顶层参数名。
#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub(crate) struct Parameter {
    pub role: String,
    pub value: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bound: Option<String>,
}

/// 目标与约束的取值检查：权重为正，约束给了 min / max 且 min ≤ max。
pub(crate) fn check_objectives(
    objectives: &[Objective],
    constraints: &[Constraint],
) -> Result<(), String> {
    if objectives.is_empty() {
        return Err("objectives 至少给一个".into());
    }
    if let Some(o) = objectives
        .iter()
        .find(|o| !(o.weight.is_finite() && o.weight > 0.0))
    {
        return Err(format!("目标 {} 的 weight 要是正数", o.metric));
    }
    for c in constraints {
        let ordered = match (c.min, c.max) {
            (None, None) => false,
            (Some(a), Some(b)) => a <= b,
            _ => true,
        };
        if !ordered {
            return Err(format!("约束 {} 需要 min / max，且 min ≤ max", c.metric));
        }
    }
    Ok(())
}

/// manifest 里某个算子某个参数的描述。
pub(crate) fn param_spec<'a>(manifest: &'a Value, op: &str, param: &str) -> Option<&'a Value> {
    manifest["operators"]
        .as_array()?
        .iter()
        .find(|o| o["id"] == op)?["params"]
        .as_array()?
        .iter()
        .find(|p| p["name"] == param)
}

/// 每个 `<节点>.<参数>` 的角色；被顶层参数绑定的，顶层参数名下另记一份合并后的角色：
/// 绑定的任一参数是 acceptance / input / geometry 就按它（依次优先），角色不一致时算 unspecified。
pub(crate) fn parameter_roles(
    effective: &[Value],
    manifest: &Value,
) -> BTreeMap<String, Parameter> {
    let mut out: BTreeMap<String, Parameter> = BTreeMap::new();
    for row in effective {
        let text = |k: &str| row[k].as_str().unwrap_or_default();
        let spec = param_spec(manifest, text("op"), text("param")).unwrap_or(&Value::Null);
        let role = tuning_role(text("op"), spec);
        let bound = row["graphParam"].as_str().map(str::to_string);
        out.insert(
            format!("{}.{}", text("node"), text("param")),
            Parameter {
                role: role.clone(),
                value: row["value"].clone(),
                bound: bound.clone(),
            },
        );
        if let Some(name) = bound {
            let previous = out.get(&name).map(|p| p.role.clone());
            let roles = [previous.as_deref(), Some(role.as_str())];
            let merged = ["acceptance", "input", "geometry"]
                .into_iter()
                .find(|r| roles.contains(&Some(*r)))
                .map(str::to_string)
                .unwrap_or_else(|| match previous {
                    Some(p) if p != role => "unspecified".to_string(),
                    _ => role,
                });
            out.insert(
                name,
                Parameter {
                    role: merged,
                    value: row["value"].clone(),
                    bound: None,
                },
            );
        }
    }
    out
}

/// 候选参数组，第 0 组总是 `{}`（基线）。one_factor：每个参数单独取 space 里与基线不同的值；
/// grid：全组合。重复的只留一组。
pub(crate) fn generate_candidates(
    space: &Map<String, Value>,
    baseline: &Map<String, Value>,
    mode: Mode,
) -> Result<Vec<Map<String, Value>>, String> {
    let lists: Vec<(&String, &Vec<Value>)> = space
        .iter()
        .map(|(k, v)| match v.as_array() {
            Some(a) if !a.is_empty() => Ok((k, a)),
            _ => Err(format!("space.{k} 需要非空的取值列表")),
        })
        .collect::<Result<_, _>>()?;
    if lists.is_empty() {
        return Err("space 至少给一个参数".into());
    }
    let same = |a: &Value, b: Option<&Value>| {
        b.is_some_and(|b| crate::recipe::canonical_json(a) == crate::recipe::canonical_json(b))
    };
    let mut candidates: Vec<Map<String, Value>> = vec![Map::new()];
    for (key, values) in lists {
        if mode == Mode::Grid {
            if candidates.len() * values.len() > MAX_CANDIDATES {
                return Err(format!("候选数超过 {MAX_CANDIDATES}，请缩小搜索空间"));
            }
            candidates = candidates
                .iter()
                .flat_map(|c| {
                    values.iter().map(move |v| {
                        let mut c = c.clone();
                        c.insert(key.clone(), v.clone());
                        c
                    })
                })
                .collect();
        } else {
            candidates.extend(
                values
                    .iter()
                    .filter(|v| !same(v, baseline.get(key)))
                    .map(|v| Map::from_iter([(key.clone(), v.clone())])),
            );
        }
        if candidates.len() > MAX_CANDIDATES {
            return Err(format!("候选数超过 {MAX_CANDIDATES}，请缩小搜索空间"));
        }
    }
    let mut seen = std::collections::HashSet::new();
    Ok(std::iter::once(Map::new())
        .chain(candidates)
        .filter(|c| seen.insert(crate::recipe::canonical_json(&Value::Object(c.clone()))))
        .collect())
}

/// 一行 eval_row 上某个指标的值：metrics 里有就取它，quality.* 再看标注评分。
pub(crate) fn row_metric(row: &Value, metric: &str) -> Option<f64> {
    let value = match &row["metrics"][metric] {
        Value::Object(o) => o.get("value").cloned().unwrap_or(Value::Null),
        Value::Null => metric
            .strip_prefix("quality.")
            .map_or(Value::Null, |m| row["quality"]["metrics"][m].clone()),
        v => v.clone(),
    };
    value.as_f64().filter(|v| v.is_finite())
}

#[derive(Serialize)]
pub(crate) struct Assessment {
    pub qualified: bool,
    pub score: Option<f64>,
    pub objectives: Vec<Value>,
    pub violations: Vec<Value>,
}

/// 一次评估的统计，按（参数组, 指标）与参数组建好索引。
pub(crate) struct Scores<'a> {
    status: Status,
    summaries: HashMap<(u64, &'a str), &'a Value>,
    quality: HashMap<u64, &'a Value>,
}

impl<'a> Scores<'a> {
    pub(crate) fn new(state: &'a State) -> Self {
        let set = |s: &Value| s["paramSet"].as_u64().unwrap_or(u64::MAX);
        Scores {
            status: state.status,
            summaries: state
                .summaries
                .iter()
                .map(|s| ((set(s), s["metric"].as_str().unwrap_or_default()), s))
                .collect(),
            quality: state
                .quality_summaries
                .iter()
                .map(|s| (set(s), s))
                .collect(),
        }
    }

    fn value(&self, set: u64, group: &str, metric: &str, stat: Stat) -> Option<f64> {
        let direct = self
            .summaries
            .get(&(set, metric))
            .map(|s| &s["groups"][group][stat.key()]);
        let value = match (direct, metric.strip_prefix("quality.")) {
            (Some(v), _) if !v.is_null() => v,
            (_, Some(name)) => {
                &self.quality.get(&set)?["groups"][group]["metrics"][name][stat.key()]
            }
            _ => return None,
        };
        value.as_f64().filter(|v| v.is_finite())
    }

    /// 所选汇总里执行成功却缺这个指标的样本数（failCodes.metric_missing）：它们被排除在统计之外，
    /// 统计量只代表其余样本，不能拿来判合格或打分。
    fn uncovered(&self, set: u64, group: &str, metric: &str) -> u64 {
        self.summaries.get(&(set, metric)).map_or(0, |s| {
            s["groups"][group]["failCodes"]["metric_missing"]
                .as_u64()
                .unwrap_or(0)
        })
    }

    /// 候选是否合格与得分：评估要完整、执行全部成功、目标与约束的指标覆盖全部样本、约束都满足、没有缺输出；没显式放宽时
    /// 判错计数要为 0、容差内比例要为 1。得分 = Σ 目标值 × 权重 × 方向（maximize 为正）。
    pub(crate) fn assess(
        &self,
        set: u64,
        group: &str,
        objectives: &[Objective],
        constraints: &[Constraint],
    ) -> Assessment {
        let mut violations = Vec::new();
        if self.status != Status::Complete {
            violations.push(json!({ "reason": "evaluation_incomplete", "status": self.status }));
        }
        let guard = Constraint {
            metric: "quality.executionOk".into(),
            min: Some(1.0),
            max: None,
            stat: Stat::Mean,
        };
        let covered = |metric: &str, violations: &mut Vec<Value>| {
            let missing = self.uncovered(set, group, metric);
            if missing > 0 {
                violations.push(
                    json!({ "metric": metric, "missing": missing, "reason": "metric_missing" }),
                );
            }
            missing == 0
        };
        for c in std::iter::once(&guard).chain(constraints) {
            if !covered(&c.metric, &mut violations) {
                continue;
            }
            let value = self.value(set, group, &c.metric, c.stat);
            let fails =
                value.is_none_or(|v| c.min.is_some_and(|m| v < m) || c.max.is_some_and(|m| v > m));
            if fails {
                let mut v = json!(c);
                v["value"] = json!(value);
                violations.push(v);
            }
        }
        let quality = |m: &str| format!("quality.{m}");
        for m in MISSING_COUNTS {
            if let Some(v) = self
                .value(set, group, &quality(m), Stat::Max)
                .filter(|v| *v > 0.0)
            {
                violations.push(json!({
                    "metric": quality(m), "max": 0, "value": v, "reason": "annotation_output_missing",
                }));
            }
        }
        let explicit = |metric: &str, min: bool| {
            constraints.iter().any(|c| {
                c.metric == metric
                    && if min {
                        c.min.is_some()
                    } else {
                        c.max.is_some()
                    }
            })
        };
        for m in ERROR_COUNTS {
            let relaxed = explicit(&quality(m), false)
                || (*m == "defectFn"
                    && (explicit("quality.defectRecall", true)
                        || explicit("quality.defectMissRate", false)))
                || (*m == "defectFp" && explicit("quality.defectPrecision", true));
            if let Some(v) = self
                .value(set, group, &quality(m), Stat::Max)
                .filter(|v| *v > 0.0)
                && !relaxed
            {
                violations.push(json!({
                    "metric": quality(m), "max": 0, "value": v, "reason": "default_annotation_quality_gate",
                }));
            }
        }
        for m in TOLERANCE_RATES {
            if let Some(v) = self
                .value(set, group, &quality(m), Stat::Min)
                .filter(|v| *v < 1.0)
                && !explicit(&quality(m), true)
            {
                violations.push(json!({
                    "metric": quality(m), "min": 1, "value": v, "reason": "default_annotation_tolerance_gate",
                }));
            }
        }
        let mut score = 0.0;
        let values = objectives
            .iter()
            .map(|o| {
                let full = covered(&o.metric, &mut violations);
                let value = full
                    .then(|| self.value(set, group, &o.metric, o.stat))
                    .flatten();
                match value {
                    Some(v) => score += v * o.weight * sign(o.direction),
                    None if full => violations
                        .push(json!({ "metric": o.metric, "reason": "objective_missing" })),
                    None => {}
                }
                let mut out = json!(o);
                out["value"] = json!(value);
                out
            })
            .collect();
        Assessment {
            qualified: violations.is_empty(),
            score: violations.is_empty().then_some(score),
            objectives: values,
            violations,
        }
    }
}

fn sign(d: Direction) -> f64 {
    match d {
        Direction::Maximize => 1.0,
        Direction::Minimize => -1.0,
    }
}

/// 某个角色的节点参数在某个候选下、逐个样本实际取的值（含样本覆盖），路径值连同冻结时那个文件的哈希。
/// 验收规格（acceptance）或输入（input）不同的两组结果，不能当成检测参数的优化结果比较。
fn pinned(
    snapshot: &Snapshot,
    dataset: &[Value],
    index: usize,
    role: &str,
) -> Result<String, String> {
    let candidate = snapshot
        .param_sets
        .get(index)
        .ok_or_else(|| format!("没有参数组 {index}"))?;
    let empty = Map::new();
    let mut rows = Vec::new();
    for sample in dataset {
        let of = |k: &str| sample[k].as_object().unwrap_or(&empty);
        for (key, p) in &snapshot.parameters {
            if p.role != role || !key.contains('.') {
                continue;
            }
            let pinned = &snapshot.args.graph_params;
            let value = applied(key, p, pinned, candidate, of("set"), of("graphParams"));
            let file = value.as_str().and_then(|v| {
                let path = input_path(&snapshot.base_dir, v);
                snapshot.dependencies.iter().find(|d| d.path == path)
            });
            rows.push(json!([sample["id"], key, value, file.map(|f| &f.sha256)]));
        }
    }
    Ok(digest(&Value::Array(rows)))
}

/// 参数组 `index` 真正读的文件及其哈希：只有别的参数组才引用的路径参数文件不算，库算子目录里的都算。
fn read_files(snapshot: &Snapshot, dataset: &[Value], index: usize) -> Vec<String> {
    let empty = Map::new();
    let (mut used, mut others) = (BTreeSet::new(), BTreeSet::new());
    for sample in dataset {
        let of = |k: &str| sample[k].as_object().unwrap_or(&empty);
        for (key, p) in snapshot.parameters.iter().filter(|(k, _)| k.contains('.')) {
            for (i, candidate) in snapshot.param_sets.iter().enumerate() {
                let pinned = &snapshot.args.graph_params;
                let value = applied(key, p, pinned, candidate, of("set"), of("graphParams"));
                if let Some(v) = value.as_str().filter(|v| !v.is_empty()) {
                    let path = input_path(&snapshot.base_dir, v);
                    if i == index {
                        used.insert(path)
                    } else {
                        others.insert(path)
                    };
                }
            }
        }
    }
    let library: Vec<&str> = snapshot.build["libraryDirs"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let mut files: Vec<String> = snapshot
        .dependencies
        .iter()
        .filter(|f| {
            used.contains(&f.path)
                || !others.contains(&f.path)
                || library.iter().any(|l| f.path.starts_with(l))
        })
        .map(|f| format!("{}:{}", f.path.display(), f.sha256))
        .collect();
    files.sort();
    files
}

/// 单因素搜索里每个参数：基线与只动它的候选，参数值对得分的最小二乘斜率。
pub(crate) fn sensitivity(
    snapshot: &Snapshot,
    tuning: &Tuning,
    scored: &[(usize, Option<f64>)],
) -> Vec<Value> {
    tuning
        .space
        .keys()
        .map(|key| {
            let points: Vec<(f64, f64)> = scored
                .iter()
                .filter_map(|&(i, score)| {
                    let params = &snapshot.param_sets[i];
                    let x = if i == 0 {
                        snapshot.parameters.get(key).map(|p| &p.value)
                    } else if params.len() == 1 {
                        params.get(key)
                    } else {
                        None
                    };
                    Some((x?.as_f64()?, score?))
                })
                .collect();
            let n = points.len() as f64;
            let mx = points.iter().map(|p| p.0).sum::<f64>() / n;
            let my = points.iter().map(|p| p.1).sum::<f64>() / n;
            let den: f64 = points.iter().map(|p| (p.0 - mx).powi(2)).sum();
            let slope = (den > 0.0)
                .then(|| points.iter().map(|p| (p.0 - mx) * (p.1 - my)).sum::<f64>() / den);
            json!({
                "param": key, "n": points.len(), "slope": slope,
                "points": points.iter().map(|(x, s)| json!({ "x": x, "score": s })).collect::<Vec<_>>(),
            })
        })
        .collect()
}

fn grouping(snapshot: &Snapshot) -> Result<Grouping, String> {
    Ok(Grouping {
        holdout: snapshot
            .args
            .holdout
            .as_deref()
            .map(parse_holdout)
            .transpose()?,
        group_by: snapshot.args.group_by.clone(),
    })
}

/// 一行落在哪个统计组：与 eval 的分组同一条规则，取 CLI 写进行里的 tags 与 holdout 判定。
fn group_of(grouping: &Grouping, row: &Value) -> String {
    let tags: BTreeMap<String, String> = row["tags"]
        .as_object()
        .into_iter()
        .flatten()
        .map(|(k, v)| {
            (
                k.clone(),
                v.as_str().map_or_else(|| v.to_string(), str::to_string),
            )
        })
        .collect();
    grouping.name_with(row["holdout"] == true, &tags)
}

pub(crate) struct Pair<'a> {
    pub id: &'a str,
    pub param_set: usize,
}

/// 两次评估同构建、同输入、同分组、同缓存策略、同验收规格时才比较，逐样本给出改善 / 退化。
pub(crate) fn compare(
    store: &Evaluations,
    a: Pair,
    b: Pair,
    objectives: &[Objective],
    constraints: &[Constraint],
    group: Option<String>,
) -> Result<Value, String> {
    let before: Record = store.load(a.id)?;
    let after: Record = store.load(b.id)?;
    let (x, y) = (&before.snapshot, &after.snapshot);
    if x.dataset_hash != y.dataset_hash {
        return Err("评估不可比较：datasetHash 不同".into());
    }
    if x.manifest_hash != y.manifest_hash {
        return Err("评估不可比较：manifestHash 不同".into());
    }
    if x.cache_policy != y.cache_policy {
        return Err("评估不可比较：cachePolicy 不同".into());
    }
    if (&x.args.holdout, &x.args.group_by) != (&y.args.holdout, &y.args.group_by) {
        return Err("评估不可比较：统计分组规则不同".into());
    }
    if !x.build["executable"]["sha256"].is_string()
        || x.build["executable"]["sha256"] != y.build["executable"]["sha256"]
    {
        return Err("评估不可比较：执行或评分的程序不同".into());
    }
    if x.build["buildIdentity"].as_str().is_none_or(str::is_empty)
        || x.build["buildIdentity"] != y.build["buildIdentity"]
        || x.split_assignment != y.split_assignment
    {
        return Err("评估不可比较：构建或样本分组不同".into());
    }
    // datasetHash 相同，两边的样本一样
    let dataset = store.dataset(a.id)?;
    let same = |role: &str| -> Result<bool, String> {
        Ok(pinned(x, &dataset, a.param_set, role)? == pinned(y, &dataset, b.param_set, role)?)
    };
    if !same("acceptance")? {
        return Err("验收规格不同；不能作为检测参数的优化结果比较".into());
    }
    if !same("input")? {
        return Err("所选参数组的输入（输入参数的取值或文件内容）不同；结果不可比较".into());
    }
    if !before.state.integrity.is_empty() || !after.state.integrity.is_empty() {
        return Err("评估期间输入或构建改变过，结果不可比较".into());
    }
    if read_files(x, &dataset, a.param_set) != read_files(y, &dataset, b.param_set) {
        return Err("输入、模板、标定或库文件的哈希不同".into());
    }
    let selected = group.unwrap_or_else(|| {
        match (y.partition.name(), &y.split) {
            ("all", Some(_)) => "validation",
            ("all", None) => "all",
            (p, _) => p,
        }
        .to_string()
    });
    let baseline =
        Scores::new(&before.state).assess(a.param_set as u64, &selected, objectives, constraints);
    let candidate =
        Scores::new(&after.state).assess(b.param_set as u64, &selected, objectives, constraints);

    let (gx, gy) = (grouping(x)?, grouping(y)?);
    let mut old: HashMap<String, Value> = HashMap::new();
    let mut groups = BTreeSet::new();
    each_row(&store.dir(a.id)?.join("rows.jsonl"), |r, _| {
        if r["paramSet"] != a.param_set as u64 {
            return;
        }
        let group = group_of(&gx, r);
        if group == selected {
            old.insert(
                r["sample"].as_str().unwrap_or_default().to_string(),
                json!({
                    "metrics": r["metrics"], "status": r["status"], "errors": r["errors"],
                    "quality": project_value(&r["quality"], &Projection::default())["value"],
                }),
            );
        }
        groups.insert(group);
    })?;
    let evidence = |r: &Value| {
        project_value(
            &json!({ "status": r["status"], "quality": r["quality"], "errors": r["errors"] }),
            &Projection::default(),
        )["value"]
            .take()
    };
    let (mut improved, mut degraded, mut unchanged, mut unpaired) = (0, 0, 0, 0);
    let mut pairs = Vec::new();
    each_row(&store.dir(b.id)?.join("rows.jsonl"), |r, _| {
        if r["paramSet"] != b.param_set as u64 {
            return;
        }
        let group = group_of(&gy, r);
        let other = group != selected;
        groups.insert(group);
        if other {
            return;
        }
        let Some(prev) = old.remove(r["sample"].as_str().unwrap_or_default()) else {
            unpaired += 1;
            return;
        };
        let deltas: Vec<(Value, Option<f64>)> = objectives
            .iter()
            .map(|o| {
                let (p, n) = (row_metric(&prev, &o.metric), row_metric(r, &o.metric));
                let gain = p
                    .zip(n)
                    .map(|(p, n)| (n - p) * o.weight * sign(o.direction));
                let delta = json!({
                    "metric": o.metric, "before": p, "after": n,
                    "delta": p.zip(n).map(|(p, n)| n - p), "gain": gain,
                });
                (delta, gain)
            })
            .collect();
        let gain: f64 = deltas.iter().filter_map(|d| d.1).sum();
        let status = if deltas.iter().any(|d| d.1.is_none()) {
            "missing"
        } else if gain > TIE {
            "improved"
        } else if gain < -TIE {
            "degraded"
        } else {
            "unchanged"
        };
        match status {
            "improved" => improved += 1,
            "unchanged" => unchanged += 1,
            _ => degraded += 1,
        }
        pairs.push(json!({
            "sample": r["sample"], "status": status,
            "delta": deltas.into_iter().map(|d| d.0).collect::<Vec<_>>(),
            "before": evidence(&prev), "after": evidence(r),
        }));
    })?;
    unpaired += old.len();
    if !groups.contains(&selected) {
        return Err(format!(
            "两次评估在组 {selected} 里都没有行；用 group 指定其中一个：{}",
            groups.into_iter().collect::<Vec<_>>().join(", ")
        ));
    }
    let examples: Vec<&Value> = pairs
        .iter()
        .filter(|p| p["status"] != "unchanged")
        .take(MAX_EXAMPLES)
        .collect();
    let complete =
        before.state.status == Status::Complete && after.state.status == Status::Complete;
    Ok(json!({
        "baselineId": a.id, "candidateId": b.id,
        "baselineParamSet": a.param_set, "candidateParamSet": b.param_set,
        "group": selected, "baseline": baseline, "candidate": candidate,
        "improved": improved, "degraded": degraded, "unchanged": unchanged, "unpaired": unpaired,
        "comparable": unpaired == 0 && !pairs.is_empty() && complete,
        "examples": examples,
        "artifact": store.artifacts().put(&json!(pairs))?,
    }))
}
