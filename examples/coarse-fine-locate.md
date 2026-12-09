# 检测粗定位 + 形状匹配精定位

[coarse-fine-locate.lyflow.json](coarse-fine-locate.lyflow.json) 用检测框限定形状匹配的搜索区域，全部由现有标准算子组合，目标数量可变：

```
io.load_image ─ image.yolox_preprocess ─ ml.onnx_run ─ image.yolox_decode
              ─ pose.filter(classId) ─ image.instances_mask ─ image.instances_morphology(dilate)
                                                                        │ mask
io.load_image(示教图) ─ image.shape_template(roi) ───────────── image.shape_match ─ instances / quality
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
- `image.instances_mask` 把全部检测框画成一张 u8 掩膜，`image.instances_morphology` 按 `kernel` 外扩。掩膜同时限定匹配中心和参与打分的场景边缘，检测框紧贴物体时必须外扩，否则框边附近的边缘被裁掉、覆盖率下降。外扩量由核尺寸 `kernel`（最大 63）决定，按检测框的定位误差选取。
- `image.shape_match` 的 `minScore`、`minCoverage`、`maxRmse` 负责拒绝检测器的误检：误检框内找不到满足几何门限的形状时不产生结果。检测框只需要包住目标，不要求框得准。

## 行为边界

- 没有检测结果时，掩膜全零，匹配返回空集合，运行状态仍为成功。需要全图兜底时另接一个不带掩膜的 `image.shape_match`，由宿主或 `flow.select` 按检测数量切换；`flow.fallback` 只在上游报错时切换，空集合触发不了它。
- 漏检的目标不会被匹配。检测器的召回率是整条链路的上限，`scoreThreshold` 宜偏低，交给几何门限去拒绝误检。
- 匹配结果不记录它来自哪个检测框，类别也不会带到匹配结果上；一个模板对应一个 `image.shape_match` 节点。
- 检测框角度恒为 0，不提供角度先验，角度范围仍由 `angleMin`/`angleMax` 决定。
- 检测在 CPU 上的耗时是固定开销。图小、背景干净、角度范围窄时，全图匹配本身更快，不需要这条链路；它的收益在大图、杂乱背景和宽角度范围下，此时全图匹配的候选峰值可能超过 `maxCandidates`。
