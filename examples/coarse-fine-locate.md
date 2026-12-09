# 检测粗定位 + 形状匹配精定位

[coarse-fine-locate.lyflow.json](coarse-fine-locate.lyflow.json) 用检测框限定形状匹配的搜索区域，全部由现有标准算子组合，目标数量可变：

```
io.load_image ─ image.yolox_preprocess ─ ml.onnx_run ─ image.yolox_decode ─ pose.filter(classId)
                                                                                  │ regions
io.load_image(示教图) ─ image.shape_template(roi) ─────────────────────── image.shape_match ─ instances / quality
```

## 准备与运行

模型和公开样图的准备方法见[检测示例](p1-detection-README.md)，只需要 YOLOX-Nano 与 astronaut 图。

```powershell
lyflow validate examples/coarse-fine-locate.lyflow.json
lyflow run examples/coarse-fine-locate.lyflow.json --outputs
```

默认资产是 COCO 模型和公开照片，只用来说明接法。换成自己的工件时覆盖图参数 `imageFile`、`teachFile`、`modelFile`、`targetClass`，并按示教图修改 `teach_roi` 的范围；使用 YOLOv8/11/26 模型时，把三个 yolox 节点换成对应的 yolo 节点。

## 各节点的作用

- `pose.filter(classId)` 只保留目标类别。检测置信度门限在 `image.yolox_decode.scoreThreshold`。
- 筛选后的检测结果直接连到 `image.shape_match` 的 `regions`。匹配逐个检测框搜索：实例中心限定在框内，各框单独提取边缘，开销只与框的面积有关。
- `regionMargin`（默认 16 px）让框外这么多范围内的边缘也参与打分。检测框紧贴物体时，框边附近的轮廓边缘靠它保留下来，按检测框的定位误差选取；设为 0 时只用框内的边缘，覆盖率会下降。
- 每个匹配结果的 `attributes.roiId` 是它所属检测框的 `id`，宿主据此把精定位结果对回检测，取检测的类别和置信度。
- `image.shape_match` 的 `minScore`、`minCoverage`、`maxRmse` 负责拒绝检测器的误检：误检框内找不到满足几何门限的形状时不产生结果。检测框只需要包住目标，不要求框得准。

## 行为边界

- 没有检测结果时，`regions` 是空集合，匹配返回空集合，运行状态仍为成功。需要全图兜底时另接一个不连 `regions` 的 `image.shape_match`，由宿主或 `flow.select` 按检测数量切换；`flow.fallback` 只在上游报错时切换，空集合触发不了它。
- 漏检的目标不会被匹配。检测器的召回率是整条链路的上限，`scoreThreshold` 宜偏低，交给几何门限去拒绝误检。
- 检测的类别不会复制到匹配结果上，按 `attributes.roiId` 回查；一个模板对应一个 `image.shape_match` 节点。
- 本示例的检测框角度恒为 0，角度范围由 `angleMin`/`angleMax` 按图像绝对角度给出。换成旋转框（OBB）检测模型后，把 `angleReference` 设为 `region`，`angleMin`/`angleMax` 就相对各检测框自身的角度，只需覆盖检测的角度误差；旋转框的角度只确定到 180°，工件不对称时再打开 `angleFlip`。
- 多个检测框重叠时，同一个目标可能在几个框里各被找到一次，全部结果一起做 NMS，只留分数最高的一个，它的 `roiId` 指向给出这个结果的那个框。
- 检测在 CPU 上的耗时是固定开销。图小、背景干净、角度范围窄时，全图匹配本身更快，不需要这条链路；它的收益在大图、杂乱背景和宽角度范围下，此时全图匹配的候选峰值可能超过 `maxCandidates`。
