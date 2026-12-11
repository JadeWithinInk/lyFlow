"""把 lyflow eval 的逐行结果与 xyz-studio-max 回放的逐帧输出对比。

用法：
  python compare_v1.py <rows.jsonl> <V1 runs 目录（含 <ts>_out.json）> [--check-limit 300]

rows.jsonl 由 lyflow eval 生成，需带 --emit outputs.pose 与 --metric nodes.n_check.cloud.elementCount。
"""

import argparse
import json
import math
import pathlib

import numpy as np


def rotation(q):
    x, y, z, w = q
    return np.array(
        [
            [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
            [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
            [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
        ]
    )


def axis_angle(a, b, axis):
    return math.degrees(math.acos(max(-1.0, min(1.0, float(a[:, axis] @ b[:, axis])))))


def v1_pose(path):
    if not path.exists():
        return None
    items = json.loads(path.read_text(encoding="utf-8"))
    return items[0]["pose"] if items else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("rows", type=pathlib.Path)
    ap.add_argument("v1", type=pathlib.Path)
    ap.add_argument("--check-limit", type=float, default=300)
    a = ap.parse_args()

    counts = {"frames": 0, "both": 0, "onlyLyflow": 0, "onlyV1": 0, "neither": 0}
    dist, ang_z, ang_x, durations, only_v1, only_ly = [], [], [], [], [], []
    for line in a.rows.read_text(encoding="utf-8").splitlines():
        row = json.loads(line)
        if row.get("kind") != "eval_row":
            continue
        counts["frames"] += 1
        durations.append(row["durationMs"])
        pose = (row.get("values") or {}).get("outputs.pose")
        check = row["metrics"].get("nodes.n_check.cloud.elementCount")
        ok_ly = row["status"] == "ok" and pose is not None and check is not None and check <= a.check_limit
        ref = v1_pose(a.v1 / f"{row['sample']}_out.json")
        if ok_ly and ref:
            counts["both"] += 1
            p = np.array(pose["data"]["position"])
            r = rotation(pose["data"]["rotation"])
            dist.append(np.linalg.norm(p - np.array(ref[:3])) * 1000)
            rr = rotation(ref[3:7])
            ang_z.append(axis_angle(r, rr, 2))
            ang_x.append(axis_angle(r, rr, 0))
        elif ok_ly:
            counts["onlyLyflow"] += 1
            only_ly.append(row["sample"])
        elif ref:
            counts["onlyV1"] += 1
            only_v1.append(row["sample"])
        else:
            counts["neither"] += 1

    q = lambda v: [round(float(np.percentile(v, p)), 3) for p in (50, 95, 100)] if v else None
    print(json.dumps(
        {
            **counts,
            "positionDiffMm_p50_p95_max": q(dist),
            "zAxisDiffDeg_p50_p95_max": q(ang_z),
            "xAxisDiffDeg_p50_p95_max": q(ang_x),
            "durationMs_p50_p95_max": q(durations),
            "onlyV1Samples": only_v1[:20],
            "onlyLyflowSamples": only_ly[:20],
        },
        ensure_ascii=False,
        indent=1,
    ))


if __name__ == "__main__":
    main()
