# Windows 与 Linux 运行库和公共工具发行

[文档首页](../README.md) · [快速开始](../getting-started.md) · [测试地图](../testing.md)

## 下载与版本

工具版本取自 [package.json](../../package.json) 的 `version`，该工具固定使用的引擎版本取自 `lyflowEngineVersion`。每个[引擎版本锁](../../packaging/engine-releases/)记录原生 SDK、runtime ZIP 和 NuGet 原包的 Release 下载地址、SHA-256、引擎仓及精确修订。Rust 客户端按主、次版本检查 ABI。补丁级工具更新可继续依赖原有的已发布引擎。

| 下载项 | 版本与用途 |
| --- | --- |
| `lyflow-sdk-win-x64-vT.zip` | 完整 SDK，按工具版本 T 命名。包含锁定的原生 SDK 及公共仓编译的 Release CLI，解压后直接运行 `bin/lyflow.exe`；MCP 服务是它的子命令 `lyflow mcp`（见 [MCP 服务](../mcp.md)）。 |
| `lyflow-editor-vT.tgz` | 同版 `@lyflow/editor` TypeScript 源码包。React 宿主按 tarball 依赖安装并编译。共享可视化实现随包提供，React 等 peer 依赖由宿主提供。使用编辑器的浏览器宿主也须显式安装 `@tauri-apps/api@^2`，使 TypeScript 和打包器能解析编辑器入口导出的传输模块。详见[嵌入指南](../embedding.md)。 |
| `lyflow-runtime.json` | 完整 SDK 内 `bin/lyflow-runtime.json` 的独立副本。包含实际加载的引擎版本 E、ABI、修订、算子及依赖。 |
| `lyflow-native-sdk-win-x64-vE.zip` | 原生 SDK，按引擎版本 E 命名，含 C/C++17 头文件、库、CMake 配置、schema、算子 manifest、Python worker 和示例。 |
| `lyflow-runtime-win-x64-vE.zip` | 供宿主部署的 Windows x64 运行库、依赖、清单与许可证。 |
| `LyFlow.Runtime.win-x64.E.nupkg` | 运行库 NuGet 原包，原生文件位于 `runtimes/win-x64/native/`。GitHub Packages 保留同一份原始字节。 |
| `lyflow-onnxruntime-cuda12-win-x64-vE.zip` | 可选。带 CUDA 与 TensorRT 执行后端的 ONNX Runtime 及其许可证，用来替换运行库里的 CPU 版，见 [GPU 推理](#gpu-推理)。只在引擎资产 Release `engine-assets-vE` 里提供，引擎 2.0.11 起有。 |

工具与新引擎同步发布时，完整 SDK 和锁定的原包位于同一个公开 [GitHub Release](https://github.com/JadeWithinInk/lyFlow/releases)。只更新工具时，工具 Release 提供完整 SDK、各平台清单、编辑器和对应引擎 Release 的链接。

## Linux CPU 与 RKNN

在工具版本的 [Release](https://github.com/JadeWithinInk/lyFlow/releases/latest) 中按平台选择完整 SDK。Ubuntu 24.04 x64 和 ARM64 的 CPU 包分别使用 `linux-x64` 和 `linux-arm64`。RK3576、RK3588 和 RV1126B 的 64 位 Linux 系统需要 NPU 推理时，选择 `linux-arm64-rknn`。例如 2.0.16 的 NPU 完整包是 `lyflow-sdk-linux-arm64-rknn-v2.0.16.tar.gz`。

**从 2.0.15 升级 RKNN 包**　RK3588 实测发现，2.0.15 对要求 NHWC 的模型也按 NCHW 提交四维输入。使用 `librknnrt.so` 2.3.2 时，推理可能报告成功但输出全零。换用 2.5.0 后，输入宽度小于实际行步长时仍可能错行，例如宽度为 12、行步长为 16 个像素的模型。

请升级至 2.0.16 完整 SDK。图中仍传入 NCHW 张量，引擎会按模型要求重排为紧密排列的 NHWC 数据，无需手动补齐每行。部署前用同一组输入对照 NPU 输出与原始 ONNX 模型的 CPU 输出，检查误差是否在模型允许范围内。暂时无法升级时可使用 `linux-arm64` CPU 包运行原始 ONNX 模型。

| 文件 | 用途 |
| --- | --- |
| `lyflow-native-sdk-<平台>-vE.tar.gz` | 原生 C++ SDK，含对应后端的运行库与配套依赖 |
| `lyflow-runtime-<平台>-vE.tar.gz` | 供宿主部署，根目录含 `liblyflow_core.so` |
| `lyflow-sdk-<平台>-vT.tar.gz` | 完整 SDK，解压后执行 `bin/lyflow info` 或 `bin/lyflow mcp` |
| `lyflow-runtime-<平台>.json` | 对应 SDK 内 `bin/lyflow-runtime.json` 的独立副本 |

在对应架构的 Ubuntu 24.04 上安装 PowerShell 7、Rust 工具链、Python 3.12、GNU tar、CMake、Ninja、binutils 和 C++17 编译器。以下命令会校验锁定原包、构建无桌面依赖的 CLI，并在新目录中复验解压后的完整 SDK。

```sh
python -m pip install -r scripts/requirements.txt
pwsh -NoProfile -File scripts/package-tools.ps1 -OutputDir build/linux-tools
pwsh -NoProfile -File tests/release/test-public-tools.ps1 -AssetsDir build/linux-tools
```

默认选择本机架构的 CPU 包。在 ARM64 主机上组装和验收 RKNN 包时，两步都显式选择 RKNN。两种 ARM64 完整包从同一工具修订编译 CLI，使用各自锁定的原生 SDK。

```sh
pwsh -NoProfile -File scripts/package-tools.ps1 -Platform linux-arm64-rknn -OutputDir build/rknn-tools
pwsh -NoProfile -File tests/release/test-public-tools.ps1 -Platform linux-arm64-rknn -AssetsDir build/rknn-tools
```

目标机应保留解包后的相对符号链接，并提供兼容的 glibc、libstdc++ 和 libgcc。RKNN 包内的 `docs/rknn.md` 和 `scripts/convert-rknn.py` 说明如何准备模型。板端另需匹配的 Rockchip NPU 驱动、`librknnrt.so` 和对应芯片的模型。CI 在 Ubuntu 24.04 x64 上通过 QEMU 验证 ARM64 SDK 的加载、CLI、MCP 与宿主集成。实际推理、准确率和耗时需逐板验证。Linux 包不含桌面应用。

从引擎 2.0.15 起，`engine-assets-vE` 应包含与 Windows 同一修订的三份 Linux 原生 SDK 和三份 runtime。正式锁顶层分别包含 `linux-x64`、`linux-arm64` 和 `linux-arm64-rknn`，每项的 `sdk`、`runtime` 各记录永久下载地址 `url` 和归档 `sha256`。RKNN 项还需设置 `"platform": "linux-arm64"` 和 `"variant": "rknn"`。早期仅含 Windows 或同时含两种 Linux CPU 架构的锁按原范围发布。

原包公开前可用 `-Archive <本地原生 SDK>` 和 `-LockFile <临时锁>` 组装，验收时传入同一个 `-LockFile`。临时锁可仅包含目标 Linux 平台及 `schemaVersion`、`engineVersion`、`sourceRevision`、`sourceRepository`，仍校验 SDK 摘要、架构、变体、版本及修订。不要用临时锁替代默认分支上的正式锁。

## GPU 推理

上表前六件带的都是 CPU 版 ONNX Runtime。需要 `ml.onnx_run` 的 `cuda` 或 `tensorrt` 执行后端时，从 `engine-assets-vE` Release 下载同一引擎版本的 `lyflow-onnxruntime-cuda12-win-x64-vE.zip`，解压到 `lyflow_core.dll` 所在目录并覆盖同名文件：完整 SDK 与原生 SDK 是 `bin/`，runtime ZIP 是根目录，宿主是自己的输出目录。`lyflow_core.dll` 不变，换回 CPU 版时从原包恢复 `onnxruntime.dll` 与 `onnxruntime_providers_shared.dll`。

变体包取自官方 `onnxruntime-win-x64-gpu_cuda12` 包，不含 NVIDIA 的库。目标机器需要 NVIDIA 驱动、CUDA 12.8 或更新的 12.x 与 cuDNN 9，`tensorrt` 另需 TensorRT 10，这些库要在 DLL 搜索路径上。缺少时选了 GPU 后端的节点报错并指出缺的库，不会改用 CPU；`executionProvider=cpu` 的图不受影响。TensorRT 安装不完整时 ONNX Runtime 可能直接使进程崩溃而不是返回错误，启用前先确认 TensorRT 自身可用。

变体包不在引擎版本锁里，完整 SDK 的组包、`pnpm sdk:restore` 和发布验收都不下载它；下载后按 Release 页面上该文件的 SHA-256 核对。各后端的行为差异见[检测链分析](../p1-analysis-detection.md#gpu-推理)。

## 本地组包与消费验收

Windows x64 下安装 [Rust 和 Node.js 开发环境](../getting-started.md)，使用 PowerShell 7。脚本从公开 Release 恢复 SDK，校验归档 SHA-256、正式构建标记、版本及修订，然后构建 CLI、运行随包示例并打包编辑器。输出目录须为新路径。新组装的 SDK ZIP 使用固定历史时间，跨时区直接解压后也可构建 CMake 示例。恢复早期原生包时，解压脚本会将晚于本机当前时刻的文件时间调至当前时刻。

```powershell
./scripts/package-windows.ps1 -OutputDir build/tool-release
```

新引擎仍处于暂存阶段时，可传 `-Archive <原生 SDK ZIP>` 校验并使用本地原始资产。需要用固定工具 tag 的代码重组缺失下载时，`-SourceRoot <干净工具检出> -ExpectedTag vT` 核对版本、提交和工作树。`-LockFile` 可显式指定该版本的锁文件。已发布文件保持原字节。

在 x64 MSVC 开发环境下验证完整 SDK 和外部 React 宿主。需能使用 CMake、Ninja、dumpbin、Python、npm 及 Chrome 或 Edge。

```powershell
python -m pip install -r scripts/requirements.txt
./tests/release/test-public-tools.ps1 -AssetsDir build/tool-release
```

验收从归档解压到新目录，核对 CLI 实际加载的 DLL，经 stdio 与 `lyflow mcp` 握手并列出工具，再运行 P4/P5、Gap/DTS/Glue、原生帧录制回放和 Profile 工作流。外部 C++17 宿主通过 `find_package(lyflow … EXACT)` 链接运行，缺失依赖的案例也在隔离目录验证。P4 公共模型按 SDK 随附清单恢复，可通过 `LYFLOW_P4_ASSETS` 指向已有的校验文件。外部 React 项目安装发行 tarball，使用 TypeScript 和 Vite 生成生产构建；浏览器中通过 HTTP 打开、运行 SDK 内的示例图。客户数据、设备和生产节拍由实际宿主验收。

## 发布步骤

1. 在[引擎仓](https://github.com/STL-TECHNOLOGY/lyflow-engine)构建并验证目标平台的全部原包。新引擎 E 获准分发后，先在工具仓创建独立的 `engine-assets-vE` Release，将各平台原始文件以审核通过的名称上传到草稿。该 tag 可指向工具仓当前的默认分支提交。检查草稿后以正式、非预发布、`--latest=false` 的方式发布。引擎资产 Release 不触发工具发包或 NuGet 推送。
2. 为 E 添加 `packaging/engine-releases/vE.json`。各 URL 填写上一步已发布的永久资产地址。已有 2.0.3 保留原来的 `v2.0.3` 地址。新锁和 `lyflowEngineVersion` 可以在同一工具 PR 中提交。常态 CI 用提交内的锁认证下载 SDK，核验 Release 的正式状态、资产名称与 URL，再验证 SDK 摘要和引擎身份。已复核的锁合入默认分支后，即可发布工具。
3. 同步工具版本 T（各 `package.json`、`bridge/tauri.conf.json` 和根 `Cargo.toml`）和 CHANGELOG。工具 PR 合入后，将工具主线完整提交 SHA 传给私有引擎仓主线的 **Linux full SDK** 工作流。该工作流核对工具主线，运行 `scripts/build-linux-sdks.ps1` 并保存 `linux-verified` 构件。公开仓 PR 不直接使用组织构建机。
4. 从成功的私有任务下载并核对构件摘要。把验收记录 `linux-verification.json`、三份 Linux 完整 SDK 和三份平台清单上传到工具仓草稿，使用 `gh release create vT --draft --target <工具完整提交> <上述七个文件>`。此时保留草稿，先不推送标签。
5. 手动运行工具主线的 [SDK release](../../.github/workflows/release-windows.yml)，核对引擎原包、Linux 草稿摘要和工具修订，验收 Windows SDK 和编辑器。通过后推送同一提交的 `vT` 标签。工作流再次验证草稿，在其中加入 Windows SDK 和编辑器。若工具和引擎同版，还会加入锁定的引擎原包。复核完整资产后正式发布。
6. 正式工具 Release 的发布事件触发 [NuGet 工作流](../../.github/workflows/publish-runtime-nuget.yml)。它从工具 tag 的元数据读取引擎 E，从默认分支取得对应的受信任锁，核验正式发布状态、原包摘要、nuspec 包 ID、版本、引擎仓及修订，再向 [GitHub Packages](https://github.com/JadeWithinInk?tab=packages) 发布 E 的原包。工作流通过 `GITHUB_TOKEN` 读取 Release，并通过仓库密钥 `LYFLOW_NUGET_TOKEN` 向个人包源发布。该密钥使用 `JadeWithinInk` 的 classic PAT，权限为 `write:packages`。工具补丁沿用已发布的 E 时，工作流下载已注册的 nupkg，核对锁内摘要后结束；同步发行的同版重复推送会报错。手动运行时可启用 `verify_published_package`，从现有 NuGet 源下载包并核对 SHA-256。

Linux 正式构建机为 Ubuntu 24.04 x64。安装 `g++-aarch64-linux-gnu`、`qemu-user`，使用仓库锁定的 Rust 工具链及 `aarch64-unknown-linux-gnu` 目标。将 `LYFLOW_ARM64_PYTHON_ROOT` 指向解包的 Ubuntu 24.04 ARM64 Python 3.12 用户空间，包含解释器、标准库及其动态库。统一入口并行构建 x64 和 ARM64 两份 CLI，ARM64 CPU 和 RKNN 共用同一份 ARM64 CLI，各自装入对应的原生 SDK。三套完整 SDK 在独立进程和工作目录中并行验收，全部通过后才生成验收记录。目标 CLI、外部宿主和帧交付的 ctypes 验收使用 QEMU 与 ARM64 运行库。Python worker 通过宿主 Python 3.12 和 NumPy 执行。切换版本时应使用新的输出目录，不复用旧版验收记录。

本地仅验证已发布的 NuGet 原包可执行下列命令，将 `v2.0.6` 换成需要验证的工具 Release tag。

```powershell
./scripts/publish-runtime-nuget.ps1 -Tag v2.0.6 -PackageOnly -OutputDir build/verified-runtime
```

[原生引擎仓](https://github.com/STL-TECHNOLOGY/lyflow-engine)维护原生构建输入、发布组合、C ABI、运行库探针与原生 SDK 验收。历史单仓发行的构建步骤保存在对应的工具 tag 中。

Actions 使用当前仓库的 `contents: read` 权限读取 Release 元数据和资产，下载时只向 GitHub API 提供仓库凭据。
