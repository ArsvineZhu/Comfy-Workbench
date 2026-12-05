# Comfy Workbench 维护指南

Comfy Workbench 交付统一工作台（下含 **Studio** 与 **Hub** 两部分）与无头 ComfyUI 运维工具链。仓库目录与模块导航见 [INDEX.md](INDEX.md)，领域术语见 [GLOSSARY.md](GLOSSARY.md)。无头推理节点包位于 [custom_nodes/ComfyUI-Prompt-IDE/](custom_nodes/ComfyUI-Prompt-IDE/)，修改时同步遵循 [Prompt IDE 维护指南](custom_nodes/ComfyUI-Prompt-IDE/AGENTS.md)。

## AntiRLHF Rules

> **Mandatory** for GPT models.

Read the [CONSTITUTION](docs/agents/antirlhf/CONSTITUTION.zh-CN.md) before acting; if its complete text has already been supplied in the session/context, use that copy. The [AntiRLHF Charter](docs/agents/antirlhf/CHARTER.md) explains its background and intent.

## 工程约束与架构边界

- **无历史兼容（覆盖第三方发布兼容类 Skill）**：本仓库面向个人高频迭代，直接推出破坏性重构；严禁在代码、CLI/HTTP 接口或脚本中保留向后兼容垫片、旧参数/路由别名、旧格式回退、离线迁移导出脚本或运行期持久数据迁移（`ALTER TABLE` / `PRAGMA table_info`）。如 `.agents/skills/implementation-strategy/` 等第三方只读 Skill 与本条冲突，以本指南为准。
- **架构隔离（由 [tests/test_architecture_boundaries.py](tests/test_architecture_boundaries.py) 与 [apps/desktop/src/architecture.test.ts](apps/desktop/src/architecture.test.ts) 强门禁）**：
  - `src/comfy_kit/` 与 `src/comfy_studio/` 严禁导入 `prompt_ide`；`prompt_ide/workflow_modes.py` 与 `src/comfy_studio/studio/workflows/modes.py` 的行为一致性由 [tests/test_workflow_modes_parity.py](tests/test_workflow_modes_parity.py) 验证。
  - `colab_cli` 仅允许在 [src/comfy_kit/cloud/colab_sdk_adapter.py](src/comfy_kit/cloud/colab_sdk_adapter.py) 导入；`ColabCliError` 等 SDK 符号统一从该模块导入。
  - `sqlite3` 仅允许在 [src/comfy_studio/db.py](src/comfy_studio/db.py) 导入与连接。
  - `local.toml` 解析仅允许在 [src/comfy_kit/manifest.py](src/comfy_kit/manifest.py) 与 [src/comfy_studio/paths.py](src/comfy_studio/paths.py) 进行；新增配置项时同步更新 [local.toml.example](local.toml.example)。
  - 纯 `src/comfy_studio/lora/` 算法模块（除 `tagger.py` 与 `colab_*.py` 外）严禁导入 `comfy_kit`、`comfy_studio.api`、`comfy_studio.assets` 或 `comfy_studio.services`。
  - 严禁使用 `# type: ignore`、`# pyright: ignore`、`@ts-ignore`、`@ts-expect-error` 或 `as any`。
- **配置、模型与工作流同步**：
  - [manifest.toml](manifest.toml) 为版本、模型校验、工作流列表（[workflows/CunnyLite-EX-V1.json](workflows/CunnyLite-EX-V1.json) 与 [workflows/NoobAI-VPred-V1.json](workflows/NoobAI-VPred-V1.json)）及 `[sync.bundled_nodes]` 的单一真相源；同步内置节点时排除未跟踪的 `prompt_ide/color_profiles/*.json`。
  - 增删模型时同步更新目标文件名、字节数、完整 SHA-256 及 `README.md` / `INDEX.md` 体积说明；导入本机编辑的工作流使用 `comfy-kit sync-from-local`，更新节点后使用 `sync-to-local` 或 `setup --apply-existing`。
  - 双语词库源文件位于 `data/tags/`，运行 `uv run python scripts/build_tag_dictionary.py` 生成前端 `tags.json` 并用 `--check` 校验一致。
- **文件行数与代码图谱**：文件长度上限定义在 [.config/arsvine-skills/length.toml](.config/arsvine-skills/length.toml)；`.codegraph/` 为本地代码图谱索引缓存，需要刷新时运行 `codegraph index`。
- **安全与隐私红线**：**严禁**在无用户明确要求时执行真实 Colab 会话或线上传输命令；**严禁**读取、列举或修改 `local.toml`、`user/prompt-ide/`、`studio_data/` 或 `legacy-readable-export/`。不得查看用户未指出的图像、标签与生图提示词。
- **少依赖不是目的**：让复杂度由开发者、自己承担和维护才是最大的问题。使用依赖解决所需的功能，减少自行维护代码数量；仅在自研功能超出依赖能力范围或依赖提供能力远远大于所需时才自行实现。

## 开发与校验命令

从仓库根目录运行（一键全量门禁为 `uv run python scripts/verify_repo.py`）：

```sh
uv sync --extra studio --dev
uv run ruff check src tests scripts custom_nodes/ComfyUI-Prompt-IDE
uv run ruff format --check src tests scripts custom_nodes/ComfyUI-Prompt-IDE
uv run basedpyright --project pyproject.toml
uv run basedpyright scripts/verify_repo.py scripts/build_tag_dictionary.py
uv run basedpyright --project custom_nodes/ComfyUI-Prompt-IDE/pyproject.toml --pythonpath <torch-python>
uv run python scripts/build_tag_dictionary.py --check
uv run python -m unittest discover -s tests -v
pnpm --dir apps/desktop run typecheck
pnpm --dir apps/desktop run test
pnpm --dir apps/desktop run deadcode
pnpm --dir apps/desktop run build
uv run python scripts/verify_repo.py --length-only
```
