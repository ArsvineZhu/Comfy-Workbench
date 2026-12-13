# Comfy Workbench 仓库索引

Comfy Workbench 采用 **Modular Monolith Rust Core + 崩溃隔离 Python Worker + React 19 / Tauri v2 桌面与 Web 双端界面 + 无头 ComfyUI 节点包** 架构，工作台界面分为 **Studio**（创作编排）与 **Hub**（视觉分析、历史回溯、LoRA 训练与算力运维）。详细架构见 [docs/architecture.md](docs/architecture.md)。

## 顶层配置与入口脚本

- [Cargo.toml](Cargo.toml) & [pnpm-workspace.yaml](pnpm-workspace.yaml) & [pyproject.toml](pyproject.toml) — Rust、TypeScript/pnpm 与 Python/uv 三端工作区清单。
- [justfile](justfile) — 跨平台开发与验收任务入口（`just check`、`just verify`、`just verify-json`、`just hygiene`、`just contracts-update`、`just dict-build`、`just index`）。
- [manifest.toml](manifest.toml) — ComfyUI 0.47.3 提交钉住、远端依赖节点提交与内置节点包（`ComfyUI-Prompt-IDE`）、37 个模型清单（总计 32.05 GiB，核心组 14.63 GiB / 22 个模型）、声明式 `[sync.bundled_nodes]` 规则与云端预热 Profile。
- [config/settings.json](config/settings.json) — 工作台偏好元数据与默认值的单一真相源（由 Rust 核心加载校验并通过 `/api/settings/schema` 驱动前端）。
- [local.toml.example](local.toml.example) — 宿主机本机配置模板（Git 忽略的 `local.toml` 从此复制）。
- [bootstrap.cmd](bootstrap.cmd) / [bootstrap.sh](bootstrap.sh) — 安装并校验 Rust、uv/Python 与 pnpm 本地开发环境（支持 `--build` 编译二进制，透传至 [scripts/launch.py](scripts/launch.py)）。
- [start.cmd](start.cmd) / [start.sh](start.sh) — 启动本地 ComfyUI 推理后端（透传至 [scripts/launch.py](scripts/launch.py)）。
- [studio.cmd](studio.cmd) / [studio.sh](studio.sh) — 启动桌面端、热重载开发模式（`--dev`）、浏览器网页模式（`--web`）或转发 `workbench` CLI 命令（透传至 [scripts/launch.py](scripts/launch.py)）。
- [workflows/CunnyLite-EX-V1.json](workflows/CunnyLite-EX-V1.json) & [workflows/NoobAI-VPred-V1.json](workflows/NoobAI-VPred-V1.json) — 随仓库分发的两套生产工作流。
- [data/tags/](data/tags/) — 15.5 万 Danbooru 双语词库源文件与预编译压缩二进制索引 [dictionary.wbdict.zst](data/tags/dictionary.wbdict.zst)。

## Rust Core（`crates/`）

- [crates/contracts/](crates/contracts/) — API、SSE 领域事件、Worker RPC、Agent 鉴权与业务 DTO 单一定义，由 `ts-rs` 与 `schemars` 自动导出 TS 类型和 JSON Schema。
- [crates/platform/](crates/platform/) — 底座设施：配置与单实例锁（`config/`）、SQLite WAL 存储 `StudioStore`（`store/`）、事件总线 `EventBus`（`events/`）、持久化作业调度 `JobScheduler`（`jobs/`）、隔离 HTTP 客户端 `NetworkHub`（`network/`）、进程监督 `ProcessSupervisor`（`process/`）、密钥存储 `SecretStore`（`secrets/`）、流式传输 `TransferEngine`（`transfer/`）与安全文件辅助（`files/`）。
- [crates/auth/](crates/auth/) — `AuthService`（`Principal::Owner` / `Principal::Agent` 令牌、默认拒绝的 `AgentGrant`、`AgentProposal`、审计日志）与 `MediaUrlSigner`（HMAC-SHA256 签名媒体 URL）。
- [crates/dictionary/](crates/dictionary/) — `DictionaryIndex` 与 `workbench-dict-build` 编译器，负责 155k 双语词库加载、前缀/模糊搜索、查译与规则 Lint。
- [crates/assets/](crates/assets/) — `AssetService` 内容寻址素材库（SHA-256 去重原图、缩略图、主体蒙版、标签与 NSFW 裁决存储）。
- [crates/models/](crates/models/) — `ModelService` 模型状态检查、SHA-256 校验、断点下载、离线导入与节点同步。
- [crates/workflows/](crates/workflows/) — `WorkflowDocumentStore`（合集/场景/预设乐观并发存储）、工作流编译与模式裁剪规格（[node_specs.json](crates/workflows/spec/node_specs.json)、[workflow_modes.json](crates/workflows/spec/workflow_modes.json)）。
- [crates/generation/](crates/generation/) — `GenerationService`、`ComfyClient` 与 `ComfyWsBridge`，负责单次/批量提交、WS 进度与潜空间预览帧桥接及运行归档。
- [crates/compute/](crates/compute/) — `ComputeService`、本地 ComfyUI 启动与探测、`ColabProvider` 及 `SshTunnelManager`。
- [crates/vision/](crates/vision/) — `VisionService`、`VisionWorkerPool` 与 `NsfwScanQueue`，驱动 ONNX/CV 子进程执行打标、主体蒙版、Oklab 色板、角色特征色、水印检测与 NSFW 扫描。
- [crates/training/](crates/training/) — `TrainingService`，管理 SDXL LoRA / LoCon 工程、数据集审计、CIELAB 色彩校准、预处理与 Colab 训练编排。
- [crates/core/](crates/core/) — 组合根 `AppServices` 与 `SettingsService`，统一装配全部领域服务和后台生命周期。
- [crates/mcp/](crates/mcp/) — `WorkbenchMcpServer`（官方 MCP 协议服务端，支持 Stdio 与 Streamable HTTP，复用 `AuthService` 权限与媒体脱敏策略）。
- [crates/api/](crates/api/) — Axum HTTP 路由、Cookie/Bearer 鉴权中间件、HMAC 签名媒体端点、统一 `/api/events` SSE 推送、`/mcp` 挂载与 SPA 静态托管。

## 可执行应用与共享包（`apps/` & `packages/`）

- [apps/server/](apps/server/) — `comfy-workbench-server` 独立控制面守护进程（支持 `--desktop-sidecar`、`--attach-or-spawn`、`--web` 与 `data_dir` 单实例锁）。
- [apps/cli/](apps/cli/) — `workbench` 命令行客户端（`health`、`settings`、`dict`、`workflows`、`runs`、`models`、`compute`、`jobs`、`agent`、`mcp`，全局支持 `--json`）。
- [apps/desktop/](apps/desktop/) — React 19 + TypeScript + Tailwind CSS v4 + Radix UI 桌面与浏览器共享前端（Studio、Hub、Agent 访问控制 UI、SSE 驱动状态与前端架构测试 [architecture.test.ts](apps/desktop/tests/architecture.test.ts)）及 Tauri v2 原生壳 [apps/desktop/src-tauri/](apps/desktop/src-tauri/)。
- [packages/protocol/](packages/protocol/) — `@comfy-workbench/protocol` 自动生成的 TypeScript 协议类型与运行时守卫。
- [packages/client/](packages/client/) — `@comfy-workbench/client` 统一 HTTP 客户端、错误规范化与支持 `Last-Event-ID` 续传的 SSE 客户端。

## Python Worker 与无头节点（`python/` & `custom_nodes/`）

- [python/workbench_worker/](python/workbench_worker/) — 崩溃隔离的 stdio JSON-RPC Worker：`vision_worker.py`（ONNX PixAI / U²-Net / YOLO11 水印）、`cv_worker.py`（Oklab 色板与角色特征色提取）、`colab_worker.py`（Colab SDK 适配、远端部署与分块增量同步）；JSON Schema 位于 `python/workbench_worker/schemas/`，单测位于 [python/tests/](python/tests/)。
- [custom_nodes/ComfyUI-Prompt-IDE/](custom_nodes/ComfyUI-Prompt-IDE/) — 纯无头 ComfyUI 推理节点包（7 个推理节点 + `on_prompt` 模式裁剪 Hook），详见 [Prompt IDE 维护指南](custom_nodes/ComfyUI-Prompt-IDE/AGENTS.md)。

## 文档、脚本、端到端与治理（`docs/`、`scripts/`、`tests/`、`e2e/`）

- [docs/architecture.md](docs/architecture.md) — 当前模块化单体架构、Agent 安全模型与协议设计规格。
- [docs/architecture-principles.md](docs/architecture-principles.md) — 与具体技术栈无关的通用架构规范：单态演进与数据、重构验收、唯一命令行、授权模型、五组横切机制、界面与体验、门禁与验证、AI 协作防腐。
- [docs/architecture-refactor-plan.md](docs/architecture-refactor-plan.md) — 代码实证审计、目标架构决策、命令行与授权设计、配置清单与实施次序。
- [docs/superpowers/plans/2026-12-13-roadmap.md](docs/superpowers/plans/2026-12-13-roadmap.md) — 七份实施计划的总索引；计划落地后删除。
- [docs/agent-workflow.md](docs/agent-workflow.md) — 开发者与外部 Agent 的环境准备、校验范围、MCP 接入与合成数据调试指南。
- [scripts/launch.py](scripts/launch.py) — `bootstrap`、`start` 与 `studio` 统一跨平台启动与环境准备入口。
- [scripts/verify_repo.py](scripts/verify_repo.py) — 全仓库分层增量验收入口（`rust`、`contracts`、`dictionary`、`py-worker`、`desktop`、`tauri`、`prompt-ide`、`scripts`、`hygiene`、`length`、`e2e`，支持 `--changed` 与 `--json`）。
- [scripts/build_windows_portable.py](scripts/build_windows_portable.py) — Windows x64 便携包构建脚本。
- [e2e/](e2e/) — 全栈 Playwright 端到端测试套件（服务端 + SPA + CLI + MCP + 隔离模拟器，通过 `just e2e` 运行）。
- [tests/](tests/) — 跨语言模式裁剪一致性测试（[test_workflow_modes_parity.py](tests/test_workflow_modes_parity.py)）、仓库架构边界测试（[test_architecture_boundaries.py](tests/test_architecture_boundaries.py)）、便携构建规格测试（[test_portable_build_spec.py](tests/test_portable_build_spec.py)）与共享黄金用例 [workflow_modes_golden.json](tests/fixtures/workflow_modes_golden.json)。
- [.config/skills/length.toml](.config/skills/length.toml)、[.config/nextest.toml](.config/nextest.toml)、[deny.toml](deny.toml)、[_typos.toml](_typos.toml)、[.oxlintrc.json](.oxlintrc.json) & [.github/workflows/ci.yml](.github/workflows/ci.yml) — 行数门禁、`cargo-nextest`、`cargo-deny`、`typos`、`oxlint` 质量配置与 GitHub Actions CI 工作流。
