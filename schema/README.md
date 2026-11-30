# Schema

三层之间的接口契约。改这里等于改跨语言 API，需要同步 C++ / Rust / 前端三侧。

| 文件 | 方向 | 说明 |
|---|---|---|
| [`operator-manifest.schema.json`](operator-manifest.schema.json) | C++ → 前端 | 算子描述全量包。启动时下发，热重载时重发。 |
| [`graph-doc.schema.json`](graph-doc.schema.json) | 前端 → C++ | 图文档。也是磁盘文件格式（`.lyflow.json`）。 |
| [`execution-event.schema.json`](execution-event.schema.json) | C++ → 前端 | 执行状态流。 |
| [`snippet.schema.json`](snippet.schema.json) | 包 / 用户 → 编辑器 | 片段文件 `*.lyflow-snippet.json`（M8b）。包随附的编进包、经 manifest 的 `snippets` 段下发；`pnpm check` 对着它校验 `packs/*/snippets/` 下的每一份。 |
| [`recipe.schema.json`](recipe.schema.json) | 编辑器 / CLI ↔ 磁盘 | 参数配方 `<名字>.lyflow-recipe.json`（param-recipe P3）：顶层图参数的稀疏覆盖。格式、目录约定、specDigest 与四类失配见 [docs/recipe.md](../docs/recipe.md)。 |
| [`recipe-index.schema.json`](recipe-index.schema.json) | 同上 | 配方目录里可选的 `index.json`：`{ default?, order? }`。 |
| [`eval-sample.schema.json`](eval-sample.schema.json) | MCP / CLI ↔ 磁盘 | 评估样本 JSONL 的一行：图参数、工件标签和真值。CLI 另验 id 唯一、路径、单位与区间顺序。 |
| [`overlay2d.schema.json`](overlay2d.schema.json) | core → 宿主 / MCP | 原图像素坐标中的叠画几何与标签。 |

**TS 类型由这里生成。** `operator-manifest`、`graph-doc`、`execution-event` 三份 schema 生成
[`packages/contract`](../packages/contract)（`@lyflow/contract`）里的 `.d.ts`，编辑器与 MCP 都从那里取契约类型，不再手写。
改了这三份 schema 后运行 `pnpm --filter @lyflow/contract generate` 并提交生成物；`check.ps1 -Steps schema` 会重新生成一遍比对，
不一致就失败。类型名取 `title`（`$defs` 没写 `title` 时取键名的 PascalCase），所以要给 TS 一侧起名字的内联对象、枚举或
`oneOf` 分支加 `title`。`title` 只是注解，不影响校验。生成规则写在 `packages/contract/scripts/generate.mjs` 开头。
Rust 侧 `bridge/src/graph.rs` 的 GraphDoc 结构是手写的（桥接层把 `ui`、`subgraphs`、`params` 当不透明 JSON 透传），
它的单测逐个结构对照 `graph-doc.schema.json` 的字段与 `required`，改了 schema 的字段要同步改这些结构和测试样例。

示例见 [`examples/`](examples/)，三个示例都已通过对应 schema 校验，
`pnpm check` 每次都会重跑一遍。

`execution-event.example.json` 是**一串事件**而不是单条。事件流没有「真实产物
文件」可以拿来校验，这份手写样例的作用是让 schema 的每次改动至少被一份具体载荷
验证过 —— 光改 schema 不改样例，很容易写出一份谁都满足不了（或者谁都满足）的约束。

本地校验：

```bash
python -m pip install jsonschema

python scripts/validate_schema.py schema/examples/manifest.example.json \
                                  schema/operator-manifest.schema.json
python scripts/validate_schema.py schema/examples/graph.example.lyflow.json \
                                  schema/graph-doc.schema.json
# --each：数据文件顶层是数组，逐条校验
python scripts/validate_schema.py schema/examples/execution-event.example.json \
                                  schema/execution-event.schema.json --each
```

manifest 那一条在 `pnpm check` 里校验的是 **C++ 现场导出的真实产物**，
不是这份样例 —— 样例只负责让格式说明和实现不脱节。

**跨文件引用。** GraphDoc 顶层图参数的规格（param-recipe P1.1）`$ref` 到
`operator-manifest.schema.json#/$defs/paramSpec`（manifest 的 `param` = `name` + 同一份 `paramSpec`），不抄第二份。
`scripts/validate_schema.py` 把同目录下的 `*.schema.json` 按各自的 `$id` 登记进同一个 registry，引用在本地解析、不联网；
别的校验器要做同样的事（按 `$id` 预载 manifest 的 schema）。

`graph-params.example.lyflow.json` 是带完整规格的图参数（外加一条老格式），`graph-params.invalid.lyflow.json`
是负例（拼错的字段名），`pnpm check` 用 `--expect-fail` 断言它**不**通过：

```bash
python scripts/validate_schema.py schema/examples/graph-params.invalid.lyflow.json \
                                  schema/graph-doc.schema.json --expect-fail
```

**配方的共享夹具**（`fixtures/recipes/`，param-recipe P3）：`graph.lyflow.json` 是一张带各种类型图参数的图，
`graph.recipes/` 里每个配方文件触发一类失配（`ok` 没有、`extra` ①、`type` ②、`range` ③、`spec` / `nograph` ④），
`expected.json` 记着这张图的 specDigest 规范形与摘要，以及每个文件期望的失配条目（类别、参数、建议）。
编辑器的单测（`packages/editor/test/recipes.test.ts`）逐条对着它断言，P4 的 CLI（Rust）用同一份；`pnpm check` 另外按
`schemaValid` 把每个配方文件对着 `recipe.schema.json` 过一遍（`nograph` 缺 `graph` 字段，按预期不通过，编辑器照样读）。
