# Comfy Workbench 术语表

## 工作台领域（Studio & Hub）

| 术语 | 定义 |
| --- | --- |
| Comfy Workbench | 本项目的统一工作台产品，包含 **Studio**（创作工作区）与 **Hub**（视觉分析、历史回溯、LoRA 训练与算力运维中心）两大部分，共享 Tauri v2 桌面壳、Web SPA 与 `src/comfy_studio/` 控制面。 |
| Studio（创作工作区） | 通过顶部切换或 `/studio` 访问的创作界面，集成三层继承提示词编排、离线双语词典与拼写检查 Web Worker、OpenAI 兼容自然语言配词、纯黑实时预览舞台、快捷模型/参数浮层与工作流检查器。 |
| Hub（工具与算力中心） | 通过 `/hub/{vision,history,lora,compute}` 访问的运维与资产工具中心，集成视觉主体/标签分析、运行历史 Diff 回溯、SDXL LoRA/LoCon 训练与云端算力控制面。 |
| PromptCollection v2 | 结构化提示词合集文档（`kind: "prompt-ide.collection", schemaVersion: 2`），承载共享触发词/画风/角色/常驻服装/负面词、基底预设关联、工作流绑定及多场景列表。 |
| PromptBasePreset v2 | 可在多合集之间复用的基底风格与质量预设（`kind: "prompt-ide.preset", schemaVersion: 2`）。 |
| PromptScene & Override | 合集下的具体画面场景；通过 `wardrobeMode`（`inherit` / `patch` / `replace`）与 `suppressedTokenIds` 在不破坏父层的前提下局部覆盖或屏蔽继承词条。 |
| StudioDb (`src/comfy_studio/db.py`) | 控制面唯一的 SQLite WAL 连接与 Schema 管理器，统一承接资产库、运行历史、Studio 合集与预设持久化。 |
| ComfyEventBridge | 运行于 Python 控制面的 ComfyUI 桥接器，通过 HTTP 与 `websocket-client` 代理请求并将进度与二进制潜空间预览帧实时转为 `/api/studio/events` SSE 事件，同时在完成后自动归档到 `studio.sqlite3`。 |

## 无头推理节点（Headless ComfyUI Backend）

| 术语 | 定义 |
| --- | --- |
| ComfyUI-Prompt-IDE (Headless) | 仅在 ComfyUI 后端保留 `PromptIDE`、`PromptIDEWorkflowModes`、`PromptIDEImagePlacement`、`PromptIDEImageDesaturate`、`PromptIDELoraBlockWeight`、`PromptIDESkinLightingGrade`、`PromptIDEStyleRefSanitize` 与 `on_prompt` 工作流模式裁剪 Hook，不再承担前端界面或存储职责。 |

## Colab 运行与部署

| 术语 | 定义 |
| --- | --- |
| NVMe Stager（预热器） | `src/comfy_kit/cloud/remote/nvme_stager.py` 后台协程，按软链优先级将当前 Profile 模型预热至 Colab 本地 `/content/models_nvme`。 |
| Stage Profile | `manifest.toml` 定义的预热模型范围：`cunnylite`、`cunnylite-min`、`noobai`、`all`、`none`。 |
| Stage Source | 云端预热源路由策略：`auto` 优先 HuggingFace 直拉公开大模型、Drive/Release 补私有权重；也可固定 `drive` 或 `hf`。 |

## 资产与 LoRA 训练

| 术语 | 定义 |
| --- | --- |
| `studio_data` | Comfy Workbench 便携数据目录（可通过 `[studio].data_dir` 或环境变量覆盖），集中保存 `studio.sqlite3`、素材 Blob、U²-Net 蒙版缓存（`assets/masks/`）、自定义词库与白名单（`tags/`）、缩略图缓存、本地模型与 `lora_projects/`。 |
| Detached Colab Training | 通过 `train.pid` / `train.log` / `train.exit` 脱离本地进程在 Colab 后台独立运行训练，由服务端 `train_progress.py` 解析进度并在悬浮 `TerminalTray` 中实时追踪。 |
| Subject Mask Cache | `studio_data/assets/masks/{sha}.png` 保存的 8 位灰度 U²-Net 显著性蒙版；支持前端 `VisionSubjectCanvas` 实时阈值抠图与 `paletteOnly` 快速重算色板。 |
| Chunked Incremental Sync | `colab_dataset_sync.py` 的 4 MiB 分块断点续传与增量清单比对，仅重传新增或变更的训练图片与标签，并保留未变图像的 `.npz` 缓存。 |
| LoRA / LoCon | 两类 SDXL 微调预设；`lora` 仅作用于注意力线性层，`locon` 额外涵盖卷积层，均通过 `sdxl_train_network.py` 与 LyCORIS 运行。 |
