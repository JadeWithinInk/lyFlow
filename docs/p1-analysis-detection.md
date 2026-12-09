# P1 固定模型检测链分析

[补齐计划](operator-completion-plan.md#b05) · [能力对照](operator-coverage.md)

本机参考源码没有 Git 元数据；以下核对当前文件，不能声称等同清单的指定提交。外部源码为 proprietary，仅分析能力、问题与契约，LyFlow 独立实现。

| 外部条目 | 已阅读源码与实际行为 | 问题与 LyFlow 选择 |
|---|---|---|
| Detection2D | `models/Learning/Detection2D.cpp`、同名头文件；连接颜色快照、首个矩形 ROI 和人工辅助工件，调用不可得的 learning bridge 的模型内部实现未在参考仓库提供，不声称复现其专有推理。本轮按实际导出契约提供四个已验证的 CPU 检测配置：

| 模型 | 预处理与固定公开模型签名 | 解码 |
|---|---|---|
| YOLOX-Nano 0.1.1rc0 | BGR float32 NCHW 0..255，416²、右下补 114；`[1,3549,85]` | 步长 8/16/32 网格，objectness×最高类别概率，类别感知 IoU NMS |
| YOLOv8n | RGB float32 NCHW 0..1，640²、居中补 114；`[1,84,8400]` | 已解码 cx/cy/w/h、80 类分数，无 objectness，类别感知 IoU NMS |
| YOLO11n | 同上；`[1,84,8400]` | 同上 |
| YOLO26n | 同上；`[1,300,6]` | 端到端 xyxy/score/class，过滤与排序，避免重复 NMS |

`image.yolox_preprocess → ml.onnx_run(modelContract=yolox-nano-0.1.1rc0) → image.yolox_decode` 对接 YOLOX。`image.yolo_preprocess → ml.onnx_run(modelContract=yolo-detection) → image.yolo_decode` 对接 YOLOv8/11/26；必须同时选择匹配的 modelFamily 与模型文件。新三系列支持显式 `classNames`（1..512 类）及 32 的倍数、32..2048 的静态输入尺寸；`outputFormat=auto` 按系列选择常规或端到端，显式 raw/end2end 可对接对应导出格式。常规输出仅接受 `[1,4+C,N]`，N 为 8/16/32 步长的总锚点数；端到端接受 `[1,N,6]`，1≤N≤4096。模型必须是单输入/输出、静态 float32；动态、FP16、转置检测头和分割需单独适配，不能只换文件假定兼容。旋转框模型见下文。

输出为 `vision.Poses2D.v1`；中心/尺寸为原图像素、类别 ID 为字符串、`pickable=false`，旋转框模型之外角度为 0。真实抓取可用性不能从检测置信度推断。预处理支持 u8 灰度/RGB/RGBA，u16/f32 必须先显式转换；非空 Box2D ROI 向外整数取整且位于图内。映射元数据明确实际 resize 尺寸和 padding，每轴逆映射避免整数取整误差。原图范围遵循 Image.scale 的名义像素范围。

消费者验证所有概率/坐标为有限值、声明的形状、模型标识、元数据维度与实际 letterbox 规则；非法输出报告诊断，无目标输出有效空列表。NMS 的 IoU 使用连续矩形边界，不套用像素格的 `+1` 面积。分数含阈值等号，IoU 严格大于阈值才抑制。候选与结果均有显式上限；输入只读，预处理与后处理支持取消。

后续边界：原生实例分割、可抓区域、多 ROI 批处理、人工工位标注与原 Workspace/Request 协议不在这个固定检测模型切片内，因此两个外部条目继续标为部分覆盖。

## RF-DETR 与 D-FINE

`image.detr_preprocess → ml.onnx_run → image.detr_decode` 对接 RF-DETR 与 D-FINE 官方导出的 ONNX。RF-DETR 的 Nano、Small、Medium、Large 检测模型和 D-FINE 的代码与模型为 Apache-2.0 许可。预处理把裁剪区域直接拉伸到模型输入尺寸，不补边；输出与 YOLO 链相同，是原图像素的 `vision.Poses2D.v1`。两种模型都不做 NMS。

| 模型 | 预处理 | `ml.onnx_run` 契约 | 解码 |
|---|---|---|---|
| RF-DETR | `normalization=imagenet`（默认） | `modelContract=rf-detr`：输入 `[1,3,H,W]`，输出 `dets [1,Q,4]` 与 `labels [1,Q,C]` | `outputFormat=rf-detr`（默认）：sigmoid 后在 Q×C 个分数里按阈值取前若干项 |
| D-FINE | `normalization=none` | `modelContract=d-fine`：输入 `images` 与 `orig_target_sizes`，输出 `labels`、`boxes`、`scores` | `outputFormat=d-fine`：模型内已排序，只按阈值筛选并映射回原图 |

`classNames` 按类别下标排列，空字符串表示该下标没有名称。RF-DETR 的 COCO 预训练权重有 91 个下标（即 COCO 原始类别 id，含空位），是预处理的默认值；自定义训练的 N 类模型填 N 个类别名再加一个空字符串。D-FINE 的类别下标从 0 连续排列，COCO 预训练权重改填 80 项。模型导出步骤、可运行的示例图 `p1-rfdetr-detection.lyflow.json`、`p1-dfine-detection.lyflow.json` 和许可说明在原生 SDK 的 `examples/p1-detection-README.md`。

## 旋转框（OBB）

YOLOv8/11/26 的旋转框模型沿用 `image.yolo_preprocess → ml.onnx_run(modelContract=yolo-detection) → image.yolo_decode`，把预处理的 `outputFormat` 显式设为 `obb`（常规头 `[1,4+C+1,N]`，角度在最后一行）或 `obb-end2end`（端到端 `[1,N,7]`），不能用 `auto`。输出实例的 `angle` 是模型给出的宽边方向（弧度，图像 y 向下的正向旋转），`size` 是该方向上的宽和与之垂直的高。

- 常规头按旋转矩形的精确交并比做 NMS，与 Ultralytics 使用的 ProbIoU 近似在临界重叠处可能取舍不同。
- 旋转框不裁剪：中心落在图像或 ROI 内的整框输出，中心在外的丢弃。
- 模型的角度只覆盖 180°，朝向相差 180° 的两种摆放得到同一个框。需要完整朝向时把检测结果连到 `image.shape_match` 的 `regions`，用 `angleReference=region` 与 `angleFlip` 由形状匹配确定，见[形状匹配](p3-analysis-shape.md#逐区域搜索)。
- 没有随附旋转框的示例模型和示例图，解码按 Ultralytics 导出格式用合成张量验证过，没有用真实旋转框模型验收。

## GPU 推理

`ml.onnx_run` 的 `executionProvider` 默认 `cpu`，可选 `cuda` 或 `tensorrt`，在 `deviceId` 指定的 NVIDIA GPU 上推理；前后处理节点不变。发行的运行库带的是 CPU 版 ONNX Runtime，启用前按[发行说明](deployment/packaging.md#gpu-推理)换上 GPU 版并准备 CUDA 环境。

- 选了 GPU 后端而环境不满足时（运行库不含该后端、CUDA 或 cuDNN 加载失败、`deviceId` 无效）节点报 `bad_param`，不会改用 CPU。
- `cuda` 的输出与 CPU 只差浮点舍入量级。`tensorrt` 更快，由 TensorRT 自选算子实现与精度，输出与 CPU 的差异更大，上线前用自己的数据复核检测结果。
- `tensorrt` 首次建会话要构建引擎，可能耗时数十秒且期间不能取消。`engineCacheDir` 非空时把引擎缓存到该目录，之后只需读缓存；缓存与 GPU 型号、ONNX Runtime 和 TensorRT 版本绑定，更换其一后清空目录。
- CUDA 与 TensorRT 后端在 Linux 的 RTX 5060 上用 RF-DETR、D-FINE 和 YOLOX 验证过；Windows 上的 GPU 推理没有实机验证。

## 固定资产与验证入口

资产版本、来源、长度和许可说明在 [p1-model-assets.json](https://github.com/JadeWithinInk/lyFlow/blob/v2.0.3/packaging/p1-model-assets.json)，通过 [下载脚本](https://github.com/JadeWithinInk/lyFlow/blob/v2.0.3/scripts/fetch-p1-model-assets.py) 准备。脚本不覆盖已有不同内容的文件，下载失败清理本次临时文件。运行库包沿用不包含客户/测试 ONNX 模型的发布规则，模型作为明确版本的外部资产管理；SDK 示例提供准备与运行说明。

- 预处理/后处理的确定性正反例：`packs/std-image/tests/test_detection_p1.cpp`。
- 真实模型（含 RF-DETR Nano 与 D-FINE-N）、公开两图、空背景与三种执行入口：`core/tests/integration/p1_detection.cpp`，显式启用 `LYFLOW_P1_MODEL_TESTS`，资产缺失时失败而不跳过。
- CPU 性能记录使用当前环境与样例，不用 COCO 模型的公开 AP 代替工业现场质量验收。

上游依据：[官方 ONNXRuntime 流程](https://github.com/Megvii-BaseDetection/YOLOX/blob/0.1.1rc0/demo/ONNXRuntime/README.md)、[项目许可证](https://github.com/Megvii-BaseDetection/YOLOX/blob/0.1.1rc0/LICENSE)。测试图来自 scikit-image 固定 v0.22.0 的 NASA Eileen Collins 公有领域图和 Stefan van der Walt 的 CC0 Chelsea 图，许可出处见 [skimage.data](https://scikit-image.org/docs/stable/api/skimage.data.html)。这些是软件链验证数据，不是工业验收集。

YOLOv8n/11n/26n 使用 Ultralytics assets v8.4.0 的官方权重，由 `ultralytics==8.4.21`、`torch==2.10.0`、`onnx==1.17.0` 固定导出（opset17、CPU、静态、float32、不简化）；导出记录保存实际工具版本和签名。Ultralytics 权重/导出工具按上游 AGPL-3.0 或 Enterprise 条款管理，与 YOLOX 的 Apache-2.0 分开列示；不向运行库拼入上游 Python 实现或权重。上游格式说明见 [YOLO26](https://docs.ultralytics.com/models/yolo26/) 与 [导出模式](https://docs.ultralytics.com/modes/export/)。
