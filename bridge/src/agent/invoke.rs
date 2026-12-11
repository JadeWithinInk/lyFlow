//! 进程内跑一条 CLI 子命令：工具输入先写成命令行参数，经 CLI 自己的选项表解析，再调对应命令；
//! stdout 的 JSON Lines 逐行交给回调，stderr 收下来。选项的含义、校验和默认值只在 CLI 里有一份。

use std::io::Write;
use std::sync::{Arc, Mutex};

use serde_json::Value;

use super::Session;
use super::registry::Progress;
use crate::cli::{Parsed, Sink, parse_command, sink_of};

/// 按行切开写进来的字节，每满一行交给 `on_line`（不含换行符）。
struct Lines<F: FnMut(&str)> {
    pending: Vec<u8>,
    on_line: F,
}

impl<F: FnMut(&str)> Write for Lines<F> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.pending.extend_from_slice(buf);
        while let Some(end) = self.pending.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = self.pending.drain(..=end).collect();
            let text = String::from_utf8_lossy(&line);
            (self.on_line)(text.trim_end_matches(['\r', '\n']));
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

pub(crate) struct Invoked {
    pub code: i32,
    pub stderr: String,
}

/// `argv[0]` 是子命令名。`command` 拿到解析好的参数与 stdout / stderr 两个汇。
pub(crate) fn invoke(
    argv: &[String],
    on_line: impl FnMut(&str) + Send + 'static,
    command: impl FnOnce(&Parsed, &Sink, &Sink) -> i32,
) -> Result<Invoked, String> {
    let (name, args) = argv.split_first().ok_or("没有子命令")?;
    let parsed = parse_command(name, args)?;
    let stderr = Arc::new(Mutex::new(String::new()));
    let collected = Arc::clone(&stderr);
    let err = sink_of(Lines {
        pending: Vec::new(),
        on_line: move |l: &str| {
            let mut text = collected.lock().unwrap_or_else(|e| e.into_inner());
            text.push_str(l);
            text.push('\n');
        },
    });
    let out = sink_of(Lines {
        pending: Vec::new(),
        on_line,
    });
    let code = command(&parsed, &out, &err);
    let stderr = std::mem::take(&mut *stderr.lock().unwrap_or_else(|e| e.into_inner()));
    Ok(Invoked { code, stderr })
}

/// stdout 上的一行：JSON 对象，或别的（诊断数组、给人看的文字）。
pub(crate) enum Line {
    Object(Value),
    Other(String),
}

/// 对象行里 kind 为 `kind` 的那些。
pub(crate) fn of_kind(lines: &[Value], kind: &str) -> Vec<Value> {
    lines
        .iter()
        .filter(|l| l["kind"] == kind)
        .cloned()
        .collect()
}

/// CLI 输出里的 JSON 对象行。
pub(crate) fn objects(lines: &[Line]) -> impl Iterator<Item = &Value> {
    lines.iter().filter_map(|l| match l {
        Line::Object(v) => Some(v),
        Line::Other(_) => None,
    })
}

pub(crate) fn classify(text: &str) -> Option<Line> {
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    Some(match serde_json::from_str::<Value>(text) {
        Ok(v) if v.is_object() => Line::Object(v),
        _ => Line::Other(text.to_string()),
    })
}

/// 只要结果、不要逐行回调的命令：收下全部行。
pub(crate) fn invoke_collect(
    argv: &[String],
    command: impl FnOnce(&Parsed, &Sink, &Sink) -> i32,
) -> Result<(Invoked, Vec<Line>), String> {
    let lines = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&lines);
    let invoked = invoke(
        argv,
        move |l| {
            if let Some(line) = classify(l) {
                sink.lock().unwrap_or_else(|e| e.into_inner()).push(line);
            }
        },
        command,
    )?;
    let lines = std::mem::take(&mut *lines.lock().unwrap_or_else(|e| e.into_inner()));
    Ok((invoked, lines))
}

/// stdout 上的 JSON 数组行（校验没过时的诊断）摊平。
pub(crate) fn diagnostics(lines: &[Line]) -> Vec<Value> {
    lines
        .iter()
        .filter_map(|l| match l {
            Line::Other(text) => serde_json::from_str::<Vec<Value>>(text).ok(),
            Line::Object(_) => None,
        })
        .flatten()
        .collect()
}

/// 批量命令逐行的进度：第几行、哪个样本、什么状态。
pub(crate) fn row_progress(report: &Progress, n: u64, row: &Value) {
    let field = |key: &str| match &row[key] {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        v => v.to_string(),
    };
    let sample = Some(field("sample")).filter(|s| !s.is_empty());
    report(
        n,
        format!(
            "第 {n} 行：{} {}",
            sample.as_deref().unwrap_or("-"),
            field("status")
        ),
    );
}

/// stderr 最后一行非空的文字。
pub(crate) fn stderr_tail(stderr: &str) -> &str {
    stderr
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .unwrap_or_default()
}

/// `--param <名字>=<json>`：graphParams 的命令行写法。
pub(crate) fn graph_params_argv(
    argv: &mut Vec<String>,
    values: Option<&serde_json::Map<String, Value>>,
) {
    for (name, value) in values.into_iter().flatten() {
        argv.push("--param".into());
        argv.push(format!("{name}={value}"));
    }
}

/// 重复的选项：`--flag a --flag b`。
pub(crate) fn repeated(argv: &mut Vec<String>, flag: &str, values: Option<&Vec<String>>) {
    for v in values.into_iter().flatten() {
        argv.push(flag.into());
        argv.push(v.clone());
    }
}

/// `--flag value`，没给值就不写。
pub(crate) fn push_opt(argv: &mut Vec<String>, flag: &str, value: Option<String>) {
    if let Some(v) = value {
        argv.push(flag.to_string());
        argv.push(v);
    }
}

/// 工具参数里的路径按工作区解析成绝对路径再交给 CLI：CLI 的相对路径是从进程当前目录算的。
pub(crate) fn path_of(session: &Session, path: &str) -> Result<String, String> {
    Ok(session.resolve(path)?.to_string_lossy().into_owned())
}

pub(crate) fn resolved(session: &Session, path: Option<&str>) -> Result<Option<String>, String> {
    path.map(|p| path_of(session, p)).transpose()
}
