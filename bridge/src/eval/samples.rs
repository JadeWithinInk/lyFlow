use super::*;

#[derive(Clone, Debug)]
pub(crate) struct Sample {
    pub id: String,
    pub set: Vec<(String, Value)>,
    pub tags: BTreeMap<String, String>,
    pub graph_params: Map<String, Value>,
    pub truth: Option<Value>,
}

impl Sample {
    pub(crate) fn whole_graph() -> Self {
        Sample {
            id: "-".to_string(),
            set: Vec::new(),
            tags: BTreeMap::new(),
            graph_params: Map::new(),
            truth: None,
        }
    }

    pub(super) fn tags_json(&self) -> Value {
        let mut m = Map::new();
        for (k, v) in &self.tags {
            m.insert(k.clone(), Value::String(v.clone()));
        }
        Value::Object(m)
    }
}

fn tag_to_string(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

pub(crate) fn parse_samples(text: &str, origin: &str) -> Result<Vec<Sample>, String> {
    let mut out = Vec::new();
    let mut ids = BTreeSet::new();
    for (i, raw) in text.lines().enumerate() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let at = format!("{origin} 第 {} 行", i + 1);
        let value: Value =
            serde_json::from_str(trimmed).map_err(|e| format!("{at} 不是合法 JSON: {e}"))?;
        let Some(obj) = value.as_object() else {
            return Err(format!("{at} 不是 JSON 对象"));
        };
        if obj.contains_key("scene") {
            return Err(format!(
                "{at} 带 scene 字段：本版本不支持 scene 注入，样本只能用 set 覆盖参数（m5-plan §8.1）"
            ));
        }
        let Some(id) = obj.get("id").and_then(Value::as_str) else {
            return Err(format!("{at} 缺 id（字符串）"));
        };
        if id.is_empty() || !ids.insert(id.to_string()) {
            return Err(format!("{at} id 为空或重复: {id}"));
        }
        let mut set = Vec::new();
        match obj.get("set") {
            None | Some(Value::Null) => {}
            Some(Value::Object(m)) => {
                for (k, v) in m {
                    if !k.contains('.') {
                        return Err(format!("{at} 的 set 键 {k} 不是 <节点>.<参数>"));
                    }
                    set.push((k.clone(), v.clone()));
                }
            }
            Some(_) => return Err(format!("{at} 的 set 不是对象")),
        }
        let mut tags = BTreeMap::new();
        match obj.get("tags") {
            None | Some(Value::Null) => {}
            Some(Value::Object(m)) => {
                for (k, v) in m {
                    let Some(s) = tag_to_string(v) else {
                        return Err(format!("{at} 的 tag {k} 不是字符串/数字/布尔"));
                    };
                    tags.insert(k.clone(), s);
                }
            }
            Some(_) => return Err(format!("{at} 的 tags 不是对象")),
        }
        let graph_params = match obj.get("graphParams") {
            None => Map::new(),
            Some(v) => v
                .as_object()
                .cloned()
                .ok_or_else(|| format!("{at} graphParams 需要对象"))?,
        };
        let truth = obj.get("truth").cloned();
        if let Some(t) = &truth {
            quality::validate(t).map_err(|e| format!("{at} {e}"))?;
        }
        out.push(Sample {
            id: id.to_string(),
            set,
            tags,
            graph_params,
            truth,
        });
    }
    if out.is_empty() {
        return Err(format!("{origin} 里一个样本都没有"));
    }
    Ok(out)
}

pub(crate) fn load_samples(path: &str) -> Result<Vec<Sample>, String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("读取 {path} 失败: {e}"))?;
    parse_samples(&text, path)
}

/// 文件名通配。**大小写不敏感**：`*Master*.pcd` 要能配上 `..._master_0.pcd`，
/// 采集端在不同版本里两种写法都出现过，而那不是用户能控制的。
pub(crate) fn wildcard_match(pattern: &str, name: &str) -> bool {
    glob_match(pattern, name, /*case_sensitive=*/ false)
}

/// 节点 id 通配。**大小写敏感**（m6-plan §10 第 6 条）：节点 id 是图里写死的标识符，
/// `N_FB_*` 与 `n_fb_*` 是两个不同的选择，让它们互相匹配只会让
/// `--remove-node` 悄悄多删一批。文件名那份刻意保持不敏感，两者分开。
pub(crate) fn wildcard_match_cs(pattern: &str, name: &str) -> bool {
    glob_match(pattern, name, /*case_sensitive=*/ true)
}

fn glob_match(pattern: &str, name: &str, case_sensitive: bool) -> bool {
    let fold = |s: &str| -> Vec<char> {
        if case_sensitive {
            s.chars().collect()
        } else {
            s.chars().flat_map(char::to_lowercase).collect()
        }
    };
    let p: Vec<char> = fold(pattern);
    let n: Vec<char> = fold(name);
    let (mut pi, mut ni) = (0usize, 0usize);
    let (mut star, mut mark) = (usize::MAX, 0usize);
    while ni < n.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == n[ni]) {
            pi += 1;
            ni += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = pi;
            mark = ni;
            pi += 1;
        } else if star != usize::MAX {
            pi = star + 1;
            mark += 1;
            ni = mark;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

fn absolute(path: &Path) -> PathBuf {
    if path.is_absolute() {
        return path.to_path_buf();
    }
    match std::env::current_dir() {
        Ok(cwd) => cwd.join(path),
        Err(_) => path.to_path_buf(),
    }
}

fn walk_glob(base: &Path, segments: &[String], out: &mut Vec<PathBuf>) {
    if segments.is_empty() {
        if base.is_file() {
            out.push(base.to_path_buf());
        }
        return;
    }
    let seg = &segments[0];
    let rest = &segments[1..];
    if seg == "**" {
        walk_glob(base, rest, out);
        let Ok(entries) = std::fs::read_dir(base) else {
            return;
        };
        let mut dirs: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_dir())
            .collect();
        dirs.sort();
        for d in dirs {
            walk_glob(&d, segments, out);
        }
        return;
    }
    if !seg.contains('*') && !seg.contains('?') {
        walk_glob(&base.join(seg), rest, out);
        return;
    }
    let Ok(entries) = std::fs::read_dir(base) else {
        return;
    };
    let mut hits: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .map(|n| wildcard_match(seg, n))
                .unwrap_or(false)
        })
        .collect();
    hits.sort();
    for h in hits {
        walk_glob(&h, rest, out);
    }
}

pub(crate) fn glob_files(pattern: &str) -> Result<Vec<PathBuf>, String> {
    let normalized = pattern.replace('\\', "/");
    if normalized.is_empty() {
        return Err("--samples-glob 是空的".to_string());
    }
    let parts: Vec<String> = normalized.split('/').map(str::to_string).collect();
    let mut base = PathBuf::new();
    let mut i = 0usize;
    let absolute_pattern = normalized.starts_with('/')
        || parts
            .first()
            .map(|s| s.len() == 2 && s.ends_with(':'))
            .unwrap_or(false);
    while i < parts.len() {
        let seg = &parts[i];
        if seg.contains('*') || seg.contains('?') {
            break;
        }
        if seg.is_empty() {
            base.push("/");
        } else if i == 0 && seg.len() == 2 && seg.ends_with(':') {
            base.push(format!("{seg}/"));
        } else {
            base.push(seg);
        }
        i += 1;
    }
    if i == parts.len() {
        let file = absolute(&base);
        if !file.is_file() {
            return Err(format!("--samples-glob 没匹配到文件: {pattern}"));
        }
        return Ok(vec![file]);
    }
    if !absolute_pattern {
        base = absolute(&base);
    }
    if base.as_os_str().is_empty() {
        base = absolute(Path::new("."));
    }
    let mut out = Vec::new();
    walk_glob(&base, &parts[i..], &mut out);
    out.sort();
    if out.is_empty() {
        return Err(format!("--samples-glob 没匹配到文件: {pattern}"));
    }
    Ok(out)
}

pub(crate) fn samples_from_files(files: &[PathBuf], bind: &str) -> Vec<Sample> {
    let stem = |p: &Path| {
        p.file_stem()
            .and_then(|s| s.to_str())
            .map(str::to_string)
            .unwrap_or_else(|| p.to_string_lossy().into_owned())
    };
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for f in files {
        *counts.entry(stem(f)).or_default() += 1;
    }
    let mut used: BTreeSet<String> = BTreeSet::new();
    let mut out = Vec::new();
    for f in files {
        let short = stem(f);
        let mut id = if counts.get(&short).copied().unwrap_or(0) > 1 {
            let parent = f
                .parent()
                .and_then(|p| p.file_name())
                .and_then(|n| n.to_str())
                .unwrap_or("");
            if parent.is_empty() {
                short.clone()
            } else {
                format!("{parent}/{short}")
            }
        } else {
            short.clone()
        };
        let mut n = 2;
        while used.contains(&id) {
            id = format!("{short}#{n}");
            n += 1;
        }
        used.insert(id.clone());
        out.push(Sample {
            id,
            set: vec![(
                bind.to_string(),
                Value::String(absolute(f).to_string_lossy().replace('\\', "/")),
            )],
            tags: BTreeMap::new(),
            graph_params: Map::new(),
            truth: None,
        });
    }
    out
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum SortBy {
    Name,
    Mtime,
}

#[derive(Clone, Debug)]
pub(crate) struct DirSpec {
    pub root: PathBuf,
    pub subdir: Option<String>,
    pub binds: Vec<String>,
    pub patterns: Vec<String>,
    pub sort_by: SortBy,
    pub split_half: Option<String>,
}

pub(crate) fn parse_dir_timestamp(name: &str) -> Option<[u32; 6]> {
    const WIDTHS: [usize; 6] = [2, 2, 4, 2, 2, 2];
    const TOTAL: usize = 2 + 1 + 2 + 1 + 4 + 1 + 2 + 1 + 2 + 1 + 2;
    let b = name.as_bytes();
    if b.len() < TOTAL {
        return None;
    }
    for start in 0..=(b.len() - TOTAL) {
        if start > 0 && b[start - 1].is_ascii_digit() {
            continue;
        }
        let end = start + TOTAL;
        if end < b.len() && b[end].is_ascii_digit() {
            continue;
        }
        let mut pos = start;
        let mut vals = [0u32; 6];
        let mut ok = true;
        for (i, w) in WIDTHS.iter().enumerate() {
            if i > 0 {
                if b[pos] != b'-' {
                    ok = false;
                    break;
                }
                pos += 1;
            }
            let mut v = 0u32;
            for k in 0..*w {
                let c = b[pos + k];
                if !c.is_ascii_digit() {
                    ok = false;
                    break;
                }
                v = v * 10 + u32::from(c - b'0');
            }
            if !ok {
                break;
            }
            vals[i] = v;
            pos += w;
        }
        if ok {
            return Some([vals[2], vals[1], vals[0], vals[3], vals[4], vals[5]]);
        }
    }
    None
}

fn dir_mtime(path: &Path) -> u128 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

fn pick_one(dir: &Path, pattern: &str, frame: &str) -> Result<PathBuf, String> {
    let entries = std::fs::read_dir(dir)
        .map_err(|e| format!("帧 {frame}：读不了目录 {} ({e})", dir.display()))?;
    let mut hits: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_file())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .map(|n| wildcard_match(pattern, n))
                .unwrap_or(false)
        })
        .collect();
    hits.sort();
    match hits.len() {
        1 => Ok(hits.remove(0)),
        0 => Err(format!(
            "帧 {frame}：--pattern {pattern} 在 {} 下没匹配到文件",
            dir.display()
        )),
        n => {
            let names: Vec<String> = hits
                .iter()
                .filter_map(|p| p.file_name().and_then(|s| s.to_str()))
                .map(str::to_string)
                .collect();
            Err(format!(
                "帧 {frame}：--pattern {pattern} 在 {} 下匹配到 {n} 个文件（{}），要正好一个",
                dir.display(),
                names.join(", ")
            ))
        }
    }
}

pub(crate) fn samples_from_dir(spec: &DirSpec) -> Result<(Vec<Sample>, Option<String>), String> {
    let root = absolute(&spec.root);
    if !root.is_dir() {
        return Err(format!("--samples-dir 不是一个目录: {}", root.display()));
    }
    let entries = std::fs::read_dir(&root)
        .map_err(|e| format!("读不了 --samples-dir {} ({e})", root.display()))?;
    let mut frames: Vec<(String, PathBuf)> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .filter_map(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .map(|n| (n.to_string(), p.clone()))
        })
        .collect();
    if frames.is_empty() {
        return Err(format!(
            "--samples-dir {} 下一个子目录都没有（每个直接子目录是一帧）",
            root.display()
        ));
    }

    let mut note = None;
    match spec.sort_by {
        SortBy::Mtime => {
            let mut keyed: Vec<(u128, String, PathBuf)> = frames
                .into_iter()
                .map(|(n, p)| (dir_mtime(&p), n, p))
                .collect();
            keyed.sort();
            frames = keyed.into_iter().map(|(_, n, p)| (n, p)).collect();
        }
        SortBy::Name => {
            let stamps: Vec<Option<[u32; 6]>> =
                frames.iter().map(|(n, _)| parse_dir_timestamp(n)).collect();
            if stamps.iter().all(Option::is_some) {
                let mut keyed: Vec<([u32; 6], String, PathBuf)> = frames
                    .into_iter()
                    .zip(&stamps)
                    .map(|((n, p), ts)| (ts.unwrap_or_default(), n, p))
                    .collect();
                keyed.sort();
                frames = keyed.into_iter().map(|(_, n, p)| (n, p)).collect();
            } else {
                let bad = frames
                    .iter()
                    .zip(&stamps)
                    .find(|(_, ts)| ts.is_none())
                    .map(|((n, _), _)| n.clone())
                    .unwrap_or_default();
                note = Some(format!(
                    "--sort-by name：帧目录名里读不出 dd-MM-yyyy-HH-mm-ss 时间戳（比如 {bad}），退回字典序"
                ));
                frames.sort();
            }
        }
    }

    let mut out = Vec::new();
    for (name, dir) in &frames {
        let look = match &spec.subdir {
            Some(s) => dir.join(s),
            None => dir.clone(),
        };
        if !look.is_dir() {
            return Err(format!("帧 {name}：找不到目录 {}", look.display()));
        }
        let mut set = Vec::new();
        for (bind, pattern) in spec.binds.iter().zip(&spec.patterns) {
            let file = pick_one(&look, pattern, name)?;
            set.push((
                bind.clone(),
                Value::String(absolute(&file).to_string_lossy().replace('\\', "/")),
            ));
        }
        out.push(Sample {
            id: name.clone(),
            set,
            tags: BTreeMap::new(),
            graph_params: Map::new(),
            truth: None,
        });
    }

    if let Some(key) = &spec.split_half {
        let first = out.len().div_ceil(2);
        for (i, s) in out.iter_mut().enumerate() {
            s.tags
                .insert(key.clone(), if i < first { "a" } else { "b" }.to_string());
        }
    }
    Ok((out, note))
}

fn sample_to_json(s: &Sample) -> Value {
    let mut set = Map::new();
    for (k, v) in &s.set {
        set.insert(k.clone(), v.clone());
    }
    let mut o = Map::new();
    o.insert("id".to_string(), Value::String(s.id.clone()));
    o.insert("set".to_string(), Value::Object(set));
    if !s.tags.is_empty() {
        o.insert("tags".to_string(), s.tags_json());
    }
    if !s.graph_params.is_empty() {
        o.insert("graphParams".into(), Value::Object(s.graph_params.clone()));
    }
    if let Some(t) = &s.truth {
        o.insert("truth".into(), t.clone());
    }
    Value::Object(o)
}

pub(crate) fn samples_jsonl(samples: &[Sample]) -> String {
    let mut text = String::new();
    for s in samples {
        text.push_str(&sample_to_json(s).to_string());
        text.push('\n');
    }
    text
}

fn dir_spec(parsed: &Parsed, root: &str) -> Result<DirSpec, String> {
    let explicit = parsed.many("bind");
    let binds: Vec<String> = match parsed.one("bind-pair") {
        Some(spec) => {
            if !explicit.is_empty() {
                return Err("--bind-pair 与 --bind 只能给一个".to_string());
            }
            let parts: Vec<String> = spec
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect();
            if parts.len() != 2 {
                return Err(format!(
                    "--bind-pair 要正好两个，写成 <节点>.<参数A>,<节点>.<参数B>，收到 {spec}"
                ));
            }
            parts
        }
        None => {
            if explicit.len() != 1 {
                return Err(
                    "--samples-dir 要配 --bind-pair <a>,<b>（双相机）或一个 --bind <节点>.<参数>（单文件）"
                        .to_string(),
                );
            }
            vec![explicit[0].clone()]
        }
    };
    for b in &binds {
        split_target(b, "--bind-pair")?;
    }
    let Some(raw) = parsed.one("pattern") else {
        return Err(
            "--samples-dir 要配 --pattern <glob>；两个相机时用逗号隔开两个 glob".to_string(),
        );
    };
    let patterns: Vec<String> = raw
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    if patterns.len() != binds.len() {
        return Err(format!(
            "--pattern 给了 {} 个，--bind-pair/--bind 给了 {} 个，要一一对应",
            patterns.len(),
            binds.len()
        ));
    }
    let sort_by = match parsed.one("sort-by") {
        None | Some("name") => SortBy::Name,
        Some("mtime") => SortBy::Mtime,
        Some(other) => return Err(format!("--sort-by 只认 name 或 mtime，收到 {other}")),
    };
    Ok(DirSpec {
        root: PathBuf::from(root),
        subdir: parsed.one("sample-subdir").map(str::to_string),
        binds,
        patterns,
        sort_by,
        split_half: parsed.one("split-half").map(str::to_string),
    })
}

pub(crate) fn collect_samples(parsed: &Parsed, err: &Sink) -> Result<Vec<Sample>, String> {
    let file = parsed.one("samples");
    let glob = parsed.one("samples-glob");
    let dir = parsed.one("samples-dir");
    let given = [file.is_some(), glob.is_some(), dir.is_some()]
        .iter()
        .filter(|b| **b)
        .count();
    if given > 1 {
        return Err("--samples / --samples-glob / --samples-dir 只能给一个".to_string());
    }
    if dir.is_none() {
        for name in [
            "bind-pair",
            "pattern",
            "sample-subdir",
            "sort-by",
            "split-half",
        ] {
            if parsed.one(name).is_some() {
                return Err(format!("--{name} 要和 --samples-dir 一起给"));
            }
        }
    }

    let samples = if let Some(file) = file {
        if !parsed.many("bind").is_empty() {
            return Err(
                "--bind 只跟 --samples-glob / --samples-dir 配套；用 --samples 时样本自己写 set"
                    .to_string(),
            );
        }
        load_samples(file)?
    } else if let Some(glob) = glob {
        let binds = parsed.many("bind");
        if binds.len() != 1 {
            return Err(
                "--samples-glob 要正好配一个 --bind <节点>.<参数>；两个相机请用 --samples-dir --bind-pair"
                    .to_string(),
            );
        }
        split_target(&binds[0], "--bind")?;
        let files = glob_files(glob)?;
        samples_from_files(&files, &binds[0])
    } else if let Some(root) = dir {
        let spec = dir_spec(parsed, root)?;
        let (samples, note) = samples_from_dir(&spec)?;
        if let Some(note) = note {
            line(err, &note);
        }
        samples
    } else {
        if !parsed.many("bind").is_empty() {
            return Err("--bind 要和 --samples-glob 或 --samples-dir 一起给".to_string());
        }
        vec![Sample::whole_graph()]
    };

    if let Some(out) = parsed.one("samples-jsonl-out") {
        std::fs::write(out, samples_jsonl(&samples))
            .map_err(|e| format!("写入 {out} 失败: {e}"))?;
        line(
            err,
            &format!("样本集写到 {out}（{} 个样本）", samples.len()),
        );
    }
    Ok(samples)
}
