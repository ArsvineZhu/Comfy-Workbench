# comfy-kit 仓库索引

本仓库采用三层结构，根目录负责安装与云端部署，内置节点位于 `custom_nodes/`。

## 顶层目录与入口

- [manifest.toml](manifest.toml) — ComfyUI 0.46.0 提交钉住、5 个依赖节点提交与 2 个内置节点目录（FineKnobs、ComfyUI-Prompt-IDE）、37 个模型（合计 32.05 GiB，核心组 15.00 GiB）、同步清单与云端预热 Profile。
- [local.toml.example](local.toml.example) — 本机配置模板（被 Git 忽略的 `local.toml` 从此复制）。
- [bootstrap.ps1](bootstrap.ps1) / [bootstrap.sh](bootstrap.sh) — 初始化本地运行环境。
- [start.ps1](start.ps1) / [start.sh](start.sh) — 启动本地 ComfyUI 服务。
- [studio.ps1](studio.ps1) / [studio.sh](studio.sh) — 启动 ComfyStudio 桌面工作台或 `comfy-studio` CLI。
- [workflows/CunnyLite-EX-V1.json](workflows/CunnyLite-EX-V1.json) — Canonical 生产工作流（含 9 个子图）。
- [docs/comfystudio-architecture.md](docs/comfystudio-architecture.md) — ComfyStudio 跨平台架构与集成设计。

## Kit 核心与云端模块（`src/comfy_kit/`）

- `cli.py` / `cli_args.py` / `commands.py` — `comfy-kit` 与 `comfy-cloud` 命令解析与分发。
- `manifest.py` / `types.py` — `manifest.toml` 读取与强类型定义。
- `local_env.py` / `bundled_nodes.py` / `workflow_sanitizer.py` — 本地环境配置、内置节点同步、工作流剥离与导出。
- `model_manager.py` / `release_manager.py` / `verifier.py` / `gpu.py` / `host_tools.py` — 模型下载、SHA-256 校验、GitHub Release 发布与宿主验证。
- `cloud/cli_cloud.py` / `cloud/colab_runner.py` / `cloud/colab_sdk_adapter.py` / `cloud/colab_kernel.py` / `cloud/remote_io.py` — Colab 会话调度、Jupyter 内核保活与控制、`google-colab-cli` SDK 隔离层及远端输出/传输公共工具。
- `cloud/deploy.py` / `cloud/syncer.py` / `cloud/ssh_tunnel.py` / `cloud/share.py` — Drive 同步、SSH 端口转发与临时链接。
- `cloud/remote_scripts.py` + `cloud/remote/{setup,fetch_hf_models,nvme_stager,link_and_start}.py` — 远端 Colab VM 部署脚本、HF 多流拉取与 NVMe 分级预热。

## ComfyStudio 控制面与桌面应用（`src/comfy_studio/` & `apps/desktop/`）

- `src/comfy_studio/assets/` — SHA-256 去重 SQLite WAL 资产库（原图、U²-Net 灰度主体蒙版 PNG、标签、Oklab 色板、跨实例归档与 Prompt 作品、LoRA 项目索引）。
- `src/comfy_studio/vision/` — 跨平台 ONNX Runtime 适配（DirectML / CoreML / CUDA / CPU）、PixAI Tagger v1.0、U²-Net 主体提取与蒙版持久化、Oklab 主色聚类与中英词典 / NSFW 标注。
- `src/comfy_studio/lora/` — SDXL LoRA / LoCon 项目工作区、增量打标、数据集审计（`audit_data.py` + `audit.py`）、预处理与水印蒙版叠加、训练计划与进度解析（`train_builder.py` / `train_progress.py`）、`colab_ops` / `colab_dataset_sync` / `colab_train_ops` 独立后台训练与分块断点同步。
- `src/comfy_studio/api/` & `src/comfy_studio/cli.py` — 本地回环 HTTP 控制面（`server.py`、`routes_core.py`、`routes_compute.py`、`routes_lora.py`、`lora_workspace.py`、`lora_item_ops.py`、`lora_auto_train.py`、`runtime_bridge.py`、`jobs.py`、`colab_auth.py`、`settings_store.py`）与 `comfy-studio` CLI。
- [apps/desktop/](apps/desktop/) — Tauri v2 原生壳与 React 19 + TypeScript + Tailwind CSS v4 桌面工作台（左侧导航边栏与底部状态栏、多语言 `i18n`、可定制外观色调与正文字体/等宽终端字体、U²-Net 主体预览画布 `VisionSubjectCanvas`、独立可缩放防锁滚悬浮终端 `TerminalTray`）。

## 内置节点包

- [custom_nodes/FineKnobs/](custom_nodes/FineKnobs/) — Precision 滑块与偏移辅助节点（`FineFloat`、`FineShiftImage`）。
- [custom_nodes/ComfyUI-Prompt-IDE/](custom_nodes/ComfyUI-Prompt-IDE/) — 提示词 IDE，详见 [Prompt IDE 维护指南](custom_nodes/ComfyUI-Prompt-IDE/AGENTS.md) 与 [AX 模式操作手册](custom_nodes/ComfyUI-Prompt-IDE/docs/ax-agent-manual.md)。

## 测试与仓库治理

- [tests/](tests/) — Kit 核心测试、Colab 远端脚本单测、ComfyStudio 控制面单测（共享 `_studio_test_helpers.py`）与 [架构边界测试](tests/test_architecture_boundaries.py)。
- [scripts/verify_repo.py](scripts/verify_repo.py) — 全仓库统一验收脚本（Ruff、BasedPyright strict、Kit 单测、Prompt IDE 与桌面端前后端校验、行长检查）。
- [.config/arsvine-skills/length.toml](.config/arsvine-skills/length.toml) — 代码文件长度上限治理配置。
- [.github/workflows/ci.yml](.github/workflows/ci.yml) — GitHub Actions CI 工作流。
- [GLOSSARY.md](GLOSSARY.md) — 核心领域术语表。
