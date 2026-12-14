# Comfy Workbench 术语表

## 工作台与 Go 内核运行时（Desktop Shell & Go Host）

| 术语 | 定义 |
| --- | --- |
| Comfy Workbench | 本项目的统一原生桌面工作台与命令行控制面，界面由 **Studio**、**Runs**、**Vision**、**LoRA**、**Compute** 五大工作区组成，后端由 Go 模块化单体宿主驱动，前端运行于 Wails v3 WebView2 原生窗口，脚本与外部 Agent 统一通过 `workbench` CLI 接入。 |
| Studio（创作工作区） | 集成三层继承提示词编排、155k 双语词典查词与规则 Lint、OpenAI 兼容自然语言配词、光学揭示实时预览舞台、工作流检查器与 Agent 提案审阅抽屉的创作主界面。 |
| Runs / Vision / LoRA / Compute | 四个专业运维与创作工作区：分别承载多阶段运行归档对比与节点错误诊断、视觉打标/抠图/水印/色板分析、SDXL LoRA/LoCon 数据集校准与训练，以及本机/Colab 算力与模型校验管理。 |
| 合集（Collection）与基底预设（Preset） | 一组共用基底预设、工作流与共享提示词的创作场景；保存时通过 `revision` 字段执行乐观并发冲突检测。 |
| Scene & Override | 合集下的具体画面场景；通过 `wardrobeMode`（`inherit` / `patch` / `replace`）与屏蔽词条在不破坏父层的前提下局部覆盖继承词条。 |
| `store.DB` & `store.WritePool` | `internal/store/` 中唯一的纯 Go SQLite WAL 读写池，装配 28 张单态无版本号业务表，严格限制仅底座与 `host` 持有写池句柄。 |
| `catalog.Catalog` | `internal/catalog/` 中 144 个操作的统一注册表、鉴权门禁、Agent 提案拦截器、有序领域事件总线与媒体字节读取入口。 |
| `work.Engine` | `internal/work/` 中的持久化后台作业引擎，支持排队、取消、交互输入（`waiting_input`）、风险人工审批（`awaiting_approval`）与实时输出流。 |
| `host.DesktopBridge` & `NewAssetHandler` | `internal/host/wails.go` 与 `cmd/desktop/` 中的 Wails v3 进程内桥接器（暴露 `main.DesktopBridge.{BootStatus,Dispatch,PickFiles,PickDirectory}` 并推送 `workbench:event`）及 `/_wb/media/{blob,original,thumb,mask}/<sha>` 失败关闭媒体处理器。 |
| Named Pipe / Unix Socket 控制面 | `internal/host/serve.go` 与 `internal/external/` 实现的长度前缀 JSON 帧本地 IPC 通道（Windows Named Pipe / POSIX Unix Domain Socket），替代本地 HTTP 服务供 `workbench` CLI 安全通信。 |
| `workbench-worker` | 位于 `python/workbench_worker/` 的崩溃隔离无状态 Python 子进程集合（`vision_worker.py`、`cv_worker.py`、`colab_worker.py`），通过行分隔 JSON-RPC 2.0 经由 stdio 与 Go 适配器通信。 |
| 配置注册表（`config/registry.toml`） | 所有配置项、可调阈值、端口、超时与重载语义的单一声明源，由 `tools/configgen` 编译为强类型 Go 结构；本机覆盖保存在被 Git 忽略的 `local.toml`。 |

## Agent-Native 权限与隔离

| 术语 | 定义 |
| --- | --- |
| `Owner` 主体 | Wails 桌面进程内 UI 与本机未携带 Agent 令牌的 `workbench` CLI 所代表的主体，拥有完整读写、令牌签发与审批权限。 |
| `Agent` 主体 | 外部 AI Agent 使用 `cw_ag_*` 令牌经本地管道握手认证后的受限主体，默认拒绝访问一切用户数据，所有调用受 `GrantSpec` 与审计日志约束。 |
| `GrantSpec` | 绑定在 Agent 令牌上的授权规格：包含范围（`all` 或 `selected` 指定资源列表）、按 `PermissionArea` 划分的权限级别（`none` / `read` / `write`）以及图像可见级别（`ImageLevel`）。 |
| `ImageLevel` & Fail-Closed 遮蔽 | 图像与敏感标签可见策略：`none`（禁止读取媒体字节）、`safe_images`（仅放行已确认为 `safe` 的图像，对 `unknown` / `sensitive` / `explicit` 一律失败关闭拒绝或遮蔽）、`all_images`（完整图像访问）。 |
| `Proposal`（暂存提案） | 外部 Agent 调用 `WriteProposal` 类操作时自动生成的结构化变更提案，暂存于 SQLite 供 Owner 在桌面端或 CLI 审阅差异后合并或拒绝。 |

## 无头推理节点（Headless ComfyUI Backend）

| 术语 | 定义 |
| --- | --- |
| ComfyUI-Prompt-IDE (Headless) | 仅在 ComfyUI 后端保留 `PromptIDE`、`PromptIDEWorkflowModes`、`PromptIDEImagePlacement`、`PromptIDEImageDesaturate`、`PromptIDELoraBlockWeight`、`PromptIDESkinLightingGrade`、`PromptIDEStyleRefSanitize` 与 `on_prompt` 工作流模式裁剪 Hook，不承担界面或持久化职责。 |

## Colab 运行、资产与 LoRA 训练

| 术语 | 定义 |
| --- | --- |
| Colab 会话与 `127.0.0.1` SSH 隧道 | Google Colab 分配的远端 GPU 环境；由 `internal/external` 建立仅绑定 `127.0.0.1` 回环地址的 SSH 隧道后供工作台安全访问。 |
| NVMe Stager（预热器） | `python/workbench_worker/colab/remote/nvme_stager.py` 后台预热脚本，按软链优先级将当前 Profile 模型预热至 Colab 本地 `/content/models_nvme`。 |
| Stage Profile & Stage Source | `manifest.toml` 定义的云端预热模型范围与源路由策略（`auto` 优先 HuggingFace 直拉公开权重、Drive/Release 补齐私有权重）。 |
| `studio_data` | 便携数据目录（可通过 `[studio].data_dir` 或 `--data-dir` 覆盖），集中保存 SQLite 数据库、内容寻址素材 Blob、缩略图缓存、U²-Net 蒙版（`assets/masks/`）与 LoRA 工程数据。 |
| 素材（Asset）与水印遮罩 | 由内容 SHA-256 标识的去重媒体对象；YOLO11 检测出的水印候选框经用户确认保存后作为 LoRA 训练遮罩生效。 |
| Detached Colab Training | 通过 `train.pid` / `train.log` / `train.exit` 在 Colab 后台脱离运行的 SDXL LoRA / LoCon 训练任务，进度经作业引擎事件流实时推送至桌面端悬浮终端托盘。 |
