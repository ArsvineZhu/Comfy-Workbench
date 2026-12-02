# ComfyStudio 统一跨平台架构规格

`ComfyStudio` 以当前仓库为唯一源码真相源，将实例运维、提示词工作台、图像打标、主体取色与 LoRA 审核训练收拢为统一软件架构，支持 Windows、macOS 与 Linux。

## 1. 四仓库现状与收敛边界

| 原有工程 | 既有资产 | 收敛去向 |
| --- | --- | --- |
| `comfy-kit` | 本地与 Colab CLI、37 模型 SHA-256 清单、安全沙盒节点与仓库门禁 | 升级为唯一 Monorepo 底座并扩展 `src/comfy_studio/` 与 `apps/desktop/` |
| `ComfyUI-Prompt-IDE` | Vue 3.5 + TypeScript AST 编译、双语词库、AX 协议与安全遮盖 | 前端编辑器组件直连桌面工作台，ComfyUI 节点画布内保持独立构建产物 |
| `tagger-assist` | WinUI 3 + DirectML `pixai-tagger-v1.0` 离线打标与 30877 词表 | 推理逻辑迁入跨平台 `comfy_studio.vision`，WinUI 壳体随 Phase 3 完成退场 |
| `abng` | `Chromatic.Core` U²-Net 主体抠图与 Oklab 加权色板聚类 | 数学与推理迁入 `comfy_studio.vision`，独立桌面程序随 Phase 3 完成退场 |
| `lora-studio` | 增量打标缓存、无视觉审计、SDXL LoCon 配置与 Colab L4 训练 | 并入 `comfy_studio.lora` 并直连 `comfy_kit.cloud`，删除跨目录 CLI 查找 |

## 2. 三层跨平台架构

### 第一层 统一内容寻址资产库

- 本地 SQLite 数据库启用 WAL 与外键约束，以图片内容 `sha256` 作为 `assets` 表主键。
- 单张素材的原始文件信息、PixAI 六头置信度映射 `>= 0.10`、U²-Net 掩码元信息与 Oklab 主体色板均按 `sha256` 去重落库。
- LoRA 项目集、逐项目人工 `caption_override` 与排除标记存入 `lora_projects` 与 `lora_project_items`，ComfyUI 出图来源写入 `runs` 形成双向追溯。

### 第二层 Tauri v2 与 Vue 3 统一桌面工作台

- `apps/desktop/src-tauri/` 仅承担窗口托盘、全局快捷键、平台原生区域截屏、剪贴板图像读取以及本地 `127.0.0.1` 守护进程拉起与鉴权令牌注入，不承载 AI 推理与业务逻辑。
- `apps/desktop/src/` 直接复用 `ComfyUI-Prompt-IDE` 的 Vue 3.5、TypeScript、Apple HIG 样式变量与提示词文档核心，消除多层 WebView 嵌套与额外 Chromium 进程对 6 GB 本地显存的竞争。
- 工作台统一划分四个主视图：素材与视觉实验室、提示词工作室、实例与出图运行台、LoRA 训练工坊。

### 第三层 统一 Python 控制平面

- `src/comfy_studio/assets/` 负责内容寻址 SQLite 仓储与缩略图缓存管理。
- `src/comfy_studio/vision/` 封装跨平台 ONNX Runtime 执行提供器调度：Windows 优先 `DmlExecutionProvider`，macOS 使用 `CoreMLExecutionProvider`，Linux 使用 `CUDAExecutionProvider` 或 `ROCMExecutionProvider`，缺省回退 `CPUExecutionProvider`。
- `src/comfy_studio/lora/` 承接原 `lora-studio` 的数据集清洗、无视觉审计报告与 SDXL LoCon 训练计划生成，远端同步直接调用同仓 `comfy_kit.cloud.colab_runner`。
- `src/comfy_studio/api/` 暴露仅监听本机回环地址 `127.0.0.1` 的 HTTP 与 WebSocket 控制接口，每次启动生成随机 Bearer Token 校验请求来源。

## 3. 分阶段交付路线

| 阶段 | 交付范围 | 验收标准 |
| --- | --- | --- |
| Phase 0 | 建立 `src/comfy_studio/assets` 与 `src/comfy_studio/vision` 核心模块，落地架构文档与 `studio` 可选依赖 | 通过全仓 `ruff`、`basedpyright strict` 与单测；实测 DirectML FP16 ONNX 与 PyTorch BF16 在 `pixai-tagger-v1.0` 上的标签一致性；实测 U²-Net 与 Oklab 聚类输出 |
| Phase 1 | 完成 `src/comfy_studio/lora` 并入、`127.0.0.1` 守护服务 API 以及 Tauri v2 骨架搭建 | 本地接口完成资产入库、批量 PixAI 打标、主体取色、LoRA 审核与 Colab 训练调度 |
| Phase 2 | 完成桌面端四视图合流、原生截屏取色流、DirectML 标签推送至 Prompt IDE 及本机/Colab 出图回写 | 一次截屏或拖图贯穿打标、取色、提示词生成、`CunnyLite-EX-V1.json` 出图与结果入库 |
| Phase 3 | 完成桌面端 LoRA 人工修标、Colab L4 训练监控与指定权重一键部署对比试跑 | 同一批素材与同一份提示词跑通全链路闭环后，归档清理旧版独立仓库 |

## 4. 工程门禁与架构边界

- `comfy_kit` 与 `comfy_studio` 严禁反向导入 `custom_nodes/ComfyUI-Prompt-IDE/prompt_ide` 内部模块。
- 所有 Python 代码须通过严格模式 `basedpyright` 校验，严禁使用 `# type: ignore` 或 `# pyright: ignore`。
- 单文件行数须遵守 `.config/arsvine-skills/length.toml` 上限，新增 `.py` 模块控制在 400 行以内。
