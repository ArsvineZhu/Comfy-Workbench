# Comfy Workbench

Comfy Workbench 是一套可在本地和 Google Colab 运行的 ComfyUI 工作台，下含 **Studio**（提示词编排、实时预览与工作流控制）与 **Hub**（视觉分析、历史回溯、LoRA 训练与算力运维）两大部分，并随附双生产人像工作流与无头 Prompt IDE 推理节点。Windows、Linux、macOS 共用同一份 [manifest.toml](manifest.toml)，其中记录了 ComfyUI 和节点的提交、工作流、模型来源及校验信息。

## 本地运行

安装 [Git](https://git-scm.com/) 后检出仓库。初始化脚本会在缺少 [uv](https://docs.astral.sh/uv/getting-started/installation/) 时安装它。完整模型清单共 37 个文件，总计约 32.05 GiB（核心组约 15.00 GiB），请为 ComfyUI、Python 环境和生成结果另留空间。

```sh
git clone https://github.com/ArsvineZhu/comfy-workbench.git
cd comfy-workbench
```

| 平台 | 初始化 | 启动 |
| --- | --- | --- |
| Windows PowerShell | `.\bootstrap.ps1` | `.\start.ps1` |
| Linux / macOS（Apple Silicon） | `./bootstrap.sh` | `./start.sh` |

初始化默认采用 `managed` 模式，在 `runtime/` 下安装 ComfyUI 和独立 Python 环境。Windows 和 Linux 上的 NVIDIA 后端按驱动选择 `cu130` 或 `cu128`，未检测到 NVIDIA 显卡时使用 CPU。Apple Silicon 上可用 MPS 或 CPU。可通过 `setup --backend` 或 [本机配置](local.toml.example) 指定后端。Intel Mac 可以接入已经能运行的 ComfyUI 安装。

启动后默认打开 `http://127.0.0.1:8188`。从 ComfyUI 的工作流列表打开已安装的工作流（[CunnyLite-EX-V1.json](workflows/CunnyLite-EX-V1.json) 或 [NoobAI-VPred-V1.json](workflows/NoobAI-VPred-V1.json)），或直接通过 Comfy Workbench（Studio + Hub）进行提示词编排、查词、实时预览与运行对照。工作流各阶段与参数见 [人像生产工作流](custom_nodes/ComfyUI-Prompt-IDE/docs/workflow.md)，统一架构见 [Comfy Workbench 架构规格](docs/comfystudio-architecture.md)。

以下 CLI 命令从仓库根目录运行，Windows、Linux、macOS 用法相同。

```sh
uv run --no-dev comfy-kit doctor
uv run --no-dev comfy-kit verify
uv run --no-dev comfy-kit models verify --sha256
git pull
uv run --no-dev comfy-kit setup
```

`doctor` 检查工具链、后端、本机路径和端口。`verify` 查询运行中的 ComfyUI，报告工作流所需的节点和模型。`git pull` 后重新运行 `setup` 会同步钉住的 ComfyUI 与节点提交并保留同名的本机工作流，需用仓库副本覆盖时加 `--force-workflows`。

### 补齐模型

公开模型来自清单中的下载地址，私有权重来自仓库的 `models-v1` Release。在线下载私有权重前，可用有仓库读取权限的 GitHub 账号执行 `gh auth login`，或在当前环境提供 `GH_TOKEN`。离线文件可按字节数和 SHA-256 导入，工具会放入清单指定的模型目录。

```sh
uv run --no-dev comfy-kit models import "/path/to/model-files"
uv run --no-dev comfy-kit models sync --skip-release
```

首次安装用 `uv run --no-dev comfy-kit setup --group core` 可只下载核心模型，改用 `--skip-models` 可先装环境。已有离线权重时，在 `setup` 加 `--import-dir "/path/to/model-files"` 会在下载前导入。Hugging Face 下载可用 `--hf-mirror`，也可在 `local.toml` 的 `[models]` 下设置 `hf_endpoint`。

### 接入已有 ComfyUI

把 [local.toml.example](local.toml.example) 复制为 `local.toml`，将 `comfy_root` 指向包含 `main.py` 的目录。以下示例使用 Windows Portable 附带的 Python。

```toml
[local]
mode = "existing"
comfy_root = "~/ComfyUI/ComfyUI_windows_portable/ComfyUI"
python_exe = "~/ComfyUI/ComfyUI_windows_portable/python_embeded/python.exe"
```

Linux 或 macOS 上填写现有安装的路径和虚拟环境解释器，例如 `~/ComfyUI` 与 `~/ComfyUI/.venv/bin/python`。若模型存放在独立目录，设置 `models_root` 可让工具链和它启动的 ComfyUI 使用该目录。本机路径支持 `~`，相对路径以仓库根目录为基准。

```sh
uv run --no-dev comfy-kit setup --apply-existing --skip-models
uv run --no-dev comfy-kit start --open
```

`--apply-existing` 安装内置节点和工作流，继续使用现有 Python 环境。只更新内置节点时用 `sync-to-local`。将当前 ComfyUI 中编辑过的工作流带回仓库时用 `sync-from-local`，它会复制清单所列的同名 JSON 到 `workflows/`。

### 本机配置

`manifest.toml` 的 `[local_defaults]` 和 `[colab_defaults]` 提供共享默认值。每台机器在各自的 `local.toml` 中覆盖所需字段，命令行中显式给出的选项优先。`local.toml` 由 Git 忽略，用 `uv run --no-dev comfy-kit --local /path/to/profile.toml <命令>` 可以切换配置。

| 区段 | 常用字段 |
| --- | --- |
| `[local]` | 模式 `mode`、后端 `backend`、启动地址 `listen`、端口 `port`、本机安装和模型路径 |
| `[models]` | Hugging Face 下载端点 `hf_endpoint` 与可选认证令牌 `hf_token` |
| `[github]` | 私有 Release 访问令牌 `token` |
| `[colab]` | `gpu`、会话名 `session`、端口、`drive_root`、`staging_root`、`stage_profile`、`stage_source` 与 SSH 配置 |
| `[studio]` | 便携资产存储目录 `data_dir`（默认为仓库下 `studio_data/`） |

## 在 Google Colab 运行

若要直接在任意目录运行 `comfy-cloud`，可先在仓库根目录执行 `uv tool install --editable . --with "google-colab-cli>=0.8.1,<0.9"`。下面的 `uv run` 命令则直接使用当前检出的版本。

在连接 Colab 的电脑上安装 OpenSSH 客户端，确认终端可以调用 `ssh` 和 `ssh-keygen`。Windows 可从 PowerShell 使用系统 OpenSSH，Linux 和 macOS 可从终端运行相同命令。首次运行 `colab whoami` 时按提示授权 Google 账号，随后运行自检并准备 Drive 暂存文件。云端能力通过 `cloud` 可选依赖安装 [Google Colab CLI](https://github.com/googlecolab/google-colab-cli)。

```sh
uv run --no-dev --extra cloud colab whoami
uv run --no-dev --extra cloud comfy-cloud doctor
uv run --no-dev --extra cloud comfy-cloud sync
```

首次部署时，在 Google Drive 的「我的云端硬盘」中建立 `ComfyUI_Cloud`。把 `sync` 输出的暂存目录中的 `local_custom_nodes/` 和 `workflows/` 放入该目录。私有权重按 [manifest.toml](manifest.toml) 中的目录和文件名放入 `models/`，参考素材放入 `input/`。使用其他 Drive 目录时，在 `local.toml` 的 `[colab]` 下设置 `drive_root`。

```sh
uv run --no-dev --extra cloud comfy-cloud fetch-models
uv run --no-dev --extra cloud comfy-cloud up -s comfy-l4 --gpu L4 --fallback A100 --port 8189 --open
```

`fetch-models` 用 CPU 会话将公开模型（Hugging Face 与直链权重）下载到 Drive。`up` 在 Colab 创建或复用 GPU 会话、通过按文件软链零阻塞启动 ComfyUI 并转发到本机，同时在后台并发将当前 Profile 所需的模型预热至本地 NVMe。首次挂载 Drive 时按终端提示授权。可用 `--profile` 指定预热范围（默认 `cunnylite`，另内置 `cunnylite-min`、`noobai`、`all`、`none`），用 `--source` 选择模型线路（默认 `auto` 为公开大模型走 HF 多流直拉、中小文件与私有权重走 Drive，也可设为 `drive` 或 `hf`）。生成输出、输入素材与工作流默认保存在 Drive；Comfy Workbench 提示词合集与运行历史保存在本机 `studio_data/studio.sqlite3`。

```sh
uv run --no-dev --extra cloud comfy-cloud status --port 8189
uv run --no-dev --extra cloud comfy-cloud sync --live -s comfy-l4 --restart
uv run --no-dev --extra cloud comfy-cloud down comfy-l4
```

在另一个终端运行 `status` 查看算力用量，使用 `down` 释放 GPU。转发断开时可用 `tunnel -s comfy-l4 --port 8189 --reconnect` 重新连接。更新工作流或插件时用 `sync --live`，只更新其中一项可加 `--workflows-only` 或 `--plugins-only`。手机访问可用 `share -s comfy-l4`，持有临时链接的人均可打开当前 ComfyUI。链接随会话结束失效。

如果唯一的活跃实例是在浏览器里启动的，`tunnel` 会先把它登记到本机 CLI，再连接现有 ComfyUI。有多台实例时，可传入 `status` 列出的实例端点，例如 `tunnel -s <endpoint>`。

## Comfy Workbench 界面（桌面端与浏览器模式）

Comfy Workbench 在同仓库下提供 Tauri v2 桌面端、浏览器 Web SPA 与 `comfy-studio` 控制面 CLI，所有合集/场景、素材库、U²-Net 主体蒙版缓存、运行历史与 LoRA 工程集中保存在便携目录 `studio_data/`。工作台分为 **Studio**（三层继承提示词编排、离线双语查词与拼写检查、纯黑实时预览舞台与工作流检查器）与 **Hub**（ONNX / Colab 视觉主体抠图与 Oklab 取色、运行历史 Diff 回溯、端到端 SDXL LoRA / LoCon 训练、Colab 算力运维与悬浮终端）。架构说明见 [docs/comfystudio-architecture.md](docs/comfystudio-architecture.md)。

「素材与视觉」用于分析主动选择的图片：可导入、粘贴、截图，或从图库和生成记录中添加。生成过程图不会自动加入；将图片移出工作台时，原图及其分析结果仍会保留。

分析图像时会在本机提取角色特征色，并与 Oklab 主体色板分别显示；也可以单独重新提取，点击色块复制色值。特征色提取不需要下载模型，所需图像处理依赖在当前 Windows 环境中约占 260 MiB（解压后）。

「素材与视觉」可在分析图像时自动检查水印，并在右侧面板审核候选区域或手工框选；LoRA 工坊也可批量检查素材。加入 LoRA 的图片会带上已确认区域，训练时以蒙版忽略这些区域。首次检查会按需下载约 10.6 MiB 的 [YOLO11 水印检测模型](https://huggingface.co/ayan4m1/Watermark-Detection-YOLO11-ONNX)（AGPL-3.0），检测在本机运行。

Windows x64 便携包解压后即可打开 `Comfy Workbench.exe`，工作台数据随解压目录保存。使用带有 WebView2 的 Windows 机器运行，按需连接本机 ComfyUI 或云端算力。在 Windows x64 上从源码构建便携 ZIP 的命令为 `uv run --no-sync python scripts/build_windows_portable.py`，产物位于 `dist/portable/`。

从源码启动桌面端前，用 `uv sync --locked --extra studio --extra cloud` 准备控制面的开发环境。

```sh
.\studio.ps1           # Windows 启动桌面端（-Dev 热重载，-Web 浏览器网页模式）
./studio.sh            # Linux / macOS 启动桌面端（--dev 热重载，--web 浏览器网页模式）
```

也可直接调用 Python 控制面 CLI：

```sh
uv run --no-dev --extra cloud --extra studio comfy-studio models status
uv run --no-dev --extra cloud --extra studio comfy-studio analyze path/to/image.png
uv run --no-dev --extra cloud --extra studio comfy-studio lora init my_style --trigger-word "my_style"
uv run --no-dev --extra cloud --extra studio comfy-studio serve --web --open
```

## 维护

有私有 Release 写入权限时，可以用 `uv run --no-dev comfy-kit release publish` 上传通过清单校验的模型，再用 `release status` 查看 Release。按修改范围运行检查，入口和示例见[开发与 Agent 指南](docs/agent-workflow.md)。仓库架构索引、术语与修改规范请参阅 [INDEX.md](INDEX.md)、[GLOSSARY.md](GLOSSARY.md) 和[仓库维护指南](AGENTS.md)。
