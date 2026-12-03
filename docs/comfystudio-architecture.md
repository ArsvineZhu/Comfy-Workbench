# ComfyStudio 统一跨平台架构规格

`ComfyStudio` 以 `comfy-kit` 单一仓库为唯一源码真相源，将 ComfyUI 实例运维、Prompt IDE 与提示词历史、跨平台视觉打标与主体取色、以及 LoRA 数据集管理与 Colab 后台训练收拢在同一工程底座中，支持 Windows、macOS 与 Linux。本仓库面向自用个人工作流，推行破坏性更新策略，不保留历史接口兼容层或流程内数据迁移脚本。

## 1. 仓库模块化职责

| 模块 | 职责边界与实现 |
| --- | --- |
| `src/comfy_kit/` | 本地与 Google Colab CLI、37 模型 SHA-256 清单、安全节点同步、SSH 隧道、Jupyter 内核控制、NVMe 分级预热 |
| `src/comfy_studio/` | 统一 Python 控制平面，包含内容寻址资产库与蒙版缓存、ONNX Runtime 视觉流水线、LoRA 工程与 Colab 独立训练编排、本地回环 HTTP API |
| `apps/desktop/` | Tauri v2 原生桌面壳与 React 19 + TypeScript + Tailwind CSS v4 桌面工作台，含分离式样式/结构/多语言文案与独立悬浮终端 |
| `custom_nodes/ComfyUI-Prompt-IDE/` | Vue 3 + TypeScript 节点前端、提示词 AST 编译、双语词库与 AX 协作协议，构建产物输出至 `web/` 并在本地及云端 ComfyUI 中独立运行 |
| `custom_nodes/FineKnobs/` | 精度滑块与图像偏移辅助节点（`FineFloat`、`FineShiftImage`） |

## 2. 便携存储与内容寻址资产库

- 数据目录默认为仓库根目录 `studio_data/`，可通过 `COMFY_STUDIO_DATA_DIR` 或 `local.toml` 中的 `[studio].data_dir` 重定向，不向用户系统盘写入业务资产。
- 本地 SQLite 数据库 `studio.sqlite3` 启用 WAL 与外键约束，由 `AssetStore` 统一封装访问（唯一允许直接导入 `sqlite3` 的模块），以图片内容 SHA-256 作为 `assets` 表主键完成媒体去重存储。
- U²-Net 推理输出的 8 位灰度主体蒙版持久缓存于 `studio_data/assets/masks/{sha}.png`，通过 `GET /api/assets/{sha}/mask` 与不可变缓存头提供，调节主体阈值时可使用 `paletteOnly: true` 毫秒级复用缓存蒙版重算 Oklab 色板。
- LoRA 工程目录、逐图人工覆写 `caption_override`、水印遮罩框选 `mask_rects`、黑名单与容量配置存入 `lora_projects`、`lora_project_items` 与各工程目录的 `project.toml`。

## 3. Tauri v2 与 React 桌面工作台

- `apps/desktop/src-tauri/` 负责拉起并看护后端守护进程（失败错误信息透传给前端，stderr 写入 `studio_data/backend-stderr.log`）、非阻塞健康检查、生成随机 Bearer 鉴权令牌、原生剪贴板与屏幕截图，以及安全规范化本地路径（剥离 Windows 盘符长路径前缀 `\\?\`）。
- `apps/desktop/src/` 采用固定 212px 左侧源列表导航边栏、保持四视图挂载的切换容器与 28px 底部状态栏，遵循 macOS / Apple HIG 控件固有宽度与分栏视觉规范：
  - `VisionView`：三栏工作区，左侧缩略图胶片条、居中 `VisionSubjectCanvas`（客户端 Canvas 实时阈值抠图与蒙版叠加）及结果面板、右侧参数检视栏。
  - `PromptHistoryView`：主从分栏对照跨实例运行历史与本地作品，支持词汇 Diff 与标签补全。
  - `LoraView`：按「样本与标注」「审计与质检」「云端训练」三段工作流组织 LoRA 标注、角标水印遮罩、健康审计、训练容量调节与 Colab 编排。
  - `ComputeView`：顶部四联环境与配额概览条，搭配非对称双栏 Colab 控制面、在线实例列表与本机 ComfyUI 备用抽屉。
- 应用层关注点彻底分离：样式拆分为 `styles/{index,tokens,base}.css` 与 `lib/appearance.ts`（支持 4 种表面色调、5 种强调色、独立的正文字体与等宽代码字体/字号定制）；所有界面文案收敛在 `src/i18n/` 中英双语强类型词典并通过 `AppPreferencesDialog` 实时切换；后台任务输出收敛到支持顶部拖拽改高、窗口最大化及上滑智能锁滚的独立悬浮 `TerminalTray`。

## 4. Python 控制平面与云端训练架构

- `src/comfy_kit/cloud/colab_sdk_adapter.py` 是唯一允许导入 `google-colab-cli` (`colab_cli`) 内部接口的边界模块；`remote_io.py` 与 `colab_kernel.py` 提供共享的 ANSI 清洗、异常堆栈检测、分块断点上传、Drive 挂载检查与 Jupyter 内核管理。
- `src/comfy_studio/vision/` 调度 ONNX Runtime 执行提供器（DirectML / CoreML / CUDA / CPU）与云端 Colab 批量打标，云端和本机均统一生成 `SubjectMask` 灰度蒙版。
- `src/comfy_studio/lora/` 保持核心算法与远端辅助模块自包含（不依赖 `comfy_kit` 与上层 API），由 `train_progress.py` 在服务端统一解析 `sd-scripts` 训练进度、续训步数、速度与剩余时间并在 `JobManager.snapshot()` 返回。
- `src/comfy_studio/api/` 暴露仅监听 `127.0.0.1` 的 HTTP 控制面，启动时以随机 Bearer 令牌校验每次本地调用。

## 5. 工程门禁与架构边界

- `comfy_kit` 与 `comfy_studio` 严禁导入 `custom_nodes/ComfyUI-Prompt-IDE/prompt_ide`；`colab_cli` 仅限 `colab_sdk_adapter.py` 导入；`sqlite3` 仅限 `assets/store.py` 导入；纯 `comfy_studio/lora` 算法模块不反向依赖 `comfy_kit` / `api` / `assets`。边界由 `tests/test_architecture_boundaries.py` AST 检查强制门禁。
- 核心 Python 代码与单元测试均须通过严格模式 `basedpyright` 与 `ruff` 检查，不使用 `# type: ignore` 或 `# pyright: ignore`。
- 文件行数限制配置于 `.config/arsvine-skills/length.toml`，统一由 `scripts/verify_repo.py` 校验并通过桌面端 `fallow dead-code` 门禁。
