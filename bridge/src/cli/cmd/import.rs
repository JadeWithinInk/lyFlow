use crate::cli::*;

/// `lyflow import --kind <kind> <file> [-o out.json]`。导入器由算子包注册（ADR-0017）。
pub(crate) fn cmd_import(parsed: &Parsed, out: &Sink, err: &Sink) -> i32 {
    let Some(path) = parsed.positional.first().cloned() else {
        line(
            err,
            "用法：lyflow import --kind <kind> <file> [-o <out.lyflow.json>]",
        );
        return EXIT_USAGE;
    };
    let Some(kind) = parsed.one("kind") else {
        line(
            err,
            "缺 --kind。可用的 kind 见 `lyflow manifest` 的 importers 段",
        );
        return EXIT_USAGE;
    };
    // --fine 是「同一种格式的细粒度那一版」：导入器把它注册成 `<kind>:fine`（m8-plan L12）。
    let fine_kind;
    let kind = if parsed.has("fine") && !kind.ends_with(":fine") {
        fine_kind = format!("{kind}:fine");
        fine_kind.as_str()
    } else {
        kind
    };
    let core = match core() {
        Ok(c) => c,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    let file = PathBuf::from(&path);
    let text = match std::fs::read_to_string(&file) {
        Ok(t) => t,
        Err(e) => return fail(err, &format!("读取 {path} 失败: {e}"), EXIT_INVALID),
    };
    // baseDir 默认是被导入文件所在目录：导入器写出来的相对路径据它解析
    let base_dir = match parsed.one("base-dir") {
        Some(d) => d.to_string(),
        None => file
            .parent()
            .map(|d| d.to_string_lossy().into_owned())
            .unwrap_or_default(),
    };

    let graph_json = match core.import(kind, &text, &base_dir) {
        Ok(g) => g,
        Err(e) => {
            let diags = e.to_string();
            line(err, "导入失败：");
            if let Ok(items) = serde_json::from_str::<Vec<Value>>(&diags) {
                for d in &items {
                    json_line(out, d);
                }
                // 原因写在 stderr 上（--kind 写错、文件格式不对）：以前只在 stdout 的 JSON 行里
                explain_diagnostics(err, &items);
            } else {
                line(err, &diags);
            }
            return EXIT_INVALID;
        }
    };

    // 导入器产出的图必须自己就是合法的 GraphDoc：坏图不该落盘
    let doc: GraphDoc = match serde_json::from_str(&graph_json) {
        Ok(d) => d,
        Err(e) => {
            return fail(
                err,
                &format!("导入器产出的不是合法 GraphDoc: {e}"),
                EXIT_FAILED,
            );
        }
    };
    if let Err(e) = doc.validate_structure() {
        return fail(err, &e.to_string(), EXIT_FAILED);
    }

    let pretty = match serde_json::to_string_pretty(&doc) {
        Ok(t) => t,
        Err(e) => return fail(err, &e.to_string(), EXIT_FAILED),
    };
    match parsed.one("output") {
        Some(target) => {
            let dest = PathBuf::from(target);
            if let Some(dir) = dest.parent()
                && !dir.as_os_str().is_empty()
            {
                let _ = std::fs::create_dir_all(dir);
            }
            if let Err(e) = std::fs::write(&dest, pretty + "\n") {
                return fail(err, &format!("写 {target} 失败: {e}"), EXIT_FAILED);
            }
            line(
                err,
                &format!(
                    "{target}  ({} 节点, {} 连线)",
                    doc.nodes.len(),
                    doc.edges.len()
                ),
            );
        }
        None => line(out, &pretty),
    }
    EXIT_OK
}
