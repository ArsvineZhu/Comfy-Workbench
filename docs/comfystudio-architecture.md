# Comfy Workbench 统一跨平台架构规格

**Comfy Workbench** 以单一仓库为源码真相源，将创作空间 **Studio** 与运维工坊 **Hub** 统一收拢在同一全栈应用中，既支持 Tauri v2 桌面端，也支持通过 `comfy-studio serve --web --open` 直接在桌面与移动浏览器运行；ComfyUI 本机与 Colab 实例收敛为纯粹的无头执行后端。

## 1. 仓库模块化职责

| 模块 | 职责边界与实现 |
| --- | --- |
| `src/comfy_kit/` | 本地与 Google Colab CLI、37 模型 SHA-256 清单、声明式节点同步、SSH 隧道、Jupyter 内核控制、NVMe 分级预热 |
| `src/comfy_studio/` | 统一 Python 控制面，负责便携存储与设置、运行归档、算力运维、素材库、视觉分析和 LoRA 训练。HTTP 路由与 CLI 调用同一领域模块。 |
| `apps/desktop/` | 统一 React 19 + TypeScript + Tailwind CSS v4 + Radix UI 全栈前端（同时面向 Tauri v2 与 Web 浏览器），采用 Apple HIG / DESIGN.md / Darwin UI 原语构建 Studio 与 `views/HubShell.tsx` 承载的 Hub 双空间，内含离线双语词典与拼写检查 Web Worker，经 `src/api/{http,system,vision,history,compute,lora,studioEvents}.ts`、`src/studio/api.ts`、`src/hooks/` 与 `src/lib/{nsfw,storage,tagNormalize}.ts` 组织通信与状态 |
| `custom_nodes/ComfyUI-Prompt-IDE/` | 唯一内置的无头推理节点包（7 个 ComfyUI 节点 + `PromptIDEWorkflowModes` `on_prompt` Hook），不含前端代码、Web 资源或提示词数据库 |

## 2. 双运行时与便携存储

- **统一控制面服务**：`StudioServer` 除 JSON/二进制接口外，托管 `apps/desktop/dist/` 作为浏览器的单页应用入口；鉴权支持 Tauri Bearer 令牌、`#token=` 首屏引导、`?token=` HttpOnly Strict Cookie 重定向，以及仅用于 `<img src>` 与 `EventSource` 的媒体/SSE 查询令牌。
- **实时预览与运行归档**。ComfyEventBridge 通过 ComfyUI HTTP 和 `/ws` 处理提交、进度和预览帧，经 SSE 通知桌面与 Web。完成后，控制面并发接收多张产物，按照工作流输出顺序保存素材和运行归档。
- **统一词库管线**：`data/tags/` 经 `scripts/build_tag_dictionary.py` 生成单一 `compact-v1` `apps/desktop/src/studio/integrations/keyword/data/tags.json`，同时供 Studio Web Worker 检索/拼写校验与 Hub 翻译使用；用户白名单以 `studio_data/tags/user_whitelist.csv` 持久化。

## 3. Studio 与 Hub 前端设计系统

- **Apple HIG 材质与层序**：半透明磨砂 `.surface-glass` 严格限定于顶部 44px 导航条、模态框、Popover 快捷面板、下拉/右键菜单与悬浮 `TerminalTray`；内容卡片、词条标签与表单使用高对比实体语义表面；纯黑 `#000000`（`.surface-stage`）专门承托实时预览画布与全屏看图灯箱；数值、步数与计时采用等宽 `tabular-nums`。
- **Studio（`/studio`）**。左侧导航管理合集、场景、文件夹和场景标签。中间承载提示词编排、配词词典、图库和模型库。右侧承载生成预览、参考图、生成档案和工作流检查器。合集设置从合集入口打开。
- **Hub (`/hub/*`)**：可折叠 212px 源列表边栏组织 **VisionView**（U²-Net/Oklab/Tagger、角色特征色与一键发送标签到 Studio）、**RunHistoryView**（运行记录对照、词汇 Diff 与在 Studio 中重新打开）、**LoraView**（LoRA/LoCon 数据集、CIELAB 色彩校准与 Colab 训练）、**ComputeView**（Colab/本机节点管理与网页访问入口）。

## 4. 设置归属与生效时机

| 内容 | 所有者 | 生效 |
| --- | --- | --- |
| 宿主机路径、端口与供应商参数 | `comfy_kit/manifest.py` 读取仓库 `manifest.toml` 和本机 TOML。控制面从同一来源选择本机 ComfyUI。 | 工作台启动时确定便携目录。本机推理路径与端口在刷新环境时重新读取。CLI 每次调用读取当前配置。 |
| 便携数据目录 | `comfy_studio/paths.py` 解析显式 `--data-dir`、`COMFY_STUDIO_DATA_DIR`、`[studio].data_dir`，最后使用默认目录。Tauri 只负责启动进程。 | 工作台启动时。 |
| 持久偏好 | `comfy_studio/settings.json` 定义默认值和选项，Python 与 React 直接使用。控制面在便携目录中保存偏好，桌面端缓存外观用于首屏。 | 从界面保存后即时生效。若桌面与 Web 共用目录，写入时先读取最新偏好，再合并此次修改。 |
| 合集、场景与工作流 | Studio 文档、编译器和工作流目录。 | 编辑或执行时按各自的文档作用域生效。 |

`comfy-studio settings schema` 输出共享定义，适合开发者和 Agent 检查允许值或添加设置。凭据留在使用它们的模块及宿主机配置中。启动引导阶段的日志位于系统临时目录下的 `comfy-workbench-startup-<桌面进程 PID>.log`，服务日志随实际便携数据目录保存为 `backend-stderr.log`。

桌面宿主启动独立的 Python 控制面。控制面绑定回环空闲端口后，通过标准输出发布就绪消息，桌面端据此连接。宿主退出或异常终止后，标准输入关闭，控制面停止接收请求并完成关停。

Windows x64 便携包通过 `uv run --no-sync python scripts/build_windows_portable.py` 构建，在 `dist/portable/` 生成 ZIP。解压后启动 `Comfy Workbench.exe`，便携数据默认保存在同一目录的 `studio_data/`。包内提供独立 Python、锁定的控制面依赖、工作流和字典。ComfyUI 算力与模型仍按本机或云端实例配置。

## 5. 操作路径与刷新

| 操作 | 数据路径与成本 |
| --- | --- |
| 启动、切换工作区 | 先就绪控制面和当前工作区。工作区及各 Hub 页面按需加载。终端任务与实例状态独立更新。 |
| 选择推理实例、恢复隧道 | Studio 探测本机端口和已建立的转发。曾成功连接的 Colab 会话在后台恢复。Hub 算力页按需查询 Colab 会话和配额，两项并行。 |
| 编排、诊断、词典 | 场景编译由本地文档驱动。词典索引在 Worker 中共享。切换场景复用已读基底预设和同一实例的工作流信息。 |
| 参考图、图库、模型 | 以来源、实例与查询条件定位缓存。引用选择器复用列表与缩略图，远端输出共享短期快照，显式刷新绕过快照。 |
| 生成、预览、归档 | 提交前归并本次需要上传的素材，运行中沿同一事件流更新，完成后分批接收产物。画面阶段与主图由工作流输出描述决定。 |
| 单次与合集批量生成 | 共用持久队列。提交时保存目标实例、场景、工作流副本、参数、随机种子和参考图引用。每个推理实例顺序派发，断线或重启后按原任务 ID 对账。 |
| 视觉分析 | 素材内容散列关联标签、蒙版和分析结果。调整分析参数复用已有蒙版。 |
| 运行历史 | 列表读取界面所需的归档字段，跳过工作流文档和原始请求。素材信息成批查询，按归档标识、内容散列、文件路径的顺序匹配历史记录。 |
| LoRA 工坊 | 工程读取一次原始素材清单，沿用文件指纹未变化的散列。项目切换、手动刷新与修改操作共享各自的失效入口。 |
| 本机与云端维护 | Kit CLI 和工作台使用同一份宿主机配置及模型清单。会话、同步与训练各自使用已有作业接口。 |

HTTP 握手后的普通响应提供 `Server-Timing: workbench;dur=…`，覆盖读取请求体、查询、上游等待与序列化。浏览器网络面板可对照总耗时，事件流单独观察事件到达时间。按 [Agent 与开发者工作流](agent-workflow.md) 使用临时目录和模拟 ComfyUI 复现实验。

合集菜单中的批量生成可选场景、查看生成队列、接续待确认的任务和补回缺失产物。取消批次会停止派发待生成的场景，已生成的图片继续回传。每张图片成功落盘即写入运行归档，重开工作台后按归档内容继续。若上游无法确认一笔提交，队列保留原任务 ID 并等待恢复查询。

Studio、素材与视觉和 LoRA 工坊共用原始字节导入。控制面分块接收并计算 SHA-256，归档一次后由各入口按素材标识引用。蒙版独立标识当前内容。参考图使用目标实例的连接池传输，生成产物按原任务逐张回传。

## 6. 工程门禁与架构边界

- `manifest.py` 负责 TOML 加载，`db.py` 负责 SQLite 连接，`colab_sdk_adapter.py` 负责加载 Colab SDK。领域模块通过所属入口获取配置、持久化与计算资源。依赖方向与运行期数据库规则见 [AGENTS.md](../AGENTS.md)。
- 核心 Python、全部 `scripts/*.py` 与 `custom_nodes/ComfyUI-Prompt-IDE/` 均须通过严格模式 `basedpyright` 与 `ruff`；前端须通过 `tsc --noEmit`、`vitest run`（含 `apps/desktop/src/architecture.test.ts` 前端依赖/结构门禁）、`knip` 无死代码检查与 `vite build`。
- 文件行数限制配置于 `.config/arsvine-skills/length.toml`，统一由 `scripts/verify_repo.py` 校验。
