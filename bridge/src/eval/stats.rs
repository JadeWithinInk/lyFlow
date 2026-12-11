use super::*;

#[derive(Clone, Debug, Default)]
pub(crate) struct GroupStats {
    pub n: usize,
    pub ok: usize,
    pub fail_codes: BTreeMap<String, usize>,
    pub values: Vec<f64>,
    measurement_units: BTreeSet<String>,
}

impl GroupStats {
    fn include_measurement_units(&mut self, key: &str, quality: Option<&Value>) {
        if !quality::MEASUREMENT_ERROR_METRICS.contains(&key) {
            return;
        }
        for unit in quality
            .and_then(|q| q["evidence"]["measurementErrorUnits"].as_array())
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            self.measurement_units.insert(unit.into());
        }
    }
    fn enforce_measurement_units(&mut self) {
        if self.measurement_units.len() > 1 {
            self.values.clear();
            self.ok = 0;
            self.fail_codes.insert("mixed_units".into(), self.n);
        }
    }
    pub(super) fn mean(&self) -> Option<f64> {
        if self.values.is_empty() {
            return None;
        }
        Some(self.values.iter().sum::<f64>() / self.values.len() as f64)
    }
    pub(super) fn std(&self) -> Option<f64> {
        if self.values.len() < 2 {
            return None;
        }
        let m = self.mean()?;
        let sum: f64 = self.values.iter().map(|v| (v - m) * (v - m)).sum();
        Some((sum / (self.values.len() - 1) as f64).sqrt())
    }
    pub(super) fn min(&self) -> Option<f64> {
        self.values
            .iter()
            .cloned()
            .fold(None, |a: Option<f64>, v| Some(a.map_or(v, |x| x.min(v))))
    }
    pub(super) fn max(&self) -> Option<f64> {
        self.values
            .iter()
            .cloned()
            .fold(None, |a: Option<f64>, v| Some(a.map_or(v, |x| x.max(v))))
    }
    pub(super) fn to_json(&self) -> Value {
        let num = |v: Option<f64>| v.map(|x| json!(x)).unwrap_or(Value::Null);
        let p2p = match (self.min(), self.max()) {
            (Some(a), Some(b)) => json!(b - a),
            _ => Value::Null,
        };
        let mut codes = Map::new();
        for (k, v) in &self.fail_codes {
            codes.insert(k.clone(), json!(v));
        }
        let mut result = json!({
            "n": self.n,
            "ok": self.ok,
            "failCodes": Value::Object(codes),
            "mean": num(self.mean()),
            "std": num(self.std()),
            "min": num(self.min()),
            "max": num(self.max()),
            "p2p": p2p,
            "p50": num(quantile(&self.values, 0.5)),
            "p95": num(quantile(&self.values, 0.95)),
            "missing": self.n - self.values.len(),
        });
        if !self.measurement_units.is_empty() {
            result["units"] = json!(self.measurement_units);
            result["unit"] = if self.measurement_units.len() == 1 {
                json!(self.measurement_units.first().unwrap())
            } else {
                result["incomparableReason"] = json!("mixed_units");
                Value::Null
            };
        }
        result
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Grouping {
    pub holdout: Option<(String, String)>,
    pub group_by: Option<String>,
}

impl Grouping {
    pub(crate) fn is_holdout(&self, s: &Sample) -> bool {
        match &self.holdout {
            Some((k, v)) => s.tags.get(k).map(|x| x == v).unwrap_or(false),
            None => false,
        }
    }
    pub(crate) fn name_of(&self, s: &Sample) -> String {
        self.name_with(self.is_holdout(s), &s.tags)
    }
    /// 组名：`holdout` 是这个样本是否进留出组，`tags` 是它的标签。
    pub(crate) fn name_with(&self, holdout: bool, tags: &BTreeMap<String, String>) -> String {
        let side = self
            .holdout
            .as_ref()
            .map(|_| if holdout { "holdout" } else { "train" });
        let group = self
            .group_by
            .as_ref()
            .map(|k| tags.get(k).cloned().unwrap_or_else(|| "(none)".to_string()));
        match (side, group) {
            (Some(a), Some(b)) => format!("{a}/{b}"),
            (Some(a), None) => a.to_string(),
            (None, Some(b)) => b,
            (None, None) => "all".to_string(),
        }
    }
}

pub(crate) fn parse_holdout(spec: &str) -> Result<(String, String), String> {
    spec.split_once('=')
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .filter(|(k, _)| !k.is_empty())
        .ok_or_else(|| format!("--holdout 的写法是 <标签>=<值>，收到 {spec}"))
}

pub(crate) fn summarize(
    samples: &[Sample],
    grouping: &Grouping,
    metric_index: usize,
    metric: &MetricPath,
    rows: &[Row],
) -> BTreeMap<String, GroupStats> {
    let mut groups: BTreeMap<String, GroupStats> = BTreeMap::new();
    for row in rows {
        let sample = &samples[row.sample];
        let entry = groups.entry(grouping.name_of(sample)).or_default();
        entry.n += 1;
        if let MetricKind::Quality(key) = &metric.kind {
            entry.include_measurement_units(key, row.quality.as_ref());
        }
        let value = row.metrics.get(metric_index).copied().flatten();
        match (row.status.as_str(), value) {
            ("ok", Some(v)) => {
                entry.ok += 1;
                entry.values.push(v);
            }
            ("ok", None) => {
                *entry
                    .fail_codes
                    .entry("metric_missing".to_string())
                    .or_default() += 1;
            }
            (status, _) => {
                if row.errors.is_empty() {
                    *entry.fail_codes.entry(status.to_string()).or_default() += 1;
                } else {
                    for code in row.error_codes() {
                        *entry.fail_codes.entry(code.to_string()).or_default() += 1;
                    }
                }
            }
        }
    }
    for stats in groups.values_mut() {
        stats.enforce_measurement_units();
    }
    groups
}

pub(super) fn quality_groups(samples: &[Sample], grouping: &Grouping, rows: &[Row]) -> Value {
    let mut groups: BTreeMap<String, Vec<&Row>> = BTreeMap::new();
    for row in rows {
        groups
            .entry(grouping.name_of(&samples[row.sample]))
            .or_default()
            .push(row);
    }
    let mut out = Map::new();
    for (name, rows) in groups {
        let mut stats = Map::new();
        for key in quality::METRICS {
            let mut g = GroupStats {
                n: rows.len(),
                ..Default::default()
            };
            for r in &rows {
                g.include_measurement_units(key, r.quality.as_ref());
                if let Some(v) = r.quality.as_ref().and_then(|q| q["metrics"][*key].as_f64()) {
                    g.ok += 1;
                    g.values.push(v);
                }
            }
            g.enforce_measurement_units();
            if g.ok > 0 || !g.measurement_units.is_empty() {
                stats.insert((*key).into(), g.to_json());
            }
        }
        let sum = |key: &str| {
            rows.iter()
                .filter_map(|r| r.quality.as_ref()?.get("metrics")?.get(key)?.as_f64())
                .sum::<f64>()
        };
        let expected = sum("defectTp") + sum("defectFn");
        let ratio = |a: f64, b: f64| if b > 0.0 { json!(a / b) } else { Value::Null };
        let mut missing = BTreeMap::<String, usize>::new();
        for r in &rows {
            for m in r
                .quality
                .as_ref()
                .and_then(|q| q["missingReasons"].as_array())
                .into_iter()
                .flatten()
            {
                *missing
                    .entry(m["reason"].as_str().unwrap_or("unknown").into())
                    .or_default() += 1;
            }
        }
        let negatives = rows
            .iter()
            .filter(|r| {
                samples[r.sample]
                    .truth
                    .as_ref()
                    .is_some_and(|t| t["verdict"]["ok"] == false)
            })
            .count();
        let positives = rows
            .iter()
            .filter(|r| {
                samples[r.sample]
                    .truth
                    .as_ref()
                    .is_some_and(|t| t["verdict"]["ok"] == true)
            })
            .count();
        out.insert(name,json!({"n":rows.len(),"metrics":stats,"missingReasons":missing,
            "defectRecallMicro":ratio(sum("defectTp"),expected),"defectMissRateMicro":ratio(sum("defectFn"),expected),
            "falsePositives":sum("defectFp"),"falseAcceptRate":ratio(sum("productFalseAccept"),negatives as f64),
            "falseRejectRate":ratio(sum("productFalseReject"),positives as f64),
            "productMissing":sum("productMissing"),"measurementMissing":sum("measurementMissing")}));
    }
    Value::Object(out)
}
