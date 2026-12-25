use crate::cli::*;

/// `nodeId.param=start:end:steps`。steps=1 时只取 start。
pub(crate) struct SweepAxis {
    pub node: String,
    pub param: String,
    pub values: Vec<f64>,
    /// vecNf 参数的分量数。0 = 标量。扫 leafSize 时一个数广播到三个分量。
    pub components: usize,
}

pub(crate) fn parse_axis(spec: &str) -> Result<SweepAxis, String> {
    let (left, range) = spec
        .split_once('=')
        .ok_or_else(|| format!("--param 的写法是 nodeId.param=start:end:steps，收到 {spec}"))?;
    let (node, param) = left
        .rsplit_once('.')
        .ok_or_else(|| format!("--param 的写法是 nodeId.param=start:end:steps，收到 {spec}"))?;
    let parts: Vec<&str> = range.split(':').collect();
    if parts.len() != 3 {
        return Err(format!("范围的写法是 start:end:steps，收到 {range}"));
    }
    let start: f64 = parts[0]
        .parse()
        .map_err(|_| format!("start 不是数字: {}", parts[0]))?;
    let end: f64 = parts[1]
        .parse()
        .map_err(|_| format!("end 不是数字: {}", parts[1]))?;
    let steps: usize = parts[2]
        .parse()
        .map_err(|_| format!("steps 不是整数: {}", parts[2]))?;
    if steps == 0 {
        return Err("steps 至少是 1".to_string());
    }
    let mut values = Vec::with_capacity(steps);
    for i in 0..steps {
        values.push(if steps == 1 {
            start
        } else {
            start + (end - start) * (i as f64) / ((steps - 1) as f64)
        });
    }
    Ok(SweepAxis {
        node: node.to_string(),
        param: param.to_string(),
        values,
        components: 0,
    })
}

/// 这个参数当前是几个分量。先看图里写了什么，再看 manifest 的默认值，
/// 最后看子图定义 —— 三处都问不到就当标量。
pub(crate) fn component_count(
    doc: &GraphDoc,
    defaults: &BTreeMap<String, BTreeMap<String, Value>>,
    node_id: &str,
    param: &str,
) -> usize {
    let Some(node) = doc.nodes.iter().find(|n| n.id == node_id) else {
        return 0;
    };
    if let Some(Value::Array(a)) = node.params.get(param) {
        return a.len();
    }
    if let Some(Value::Array(a)) = defaults.get(&node.op).and_then(|d| d.get(param)) {
        return a.len();
    }
    if let Some(id) = node.op.strip_prefix("sub:") {
        let declared = doc.subgraphs.get(id).and_then(|def| {
            def.get("params")?
                .as_array()?
                .iter()
                .find(|p| p["name"] == param)
                .map(|p| p["default"].clone())
        });
        if let Some(Value::Array(a)) = declared {
            return a.len();
        }
    }
    0
}

pub(crate) fn cmd_sweep(parsed: &Parsed, out: &Sink, err: &Sink) -> i32 {
    let Some(path) = parsed.positional.first().cloned() else {
        line(err, "用法：lyflow sweep <graph> --param ... --metric ...");
        return EXIT_USAGE;
    };
    if axis_param_specs(parsed).is_empty() {
        line(err, "至少给一个 --param nodeId.param=start:end:steps");
        return EXIT_USAGE;
    }
    let Some(metric_spec) = parsed.one("metric").map(str::to_string) else {
        line(err, "缺 --metric nodeId:port.field");
        return EXIT_USAGE;
    };
    let metric = match eval::parse_metric(&metric_spec) {
        Ok(m) => m,
        Err(e) => return fail(err, &e, EXIT_USAGE),
    };
    let jobs = match jobs_of(parsed) {
        Ok(n) => n,
        Err(e) => return fail(err, &e, EXIT_USAGE),
    };

    let core = match core_ffi::core() {
        Ok(c) => c,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    if let Err(e) = crate::disk_cache::enable(parsed, &core, err) {
        return fail(err, &e, EXIT_USAGE);
    }
    let loaded = match load_graph(parsed, &path, err) {
        Ok(l) => l,
        Err(e) => return fail(err, &e, load_exit(&e)),
    };
    let defaults = match defaults_by_op(&core) {
        Ok(d) => d,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    let param_sets = match eval::axis_param_sets(&loaded.doc, &defaults, &axis_param_specs(parsed))
    {
        Ok(v) => v,
        Err(e) => return fail(err, &e, EXIT_USAGE),
    };

    let metrics = [metric];
    let samples = [eval::Sample::whole_graph()];
    let engine = eval::Engine {
        parsed,
        out,
        progress_json: false,
        core: &core,
        base: &loaded,
        pinned: &[],
        metrics: &metrics,
        emits: &[],
        param_sets: &param_sets,
        samples: &samples,
        parallel: 0,
        no_cache: false,
        // sweep 的每一行只报一个标量，summary 在这里是纯体积
        summary: false,
        jobs,
        group: None,
    };

    let mut csv_rows: Vec<String> = Vec::new();
    // 没成的、没存下快照的那几行留着，收尾时按原因归成一行写到 stderr（同 eval / perturb）
    let mut noted_rows: Vec<eval::Row> = Vec::new();
    let keys: Vec<String> = param_sets
        .first()
        .map(|ps| ps.display.keys().cloned().collect())
        .unwrap_or_default();
    let mut progress = eval::Progress::new(err, param_sets.len());
    let result = {
        let mut on_row = |row: &eval::Row| {
            let combo = param_sets[row.param_set].display.clone();
            let value = row.metrics.first().copied().flatten();
            progress.row(&eval::progress_text(row, None, true));
            json_line(
                out,
                &json!({
                    "kind": "sweep_row",
                    "snapshotId": row.snapshot_id,
                    "index": row.param_set,
                    "params": Value::Object(combo.clone()),
                    "metric": metric_spec,
                    "value": value,
                    "status": row.status,
                    "durationMs": row.duration_ms,
                    "skipped": row.skipped,
                }),
            );
            let mut cells: Vec<String> = keys
                .iter()
                .map(|k| combo.get(k).map(|v| v.to_string()).unwrap_or_default())
                .collect();
            cells.push(value.map(|v| v.to_string()).unwrap_or_default());
            csv_rows.push(cells.join(","));
            if row.status != "ok" || row.snapshot_error().is_some() {
                noted_rows.push(row.clone());
            }
        };
        engine.run(&mut on_row)
    };
    progress.clear();
    let worst = match result {
        Ok(c) => c,
        Err(eval::EngineError::Failed(e)) => return fail(err, &e, EXIT_FAILED),
        Err(eval::EngineError::Usage(message, available)) => {
            line(err, &message);
            for p in available.iter().take(200) {
                line(err, &format!("  {p}"));
            }
            return EXIT_USAGE;
        }
    };

    if let Some(csv_path) = parsed.one("csv") {
        let mut text = String::new();
        for k in &keys {
            text.push_str(k);
            text.push(',');
        }
        text.push_str(&metric_spec);
        text.push('\n');
        for row in &csv_rows {
            text.push_str(row);
            text.push('\n');
        }
        if let Err(e) = std::fs::write(csv_path, text) {
            return fail(err, &format!("写入 {csv_path} 失败: {e}"), EXIT_FAILED);
        }
        line(err, &format!("表格写到 {csv_path}"));
    }
    if let Some(digest) = eval::snapshot_digest(&noted_rows) {
        line(err, &digest);
    }
    line(err, &format!("扫了 {} 组", csv_rows.len()));
    // 以前只有这一句：参数名写错（每组都 validation_failed、退出 1）时终端上看不出为什么
    if let Some(digest) = eval::failure_digest(&noted_rows) {
        line(err, &digest);
    }
    worst
}
