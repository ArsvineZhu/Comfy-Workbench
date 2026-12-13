# Comfy-Workbench 架构重构方案

本方案依据 [通用软件架构规范](architecture-principles.md) 与代码库实证审计制定，目标是在完整保留 `HEAD` 最新产品能力的前提下，消除 AI 协作演进引入的结构腐坏，确立十六项基础能力的唯一权威所有者与端到端因果追踪体系。

---

## 一、代码库现状诊断与云上初步方案取舍

### 代码库实证腐坏清单

1. **组合根膨胀为业务与平台杂烩**：`crates/core` 定位为组合根 `AppServices`，却直接承载了四大块非装配实现：`intelligence.rs`（504 行，内含 OpenAI HTTP 客户端、硬编码 `"gpt-4o-mini"`、`temperature: 0.2` 与 `LLM_HTTP_TIMEOUT = 12s`、SQLite `runtime_state` JSON 读写、密钥键 `studio_llm_api_key` 及中英文分词逻辑）、`compute_ops.rs`（506 行，直接调用 Windows `reg query` 枚举字体、`ssh-keygen` 子进程与硬编码 Win32 标志 `0x0800_0000`、`OnceLock` 字体缓存与 Colab 请求构建）、`studio_media.rs`（655 行，加 `studio_media_helpers.rs` 直接执行 `fs::remove_file`、路径规范化、PNG 元数据解析、ComfyUI 历史拉取与媒体签名）及 `workflow_catalog.rs`（192 行，越权扫描工作流目录与 `color_profiles`）。
2. **机械行数阈值诱发的碎片化与前端浅包装**：`.config/skills/length.toml` 对 `.rs` 设定 `warn = 500` 导致连贯领域模块被机械切分为大量 `_ops`/`_helpers`/`_jobs` 兄弟文件，集中在 `crates/training`（`project*`、`runner*`、`calibration*`、`audit*`）、`crates/compute`（`service*`、`colab*`）、`crates/workflows`（`store*`、`modes*`、`compiler*`）和 `crates/core`（`jobs_dispatch.rs`/`jobs_vision.rs`、`studio_media.rs`/`studio_media_helpers.rs`）。前端同步蔓延 15–25 行纯透传文件：`apps/desktop/src/api/{compute,history,lora}.ts`（15/20/25 行）、`studio/contracts/{intelligence,workflow,batch}.ts`（19/24/34 行）、`lib/{files,trainProgress}.ts`（7/16 行）、`hooks/{useWorkspaceModule,useAsyncAction}.ts`（18/26 行）、`i18n/hubCatalog.ts`（11 行）、`api/queryClient.ts`（13 行）、`studio/api.ts`（28 行）。此外，`apps/desktop/src/api/system.ts` 在客户端自行拼接 `loraProjectsDir` 与 `blobsDir` 物理路径并重复执行设置规范化；`apps/desktop/src/api/media.ts` 中 `mediaItemKnownVerdict` 因 `StudioMediaItem` 仅返回 `is_nsfw: bool` 而退化为伪造 `{ level: "explicit", score: 1 }`。
3. **横切机制多处复制与魔法常量散落**：HTTP 状态码向 `ErrorCode` 的映射在 `crates/api/src/middleware.rs`、`apps/cli/src/client.rs` 与 `packages/client/src/errors.ts` 重复三遍；`apps/cli/src/client.rs` 自行构建 `reqwest::Client` 而不复用共享回环客户端；`apps/desktop/src/api/http.ts` 中的 `fetchBlob` 绕过 `WorkbenchClient` 直接调用原始 `fetch()`；`CREATE_NO_WINDOW = 0x0800_0000` 同时出现在 `crates/platform/src/process/mod.rs`、`crates/core/src/compute_ops.rs` 与 `apps/desktop/src-tauri/src/sidecar.rs`；`\\?\` 前缀剥离重复于 `crates/core/src/builders.rs` 与 `src-tauri/src/lib.rs`；`generate_owner_token` 重复于 `apps/server/src/runtime.rs` 与 `src-tauri/src/sidecar.rs`；`127.0.0.1:8188`、`builtin_vision_models()` 兜底表（`crates/platform/src/config/manifest.rs` 第 240–279 行）及各类硬编码超时（`1500ms`、`8_000ms`、`10s`、`12s`、`15s`、`30s`、`600s`）散落 Rust、Python 与 TypeScript 源码。
4. **六路配置割裂且元数据缺失**：`config/settings.json` 仅有 `{ "default", "choices" }`，缺少类型值域、语义描述、依赖与影响面、受众分级与重载策略。配置分散在 `config/settings.json`、SQLite `settings` 表、SQLite `runtime_state`、`manifest.toml`（加 Rust 硬编码视觉模型兜底）、`local.toml`、命名分裂的环境变量（`COMFY_STUDIO_DATA_DIR` / `WORKBENCH_DATA_DIR` / `COMFY_WORKBENCH_*`）以及浏览器 `localStorage` 键（`comfystudio.appearance.v1`、`comfystudio.activeCollectionId.v1`、`comfy_studio_token`）。`apps/desktop/src/lib/settings.ts` 还直接导入 `config/settings.json` 重复执行服务端已有校验。
5. **内部错误泄漏与因果追踪空白**：十个领域 crate 各自手写 `to_api_error()`，将 `Store` / `Io` / `Json` / `Process` / `TomlDe` 直接映射为 `ErrorCode::InternalError` 携带 `self.to_string()`，并在 `crates/mcp/src/tools_*.rs` 约 35 处调用链直接透传到 HTTP 与 `ErrorDetailDialog.tsx`，导致内部 SQLite 报错与宿主机路径暴露给用户。`apps/desktop/src-tauri/src/{sidecar,lib}.rs` 直接返回硬编码中文报错字符串。全链路（`ApiError`、`TaggedEvent`、`JobSnapshot`、`JobLogEntry`、`RpcRequest`、`RpcResponse`、`RpcNotification`、`crates/api/src/middleware.rs`）均无 `trace_id` / `span_id`，`apps/server/src/runtime.rs` 仅初始化纯文本 `tracing_subscriber::fmt()`，缺乏结构化文件诊断日志。
6. **旧命名残留、混杂环境变量与多端启动脚本分叉**：`apps/desktop/package.json`、`.github/workflows/ci.yml` 与 `docs/agent-workflow.md` 仍保留 `comfy-studio-desktop`；`apps/desktop/src-tauri` 仍使用 `comfy-studio` / `comfy_studio_lib`；`scripts/build_windows_portable.py`、`tests/test_portable_build_spec.py`、`studio.ps1` 与 `studio.sh` 仍引用 `comfy-studio` 二进制；环境变量与前端存储键混用 `COMFY_STUDIO_DATA_DIR`、`WORKBENCH_*` 与 `comfy_studio_token`。同时根目录 `bootstrap.{ps1,sh}`、`start.{ps1,sh}` 与 `studio.{ps1,sh}` 各自复制了约 500 行参数解析与二进制探测逻辑，且 `.ps1` 不便直接双击启动。
7. **样式、结构与测试平铺混置与浅层表征测试膨胀**：前端将结构（`.tsx`）、样式（`.css`）与测试（`.test.{ts,tsx}`）平铺堆放在同一目录，`apps/desktop/src/components/AgentAccessPopover.css`（138 行）甚至在无人导入的情况下孤立残留，多份组件 CSS 重复编写胶囊徽标、卡片与列表行样式；Rust 各 crate 在 `src/` 内混入大量内联 `#[cfg(test)]` 模块与 `*_tests.rs` 测试文件。同时，`App.test.tsx`、`useBackendRuntime.test.tsx`、`VisionView.test.tsx`、`StudioWorkspace.test.tsx`、`useStudioState.test.tsx`、`AgentAccessUi.test.tsx`、`ComputeInstanceCard.test.tsx` 与 `StudioEnvironmentPopover.test.tsx` 大量使用 4–6 层 `vi.mock` 与数十个 `vi.fn` 桩函数，重复断言静态 JSX 文案或被真实 Playwright E2E 覆盖的流程。

### 对云上初步方案的批判性取舍

1. **否定盲目目录拆分**：按抽象概念机械切割 `crates/` 或前端目录只会导致跨文件跳转成本飙升。本次重构保留现有 14-crate 分层骨架，重点把越权逻辑从 `crates/core` 迁回既有领域所有者，并把前端纯透传目录合并消除。
2. **否定机械行数与百分比红线**：500 行告警线直接制造了大量 `_ops`/`_helpers` 人造碎片。将 `.config/skills/length.toml` 的 `.rs` 阈值提升为 `warn = 800`、`block = 1200`（`.ts`/`.tsx`/`.py` 维持 `warn = 600`、`block = 900`），让高内聚深模块自然存在。
3. **否定前后端 1:1 DTO 与文件镜像**：禁止在 `apps/desktop/src/api/` 与 `studio/contracts/` 中为每个后端模块镜像一份 TypeScript 包装文件。界面组件直接消费自动生成的 `@comfy-workbench/protocol` 类型与 `@comfy-workbench/client`。
4. **否定形式主义评审矩阵与过程台账**：仅采纳云上初步判断中符合实证的部分（`core` 瘦身、配置元数据化、错误双平面与因果追踪），移除所有阶段打卡表与合规模板文档。

---

## 二、目标模块拓扑与深模块收口方案

### 后端核心收口

- **纯化 `crates/core` 为纯粹组合根**：仅保留 `AppServices`、`builders.rs`、`lifecycle.rs`、`settings.rs`、`job_access.rs` 及合并后的 `jobs_dispatch.rs`（并入 `jobs_vision.rs`），并向 `apps/cli` 暴露共享 `loopback_http_client()`。
- **领域归位迁移**：
  - `crates/core/src/intelligence.rs` 迁入 `crates/workflows/src/intelligence.rs`，底层请求改用 `platform::network::NetworkHub`，参数收敛至统一配置与密钥注册表。
  - `crates/core/src/workflow_catalog.rs` 迁入 `crates/workflows/src/catalog.rs`。
  - `crates/core/src/studio_media.rs` 与 `studio_media_helpers.rs` 按职责拆分迁入 `crates/assets`（素材查询、删除与 HMAC 签名）和 `crates/generation`（ComfyUI 历史拉取与远端同步）。
  - `crates/core/src/compute_ops.rs` 迁入 `crates/compute/src/preflight.rs` 与 `colab_requests.rs`，底层系统探测、字体枚举与 `ssh-keygen` 调用迁入 `crates/platform`。
- **合并人造微文件**：在 `crates/training`、`crates/compute`、`crates/workflows` 与 `crates/api` 中合并为单文件内聚深模块，清理 `_ops`/`_helpers`/`_jobs` 机械分片。

### 前端、CLI 与原生壳收口

- **样式、结构、测试目录级分离**：
  - 样式统一收敛至 `apps/desktop/src/styles/`（基础层保留 `tokens.css`、`base.css`、`motion.css`、`index.css` 与 `App.css`，按层级建立 `styles/components/`、`styles/components/ui/`、`styles/views/` 与 `styles/studio/`），将 `apps/desktop/src/{components,views,studio}/` 下的全部 `.css` 与 `.module.css` 迁出并合并重复的面板、卡片、徽标与列表行规则。
  - 生产源码目录（`apps/desktop/src/`、`packages/client/src/`、`crates/*/src/`、`apps/*/src/`）仅保留结构与业务逻辑；前端测试统一迁入 `apps/desktop/tests/` 与 `packages/client/tests/`，Rust 测试统一迁入 `crates/*/tests/` 与 `apps/*/tests/`（`src/` 内保持零 `#[cfg(test)]` 与零 `*_tests.rs`）。
- **删除前端浅层包装**：删除 `apps/desktop/src/api/{compute,history,lora}.ts`、`studio/contracts/{intelligence,workflow,batch}.ts`、`lib/{files,trainProgress}.ts`、`hooks/{useWorkspaceModule,useAsyncAction}.ts`、`api/queryClient.ts`、`studio/api.ts`，将 `i18n/hubCatalog.ts` 并入 `i18n/catalog.ts`。
- **消除客户端越权逻辑与生产/测试双轨净缩减**：删除 `apps/desktop/src/lib/settings.ts` 中对 `config/settings.json` 的重复校验，在 `lib/appearance.ts` 保留最小冷启动默认外观，由后端 `SettingsSchema` 驱动偏好界面与热更新提示；删除 `apps/desktop/src/api/system.ts` 中的客户端目录拼接逻辑与 `vite.config.ts` 中的 `config/settings.json` 白名单放行。全仓代码统计严格区分**生产源码**与**测试代码**独立核算：生产源码本身通过删减浅层包装、合并重复样式、收敛跨 crate 样板与配置收口实现严格低于 `a010a8a` 生产基线的净缩减，测试删减独立核算，严禁以删测试充抵源码缩减。
- **提升契约保真度**：在 `crates/contracts/src/api/media.rs` 为 `StudioMediaItem` 增加 `nsfw_verdict: Option<AssetNsfwVerdict>`，删除 `apps/desktop/src/api/media.ts` 中由布尔值伪造裁决等级的逻辑及 `api/vision.ts`、`lib/nsfw.ts` 中的重复 DTO 影子类型。
- **收口 `apps/cli`、`src-tauri` 与根目录统一启动脚本**：`apps/cli` 保持对 `workbench-platform` 的依赖隔离，从 `workbench-contracts` 消费 `ErrorCode::from_http_status` 与 `RUNTIME_FILENAME`，从 `workbench-core` 消费 `loopback_http_client()`；`apps/desktop/src-tauri` 保持脱离 Workspace 的轻量编译边界，不引入 `crates/platform` 重依赖，仅保留独立最小进程拉起辅助并用结构化错误码替代硬编码中文提示。根目录删除 `.ps1` 脚本，统一为便于双击运行的 `.cmd` 与极简 POSIX `.sh` 透传垫片（各不超过 20 行），将 `bootstrap` / `start` / `studio` 全部跨平台逻辑收口至单一真相源 `scripts/launch.py`。

---

## 三、十六项横切基础能力权威归属与契约设计

| 编号 | 能力 | 唯一权威所有者 | 核心接口与数据契约 | 清理的重复与越权实现 |
| --- | --- | --- | --- | --- |
| 1 | 网络 | `crates/platform/src/network` 与 `transfer`；TS 端 `packages/client/src/{http,events,transport}.ts`；Py 端 `colab/sdk_adapter.py` | 提供 `loopback()`、`external()` 与安全重定向策略客户端，自动注入 `x-trace-id`，在跨源重定向及 `WorkbenchClient.getBlob` 非同源 URL 剥离 `Authorization`；`crates/contracts` 统一 `ErrorCode::from_http_status` | 删除 `apps/cli` 独立 `reqwest::Client` 与重复状态码映射；删除 `apps/desktop/src/api/http.ts` 中裸 `fetchBlob` |
| 2 | 配置 | `crates/platform/src/config`、`crates/core/src/settings.rs`；SSOT 定义 `config/settings.json` 与 `manifest.toml` | 元数据先行：每个键声明 `ConfigDescriptor`（类型、边界、默认值、`descriptionKey`、`impacts`、`audience`、`mutability`、`source`）；`SettingsService` 与 `routes_system.rs` 执行 `Agent` 受众过滤及非 `hotReload` 写拦截 | 删除 `builtin_vision_models()` 硬编码回退，全部 4 个视觉模型写入 `manifest.toml`；环境变量统一为 `COMFY_WORKBENCH_*`；清理源码魔法超时、端口与 `settings.ts` 重复校验 |
| 3 | 错误 | `crates/contracts/src/error.rs`；投影层 `crates/platform/src/error`、`crates/api/src/error.rs`、`crates/mcp/src/error.rs` | 双平面分离：`DiagnosticError` 保留根因链、路径与追踪标识仅写入日志；`ApiError { code, message, retryable, traceId, details }` 提供安全可操作的 HIG 提示，零内部细节泄漏 | 替换所有域 crate 与 `crates/mcp/src/tools_*.rs` 约 35 处直透 `InternalError` 的 `to_api_error()`；替换 `src-tauri` 硬编码中文字符串 |
| 4 | 日志 | `crates/platform/src/telemetry`；Py 端 `python/workbench_worker/rpc.py`；TS 端 `apps/desktop/src/lib/logger.ts` | 将 `tracing-subscriber` 移入 `crates/platform`，启动早期写 stderr，获取 `InstanceLock` 后经 `tracing_subscriber::reload` 挂载 `<data_dir>/logs/diagnostics.jsonl` 轮转文件；Python 通过 `$/log` 输出结构化记录 | 移除 `apps/server/src/runtime.rs` 中孤立文本日志初始化与跨进程无序散落输出 |
| 5 | 跟踪 | `crates/platform/src/telemetry`、`crates/api/src/middleware.rs`、`process/jsonrpc.rs`；TS 端 `packages/client`；Py 端 `rpc.py` | 定义 `TraceContext { trace_id, span_id, parent_span_id? }`，经 `x-trace-id` CORS 允许与暴露头、Axum `TraceLayer`、`jobs.trace_id`、`TaggedEvent`、`ComfyWsBridge` 与 JSON-RPC `traceId` 全程透传 | 为 `ApiError`、`JobSnapshot`、`TaggedEvent`、`RpcRequest`、`LogParams`、`ProgressParams` 与契约守卫补齐 `trace_id` 字段 |
| 6 | 存储 | `crates/platform/src/store` 与 `files`；前端 `apps/desktop/src/lib/storage.ts` | `StudioStore` 独占 SQLite WAL 连接与单态 DDL；`files` 独占内容寻址、原子写入与 Windows 长路径；前端仅在 `lib/storage.ts` 保存 `workbench.*` 轻量界面状态 | 清理 `comfystudio.*.v1` 与 `comfy_studio_token` 键名；删除 `api/system.ts` 客户端路径合成 |
| 7 | 事务 | `crates/platform/src/store`（`with_write` `Immediate` 事务与 `with_read`） | 全部多表不变量、乐观并发校验与作业入队在单一写事务内完成；事件发布与外部副作用严格后置于事务提交 | 审计所有域存储操作，消灭写事务内嵌套读锁与提交前事件广播 |
| 8 | 缓存 | `crates/platform/src/files/lru.rs` 及各域缓存；TS 端 TanStack Query 与 `lib/dictionary.ts` | 服务端声明明确容量与淘汰边界；前端由 TanStack Query 统一管理查询缓存并在单一 SSE 订阅入口触发失效 | 将 `INSTALLED_FONTS_CACHE` 从 `crates/core/src/compute_ops.rs` 移回平台/算力层；合并分裂的 SSE 失效分发逻辑 |
| 9 | 事件 | `crates/platform/src/events`、`crates/api/src/routes_events.rs`；TS 端 `packages/client/src/events.ts` 与 `studioEvents.ts` | `TaggedEvent { id, trace_id?, timestamp_ms, resource_ref, sensitivity, event }`，在序列化前执行 `EventGrantChecker` 鉴权过滤，支持 `Last-Event-ID` 续传与 `Lagged` 恢复 | 合并前端重复重连状态机与分散的 SSE 事件分发 |
| 10 | 队列 | `crates/platform/src/jobs`、`crates/vision/src/nsfw_queue.rs`、`crates/generation` | 持久化 `jobs` 表支持 `AwaitingApproval` / `WaitingInput` / 取消状态机与启动期孤儿回收；NSFW 扫描与批量生成委托 `JobScheduler` 调度 | 合并 `jobs_dispatch.rs` 与 `jobs_vision.rs`；禁止业务接口绕过调度器自启游离后台任务 |
| 11 | 权限 | `crates/auth`、`crates/api/src/middleware.rs`、`crates/mcp/src/auth_ctx.rs` | `Principal::Owner` 与 `Principal::Agent` 隔离；默认拒绝与 `AgentGrant` / `MediaPolicy` 在字节读取和 SSE 发送前拦截；`AgentProposal` 暂存审阅；HMAC 媒体签名与 `HttpOnly` Cookie | 清理 `studio_media.rs` 与 `compute_ops.rs` 中散落的 `if !principal.is_owner()` 判定，统一调用 `AuthService` 策略原语 |
| 12 | 时间 | Rust `chrono::Utc` 与 `tokio::time::Instant`；TS UTC ISO-8601 与单调计时；Py `datetime.now(UTC)` 与 `time.monotonic()` | 持久化时间统一 UTC RFC 3339；超时、保活与截止时间全部使用单调时钟，默认值归口配置注册表 | 替换超时判定中的墙钟差值计算与各模块散落的硬编码秒数/毫秒数 |
| 13 | 序列化 | `crates/contracts`、`crates/dictionary`；TS `@comfy-workbench/protocol`；Py `workbench_worker/schemas/*.schema.json` | 由 `export-contracts` 从 Rust 单一契约导出 TS 类型与 JSON Schema，全仓一致校验 | 删除前端 `AssetTag`、`AssetDetail`、`NsfwVerdict` 手工重复定义与 `studio/contracts/*` 转发层 |
| 14 | 跨平台 | `crates/platform/src/{os,process,files,config}`；`src-tauri` 保留独立轻量辅助；TS `lib/platform.ts`；启动脚本 SSOT `scripts/launch.py` | 工作区全部 `#[cfg(windows)]`、`CREATE_NO_WINDOW`、`\\?\` 路径、系统目录与可执行文件探测集中于 `crates/platform`；根目录 `.cmd` / `.sh` 仅为透传垫片，全部启动逻辑统一在 `scripts/launch.py` | 清除 `crates/core` 中 `reg query`、`0x0800_0000` 与长路径前缀重复处理；消除根目录 `.ps1` 与 `.sh` 约 500 行分叉脚本 |
| 15 | 国际化 | 前端 `apps/desktop/src/i18n/`；后端 `ApiError` 错误码与参数 | 后端与 `src-tauri` 仅产出结构化 `ErrorCode`、`details`、`traceId` 与简洁英文回退；前端统一映射 `zh-CN` / `en-US` 界面提示 | 清除 `src-tauri`、`api/http.ts`、`useBackendRuntime.ts`、`ErrorDetailDialog.tsx` 与后端中的硬编码中文界面文案 |
| 16 | 任务生命周期 | `crates/platform/src/{process,jobs}`、`crates/core` `AppServices::shutdown`；Py `JsonRpcServer` | 根级 `CancellationToken` 树级联取消后台任务、写状态标记并向 Python 子进程发送 `$/cancel` 后回收 Windows Job Object / Unix 进程组 | 统一子进程退出信号监听与前端 `sidecar` 生命周期关闭清理，确保零残留进程 |

### 配置元数据先行与跨进程因果追踪深化设计

1. **配置元数据模型**：在 `crates/contracts` 定义 `ConfigDescriptor`，`config/settings.json` 与 `manifest.toml` 为唯一静态声明源。每个配置项声明 `valueKind`（`enum` / `bool` / `int` / `float` / `string` / `path`）、取值范围、默认字面量、`descriptionKey`、`impacts`、`audience`（`owner` / `agent` / `internal`）与 `mutability`（`hotReload` / `restartRequired` / `bootOnly`）。服务端启动时校验全部默认值落入值域边界；`PUT /api/settings` 对 `restartRequired` 与 `bootOnly` 键直接返回校验拒绝，向外部 Agent 查询裁剪 `internal` 项。原 `runtime_state` 中的 LLM 端点与模型参数纳入受控配置与 `SecretStore`。
2. **因果追踪与双平面错误链路**：界面 `WorkbenchClient` 或 CLI 生成请求级 `x-trace-id`（缺失时由 Axum `TraceLayer` 补充），经响应头暴露并注入 `tokio` 请求任务、异步作业行 `jobs.trace_id`、`TaggedEvent` 与 JSON-RPC `RpcRequest.traceId`。`crates/platform/src/telemetry` 统一托管订阅器与 `<data_dir>/logs/diagnostics.jsonl` 轮转文件；仅在主实例拿到 `<data_dir>/.workbench.lock` 后热重载文件输出层，杜绝 `--attach-or-spawn` 附着进程踩踏日志文件。所有错误经 `DiagnosticError` 记录完整上下文与 `trace_id` 到日志，向 HTTP/MCP 投影为克制的 `ApiError`；`ErrorDetailDialog.tsx` 仅展示温和的本地化错误指引、结构化节点或权限动作与一键复制的 `traceId`。

---

## 四、单态破坏性演化与客观工程门禁

1. **清除旧命名与兼容残余**：
   - 全局将 `comfy-studio` / `comfy_studio` / `comfy-studio-desktop` / `COMFY_STUDIO_DATA_DIR` / `comfystudio.*.v1` / `comfy_studio_token` 统一替换为 `comfy-workbench` / `comfy_workbench` / `comfy-workbench-desktop` / `COMFY_WORKBENCH_*` / `workbench.*`，覆盖 `apps/desktop/package.json`、`apps/desktop/src-tauri`、`.github/workflows/ci.yml`、`scripts/build_windows_portable.py`、`tests/test_portable_build_spec.py`、`scripts/launch.py`、`studio.cmd`、`studio.sh`、`apps/server`、`apps/cli`、`e2e/src/harness.ts` 与桌面端存储模块。
   - 删除 `crates/platform/src/config/manifest.rs` 中的 `builtin_vision_models()` 兜底实现，四个视觉模型全部由 `manifest.toml` 声明。
   - `API_VERSION = 2` 与 `schema_version = 2` 属于当前单态不变式，维持原值不变，全仓禁止引入运行时数据库迁移或旧格式兼容分支。
2. **升级机器可判定门禁与净缩减校验**：
   - 更新 `.config/skills/length.toml`：`.rs` 设为 `warn = 800`、`block = 1200`；`.ts`/`.tsx`/`.py` 维持 `warn = 600`、`block = 900`。
   - 强化 `tests/test_architecture_boundaries.py`：锁定 `0x0800_0000` / `CREATE_NO_WINDOW` / `MoveFileExW` / `\\?\` 仅允许位于 `crates/platform/`（白名单仅限独立构建的 `apps/desktop/src-tauri`）；封杀生产源码中遗留 `comfy_studio` / `comfystudio` 标识；强制校验 `manifest.toml` 完整声明 4 个视觉模型与 `config/settings.json` 元数据完整性；封杀领域 crate 与 `crates/mcp` 直接用 `err.to_string()` 构造 `ErrorCode::InternalError`；强制校验 `crates/*/src/` 与 `apps/*/src/` 零 `#[cfg(test)]` 与零 `*_tests.rs`、以及前端 `src/` 与 `tests/` 目录分离。
   - 强化 `apps/desktop/tests/architecture.test.ts`：新增禁止在 `lib/storage.ts` 之外直接访问 `localStorage`/`sessionStorage`、禁止在前端重复引入 `config/settings.json` 校验逻辑、禁止在 `src/` 下出现 `.test.{ts,tsx}` 以及禁止在 `src/{components,views,studio}/` 下出现 `.css` 的静态门禁。
   - 对比 `a010a8a` 真实代码双轨基线分别独立核验净缩减：真实生产代码与样式/脚本（True Prod LOC，不含生成契约、锁文件及 `data/`/`workflows/` 静态资源）基线为 `108,291` 行，真实测试代码（True Test LOC，含独立测试文件与内联测试）基线为 `29,263` 行；生产源码自身必须实现严格净缩减，测试精简独立统计，严禁将静态资源或删减测试混入源码净缩减口径。

---

## 五、行为导向验证体系与产品能力保留基线

### 清理浅层测试与补齐核心验证

1. **全仓测试审计与浅层测试清理**：对 Rust、Python、前端与 E2E 测试按“是否守卫核心不变量或真实行为”逐项审计，清除只追逐覆盖率与依赖多层 `vi.mock` 的测试（如 `App.test.tsx`、`VisionView.test.tsx`、`ComputeInstanceCard.test.tsx`、`StudioEnvironmentPopover.test.tsx` 及各层纯映射/透传重复单测）；重写 `useBackendRuntime.test.tsx` 为针对单传输桩的状态机竞态测试；精简 `SafeImage.test.tsx`、`StudioWorkspace.test.tsx`、`useStudioState.test.tsx` 与 `AgentAccessUi.test.tsx`，保留闭环状态计算与 fail-closed NSFW 策略断言。
2. **核心领域不变量验证**：覆盖配置元数据边界与 `hotReload` 写拒绝、配置优先级解析、`DiagnosticError` 向 `ApiError` 脱敏投影与 `trace_id` 全链透传、`Principal::Agent` 默认拒绝与媒体策略字节裁剪、作业状态机与提交后事件广播语义，以及跨语言 JSON Schema 与 `workflow_modes.json` 一致性。
3. **快速高信噪比真实进程 E2E**：重构耗时约 10 分钟的慢速串行 E2E 套件——合并重复冷启动实例、裁剪重叠 UI 冒烟与盲目 `waitForTimeout` 等待、改为按真实状态就绪探测推进。以隔离临时 `data_dir` 启动真实编译的 `comfy-workbench-server`、`workbench` CLI、MCP 通道与 Python Worker，验证元数据驱动设置热更新、从请求头到 `diagnostics.jsonl` 与 SSE 的 `trace_id` 闭环关联、Studio 创作至 Hub 分析归档与 Agent 审批流、以及退出零残留子进程。检测到本机可用 ComfyUI 环境时，在隔离临时输出目录与随机端口下补充无损 `EmptyImage -> SaveImage` 真实生图冒烟验证，全程隔离受保护隐私目录并严禁触发真实 Colab。

### `HEAD` 产品能力完整保留清单

重构后必须完整保持当前工作区（`a010a8a`、`da24cc2`）已交付的全部产品功能与契约语义：

- **协议与接口能力**：`PurgeCountResponse`、`SetNsfwOverridePayload`、`StageModelTier`（`Required` / `StyleLora` / `CharacterLora` / `OptionalExtra`）、`VisionComputeMode`（`Auto` / `Cloud` / `Local`）在视觉分析与打标载荷中的完整支持、LoRA 分批条目提交 `BatchUpsertLoraItemsPayload` / `Response`。
- **界面组件与交互流**：`ComputeInstanceCard`、`ComputeCreateColabDialog`、分层预热配置 `ComputeStageProfileRow`、`JobProgressBar`、`LoraProposalsBanner`、`AgentMintTokenDialog`、`AgentPreferencesPane`、`LoraColabPanel`、`SafeImage` 默认 fail-closed NSFW 模糊与显式解锁预览，以及独立悬浮 `TerminalTray`。
- **Worker 与无头推理节点**：`vision_worker.py`（`ort.py` / `pixai.py` / `watermark.py`）默认启用 `allow_directml=True` 并自动回退 CPU、`run_train.py` 的 `1_subject` 与显式 `--pretrained_model_name_or_path` 参数支持，以及保持 `custom_nodes/ComfyUI-Prompt-IDE` 无头节点与 `on_prompt` 模式裁剪行为原样一致。
