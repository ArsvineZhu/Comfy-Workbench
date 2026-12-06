# Comfy Workbench 仓库索引

Comfy Workbench 采用统一控制面与无头 ComfyUI 执行架构，前端工作台分为 **Studio** 与 **Hub** 两部分：核心 CLI 与云端部署位于 `src/comfy_kit/`，工作台控制面位于 `src/comfy_studio/`，统一前端与 Tauri 壳位于 `apps/desktop/`，无头自定义推理节点位于 `custom_nodes/ComfyUI-Prompt-IDE/`。

## 顶层目录与入口

- [manifest.toml](manifest.toml) — ComfyUI 0.46.0 提交钉住、5 个远端依赖节点提交与 1 个内置节点包（`ComfyUI-Prompt-IDE`）、37 个模型（合计 32.05 GiB，核心组 15.00 GiB）、声明式 `[sync.bundled_nodes]` 清单与云端预热 Profile。
- [local.toml.example](local.toml.example) — 本机配置模板（被 Git 忽略的 `local.toml` 从此复制）。
- [bootstrap.ps1](bootstrap.ps1) / [bootstrap.sh](bootstrap.sh) — 初始化本地运行环境。
- [start.ps1](start.ps1) / [start.sh](start.sh) — 启动本地 ComfyUI 服务。
- [studio.ps1](studio.ps1) / [studio.sh](studio.sh) — 启动 Comfy Workbench 桌面端或浏览器网页模式（`-Web` / `--web`）。
- [workflows/CunnyLite-EX-V1.json](workflows/CunnyLite-EX-V1.json) & [workflows/NoobAI-VPred-V1.json](workflows/NoobAI-VPred-V1.json) — 随仓库分发的两套生产工作流（分别为 9 个与 8 个子图）。
- [data/tags/](data/tags/) & [scripts/build_tag_dictionary.py](scripts/build_tag_dictionary.py) — 15.5 万 Danbooru 双语词库源与 `compact-v1` 构建脚本。
- [docs/comfystudio-architecture.md](docs/comfystudio-architecture.md) — Comfy Workbench（Studio & Hub）统一架构与双端集成设计。
- [docs/agent-workflow.md](docs/agent-workflow.md) — Agent 与开发者的入口、离线验证和模拟环境。

## 运维与云端工具链（`src/comfy_kit/`）

- `cli.py` / `cli_args.py` / `commands.py` — `comfy-kit` 与 `comfy-cloud` 命令解析与本地命令分发。
- `manifest.py` / `types.py` — `manifest.toml` 与 `local.toml` 读取、强类型契约及共享 JSON/TOML 收窄辅助函数。
- `local_env.py` / `bundled_nodes.py` / `workflow_sanitizer.py` — 本地环境管理、声明式内置节点同步、工作流隐私清洗与导出。
- `model_manager.py` / `release_manager.py` / `verifier.py` / `gpu.py` / `host_tools.py` — 模型下载、SHA-256 校验、GitHub Release 发布与宿主验证。
- `cloud/` — Colab 会话调度与 SDK 适配（`colab_sdk_adapter.py`、`colab_runner.py`、`colab_kernel.py`）、部署与同步（`deploy.py`、`syncer.py`、`remote_io.py`、`remote_scripts.py`）、SSH 隧道与公网分享（`ssh_tunnel.py`、`share.py`）及远端脚本 `remote/{setup,fetch_hf_models,nvme_stager,link_and_start}.py`。

## Comfy Workbench 控制面与前端（`src/comfy_studio/` & `apps/desktop/`）

- `src/comfy_studio/{db,paths,settings,tags}.py` — SQLite、控制面路径、工作台偏好和标签规范化的归属。宿主机 TOML 由 `comfy_kit.manifest` 读取，工作台偏好定义在 `src/comfy_studio/settings.json`。
- `src/comfy_studio/services/` — 业务服务层：`lora_workspace.py`、`lora_item_ops.py`、`lora_auto_train.py`、`lora_calibration.py`、`media_nsfw.py`、`compute_manager.py`、`studio_runner.py`。
- `src/comfy_studio/studio/` — Studio 领域与持久化：v2 合集/场景/预设校验（`validation.py`）与存储（`store.py`、`prompt_store.py`）、ComfyUI WebSocket/SSE 事件桥与运行归档（`comfy_bridge.py`）、LiteGraph 编译与工作流模式（`workflows/`）、本地图库/元数据/模型扫描（`media/`）、语义冲突规则/自定义白名单/OpenAI 兼容配词（`intelligence/`）。
- `src/comfy_studio/assets/` — SHA-256 去重资产库（原图、U²-Net 灰度主体蒙版 PNG、标签、Oklab 色板、运行历史与 LoRA 项目索引）。
- `src/comfy_studio/vision/` — 跨平台 ONNX Runtime 适配、PixAI Tagger、U²-Net 主体提取、Oklab 主色聚类、角色特征色提取、水印检测与 NSFW 脱敏守卫。水印检测模型约 10.6 MiB，首次检查时按需下载。
- `src/comfy_studio/lora/` — SDXL LoRA / LoCon 项目工作区、打标、数据集审计、CIELAB 色彩校准、预处理与 Colab 训练编排。
- `src/comfy_studio/api/` & `src/comfy_studio/cli.py` — 精简 HTTP 路由与控制面入口（`/api/studio/*`、`/api/history/*`、`/api/assets/*`、`/api/vision/*`、`/api/lora/*`、`/api/compute/*`）、SSE 实时流 `/api/studio/events` 与浏览器 SPA 静态托管。
- [apps/desktop/](apps/desktop/) — 统一 React 19 + TypeScript + Tailwind CSS v4 + Radix UI 全栈前端（Tauri v2 与 Web 双端共享）：Studio（`src/studio/api.ts`、合集/场景编排、离线双语词典与拼写检查 Web Worker、纯黑实时预览舞台与工作流检查器）、Hub（`src/views/HubShell.tsx`）、统一 HTTP 与领域 API（`src/api/{http,system,vision,history,compute,lora,studioEvents}.ts`）、共享 Hooks（`src/hooks/{useBackendRuntime,useJobPoller,useDebouncedKeepaliveSave,useKeywordSearch}.ts`）、工具层（`src/lib/{nsfw,storage,tagNormalize}.ts`）与前端边界测试（`src/architecture.test.ts`）。

## 无头推理节点包（`custom_nodes/`）

- [custom_nodes/ComfyUI-Prompt-IDE/](custom_nodes/ComfyUI-Prompt-IDE/) — 纯无头推理节点包（7 个 ComfyUI 节点 + `PromptIDEWorkflowModes` `on_prompt` Hook），详见 [Prompt IDE 维护指南](custom_nodes/ComfyUI-Prompt-IDE/AGENTS.md)。

## 测试与仓库治理

- [tests/](tests/) — 运维与云端核心测试、Comfy Workbench 底座与接口单测（含 `test_studio_foundation.py`、`test_studio_unified.py` 等）、模式裁剪一致性单测（`test_workflow_modes_parity.py`）与架构边界 AST 门禁（`test_architecture_boundaries.py`）。
- [scripts/verify_repo.py](scripts/verify_repo.py) — 全仓库一键验收脚本（Ruff、核心/脚本/Prompt-IDE BasedPyright strict、词典构建校验、Python 与 Prompt-IDE 单测、桌面端 Typecheck/Vitest/Knip/Build、文件长度治理）。
- [.config/arsvine-skills/length.toml](.config/arsvine-skills/length.toml) & [.github/workflows/ci.yml](.github/workflows/ci.yml) — 行数门禁与 GitHub Actions CI 配置。
