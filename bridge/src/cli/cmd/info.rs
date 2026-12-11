use crate::cli::*;

/// 进程内 core 的身份：版本、构建指纹、源码修订、DLL 路径与 manifest 概况。`lyflow info` 与 MCP 的
/// get_environment 都给这一份。
pub(crate) fn core_info(core: &Arc<Core>) -> Result<Value, String> {
    let manifest = core.manifest_json().map_err(|e| e.to_string())?;
    let m: Value = core_ffi::parse_core_json(&manifest, " manifest ").unwrap_or(Value::Null);
    Ok(
        json!({ "version": core.version(), "abiVersion": core.abi_version(),
        "sourceRevision": core.source_revision(),
        "buildIdentity": crate::disk_cache::build_identity(core).ok(),
        "corePath": core_ffi::dll_file(), "operatorCount": core_ffi::operator_count(&m),
        "generatedBy": m["generatedBy"], "libraryDirs": library_dirs() }),
    )
}

pub(crate) fn cmd_info(out: &Sink, err: &Sink) -> i32 {
    match core_ffi::core().and_then(|c| core_info(&c)) {
        Ok(mut info) => {
            info["kind"] = json!("core_info");
            json_line(out, &info);
            EXIT_OK
        }
        Err(e) => {
            line(err, &e);
            EXIT_FAILED
        }
    }
}
