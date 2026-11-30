"""`lyflow import` 对 StandardGap 配置的端到端行为：默认产出积木图，`--fine` 产出细粒度图，
两张图都能过 `lyflow validate`；积木图里把 datum 框拖到 target 那一侧，validate 在执行前就报错，
run 不起跑。各导入入口产出的节点组成由引擎仓的 solutions/gap/tests/test_import_bundle.cpp 覆盖。

CLI 路径取环境变量 LYFLOW_CLI（scripts/check.ps1 的 cli 步骤会设好）。
"""

import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

EXIT_OK = 0
EXIT_INVALID = 1

CONFIG = """\
common_settings: {seg_mode: ROI, overall_roi: [-18, 150, 18, 180]}
flush: {base_type: fit line, ref_type: line end, base_roi: [-15, 163, -5, 167], ref_roi: [5, 162, 15, 166]}
gap: {left_type: circle, right_type: circle, left_roi: [-4.5, 164, -1.5, 167], right_roi: [1.5, 163, 4.5, 166], radius: {left_circle_radius_min: 0.5, left_circle_radius_max: 2, right_circle_radius_min: 0.5, right_circle_radius_max: 2}}
align: {align_cloud: true}
"""


def cli(*args):
    exe = os.environ.get("LYFLOW_CLI")
    if not exe:
        raise RuntimeError("需要环境变量 LYFLOW_CLI 指向 lyflow 可执行文件")
    return subprocess.run([exe, *args], capture_output=True, text=True, encoding="utf-8")


def lines(result):
    return [json.loads(line) for line in result.stdout.splitlines() if line.strip()]


class ImportStandardGap(unittest.TestCase):
    def test_blocks_by_default_fine_on_request_and_a_dragged_datum_fails_validation(self):
        manifest = lines(cli("manifest"))[0]
        kinds = [importer["kind"] for importer in manifest.get("importers", [])]
        self.assertIn("StandardGap.yml:template:fine", kinds, "正式 SDK 缺少 StandardGap 导入器")

        with tempfile.TemporaryDirectory(prefix="lyflow-gap-import-") as tmp:
            work = Path(tmp)
            config = work / "StandardGap.yml"
            config.write_text(CONFIG, encoding="utf-8")
            blocks_path = work / "blocks.lyflow.json"
            fine_path = work / "fine.lyflow.json"

            r = cli("import", str(config), "--kind", "StandardGap.yml:template", "-o", str(blocks_path))
            self.assertEqual(r.returncode, EXIT_OK, r.stderr)
            r = cli("import", str(config), "--kind", "StandardGap.yml:template", "--fine", "-o", str(fine_path))
            self.assertEqual(r.returncode, EXIT_OK, r.stderr)

            blocks = json.loads(blocks_path.read_text(encoding="utf-8"))
            fine = json.loads(fine_path.read_text(encoding="utf-8"))
            self.assertLess(len(blocks["nodes"]), len(fine["nodes"]))
            for path in (blocks_path, fine_path):
                v = cli("validate", str(path))
                self.assertEqual(v.returncode, EXIT_OK, f"{path}: {v.stdout}")

            # 把槽 1 的 datum 框拖到缝右边、target 旁边
            for node in blocks["nodes"]:
                if node["op"] == "gap.locate_template":
                    node["params"]["template1DatumRoi"] = [16, 162, 17.5, 166]
            dragged_path = work / "dragged.lyflow.json"
            dragged_path.write_text(json.dumps(blocks), encoding="utf-8")

            v = cli("validate", str(dragged_path))
            self.assertEqual(v.returncode, EXIT_INVALID, v.stdout)
            diags = lines(v)[0]
            error = next(d for d in diags if d["severity"] == "error")
            self.assertEqual(error["code"], "bad_param", diags)
            self.assertEqual(error["phase"], "validate", diags)
            self.assertEqual(error["nodeId"], "n_locate", diags)
            self.assertEqual(error["paramPath"], "template1DatumRoi", diags)

            run = cli("run", str(dragged_path))
            self.assertEqual(run.returncode, EXIT_INVALID, run.stderr)
            started = [e for e in lines(run) if isinstance(e, dict) and e.get("kind") in ("node_state", "run_started")]
            self.assertEqual(started, [], f"校验没过就不该起跑：{run.stdout}")


if __name__ == "__main__":
    unittest.main()
