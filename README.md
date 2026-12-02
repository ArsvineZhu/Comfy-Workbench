# comfy-kit

comfy-kit 是一套可在本地和 Google Colab 运行的 ComfyUI 工作台，包含人像工作流、Prompt IDE 和 FineKnobs。Windows、Linux、macOS 共用同一份 [manifest.toml](manifest.toml)，其中记录了 ComfyUI 和节点的提交、工作流、模型来源及校验信息。

## 本地运行

安装 [Git](https://git-scm.com/) 后检出仓库。初始化脚本会在缺少 [uv](https://docs.astral.sh/uv/getting-started/installation/) 时安装它。完整模型清单共 37 个文件，总计约 32.05 GiB（核心组约 15.00 GiB），请为 ComfyUI、Python 环境和生成结果另留空间。

```sh
git clone https://github.com/ArsvineZhu/comfy-kit.git
cd comfy-kit
```

| 平台 | 初始化 | 启动 |
| --- | --- | --- |
| Windows PowerShell | `.\bootstrap.ps1` | `.\start.ps1` |
| Linux / macOS（Apple Silicon） | `./bootstrap.sh` | `./start.sh` |

初始化默认采用 `managed` 模式，在 `runtime/` 下安装 ComfyUI 和独立 Python 环境。Windows 和 Linux 上的 NVIDIA 后端按驱动选择 `cu130` 或 `cu128`，未检测到 NVIDIA 显卡时使用 CPU。Apple Silicon 上可用 MPS 或 CPU。可通过 `setup --backend` 或 [本机配置](local.toml.example) 指定后端。Intel Mac 可以接入已经能运行的 ComfyUI 安装。

启动后默认打开 `http://127.0.0.1:8188`。从 ComfyUI 的工作流列表打开已安装的工作流，或将 [workflows/](workflows/) 中的 JSON 拖入窗口。需要参考图、姿态图或遮罩时，把素材放进当前 ComfyUI 的 `input/` 并在相应节点中选择。提示词编辑、查词和生成对照见 [Prompt IDE 使用指南](custom_nodes/ComfyUI-Prompt-IDE/docs/usage.md)。

以下 CLI 命令从仓库根目录运行，Windows、Linux、macOS 用法相同。

```sh
uv run --no-dev comfy-kit doctor
uv run --no-dev comfy-kit verify
uv run --no-dev comfy-kit models verify --sha256
git pull
uv run --no-dev comfy-kit update
```

`doctor` 检查工具链、后端、本机路径和端口。`verify` 查询运行中的 ComfyUI，报告工作流所需的节点和模型。更新会保留同名的本机工作流，需用仓库副本覆盖时加 `--force-workflows`。

### 补齐模型

公开模型来自清单中的下载地址，私有权重来自仓库的 `models-v1` Release。在线下载私有权重前，可用有仓库读取权限的 GitHub 账号执行 `gh auth login`，或在当前环境提供 `GH_TOKEN`。离线文件可按字节数和 SHA-256 导入，Kit 会放入清单指定的模型目录。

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

Linux 或 macOS 上填写现有安装的路径和虚拟环境解释器，例如 `~/ComfyUI` 与 `~/ComfyUI/.venv/bin/python`。若模型存放在独立目录，设置 `models_root` 可让 Kit 和它启动的 ComfyUI 使用该目录。本机路径支持 `~`，相对路径以 Kit 仓库根目录为基准。

```sh
uv run --no-dev comfy-kit setup --apply-existing --skip-models
uv run --no-dev comfy-kit start --open
```

`--apply-existing` 安装 Kit 内置节点和工作流，继续使用现有 Python 环境。只更新内置节点时用 `sync-to-local`。将当前 ComfyUI 中编辑过的工作流带回仓库时用 `sync-from-local`，它会复制清单所列的同名 JSON 到 `workflows/`。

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

若要直接在任意目录运行 `comfy-cloud`，可先在 Kit 根目录执行 `uv tool install --editable . --with "google-colab-cli>=0.8,<0.9"`。下面的 `uv run` 命令则直接使用当前检出的版本。

在连接 Colab 的电脑上安装 OpenSSH 客户端，确认终端可以调用 `ssh` 和 `ssh-keygen`。Windows 可从 PowerShell 使用系统 OpenSSH，Linux 和 macOS 可从终端运行相同命令。首次运行 `colab whoami` 时按提示授权 Google 账号，随后运行自检并准备 Drive 暂存文件。Kit 通过 `cloud` 可选依赖安装 [Google Colab CLI](https://github.com/googlecolab/google-colab-cli)。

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

`fetch-models` 用 CPU 会话将公开 Hugging Face 模型下载到 Drive。`up` 在 Colab 创建或复用 GPU 会话、通过按文件软链零阻塞启动 ComfyUI 并转发到本机，同时在后台并发将当前 Profile 所需的模型预热至本地 NVMe。首次挂载 Drive 时按终端提示授权。可用 `--profile` 指定预热范围（默认 `cunnylite`，另内置 `cunnylite-min`、`noobai`、`all`、`none`），用 `--source` 选择模型线路（默认 `auto` 为公开大模型走 HF 多流直拉、中小文件与私有权重走 Drive，也可设为 `drive` 或 `hf`）。输出和 Prompt IDE 作品默认保存在 Drive。

```sh
uv run --no-dev --extra cloud comfy-cloud status --port 8189
uv run --no-dev --extra cloud comfy-cloud sync --live -s comfy-l4 --restart
uv run --no-dev --extra cloud comfy-cloud down comfy-l4
```

在另一个终端运行 `status` 查看算力用量，使用 `down` 释放 GPU。转发断开时可用 `tunnel -s comfy-l4 --port 8189 --reconnect` 重新连接。更新工作流或插件时用 `sync --live`，只更新其中一项可加 `--workflows-only` 或 `--plugins-only`。手机访问可用 `share -s comfy-l4`，持有临时链接的人均可打开当前 ComfyUI。链接随会话结束失效。

如果唯一的活跃实例是在浏览器里启动的，`tunnel` 会先把它登记到本机 CLI，再连接现有 ComfyUI。有多台实例时，可传入 `status` 列出的实例端点，例如 `tunnel -s <endpoint>`。

## ComfyStudio 桌面工作台

ComfyStudio 在同仓库下提供 Tauri v2 + React 桌面应用与 `comfy-studio` CLI，所有素材库、标签缓存与 LoRA 工程保存在便携目录 `studio_data/`。功能涵盖 ONNX DirectML / CPU 与 Colab 云端打标（PixAI Tagger v1.0）、U²-Net 主体色彩提取、提示词工作区、Colab 算力运维与一键免检端到端 LoRA / LoCon 训练（支持分块增量同步数据集、离线独立后台训练与接管日志）。架构说明见 [docs/comfystudio-architecture.md](docs/comfystudio-architecture.md)。

```sh
.\studio.ps1       # Windows 启动桌面端（支持 .\studio.ps1 -Dev 热重载）
./studio.sh        # Linux / macOS 启动桌面端（支持 ./studio.sh --dev 热重载）
```

也可直接调用 Python 控制面 CLI：

```sh
uv run --no-dev --extra cloud --extra studio comfy-studio models status
uv run --no-dev --extra cloud --extra studio comfy-studio analyze path/to/image.png
uv run --no-dev --extra cloud --extra studio comfy-studio lora init my_style --trigger-word "my_style"
uv run --no-dev --extra cloud --extra studio comfy-studio serve --port 8765
```

## 维护

有私有 Release 写入权限时，可以用 `uv run --no-dev comfy-kit release publish` 上传通过清单校验的模型，再用 `release status` 查看 Release。全仓库静态检查与前后端测试可执行 `uv run python scripts/verify_repo.py`。仓库架构索引、术语与修改规范请参阅 [INDEX.md](INDEX.md)、[GLOSSARY.md](GLOSSARY.md) 和 [仓库维护指南](AGENTS.md)。
