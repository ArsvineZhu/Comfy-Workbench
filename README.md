# Comfy Workbench

Comfy Workbench 是一套面向本地与 Google Colab 的 ComfyUI 统一桌面工作台与 Agent-Native 命令行控制面。界面包含五大工作区（**Studio** 三层继承提示词编排、155k 双语词典查词与 Lint、实时光学揭示预览舞台与工作流检查器；**Runs** 运行历史、阶段对比与节点级错误回溯；**Vision** 视觉分析与水印审核；**LoRA** SDXL LoRA / LoCon 训练工程；**Compute** 本机与 Colab 算力运维），并随附双生产人像工作流与无头 Prompt IDE 推理节点。

Windows、Linux 与 macOS 共用同一份 [manifest.toml](manifest.toml)，统一记录 ComfyUI 0.47.3 提交、依赖节点、工作流、37 个模型（总计 32.05 GiB，核心组 14.63 GiB）及其 SHA-256 校验信息。完整架构规格见 [docs/architecture.md](docs/architecture.md) 与自动生成的 [ARCHITECTURE_MAP.md](ARCHITECTURE_MAP.md)。

## 架构概览

- **Go 模块化单体内核（`internal/*`、`cmd/workbench`、`cmd/desktop`）**：单进程统一托管纯 Go SQLite WAL 存储（`modernc.org/sqlite`）、155k 双语词典、内容寻址素材库、ComfyUI HTTP/WebSocket 桥接、持久化作业引擎、双主体权限与提案审计（`internal/auth`）及 Named Pipe / Unix Domain Socket 本地控制面（零本地 HTTP 服务，零对外网络监听）。
- **Wails v3 原生桌面应用（`cmd/desktop` + `apps/desktop`）**：Windows WebView2 原生窗口与系统托盘通过进程内 `DesktopBridge`（`@wailsio/runtime` RPC + `workbench:event` 事件流 + `/_wb/media/*` 失败关闭媒体处理器）承载 React 19 + TypeScript + Tailwind CSS v4 + Radix UI 界面，单一桌面拓扑、零轮询。
- **崩溃隔离的无状态 Python Worker（`python/workbench_worker`）**：通过 stdio 行分隔 JSON-RPC 2.0 运行 ONNX 视觉打标 / U²-Net 抠图 / YOLO11 水印检测、Oklab 色板与角色特征色提取，以及 Google Colab 远端调度与分块增量传输。
- **无头推理节点包（`custom_nodes/ComfyUI-Prompt-IDE`）**：仅负责 ComfyUI 后端推理与工作流模式裁剪，详情见 [人像生产工作流](custom_nodes/ComfyUI-Prompt-IDE/docs/workflow.md)。

## 快速开始

安装 Git、Go 工具链（Go 1.26+）、[uv](https://docs.astral.sh/uv/) 与 Node 24 / pnpm 12 后检出仓库：

```sh
git clone https://github.com/ArsvineZhu/comfy-workbench.git
cd comfy-workbench
```

| 平台 | 准备环境 | 启动本地 ComfyUI | 启动桌面工作台 |
| --- | --- | --- | --- |
| Windows（双击或命令行） | `bootstrap.cmd` | `start.cmd` | `studio.cmd` |
| Linux / macOS | `./bootstrap.sh` | `./start.sh` | `./studio.sh` |

`bootstrap` / `studio` 常用模式：

```sh
bootstrap.cmd --build  # Windows 同步工具链并编译 workbench.exe 与 comfy-workbench.exe（POSIX 用 ./bootstrap.sh --build）
studio.cmd --dev       # 构建前端并运行 Wails v3 桌面端开发模式（POSIX 用 ./studio.sh --dev）
studio.cmd --background # 以后台系统托盘模式启动桌面宿主
```

### 本机配置与接入已有 ComfyUI

`manifest.toml` 的 `[local_defaults]` 与 `[colab_defaults]` 提供共享默认值，所有可调配置与阈值注册于 [config/registry.toml](config/registry.toml)。如需覆盖本机路径或接入已有 ComfyUI，把 [local.toml.example](local.toml.example) 复制为 `local.toml`（被 Git 忽略）：

```toml
[local]
mode = "existing"
comfy_root = "~/ComfyUI/ComfyUI_windows_portable/ComfyUI"
python_exe = "~/ComfyUI/ComfyUI_windows_portable/python_embeded/python.exe"
```

| 区段 | 常用字段 |
| --- | --- |
| `[local]` | `mode`、`backend`、`listen`、`port`、本机 ComfyUI 与模型路径 |
| `[models]` | Hugging Face 端点 `hf_endpoint` 与可选 `hf_token` |
| `[github]` | 私有 Release 令牌 `token` |
| `[colab]` | `gpu`、`session`、端口、`drive_root`、`staging_root`、`stage_profile`、`stage_source` 与 SSH 配置 |
| `[studio]` | 便携数据目录 `data_dir`（默认仓库下 `studio_data/`） |

## `workbench` 唯一命令行接口

`workbench`（`cmd/workbench`）是脚本与外部 AI Agent 访问工作台的唯一程序接口，自动通过本地 Named Pipe / Unix Socket 连接或按需拉起宿主，并全局支持 `--json` 输出：

```sh
workbench status
workbench config list
workbench dict search "1girl" --limit 10
workbench dict lint "1girl, solo, blue_eyes"
workbench workflows list
workbench models list
workbench models verify --all
workbench compute status
workbench compute colab up --gpu L4
workbench job list
```

### 让外部 AI Agent 安全接入

Comfy Workbench 对外部 Agent 执行**默认拒绝**与显式授权（`GrantSpec`）。在工作台右上角 **Agent** 菜单或使用 Owner CLI 签发受限令牌（`cw_ag_*`），按权限域（`collections`、`runs`、`assets`、`lora`、`compute` 等）与图像可见策略（`none` / `safe_images` / `all_images`）限定范围与有效期：

```sh
workbench auth token create --name "Claude Code" --scope selected --perm collections=write --images none --resource collection:<col-id> --ttl 1h
workbench --token cw_ag_<token> collections list --json
```

外部 Agent 对受提案保护资源的写入会自动拦截为暂存提案（`Proposal`），呈现在 Studio 顶部供用户对比差异后一键合并或拒绝。

## 视觉分析、LoRA 训练与便携包

- **素材与视觉**：支持导入、粘贴与运行归档去重；本机提取 Oklab 主体色板与角色特征色，按需下载约 10.6 MiB 的 [YOLO11 水印检测模型](https://huggingface.co/ayan4m1/Watermark-Detection-YOLO11-ONNX)（AGPL-3.0）并在审核确认后用于 LoRA 训练遮罩；未知安全等级的图像在界面与代理通道中均执行**失败关闭（Fail-Closed）**遮蔽。
- **SDXL LoRA / LoCon 工坊**：支持增量打标、数据集审计、CIELAB 色彩校准、分块增量同步与后台脱离式 Colab 训练进度追踪。
- **Windows x64 便携包**：运行 `python3 scripts/build_windows_portable.py` 交叉编译 `workbench.exe`、`comfy-workbench.exe` 与前端静态包并生成 `BUILD_MANIFEST.json`（由 `python3 scripts/verify_artifact.py` 校验 SHA-256 完整性与零版本字段卫生），产物位于 `dist/portable/`。

## 维护与开发文档

- 仓库结构索引：[INDEX.md](INDEX.md)
- 自动生成拓扑图谱：[ARCHITECTURE_MAP.md](ARCHITECTURE_MAP.md)
- 领域术语表：[GLOSSARY.md](GLOSSARY.md)
- 维护约束与边界：[AGENTS.md](AGENTS.md)
- 开发、验收与 Agent 工作流：[docs/agent-workflow.md](docs/agent-workflow.md)
