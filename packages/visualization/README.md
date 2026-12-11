# @lyflow/visualization

编辑器读取结果记录时用到的纯函数，没有渲染器。唯一使用方是 `@lyflow/editor`；编辑器发布包把它连同 `.d.ts` 一起复制进 tarball，宿主不需要单独安装。

- `geometryPaths`：把 `Box2D`、`Line2D`、`Circle2D`、`Point2D` 展开成折线，像素单位的几何不展开。
- `results.js`：`profileDescriptor`、`poseCollection`、`poseGeometry`、`poseScene2D`、`projectedPoseScene`、`cameraProjector`、`cloudGroupPreview`、`maskPreview`、`structuredScene`、`resultSummary`、`asText`。它们只读取 LyFlow 带版本的结果记录，不修改输入；点云组要求真实的 `sourceCloudId` 和确定的采样步长，投影要求相机标定以及帧不同时显式给出的刚体变换，场景、点、成员和像素超出预算时直接报错。

`SceneSpec` 等类型在 `index.d.ts` 中声明。SceneSpec 渲染成 SVG 只在 Rust 实现（`bridge/src/scene/`），编辑器经 transport 调用：Tauri 的 `render_svg` 命令，或 HTTP 的 `POST /lyflow/render`（见 [HTTP 传输契约](../../docs/http-transport.md)）。MCP 出图用同一份实现。

测试：`pnpm --filter @lyflow/visualization test`。身份、单位、畸变、掩码和导出的边界见 [P6 分析](../../docs/p6-analysis-visualization.md)。
