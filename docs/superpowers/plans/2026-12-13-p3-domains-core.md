# 计划 3：领域切片一 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 Go 地基上实现词典、工作流与合集、生成与运行、素材与媒体四个领域，以及它们依赖的 ComfyUI 与语言模型适配器；每个领域以台账为规格、以命令行端到端测试验收。

**Architecture:** 每个领域是 `internal/domain/<名称>` 下的一个包，实现 `host.DomainModule`：自带表结构片段、作业种类、能力目录操作与配置键。外部对象各有一个适配器包 `internal/adapter/<名称>`，领域只经适配器接触外部系统。领域之间只允许下列依赖：`generation → assets、workflows、compute`、`workflows → dictionary、compute`（`compute` 在计划 4 实现，本计划先由 `workflows` 与 `generation` 依赖一个只含 `ActiveTarget` 方法的接口，计划 4 提供实现）。

**Tech Stack:** Go；`github.com/coder/websocket`（ComfyUI WebSocket）、`golang.org/x/image`（缩放）、`github.com/klauspost/compress/zstd`（如需快照）。

**Spec:** [路线图](2026-12-13-roadmap.md)；台账区域 `dictionary`、`workflows`、`generation`、`assets`；[架构审计与整改方案](../../architecture-refactor-plan.md) P0-1、P1-4 与附录配置清单的“生成与 Studio”“词典、存储与基础设施”。

## Global Constraints

- 路线图的全局约束全部适用。
- **切片流程**（本计划与计划 4 的每个领域任务都按此顺序）：
  1. **核定台账**：列出该区域全部条目；只为回答“外部系统怎样表现”和“这条行为指什么”去读旧 Rust 实现与 `v1.0.1`；补全 `defect`；新发现的旧缺陷登记为 `fix`，新发现的旧行为若不在台账中，默认不实现，确需保留时先登记再写。
  2. **先写验收**：命令行端到端测试 `tests/e2e/<领域>_test.go` 表达用户可见结果；纯计算逻辑写 `tests/kernel/domain/<领域>/` 不变量测试；测试名回填台账。
  3. **实现**：表结构片段、服务、操作、作业种类、配置键（加入 `config/registry.toml`）、可提案操作的快照器、媒体读取器。
  4. **收尾**：`verify_repo.py go ledger loc` 全绿，区域加入 `strict_areas`。
- 领域包对外只导出 `Module` 与被允许的下游需要的最小接口；不导出存储细节。
- 本计划与计划 4 合计不超过 Go 领域与适配器区域预算 20,000 行；本计划目标不超过 9,000 行。

## Review Focus

- ComfyUI 在运行中途断开：作业转为失败并给出“推理引擎连接中断”的错误码，已生成的输出仍归档。
- 两处同时编辑同一合集：后提交者得到 `CONFLICT`，命令行提示重新获取后再改。
- 导入的合集包含未知字段：拒绝导入并指出字段路径，不做兼容。
- 磁盘上缺失某个素材文件：列表照常返回并标记缺失，读取该媒体返回 `NOT_FOUND`。
- 词典自定义标签文件格式错误：启动不失败，词典功能报告该文件的行号错误，其余词条可用。

---

## File Structure

| 路径 | 职责 |
| --- | --- |
| `internal/adapter/comfyui/` | ComfyUI HTTP 与 WebSocket：`object_info`、提交、历史、进度帧、预览帧 |
| `internal/adapter/llm/` | OpenAI 兼容的对话补全，用于场景到标签扩写 |
| `internal/domain/dictionary/` | 词条加载、检索、拼写纠正、规则检查、自定义词条 |
| `internal/domain/workflows/` | 工作流目录、图规范化与子图展开、模式裁剪、控件结构、清理、合集与场景与预设文档、提示词编译、扩写 |
| `internal/domain/generation/` | 运行与批次、提交与等待、进度、产出归档 |
| `internal/domain/assets/` | 素材、用户标签、视觉工作区、内容寻址文件、缩略图、PNG 元数据、Studio 媒体、孤儿清理 |
| `tests/kernel/domain/{dictionary,workflows,generation,assets}/`、`tests/e2e/{dictionary,workflows,generation,assets}_test.go` | 验收 |

---

### Task 1: ComfyUI 与语言模型适配器

**Files:**
- Create: `internal/adapter/comfyui/{client.go,ws.go,types.go}`、`internal/adapter/llm/client.go`
- Test: `tests/kernel/adapter/comfyui_test.go`（对端为 `e2e/sim/fake_local_comfy.py`，迁入 `tests/sim/`）

**Interfaces:**
- `func NewClient(http *http.Client, cfg *config.Handle) *Client`；`ObjectInfo(ctx, baseURL string) (ObjectInfo, error)`、`Submit(ctx, baseURL string, prompt Prompt, clientID string) (PromptID, error)`、`History(ctx, baseURL string, id PromptID) (History, error)`、`Interrupt(ctx, baseURL string) error`、`Watch(ctx, baseURL, clientID string) (<-chan Frame, error)`（`Frame` 联合：`Progress{Node, Value, Max}`、`Executing{Node}`、`Preview{PNG []byte}`、`Executed{Node, Outputs}`、`Error{Message}`）
- 超时与重连参数来自配置（`runtime.comfyHttpTimeout`、`runtime.comfyHistoryTimeout`、`generation.historyPollInterval`，并在此任务注册上述键与原 `config/settings.json` 中的全部 `intelligence.*` 键，去掉 `Secs` 后缀）
- `llm.Client.Expand(ctx, req ExpandRequest) (ExpandResult, error)`；端点、模型、超时、温度来自 `intelligence.*`；密钥从钥匙串读取

- [ ] **Step 1:** 写失败测试：提交后能收到进度、执行完成与产出；连接中断时 `Watch` 通道关闭并返回分类错误；预览帧按 `generation.previewMetadataEvery` 节流。
- [ ] **Step 2–4:** 运行确认失败、实现、运行确认通过。
- [ ] **Step 5: 提交** — `git commit -m "feat(adapter): ComfyUI and LLM adapters"`

### Task 2: 词典

**Files:**
- Create: `internal/domain/dictionary/{module.go,load.go,search.go,spell.go,lint.go,custom.go,schema.go}`
- Test: `tests/kernel/domain/dictionary/`、`tests/e2e/dictionary_test.go`

**Interfaces:**
- 加载：启动时读取 `data/tags/` 源 CSV 构建内存索引；`BenchmarkLoad` 在用户机器上测量，若全量加载不超过 300 ms，删除 `data/tags/dictionary.wbdict.zst` 与其构建工具，不做快照；超过则以 `go generate` 生成 zstd 压缩的 Go 原生快照，快照不带版本字段
- 操作：`dictionary.search`、`dictionary.lookup`、`dictionary.lint`、`dictionary.translate`、`dictionary.rules.view`、`dictionary.rules.edit`、`dictionary.whitelist.add`
- 表：`studio_lint_rules`（User）
- 配置：`dict.search.defaultLimit`、`dict.search.singleCharScan`、`dict.index.prefixBucket`、`dict.index.spellBucket`、`dict.overlay.maxCsvBytes`

- [ ] **Step 1–5:** 按切片流程执行；不变量测试至少覆盖前缀与中文检索排序、拼写纠正距离、规则命中、自定义词条格式错误的行号报告。
- [ ] **Step 6: 提交** — `git commit -m "feat(dictionary): in-memory index, lint rules and custom tags"`

### Task 3: 工作流与合集

**Files:**
- Create: `internal/domain/workflows/{module.go,catalog.go,graph.go,modes.go,controls.go,sanitize.go,documents.go,compile.go,expand.go,schema.go,snapshot.go}`
- Modify: `crates/workflows/spec/` 中的 `workflow_modes.json` 与 `node_specs.json` 移到 `internal/domain/workflows/spec/` 并以 `embed` 读取；`tests/test_workflow_modes_parity.py` 改为比对新位置与 `custom_nodes/ComfyUI-Prompt-IDE/prompt_ide/workflow_modes.json`
- Test: `tests/kernel/domain/workflows/`（含 `tests/fixtures/workflow_modes_golden.json` 黄金测试）、`tests/e2e/workflows_test.go`

**Interfaces:**
- 操作：`workflow.list`、`workflow.view`（含控件结构；需要实例时经 `compute.ActiveTarget` 接口取得 ComfyUI 地址）、`collection.list|view|create|edit|delete|export|import`、`scene.list|view|create|edit|delete|compile`、`preset.list|create`、`intelligence.expand`
- 可提案：`collection.edit`、`scene.create`、`scene.edit`、`scene.delete`、`preset.create`；快照器按 `collection` 资源保存整份文档与修订
- 文档乐观并发：每次写入带 `revision`，不一致返回 `CONFLICT`；文档读取拒绝未知字段
- 表：`studio_collections`、`studio_presets`（User）

- [ ] **Step 1–5:** 按切片流程执行；黄金测试与 Python 节点包共用同一份期望输出；端到端覆盖乐观并发冲突返回 `CONFLICT`、导入含未知字段的合集被拒绝并指出字段路径。
- [ ] **Step 6: 提交** — `git commit -m "feat(workflows): graph normalization, mode pruning and collection documents"`

### Task 4: 素材与媒体

**Files:**
- Create: `internal/domain/assets/{module.go,assets.go,tags.go,workspace.go,thumbs.go,pngmeta.go,media.go,gc.go,schema.go,snapshot.go}`
- Test: `tests/kernel/domain/assets/`、`tests/e2e/assets_test.go`

**Interfaces:**
- 导出给其他领域：`type Archive interface { Import(ctx context.Context, c *work.Change, r io.Reader, origin Origin) (contract.AssetSummary, error) }`
- 操作：`asset.list`、`asset.view`、`asset.download`（命令行经通道 `readMedia` 写入本地文件）、`asset.import`、`asset.tag`（可提案）、`asset.delete`、`media.list`、`media.metadata`、`media.delete`、`workspace.list`、`workspace.add`、`workspace.remove`
- 媒体读取器：`blob`、`thumb`、`mask`；缩略图首次读取时生成并缓存，尺寸来自 `assets.thumbnailDim`
- 孤儿清理为作业种类 `assets.gc`（`LocalCPU`）
- 表：`assets`、`asset_user_tags`、`vision_workspace`（User）
- 配置：`assets.thumbnailDim`、`assets.lruEvictEvery`

- [ ] **Step 1–5:** 按切片流程执行；端到端覆盖：导入合成图片、磁盘缺失素材文件时列表标记缺失且读取返回 `NOT_FOUND`、令牌按图像级别读取媒体（`metadataOnly` 被拒）、标签修改由令牌发起时生成提案。
- [ ] **Step 6: 提交** — `git commit -m "feat(assets): content-addressed assets, thumbnails and media readers"`

### Task 5: 生成与运行

**Files:**
- Create: `internal/domain/generation/{module.go,runs.go,batches.go,submit.go,progress.go,schema.go}`
- Test: `tests/kernel/domain/generation/`、`tests/e2e/generation_test.go`

**Interfaces:**
- 作业种类：`generation.run`（本地实例为 `LocalGPU`，远程实例为 `RemoteSession`）、`generation.batch`（批次协调，`LocalCPU`；超过 `generation.batchProtectedThreshold` 张时为受保护操作）
- 进度契约：`contract.Progress{Phase: queued|sampling|decoding|archiving, Step, Total int, PreviewSHA string}`，供界面半调材质使用
- 操作：`run.submit`（`--wait` 由命令行订阅事件直到终态）、`run.list`、`run.view`、`run.download`、`run.cancel`、`run.delete`、`batch.submit`、`batch.list`、`batch.view`、`batch.cancel`、`batch.resume`
- 产出经 `assets.Archive` 在同一次变更中登记
- 表：`runs`、`run_outputs`、`batches`、`batch_workflows`、`batch_items`（User）
- 配置：`generation.runWaitTimeout`、`generation.historyPollInterval`、`generation.historyPollTimeout`、`generation.previewMetadataEvery`、`generation.batchProtectedThreshold`（新增）

- [ ] **Step 1–5:** 按切片流程执行；端到端用 ComfyUI 替身覆盖：提交并等待完成、产出出现在素材中、取消运行后替身收到中断、ComfyUI 断开时作业失败且已有产出保留。
- [ ] **Step 6: 账目** — `scripts/loc.py --budget` 通过，本计划新增 Go 代码不超过 9,000 行。
- [ ] **Step 7: 提交** — `git commit -m "feat(generation): runs, batches and progress through the work mechanism"`
