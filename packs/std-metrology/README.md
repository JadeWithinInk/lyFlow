# std-metrology

`std-metrology` 0.6.0 提供公共度量，默认随标准包启用。公开静态计算位于`lyflow::metrology_kernel`；算子负责坐标、来源、参数和诊断。不依赖PCL/OpenCV/ONNX Runtime，既有轮廓分析核仅在编译时使用固定Eigen头文件。

| 算子                          | 定义                                                     |
| ----------------------------- | -------------------------------------------------------- |
| `image.calibrated_distance`   | 平面标定后的物理距离，保持标定帧契约。                   |
| `profile.gap_flush`           | 既有裸云分析线的采样边缘间隙和同横坐标面差。             |
| `metrology.profile_gap_flush` | 原生Profile拟合统计的采样边缘间隙/右减左面差。           |
| `metrology.signed_point_line` | 同空间点线的有符号距离与垂足。                           |
| `metrology.flush_point_line`  | 同空间点线面差、补偿及显示几何。                         |
| `metrology.line_angle`        | 直线夹角、方向转角、相对水平或垂直倾角。                 |
| `metrology.step_height`       | 轮廓双窗口或两个已拟合平面的高度差。                     |
| `metrology.circle_gap`        | 圆心连线边界或基准方向切线间隙，保留左右角色和无效语义。 |
| `metrology.point_offset`      | 两轴位移分量及未补偿欧氏距离。                           |

各节点的测量定义不同，不能仅因都返回Measurement而互换。物理输入几何以米存储，毫米偏置及输出单位单独声明；节点按`profile.Geometry.v3`检查frame、plane、handedness，像素不能直接参与物理度量。零位移显示段可以输出，但作为输入几何时按退化线段拒绝。结果不附加业务合格判定。

完整接口、补偿顺序及非法输入变化见[公共Profile算子](../../docs/profile-public-operators.md)和[逐算子审计](../../docs/operator-package-audit.md)。独立静态SDK消费及依赖边界见[公共内核](../../docs/public-kernels.md)。

## 夹角与高度

`metrology.line_angle` 的 `acute`、`obtuse` 返回两直线的较小、较大夹角。`directed` 按 A 到 B 的方向向量计算 (−180°, 180°] 内的转角，+X 转向 +Y 为正，反转拟合线方向会改变结果。`horizontal` 和 `vertical` 只接 A，求无向倾角。两线单位必须一致，提供轮廓几何上下文时应成对连接。可选度或弧度。

`metrology.step_height` 从同一轮廓的两个不相交闭区间取有效观测。`rangeA`、`rangeB` 以米表示，`median` 取中位数，`mean` 取均值，`trimmed_mean` 按 `trimFraction` 从两端各去掉指定比例。`line_fit` 在 `referenceX` 比较两条拟合线，限制最大残差和外推距离。`plane_fit` 改接同一坐标系的 `planeA`、`planeB`，在指定 XY 比较 Z。默认返回 B 减 A 的毫米值，支持绝对值及米制输出。缺测或退化时 `height.ok=false`。角度与高度可直连 `metrology.compare_tolerance`。
