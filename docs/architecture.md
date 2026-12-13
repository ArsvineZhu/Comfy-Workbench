# Comfy Workbench Architecture Specification

Current architecture of Comfy Workbench: a **Rust Modular Monolith Control Plane** (`crates/*`, `apps/server`, `apps/cli`), **Tauri v2 Desktop Shell** (`apps/desktop/src-tauri`), **React 19 + TypeScript UI** (`apps/desktop/src`, `packages/{protocol,client}`), **Crash-Isolated Python Compute Workers** (`python/workbench_worker`), and **Headless ComfyUI Nodes** (`custom_nodes/ComfyUI-Prompt-IDE`).

---

## 1. Repository Layout & Dependency Direction

```text
Comfy-Workbench/
├── Cargo.toml                  # Workspace root (Edition 2024, resolver = "3")
├── rust-toolchain.toml         # Pinned stable toolchain (>= 1.97)
├── .cargo/config.toml          # TS_RS_EXPORT_DIR & shared workspace env
├── pnpm-workspace.yaml         # apps/desktop, packages/*, e2e
├── config/settings.json        # Canonical settings schema & defaults (Rust + TS)
├── manifest.toml               # ComfyUI pin, 37 models, all 4 vision models, sync & profiles
├── crates/
│   ├── contracts/              # Canonical wire, RPC, event & error DTOs (ts-rs + schemars)
│   ├── platform/               # Single-owner infra: store, config, secrets, files, network, transfer, process, jobs, events
│   ├── auth/                   # Principal, scoped Agent tokens (cw_ag_*), grants, proposals & privacy projector
│   ├── assets/                 # Content-addressed media identity, blobs, thumbnails & references
│   ├── dictionary/             # Single zstd+postcard snapshot of 155k tags, spellcheck & NSFW classification
│   ├── models/                 # Model registry, verification, install inventory
│   ├── workflows/              # 100% Rust LiteGraph compilation, declarative mode pruning, sanitizer & traces
│   ├── generation/             # Single & batch run orchestration, ComfyUI WS/HTTP bridge, output archiving
│   ├── vision/                 # Vision orchestration delegating ONNX/OpenCV math to Python workers
│   ├── training/               # LoRA/LoCon projects, dataset audit/prepare, calibration & detached training state machine
│   ├── compute/                # Provider trait + Local, Colab, External ComfyUI providers & SSH tunnel lifecycle
│   ├── core/                   # Composition root wiring platform + domains into AppServices
│   ├── api/                    # Axum HTTP + SSE + SPA host (currently depends on every domain crate; target: catalog projection only)
│   └── mcp/                    # Official Rust MCP SDK (rmcp): stdio + Streamable HTTP /mcp
├── apps/
│   ├── server/                 # Standalone `comfy-workbench-server` daemon (single-instance lock + attach-or-spawn)
│   ├── cli/                    # `workbench` Rust CLI (JSON mode, `--agent-token`, `mcp`)
│   └── desktop/                # React 19 + Vite UI + Tauri v2 native host
├── packages/
│   ├── protocol/               # Generated TypeScript contracts from `crates/contracts` (`ts-rs`)
│   └── client/                 # Unified typed HTTP/SSE client & error handling for Studio, Hub & Web
├── python/
│   ├── pyproject.toml          # Single slim `uv` compute venv (ML/SDK only; zero HTTP/SQLite)
│   └── workbench_worker/       # 3 isolated stdio NDJSON JSON-RPC 2.0 workers + generated JSON Schemas
├── tests/                      # Cross-language mode parity, boundary invariants & portable build tests
└── e2e/                        # Full-stack Playwright suite (server + SPA + CLI + MCP + isolated simulators)
```

**Hard Dependency Rules:**
- Top-level binaries (`apps/{server,cli}`, Tauri) depend on `crates/{core,api,mcp}` — never directly on SQLite or raw vendor HTTP clients.
- Domain crates depend on `crates/{contracts,platform,auth}` and explicit public APIs of sibling domains; circular crate dependencies are forbidden by Cargo.
- No compatibility layers, versioned fallback tables, or runtime SQLite schema migrations (`ALTER TABLE` / `PRAGMA table_info`).
- Known divergences from the target architecture (all domain tables defined in `crates/platform`, no schema fingerprint, authorization checks spread across adapters and domains, three hand-written entry surfaces) are tracked in [the remediation plan](architecture-refactor-plan.md).
- Legacy v1 sources and the one-time `import-v1` offline migration tool are archived under Git tags `archive/v1-legacy` and `archive/v1-importer`.

---

## 2. Single-Owner Infrastructure (`crates/platform`)

| Module | Sole Responsibility | Owned Mechanism / Boundary |
| --- | --- | --- |
| `store` | SQLite connection & transactions | `rusqlite 0.43` (`bundled`), WAL, `foreign_keys=ON`, `busy_timeout=5000`, `TransactionBehavior::Immediate`, explicit `with_read`/`with_write` closures |
| `config` | Manifest, host topology & runtime lock | Parses `manifest.toml` (incl. all 4 vision models), non-secret `local.toml`, `data_dir` precedence, `fs4` `.workbench.lock` + atomic `.workbench.runtime.json` |
| `secrets` | Sensitive credentials | `keyring 4.2` OS credential store (+ isolated test backend); **hard-denied** from all `Principal::Agent` views |
| `files` | Content blobs & OS FS safety | SHA-256 `assets/blobs/{sha[0..2]}/{sha}`, atomic write-temp-rename, Windows reserved name checks, NTFS/ReFS `ChangeTime` helper, bounded LRU cache eviction |
| `network` | Workbench HTTP & WS policies | Policy-scoped `reqwest 0.13` clients (`loopback` with `.no_proxy()`, `external` with proxy + cross-host redirect `Authorization` stripping), typed `NetworkError` |
| `transfer` | Resumable large transfers | Streaming HTTP Range download/upload, cancellation token, progress callback, `.part` temp staging, SHA-256 verification before commit |
| `process` | Child process supervision | Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) + `CREATE_NO_WINDOW`, Unix process groups, `Managed` vs `External` ownership, NDJSON stdio `JsonRpcProcess` |
| `jobs` | Durable async task engine | SQLite-backed Tokio scheduler replacing fragmented thread pools; `origin_principal_id`, `awaiting_approval` & `waiting_input` gates, startup orphan reconciliation |
| `events` | Scoped real-time event bus | `tokio::sync::broadcast` with `(topic, resource_ref, sensitivity)`; SSE & MCP streams drop unauthorized events before serialization |

### Target SQLite Schema Groups (Owned by `store`, Queried per Domain)
1. **Assets & Vision**: `assets`, `vision_workspace`, `asset_tags`, `asset_palettes`, `asset_character_colors`, `asset_watermark_regions`, `asset_watermark_candidates`, `media_nsfw_cache` (plus normalized `run_outputs` references).
2. **Workflows & Studio**: `studio_collections` (with indexed summary columns `workflow_name`, `scene_count`, `character_lora`), `studio_presets`, `studio_lint_rules`.
3. **Runs & Batches**: `runs`, `run_outputs`, `batches` (`kind IN ('single', 'collection')`), `batch_workflows`, `batch_items` (`ON DELETE CASCADE`, monotonic deadlines).
4. **Jobs & Logs**: `jobs`, `job_logs`.
5. **LoRA Projects**: `lora_projects`, `lora_project_items` (single SSOT in SQLite; `project.toml`, `exclude.txt`, and dataset `.txt`/RGBA files emitted solely as build artifacts).
6. **Settings & Runtime State**: `settings` (replacing `settings.json` + lockfile), `runtime_state`, `remote_model_catalogs`.
7. **Agent Security**: `agent_tokens`, `agent_grants`, `agent_proposals`, `agent_audit_log`.

---

## 3. Workflow Engine & 155k Dictionary in Rust

- **`crates/workflows`**: Owns 100% of LiteGraph graph normalization, subgraph flattening (`<outer>:<inner>`), widget/control schema extraction, declarative mode evaluation/pruning (`PromptIDEWorkflowModes`, `ComfySwitchNode`, `PromptIDESkinLightingGrade`), workflow sanitization, and output stages. Driven by an embedded declarative spec (`workflow_modes.json` + node spec metadata) rather than hardcoded Chinese title strings or dual Python implementations. The same `workflow_modes.json` is synced to `ComfyUI-Prompt-IDE` and verified by a shared golden JSON test corpus.
- **`crates/dictionary`**: Compiles locked `data/tags/*` CSVs into one zstd-compressed `postcard` binary snapshot (`~3 MB`), owned by Rust for `<1 ms` bilingual prefix/trigram/CJK search, Damerau-Levenshtein spellcheck, and authoritative NSFW tag classification across Server, CLI, MCP, Hub, and Studio (loopback HTTP + tiny hot-tag cache; optional WASM target for remote `--web`).

---

## 4. Python Compute Workers (`python/workbench_worker/`)

A single slim `uv`-managed compute environment runs **3 crash-isolated NDJSON JSON-RPC 2.0 stdio workers** (zero SQLite, zero HTTP servers, zero direct asset mutations; binary images/masks exchanged via file paths only):

1. **`vision-worker`** (warm resident, lazy-spawned, idle-reaped): `vision.tag` (PixAI FP16), `vision.subject_mask` (U²-Net), `vision.detect_watermarks` (YOLO11), `vision.oklab`, `vision.unload`. Defaults to GPU-first (DirectML enabled in the isolated worker on Windows with automatic CPU fallback), U²-Net CPU anti-spin threads + disabled graph opt, PixAI float-channel resize + `enable_mem_pattern=False`, and YOLO11 960 + 4×640 crops.
2. **`cv-worker`** (isolated single-flight, hard 12s timeout + Job-Object respawn): `cv.extract_character_colors`. Preserves `OPENBLAS_NUM_THREADS=1`, `OMP_NUM_THREADS=1`, `cv2.setNumThreads(1)`, `<5` unique-color GrabCut hang guard, and deterministic seed consensus.
3. **`colab-worker`** (on-demand during cloud sessions/training): wraps Windows `google-colab-cli` & Jupyter kernel adapters. Preserves HTTP 411 `unassign` XSRF fallback, stale `stop` server check, unbuffered `drivemount` bridged over `$/prompt_request` / `$/prompt_reply`, WebSocket-loss kernel restart, busy-kernel keepalive, 4 MiB resumable upload + SSH fallback, ANSI traceback stripping, and HTTP 429 orphaned `sshd` slot cleanup.

**Worker Framing Protocol:** On startup, each worker duplicates fd 1 (`os.dup(1)`) as its exclusive RPC output pipe and redirects `sys.stdout` → `sys.stderr` (`PYTHONUTF8=1`, `PYTHONUNBUFFERED=1`). Progress, logs, interactive prompts, and cooperative cancellation flow via `$/progress`, `$/log`, `$/prompt_request`, `$/prompt_reply`, and `$/cancel`.

---

## 5. Agent-Native Interface & Default-Deny Privacy Isolation

Enforced inside `crates/auth` + `ScopedStore` + `crates/events` + `crates/jobs` across **HTTP (`axum`)**, **MCP (`rmcp 3.12.1` stdio + `/mcp` Streamable HTTP)**, and **`workbench` CLI**:

- **Principals**:
  - `Principal::Owner`: Local Desktop Tauri or authenticated Web UI session (`HttpOnly; SameSite=Strict` cookie + short-lived signed media URLs; zero bearer tokens in URLs).
  - `Principal::Agent { token_id, capabilities, expires_at }`: User-minted scoped bearer `cw_ag_*`.
- **Default-Deny & Hard Deny List**:
  - Unscoped Agents may only call public metadata/tooling (`meta:read`: health, workflow schemas, tag dictionary search/lint, model catalog names, redacted job status).
  - **Hard-denied regardless of grants**: `secrets` values, raw host absolute paths (`data_dir`, `local.toml`, `comfy_root`, `resolvedPath`), ungranted collections/scenes/runs/assets/LoRA projects, and unsanitized workflow/PNG prompt metadata.
- **Scoped Grants & Proposals**:
  - UI ("Share with Agent" sheet + top-bar status pill with **Revoke All**) issues resource-scoped, TTL-bound `agent_grants` (`metadata_only` vs `image_bytes`; NSFW pixels and `TagToken.redacted == true` terms masked unless explicitly opted in).
  - Unauthorized access returns structured `ApiError { code: "GRANT_REQUIRED", details: { resourceKind, resourceId, suggestedAccess } }`.
  - Agent edits target `agent_proposals` for explicit user Apply/Discard in Studio so undo history stays intact; cloud/training/large-batch jobs enter `awaiting_approval` until user confirmation.

---

## 6. Standalone Server & Desktop Attach Protocol

`apps/server` (`comfy-workbench-server`) owns `<data_dir>/.workbench.lock` (`fs4` exclusive advisory lock) and atomically maintains `<data_dir>/.workbench.runtime.json` (`{ pid, port, token, startedAt, mode, apiVersion }`). Tauri v2 (`--attach-or-spawn`) and `--web` either start the single core daemon or attach cleanly to the running instance for that `data_dir`, preventing competing SQLite writers and orphan batch schedulers.
