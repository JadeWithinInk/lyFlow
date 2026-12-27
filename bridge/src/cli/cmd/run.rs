use crate::cli::*;

pub(crate) fn cmd_run(parsed: &Parsed, out: &Sink, err: &Sink) -> i32 {
    let Some(path) = parsed.positional.first().cloned() else {
        line(err, "用法：lyflow run <graph>");
        return EXIT_USAGE;
    };
    let (parallel, preview_points) =
        match parallel_of(parsed).and_then(|p| Ok((p, uint_opt(parsed, "preview-points", 0)?))) {
            Ok(v) => v,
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
    let inputs = match load_inputs(&core, parsed) {
        Ok(i) => i,
        Err(e) => return fail(err, &e, EXIT_USAGE),
    };
    let diagnostics = input_diagnostics(&core, &loaded, &inputs);
    match diagnostics {
        Ok(remaining) => {
            if has_errors(&remaining) {
                for d in &remaining {
                    json_line(out, d);
                }
                line(err, "校验失败，没有执行：");
                explain_diagnostics(err, &remaining);
                return EXIT_INVALID;
            }
        }
        Err(e) => return fail(err, &e, EXIT_FAILED),
    }
    let capture = match snapshot::Capture::prepare(parsed, &inputs.files, &core, &loaded) {
        Ok(c) => c,
        Err(e) => return fail(err, &e, EXIT_USAGE),
    };
    let events = match parsed.one("events").unwrap_or("all") {
        "all" => EventFilter::All,
        "errors" => EventFilter::Errors,
        "none" => EventFilter::None,
        other => {
            return fail(
                err,
                &format!("--events 只认 all|errors|none，收到 {other}"),
                EXIT_USAGE,
            );
        }
    };
    let targets: Vec<String> = parsed.many("to").to_vec();
    let progress = progress_line().then(|| Arc::new(Mutex::new(RunProgress::new(err))));
    let filtered = (events == EventFilter::Errors).then(|| Arc::clone(out));
    let hook = (progress.is_some() || filtered.is_some()).then(|| {
        let progress = progress.clone();
        Arc::new(move |e: &Value| {
            if let Some(p) = &progress
                && let Ok(mut p) = p.lock()
            {
                p.event(e);
            }
            if let Some(out) = &filtered
                && is_error_event(e)
            {
                json_line(out, e);
            }
        }) as EventHook
    });

    let result = execute_with_profiles(
        &core,
        RunRequest {
            graph_json: &loaded.json,
            base_dir: &loaded.base_dir,
            targets: &targets,
            force: &[],
            isolate: &[],
            parallel,
            preview_points,
            preview: parsed.has("preview"),
            no_cache: parsed.has("no-cache"),
            stream: (events == EventFilter::All).then(|| Arc::clone(out)),
            params_json: None,
            inputs: &inputs.clouds,
            group: None,
            on_event: hook,
        },
        &inputs.profiles,
    );
    if let Some(p) = &progress
        && let Ok(mut p) = p.lock()
    {
        p.line.clear();
    }
    let result = match result {
        Ok(r) => r,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    if let Some(capture) = capture {
        match capture.save(&core, &loaded, &result) {
            Ok(manifest) => json_line(
                out,
                &json!({"kind":"run_snapshot", "runId":result.run_id(), "snapshotId":manifest["snapshotId"]}),
            ),
            Err(e) => return fail(err, &e, EXIT_FAILED),
        }
    }
    // --outputs：图级命名输出（ADR-0017）。必须在 RunResult 还活着时取 ——
    // 它一 drop 就 lyflow_run_free，结果仓的索引跟着没了。
    if parsed.has("outputs") {
        match core.run_outputs(result.run_id()) {
            Ok(raw) => match core_ffi::parse_core_json::<Value>(&raw, "图输出") {
                Ok(v) => json_line(out, &v),
                Err(e) => return fail(err, &e, EXIT_FAILED),
            },
            Err(e) => return fail(err, &e.to_string(), EXIT_FAILED),
        }
    }
    // --summary：JSON Lines 末尾多一行（ADR-0022）。放在 --outputs 之后，
    // 「最后一行就是这一轮的结论」对读脚本最省事。
    if parsed.has("summary") {
        match result.summary() {
            Some(s) => {
                let mut wrapped = s.clone();
                if let Some(obj) = wrapped.as_object_mut() {
                    obj.insert("kind".to_string(), json!("run_summary"));
                }
                json_line(out, &wrapped);
            }
            None => {
                return fail(
                    err,
                    "core 的 run_finished 事件缺少 run summary",
                    EXIT_FAILED,
                );
            }
        }
    }
    line(
        err,
        &format!(
            "run {} in {:.0} ms{}",
            result.status,
            result.duration_ms(),
            result
                .summary()
                .and_then(|s| s["status"].as_str())
                .map(|s| format!("（summary {s}）"))
                .unwrap_or_default()
        ),
    );
    if result.status != "ok" {
        for l in result.failure_lines() {
            line(err, &l);
        }
    }
    result.exit_code()
}
