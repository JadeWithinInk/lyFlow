use crate::cli::*;

pub(crate) fn cmd_dump(parsed: &Parsed, out: &Sink, err: &Sink) -> i32 {
    if parsed.positional.len() < 3 {
        line(
            err,
            "用法：lyflow dump <graph> <nodeId>:<port> <out.pcd|out.lyim|out.lypr>",
        );
        return EXIT_USAGE;
    }
    let path = parsed.positional[0].clone();
    let Some((node_id, port)) = parsed.positional[1].split_once(':') else {
        line(err, "目标的写法是 nodeId:port");
        return EXIT_USAGE;
    };
    let target_file = parsed.positional[2].clone();
    // 写错的格式（--format asci）以前一路传到写盘那里，落进「其余一律 binary」悄悄写成二进制
    const FORMATS: &[&str] = &["binary", "ascii", "binary_compressed", "profile"];
    let format = parsed.one("format").unwrap_or("binary").to_string();
    if !FORMATS.contains(&format.as_str()) {
        return fail(
            err,
            &format!("--format 只认 {}，收到 {format}", FORMATS.join(" / ")),
            EXIT_USAGE,
        );
    }
    let core = match core_ffi::core() {
        Ok(c) => c,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    let loaded = match load_graph(parsed, &path, err) {
        Ok(l) => l,
        Err(e) => return fail(err, &e, load_exit(&e)),
    };
    let targets = vec![node_id.to_string()];
    let inputs = match load_inputs(&core, parsed) {
        Ok(inputs) => inputs,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    let result = match execute_with_profiles(
        &core,
        RunRequest {
            graph_json: &loaded.json,
            base_dir: &loaded.base_dir,
            targets: &targets,
            force: &[],
            isolate: &[],
            parallel: 0,
            preview_points: 0,
            preview: false,
            no_cache: parsed.has("no-cache"),
            stream: Some(Arc::clone(out)),
            params_json: None,
            inputs: &inputs.clouds,
            group: None,
            on_event: None,
        },
        &inputs.profiles,
    ) {
        Ok(r) => r,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    if result.status != "ok" {
        line(err, &format!("运行 {}，没有可写的结果", result.status));
        // 为什么没成（目标节点不存在、上游出错……）同 run 一样写在 stderr 上：原来只在 stdout 的 JSON 行里
        for l in result.failure_lines() {
            line(err, &l);
        }
        return result.exit_code();
    }
    // dump 的目标路径按当前工作目录解析，不跟着图文件走 —— 命令行里的路径就该是命令行的
    let run_id = result
        .events
        .first()
        .and_then(|e| e["runId"].as_str())
        .unwrap_or_default()
        .to_string();
    // 端口写错：说这个节点有哪些输出（以前只有 core 那句「结果仓里没有 g.nope」）
    if let Some(ports) = result.output_ports(node_id)
        && !ports.iter().any(|p| p == port)
    {
        let have = if ports.is_empty() {
            "没有输出".to_string()
        } else {
            format!("它的输出：{}", ports.join("、"))
        };
        return fail(
            err,
            &format!("节点 {node_id} 没有输出端口 {port}（{have}）"),
            EXIT_USAGE,
        );
    }
    let saved = if format == "profile" {
        core.output_profile(&run_id, node_id, port, 0, 0)
            .map_err(|e| e.to_string())
            .and_then(|view| crate::profile_wire::encode_profile(&view))
            .and_then(|bytes| std::fs::write(&target_file, bytes).map_err(|e| e.to_string()))
    } else {
        core.output_save(&run_id, node_id, port, &target_file, &format)
            .map_err(|e| e.to_string())
    };
    if let Err(e) = saved {
        return fail(err, &e, EXIT_FAILED);
    }
    let count = result.metric(node_id, port, "elementCount").unwrap_or(0.0);
    json_line(
        out,
        &json!({
            "kind": "dump_written",
            "nodeId": node_id,
            "port": port,
            "path": target_file,
            "elementCount": count,
        }),
    );
    line(err, &format!("写出 {count} 个元素 -> {target_file}"));
    EXIT_OK
}
