# Agent 与开发者工作流指南

使用 [仓库索引](../INDEX.md) 与 [自动拓扑图谱](../ARCHITECTURE_MAP.md) 定位模块，使用 [术语表](../GLOSSARY.md) 确认领域对象，架构约束见 [架构规格](architecture.md) 与 [通用架构规范](architecture-principles.md)。修改业务路径时，沿着 **桌面前端（`apps/desktop`）或 `workbench` CLI -> `internal/catalog` -> `internal/domain/*` -> `internal/store` / `internal/adapter/*` -> Python Worker** 端到端核对行为。

## 1. 本地开发环境准备

确保已安装 Go 工具链（Go 1.26+）、[uv](https://docs.astral.sh/uv/) 与 Node 24 / pnpm 12，以及质量工具 `golangci-lint`、`deadcode`、`gotestsum`、`ruff`、`basedpyright`：

```sh
./bootstrap.sh --build   # Windows 运行 bootstrap.cmd --build
```

## 2. 分层校验范围（`scripts/verify_repo.py`）

| 校验范围 | 命令 | 覆盖内容 |
| --- | --- | --- |
| 契约与拓扑一致性 | `python3 scripts/verify_repo.py contracts` | `tools/configgen --check`、`tools/contractgen --check`、`gen_architecture_map.py --check` |
| Go 内核与领域 | `python3 scripts/verify_repo.py go` | `tools/archgate`（`AG-01`..`AG-09`）、`deadcode ./cmd/...`、`golangci-lint run`、`go test -race ./tests/...` |
| 桌面前端与协议 | `python3 scripts/verify_repo.py desktop` | `packages/protocol` 与 `apps/desktop` 的 `tsc --noEmit`、`oxlint --deny-warnings`、`knip --production`、`vitest run` |
| Python Worker | `python3 scripts/verify_repo.py py-worker` | `ruff check`、`ruff format --check`、`basedpyright`、`python/tests` 单测 |
| 无头推理节点 | `python3 scripts/verify_repo.py prompt-ide` | `ComfyUI-Prompt-IDE` 的 `ruff`、`basedpyright` 与节点单测 |
| 脚本与边界门禁 | `python3 scripts/verify_repo.py scripts length loc` | 启动/便携包脚本测试、架构边界测试、单文件长度上限与 LOC 预算校验 |
| 终态全量验收 | `python3 scripts/verify_repo.py --final` | 并行运行全部范围并强制校验 5 大区域 LOC 上限与 `10% – 15%` 测试/生产代码比 |

当修改了 [config/registry.toml](../config/registry.toml)、操作目录输入输出类型或增删 Go 包 / SQLite 表 / 前端领域时，先同步生成物：

```sh
go run ./tools/configgen
go run ./tools/contractgen
python3 scripts/gen_architecture_map.py
```

## 3. 外部 AI Agent 接入（唯一 `workbench` CLI）

外部 Agent 统一通过 `workbench` 命令行并携带受限令牌 `cw_ag_*`（或环境变量 `WORKBENCH_TOKEN`）工作，不开启任何 HTTP 服务：

1. **Owner 签发受限令牌**：在桌面端右上角 **Agent** 面板或终端执行 `workbench auth token create`，按最小权限授予具体资源与图像级别（默认 `none`）。
2. **Agent 查询与提交提案**：执行 `workbench --token cw_ag_<token> <namespace> <command> --json`。对受保护写操作的修改将返回暂存 `Proposal`，由用户在桌面端审阅差异后合并。
3. **高风险作业人工审批**：涉及远端 Colab 实例分配或训练启动的作业会停留在 `awaiting_approval`，必须由 Owner 在桌面端或通过 `workbench job approve <id>` 明确放行。
