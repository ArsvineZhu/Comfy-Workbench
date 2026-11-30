# comfy-kit 维护指南

comfy-kit 交付 ComfyUI 工作台。仓库根目录管理本地安装、模型、工作流和 Colab 部署。Prompt IDE 的应用代码与独立分发位于 [custom_nodes/ComfyUI-Prompt-IDE/](custom_nodes/ComfyUI-Prompt-IDE/)，修改该目录时阅读它的 [AGENTS.md](custom_nodes/ComfyUI-Prompt-IDE/AGENTS.md)。

## 配置与入口

- [manifest.toml](manifest.toml) 维护共享版本、默认配置、工作流清单、模型来源和校验信息。[src/comfy_kit/manifest.py](src/comfy_kit/manifest.py) 与 [src/comfy_kit/types.py](src/comfy_kit/types.py) 负责读取并解释它。开发机目录、访问令牌和 SSH 密钥留在本机；新增可配置项时同时更新 [local.toml.example](local.toml.example)。
- [src/comfy_kit/cli.py](src/comfy_kit/cli.py) 和 [src/comfy_kit/commands.py](src/comfy_kit/commands.py) 定义用户入口与本地命令。Windows PowerShell 和 POSIX shell 包装器从所在检出启动同一个 Python CLI。后端选择、路径解析和端口默认值由 Python 配置负责。
- [src/comfy_kit/local_env.py](src/comfy_kit/local_env.py) 管理本地 ComfyUI。修改该路径时考虑新建 `managed` 环境和接入 `existing` 环境。已有安装使用自己的解释器与依赖，`--apply-existing` 将 Kit 的内置节点和工作流安装到指定宿主。
- [src/comfy_kit/cloud/](src/comfy_kit/cloud/) 负责 Colab 会话、Drive 同步和 SSH 转发，`remote/` 中的脚本运行在 Colab 的 Linux 环境。将本机文件路径交给宿主处理，将 Drive 和虚拟机路径原样传给远端。变更配置时沿 CLI、配置加载和远端脚本检查实际消费位置。
- [src/comfy_kit/model_manager.py](src/comfy_kit/model_manager.py) 管理本机权重下载、导入和校验。替换模型时同步更新目标文件名、字节数和完整 SHA-256，并检查工作流使用的模型名称。权重、输入素材、生成结果和运行目录留在仓库外或忽略目录中。

## 节点与工作流

- [src/comfy_kit/bundled_nodes.py](src/comfy_kit/bundled_nodes.py) 为本地安装和云端同步选择内置节点运行文件。新增 Prompt IDE 运行文件时更新清单中的分发范围。改动前端源码时重新构建并提交 `web/`，让本地安装和 Colab 获得同一份构建。
- `workflows/` 是随 Kit 分发的工作流。修改文件名、节点或默认模型时，一并核对清单的 `[sync]` 和 `[verify]`，以及工作流在 ComfyUI 中实际引用的模型、载入图像和插件节点。将本机编辑导入仓库可用 `sync-from-local`，部署前阅读 JSON 差异。

## 开发命令

从仓库根目录运行。按改动选用相关检查，平台和 Python 版本见 [CI 配置](.github/workflows/ci.yml)。

```sh
uv sync --dev
uv run ruff check src tests
uv run ruff format --check src tests
uv run basedpyright --project pyproject.toml
uv run python -m unittest discover -s tests -v
```

安装与启动改动应通过对应平台的实际入口核对。连接或部署故障按出错位置查看本机 OpenSSH、Colab 虚拟机或 Drive 数据。
