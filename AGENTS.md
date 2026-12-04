# comfy-kit 维护指南

comfy-kit 交付 ComfyUI 工作台。仓库结构导航见 [INDEX.md](INDEX.md)，核心概念见 [GLOSSARY.md](GLOSSARY.md)。Prompt IDE 应用与节点代码位于 [custom_nodes/ComfyUI-Prompt-IDE/](custom_nodes/ComfyUI-Prompt-IDE/)，修改该目录时同步遵循 [Prompt IDE 维护指南](custom_nodes/ComfyUI-Prompt-IDE/AGENTS.md)。

## AntiRLHF Rules

> **Mandatory** for GPT models.

Read the [CONSTITUTION](docs/agents/antirlhf/CONSTITUTION.zh-CN.md) before acting; if its complete text has already been supplied in the session/context, use that copy. The [AntiRLHF Charter](docs/agents/antirlhf/CHARTER.md) explains its background and intent.

## 配置与入口

- [manifest.toml](manifest.toml) 维护共享版本、默认配置、工作流清单、模型来源和校验信息。[src/comfy_kit/manifest.py](src/comfy_kit/manifest.py) 与 [src/comfy_kit/types.py](src/comfy_kit/types.py) 负责读取并解释它。开发机目录、访问令牌和 SSH 密钥留在 `local.toml`；新增可配置项时同步更新 [local.toml.example](local.toml.example)。
- [src/comfy_kit/cli.py](src/comfy_kit/cli.py)、[src/comfy_kit/cli_args.py](src/comfy_kit/cli_args.py) 与 [src/comfy_kit/commands.py](src/comfy_kit/commands.py) 定义用户入口、参数构建与本地命令。Windows PowerShell 和 POSIX shell 包装器启动同一个 Python CLI。
- [src/comfy_kit/local_env.py](src/comfy_kit/local_env.py) 管理 `managed` 与 `existing` 本地环境。`--apply-existing` 与 `sync-to-local` 将内置节点和工作流安装到宿主目录。
- [src/comfy_kit/cloud/](src/comfy_kit/cloud/) 负责 Colab 会话与 SDK 适配（`colab_runner.py`、`colab_sdk_adapter.py`）、Drive 同步与转发（`deploy.py`、`syncer.py`、`ssh_tunnel.py`）及远端脚本模板构建（`remote_scripts.py`）。运行在 Colab VM 的独立脚本位于 [src/comfy_kit/cloud/remote/](src/comfy_kit/cloud/remote/)（`setup.py`、`fetch_hf_models.py`、`nvme_stager.py`、`link_and_start.py`）。
- [src/comfy_kit/model_manager.py](src/comfy_kit/model_manager.py) 管理本机权重下载、导入和校验。增删或替换模型时同步更新目标文件名、字节数和完整 SHA-256，并核对工作流实际引用的模型与 `README.md` 中的体积说明。
- [src/comfy_studio/](src/comfy_studio/) 提供本地控制面 API、资产库、视觉打标与 LoRA 云端训练编排；桌面端前端与 Tauri 壳位于 [apps/desktop/](apps/desktop/)，二者均禁止反向导入 `ComfyUI-Prompt-IDE` 内部 Python 模块。

## 节点与工作流

- [src/comfy_kit/bundled_nodes.py](src/comfy_kit/bundled_nodes.py) 按 [manifest.toml](manifest.toml) 的 `[sync]` 为本机与云端同步内置节点运行文件。改动 Prompt IDE 运行代码后重新构建并提交 `web/`，并用 `sync-to-local` 或 `--apply-existing` 验证同步。
- `workflows/` 存放随 Kit 分发的工作流（当前生产流为 [workflows/CunnyLite-EX-V1.json](workflows/CunnyLite-EX-V1.json)）。将本机编辑导入仓库可用 `sync-from-local`，提交前核对 JSON diff 与 `[verify]` 清单。

## 开发与校验命令

从仓库根目录运行：

```sh
uv sync --extra studio --dev
uv run ruff check src tests scripts custom_nodes/FineKnobs
uv run ruff format --check src tests scripts custom_nodes/FineKnobs
uv run basedpyright --project pyproject.toml
uv run basedpyright scripts/verify_repo.py
uv run basedpyright custom_nodes/FineKnobs
uv run python -m unittest discover -s tests -v
pnpm --dir apps/desktop run typecheck
pnpm --dir apps/desktop run build
uv run python scripts/verify_repo.py --comfy-root <path-to-ComfyUI>
```

注意事项：
- 本仓库面向个人自用与高频迭代，允许并鼓励直接推出破坏性更新，不追求生产级 SLA；严禁在运行期代码或常规接口中保留向后兼容垫片、旧路由别名或自动持久性数据迁移逻辑。如确需一次性历史数据转换，仅允许提供独立迁移脚本，不得接入正常启动或业务流程。
- 本地文件长度上限定义在 [.config/arsvine-skills/length.toml](.config/arsvine-skills/length.toml)（可使用 `repo-kit` `check/length.py` 校验），架构隔离检查位于 [tests/test_architecture_boundaries.py](tests/test_architecture_boundaries.py)。
- `.codegraph/` 为本地代码图谱索引缓存，已在 [.gitignore](.gitignore) 忽略；需要更新图谱时运行 `codegraph index`。
- 安装与启动改动应通过对应平台的实际入口核对；严禁在无用户明确要求时执行真实 Colab 会话或线上传输命令。
