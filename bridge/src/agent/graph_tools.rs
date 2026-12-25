//! diff_graphs / get_params / list_recipes / patch_graph：进程内跑 `lyflow diff` / `params` / `recipes` / `patch`
//! 的 `--json` 输出，再整理成工具返回。

use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::Session;
use super::invoke::{
    diagnostics, graph_params_argv, invoke_collect, objects, path_of, push_opt, repeated, resolved,
    stderr_tail,
};
use super::registry::{Call, Effect, Outcome, Tool, bad, ok, output};
use crate::cli::{EXIT_OK, cmd_diff, cmd_params};

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct DiffInput {
    /// 旧图路径
    a: String,
    /// 新图路径
    b: String,
}

fn diff_graphs(session: &Session, args: DiffInput, _: &Call) -> Outcome {
    let argv = vec![
        "diff".to_string(),
        path_of(session, &args.a)?,
        path_of(session, &args.b)?,
        "--json".to_string(),
    ];
    let (invoked, lines) = invoke_collect(&argv, cmd_diff)?;
    let Some(diff) = objects(&lines).last() else {
        return Ok(bad(
            &format!("lyflow diff 没有输出（退出码 {}）", invoked.code),
            json!({ "stderr": invoked.stderr }),
        ));
    };
    Ok(ok(json!({ "exitCode": invoked.code, "diff": diff })))
}

#[derive(Deserialize, JsonSchema, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum Source {
    Explicit,
    Default,
    Bound,
    Graph,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ParamsInput {
    /// 图文件路径，相对路径从工作区根解析
    graph_path: String,
    /// 只看这些节点；子图展开后的内部节点也认「父/子」的整段前缀
    node: Option<Vec<String>>,
    /// 只要这一种来源的行
    only: Option<Source>,
    /// <节点>.<参数>=<json>，与 CLI --set 相同
    set: Option<Vec<String>>,
    /// 配方文件路径；图参数取「default ← 配方」
    recipe: Option<String>,
    /// 图里相对路径参数的基准目录，相对工作区根
    base_dir: Option<String>,
    /// 顶层图参数取值：default ← recipe ← graphParams
    graph_params: Option<Map<String, Value>>,
}

fn get_params(session: &Session, args: ParamsInput, _: &Call) -> Outcome {
    let mut argv = vec!["params".to_string(), path_of(session, &args.graph_path)?];
    push_opt(
        &mut argv,
        "--base-dir",
        resolved(session, args.base_dir.as_deref())?,
    );
    repeated(&mut argv, "--node", args.node.as_ref());
    push_opt(
        &mut argv,
        "--only",
        args.only.map(|o| {
            match o {
                Source::Explicit => "explicit",
                Source::Default => "default",
                Source::Bound => "bound",
                Source::Graph => "graph",
            }
            .to_string()
        }),
    );
    repeated(&mut argv, "--set", args.set.as_ref());
    push_opt(
        &mut argv,
        "--recipe",
        resolved(session, args.recipe.as_deref())?,
    );
    graph_params_argv(&mut argv, args.graph_params.as_ref());
    argv.push("--json".into());
    let (invoked, lines) = invoke_collect(&argv, cmd_params)?;
    // 退出码 4 = 未知节点 / 未知参数 / 配方失配（用法错），与「图本身不合法」的 1 分开
    if invoked.code != EXIT_OK {
        return Ok(bad(
            &format!("lyflow params 退出码 {}", invoked.code),
            json!({
                "exitCode": invoked.code, "argv": argv,
                "diagnostics": diagnostics(&lines), "stderr": invoked.stderr,
            }),
        ));
    }
    let params: Vec<&Value> = objects(&lines).collect();
    Ok(ok(json!({
        "exitCode": invoked.code,
        "argv": argv,
        "count": params.len(),
        "params": params,
        "stderrTail": stderr_tail(&invoked.stderr),
    })))
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RecipesInput {
    /// 图文件路径；配方目录按它的文件名找
    graph_path: String,
}

fn list_recipes(session: &Session, args: RecipesInput, _: &Call) -> Outcome {
    let argv = vec![
        "recipes".to_string(),
        path_of(session, &args.graph_path)?,
        "--json".to_string(),
    ];
    let (invoked, lines) = invoke_collect(&argv, crate::recipe::cmd_recipes)?;
    let dir = objects(&lines).find(|v| v["kind"] == "recipe_dir");
    let Some(dir) = dir.filter(|_| invoked.code == EXIT_OK) else {
        return Ok(bad(
            &format!("lyflow recipes 退出码 {}", invoked.code),
            json!({ "exitCode": invoked.code, "argv": argv, "stderr": invoked.stderr }),
        ));
    };
    let recipes: Vec<Value> = objects(&lines)
        .filter(|v| v["kind"] == "recipe")
        .map(|row| {
            let mut mismatches = json!({ "extra": 0, "type": 0, "range": 0, "spec": 0 });
            let items = row["items"].as_array().cloned().unwrap_or_default();
            for m in &items {
                if let Some(kind) = m["kind"].as_str() {
                    mismatches[kind] = json!(mismatches[kind].as_u64().unwrap_or(0) + 1);
                }
            }
            let mut out = json!({
                "name": row["name"], "file": row["file"], "default": row["default"],
                "values": row["values"], "runnable": row["blocking"] == 0,
                "blocking": row["blocking"], "mismatches": mismatches,
                "items": items.iter().map(|m| json!({
                    "kind": m["kind"], "param": m["param"],
                    "message": m["message"], "fixLabel": m["fixLabel"],
                })).collect::<Vec<_>>(),
            });
            if row["note"].is_string() {
                out["note"] = row["note"].clone();
            }
            out
        })
        .collect();
    Ok(ok(json!({
        "exitCode": invoked.code,
        "dir": dir["dir"],
        "exists": dir["exists"],
        "default": dir["default"],
        "count": recipes.len(),
        "recipes": recipes,
        "problems": dir["problems"],
        "graphId": dir["graphId"],
        "specDigest": dir["specDigest"],
    })))
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PatchInput {
    /// 图文件路径；不给 out 时就地覆写的也是它
    graph_path: String,
    /// 节点 id 或 glob（只对 id），例如 b_*；删节点连带它的所有边
    remove_node: Option<Vec<String>>,
    /// 节点对象 {"id","op","params"?,"ui"?,"opVersion"?,"bypass"?}；id 撞了报错，没给 ui 就放在右下角空白处
    add_node: Option<Vec<Map<String, Value>>>,
    /// <节点>:<端口>=<节点>:<端口>，所有从左端口出发的边改为从右端口出发
    rewire: Option<Vec<String>>,
    /// <节点>:<输出>=<节点>:<输入>，加一条边；排在 addNode 之后。目标输入已经有边时报错（换源用 rewire）
    connect: Option<Vec<String>>,
    /// <节点>.<参数>=<json>，与 CLI --set 相同
    set: Option<Vec<String>>,
    /// 默认 true：只算差异不写文件
    dry_run: Option<bool>,
    /// 顶层图参数：改它们的 default
    graph_params: Option<Map<String, Value>>,
    /// 配方文件路径：把配方的值写回图参数的 default
    recipe: Option<String>,
    /// 写到别的路径（要配 dryRun:false）；不给就原地覆写
    out: Option<String>,
    /// 图里相对路径参数的基准目录，相对工作区根
    base_dir: Option<String>,
}

fn patch_graph(session: &Session, args: PatchInput, _: &Call) -> Outcome {
    // dryRun 默认 true：一个能原地覆写图的工具，默认必须是「先给我看差异」
    let dry_run = args.dry_run.unwrap_or(true);
    if args.out.is_some() && dry_run {
        return Err("out 要配 dryRun:false —— dryRun 下什么都不写，给了 out 也一样".into());
    }
    let mut argv = vec!["patch".to_string(), path_of(session, &args.graph_path)?];
    push_opt(
        &mut argv,
        "--base-dir",
        resolved(session, args.base_dir.as_deref())?,
    );
    repeated(&mut argv, "--remove-node", args.remove_node.as_ref());
    for node in args.add_node.iter().flatten() {
        push_opt(
            &mut argv,
            "--add-node",
            Some(Value::Object(node.clone()).to_string()),
        );
    }
    repeated(&mut argv, "--rewire", args.rewire.as_ref());
    repeated(&mut argv, "--connect", args.connect.as_ref());
    repeated(&mut argv, "--set", args.set.as_ref());
    push_opt(
        &mut argv,
        "--recipe",
        resolved(session, args.recipe.as_deref())?,
    );
    graph_params_argv(&mut argv, args.graph_params.as_ref());
    if dry_run {
        argv.push("--dry-run".into());
    }
    push_opt(&mut argv, "-o", resolved(session, args.out.as_deref())?);
    argv.push("--json".into());
    let mut warnings = Vec::new();
    let (invoked, lines) = invoke_collect(&argv, |parsed, out, err| {
        crate::patch::patch(parsed, out, err, &mut warnings)
    })?;
    let Some(Value::Object(result)) = objects(&lines)
        .find(|v| v["kind"] == "patch_result")
        .cloned()
    else {
        // 不过校验时 stdout 上是一行诊断数组，它比退出码有用
        return Ok(bad(
            &format!(
                "lyflow patch 没有写出 patch_result（退出码 {}）",
                invoked.code
            ),
            json!({
                "exitCode": invoked.code, "argv": argv,
                "diagnostics": diagnostics(&lines), "stderr": invoked.stderr,
            }),
        ));
    };
    let mut body = json!({ "exitCode": invoked.code, "argv": argv, "diagnostics": warnings });
    if let Some(obj) = body.as_object_mut() {
        obj.extend(result);
        obj.insert("stderrTail".into(), json!(stderr_tail(&invoked.stderr)));
    }
    Ok(ok(body))
}

pub(crate) fn tools() -> Vec<Tool> {
    let argv = json!({ "type": "array", "items": { "type": "string" } });
    vec![
        Tool::new(
            "diff_graphs",
            "比两张图",
            "lyflow diff --json 的原样输出：加了哪些节点、删了哪些、参数改了什么。",
            output(
                json!({ "exitCode": { "type": "number" }, "diff": { "type": "object" } }),
                &["exitCode", "diff"],
            ),
            Effect::ReadOnly,
            diff_graphs,
        ),
        Tool::new(
            "get_params",
            "看一张图现在生效的参数",
            "lyflow params：每节点每参数一行 { node, op, param, value, source, unit?, min?, max? }。\
             GraphDoc 只存改过的键，生效值由 core 合并默认值、规整类型后给出。\
             source 四种：default（图里没写）/ explicit（图里写了）/ bound（子图提升参数灌进来的）/ \
             graph（顶层图参数灌进来的，另带 graphParam）。\
             set 先应用再解析，所以「这组 set 之后生效值是什么」一次调用就能问；给 recipe 就是「按这个配方跑时的值」。\
             只想看改过的就用 only:\"explicit\"。",
            output(
                json!({
                    "exitCode": { "type": "number" }, "argv": argv,
                    "count": { "type": "number" },
                    "params": { "type": "array", "items": { "type": "object" } },
                    "stderrTail": { "type": "string" },
                }),
                &["exitCode", "argv", "count", "params", "stderrTail"],
            ),
            Effect::ReadOnly,
            get_params,
        ),
        Tool::new(
            "list_recipes",
            "列出图旁的配方",
            "lyflow recipes：图文件旁 <图名>.recipes/ 目录里的每个配方 —— 名字、存了几个值、\
             失配摘要与修复建议、哪个是默认配方（index.json）。失配四类：extra 多出 / type 类型不符 / range 越界 \
             三类阻止运行（runnable:false），spec 规格变了只提示。此工具只读。\
             按某个配方跑：把它的 file 交给 run_graph / get_params 的 recipe。",
            output(
                json!({
                    "exitCode": { "type": "number" }, "dir": {}, "exists": {}, "default": {},
                    "count": { "type": "number" },
                    "recipes": { "type": "array", "items": { "type": "object" } },
                    "problems": {}, "graphId": {}, "specDigest": {},
                }),
                &["exitCode", "count", "recipes"],
            ),
            Effect::ReadOnly,
            list_recipes,
        ),
        Tool::new(
            "patch_graph",
            "改图结构",
            "lyflow patch：删节点、加节点、改接线、加边、改参数，顺序定死 remove → add → rewire → connect → set。\
             **dryRun 默认 true**，先看 diff 再写。幂等：删不存在的 id、没有出边的 rewire、已经在的边、同值的 set 都是 no-op，\
             所以同一条调用跑两遍第二遍 diff 为空。每步过形状校验、最后过 validate，任一步不过整体不写。\
             同时原地改一张图的几次调用排队执行，改动都留下；out 写到别的文件是整份覆盖，几次调用不叠加。\
             要写的文件在执行期间被别处改过就报错不写，重新读图后再改。",
            output(
                json!({
                    "exitCode": { "type": "number" }, "argv": argv,
                    "stderrTail": { "type": "string" },
                    "diagnostics": { "type": "array" },
                    "applied": {}, "noops": {}, "wrote": {}, "diff": {},
                }),
                &["exitCode", "argv", "stderrTail", "diagnostics"],
            ),
            Effect::Writes {
                destructive: true,
                idempotent: true,
            },
            patch_graph,
        ),
    ]
}
