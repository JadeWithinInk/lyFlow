"""把现场落盘的一天数据转成 lyflow eval 的样本 JSONL（每帧一行）。

一帧由同一时间戳的三个文件组成（工作空间每台相机固定，放在配方里）：
  <相机>/<ts>_<相机>_<n>_aligned_depth.png
  <相机>/<ts>_<相机>_<n>_camera.json
  config/camera/<相机>/<ts>_<相机>_camera_extrinsic.yml

用法：
  python make_samples.py <日期目录> <相机> [--frames frames.json] [--out samples.jsonl]
"""

import argparse
import json
import math
import pathlib
import re
import sys

import numpy as np
import yaml


def quaternion(r):
    w = math.sqrt(max(0.0, 1.0 + r[0, 0] + r[1, 1] + r[2, 2])) / 2.0
    x = math.copysign(math.sqrt(max(0.0, 1.0 + r[0, 0] - r[1, 1] - r[2, 2])) / 2.0, r[2, 1] - r[1, 2])
    y = math.copysign(math.sqrt(max(0.0, 1.0 - r[0, 0] + r[1, 1] - r[2, 2])) / 2.0, r[0, 2] - r[2, 0])
    z = math.copysign(math.sqrt(max(0.0, 1.0 - r[0, 0] - r[1, 1] + r[2, 2])) / 2.0, r[1, 0] - r[0, 1])
    return [x, y, z, w]


def world_from_camera(extrinsic):
    m = lambda k: np.array(extrinsic[k], dtype=float)
    if extrinsic.get("eye_in_hand"):
        return m("tf_world_robot") @ m("tf_robot_hand") @ m("tf_hand_cam")
    return m("tf_world_cam")


def frame_files(day, camera):
    frames = {}
    for f in (day / camera).iterdir():
        hit = re.match(r"(\d+)_.+_(aligned_depth\.png|camera\.json)$", f.name)
        if hit:
            frames.setdefault(hit[1], {})[hit[2]] = f
    return frames


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("day", type=pathlib.Path)
    ap.add_argument("camera")
    ap.add_argument("--frames", type=pathlib.Path, help="只取这些时间戳（JSON 数组）")
    ap.add_argument("--out", type=pathlib.Path)
    a = ap.parse_args()

    day = a.day.resolve()
    frames = frame_files(day, a.camera)
    stamps = sorted(frames)
    if a.frames:
        stamps = [str(t) for t in json.loads(a.frames.read_text(encoding="utf-8"))]

    out = a.out.open("w", encoding="utf-8", newline="\n") if a.out else sys.stdout
    for ts in stamps:
        files = frames[ts]
        intr = json.loads(files["camera.json"].read_text(encoding="utf-8"))
        k = intr["aligned_depth_intr"]
        ext = yaml.safe_load(next((day / "config/camera" / a.camera).glob(f"{ts}_*")).read_text(encoding="utf-8"))
        t = world_from_camera(ext)
        sample = {
            "id": ts,
            "set": {
                "n_depth.path": files["aligned_depth.png"].as_posix(),
                "n_cloud.fx": k["fx"],
                "n_cloud.fy": k["fy"],
                "n_cloud.cx": k["ppx"],
                "n_cloud.cy": k["ppy"],
                "n_cloud.depthScale": intr["depth_scale"],
                "n_cloud.distortion": json.dumps(k.get("distortion_coeffs", [])),
                "n_camera.position": t[:3, 3].tolist(),
                "n_camera.quaternion": quaternion(t[:3, :3]),
            },
            "tags": {"camera": a.camera},
        }
        out.write(json.dumps(sample, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
