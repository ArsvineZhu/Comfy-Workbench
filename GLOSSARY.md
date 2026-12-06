# Comfy Workbench 术语表

## 工作台领域（Studio & Hub）

| 术语 | 定义 |
| --- | --- |
| Comfy Workbench | 本项目的统一工作台产品，包含 **Studio**（创作工作区）与 **Hub**（视觉分析、历史回溯、LoRA 训练与算力运维中心）两大部分，共享 Tauri v2 桌面壳、Web SPA 与 `src/comfy_studio/` 控制面。 |
| Studio（创作工作区） | 通过顶部切换或 `/studio` 访问的创作界面，集成三层继承提示词编排、离线双语词典与拼写检查 Web Worker、OpenAI 兼容自然语言配词、纯黑实时预览舞台、快捷模型/参数浮层与工作流检查器。 |
| Hub（工具与算力中心） | 通过 `/hub/{vision,history,lora,compute}` 访问的运维与资产工具中心，集成视觉主体/标签分析、运行历史 Diff 回溯、SDXL LoRA/LoCon 训练与云端算力控制面。 |
| 合集（PromptCollection） | 一组共用基底预设、工作流和部分提示词的创作场景。 |
| 基底预设（PromptBasePreset） | 可在多个合集之间复用的风格、质量和负面词定义。 |
| 场景文件夹 | 合集内整理场景的容器。每个场景可归属一个文件夹。 |
| 场景标签 | 场景的检索与分类标记。每个场景可拥有多个标签。 |
| PromptScene & Override | 合集下的具体画面场景；通过 `wardrobeMode`（`inherit` / `patch` / `replace`）与 `suppressedTokenIds` 在不破坏父层的前提下局部覆盖或屏蔽继承词条。 |
| StudioDb (`src/comfy_studio/db.py`) | 控制面唯一的 SQLite WAL 连接与 Schema 管理器，统一承接资产库、运行历史、Studio 合集与预设持久化。 |
| ComfyEventBridge | 运行于 Python 控制面的 ComfyUI 桥接器，通过 HTTP 与 `websocket-client` 代理请求并将进度与二进制潜空间预览帧实时转为 `/api/studio/events` SSE 事件，同时在完成后自动归档到 `studio.sqlite3`。 |
| 推理实例 | 可供 Studio 提交生成任务的 ComfyUI 服务地址，由本机运行环境或已建立的隧道提供。 |
| Colab 会话 | Google Colab 分配的计算环境。连接隧道后，其中启动的 ComfyUI 才成为本机可达的推理实例。 |
| 运行归档 | 一次生成任务留下的场景上下文、生成参数、执行结果与各阶段产物，用于回溯和复现。 |
| 工作台偏好 | 随便携数据目录保存的界面、语言及算力默认选择。 |
| 宿主机配置 | 当前机器的安装位置、服务端口、数据目录及供应商连接配置。 |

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
| 素材 | 导入或生成的媒体内容，由其内容散列标识。同一素材可同时出现在参考图、运行归档或视觉分析中。 |
| 素材与视觉（视觉分析工作台） | 用来分析用户主动选择的图片。工作台中的图片引用共享素材；移出工作台保留原图、分析结果及其他位置的引用。 |
| 水印候选区域 | 本机检测器建议用户检查的图片区域。候选区域需经用户加入并保存后，才会成为 LoRA 训练遮罩。 |
| Detached Colab Training | 通过 `train.pid` / `train.log` / `train.exit` 脱离本地进程在 Colab 后台独立运行训练，由服务端 `train_progress.py` 解析进度并在悬浮 `TerminalTray` 中实时追踪。 |
| Subject Mask Cache | `studio_data/assets/masks/{sha}.png` 保存的 8 位灰度 U²-Net 显著性蒙版；支持前端 `VisionSubjectCanvas` 实时阈值抠图与 `paletteOnly` 快速重算色板。 |
| Chunked Incremental Sync | `colab_dataset_sync.py` 的 4 MiB 分块断点续传与增量清单比对，仅重传新增或变更的训练图片与标签，并保留未变图像的 `.npz` 缓存。 |
| LoRA / LoCon | 两类 SDXL 微调预设；`lora` 仅作用于注意力线性层，`locon` 额外涵盖卷积层，均通过 `sdxl_train_network.py` 与 LyCORIS 运行。 |
