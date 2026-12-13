# Comfy Workbench 维护指南

Comfy Workbench 交付统一工作台（**Studio** 与 **Hub**）、Agent-Native MCP/CLI 控制面与无头 ComfyUI 运维工具链。入口见 [INDEX.md](INDEX.md)，术语见 [GLOSSARY.md](GLOSSARY.md)，当前结构见 [架构规格](docs/architecture.md)，规则见 [通用架构规范](docs/architecture-principles.md)，待整改的结构问题见 [架构审计与整改方案](docs/architecture-refactor-plan.md)，开发、验证、排查与交付完成的定义见 [Agent 与开发者工作流](docs/agent-workflow.md)。修改无头推理节点时同步遵循 [Prompt IDE 维护指南](custom_nodes/ComfyUI-Prompt-IDE/AGENTS.md)。

## AntiRLHF Rules

> **Mandatory** for GPT models.

Read the [CONSTITUTION](docs/agents/antirlhf/CONSTITUTION.zh-CN.md) before acting; if its complete text has already been supplied in the session/context, use that copy. The [AntiRLHF Charter](docs/agents/antirlhf/CHARTER.md) explains its background and intent.

## 架构概览与边界门禁

- **Modular Monolith Rust Core**：14 个核心 crate 位于 `crates/{contracts,platform,auth,dictionary,assets,models,workflows,generation,compute,vision,training,core,mcp,api}`，入口二进制位于 `apps/server`（`comfy-workbench-server`）与 `apps/cli`（`workbench`）。
- **桌面壳、前端与共享 SDK**：Tauri v2 壳与 React 19 前端位于 [apps/desktop/](apps/desktop/)；由 Rust `ts-rs` 导出的协议类型位于 [packages/protocol/](packages/protocol/)，共享 TypeScript HTTP/SSE 客户端位于 [packages/client/](packages/client/)。
- **崩溃隔离的 Python Worker**：ONNX/CV/Colab 计算任务通过持久 stdio JSON-RPC 子进程运行在 [python/workbench_worker/](python/workbench_worker/)（`vision_worker.py`、`cv_worker.py`、`colab_worker.py`），无头推理节点位于 [custom_nodes/ComfyUI-Prompt-IDE/](custom_nodes/ComfyUI-Prompt-IDE/)。
- **当前格式**：代码与接口只维护当前定义。运行时禁止持久数据迁移（`ALTER TABLE` / `PRAGMA table_info`），已有数据在破坏性变更交付时由一次性迁移工具完整转换，交付后删除该工具。不设任何内部或外部版本号，只保留构建号；不得新增版本字段，存量版本字段的清除见整改方案。
- **入口收敛方向**：Agent 与脚本唯一的程序接口是 `workbench` 命令行（以 GitHub CLI 为榜样）。HTTP 服务与 MCP 将被删除，禁止新增 HTTP 路由或 MCP 工具；新能力只扩展命令行与界面。
- **强门禁约束**（由 [tests/test_architecture_boundaries.py](tests/test_architecture_boundaries.py)、[apps/desktop/tests/architecture.test.ts](apps/desktop/tests/architecture.test.ts) 与 Rust workspace lints 强制执行）：
  - 根 [Cargo.toml](Cargo.toml) 在生产代码启用 `#![deny(clippy::unwrap_used, clippy::expect_used, clippy::panic)]` 与严格 clippy pedantic 规则；所有测试与校验保持零警告。
  - 样式、结构与测试目录级分离：Rust 测试统一位于 `crates/*/tests/` 与 `apps/*/tests/`（生产 `src/` 零 `#[cfg(test)]` 与零 `*_tests.rs`）；前端测试统一位于 `apps/desktop/tests/` 与 `packages/client/tests/`；前端样式统一归于 `apps/desktop/src/styles/{components,views,studio}/`，`src/{components,views,studio}/` 仅保留结构与交互代码。
  - 生产源码与测试双轨净缩减：重构与演进必须按**生产源码行数**与**测试代码行数**分别核算，生产源码自身必须严格净缩减（严禁将删减测试计入源码缩减），禁止通过浅层包装、覆盖率导向单测或慢速冗余 E2E 膨胀代码与验证耗时。
  - `src/` 旧控制面已移除；`rusqlite` 仅封装在 `crates/platform/src/store/` 与 `crates/platform/src/jobs/`（`Connection::open` 仅允许在 `store/`），`python/` 严禁导入 `sqlite3`。
  - `colab_cli` 仅允许在 `python/workbench_worker/colab/` 导入。
  - [crates/workflows/spec/workflow_modes.json](crates/workflows/spec/workflow_modes.json) 与 [custom_nodes/ComfyUI-Prompt-IDE/prompt_ide/workflow_modes.json](custom_nodes/ComfyUI-Prompt-IDE/prompt_ide/workflow_modes.json) 必须保持完全一致，并由 [tests/test_workflow_modes_parity.py](tests/test_workflow_modes_parity.py) 与 Rust 黄金测试 `crates/workflows/tests/modes_golden.rs` 双端校验。
  - 前端原始 `fetch()` 仅允许出现在 `apps/desktop/src/api/http.ts` 与 `packages/client/`；`src/components/` 严禁导入 `src/views/`，`src/api/` 严禁导入 `src/studio/`，生产模块零循环依赖。
  - 严禁使用 `# type: ignore`、`# pyright: ignore`、`@ts-ignore`、`@ts-expect-error` 或 `as any`。

## Agent-Native 安全与隐私不变式

- **双主体隔离**：`Principal::Owner` 拥有完整本地控制权；外部 `Principal::Agent`（`cw_ag_*` 令牌）遵循**默认拒绝**策略，必须同时具备能力位（`AgentCapability`）与针对具体资源的显式授权（`AgentGrant`）才能访问合集、场景、运行记录、素材或 LoRA 工程。
- **媒体与 NSFW 策略**：按授权 `MediaPolicy`（`metadataOnly` / `safeImagesOnly` / `includeNsfw`）在服务端字节读取前执行强门禁与 HMAC-SHA256 签名 URL（`/api/media/{blob,thumb,mask}/{sha}`）；严禁通过 URL `?token=` 传参鉴权，浏览器会话使用 `POST /api/auth/session` 下发的 `HttpOnly; SameSite=Strict` Cookie。
- **提案与审批门禁**：Agent 修改提示词仅能提交暂存 `AgentProposal` 供用户在 Studio 审阅后可撤销地应用；高风险远端作业（Colab/训练等）进入 `JobStatus::AwaitingApproval`，待用户在界面或 CLI 批准后方可执行。
- **安全与隐私红线**：**严禁**在无用户明确要求时执行真实 Colab 会话或线上传输命令；**严禁**读取、列举或修改 `local.toml`、`user/prompt-ide/`、`studio_data/` 或 `legacy-readable-export/`。不得查看用户未指出的图像、标签与生图提示词。

## 单一真相源与治理

- **清单与工作流**：[manifest.toml](manifest.toml) 为 ComfyUI 版本、模型校验、工作流列表（[workflows/CunnyLite-EX-V1.json](workflows/CunnyLite-EX-V1.json) 与 [workflows/NoobAI-VPred-V1.json](workflows/NoobAI-VPred-V1.json)）及 `[sync.bundled_nodes]` 的单一真相源；同步内置节点时排除未跟踪的 `prompt_ide/color_profiles/*.json`。增删模型时同步更新目标文件名、字节数、完整 SHA-256 及 `README.md` / `INDEX.md` 体积说明。
- **配置与词库**：工作台偏好的元数据（类型、边界、默认值、受众与重载语义）定义在 [config/settings.json](config/settings.json)，由 Rust 核心加载校验并通过 `/api/settings/schema` 向前端驱动；宿主机覆盖模板见 [local.toml.example](local.toml.example)。双语词库源文件位于 `data/tags/`，编译产物为 [data/tags/dictionary.wbdict.zst](data/tags/dictionary.wbdict.zst)（通过 `workbench-dict-build` 生成与校验）。
- **文件行数、质量工具链与代码图谱**：文件长度上限定义在 [.config/skills/length.toml](.config/skills/length.toml)；Rust 依赖与许可治理位于 [deny.toml](deny.toml)（`cargo-deny`、`cargo-shear`）和 [.config/nextest.toml](.config/nextest.toml)，拼写校验位于 [_typos.toml](_typos.toml)（`typos`），前端静态检查位于 [.oxlintrc.json](.oxlintrc.json)（`oxlint`），常用开发任务汇总在 [justfile](justfile)；`.codegraph/` 为本地代码图谱索引缓存，需要刷新时运行 `just index` 或 `codegraph index`。
- **前端样式、结构与测试分离**：组件结构、交互与数据保留在 `apps/desktop/src/{components,views,studio,...}/` 的 TSX/TS 文件；布局、外观和状态规则收敛在 `apps/desktop/src/styles/{components,views,studio}/` 独立样式目录，复用 `apps/desktop/src/styles/tokens.css` 语义变量；测试统一位于 `apps/desktop/tests/` 与 `packages/client/tests/`。共享控件使用 `@layer components`，避免在结构里堆叠长串样式类。
- **少依赖不是目的**：优先使用成熟依赖承载复杂能力，减少自维护代码；仅在需求超出依赖边界或依赖远重于所需时才自行实现。

## 开发与校验命令

从仓库根目录运行。可用 `just`（[justfile](justfile)）或直接调用 `scripts/verify_repo.py`，按改动范围选择校验，交付前运行完整入口：

```sh
just check                                                      # 仅校验当前 git diff 受影响范围
just hygiene                                                    # cargo-shear + cargo-deny + typos
uv run --no-sync python scripts/verify_repo.py rust
uv run --no-sync python scripts/verify_repo.py contracts dictionary
uv run --no-sync python scripts/verify_repo.py py-worker scripts
uv run --no-sync python scripts/verify_repo.py desktop tauri
uv run --no-sync python scripts/verify_repo.py prompt-ide
uv run --no-sync python scripts/verify_repo.py hygiene length
uv run --no-sync python scripts/verify_repo.py                  # 全量验收（等价 just verify）
```
