# ComfyStudio 统一跨平台架构规格

`ComfyStudio` 以 `comfy-kit` 单一仓库为唯一源码真相源，将 ComfyUI 实例运维、Prompt IDE 与提示词历史、跨平台视觉打标与主体取色、以及 LoRA 数据集管理与 Colab 后台训练收拢在同一工程底座中，支持 Windows、macOS 与 Linux。

## 1. 仓库模块化职责

| 模块 | 职责边界与实现 |
| --- | --- |
| `src/comfy_kit/` | 本地与 Google Colab CLI、37 模型 SHA-256 清单、安全节点同步、SSH 隧道与 NVMe 分级预热 |
| `src/comfy_studio/` | 统一 Python 控制平面，包含内容寻址资产库、ONNX Runtime 视觉流水线、LoRA 工程与独立 Colab 训练编排及本地回环 HTTP API |
| `apps/desktop/` | Tauri v2 原生桌面壳与 React 19 + TypeScript + Tailwind CSS v4 + Geist UI 四视图工作台 |
| `custom_nodes/ComfyUI-Prompt-IDE/` | Vue 3 + TypeScript 节点前端、提示词 AST 编译、双语词库与 AX 协作协议，构建产物输出至 `web/` 并在本地及云端 ComfyUI 中独立运行 |
| `custom_nodes/FineKnobs/` | 精度滑块与图像偏移辅助节点（`FineFloat`、`FineShiftImage`） |

## 2. 便携存储与内容寻址资产库

- 数据目录默认为仓库根目录 `studio_data/`，可通过 `COMFY_STUDIO_DATA_DIR` 或 `local.toml` 中的 `[studio].data_dir` 重定向，不向用户系统盘写入业务资产。
- 本地 SQLite 数据库 `studio.sqlite3` 启用 WAL 与外键约束，以图片内容 SHA-256 作为 `assets` 表主键完成媒体文件与缩略图去重存储。
- PixAI 六头打标结果、U²-Net 主体掩码与 Oklab 主色板均按图像哈希缓存并支持复用于提示词工程与 LoRA 打标。
- LoRA 工程目录、逐图人工覆写 `caption_override`、黑名单与阈值配置存入 `lora_projects`、`lora_project_items` 与各工程目录的 `project.toml`。

## 3. Tauri v2 与 React 桌面工作台

- `apps/desktop/src-tauri/` 负责拉起并看护后端守护进程、生成随机 Bearer 鉴权令牌、管理全局快捷键与原生截屏，以及打开本地文件或外部链接。
- `apps/desktop/src/` 采用 React 19、TypeScript、Tailwind CSS v4 与 Radix UI / Geist 风格组件构建四个主视图：素材与视觉（`VisionView`）、提示词与历史（`PromptHistoryView`）、LoRA 工坊（`LoraView`）和云端算力（`ComputeView`）。
- 桌面端与底层控制面解耦，长耗时作业通过 `jobs.py` 流式日志桥接与二次确认对话框执行交互。

## 4. Python 控制平面与云端训练架构

- `src/comfy_studio/vision/` 调度 ONNX Runtime 执行提供器：Windows 优先 `DmlExecutionProvider`，macOS 使用 `CoreMLExecutionProvider`，Linux 按环境选用 CUDA / ROCm 或回退 CPU，并在启用云端策略时批量调度 Colab 会话执行高吞吐打标。
- `src/comfy_studio/lora/` 管理项目目录初始化、去黑名单清洗、健康审计与预处理，通过 `colab_dataset_sync.py` 进行 4 MiB 分块断点续传与增量差异同步（保留已缓存在远端的 `.npz` 特征缓存）。
- `src/comfy_studio/lora/colab_train_ops.py` 与 `remote/run_train.py` 将 `sd-scripts` 训练进程作为脱离终端的独立后台进程启动（记录 `train.pid`、`train.log` 与 `train.exit`），支持桌面端关闭后继续云端训练、重新打开后接管日志流，以及显存不足时暂停并自动恢复 Colab ComfyUI。
- `src/comfy_studio/api/` 暴露仅监听 `127.0.0.1` 的 HTTP 控制面，启动时以随机 Bearer 令牌校验每次本地调用。

## 5. 工程门禁与架构边界

- `comfy_kit` 与 `comfy_studio` 严禁导入 `custom_nodes/ComfyUI-Prompt-IDE/prompt_ide` 内部模块，边界由 `tests/test_architecture_boundaries.py` 强制校验。
- 核心 Python 代码与单元测试均须通过严格模式 `basedpyright` 与 `ruff` 检查，不使用 `# type: ignore` 或 `# pyright: ignore` 绕过类型约束。
- 文件行数限制配置于 `.config/arsvine-skills/length.toml`，统一由 `scripts/verify_repo.py` 联合 `ComfyUI-Prompt-IDE` 与 `apps/desktop` 校验并门禁。
