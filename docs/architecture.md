# Comfy Workbench Architecture Specification

Current clean-slate architecture of Comfy Workbench: a **Go Modular Monolith Kernel** (`internal/*`, `cmd/workbench`, `cmd/desktop`), **Wails v3 Native Desktop Shell** (`cmd/desktop` + `apps/desktop`), **Generated Cross-Language Contracts** (`packages/protocol`, `python/workbench_worker/schemas`, `internal/config/generated.go`), **Stateless Crash-Isolated Python Compute Workers** (`python/workbench_worker`), and **Headless ComfyUI Nodes** (`custom_nodes/ComfyUI-Prompt-IDE`).

For exact live package, operation, and table counts, see [ARCHITECTURE_MAP.md](../ARCHITECTURE_MAP.md).

## 1. Repository Topology

```text
comfy-workbench/
├── go.mod                      # Go module root (pure-Go SQLite via modernc.org/sqlite + Wails v3)
├── pnpm-workspace.yaml         # Frontend & generated TS protocol workspace
├── pyproject.toml              # Python 3.12+ workspace, ruff & strict basedpyright config
├── config/registry.toml        # Single source of truth for settings, thresholds, timeouts & ports
├── manifest.toml               # Pinned ComfyUI 0.47.3, 37 models, ONNX vision assets & bundled nodes
├── cmd/
│   ├── workbench/              # Sole CLI entrypoint (Named Pipe / Unix Domain Socket client + host runner)
│   └── desktop/                # Wails v3 Windows WebView2 GUI shell & main.DesktopBridge RPC surface
├── internal/
│   ├── contract/               # Canonical DTOs, ErrorCode, Build stamp, events & pipe frames
│   ├── diag/                   # Trace context, JSONL diagnostic stream & dual-plane APIError projection
│   ├── store/                  # SQLite WAL read/write pools, 28 single-state tables & SHA-256 blob store
│   ├── config/                 # Layered config loader & generated typed getters
│   ├── external/               # Subprocess supervisor, stdio JSON-RPC, keyring, local pipe & 127.0.0.1 SSH tunnel
│   ├── work/                   # Persistent background job engine (interactive input & risk approvals)
│   ├── auth/                   # Owner/Agent principals, cw_ag_* tokens, GrantSpec, Proposals & audit log
│   ├── catalog/                # 144-operation dispatch table, grant/proposal gate, event bus & media gate
│   ├── adapter/                # comfyui, colab, visionworker, llm adapters
│   ├── domain/                 # 8 isolated domains: dictionary, assets, models, workflows, generation, compute, vision, training
│   ├── host/                   # Composition root, pipe frame server & Wails DesktopBridge / Fail-Closed AssetHandler
│   └── cli/                    # CLI command tree, table/JSON formatter & auto-spawn client
├── tools/
│   ├── configgen/              # Compiles config/registry.toml -> internal/config/generated.go
│   ├── contractgen/            # Compiles Go Catalog/DTOs -> packages/protocol & python/workbench_worker/schemas
│   └── archgate/               # Enforces AG-01..AG-09 AST and package DAG boundaries
├── packages/protocol/          # Generated @comfy-workbench/protocol TypeScript definitions
├── apps/desktop/               # Single-topology React 19 + Vite 8 + Tailwind v4 + Radix UI desktop frontend
├── python/workbench_worker/    # Stateless stdio JSON-RPC workers (vision_worker, cv_worker, colab_worker)
├── custom_nodes/               # Headless ComfyUI-Prompt-IDE inference nodes & mode-pruning hook
├── scripts/                    # Unified launcher, verify_repo, loc budget gate, archmap & portable packager
└── tests/                      # Go kernel/e2e tests, local simulators & cross-language boundary tests
```

## 2. Core Invariants

1. **Zero Local HTTP Server & Single External Interface**: The Go host exposes **no** local HTTP API, **no** browser `--web` mode, and **no** sidecar protocol server. External scripts and AI agents communicate exclusively through the `workbench` CLI over an OS-authenticated local Named Pipe (`\\.\pipe\...` on Windows) or `0600` Unix Domain Socket.
2. **Single-Topology Wails v3 Desktop IPC**: The React frontend communicates in-process with `cmd/desktop` exclusively via `apps/desktop/src/infra/ipc.ts` (`Call.ByName("main.DesktopBridge.{BootStatus,Dispatch,PickFiles,PickDirectory}")` and `Events.On("workbench:event")`), with binary assets served through `host.NewAssetHandler` (`/_wb/media/{blob,original,thumb,mask}/<sha>`) using Fail-Closed headers (`X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, `Cross-Origin-Resource-Policy: same-origin`).
3. **Single-State Schema & Zero Versioning**: Code, SQLite DDL, and portable manifests carry zero version fields or `ALTER TABLE` runtime migrations; artifacts are identified solely by `contract.Build` (`YYYYMMDD.HHMM+<sha7>`).
4. **Default-Deny Agent Security & Fail-Closed Media**: `Agent` tokens (`cw_ag_*`) default to zero access, require explicit `GrantSpec` area/resource permissions, intercept `WriteProposal` mutations into reviewable `Proposal` records, pause `RiskProtected` remote operations in `awaiting_approval`, and treat `unknown` asset safety levels as shielded (`Fail-Closed`).
