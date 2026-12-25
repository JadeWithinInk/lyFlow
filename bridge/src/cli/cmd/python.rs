use crate::cli::*;

pub(crate) fn report_python_problems(status: &Value, err: &Sink) {
    for problem in status["problems"].as_array().into_iter().flatten() {
        line(err, &format!("Python 节点: {problem}"));
    }
}

pub(crate) fn cmd_python(parsed: &Parsed, out: &Sink, err: &Sink) -> i32 {
    let action = parsed
        .positional
        .first()
        .map(String::as_str)
        .unwrap_or("settings");
    if parsed.positional.len() > 1 || !matches!(action, "settings" | "configure" | "refresh") {
        line(
            err,
            "用法: lyflow python settings|refresh，或 python configure --config <json>",
        );
        return EXIT_USAGE;
    }
    let result = (|| -> Result<(Value, i32), String> {
        let core = core_ffi::core()?;
        let config = if action == "configure" {
            let file = parsed
                .one("config")
                .ok_or("configure 需要 --config <json>")?;
            if !Path::new(file).is_file() {
                return Err(format!("Python 配置文件不存在: {file}"));
            }
            crate::python_settings::write(crate::python_settings::read_from(Path::new(file))?)?
        } else {
            crate::python_settings::read()?
        };
        if action == "settings" {
            let mut status = crate::python_settings::status()?;
            // 每条命令是一个新进程，查询又不启动 worker：引擎此时的空状态不代表没有配置过
            if !config.executable.is_empty() {
                status["configured"] = json!(true);
                status["executable"] = json!(config.executable);
                status["packagePaths"] = json!(config.package_paths);
                status["timeoutMs"] = json!(config.timeout_ms);
                status["problems"] = json!([{
                    "path": "",
                    "message": "已配置解释器，但查询设置时没有启动 Python，环境是否就绪未知；请刷新节点包（lyflow python refresh）检查",
                }]);
            }
            return Ok((
                json!({"supported": true, "editable": true, "config": config, "status": status}),
                EXIT_OK,
            ));
        }
        let status = crate::python_settings::apply(&config)?;
        report_python_problems(&status, err);
        let code = if config.executable.is_empty() || status["ready"] == true {
            EXIT_OK
        } else {
            EXIT_FAILED
        };
        let manifest: Value =
            serde_json::from_str(&core.manifest_json().map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
        Ok((json!({"status": status, "manifest": manifest}), code))
    })();
    match result {
        Ok((value, code)) => {
            json_line(out, &value);
            code
        }
        Err(error) => {
            line(err, &error);
            EXIT_FAILED
        }
    }
}
