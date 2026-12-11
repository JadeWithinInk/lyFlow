# 前风挡腰孔定位

用结构光深度图定位前风挡安装孔位（腰孔），输出世界系下的模板原点位姿。四个现场流程（左右孔 × Photoneo / AL330 两种相机）共用一张图，用配方区分。

```
深度图 → 深度转点云 → 点云转世界系 → 工作空间裁剪 → 聚类滤波 ─┬→ 孔特征定位 → 孔心→模板原点 → X/Y/Z 方向过滤 → 位置过滤 → 取第一个 → pose
相机位姿（样本逐帧给）─┘          工作空间位姿（配方）─┘       │       ↑
                                                               │   示教先验（配方）
                                                               └→ 孔内圆柱 → 取孔内点 → 去噪 → checkCloud
```

- 不做 3D 模板匹配：孔特征定位只用示教先验搜索（搜索半径 20 mm，孔心离先验 ≤ 10 mm）。重新标定、移动相机或改拍照位后，孔在世界系的位置会变，需按新数据重新统计示教先验。
- `checkCloud` 是孔内残留点：点数超过 300 说明孔里有东西或定位到了平面上，判失败。图本身不因此报错，由调用方或评估统计判定。
- 角度参数均为弧度。
- 需要提供 `cloud.locate_hole`、`cloud.from_depth` 的 `distortion`、`pose.filter` 的 `rotation` 模式和 `pose.offset_3d` 的 `quaternion` 的引擎，即 2.0.11 之后的版本。

## 目录

```
graphs/hole.lyflow.json        图（默认值为左 P）
graphs/hole.recipes/           左P / 右P / 左AL / 右AL 四个配方
tools/make_samples.py          现场一天的数据 → eval 样本 JSONL
tools/compare_v1.py            eval 逐行结果与 xyz-studio-max 回放输出逐帧对比
```

## 回放现场数据

现场按天落盘：`<日期>/<相机SN>/` 下每帧有 `*_aligned_depth.png`、`*_camera.json`；`<日期>/config/camera/<相机SN>/` 下有同一时间戳的手眼外参。样本逐帧给出深度图路径、内参与相机在世界系的位姿（`tf_world_robot · tf_robot_hand · tf_hand_cam`）。

| 配方 | 相机 |
|---|---|
| 左P | PBA-060 |
| 右P | STJ-032 |
| 左AL | A330MM014010068 |
| 右AL | A330MM014010022 |

```powershell
python tools/make_samples.py <数据>/20261022 PBA-060 --out lp.jsonl
lyflow eval graphs/hole.lyflow.json --samples lp.jsonl --recipe graphs/hole.recipes/左P.lyflow-recipe.json `
  --emit outputs.pose --metric nodes.n_check.cloud.elementCount --jobs 8 > rows.jsonl
python tools/compare_v1.py rows.jsonl <回放分析>/r3/wh_20261022_LP_hflt2/runs/hflt2
```

AL330 每台车第一拍按现场约定弃用，用 `--frames` 传入只含第二拍及以后的时间戳列表。
