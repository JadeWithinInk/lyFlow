use crate::cli::*;

pub(crate) fn cmd_plan(parsed: &Parsed, out: &Sink, err: &Sink) -> i32 {
    let Some(path) = parsed.positional.first().cloned() else {
        line(err, "用法：lyflow plan <graph>");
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
    let targets: Vec<String> = parsed.many("to").to_vec();
    let inputs = match load_inputs(&core, parsed) {
        Ok(inputs) => inputs,
        Err(e) => return fail(err, &e, EXIT_USAGE),
    };
    let raw = match inputs.plan(&core, &loaded, &targets) {
        Ok(r) => r,
        Err(e) => return fail(err, &e.to_string(), EXIT_FAILED),
    };
    let items: Vec<Value> = match core_ffi::parse_core_json(&raw, "计划") {
        Ok(v) => v,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    json_line(out, &Value::Array(items.clone()));
    // 校验没过时 core 返回的是诊断数组，靠有没有 cacheKey 区分（ADR-0007）
    if items.iter().any(|n| !n["cacheKey"].is_string()) {
        // 为什么不合法同 validate 一样写在 stderr 上：以前只有这一句，--to 写错了节点都看不出来
        line(err, "图当前不合法，编译不出计划：");
        explain_diagnostics(err, &items);
        return EXIT_INVALID;
    }
    let recompute = items.iter().filter(|n| n["cached"] != true).count();
    line(
        err,
        &format!("{} 个节点，其中 {recompute} 个要重算", items.len()),
    );
    EXIT_OK
}
