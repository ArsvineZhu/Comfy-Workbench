# Comfy Workbench

Comfy Workbench 是一套面向本地与 Google Colab 的 ComfyUI 统一工作台与 Agent-Native 控制面。界面包含 **Studio**（三层继承提示词编排、155k 双语词典查词与 Lint、实时预览舞台与工作流检查器）与 **Hub**（视觉分析、运行历史回溯、SDXL LoRA / LoCon 训练与算力运维），并随附双生产人像工作流与无头 Prompt IDE 推理节点。

Windows、Linux 与 macOS 共用同一份 [manifest.toml](manifest.toml)，统一记录 ComfyUI 提交、依赖节点、工作流、37 个模型（总计 32.05 GiB，核心组 15.00 GiB）及其 SHA-256 校验信息。完整架构设计见 [docs/architecture-v2.md](docs/architecture-v2.md)。

## 架构概览

- **Rust 核心守护进程（`comfy-workbench-server`）**：模块化单体（`crates/*`），单进程统一托管 SQLite WAL 存储、155k 双语词典、HMAC 签名媒体服务、ComfyUI WebSocket/SSE 桥接、持久化作业调度、Agent 权限与 MCP 服务。
- **原生桌面与浏览器双端界面（`apps/desktop`）**：React 19 + TypeScript + Tauri v2 壳，同一前端同时支持桌面端与 `--web` 浏览器模式。
- **崩溃隔离 Python Worker（`python/workbench_worker`）**：通过 stdio JSON-RPC 运行 ONNX 视觉打标 / U²-Net 抠图 / YOLO11 水印检测、Oklab 角色特征色提取与 Google Colab 远端调度。
- **无头推理节点包（`custom_nodes/ComfyUI-Prompt-IDE`）**：仅负责 ComfyUI 后端推理与工作流模式裁剪，详情见 [人像生产工作流](custom_nodes/ComfyUI-Prompt-IDE/docs/workflow.md)。

## 快速开始

安装 Git、Rust 工具链（`rustup`）、[uv](https://docs.astral.sh/uv/) 与 Node 24 / pnpm 12 后检出仓库：

```sh
git clone https://github.com/ArsvineZhu/comfy-workbench.git
cd comfy-workbench
```

| 平台 | 准备环境 | 启动本地 ComfyUI | 启动工作台 |
| --- | --- | --- | --- |
| Windows PowerShell | `.\bootstrap.ps1` | `.\start.ps1` | `.\studio.ps1` |
| Linux / macOS | `./bootstrap.sh` | `./start.sh` | `./studio.sh` |

`studio.ps1` / `studio.sh` 常用模式：

```sh
.\studio.ps1 -Dev      # 热重载开发模式（Rust 核心 + Tauri v2 dev）
.\studio.ps1 -Web      # 浏览器网页模式（--web --spa-dir apps/desktop/dist）
./studio.sh --dev      # Linux / macOS 热重载开发模式
./studio.sh --web      # Linux / macOS 浏览器网页模式
```

### 本机配置与接入已有 ComfyUI

`manifest.toml` 的 `[local_defaults]` 与 `[colab_defaults]` 提供共享默认值。如需覆盖本机路径或接入已有 ComfyUI，把 [local.toml.example](local.toml.example) 复制为 `local.toml`（被 Git 忽略）：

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

## `workbench` CLI 与 MCP 接入

`workbench`（`apps/cli`）自动发现当前运行中的守护进程，并全局支持 `--json` 输出：

```sh
workbench health
workbench settings schema
workbench dict search "1girl" --limit 10
workbench dict lint "1girl, solo, blue_eyes"
workbench workflows list
workbench models list
workbench models verify --all
workbench compute status
workbench compute colab-up --gpu L4
workbench jobs list
```

### 让外部 AI Agent 安全接入

Comfy Workbench 对外部 Agent 执行**默认拒绝**与单资源显式授权（`AgentGrant`）。在工作台右上角 **Agent** 菜单或使用 CLI 签发受限令牌（`cw_ag_*`）并授予单个合集、运行记录或 LoRA 工程的可见范围（`metadataOnly` / `safeImagesOnly` / `includeNsfw`）与有效期：

```sh
workbench agent token-mint --name "Claude Code" --capabilities metaRead,sceneRead,scenePropose
workbench agent grant --token-id <id> --kind collection --resource-id <col-id> --access propose --media metadataOnly --ttl 1h
workbench mcp --agent-token cw_ag_<token>
```

也可将支持 Streamable HTTP 的 MCP 客户端直连 `http://127.0.0.1:<port>/mcp`（携带 `Authorization: Bearer cw_ag_<token>`）。Agent 提交的提示词改动会以暂存提案（`AgentProposal`）呈现在 Studio 中，供人工一键应用（支持撤销）或丢弃。

## 视觉分析、LoRA 训练与便携包

- **素材与视觉**：支持导入、粘贴、截图及图库添加；本机提取 Oklab 主体色板与角色特征色，按需下载约 10.6 MiB 的 [YOLO11 水印检测模型](https://huggingface.co/ayan4m1/Watermark-Detection-YOLO11-ONNX)（AGPL-3.0）并在审核确认后用于 LoRA 训练遮罩。
- **SDXL LoRA / LoCon 工坊**：支持增量打标、数据集审计、CIELAB 色彩校准、分块增量同步与后台脱离式 Colab 训练进度追踪。
- **Windows x64 便携包**：在 Windows x64 上运行 `uv run --no-sync python scripts/build_windows_portable.py` 构建，产物位于 `dist/portable/`，解压后运行 `Comfy Workbench.exe`，工作台数据随解压目录保存。

## 从旧版 v1 数据目录迁移

v2 控制面不执行隐式运行时表结构迁移。如需迁移旧版 `studio_data`，在启动 v2 前运行一次性离线导入命令（原目录只读不受修改）：

```sh
workbench import-v1 /path/to/old-studio-data /path/to/new-v2-data --dry-run
workbench import-v1 /path/to/old-studio-data /path/to/new-v2-data
```

## 维护与开发文档

- 仓库结构索引：[INDEX.md](INDEX.md)
- 领域术语表：[GLOSSARY.md](GLOSSARY.md)
- 维护约束与边界：[AGENTS.md](AGENTS.md)
- 开发、验收与 Agent 工作流：[docs/agent-workflow.md](docs/agent-workflow.md)
