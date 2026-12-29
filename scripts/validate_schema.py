"""对着 JSON Schema 校验一个 JSON 文件。

    python validate_schema.py <data.json> <schema.json> [--each]
    python validate_schema.py --batch

--batch 从标准输入读取 check.ps1 的校验列表。

--each：数据文件是一个数组，逐个元素校验。执行事件的样例是一串事件，
schema 描述的却是**单条**事件，没有这个开关就得为样例再造一个包装 schema，
那份包装 schema 又不对应任何真实载荷 —— 契约里多一个不存在的东西，
比多一个命令行开关贵。
--expect-fail：反过来，数据**必须**不符合 schema（负例夹具用：一份谁都满足的约束同样是错的）。

schema 之间可以跨文件 $ref（图参数的规格复用 manifest 的 paramSpec，param-recipe P1.1）：
同目录下的 *.schema.json 按各自的 $id 登记进同一个 registry，引用在本地解析，不联网。
"""
from functools import cache
import io
import json
import sys


def make_validator(schema, schema_path):
    """按 schema 自己的 $schema 选校验器，并把同目录的其它 schema 登记进 registry。"""
    import os

    import jsonschema
    from referencing import Registry, Resource

    registry = Registry()
    folder = os.path.dirname(os.path.abspath(schema_path))
    for name in sorted(os.listdir(folder)):
        if not name.endswith(".schema.json"):
            continue
        with io.open(os.path.join(folder, name), encoding="utf-8") as source:
            other = json.load(source)
        if "$id" in other:
            registry = registry.with_resource(other["$id"], Resource.from_contents(other))
    cls = jsonschema.validators.validator_for(schema)
    cls.check_schema(schema)
    return cls(schema, registry=registry)


@cache
def load_validator(schema_path):
    with io.open(schema_path, encoding="utf-8") as source:
        return make_validator(json.load(source), schema_path)


def main() -> int:
    # stdout 是管道时 Python 按 ANSI 代码页编码：本机 936 能写中文，GitHub 托管 runner 是 1252，
    # 「ok: … 符合 …」一 print 就 UnicodeEncodeError、退出码 1，check.ps1 还会报成「不符合 schema」。
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    batch = sys.argv[1:] == ["--batch"]
    if not batch and len(args) != 2:
        print(__doc__, file=sys.stderr)
        return 2

    try:
        import jsonschema  # noqa: F401
        import referencing  # noqa: F401
    except ImportError:
        # 不能「跳过」：跳过时退出码是 0，门禁照样全绿，而契约其实一条都没验（曾经在一台机器上
        # 一直这样，21 次校验全被跳过）。缺依赖就是这一步没过
        print("schema 校验跑不了：没装 jsonschema。先跑：python -m pip install jsonschema", file=sys.stderr)
        return 3

    if not batch:
        return validate_file(*args, sys.argv[1:])
    checks = json.load(sys.stdin.buffer)
    if not any("File" in check for check in checks):
        print("没有待校验的文件", file=sys.stderr)
        return 2
    for check in checks:
        if "Step" in check:
            print(f"\n=== {check['Step']} ===")
            continue
        status = validate_file(check["File"], check["Schema"], check["Options"] or [])
        if status:
            print(check["Failure"], file=sys.stderr)
            return status
    return 0


def validate_file(data_path, schema_path, options):
    import jsonschema

    each = "--each" in options
    expect_fail = "--expect-fail" in options
    with io.open(data_path, encoding="utf-8") as source:
        data = json.load(source)

    if each and not isinstance(data, list):
        print("--each 要求数据文件顶层是数组", file=sys.stderr)
        return 2
    items = data if each else [data]
    validator = load_validator(schema_path)

    for i, item in enumerate(items):
        error = jsonschema.exceptions.best_match(validator.iter_errors(item))
        if expect_fail:
            if error is None:
                where = f" [{i}]" if each else ""
                print(f"负例居然通过了 {schema_path}: {data_path}{where}", file=sys.stderr)
                return 1
            continue
        if error is not None:
            parts = [str(p) for p in error.absolute_path]
            if each:
                parts.insert(0, f"[{i}]")
            loc = "/".join(parts) or "(root)"
            print(f"schema 校验失败 @ {loc}\n  {error.message}", file=sys.stderr)
            return 1

    if expect_fail:
        print(f"ok: {data_path} 按预期不符合 {schema_path}")
        return 0

    if each:
        print(f"ok: {len(items)} 条符合 {schema_path}")
    elif isinstance(data, dict) and "operators" in data:
        ops = len(data.get("operators", []))
        types = len(data.get("types", []))
        print(f"ok: {ops} operator(s), {types} port type(s) 符合 {schema_path}")
    elif isinstance(data, dict) and "nodes" in data:
        print(f"ok: {len(data['nodes'])} node(s), {len(data.get('edges', []))} edge(s) "
              f"符合 {schema_path}")
    else:
        print(f"ok: {data_path} 符合 {schema_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
