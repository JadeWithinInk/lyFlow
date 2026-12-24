use super::*;

/// 终端里的一行进度：「[k/总数] 样本 · 状态 · 耗时 · 还要约 …」，同一行原地刷新（`\r` 加补空格，
/// 不靠 ANSI 转义 —— 老的 Windows 控制台不认），收场时清掉。开不开看 `cli::progress_line()`：
/// 关着的时候一个字都不写。
pub(crate) struct Progress {
    err: Sink,
    on: bool,
    total: usize,
    done: usize,
    started: std::time::Instant,
    /// 上一次写出去的显示宽度：下一次比它短时补空格盖掉
    width: usize,
    /// 终端有多宽：写满一整行会折行（光标到了下一行，\r 回不去），所以最多写到 cols - 1 列
    cols: Option<usize>,
}

impl Progress {
    pub(crate) fn new(err: &Sink, total: usize) -> Self {
        let on = crate::cli::progress_line();
        Self::with(
            err,
            total,
            on,
            if on { crate::cli::stderr_width() } else { None },
        )
    }

    pub(super) fn with(err: &Sink, total: usize, on: bool, cols: Option<usize>) -> Self {
        Self {
            err: Arc::clone(err),
            on,
            total,
            done: 0,
            started: std::time::Instant::now(),
            width: 0,
            cols,
        }
    }

    /// 又交出了一行。
    pub(crate) fn row(&mut self, what: &str) {
        if !self.on {
            return;
        }
        self.done += 1;
        let left = self.total.saturating_sub(self.done);
        let eta = if left > 0 {
            let per = self.started.elapsed().as_secs_f64() / self.done as f64;
            format!(" · 还要约 {}", human_seconds(per * left as f64))
        } else {
            String::new()
        };
        self.show(&format!("[{}/{}] {what}{eta}", self.done, self.total));
    }

    /// 原地换成这一行（按终端宽度截断、比上一行短就补空格盖掉）。不计数 —— `lyflow run` 自己数节点。
    pub(crate) fn show(&mut self, text: &str) {
        if !self.on {
            return;
        }
        let text = match self.cols {
            Some(cols) => truncate_to_width(text, cols.saturating_sub(1)),
            None => text.to_string(),
        };
        let width = display_width(&text);
        let pad = " ".repeat(self.width.saturating_sub(width));
        self.write(&format!("\r{text}{pad}"));
        self.width = width;
    }

    /// 清掉进度行，光标回到行首 —— 之后的 stderr 照常一行行写。
    pub(crate) fn clear(&mut self) {
        if self.on && self.width > 0 {
            self.write(&format!("\r{}\r", " ".repeat(self.width)));
            self.width = 0;
        }
    }

    fn write(&self, text: &str) {
        if let Ok(mut w) = self.err.lock() {
            let _ = w.write_all(text.as_bytes());
            let _ = w.flush();
        }
    }
}

/// 进度行里的「样本 · 参数组 · 状态 · 耗时」。参数组只有一个时不写。
pub(crate) fn progress_text(row: &Row, sample: Option<&str>, many_sets: bool) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(id) = sample {
        parts.push(truncate_to_width(id, 32));
    }
    if many_sets {
        parts.push(format!("参数组 {}", row.param_set));
    }
    parts.push(row.status.clone());
    parts.push(format!("{:.0} ms", row.duration_ms));
    parts.join(" · ")
}

/// 截到 max 列以内，截掉了就以「…」结尾。
fn truncate_to_width(s: &str, max: usize) -> String {
    if display_width(s) <= max {
        return s.to_string();
    }
    const ELLIPSIS: char = '…';
    let room = max.saturating_sub(char_width(ELLIPSIS));
    let mut out = String::new();
    let mut used = 0;
    for c in s.chars() {
        let w = char_width(c);
        if used + w > room {
            break;
        }
        out.push(c);
        used += w;
    }
    out.push(ELLIPSIS);
    out
}

/// 终端里的显示宽度。U+1100 以上一律按两格算：中日韩字符确实占两格，「…」这类在中文控制台里
/// 也常画成两格 —— 宁可多算（多补几个空格、早一点截断），少算就会折行或留下残字。
pub(super) fn display_width(s: &str) -> usize {
    s.chars().map(char_width).sum()
}

fn char_width(c: char) -> usize {
    if (c as u32) >= 0x1100 { 2 } else { 1 }
}

pub(super) fn human_seconds(s: f64) -> String {
    let s = s.round().max(0.0) as u64;
    match s {
        0..=59 => format!("{s} 秒"),
        60..=3599 => format!("{} 分 {} 秒", s / 60, s % 60),
        _ => format!("{} 小时 {} 分", s / 3600, s % 3600 / 60),
    }
}

/// 没成的那几次归成一行给 stderr：「没成的 10 次：failed 8（io × 5、bad_param × 3）、validation_failed 2（unknown_op × 2）」。
/// 逐行的错误在 stdout 的行里，而 stdout 常被重定向进文件 —— 终端上原来只有「N 次 ok」，看不出其余的为什么没成。
/// 一行有几个错误代码就各数一次；全都 ok 时是 None。
pub(crate) fn failure_digest(rows: &[Row]) -> Option<String> {
    let bad: Vec<&Row> = rows.iter().filter(|r| r.status != "ok").collect();
    if bad.is_empty() {
        return None;
    }
    let mut by_status: BTreeMap<&str, (usize, BTreeMap<&str, usize>)> = BTreeMap::new();
    for r in &bad {
        let (n, codes) = by_status.entry(r.status.as_str()).or_default();
        *n += 1;
        for code in r.error_codes() {
            *codes.entry(code).or_default() += 1;
        }
    }
    let parts: Vec<String> = by_status
        .iter()
        .map(|(status, (n, codes))| {
            if codes.is_empty() {
                return format!("{status} {n}");
            }
            let mut list: Vec<(&str, usize)> = codes.iter().map(|(c, k)| (*c, *k)).collect();
            list.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(b.0)));
            let codes: Vec<String> = list.iter().map(|(c, k)| format!("{c} × {k}")).collect();
            format!("{status} {n}（{}）", codes.join("、"))
        })
        .collect();
    Some(format!("没成的 {} 次：{}", bad.len(), parts.join("、")))
}

/// 没存下快照的那几次归成一行给 stderr，带上第一次的原因；都存下了（或没要快照）时是 None。
pub(crate) fn snapshot_digest(rows: &[Row]) -> Option<String> {
    let reasons: Vec<&str> = rows.iter().filter_map(Row::snapshot_error).collect();
    let first = reasons.first()?;
    Some(format!("{} 次运行没有存下快照：{first}", reasons.len()))
}

fn csv_cell(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn csv_escape(s: &str) -> String {
    if s.contains(',') || s.contains('"') || s.contains('\n') {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s.to_string()
    }
}

pub(crate) fn csv_text(
    metrics: &[MetricPath],
    param_sets: &[ParamSet],
    samples: &[Sample],
    grouping: &Grouping,
    rows: &[Row],
) -> String {
    let mut keys: Vec<String> = Vec::new();
    for ps in param_sets {
        for k in ps.display.keys() {
            if !keys.iter().any(|x| x == k) {
                keys.push(k.clone());
            }
        }
    }
    keys.sort();
    let mut header: Vec<String> = vec!["paramSet".to_string()];
    header.extend(keys.iter().cloned());
    header.push("sample".to_string());
    header.push("holdout".to_string());
    header.push("status".to_string());
    header.extend(metrics.iter().map(|m| m.raw.clone()));
    let mut text = header
        .iter()
        .map(|h| csv_escape(h))
        .collect::<Vec<_>>()
        .join(",");
    text.push('\n');
    for row in rows {
        let ps = &param_sets[row.param_set];
        let sample = &samples[row.sample];
        let mut cells: Vec<String> = vec![row.param_set.to_string()];
        for k in &keys {
            cells.push(csv_cell(ps.display.get(k).unwrap_or(&Value::Null)));
        }
        cells.push(sample.id.clone());
        cells.push(grouping.is_holdout(sample).to_string());
        cells.push(row.status.clone());
        for v in &row.metrics {
            cells.push(v.map(|x| x.to_string()).unwrap_or_default());
        }
        text.push_str(
            &cells
                .iter()
                .map(|c| csv_escape(c))
                .collect::<Vec<_>>()
                .join(","),
        );
        text.push('\n');
    }
    text
}
