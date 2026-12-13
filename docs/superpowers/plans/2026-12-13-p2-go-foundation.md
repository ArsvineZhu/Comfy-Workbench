# 计划 2：Go 地基 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 一次建成五个横切机制（诊断、工作、存储、配置、外部接入）、契约生成、授权、能力目录、宿主与命令行引擎；领域切片只需在其上实现业务。

**Architecture:** 单个 Go 模块 `comfy-workbench`。机制包位于 `internal/` 下且互不依赖业务；`internal/catalog` 把每项能力声明一次并在唯一入口完成授权、错误记录与提案转写；`internal/host` 负责启动顺序与本地通道；`cmd/workbench` 同时是命令行与 `workbench host`。Go 类型是契约唯一来源，`tools/contractgen` 生成 TypeScript 与 JSON Schema。

**Tech Stack:** Go 最新稳定版；`modernc.org/sqlite`、`github.com/pelletier/go-toml/v2`、`github.com/invopop/jsonschema`、`github.com/Microsoft/go-winio`、`github.com/zalando/go-keyring`、`golang.org/x/sys`、`github.com/spf13/cobra`、`github.com/cli/go-gh/v2`（`tableprinter`、`jq`、`template`、`term`）、`go.uber.org/goleak`、`github.com/google/go-cmp`；golangci-lint v2；Node 端 `json-schema-to-typescript`。接入前用 Context7 核对接口。

**Spec:** [架构审计与整改方案](../../architecture-refactor-plan.md) 第二节、P0-1、P0-4 至 P0-6、P1-1、P1-2、第四节、第五节；[通用架构规范](../../architecture-principles.md) 第四至六章；[路线图](2026-12-13-roadmap.md)。

## Global Constraints

- 路线图的全局约束全部适用。
- 本计划实现的行为来自台账 `system`、`auth`、`config` 区域；完成后这三个区域进入严格模式。
- Go 机制与入口区域预算 10,000 行（含计划 5 的桌面壳，预留 800 行）。
- 包依赖方向：`diag` ← `store`、`config`、`external` ← `work` ← `auth` ← `catalog` ← `host` ← `cli`、`cmd/*`；`internal/domain/*` 只能依赖机制包、`contract` 与 `auth`（仅 `auth.Access` 等证明类型）。`config` 与 `work` 互不导入：`config.Handle` 通过构造时注入的 `config.Committer` 接口写文件（由 `work` 实现），`work` 在构造时接收宿主从配置快照取出的槽位上限与宽限，并在 `ConfigChanged` 事件时由宿主更新。
- 任何时刻 `go build ./...`、`go vet ./...`、`golangci-lint run`、`go test -race ./tests/...`、`go run ./tools/archgate` 全绿。

## Review Focus

- 命令行在桌面应用未安装（计划 5 之前）时被调用：提示运行 `workbench host`，退出码 1，不挂起。
- 同一数据目录启动第二个宿主：立即返回 `DATA_DIR_LOCKED`。
- `preferences.toml` 写错类型或拼错键：宿主启动失败并指出文件、键名与期望类型。
- 登录请求超时或被拒：`auth login` 以退出码 4 结束，钥匙串中不留记录。
- 宿主在命令行 `watch` 期间退出：命令行以退出码 1 结束并提示宿主已停止。

---

## File Structure

| 路径 | 职责 |
| --- | --- |
| `go.mod`、`.golangci.yml` | 模块与静态检查配置 |
| `internal/diag/` | 追踪上下文、诊断事件、诊断流写入与轮转、`Fault` 与对外投影、外部事件并入、按追踪查询 |
| `internal/store/` | SQLite 打开、表结构片段汇总、结构指纹、读写事务、内容寻址文件 |
| `internal/work/` | 变更入口、事件总线与回放、作业状态机、资源槽位、取消树、启动期回收 |
| `internal/config/` | 注册表生成物、`Handle`、`preferences.toml` 与 `tuning.json` 载体 |
| `internal/external/` | 出站 HTTP、子进程监督与 Worker 客户端、本地通道、钥匙串、系统目录 |
| `internal/contract/` | 跨边界类型与和类型约定 |
| `internal/auth/` | 令牌、资源范围、一次决定、审计、登录请求、提案机制 |
| `internal/catalog/` | 描述符、调度、事件订阅过滤、媒体读取钩子 |
| `internal/host/` | 启动顺序、本地通道服务、关闭顺序 |
| `internal/cli/` | 由描述符生成命令树、输出、退出码、连接、登录、`host` 子命令 |
| `cmd/workbench/main.go` | 命令行入口 |
| `config/registry.toml` | 配置唯一声明源（取代 `config/settings.json`） |
| `tools/{archgate,contractgen,configgen}/` | 结构门禁、契约生成、配置代码生成 |
| `tests/kernel/<包>/`、`tests/e2e/` | Go 测试 |

---

### Task 1: 模块骨架与门禁

**Files:**
- Create: `go.mod`、`.golangci.yml`、`tools/archgate/{main.go,rules.go,allow.toml}`
- Modify: `scripts/verify_repo.py`（新增 `go` 范围并进入默认全量）
- Test: `tests/kernel/archgate/archgate_test.go`

**Interfaces:**
- golangci-lint 启用：`errcheck`、`errorlint`、`exhaustive`（枚举分支必须写全）、`forbidigo`（禁止 `fmt.Print*`、`log.*`、`os.Getenv` 出现在 `internal/` 中，配置与引导参数之外）、`depguard`（上述依赖方向）、`gocritic`、`revive`、`unparam`、`nilerr`
- `archgate` 规则（基于 `go/packages` 与 `go/ast`）：`go` 语句只在 `internal/{work,external,host}`；`internal/` 与 `cmd/` 中没有 `_test.go`；禁用命名后缀与包名；领域包只能从 `internal/auth` 导入 `Access`、`ImageLevel`、`WriteMode`；`net.Listen` 只在 `internal/external/pipe`；领域与适配器包内除 `-1`、`0`、`1`、`2` 及 `tools/archgate/allow.toml` 登记的科学/协议常数外，禁止裸数值字面量（配置默认值只留在 `config/registry.toml`）
- `verify_repo.py go`：`go build ./...`、`go vet ./...`、`golangci-lint run`、`go test -race -count=1 ./tests/...`、`go run ./tools/archgate`

- [ ] **Step 1: 写失败测试** —— 对样例包：`internal/domain/x` 中出现 `go f()` 报一处；出现 `internal/x/x_test.go` 报一处；领域包导入 `auth.Caller` 报一处；领域包内出现未登记的裸浮点阈值 `0.32` 报一处。
- [ ] **Step 2–4:** 运行确认失败、实现、运行确认通过。
- [ ] **Step 5: 提交** — `git commit -m "build(go): module skeleton, lint and architecture gate"`

### Task 2: 诊断机制

**Files:**
- Create: `internal/diag/{trace.go,event.go,stream.go,fault.go,query.go}`
- Test: `tests/kernel/diag/diag_test.go`

**Interfaces:**
- `func WithTrace(ctx context.Context, t Trace) context.Context`、`func TraceFrom(ctx context.Context) Trace`；`Trace{ID, SpanID, ParentSpanID string}`，`func (t Trace) Child() Trace`
- `type Event struct { At time.Time; TraceID, SpanID string; Source Source; Level slog.Level; Name string; Fields map[string]any }`，`Source` 取值 `core`、`ui`、`worker:<名称>`
- `func OpenStream(dataDir string, limits StreamLimits) (*Stream, error)`：写 `<dataDir>/logs/diagnostics.jsonl`，按 `limits.MaxBytes` 轮转、保留 `limits.Keep` 个；`func (s *Stream) Logger() *slog.Logger`（JSON 处理器，自动附加上下文中的追踪）；`func (s *Stream) RecordExternal(e Event)`（写入前脱敏 `cw_ag_` 令牌、`Authorization` 值与常见密钥模式）
- `type Fault struct`（字段不导出）：`func Wrap(err error, code contract.ErrorCode, params map[string]any) error`；`func Project(ctx context.Context, err error) contract.APIError`：用 `errors.As` 取出最近的 `Fault`，没有则为 `INTERNAL_ERROR`；投影只含错误码、参数、可重试标识与追踪标识
- `func (s *Stream) LogFailure(ctx context.Context, op string, err error)`：写一条 `operation.failed`，包含 `%+v` 根因链；全仓只有调度入口与作业终止处调用
- `func (s *Stream) Query(traceID string) ([]Event, error)`：遍历当前与轮转文件，按时间排序

- [ ] **Step 1: 写失败测试**

```go
func TestProjectionHidesInternalChainButKeepsTrace(t *testing.T) {}
func TestStreamRotatesAtLimitAndQuerySpansRotatedFiles(t *testing.T) {}
func TestExternalEventsAreRedacted(t *testing.T) {}
func TestUnwrappedErrorProjectsAsInternalError(t *testing.T) {}
```

- [ ] **Step 2–4:** 运行确认失败、实现、运行确认通过。
- [ ] **Step 5: 提交** — `git commit -m "feat(diag): single diagnostic stream, fault projection and trace query"`

### Task 3: 存储与文件

**Files:**
- Create: `internal/store/{open.go,schema.go,fingerprint.go,tx.go,blobs.go}`
- Test: `tests/kernel/store/store_test.go`

**Interfaces:**
- `type DataClass int`（`Derived`、`Working`、`User`）；`type Fragment struct { Owner string; DDL string; Tables map[string]DataClass }`；`func NewSchema(fragments ...Fragment) (Schema, error)`（每张 DDL 表必须登记且唯一）
- `func Open(path string, schema Schema, limits Limits) (*DB, error)`：WAL、`foreign_keys=ON`、忙等超时；空库直接建表；非空库比较指纹，不一致返回 `ErrSchemaMismatch{Expected, Found string}`
- 指纹：取 `sqlite_master` 中 `type IN ('table','index')` 且名称不以 `sqlite_` 开头的 `sql`，压缩空白后排序拼接，SHA-256 十六进制；期望值由把 `schema` 应用到内存库后读取得到
- `func (db *DB) Read(ctx context.Context, f func(*sql.Conn) error) error`；写事务只经 `internal/work` 的变更入口获得，`store` 对外不导出写事务
- `type Blobs struct`：`func (b *Blobs) Put(r io.Reader) (sha string, err error)`（写临时文件、校验摘要、原子改名到 `assets/blobs/<sha[0:2]>/<sha>`）、`Path(sha string) (string, error)`、`Open(sha string) (io.ReadCloser, error)`

- [ ] **Step 1: 写失败测试**

```go
func TestFreshDatabaseIsCreated(t *testing.T) {}
func TestDatabaseWithMissingColumnIsRejected(t *testing.T) {}
func TestFingerprintIgnoresWhitespace(t *testing.T) {}
func TestUnregisteredTableIsRejected(t *testing.T) {}
func TestBlobPutIsAtomicAndContentAddressed(t *testing.T) {}
```

- [ ] **Step 2–4:** 运行确认失败、实现、运行确认通过。
- [ ] **Step 5: 提交** — `git commit -m "feat(store): schema fragments, structural fingerprint and blobs"`

### Task 4: 工作机制

**Files:**
- Create: `internal/work/{change.go,bus.go,jobs.go,slots.go,schema.go}`
- Test: `tests/kernel/work/work_test.go`

**Interfaces:**
- `func (w *Work) Change(ctx context.Context, f func(c *Change) error) error`：`c.Tx() *sql.Tx`；`c.Emit(e contract.DomainEvent, res *contract.ResourceRef, s contract.Sensitivity)`；提交后按登记顺序发布并附带上下文追踪，回滚则丢弃
- `func (w *Work) CommitFile(ctx context.Context, path string, data []byte, events ...contract.StagedEvent) error`：原子替换写入成功后发布（`contract.StagedEvent{Event, Resource, Sensitivity}` 定义在 `internal/contract`）
- 事件总线：每个事件带单调序号；`func (w *Work) Subscribe(ctx context.Context, fromSeq uint64) (<-chan contract.TaggedEvent, error)`；回放窗口之外先投递 `Lagged`
- 作业：表 `jobs`、`job_outputs`（片段属于 `work`，`jobs` 为 Working，`job_outputs` 为 User）；状态 `queued`、`awaitingApproval`、`running`、`waitingInput`、`succeeded`、`failed`、`cancelled`、`interrupted`；`type JobKind struct { Name string; Domain ResourceDomain; Run func(ctx context.Context, h *Job) error }`；`func (w *Work) Register(k JobKind)`；`func (w *Work) Enqueue(ctx context.Context, c *Change, kind string, payload any, needsApproval bool) (contract.JobID, error)`；`Approve`、`Reject`、`Cancel`、`SubmitInput`
- `type Job struct`：`Context() context.Context`（作业取消即取消）、`Progress(p contract.Progress)`（不落库的进度事件）、`Output(line string)`（给用户看的输出，写 `job_outputs` 并发事件）、`Trace() diag.Trace`
- `ResourceDomain`：`LocalGPU`、`RemoteSession`、`LocalCPU`、`Network`；每域并发上限由宿主在构造时从 `work.slots.*` 取出传入，`func (w *Work) SetLimits(l Limits)` 在配置变更时更新
- `Work` 实现 `config.Committer`（`CommitFile`）
- `func (w *Work) ReconcileOnBoot(ctx context.Context) error`：`running` 与 `waitingInput` 转为 `interrupted` 并发事件
- `func (w *Work) Shutdown(ctx context.Context) error`：取消全部作业，等待至宽限期，返回仍未结束的作业名

- [ ] **Step 1: 写失败测试**

```go
func TestRolledBackChangePublishesNothing(t *testing.T) {}
func TestCommittedEventsArriveInOrderAfterCommit(t *testing.T) {}
func TestCancelStopsJobContextAndChildWork(t *testing.T) {}
func TestLocalGPUJobsRunOneAtATime(t *testing.T) {}
func TestInterruptedJobsAreReconciledWithEvents(t *testing.T) {}
func TestSubscribeResumesFromSequenceAndReportsLag(t *testing.T) {}
func TestShutdownLeavesNoGoroutines(t *testing.T) { defer goleak.VerifyNone(t) }
```

- [ ] **Step 2–4:** 运行确认失败、实现、运行确认通过。
- [ ] **Step 5: 提交** — `git commit -m "feat(work): commit-bound events, durable jobs, slots and cancellation"`

### Task 5: 配置机制

**Files:**
- Create: `config/registry.toml`、`tools/configgen/main.go`、`internal/config/{handle.go,files.go,generated.go}`
- Delete: `config/settings.json`（Rust 构建仍读取它，删除推迟到计划 5，此处新建 `config/registry.toml` 并行存在）
- Test: `tests/kernel/config/config_test.go`

**Interfaces:**
- 声明格式：

```toml
[[setting]]
key = "vision.nsfw.explicitThreshold"
kind = "float"            # bool | int | float | string | enum | path | duration | bytes | list
default = 0.32
min = 0.0
max = 1.0
step = 0.01
choices = []
carrier = "preferences"   # preferences | tuning
audience = "owner"        # owner | token | internal
effect = "nextOperation"  # immediate | nextOperation | restart
surface = "vision.nsfwShield"
dependsOn = []
impact = "Higher values flag fewer images as explicit"
```

  文案键按约定推导：`settings.<key>.label`、`settings.<key>.description`。
- `go generate ./internal/config` 运行 `configgen`，生成 `type Preferences struct` 与 `type Tuning struct`（按点分段嵌套，字段为导出驼峰名，`duration` 为 `time.Duration`），`Defaults()`，`var Descriptors []contract.ConfigDescriptor`
- `func Load(dataDir string) (*Handle, error)`；`func (h *Handle) BindCommitter(c Committer)` 由宿主在工作机制建成后调用，绑定前的写入返回错误：读取覆盖文件，未知键与越界值返回带键路径的错误
- `func (h *Handle) Prefs() *Preferences`、`Tuning() *Tuning`（原子快照，调用方在每次操作开始时读取一次）、`Set(ctx, key string, v contract.ConfigValue) (contract.SetOutcome, error)`、`Reset(ctx, key string)`、`PendingRestart() []string`；写入经 `Committer`（`type Committer interface { CommitFile(ctx context.Context, path string, data []byte, events ...contract.StagedEvent) error }`），发布 `ConfigChanged`；`restart` 项写入文件但不替换快照
- 本计划注册机制与外观所需的键：`diag.stream.{maxBytes,keepFiles}`、`store.{readPoolSize,sqlInChunk}`、`work.events.{busCapacity,replayCapacity}`、`work.slots.{localGpu,remoteSession,localCpu,network}`、`work.shutdownGrace`、`external.http.{maxRedirects,requestTimeout,connectTimeout,externalConnectTimeout}`、`external.transfer.{progressInterval,progressBytes}`、`external.process.stderrRing`、`external.worker.rpcTimeout`、`auth.token.{defaultExpiry,maxExpiry}`、`auth.login.requestTtl`、`auth.proposals.maxBatch`、`cli.hostLaunchTimeout`、`ui.trace.{ringSize,flushInterval}`，以及原 `config/settings.json` 中的全部 `appearance.*` 键（14 项）；其余领域键在各自切片注册

- [ ] **Step 1: 写失败测试**

```go
func TestDefaultsLoadWhenFilesAreAbsent(t *testing.T) {}
func TestUnknownKeyAndWrongTypeFailWithKeyPath(t *testing.T) {}
func TestOutOfRangeFailsWithBounds(t *testing.T) {}
func TestRestartValueIsPersistedButNotApplied(t *testing.T) {}
func TestOnlyNonDefaultValuesAreWritten(t *testing.T) {}
func TestGeneratedDescriptorsCoverRegistry(t *testing.T) {}
```

- [ ] **Step 2–4:** 运行确认失败、实现、运行确认通过；`verify_repo.py go` 包含 `go generate` 漂移校验。
- [ ] **Step 5: 提交** — `git commit -m "feat(config): declarative registry with generated typed snapshots"`

### Task 6: 外部接入机制

**Files:**
- Create: `internal/external/{httpx.go,proc.go,worker.go,pipe_windows.go,pipe_unix.go,keyring.go,dirs.go}`
- Test: `tests/kernel/external/external_test.go`（Worker 客户端用一个测试用 Python 脚本作为对端）

**Interfaces:**
- `func NewHTTP(policy Policy, cfg *config.Handle) *http.Client`：`Loopback`（不走代理）与 `External`（走系统代理、跨主机重定向剥离 `Authorization`）；自动注入追踪头
- `func Start(ctx context.Context, spec ProcSpec) (*Proc, error)`：Windows 作业对象（进程关闭即终止）、Unix 进程组；`ctx` 取消时先优雅停止、超过宽限强制终止
- `type WorkerClient struct`：`func StartWorker(ctx context.Context, spec ProcSpec, stream *diag.Stream) (*WorkerClient, error)`；`Call(ctx context.Context, method string, params, result any) error`（请求携带 `traceId`，`ctx` 取消时发 `$/cancel`）；通知分流：`$/progress` 与 `$/output` 交给调用方提供的作业句柄，`$/log` 以 `worker:<名称>` 写入诊断流
- 本地通道：`func Listen(dataDir string) (net.Listener, string, error)`，Windows 为 `\\.\pipe\comfy-workbench-<规范化路径 SHA-256 前 12 位>`，安全描述符只授予当前用户 SID；Unix 为 `<dataDir>/.workbench.sock`，目录权限 `0700`；`func Dial(ctx context.Context, dataDir string) (net.Conn, error)`
- 钥匙串：`Keyring{Service: "comfy-workbench"}`，`Get`、`Set`、`Delete`，账户名为通道端点名
- 系统目录：数据目录解析顺序为命令行参数、`WORKBENCH_DATA_DIR`、`local.toml`、平台默认

- [ ] **Step 1: 写失败测试**

```go
func TestWorkerLogGoesToDiagnosticsAndOutputToJob(t *testing.T) {}
func TestWorkerCallCancellationSendsCancelNotification(t *testing.T) {}
func TestProcessTreeIsKilledWhenContextIsCancelled(t *testing.T) {}
func TestPipeNameIsStablePerDataDir(t *testing.T) {}
func TestCrossHostRedirectDropsAuthorization(t *testing.T) {}
```

- [ ] **Step 2–4:** 运行确认失败、实现、运行确认通过。
- [ ] **Step 5: 提交** — `git commit -m "feat(external): HTTP policies, process supervision, worker client and local pipe"`

### Task 7: 契约与生成

**Files:**
- Create: `internal/contract/{errors.go,events.go,jobs.go,auth.go,config.go,union.go}`、`tools/contractgen/main.go`
- Modify: `packages/protocol/`（生成物目录与 `package.json` 脚本）、`scripts/verify_repo.py`（`contracts` 范围改为运行 `contractgen --check`）
- Test: `tests/kernel/contract/contract_test.go`

**Interfaces:**
- 错误码：`type ErrorCode string`，常量覆盖 `UNAUTHORIZED`、`FORBIDDEN`、`GRANT_REQUIRED`、`NOT_FOUND`、`CONFLICT`、`VALIDATION_ERROR`、`TIMEOUT`、`CANCELLED`、`UPSTREAM_ERROR`、`DATA_DIR_LOCKED`、`DATA_DIR_UNUSABLE`、`DATA_SCHEMA_MISMATCH`、`HOST_BOOT`、`INTERNAL_ERROR`；`type APIError struct { Code ErrorCode; Params map[string]any; Retryable bool; TraceID string; Suggestion string }`
- 事件类型：`events.go` 定义 `DomainEvent` 联合、`TaggedEvent`、`Sensitivity` 与 `StagedEvent{Event DomainEvent; Resource *ResourceRef; Sensitivity Sensitivity}`（供 `work` 与 `config.Committer` 共用）
- 和类型约定：接口加未导出标记方法，`contract.RegisterUnion[T](tag string, variants ...T)` 登记；JSON 编码为 `{"kind": "...", ...}`；`contractgen` 为每个联合生成 TypeScript 判别联合
- `contractgen`：从 `catalog` 描述符与 `contract` 登记表收集类型，经 `invopop/jsonschema` 生成 `packages/protocol/src/generated/schema.json` 与 `python/workbench_worker/schemas/*.json`，再调用 `json-schema-to-typescript` 生成 `contracts.ts` 与 `operations.ts`（`OperationName` 联合与 `OperationInput<N>`、`OperationOutput<N>` 映射）；`--check` 有差异即失败
- 契约中不出现名称以 `version` 结尾的字段（`archgate` 规则）

- [ ] **Step 1: 写失败测试** —— 联合类型往返编码；生成的 `operations.ts` 包含每个已登记操作；含 `version` 字段的样例类型被门禁拒绝。
- [ ] **Step 2–4:** 运行确认失败、实现、运行确认通过。
- [ ] **Step 5: 提交** — `git commit -m "feat(contract): Go contracts as single source with TS and JSON Schema generation"`

### Task 8: 授权

**Files:**
- Create: `internal/auth/{schema.go,tokens.go,decide.go,audit.go,login.go,proposals.go}`
- Test: `tests/kernel/auth/auth_test.go`

**Interfaces:**
- 契约类型：`PermissionArea`（`studio`、`runs`、`assets`、`lora`、`compute`、`models`、`settings`）、`PermissionLevel`（`none`、`read`、`write`）、`ImageLevel`（`none`、`metadataOnly`、`safeImages`、`allImages`）、`ResourceScope`（`metadataOnly`、`all`、`selected`）、`ResourceRef{Kind, ID}`（`collection`、`run`、`loraProject`、`asset`）
- 表：`agent_tokens(id, name, note, token_hash, owner_level, scope, permissions_json, image_level, created_at, expires_at NOT NULL, last_used_at, revoked_at)`、`agent_token_resources(token_id, kind, resource_id, added_at, PRIMARY KEY(token_id, kind, resource_id))`、`agent_proposals(id, number UNIQUE, token_id, op, input_json, resource_kind, resource_id, base_revision, title, body, status CHECK IN ('open','merged','closed'), snapshot_json, created_at, resolved_at)`、`agent_audit_log(id, token_id, via CHECK IN ('cli','ui'), op, resource_kind, resource_id, decision CHECK IN ('allow','deny','redacted'), created_at)`
- `type Caller` 联合：`Owner`、`Token{ID, OwnerLevel, Scope, Permissions, Images, ExpiresAt}`、`Anonymous`
- `type Requirement` 联合：`Public`、`Metadata`、`Area{Area, Level}`、`OwnerOnly`
- `func (s *Service) Authorize(ctx context.Context, c Caller, r Requirement, res *contract.ResourceRef, via Via) (Access, error)`：一次决定；同时写审计、更新 `last_used_at`；拒绝返回 `GRANT_REQUIRED`，`Suggestion` 为 `workbench auth refresh --permission <area>:<level>`
- `type Access struct`（字段不导出）：`Images() ImageLevel`、`WriteMode() WriteMode`（`Direct` 或 `Proposal`：令牌写入 `studio`、`assets`、`lora` 为 `Proposal`）、`IsOwner() bool`、`CallerID() string`
- 令牌：创建（有效期必填，默认与上限来自 `auth.token.*`）、编辑、重新生成、吊销、资源加入（幂等）与移除；资源被删除时由领域事件驱动移除
- 登录请求：`Start(clientName, requested Grant) (requestID, userCode string, expiresAt time.Time)`（`userCode` 形如 `ABCD-EFGH`，去掉 `0 O 1 I`）、`Poll`（`pending`、`approved{token}`（只返回一次）、`denied`、`expired`）、`Pending`、`Approve(requestID, narrowed Grant)`、`Deny`；提升请求 `StartRefresh(tokenID, requested Grant)` 批准后原令牌权限扩大
- 提案机制：`type Snapshotter interface { Snapshot(ctx context.Context, r contract.ResourceRef) ([]byte, int64, error); Restore(ctx context.Context, r contract.ResourceRef, snap []byte) error }`，领域按资源种类注册；`Open`、`Merge`（校验修订未前进、保存快照、以所有者身份执行原操作，执行回调由 `catalog` 提供）、`Close`、`Revert`

- [ ] **Step 1: 写失败测试**（表驱动授权矩阵与流程）

```go
func TestAuthorizationMatrix(t *testing.T) {
    // 所有者 / 选定资源内外 / 全部资源 / 仅元数据 / 过期令牌 / 匿名
    // 与 Public、Metadata、Area(读/写) 的组合，期望允许、拒绝、写入方式与图像级别
}
func TestEveryDecisionWritesOneAuditEntry(t *testing.T) {}
func TestApprovedLoginReturnsTokenExactlyOnce(t *testing.T) {}
func TestOwnerCanNarrowRequestedGrant(t *testing.T) {}
func TestSharingSameResourceTwiceIsIdempotent(t *testing.T) {}
func TestMergeWithAdvancedRevisionConflicts(t *testing.T) {}
func TestRevertRestoresSnapshot(t *testing.T) {}
```

- [ ] **Step 2–4:** 运行确认失败、实现、运行确认通过。
- [ ] **Step 5: 提交** — `git commit -m "feat(auth): fine-grained tokens, single decision, device login and proposals"`

### Task 9: 能力目录

**Files:**
- Create: `internal/catalog/{descriptor.go,catalog.go,dispatch.go,subscribe.go,media.go}`、`internal/catalog/ops/{status.go,config.go,diag.go,auth.go,token.go,proposal.go,job.go,audit.go}`
- Test: `tests/kernel/catalog/catalog_test.go`

**Interfaces:**
- `type Descriptor struct { Name string; Summary string; Examples []string; Requirement auth.Requirement; Resource func(json.RawMessage) *contract.ResourceRef; Risk Risk; CLI CLIShape; Columns []string; Proposable *Proposable; Input, Output reflect.Type }`；`CLIShape{Path []string; Positional []string; Hidden bool}`；`Risk`：`Read`、`Write`、`Protected`
- `func Register[I, O any](c *Catalog, d Descriptor, run func(ctx context.Context, x *Ctx, in I) (O, error))`；`Ctx` 提供 `Access`、服务句柄与配置快照
- `func (c *Catalog) Dispatch(ctx context.Context, caller auth.Caller, via auth.Via, op string, input json.RawMessage) (json.RawMessage, error)`：解码与校验输入 → 一次授权 → `WriteMode == Proposal` 时开提案并返回 `{"proposal":{"number":N}}` → `Risk == Protected` 且调用者是令牌时转为待批准作业 → 执行 → 失败时 `LogFailure` 一次并 `diag.Project`
- `func (c *Catalog) Subscribe(ctx context.Context, caller auth.Caller, via auth.Via, fromSeq uint64) (<-chan contract.TaggedEvent, error)`：投递前对每个事件按其区域与资源调用 `Authorize`，按图像级别裁剪
- `func (c *Catalog) ReadMedia(ctx context.Context, caller auth.Caller, via auth.Via, sha string, v contract.MediaVariant) (io.ReadCloser, string, error)`：领域注册读取器，授权在读取字节前完成
- 本计划的操作：`status`、`config.schema|list|get|set|reset`、`diag.record`（隐藏，仅所有者）、`diag.show`、`auth.login.start|poll`（隐藏、公开）、`auth.login.pending|approve|deny`、`token.list|view|create|edit|regenerate|revoke|resource.add|resource.remove`、`proposal.list|view|diff|merge|close|revert`、`job.list|view|output|cancel|approve|reject|input`、`audit.list`；操作名等于命令行路径（唯一例外：`status`）

- [ ] **Step 1: 写失败测试**

```go
func TestAnonymousCanOnlyCallPublicOperations(t *testing.T) {}
func TestFailedOperationIsLoggedOnceWithTrace(t *testing.T) {}
func TestTokenWriteOnStudioOpensProposal(t *testing.T) {} // 用测试内注册的可提案操作
func TestProtectedOperationByTokenWaitsForApproval(t *testing.T) {}
func TestEventsOutsideTokenScopeAreNotDelivered(t *testing.T) {}
func TestDescriptorNamesMatchCLIPaths(t *testing.T) {}
```

- [ ] **Step 2–4:** 运行确认失败、实现、运行确认通过。
- [ ] **Step 5: 提交** — `git commit -m "feat(catalog): single dispatch with authorization, log-once errors and proposals"`

### Task 10: 宿主

**Files:**
- Create: `internal/host/{host.go,boot.go,serve.go,wire.go}`
- Test: `tests/kernel/host/host_test.go`

**Interfaces:**
- 启动顺序：解析数据目录 → 打开诊断流 → 实例锁 → 加载配置 → 打开存储并校验指纹 → 构建服务与能力目录 → `ReconcileOnBoot` → 监听本地通道；任一步失败返回 `HostError`（`DATA_DIR_LOCKED`、`DATA_DIR_UNUSABLE`、`DATA_SCHEMA_MISMATCH`、`HOST_BOOT`）并已写入诊断流
- `func Start(ctx context.Context, opts Options) (*Host, error)`；`Options{DataDir, RepoRoot, ManifestPath, LocalConfigPath, PythonExecutable string; EphemeralSecrets bool; Domains []DomainModule}`；`type DomainModule interface { Schema() store.Fragment; Register(*catalog.Catalog, *Services) error; JobKinds() []work.JobKind }`
- `func (h *Host) Catalog() *catalog.Catalog`、`Status() contract.HostStatus`、`Shutdown(ctx context.Context) error`（停止监听 → 取消作业并等待 → 关闭 Worker → 关闭存储 → 关闭诊断流）
- 通道协议：4 字节小端长度加 JSON，单帧上限 8 MiB；客户端消息 `hello{token, client}`、`call{id, op, input, traceId}`、`subscribe{id, fromSeq}`、`readMedia{id, sha256, variant}`、`cancel{id}`；宿主消息 `welcome{caller, build}`、`result{id, output}`、`error{id, error}`、`event{id, event}`、`chunk{id, seq, dataB64, last}`；每个连接一个 goroutine，挂在宿主上下文下

- [ ] **Step 1: 写失败测试**

```go
func TestSecondHostOnSameDataDirIsRejected(t *testing.T) {}
func TestBootFailureIsInDiagnosticsBeforeReturning(t *testing.T) {}
func TestOversizedFrameClosesConnectionOnly(t *testing.T) {}
func TestShutdownCancelsJobsAndLeavesNoGoroutines(t *testing.T) {}
```

- [ ] **Step 2–4:** 运行确认失败、实现、运行确认通过。
- [ ] **Step 5: 提交** — `git commit -m "feat(host): boot order, local pipe service and orderly shutdown"`

### Task 11: 命令行引擎、连接与登录

**Files:**
- Create: `internal/cli/{root.go,generate.go,input.go,output.go,exit.go,connect.go,auth.go,hostcmd.go}`、`cmd/workbench/main.go`
- Test: `tests/kernel/cli/cli_test.go`

**Interfaces:**
- `func NewRoot() *cobra.Command`：按描述符 `CLI.Path` 生成子命令；`Positional` 字段成为位置参数；其余字段按 JSON Schema 生成选项（字符串、整数、浮点、布尔、枚举、可重复数组）；全部命令接受 `--input <file|->`
- 全局选项：`--json [fields]`、`--jq`、`--template`、`--limit`、`--yes`、`--dry-run`、隐藏的 `--data-dir`；`WORKBENCH_TOKEN` 优先于钥匙串
- 输出用 `go-gh`：终端表格与相对时间、管道下制表符分隔；`--json` 不带字段时列出可用字段；`--jq` 与 `--template` 与 GitHub CLI 行为一致；`watch` 类命令在 `--json` 下逐行输出事件
- 退出码：`UNAUTHORIZED`、`FORBIDDEN`、`GRANT_REQUIRED` 为 4；`CANCELLED` 为 2；`--wait` 遇到作业待批准为 8；其余 1。错误输出：标准错误首行 `error: <message>`，次行 `hint: <Suggestion>`；`--json` 模式输出结构化错误
- `workbench help --json`、`workbench completion <powershell|bash|zsh>`
- 连接：通道不可达时查找与 `workbench` 同目录的桌面程序并以 `--background --data-dir <dir>` 启动，每 200 ms 重试，超时取 `cli.hostLaunchTimeout`；找不到桌面程序时提示 `run "workbench host" or open Comfy Workbench`
- `auth login [--owner] [--permission <area:level>...] [--resource <kind:id>...] [--images <level>]`：发起请求、打印确认码、每秒轮询、成功写钥匙串；`auth status`、`auth refresh`、`auth logout`、`auth token`（非终端需要 `--yes`）
- `workbench host`：前台运行宿主；订阅登录请求，在本终端打印请求并读取 `y/N`；Ctrl+C 优雅关闭
- `workbench --version` 输出构建号（`-ldflags "-X comfy-workbench/internal/contract.Build=<号>"`，未注入为 `dev`）

- [ ] **Step 1: 写失败测试**

```go
func TestJSONWithoutFieldsListsAvailableFields(t *testing.T) {}
func TestPipedOutputIsTabSeparatedWithDeclaredColumns(t *testing.T) {}
func TestJQFiltersOutput(t *testing.T) {}
func TestPermissionErrorsExitWithCode4AndHint(t *testing.T) {}
func TestMissingDesktopHintWhenHostNotRunning(t *testing.T) {}
func TestDeniedOrExpiredLoginExitsWithCode4WithoutKeyringWrite(t *testing.T) {}
func TestEveryDescriptorBuildsAValidCommand(t *testing.T) {}
```

- [ ] **Step 2–4:** 运行确认失败、实现、运行确认通过。
- [ ] **Step 5: 提交** — `git commit -m "feat(cli): descriptor-driven commands with gh-style output and device login"`

### Task 12: 地基端到端

**Files:**
- Create: `tests/e2e/{harness_test.go,foundation_test.go}`

**Interfaces:**
- `Harness`：构建 `cmd/workbench`，以临时数据目录启动 `workbench host` 子进程；`LoginOwner()`（发起 `--owner` 登录并向宿主标准输入写 `y`）；`LoginToken(grant)`；`CLI(args ...string) Result{Code int; Stdout []byte; Stderr string}`
- 场景：`status` 无需登录；所有者登录后 `config set` 与 `config get` 往返并写入 `preferences.toml`；越界值退出码 1 并提示边界；非所有者令牌调用所有者操作退出码 4 且 `hint` 是可执行命令；`diag show <traceId>` 能取回该命令的失败事件；宿主退出时正在 `job watch` 的命令行退出码 1
- 端到端总耗时不超过 30 秒

- [ ] **Step 1:** 实现工具与场景。
- [ ] **Step 2:** `uv run --no-sync python scripts/verify_repo.py go ledger loc` 全绿；`system`、`auth`、`config` 区域加入 `strict_areas`。
- [ ] **Step 3: 提交** — `git commit -m "test(e2e): foundation scenarios through the real CLI and host"`
