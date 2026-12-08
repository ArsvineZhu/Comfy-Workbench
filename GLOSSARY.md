# Comfy Workbench 术语表

## 工作台与核心运行时（Studio, Hub & Rust Core）

| 术语 | 定义 |
| --- | --- |
| Comfy Workbench | 本项目的统一工作台与控制面，由 **Studio**（提示词编排、实时预览与工作流控制）与 **Hub**（视觉分析、历史回溯、LoRA 训练与算力运维）组成，后端由 Rust 核心守护进程 `comfy-workbench-server` 驱动，前端由 Tauri v2 桌面壳与浏览器 Web SPA 共享。 |
| Studio（创作工作区） | 通过顶部切换或 `/studio` 访问的创作界面，集成三层继承提示词编排、服务端驱动的 155k 双语词典查词与规则 Lint、OpenAI 兼容自然语言配词、纯黑实时预览舞台、工作流检查器与 Agent 提案审阅条。 |
| Hub（工具与算力中心） | 通过 `/hub/{vision,history,lora,compute}` 访问的运维与资产工具中心，集成视觉主体/标签/水印分析、运行历史 Diff 回溯、SDXL LoRA/LoCon 训练与本机/Colab 算力管理。 |
| 合集（PromptCollection） | 一组共用基底预设、工作流与共享提示词的创作场景，保存时通过 `revision` 字段执行乐观并发校验。 |
| 基底预设（PromptBasePreset） | 可在多个合集之间复用的风格、质量与负面提示词定义。 |
| PromptScene & Override | 合集下的具体画面场景；通过 `wardrobeMode`（`inherit` / `patch` / `replace`）与 `suppressedTokenIds` 在不破坏父层的前提下局部覆盖或屏蔽继承词条。 |
| `StudioStore` | `crates/platform/src/store/` 中唯一的 SQLite WAL 存储与 Schema 管理器，承载素材库、运行历史、合集/预设、作业状态、Agent 令牌与审计日志。 |
| `ComfyWsBridge` | `crates/generation/` 中连接 ComfyUI HTTP 与 WebSocket 的异步桥接器，将执行进度与二进制潜空间预览帧实时转为 `EventBus` 事件，并在完成后自动归档产物。 |
| `EventBus` | `crates/platform/src/events/` 中的进程内有序事件总线，通过 `/api/events` SSE（支持 `Last-Event-ID` 断点续传）向所有前端、CLI 与 MCP 订阅者广播状态变更。 |
| `JobScheduler` | `crates/platform/src/jobs/` 中的持久化后台作业调度器，支持排队、取消、交互输入（`WaitingInput`）、Agent 人工审批（`AwaitingApproval`）与日志流式推送。 |
| `dictionary.wbdict.zst` | 位于 `data/tags/dictionary.wbdict.zst` 的 Zstd 压缩二进制双语词库索引，由 `crates/dictionary` 加载并统一服务于前端补全、CLI 与 MCP 查词/Lint。 |
| `workbench-worker` | 位于 `python/workbench_worker/` 的崩溃隔离 Python 子进程集合（`vision_worker.py`、`cv_worker.py`、`colab_worker.py`），通过行分隔 JSON-RPC 2.0 经由 stdio 与 Rust 核心通信。 |
| `workbench import-v1` | `apps/cli` 提供的离线一次性迁移命令，用于将旧版 v1 `studio_data` 目录无损转换到干净的 v2 目标数据目录。 |
| 推理实例 | 可供 Studio 提交生成任务的 ComfyUI 服务地址，由本机运行环境或已建立的 Colab SSH 隧道提供。 |
| 工作台偏好 | 随便携数据目录保存的界面、语言及算力默认选择，选项与默认值定义在 `config/settings.json`。 |
| 宿主机配置 | 当前机器的 ComfyUI 安装位置、端口、数据目录与供应商连接覆盖，保存在被 Git 忽略的 `local.toml`。 |

## Agent-Native 权限与隔离

| 术语 | 定义 |
| --- | --- |
| `Principal::Owner` | 桌面壳、本机 Web 会话与持有 Owner 令牌的本机 CLI 所代表的主体，拥有完整读写与审批权限。 |
| `Principal::Agent` | 外部 AI Agent 使用 `cw_ag_*` 令牌认证后的受限主体，默认拒绝访问一切用户数据，所有操作受能力位、资源授权与审计日志约束。 |
| `AgentGrant` | 针对单个具体资源（`collection` / `scene` / `run` / `asset` / `loraProject`）签发的显式授权记录，指定操作级别（`read` / `propose` / `run`）、媒体可见策略（`MediaPolicy`）及可选有效期（TTL）。 |
| `MediaPolicy` | 资源授权上的图像与标签可见策略：`metadataOnly`（仅元数据、禁止读取图像字节）、`safeImagesOnly`（仅非 NSFW 图像并自动脱敏敏感内容）、`includeNsfw`（允许读取完整图像与标签）。 |
| `AgentProposal` | 外部 Agent 对提示词场景提交的结构化变更提案，暂存在服务端供用户在 Studio 中展开预览、可撤销应用或丢弃，Agent 无法直接覆盖用户原稿。 |
| Signed Media URL | 由 `MediaUrlSigner` 签发的限时 HMAC-SHA256 媒体链接（`/api/media/{blob,thumb,mask}/{sha}`），用于在浏览器与桌面端加载图像而无需在 URL 暴露鉴权令牌。 |

## 无头推理节点（Headless ComfyUI Backend）

| 术语 | 定义 |
| --- | --- |
| ComfyUI-Prompt-IDE (Headless) | 仅在 ComfyUI 后端保留 `PromptIDE`、`PromptIDEWorkflowModes`、`PromptIDEImagePlacement`、`PromptIDEImageDesaturate`、`PromptIDELoraBlockWeight`、`PromptIDESkinLightingGrade`、`PromptIDEStyleRefSanitize` 与 `on_prompt` 工作流模式裁剪 Hook，不承担界面或持久化职责。 |

## Colab 运行、资产与 LoRA 训练

| 术语 | 定义 |
| --- | --- |
| Colab 会话 | Google Colab 分配的计算环境；连接 SSH 隧道后，其中启动的 ComfyUI 才成为本机可达的推理实例。 |
| NVMe Stager（预热器） | `python/workbench_worker/colab/remote/nvme_stager.py` 后台协程，按软链优先级将当前 Profile 模型预热至 Colab 本地 `/content/models_nvme`。 |
| Stage Profile | `manifest.toml` 定义的预热模型范围：`cunnylite`、`cunnylite-min`、`noobai`、`all`、`none`。 |
| Stage Source | 云端预热源路由策略：`auto` 优先 HuggingFace 直拉公开大模型、Drive/Release 补私有权重；也可固定 `drive` 或 `hf`。 |
| `studio_data` | 便携数据目录（可通过 `[studio].data_dir` 或 `--data-dir` 覆盖），集中保存 `studio.sqlite3`、素材 Blob、U²-Net 蒙版缓存（`assets/masks/`）、缩略图缓存与 LoRA 工程数据。 |
| 素材（Asset） | 由内容 SHA-256 标识的去重媒体对象，可在参考图、运行归档、视觉分析与 LoRA 工程之间共享引用。 |
| 水印候选区域 | 本机 YOLO11 检测器建议检查的区域；经用户确认并保存后，作为 LoRA 训练遮罩生效。 |
| Detached Colab Training | 通过 `train.pid` / `train.log` / `train.exit` 脱离本地进程在 Colab 后台独立运行的训练任务，由服务端解析进度并通过 SSE 实时推送至悬浮 `TerminalTray`。 |
| Subject Mask Cache | 保存在 `assets/masks/{sha}.png` 的 8 位灰度 U²-Net 显著性蒙版，支持前端 `VisionSubjectCanvas` 实时阈值抠图与快速重算 Oklab 色板。 |
| LoRA / LoCon | 两类 SDXL 微调预设；`lora` 仅作用于注意力线性层，`locon` 额外涵盖卷积层，均通过 `sdxl_train_network.py` 与 LyCORIS 运行。 |
