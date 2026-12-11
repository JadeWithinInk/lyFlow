use super::*;

// ------------------------------------------------------------------ 图的装载

pub(crate) struct Loaded {
    pub doc: GraphDoc,
    pub json: String,
    pub base_dir: String,
    pub path: PathBuf,
}

/// 哪个顶层图参数绑着 `节点.参数`。没有返回 None。
pub(crate) fn binding_graph_param<'a>(
    doc: &'a GraphDoc,
    node: &str,
    param: &str,
) -> Option<&'a str> {
    let target = format!("{node}.{param}");
    doc.params.iter().find_map(|(name, decl)| {
        decl["binds"]
            .as_array()
            .filter(|binds| binds.iter().any(|b| b.as_str() == Some(target.as_str())))
            .map(|_| name.as_str())
    })
}

/// `--set` 命中被顶层参数绑定的参数：一处定义，报错并指向 `--param`。
pub(crate) fn set_conflict(doc: &GraphDoc, node: &str, param: &str, spec: &str) -> Option<String> {
    binding_graph_param(doc, node, param).map(|name| {
        format!(
            "param_conflict: --set {spec} 命中的参数由顶层参数 '{name}' 绑定；\
             改用 --param {name}=<json>"
        )
    })
}

/// `--param` 里属于顶层图参数的那些：`=` 左边不含 `.`。含 `.` 的是 eval / sweep 的扫描轴。
pub(crate) fn graph_param_specs(parsed: &Parsed) -> Vec<&String> {
    parsed
        .many("param")
        .iter()
        .filter(|s| s.split_once('=').is_some_and(|(l, _)| !l.contains('.')))
        .collect()
}

/// `--param` 里的扫描轴（`<节点>.<参数>=<start>:<end>:<steps>`）。
pub(crate) fn axis_param_specs(parsed: &Parsed) -> Vec<String> {
    parsed
        .many("param")
        .iter()
        .filter(|s| !s.split_once('=').is_some_and(|(l, _)| !l.contains('.')))
        .cloned()
        .collect()
}

/// 非负整数选项。没给用 default；给了却不是非负整数就是用法错 —— 以前 `--parallel` 与
/// `--preview-points` 悄悄当成默认值，`--parallel 4x` 打错一个字没人知道。
pub(crate) fn uint_opt(parsed: &Parsed, name: &str, default: u32) -> Result<u32, String> {
    match parsed.one(name) {
        None => Ok(default),
        Some(v) => v
            .parse::<u32>()
            .map_err(|_| format!("--{name} 要一个非负整数，收到 {v}")),
    }
}

/// `--parallel <n>`（run / eval / perturb）：一次运行里同时算几个节点，0（默认）= min(4, 核数)。
pub(crate) fn parallel_of(parsed: &Parsed) -> Result<i32, String> {
    let n = uint_opt(parsed, "parallel", 0)?;
    i32::try_from(n).map_err(|_| format!("--parallel 太大了：{n}"))
}

/// `--jobs <n>`（eval / sweep / perturb）：同时跑几次，默认 1（一次接一次）。
pub(crate) fn jobs_of(parsed: &Parsed) -> Result<usize, String> {
    match uint_opt(parsed, "jobs", 1)? {
        0 => Err("--jobs 要一个正整数，收到 0".to_string()),
        n => Ok(n as usize),
    }
}

/// `--param <名字>=<json>`：把值写成该顶层参数的 default。core 的语义就是「给了值用值，
/// 没给用 default」，所以校验、计划、生效参数与运行看到的是同一个值。
pub(crate) fn apply_graph_param(doc: &mut GraphDoc, spec: &str) -> Result<bool, String> {
    let (name, raw) = spec
        .split_once('=')
        .ok_or_else(|| format!("--param 的写法是 <名字>=<json>，收到 {spec}"))?;
    let value: Value = serde_json::from_str(raw).unwrap_or_else(|_| Value::String(raw.to_string()));
    set_graph_param(doc, name, value)
}

/// 把 `value` 写成顶层参数 `name` 的 default。图没声明这个名字时报 `unknown_param:`。返回是否真的改了。
pub(crate) fn set_graph_param(
    doc: &mut GraphDoc,
    name: &str,
    value: Value,
) -> Result<bool, String> {
    let Some(decl) = doc.params.get_mut(name).and_then(Value::as_object_mut) else {
        let known: Vec<&String> = doc.params.keys().collect();
        return Err(format!(
            "unknown_param: 图没有声明顶层参数 '{name}'（有的是 {known:?}）"
        ));
    };
    if decl.get("default") == Some(&value) {
        return Ok(false);
    }
    decl.insert("default".to_string(), value);
    Ok(true)
}

/// load_graph 失败时的退出码：`--param` / `--set` / `--recipe` 本身有问题是参数错（4），其余是图不合法（1）。
/// 配方的失配 ①–③ 也归 4（`recipe_mismatch:`）：图没错，是这份取值不能用。
pub(crate) fn load_exit(message: &str) -> i32 {
    const USAGE_CODES: &[&str] = &[
        "unknown_param:",
        "param_conflict:",
        "recipe_mismatch:",
        "bad_recipe:",
    ];
    if USAGE_CODES.iter().any(|c| message.starts_with(c)) {
        EXIT_USAGE
    } else {
        EXIT_INVALID
    }
}

/// `--set nodeId.param=<json>`。值先按 JSON 解析，解析不了就当字符串 ——
/// `--set n.path=cloud.pcd` 是最常见的一条，不该逼用户写引号里的引号。
fn apply_set(doc: &mut GraphDoc, spec: &str) -> Result<(), String> {
    let (left, raw) = spec
        .split_once('=')
        .ok_or_else(|| format!("--set 的写法是 nodeId.param=<json>，收到 {spec}"))?;
    let (node_id, param) = left
        .rsplit_once('.')
        .ok_or_else(|| format!("--set 的写法是 nodeId.param=<json>，收到 {spec}"))?;
    if let Some(conflict) = set_conflict(doc, node_id, param, spec) {
        return Err(conflict);
    }
    let value: Value = serde_json::from_str(raw).unwrap_or_else(|_| Value::String(raw.to_string()));
    set_node_param(doc, node_id, param, value)
}

/// 改一个节点参数。调用方先查过它没被顶层参数绑定（`binding_graph_param`）。
pub(crate) fn set_node_param(
    doc: &mut GraphDoc,
    node_id: &str,
    param: &str,
    value: Value,
) -> Result<(), String> {
    let node = doc
        .nodes
        .iter_mut()
        .find(|n| n.id == node_id)
        .ok_or_else(|| format!("图里没有节点 {node_id}"))?;
    node.params.insert(param.to_string(), value);
    Ok(())
}

/// 读图文件并过结构校验。
pub(crate) fn read_graph(path: &Path) -> Result<GraphDoc, String> {
    let shown = path.display();
    let text = std::fs::read_to_string(path).map_err(|e| format!("读取 {shown} 失败: {e}"))?;
    let doc: GraphDoc =
        serde_json::from_str(&text).map_err(|e| format!("{shown} 不是合法的 GraphDoc: {e}"))?;
    doc.validate_structure().map_err(|e| e.to_string())?;
    Ok(doc)
}

impl Loaded {
    /// 取值都应用完之后的图，连同交给 core 的 JSON 文本。
    pub(crate) fn new(doc: GraphDoc, path: PathBuf, base_dir: String) -> Result<Self, String> {
        let json = serde_json::to_string(&doc).map_err(|e| e.to_string())?;
        Ok(Loaded {
            doc,
            json,
            base_dir,
            path,
        })
    }
}

/// 读图并应用取值选项，顺序定死：基础（图里的 default）→ `--recipe` → `--param` → `--set`。
/// `--recipe` 与 `--param` 都落成图参数的 default，后写的赢，所以 `--param` 覆盖配方里的同名值。
/// 配方的失配 ①–③ 在这里就拦下（退出码 4），④ 只在 err 上提示。
pub(crate) fn load_graph(parsed: &Parsed, path: &str, err: &Sink) -> Result<Loaded, String> {
    let file = PathBuf::from(path);
    let mut doc = read_graph(&file)?;
    recipe::apply_recipe_option(&mut doc, parsed, err)?;
    for spec in graph_param_specs(parsed) {
        apply_graph_param(&mut doc, spec)?;
    }
    for spec in parsed.many("set") {
        apply_set(&mut doc, spec)?;
    }
    let base_dir = match parsed.one("base-dir") {
        Some(d) => d.to_string(),
        None => file
            .parent()
            .map(|d| d.to_string_lossy().into_owned())
            .unwrap_or_default(),
    };
    Loaded::new(doc, file, base_dir)
}
