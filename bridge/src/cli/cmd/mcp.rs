use crate::agent;
use crate::cli::*;

/// `lyflow mcp [--root <工作区>]`：stdio 上的 MCP 服务，客户端断开就退出。stdout 只写协议消息，其余写 stderr。
pub(crate) fn cmd_mcp(parsed: &Parsed, err: &Sink) -> i32 {
    if let Some(extra) = parsed.positional.first() {
        return fail(
            err,
            &format!("lyflow mcp 不收位置参数，收到 {extra}"),
            EXIT_USAGE,
        );
    }
    let root = match parsed
        .one("root")
        .map_or_else(std::env::current_dir, std::path::absolute)
    {
        Ok(r) => r,
        Err(e) => return fail(err, &format!("工作区根不可用：{e}"), EXIT_USAGE),
    };
    if !root.is_dir() {
        return fail(
            err,
            &format!("--root 不是目录：{}", root.display()),
            EXIT_USAGE,
        );
    }
    let quota = match snapshot::CaptureOptions::max_total_bytes_of(parsed) {
        Ok(q) => q,
        Err(e) => return fail(err, &e, EXIT_USAGE),
    };
    let core = match core_ffi::core() {
        Ok(c) => c,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    if let Err(e) = crate::disk_cache::enable(parsed, &core, err) {
        return fail(err, &e, EXIT_USAGE);
    }
    let session = agent::Session::new(root, agent::work_dir_from_env(), quota);
    line(
        err,
        &format!(
            "lyflow mcp：工作区 {}，工作目录 {}",
            session.root().display(),
            session.work_dir().display()
        ),
    );
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(r) => r,
        Err(e) => return fail(err, &format!("起 tokio 运行时失败：{e}"), EXIT_FAILED),
    };
    let served = runtime.block_on(agent::serve_stdio(session));
    // 读 stdin 的阻塞线程可能还停在一次读上，不等它
    runtime.shutdown_background();
    match served {
        Ok(()) => EXIT_OK,
        Err(e) => fail(err, &e, EXIT_FAILED),
    }
}
