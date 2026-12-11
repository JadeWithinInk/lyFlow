use std::io::Read;

use crate::cli::*;

/// `lyflow render`：stdin 读一个渲染请求（docs/http-transport.md「SceneSpec 渲染」），stdout 写 SVG 文本。
pub(crate) fn cmd_render(parsed: &Parsed, out: &Sink, err: &Sink) -> i32 {
    if let Some(extra) = parsed.positional.first() {
        return fail(
            err,
            &format!("lyflow render 不收位置参数，收到 {extra}"),
            EXIT_USAGE,
        );
    }
    let mut text = String::new();
    if let Err(e) = std::io::stdin().read_to_string(&mut text) {
        return fail(err, &format!("读取 stdin 失败：{e}"), EXIT_USAGE);
    }
    match serde_json::from_str::<crate::scene::RenderRequest>(&text)
        .map_err(|e| format!("不是合法的渲染请求：{e}"))
        .and_then(|request| request.svg())
    {
        Ok(svg) => {
            line(out, &svg);
            EXIT_OK
        }
        Err(e) => fail(err, &e, EXIT_USAGE),
    }
}
