# Comfy Workbench 开发与 Agent 指南

使用 [仓库索引](../INDEX.md) 定位模块，使用 [术语表](../GLOSSARY.md) 确认领域对象，架构设计与演进约束见 [架构规格](architecture.md)、[通用架构规范](architecture-principles.md) 与 [架构审计与整改方案](architecture-refactor-plan.md)。修改业务路径时，沿着 前端 / CLI / MCP -> Rust API -> Domain Service -> SQLite / Worker 端到端核对行为。需要刷新本地代码图谱时运行 `codegraph index`。

## 准备开发环境

确保已安装 Rust 工具链（`rustup` 含 `clippy`、`rustfmt`）、[uv](https://docs.astral.sh/uv/) 与 Node 24 / pnpm 12；建议同时安装质量工具链 `just`、`cargo-nextest`、`cargo-shear`、`cargo-deny` 与 `typos-cli`：

```sh
uv sync --locked --dev
uv sync --locked --project python --extra colab --dev
pnpm install --frozen-lockfile
```

依赖就绪后使用 `uv run --no-sync` 或 [justfile](../justfile)（`just --list`）调用任务。刷新本地代码图谱运行 `just index`（即 `codegraph index`）。验收无头节点时，可用 `--prompt-ide-python PATH` 复用已有 PyTorch 解释器，或首次加 `--install-torch` 在 `.venv-prompt-ide` 中准备 CPU 测试环境。

## 分层校验、质量工具链与增量范围

从仓库根目录运行统一入口 [scripts/verify_repo.py](../scripts/verify_repo.py) 或对应的 `just` 快捷命令（本地与 CI 共用）：

| 变动范围 | `verify_repo.py` 命令 | `just` 快捷 | 覆盖内容 |
| --- | --- | --- | --- |
| Rust 核心与 CLI | `uv run --no-sync python scripts/verify_repo.py rust` | `just rust` | `cargo fmt --check`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo-nextest`（[.config/nextest.toml](../.config/nextest.toml)） |
| 协议契约导出 | `uv run --no-sync python scripts/verify_repo.py contracts` | `just contracts` | Rust `ts-rs` / `schemars` 导出产物一致性（更新产物用 `just contracts-update`） |
| 双语词库索引 | `uv run --no-sync python scripts/verify_repo.py dictionary` | `just dict` | `data/tags/dictionary.wbdict.zst` 与源 CSV 校验一致（重建用 `just dict-build`） |
| Python Worker | `uv run --no-sync python scripts/verify_repo.py py-worker` | `just py` | `python/` 下 Ruff、BasedPyright strict 与 Worker 单测 |
| 前端与 TS SDK | `uv run --no-sync python scripts/verify_repo.py desktop` | `just desktop` | `oxlint`（[.oxlintrc.json](../.oxlintrc.json)）、`tsc`、`vitest`、`knip`、`vite build` |
| Tauri v2 原生壳 | `uv run --no-sync python scripts/verify_repo.py tauri` | `just tauri` | `apps/desktop/src-tauri` 的 `cargo fmt --check` 与 `clippy -D warnings` |
| 无头 ComfyUI 节点 | `uv run --no-sync python scripts/verify_repo.py prompt-ide` | `just prompt-ide` | `custom_nodes/ComfyUI-Prompt-IDE` 的 Ruff、BasedPyright strict 与节点单测 |
| 脚本与架构边界 | `uv run --no-sync python scripts/verify_repo.py scripts` | `just scripts` | `scripts/` & `tests/` 的 Ruff、BasedPyright strict、模式裁剪一致性与仓库边界测试 |
| 仓库卫生门禁 | `uv run --no-sync python scripts/verify_repo.py hygiene` | `just hygiene` | `cargo-shear`、`cargo-deny check bans licenses sources`（[deny.toml](../deny.toml)）与 `typos`（[_typos.toml](../_typos.toml)） |
| 文件长度门禁 | `uv run --no-sync python scripts/verify_repo.py length` | `just length` | 按 [.config/skills/length.toml](../.config/skills/length.toml) 检查行数告警与阻断 |
| 全栈端到端测试 | `uv run --no-sync python scripts/verify_repo.py e2e` | `just e2e` | Playwright 全栈验收（服务端 + SPA + CLI + MCP + 隔离模拟器） |
| 变更增量 / 全量 | `uv run --no-sync python scripts/verify_repo.py --changed` / 无参数 | `just check` / `just verify` | 自动推导 `git diff` 受影响范围，或执行全量验收 |

常用选项：

- `--changed`（`just check`）：按 `git diff` 自动推导受影响范围，适合快速迭代回归。
- `--json`（`just verify-json`）：输出结构化诊断 JSON（`ok`、`seconds`、`scopes`、`failed` 失败尾部摘要与 `checks` 明细），供 AI Agent 直接消费。
- `--jobs N` / `--verbose`：控制并发度或展开通过项的完整输出。

## 接入外部 AI Agent（MCP 与 CLI）

Comfy Workbench 通过受控的 MCP 协议与 `--json` CLI 暴露能力，严禁直接读取用户本地数据库或私有目录。

### 签发令牌与资源授权

1. 在桌面端右上角 **Agent** 浮层 -> **管理令牌**（或运行 `workbench agent token-mint`）创建 `cw_ag_*` 令牌并勾选所需 `AgentCapability`。
2. 在 Studio 场景、运行历史或 LoRA 工具栏点击 **共享给 Agent**（或运行 `workbench agent grant`），为单个资源授予 `read` / `propose` / `run` 权限、选择 `MediaPolicy`（默认 `metadataOnly`）与 TTL。
3. 随时在右上角 **Agent** 浮层审批待确认作业、撤销单个授权或一键 **全部撤销**。

### MCP 连接方式

- **Stdio（推荐本地 Agent 客户端）**：
  ```sh
  workbench mcp --agent-token cw_ag_<token>
  ```
- **Streamable HTTP（远程或浏览器侧工具）**：
  `http://127.0.0.1:<port>/mcp`，携带请求头 `Authorization: Bearer cw_ag_<token>`。
- **结构化 CLI**：
  ```sh
  workbench --json --agent-token cw_ag_<token> dict search 1girl --limit 10
  workbench --json --agent-token cw_ag_<token> workflows list
  workbench --json settings schema
  ```

## 使用合成数据与隔离目录调试

严禁在调试、测试或截图时读取仓库中的 `local.toml`、`studio_data/` 或 `user/prompt-ide/`。

- **Rust 端到端测试**：`crates/api/tests/` 与 `apps/cli/tests/` 均使用 `tempfile::TempDir` 创建隔离数据目录与本地模拟 ComfyUI，验证 HTTP、SSE、HMAC 媒体签名、Agent 权限与审批门禁。
- **隔离运行完整后端 + 前端（含 Playwright CLI 验收）**：
  ```sh
  cargo run -p comfy-workbench-server -- --web --port 0 --data-dir /tmp/wb-smoke --spa-dir apps/desktop/dist
  ```
  使用输出的本地端口与 `#token=` 链接在无头浏览器中驱动真实前端交互，只注入合成测试图片与临时合集。
- **前端定向测试**：运行 `pnpm --filter comfy-workbench-desktop run test <测试文件>` 或 `pnpm --filter @comfy-workbench/client run test`。
- **耗时排查**：在浏览器网络面板查看响应头中的 `Server-Timing` 与 `/api/events` SSE 推送延迟。

## 交付完成的定义

- 交付物在用户的真实使用形态中可用才算完成：改动涉及启动链路、持久化结构、Worker 依赖或打包时，必须从构建产物启动一次，并用上一版本生成的数据目录验证升级结果（正常启动或结构化拒绝）。
- 汇报只陈述实际执行过的验证及其覆盖范围；门禁全绿而用户报告失败时，先补一道会失败的门禁，再修代码。
- 修改表结构时同时登记数据等级；涉及用户数据的结构变化随版本附带一次性迁移工具，交付后从主干删除。

## 让测试保护用户目标

围绕用户操作、跨层协议与安全不变式编写测试：数据格式、权限拒绝（`GRANT_REQUIRED`）、NSFW 脱敏、`?token=` 拒绝与乐观并发冲突必须精确断言；视觉色彩与聚类断言应验证结构与容差范围，而非脆弱的精确像素值；工作流测试聚焦控件语义与模式裁剪结果，不绑定脆弱的节点编号。
