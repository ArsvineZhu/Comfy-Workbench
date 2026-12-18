# Comfy Workbench 仓库索引

Comfy Workbench 采用 **Go 模块化单体内核 + Wails v3 / React 19 单一拓扑原生桌面界面 + 崩溃隔离无状态 Python Worker + `workbench` 唯一命令行 + 无头 ComfyUI 节点包** 架构。详细设计见 [docs/architecture.md](docs/architecture.md)，精确包与表统计见 [ARCHITECTURE_MAP.md](ARCHITECTURE_MAP.md)。

## 顶层配置与入口脚本

- [go.mod](go.mod)、[pnpm-workspace.yaml](pnpm-workspace.yaml) & [pyproject.toml](pyproject.toml) — Go、TypeScript/pnpm 与 Python/uv 三端工作区清单。
- [justfile](justfile) — 跨平台开发与验收任务入口（`just check`、`just verify`、`just verify-final`、`just contracts-update`、`just go`、`just desktop`、`just py`、`just loc`、`just portable`）。
- [manifest.toml](manifest.toml) — ComfyUI 0.49.2 提交钉住、远端依赖节点与内置节点包（`ComfyUI-Prompt-IDE`）、37 个模型清单（总计 32.05 GiB，核心组 14.63 GiB / 22 个模型）、视觉 ONNX 模型校验与 `[sync.bundled_nodes]` 同步规则。
- [config/registry.toml](config/registry.toml) — 所有配置项、边界、阈值、超时与重载语义的单一真相源（由 `tools/configgen` 生成强类型 Go 访问器并通过 `config.*` 操作驱动前端设置面板）。
- [local.toml.example](local.toml.example) — 宿主机本机配置模板（Git 忽略的 `local.toml` 从此复制）。
- [bootstrap.cmd](bootstrap.cmd) / [bootstrap.sh](bootstrap.sh)、[start.cmd](start.cmd) / [start.sh](start.sh)、[studio.cmd](studio.cmd) / [studio.sh](studio.sh) — ≤25 行的薄启动脚本，统一转发至 [scripts/launch.py](scripts/launch.py)。
- [workflows/CunnyLite-EX-V1.json](workflows/CunnyLite-EX-V1.json) & [workflows/NoobAI-VPred-V1.json](workflows/NoobAI-VPred-V1.json) — 随仓库分发的两套生产人像工作流。
- [data/tags/](data/tags/)、`data/vision/`、`data/training/` — 15.5 万 Danbooru 双语词库种子、视觉标签映射与训练预设数据。

## Go 内核、领域与入口（`cmd/`、`internal/`、`tools/`）

- [cmd/workbench/](cmd/workbench/) — `workbench` 唯一命令行入口（连接或按需拉起宿主进程，全局支持 `--json`）。
- [cmd/desktop/](cmd/desktop/) — `comfy-workbench` Wails v3 原生桌面可执行入口（Windows WebView2 窗口、单实例锁、系统托盘与 `main.DesktopBridge` 4 方法最小权限绑定）。
- [internal/contract/](internal/contract/) — 跨层共享 DTO、错误码、构建戳 `Build`、事件联合体与本地管道帧定义。
- [internal/diag/](internal/diag/) — `Trace` 上下文传播、结构化 JSONL 诊断流与双平面 `APIError` 投影。
- [internal/store/](internal/store/) — 纯 Go SQLite WAL 读写池（`DB` / 单写协程 `WritePool`）、28 张单态表片段装配与内容寻址 `Blobs` 存储。
- [internal/config/](internal/config/) — `registry.toml` + `manifest.toml` + `local.toml` 分层加载、校验与热更新句柄。
- [internal/external/](internal/external/) — 受控子进程监督、行分隔 stdio JSON-RPC 客户端、断点续传下载器、系统密钥环、本地 Named Pipe / Unix Socket 与 `127.0.0.1` SSH 隧道。
- [internal/work/](internal/work/) — 持久化后台作业引擎（排队、取消、交互输入 `waiting_input`、风险审批 `awaiting_approval` 与实时输出流）。
- [internal/auth/](internal/auth/) — `Owner` / `Agent` 双主体鉴权、`cw_ag_*` 令牌、`GrantSpec` 默认拒绝校验、`Proposal` 提案暂存/合并与审计日志。
- [internal/catalog/](internal/catalog/) — 144 个操作的统一注册表、权限/提案拦截分发器、领域事件总线与媒体字节门禁。
- [internal/adapter/](internal/adapter/) — 外部协议适配器：`comfyui`（HTTP + WebSocket）、`colab`（`colab_worker` RPC）、`visionworker`（`vision_worker` / `cv_worker` RPC）与 `llm`（OpenAI 兼容补全）。
- [internal/domain/](internal/domain/) — 8 个彼此零交叉导入的业务领域：`dictionary`、`assets`、`models`、`workflows`、`generation`、`compute`、`vision`、`training`。
- [internal/host/](internal/host/) — 组合根启动（`boot.go`、`wire.go`、`domains.go`）、本地管道会话服务（`serve.go`）与 Wails 桌面桥接及失败关闭媒体处理器（`wails.go`）。
- [internal/cli/](internal/cli/) — `workbench` CLI 命令树解析、管道客户端与人类可读 / `--json` 输出渲染。
- [tools/configgen/](tools/configgen/)、[tools/contractgen/](tools/contractgen/) & [tools/archgate/](tools/archgate/) — 配置代码生成器、TypeScript / JSON Schema 契约导出器与 `AG-01`..`AG-09` AST 架构门禁。

## 桌面前端与协议包（`apps/desktop/` & `packages/protocol/`）

- [packages/protocol/](packages/protocol/) — `@comfy-workbench/protocol` 自动生成的 TypeScript 契约类型与 144 个操作输入输出映射。
- [apps/desktop/](apps/desktop/) — React 19 + TypeScript + Vite 8 + Tailwind CSS v4 + Radix UI 桌面前端：`src/infra/`（唯一 Wails IPC 封装 `ipc.ts`、事件驱动 TanStack Query 同步、双语 i18n）、`src/ui/`（失败关闭 `SafeImage`、折射 `GlassSurface`、支持 `prefers-reduced-motion` 单帧渲染的 `HalftoneSurface` 与 `OpticalRevealCanvas`）、`src/domains/{studio,runs,vision,lora,compute,settings,agent}/`、`src/styles/`（`@layer` 样式分层）与前端测试 `apps/desktop/tests/`。

## Python Worker、无头节点、脚本与测试（`python/`、`custom_nodes/`、`scripts/`、`tests/`）

- [python/workbench_worker/](python/workbench_worker/) — 无状态 stdio JSON-RPC Worker（`vision_worker.py`、`cv_worker.py`、`colab_worker.py`）、自动生成 JSON Schema（`schemas/`）与单测 [python/tests/](python/tests/)。
- [custom_nodes/ComfyUI-Prompt-IDE/](custom_nodes/ComfyUI-Prompt-IDE/) — 纯无头 ComfyUI 推理节点包（7 个推理节点 + `on_prompt` 模式裁剪 Hook），详见 [Prompt IDE 维护指南](custom_nodes/ComfyUI-Prompt-IDE/AGENTS.md)。
- [scripts/](scripts/) — 统一启动器 [launch.py](scripts/launch.py)、全仓门禁 [verify_repo.py](scripts/verify_repo.py)、代码量与测试比预算门禁 [loc.py](scripts/loc.py)（配置见 [tools/loc-budget.toml](tools/loc-budget.toml)）、拓扑生成 [gen_architecture_map.py](scripts/gen_architecture_map.py)、Windows 便携包构建 [build_windows_portable.py](scripts/build_windows_portable.py)、产物校验 [verify_artifact.py](scripts/verify_artifact.py) 以及视觉与桌面 CDP 冒烟脚本。
- [tests/](tests/) — Go 内核与领域测试（`tests/kernel/*`，含 `desktop` 桥接与媒体头测试）、端到端集成测试（`tests/e2e/*`）、本地模拟器（`tests/sim/*`）以及架构边界、LOC 门禁、工作流模式一致性与便携包测试。
