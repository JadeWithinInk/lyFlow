use crate::cli::*;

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
    let result = (|| -> Result<Value, String> {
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
            let status = crate::python_settings::status()?;
            return Ok(
                json!({"supported": true, "editable": true, "config": config, "status": status}),
            );
        }
        let status = crate::python_settings::apply(&config)?;
        let manifest: Value =
            serde_json::from_str(&core.manifest_json().map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
        Ok(json!({"status": status, "manifest": manifest}))
    })();
    match result {
        Ok(value) => {
            json_line(out, &value);
            EXIT_OK
        }
        Err(error) => {
            line(err, &error);
            EXIT_FAILED
        }
    }
}
