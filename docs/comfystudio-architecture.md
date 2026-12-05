# Comfy Workbench 统一跨平台架构规格

**Comfy Workbench** 以单一仓库为源码真相源，将创作空间 **Studio** 与运维工坊 **Hub** 统一收拢在同一全栈应用中，既支持 Tauri v2 桌面端，也支持通过 `comfy-studio serve --web --open` 直接在桌面与移动浏览器运行；ComfyUI 本机与 Colab 实例收敛为纯粹的无头执行后端。

## 1. 仓库模块化职责

| 模块 | 职责边界与实现 |
| --- | --- |
| `src/comfy_kit/` | 本地与 Google Colab CLI、37 模型 SHA-256 清单、声明式节点同步、SSH 隧道、Jupyter 内核控制、NVMe 分级预热 |
| `src/comfy_studio/` | 统一 Python 控制平面：唯一 SQLite WAL 入口 `db.py`、`paths.py`、`tags.py`、`services/` 业务编排（LoRA 工作区/校准/自动训练、NSFW 媒体、算力运维、Studio 运行）、`studio/` 合集存储与 ComfyUI WebSocket/SSE 桥接、`assets/` 内容寻址资产库、`vision/` ONNX Runtime 视觉流水线、`lora/` 纯算法与云端训练、精简 `api/` 路由与 Web SPA 静态托管 |
| `apps/desktop/` | 统一 React 19 + TypeScript + Tailwind CSS v4 + Radix UI 全栈前端（同时面向 Tauri v2 与 Web 浏览器），采用 Apple HIG / DESIGN.md / Darwin UI 原语构建 Studio 与 `views/HubShell.tsx` 承载的 Hub 双空间，内含离线双语词典与拼写检查 Web Worker，经 `src/api/{http,system,vision,history,compute,lora,studioEvents}.ts`、`src/studio/api.ts`、`src/hooks/` 与 `src/lib/{nsfw,storage,tagNormalize}.ts` 组织通信与状态 |
| `custom_nodes/ComfyUI-Prompt-IDE/` | 唯一内置的无头推理节点包（7 个 ComfyUI 节点 + `PromptIDEWorkflowModes` `on_prompt` Hook），不含前端代码、Web 资源或提示词数据库 |

## 2. 双运行时与便携存储

- **统一控制面服务**：`StudioServer` 除 JSON/二进制接口外，托管 `apps/desktop/dist/` 作为浏览器的单页应用入口；鉴权支持 Tauri Bearer 令牌、`#token=` 首屏引导、`?token=` HttpOnly Strict Cookie 重定向，以及仅用于 `<img src>` 与 `EventSource` 的媒体/SSE 查询令牌。
- **实时预览与运行归档**：`ComfyEventBridge` 通过标准 ComfyUI HTTP 与 `/ws` 监听执行状态及二进制潜空间预览帧，转为 `/api/studio/events` 的 `event: comfy` SSE 流，并在每次生成结束后自动抓取成图写入 `studio.sqlite3` `runs` 与 `assets`。
- **统一词库管线**：`data/tags/` 经 `scripts/build_tag_dictionary.py` 生成单一 `compact-v1` `apps/desktop/src/studio/integrations/keyword/data/tags.json`，同时供 Studio Web Worker 检索/拼写校验与 Hub 翻译使用；用户白名单以 `studio_data/tags/user_whitelist.csv` 持久化。

## 3. Studio 与 Hub 前端设计系统

- **Apple HIG 材质与层序**：半透明磨砂 `.surface-glass` 严格限定于顶部 44px 导航条、模态框、Popover 快捷面板、下拉/右键菜单与悬浮 `TerminalTray`；内容卡片、词条标签与表单使用高对比实体语义表面；纯黑 `#000000`（`.surface-stage`）专门承托实时预览画布与全屏看图灯箱；数值、步数与计时采用等宽 `tabular-nums`。
- **Studio (`/studio`)**：左侧可折叠合集与场景导航条，中间聚焦三层继承提示词编排、自然语言配词、本地图库与模型触发词库，右侧为纯黑实时预览舞台、`QuickModelPopover` / `QuickParamsPopover` 快捷浮层及可切换的工作流检查器。
- **Hub (`/hub/*`)**：可折叠 212px 源列表边栏组织 **VisionView**（U²-Net/Oklab/Tagger 与一键发送标签到 Studio）、**RunHistoryView**（运行记录对照、词汇 Diff 与在 Studio 中重新打开）、**LoraView**（LoRA/LoCon 数据集、CIELAB 色彩校准与 Colab 训练）、**ComputeView**（Colab/本机节点管理与网页访问入口）。

## 4. 工程门禁与架构边界

- `comfy_kit` 与 `comfy_studio` 严禁导入 `prompt_ide`（工作流模式裁剪一致性由 `tests/test_workflow_modes_parity.py` 保障）；`colab_cli` 仅限 `src/comfy_kit/cloud/colab_sdk_adapter.py` 导入；`sqlite3` 仅限 `src/comfy_studio/db.py` 导入与连接；`local.toml` 解析仅限 `src/comfy_kit/manifest.py` 与 `src/comfy_studio/paths.py`；`src/` 中禁止任何运行期 `ALTER TABLE` / `PRAGMA table_info` 迁移逻辑；纯 `src/comfy_studio/lora/` 算法模块不反向依赖 `comfy_kit`、`api`、`assets` 或 `services`。所有边界由 `tests/test_architecture_boundaries.py` AST 检查强制门禁。
- 核心 Python、全部 `scripts/*.py` 与 `custom_nodes/ComfyUI-Prompt-IDE/` 均须通过严格模式 `basedpyright` 与 `ruff`；前端须通过 `tsc --noEmit`、`vitest run`（含 `apps/desktop/src/architecture.test.ts` 前端依赖/结构门禁）、`knip` 无死代码检查与 `vite build`。
- 文件行数限制配置于 `.config/arsvine-skills/length.toml`，统一由 `scripts/verify_repo.py` 校验。
