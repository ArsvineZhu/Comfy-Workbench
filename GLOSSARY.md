# comfy-kit 术语表

## 提示词编辑领域

| 术语 | 定义 |
| --- | --- |
| Work（作品） | 完整的持久化提示词文档（`PromptDocument`），关联某个 ComfyUI 工作流节点并可独立保存修订版本。 |
| Asset（分组预设） | 可跨作品复用的命名分组包（`PromptAsset`），引用时固定其 revision，支持在作品内覆写为 `working` 副本。 |
| Freeze（冻结文档） | 每次编辑或提交采样产生的不可变快照（`FrozenPromptDocument`），记录编译后的正负文本及 UTF-16 `sourceMap`。 |
| Block / Group / Lane / Run / Item | 文档层级：Block（本地或资产实例）包含若干功能 Group（用途分组），每组含 `positive`/`negative` 两条 Lane，内含 `OpaqueRun`（未拆分自由文本）或 `TokenRun`（由多个 `PromptItem` 组成）。 |
| SourceMapSegment | 记录编译输出中每个字符区间回指 AST 节点的 UTF-16 半开区间映射，用于语法定位、历史差异对照与高亮。 |

## Agent 协作（AX）与安全红线

| 术语 | 定义 |
| --- | --- |
| AX 模式 | 开启低动效、顶部 `Agent 协作控制条` 与 `window.__PROMPT_IDE_AGENT__` / `/prompt-ide/ax/*` 结构化协作用的界面状态。 |
| 访问分级（`off` / `restricted` / `full-access`） | `off` 关闭外部 AX 桥接；`restricted` 默认脱敏并禁止读取图像路径；仅用户主动切换至 `full-access` 后才开放明文与图像引用。 |
| `Tag [REDACTED]` | 受限模式下对人工标密条目（`redacted: true`）、规则命中词条或触发词分组渲染的占位符（图像对应 `[REDACTED IMAGE]`），同时锁定外部修改与撤销穿透。 |
| `ax-policy.json` | 保存在 `user/prompt-ide/` 的服务端脱敏规则配置（自定义正则或字面规则及 `redactModelTriggers` 开关）。 |

## Colab 运行与部署

| 术语 | 定义 |
| --- | --- |
| NVMe Stager（预热器） | `src/comfy_kit/cloud/remote/nvme_stager.py` 后台协程，按软链优先级将当前 Profile 模型预热至 Colab 本地 `/content/models_nvme`。 |
| Stage Profile | `manifest.toml` 定义的预热模型范围：`cunnylite`、`cunnylite-min`、`noobai`、`all`、`none`。 |
| Stage Source | 云端预热源路由策略：`auto` 优先 HuggingFace 直拉公开大模型、Drive/Release 补私有权重；也可固定 `drive` 或 `hf`。 |

## ComfyStudio 与 LoRA 训练

| 术语 | 定义 |
| --- | --- |
| `studio_data` | ComfyStudio 便携数据目录（可通过 `[studio].data_dir` 或环境变量覆盖），集中保存 `studio.sqlite3`、素材 Blob、U²-Net 蒙版缓存（`assets/masks/`）、本地模型、`lora_projects/` 工程与 `backend-stderr.log`。 |
| Detached Colab Training | 通过 `train.pid` / `train.log` / `train.exit` 脱离本地桌面进程在 Colab 后台独立运行训练，由服务端 `train_progress.py` 解析结构化进度并在悬浮 `TerminalTray` 中实时追踪。 |
| Subject Mask Cache | `studio_data/assets/masks/{sha}.png` 保存的 8 位灰度 U²-Net 显著性蒙版；支持前端 `VisionSubjectCanvas` 实时阈值抠图与 `paletteOnly` 快速重算色板。 |
| Chunked Incremental Sync | `colab_dataset_sync.py` 的 4 MiB 分块断点续传与增量清单比对，仅重传新增或变更的训练图片与标签，并保留未变图像的 `.npz` 缓存。 |
| LoRA / LoCon | 两类 SDXL 微调预设；`lora` 仅作用于注意力线性层，`locon` 额外涵盖卷积层，均通过 `sdxl_train_network.py` 与 LyCORIS 运行。 |
