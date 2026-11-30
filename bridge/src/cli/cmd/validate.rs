use crate::cli::*;

// ---------------------------------------------------------------- 各子命令

pub(crate) fn diagnostics_of(core: &Arc<Core>, loaded: &Loaded) -> Result<Vec<Value>, String> {
    let raw = core
        .validate(&loaded.json, &loaded.base_dir)
        .map_err(|e| e.to_string())?;
    core_ffi::parse_core_json(&raw, "诊断")
}

pub(crate) fn input_diagnostics(
    core: &Arc<Core>,
    loaded: &Loaded,
    inputs: &LoadedInputs,
) -> Result<Vec<Value>, String> {
    if inputs.is_empty() {
        return diagnostics_of(core, loaded);
    }
    inputs.plan(core, loaded, &[]).and_then(|text| {
        serde_json::from_str::<Vec<Value>>(&text)
            .map(|items| {
                items
                    .into_iter()
                    .filter(|item| item["severity"].is_string())
                    .collect()
            })
            .map_err(|e| e.to_string())
    })
}

pub(crate) fn has_errors(diags: &[Value]) -> bool {
    diags.iter().any(|d| d["severity"] == "error")
}

/// 一条诊断或错误在 stderr 上的样子：「  节点.参数：消息（代码）」。没有节点的（图参数、编译期）只写消息。
pub(crate) fn explain_line(node: Option<&str>, item: &Value) -> String {
    let mut at = node.unwrap_or_default().to_string();
    if let Some(p) = item["paramPath"].as_str() {
        at = if at.is_empty() {
            p.to_string()
        } else {
            format!("{at}.{p}")
        };
    } else if let Some(port) = item["portName"].as_str() {
        at = if at.is_empty() {
            port.to_string()
        } else {
            format!("{at}:{port}")
        };
    }
    let message = item["message"].as_str().unwrap_or_default();
    let code = item["code"]
        .as_str()
        .map(|c| format!("（{c}）"))
        .unwrap_or_default();
    if at.is_empty() {
        format!("  {message}{code}")
    } else {
        format!("  {at}：{message}{code}")
    }
}

/// 最多列这么多条，再多的说一句还有几条 —— 几百条诊断刷满屏幕谁也看不完。
pub(crate) const MAX_EXPLAINED: usize = 10;

/// 校验没过时把每条 error 写到 stderr：诊断本身在 stdout 的 JSON 行里，而 stdout 常被重定向进文件，
/// 终端上原来只有一句「校验失败」，看不出错在哪。
pub(crate) fn explain_diagnostics(err: &Sink, diags: &[Value]) {
    let errors: Vec<&Value> = diags.iter().filter(|d| d["severity"] == "error").collect();
    for d in errors.iter().take(MAX_EXPLAINED) {
        line(err, &explain_line(d["nodeId"].as_str(), d));
    }
    if errors.len() > MAX_EXPLAINED {
        line(err, &format!("  …还有 {} 条", errors.len() - MAX_EXPLAINED));
    }
}

pub(crate) fn cmd_validate(parsed: &Parsed, out: &Sink, err: &Sink) -> i32 {
    let Some(path) = parsed.positional.first().cloned() else {
        line(err, "用法：lyflow validate <graph>");
        return EXIT_USAGE;
    };
    let core = match core_ffi::core() {
        Ok(c) => c,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    let loaded = match load_graph(parsed, &path, err) {
        Ok(l) => l,
        Err(e) => return fail(err, &e, load_exit(&e)),
    };
    let inputs = match load_inputs(&core, parsed) {
        Ok(inputs) => inputs,
        Err(e) => return fail(err, &e, EXIT_USAGE),
    };
    let diags = match input_diagnostics(&core, &loaded, &inputs) {
        Ok(d) => d,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    json_line(out, &Value::Array(diags.clone()));
    if has_errors(&diags) {
        // 以前数的是全部诊断（警告也算进「错误」里）
        let errors = diags.iter().filter(|d| d["severity"] == "error").count();
        line(err, &format!("{errors} 条错误："));
        explain_diagnostics(err, &diags);
        return EXIT_INVALID;
    }
    line(err, "校验通过");
    EXIT_OK
}
