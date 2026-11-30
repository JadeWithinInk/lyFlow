use crate::cli::*;

pub(crate) fn cmd_migrate(parsed: &Parsed, out: &Sink, err: &Sink) -> i32 {
    let Some(path) = parsed.positional.first().cloned() else {
        line(
            err,
            "用法：lyflow migrate <graph> [--request <file.json>] [--write]",
        );
        return EXIT_USAGE;
    };
    // migrate --write 写回的是读进来的整份 doc：带着配方读，就会把配方的值烙成基础
    if !parsed.many("recipe").is_empty() {
        return fail(
            err,
            "migrate 不认 --recipe：迁移改的是图本身，与配方无关",
            EXIT_USAGE,
        );
    }
    let mut loaded = match load_graph(parsed, &path, err) {
        Ok(l) => l,
        Err(e) => return fail(err, &e, load_exit(&e)),
    };
    let request: Option<Option<String>> = if let Some(file) = parsed.one("request") {
        let text = match std::fs::read_to_string(file) {
            Ok(t) => t,
            Err(e) => return fail(err, &format!("读取 {file} 失败: {e}"), EXIT_USAGE),
        };
        match serde_json::from_str::<Value>(&text) {
            Ok(v) if v.is_object() => Some(Some(v.to_string())),
            _ => {
                return fail(
                    err,
                    &format!("--request {file} 必须是 JSON 对象"),
                    EXIT_USAGE,
                );
            }
        }
    } else if loaded.doc.contract_upgrade.is_some() {
        Some(None)
    } else {
        None
    };
    let core = match core_ffi::core() {
        Ok(c) => c,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    let graph_migrated = request.is_some();
    if let Some(request) = request {
        let migrated = match core.migrate(&loaded.json, request.as_deref()) {
            Ok(doc) => doc,
            Err(e) => {
                let diags = match &e {
                    lyflow_client::CoreError::Diagnostics(text) => {
                        serde_json::from_str::<Vec<Value>>(text).ok()
                    }
                    _ => None,
                };
                let Some(diags) = diags else {
                    return fail(err, &e.to_string(), EXIT_FAILED);
                };
                json_line(
                    out,
                    &json!({"diagnostics":diags,"migrations":[],"written":null}),
                );
                return fail(err, "图级迁移失败，未写入文件", EXIT_FAILED);
            }
        };
        let doc: GraphDoc = match serde_json::from_str(&migrated) {
            Ok(d) => d,
            Err(e) => {
                return fail(
                    err,
                    &format!("core 迁移后的图不是合法的 GraphDoc: {e}"),
                    EXIT_FAILED,
                );
            }
        };
        if let Err(e) = doc.validate_structure() {
            return fail(err, &e.to_string(), EXIT_FAILED);
        }
        loaded.json = match serde_json::to_string(&doc) {
            Ok(json) => json,
            Err(e) => return fail(err, &e.to_string(), EXIT_FAILED),
        };
        loaded.doc = doc;
    }
    let diags = match diagnostics_of(&core, &loaded) {
        Ok(d) => d,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    if diags.iter().any(|d| d["severity"] == "error") {
        json_line(
            out,
            &json!({"diagnostics":diags,"migrations":[],"written":null}),
        );
        return fail(err, "图迁移未通过原生校验，未写入文件", EXIT_FAILED);
    }
    let migrations: Vec<Value> = diags
        .into_iter()
        .filter(|d| d["kind"] == "migration")
        .collect();

    let mut written = Value::Null;
    if parsed.has("write") && (graph_migrated || !migrations.is_empty()) {
        // 与前端 applyMigrations 同一套语义：params 是完整对象而不是补丁（ADR-0008），
        // edits 里的连线改动一并写回（ADR-0025）
        for m in &migrations {
            if !loaded.doc.apply_migration(m) {
                return fail(err, "迁移动作与当前图不匹配，未写入文件", EXIT_FAILED);
            }
        }
        let mut text = match serde_json::to_string_pretty(&loaded.doc) {
            Ok(t) => t,
            Err(e) => return fail(err, &e.to_string(), EXIT_FAILED),
        };
        text.push('\n');
        if let Err(e) = patch::write_atomic(&loaded.path, &text) {
            return fail(
                err,
                &format!("写入 {} 失败: {e}", loaded.path.display()),
                EXIT_FAILED,
            );
        }
        written = json!(loaded.path.to_string_lossy());
    }

    json_line(
        out,
        &json!({ "migrations": migrations, "written": written, "graphMigrated": graph_migrated }),
    );
    if graph_migrated {
        line(err, "已执行图级迁移请求");
    }
    line(err, &format!("{} 个节点需要迁移", migrations.len()));
    for m in &migrations {
        for note in m["notes"].as_array().into_iter().flatten() {
            if let Some(note) = note.as_str() {
                line(
                    err,
                    &format!("  {}：{note}", m["nodeId"].as_str().unwrap_or("?")),
                );
            }
        }
    }
    EXIT_OK
}
