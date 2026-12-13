# Comfy-Workbench 架构审计与整改方案

本方案依据 [通用软件架构规范](architecture-principles.md) 与当前代码实证制定。它只描述要做的事：条目落地后直接从本文删除，不标记完成。当前结构的描述见 [架构规格](architecture.md)。

## 一、现状

### 代码与缺陷

核心从 Python 改写为 Rust 之后，功能基本没有增加，代码与测试翻倍，缺陷反而增多。按同一口径统计（`.rs`、`.ts`、`.tsx`、`.py`、`.css`、`.ps1`、`.sh`，不含生成物、`data/`、`workflows/`）：

| 区域 | `v1.0.1`（2026-12-06 发布） | 当前 `HEAD` | 倍数 |
| --- | --- | --- | --- |
| 后端核心 | Python `src/` 22,063 | Rust 领域与基础设施 crate 50,308、`apps/server` 393、`apps/cli` 3,120、Python Worker 5,378，合计 59,199 | 2.7 |
| 前端 | 26,041 | 34,933、`packages/client` 2,055、`packages/protocol` 100，合计 37,088 | 1.4 |
| 节点包与脚本 | 2,684 | 3,193 | 1.2 |
| **生产代码合计** | **50,788** | **99,480** | **2.0** |
| **测试代码合计** | **9,433** | **22,906** | **2.4** |

后端 59,199 行的构成：

| 组成 | 行数 | 来源 |
| --- | --- | --- |
| 对外接口面：HTTP 路由、MCP、服务端进程、命令行 HTTP 客户端 | 10,006 | 把本地软件做成网络服务 |
| 契约 DTO | 5,465 | 跨 Rust、TypeScript、Python 三种语言的类型同步 |
| 基础设施：存储、作业、事件、进程、JSON-RPC、网络、遥测 | 5,177 | Python 版大多由库直接提供 |
| 领域 crate | 33,173 | 领域逻辑本身，单这一项就是 Python 版整个后端的 1.5 倍 |
| Python 计算 Worker | 5,378 | 机器学习与 Colab 仍在 Python，Rust 在其上再包一层编排 |

翻倍的原因有三个。第一，新增了大量边界：网络服务边界（HTTP、Cookie、HMAC 签名地址、CORS、Bearer、SSE、MCP、服务端进程拉起握手、TypeScript HTTP 客户端，前后端合计约一万两千行）与语言边界（Rust 编排与 Python 计算之间的 JSON-RPC、Schema 与双侧数据结构）。每道边界都带来自己的鉴权、错误转换、生命周期与测试，也是缺陷的主要来源。第二，改写按旧结构逐模块翻译，保留了 Python 版的偶然复杂度，又叠加了 Rust 的错误枚举、类型转换与样板。第三，同一能力在两种语言中各写一半：Colab 编排在 Rust 的 `colab*.rs`、`remote_scripts.rs` 与 Python 的 `colab/` 中各有一套，打标阈值在两侧各定义一次。

测试从 9,433 行增至 22,906 行：Rust 测试 12,252 行，端到端 4,492 行（其中包含整体替换真实 Worker 的模拟器），前端与客户端 3,288 行。测试数量翻倍，却没有拦住真实的启动故障与 Worker 故障。

上一轮重构落地了配置元数据模型、错误双平面、`trace_id` 透传、`crates/core` 瘦身、测试目录分离与启动脚本收口，端到端从约十分钟降到一分钟以内；但生产代码只减少约 0.6%，若干声称合并的结构没有落地（`*_ops` 文件、交叉命名路由、前端轮询），便携版在保留旧数据的环境中第一次启动即崩溃。

### 根本原因

- 进程与网络边界过多，而测试恰好模拟掉了这些边界。
- 数据没有生命周期模型，结构变化后既不迁移也不拒绝。
- 门禁验证全新临时目录、模拟器替身与源码文本，交付物、旧数据与真实计算组件不在范围内。
- 权限、入口与配置都没有唯一所有者，每增加一项能力就多处修改。
- 核心语言的代价与项目需求不匹配。核心做的是编排，没有内存安全或极限性能瓶颈；Rust 却带来 29 个各自写投影的错误类型、以 `allow` 压住的告警、分钟级的编译循环，AI 在借用与异步约束上反复返工，最后以复制、共享锁与字符串化错误收场。

## 二、目标架构决策

1. **三种语言，各管一摊**：Go 承担核心、命令行与桌面壳；TypeScript 承担界面；Python 只用于生态强制的位置（机器学习推理、Colab SDK 适配、ComfyUI 自定义节点）。Rust 全部删除。前端工具链继续使用 Node 与 pnpm。
2. **单进程宿主**：桌面应用用 Wails 3 构建，核心作为 Go 包嵌入桌面进程。删除独立服务端二进制、桌面壳拉起握手、端口分配、运行时令牌文件与“附着或拉起”逻辑，“后端异常退出”这一整类故障随之消失。
3. **唯一程序接口是命令行**：删除 HTTP 服务、MCP 服务、浏览器 `--web` 模式与 TypeScript HTTP 客户端。命令行以 GitHub CLI 为榜样，并直接使用它的开源输出机制（`go-gh` 的表格、`--jq`、`--template` 与终端处理）和 cobra。
4. **私有通道**：界面与核心之间使用 Wails 绑定与事件，媒体字节经 WebView 内部资源协议读取（不监听端口）；命令行与核心之间使用仅当前用户可访问的本地通道（Windows 命名管道、Unix 域套接字文件）。
5. **宿主可用性**：命令行发现没有运行中的宿主时，以后台托盘模式启动桌面应用；窗口关闭而仍有作业时，应用驻留托盘。没有图形环境的机器上，`workbench host` 在前台运行同一核心，所有者批准请求在该终端中确认。同一数据目录只允许一个宿主。
6. **能力目录驱动两种入口**：每项能力声明一次，命令行命令与界面调用都由它投影；Go 类型是契约唯一来源，生成 TypeScript 类型与 Python Worker 的 JSON Schema。
7. **授权以 GitHub 为榜样**：细粒度令牌、设备授权登录、提案审阅、受保护操作批准、审计日志。
8. **机制先于领域**：诊断、工作、数据形态、外部接入、配置与授权在 Go 地基中一次建成，领域切片只在其上实现业务，不再对旧代码做机制改造。
9. **重写纪律**：以行为台账为规格。旧 Rust 实现与 `v1.0.1` 只作为证据；已知缺陷以“修正”登记；不写从 Rust 文件到 Go 文件的映射表；前端切换先删除旧调用层，由编译器列出全部待改处。
10. **不留版本号**：只保留构建号。
11. **已有数据一次性迁移**：Go 实现接管用户数据时附带一次迁移工具，把 `59def9b` 构建的数据目录完整转换为新结构，运行后从主干删除。

```mermaid
flowchart TD
  ui["桌面界面（TypeScript）"] -- "Wails 绑定与事件" --> host["宿主：Wails 桌面应用或 workbench host"]
  cli["workbench 命令行"] -- "本地通道" --> host
  host --> catalog["能力目录：契约、权限、风险、幂等"]
  catalog --> authz["授权：一次决定、脱敏与审计"]
  catalog --> domains["领域包：assets / workflows / generation / vision / training / compute / models / dictionary"]
  domains --> platform["机制：诊断 / 工作 / 存储与指纹 / 配置 / 外部接入"]
  domains --> workers["Python Worker：推理与 Colab"]
```

## 三、必须整改的结构性问题

按对后续演进的伤害排序。证据取自当前 Rust 实现，说明 Go 重写必须避免什么；目标形态与验收针对 Go 实现，具体包与文件以 [实施计划](superpowers/plans/2026-12-13-roadmap.md) 为准。

### P0-1 数据生命周期缺位

- **证据**：`crates/platform/src/store/schema.sql` 用 `CREATE TABLE IF NOT EXISTS` 定义全部 28 张表并整体执行，没有结构指纹。旧表以旧形态静默保留，这次崩溃只是因为恰好有一条索引引用了新列。28 张表覆盖所有领域，却都定义在基础设施 crate 中。
- **目标形态**：
  - 每个领域包拥有自己的表结构片段，存储机制只负责汇总、计算指纹、执行事务。
  - 指纹取自数据库实际结构与代码声明结构的比较；不一致即返回结构化错误，界面说明数据来自旧构建，提供“升级数据”“打开数据目录”。
  - 每张表登记数据等级。派生数据（缩略图、`media_nsfw_cache`、视觉缓存、远端模型目录）重建；用户数据与工作态数据（合集、预设、规则、运行与输出、LoRA 工程与条目、令牌与提案、审计、设置、作业与运行时状态）由迁移工具完整转换。
  - Go 实现接管用户数据时附带 `workbench migrate` 一次性命令，只识别 `59def9b` 构建的结构，转换后校验各表条目数一致；交付完成后删除该命令及其代码。
- **验收**：用 `59def9b` 构建在合成流程下生成的数据目录，经迁移后由新构建正常启动且条目一致；基础设施包中没有领域表定义。

### P0-2 版本号遍布全仓

- **证据**：`API_VERSION = 2` 分别定义在 `crates/contracts/src/system.rs` 与 `crates/api/src/middleware.rs`，并出现在健康响应、运行时文件与命令行输出中；工作流文档、预设与包的 `schema_version` 字段及 `!= 2` 检查分布在 `crates/workflows/src/{documents,store,spec}.rs`；词典快照 `SNAPSHOT_FORMAT_VERSION`；`color_profiles.py` 检查 `version != 1`；`schema.sql` 的 `schema_version` 列；`Cargo.toml` 与 Tauri 清单的 `2.0.0`；便携包名 `Comfy-Workbench-2.0.0-windows-x64.zip`；文档与测试中约 40 处 “v2” 字样。
- **目标形态**：Go 实现从第一行起不设任何版本字段与检查。结构一致性由内容指纹保证（P0-1），词典快照与色彩配置的格式由契约类型本身约束。构建号格式为 `YYYYMMDD.HHMM+提交摘要`，构建时经 `-ldflags -X` 注入，显示在“关于”、`workbench --version` 与产物名中。Go 模块与私有 npm 包不带版本；`pyproject.toml` 等工具强制字段保持最小占位。乐观并发的 `revision` 计数保留。上述 Rust 侧的版本字段随 Rust 代码一并删除，Python 侧的 `color_profiles.py` 检查单独删除。
- **验收**：结构门禁确认契约、存储与源码中无版本字段；产物名与 `--version` 显示构建号。

### P0-3 验证体系在验证错误的对象

- **证据**：所有集成与端到端测试都使用全新临时数据目录；`e2e/sim/py_override/workbench_worker/` 用模拟实现整体替换了三个 Python Worker，自动打标、水印检测、NSFW 精扫从未在端到端中真实运行；便携产物从未被门禁启动；`tests/test_architecture_boundaries.py` 的主要约束是正则扫描。
- **目标形态**：
  - **交付物门禁**：构建便携版后从产物目录以后台托盘模式启动宿主，用命令行完成登录、`status`、一次合成运行与退出，确认诊断日志落盘。
  - **升级门禁**：见 P0-1。
  - **真实组件冒烟**：具备模型与依赖的本机环境，用合成图片对真实视觉 Worker 执行打标、水印检测与 NSFW 扫描；模拟器只保留给 Colab 与 SSH。
  - 正则门禁逐条替换为类型、依赖图与语法树约束，替换后删除。
- **验收**：删除视觉 Worker 的一个依赖、篡改产物目录配置、使用旧数据目录，三种情况都让门禁失败。

### P0-4 权限判断散落全仓

- **证据**：除 `crates/auth` 外约 140 处身份判断分布在约 40 个文件中，七个领域 crate 中引用 `Principal` 的行约 160 行；现有授权以“每次分享创建一条授权”实现，同一资源可被重复授权；能力位、资源授权与媒体策略是三条独立的轴。
- **目标形态**：按第五节的 GitHub 式模型重做授权；授权包产出权限证明值（字段不导出，只有授权包能构造），领域方法以证明值为参数，领域包不引用主体类型。
- **验收**：import 门禁确认领域包不引用主体类型；授权包之外身份判断为零；重复分享不产生新记录。

### P0-5 诊断机制分裂

- **证据**：错误、日志与跟踪各自为政。全仓 29 个错误类型各自实现 `to_diagnostic_error` 与 `to_api_error`，领域代码中另有约 17 处用 `warn!`/`error!` 就地记录错误，同一故障可能被记录多次或一次也没有；`crates/platform/src/telemetry.rs` 在获取实例锁后才挂载 `diagnostics.jsonl`，锁之前的失败只进入临时目录；前端没有错误边界、`window.onerror` 或 `unhandledrejection` 处理，界面侧事件不落任何地方；Python Worker 的 `$/log` 与作业日志 `job_logs` 混用，诊断信息与给用户看的训练输出没有界线；`crates/training/src/calibration.rs` 在核心中拼接中文文案。
- **目标形态**：
  - 一条诊断流：`<data_dir>/logs/diagnostics.jsonl` 由宿主用 `log/slog` 独占写入，数据目录解析完成即开始写；界面事件经操作 `diag.record` 交给宿主写入同一条流（来源标为 `ui`），Worker 的诊断事件由进程监督器转写（来源标为 `worker:<名称>`），不开第二个文件。
  - 一种事件形状，三种进程共用：时间、追踪、跨度、来源、级别、名称、字段。
  - 错误只在能力目录的调度入口与作业终止处记录一次并投影为对外错误；领域错误用 `%w` 包装向上传递，稳定错误码用哨兵错误与 `errors.Is` 识别，中间层不记录。
  - 作业进度与作业日志是产品数据，只进入作业记录与终端托盘；Worker 区分 `$/progress`、`$/output`（产品输出）与 `$/log`（诊断）。
  - `workbench diag show <traceId>` 与界面“复制诊断信息”调用同一操作 `diag.show`，按追踪标识取回完整链路。
  - 核心文案改为错误码与参数。
- **验收**：旧数据目录、渲染异常、Worker 崩溃三种情况下，界面显示有出路的失败界面，`diag show` 用界面给出的追踪标识能取回从界面动作到失败点的全部事件；领域包中没有记录错误的日志调用。

### P0-6 工作机制分裂

- **证据**：事务、作业、事件与生命周期各自为政。`JobScheduler::enqueue_tx` 在事务内入队，事件却要调用方事后另调 `emit_enqueued`；事件发布分布在 11 个文件的 15 处，与事务提交没有绑定；19 个文件中有 37 处直接派生异步任务，包括 HTTP 路由处理函数里的游离任务，它们不在作业表里、不受取消树管理；前端 `useJobPoller.ts` 定时轮询与 SSE 同时写作业状态。
- **后果**：事务回滚后事件可能已发出，或提交后忘记发出；关闭窗口或取消作业时游离任务继续运行；界面状态在轮询与推送之间来回覆盖。
- **目标形态**：工作机制提供唯一的变更入口：在写事务中修改数据并登记事件，提交后统一发布；作业的每次状态转移都是一次变更；作业声明资源域，按域排队；取消沿 `context.Context` 树传播；业务代码不直接启动 goroutine，耗时工作一律是作业。
- **验收**：事务回滚时订阅者收不到事件；取消作业后其子进程与请求在限时内全部结束；领域包中不出现 `go` 语句与事件直接发布；前端没有定时轮询。

### P1-1 入口收敛为命令行

- **证据**：`crates/api` 约 125 条路由、`crates/mcp` 约 55 个工具、`apps/cli` 十余个命令模块各自做参数映射、权限判断与错误转换；`crates/api` 直接依赖全部领域 crate。
- **目标形态**：Go 实现只有能力目录、宿主本地通道与按第四节设计的命令行；桌面壳直接嵌入核心并以 Wails 绑定暴露能力目录；不存在 HTTP 服务、MCP、签名媒体地址与 TypeScript HTTP 客户端。
- **验收**：Go 依赖中没有 HTTP 服务端框架与 MCP 库，代码中没有网络监听；入口与传输相关代码不超过路线图中的预算。

### P1-2 配置注册表不完整

- **证据**：`config/settings.json` 共 34 项，其中字体相关 12 项、内部超时 9 项；视觉、NSFW、水印、打标、LoRA 审计、训练、Colab 的阈值几乎全部写死在代码中。同值常量重复定义：打标原始阈值 `0.10` 出现在五处，事件总线容量 `512` 两处，SQL 分块 `400` 三处，探测超时 `2s` 三处；`runtime.comfyHttpTimeoutSecs` 已注册，`crates/generation/src/comfy_client.rs` 仍保留 `30s` 常量。内部调优与用户偏好共用一份声明与一张表。
- **目标形态**：按附录清单完成全量注册；内部调优写入 `<data_dir>/tuning.json`，用户阈值与偏好写入 `<data_dir>/preferences.toml`，两者都拒绝未知字段；声明文件与默认值保留在仓库；全部注册项可经 `workbench config` 查看与修改，用户阈值在功能界面就近暴露。
- **验收**：语法树门禁确认领域代码中只剩附录登记为代码常量的数值；调整 NSFW 阈值后下一次扫描采用新值；调整调优项后按声明的生效时机生效。

### P1-3 前端双拓扑与重复状态通道

- **证据**：`apps/desktop/src/components/` 平铺 45 个业务组件（LoRA 15、视觉与水印 8、算力 3、Agent 4），领域 Hook 散在 `hooks/`，领域逻辑散在 `lib/`，只有 `studio/` 是垂直目录；`useJobPoller.ts` 轮询与 SSE 并存；`App.tsx` 持有 10 个 `useState`；`styles/components/` 按组件文件名镜像，部分以不存在的组件命名；`lib/agentLabels.ts` 用 160 行手写枚举到文案键的映射。
- **目标形态**：

```text
apps/desktop/src/
  app/          应用壳、路由、全局 Provider、错误边界
  infra/        IPC 调用与唯一事件通道、媒体协议、本地视图存储、界面跟踪
  ui/           基础控件与材质（液态玻璃、半调揭示）
  domains/
    studio/  lora/  vision/  compute/  agent/  runs/  settings/
                每个领域只通过 index.ts 对外暴露
  i18n/         按领域拆分的强类型文案
  styles/
    tokens/  materials/  primitives/  domains/<领域>/
apps/desktop/tests/
  kernel/       纯计算不变量
  domains/      按领域组织的行为测试
```

- 删除 `useJobPoller.ts`，作业状态只来自事件通道；枚举文案键按命名约定推导。
- **验收**：架构测试确认 `src/` 顶层只有上述目录、跨领域只引用 `index.ts`、样式不按组件文件镜像；前端生产代码净减少。

### P1-4 后端残留碎片与所有权分裂

- **证据**：`crates/training/src/project_ops.rs`、三个 `store_ops.rs`、`crates/compute/src/colab_ops.rs`、`apps/cli/src/cmd_lora/ops.rs`、`apps/cli/src/cmd_agent/helpers.rs` 仍在；`remote_scripts.rs` 同时存在于 `crates/compute` 与 `crates/training`；`studio_media.rs` 同时存在于 `crates/assets` 与 `crates/generation`，后者从前者导入六个辅助函数。
- **目标形态**：Go 的 `compute` 包独占远端脚本打包与 Colab 编排，训练只声明要运行的脚本；Studio 媒体归 `assets` 包，生成侧只提交产出；`compute` 对外只暴露提交、取消、健康订阅与配置校验，`local`、`colab`、`external` 为内部子包；Colab 在语言边界只留一侧：Go 提交作业、Python Worker 执行 SDK 调用。
- **验收**：禁用命名后缀门禁生效；不存在跨包同名领域文件；包导出宽度门禁生效。

### P2-1 文档

- **目标形态**：`architecture-principles.md` 只写规则；`architecture.md` 收缩为当前结构图，Go 包列表与依赖关系由 `go list` 生成；本方案只写待办；`AGENTS.md` 只保留入口、红线与命令。
- **验收**：当前结构图由脚本生成并纳入漂移校验。

## 四、命令行设计

### 命令树

```text
workbench auth        login | status | refresh | logout | token
workbench token       list | view | create | edit | regenerate | revoke     仅所有者
workbench status                                                            宿主、算力、作业、待审阅概览
workbench collection  list | view | create | edit | delete
workbench scene       list | view | create | edit | delete | compile
workbench workflow    list | view
workbench run         submit | list | view | watch | cancel | download
workbench asset       list | view | download | tag | analyze
workbench lora        list | view | create | edit | audit | calibrate | train | watch
workbench lora item   list | add | remove | caption
workbench compute     status | start | stop
workbench compute profile  list | view | set
workbench model       list | verify | install | warmup
workbench job         list | view | watch | cancel | approve | reject
workbench proposal    list | view | diff | create | merge | close
workbench dict        search | lint | translate
workbench config      list | get | set | reset
workbench audit       list                                                  仅所有者
workbench host                                                              无图形环境时在前台运行宿主
workbench migrate                                                           本轮交付专用，交付后删除
```

### 约定

- **输出**：终端显示表格与相对时间；管道输出制表符分隔的稳定列；`--json id,name,state` 输出所选字段，单写 `--json` 列出可用字段；`--jq` 与 `--template` 可用；`watch` 类命令在 `--json` 下逐行输出事件。
- **全局选项**：`--json`、`--jq`、`--template`、`--limit`、`--yes`、`--dry-run`。环境变量 `WORKBENCH_TOKEN` 供自动化使用，`WORKBENCH_DATA_DIR` 选择数据目录。
- **退出码**：`0` 成功，`1` 失败，`2` 取消，`4` 需要登录或缺少权限，`8` 等待所有者批准。
- **错误**：一行摘要、原因、下一条可执行命令。缺少权限时示例：`缺少权限 lora:write，运行 workbench auth refresh --permission lora:write 申请`。`--json` 模式下错误为结构化对象，含 `code`、`missingPermission`、`suggestion`、`traceId`。
- **等待语义**：`run submit`、`lora train` 默认立即返回作业标识；`--wait` 阻塞直到完成并以作业结果决定退出码。
- **可发现**：`workbench help <命令>` 带示例；`workbench help --json` 输出由能力目录生成的完整命令目录，供 Agent 一次读取；提供 PowerShell、Bash、Zsh 补全。

## 五、Agent 授权设计

| GitHub | Comfy Workbench |
| --- | --- |
| 细粒度个人访问令牌 | Agent 令牌：名称、用途说明、必填有效期（默认 30 天） |
| Repository access：Public / All / Only select | 资源范围：仅元数据 / 全部资源 / 选定资源（合集、LoRA 工程、运行） |
| Repository permissions：No access / Read-only / Read and write | 按领域分组的权限：Studio 合集与场景、运行、素材标签、LoRA 工程、算力、模型、设置，每类“无 / 只读 / 读写” |
| — | 图像内容权限：无 / 仅元数据 / 安全图像 / 含敏感图像，取代独立的媒体策略 |
| `gh auth login` 设备授权 | `workbench auth login` 列出请求的权限并显示确认码，桌面弹出授权卡片，所有者核对确认码后批准，令牌写入系统钥匙串 |
| `gh auth refresh --scopes` | `workbench auth refresh --permission lora:write` 发起提升请求 |
| Pull request | 提案：令牌对合集、场景、LoRA 标注的写入只能提交提案；所有者在审阅窗口查看差异，合并或关闭，合并可撤销 |
| 受保护环境的必需审阅者 | 受保护操作：Colab 会话、训练、批量生成、模型下载进入待批准 |
| Audit log | 审计日志：令牌的每次操作 |
| 令牌页的最近使用、重新生成、删除 | 令牌页显示最近使用时间，支持重新生成与吊销 |

- **分享**：在合集、运行或 LoRA 工程上点“分享给 Agent”，选择一个令牌，把资源加入它的选定资源列表；已包含时显示“已包含”，不产生新授权。
- **所有者级令牌**：只能在界面中显式签发，默认有效期 24 小时，签发时明确提示其等同于所有者。
- **数据模型**：`agent_tokens` 存令牌、有效期、资源范围与各领域权限级别；`agent_token_resources` 存选定资源；删除 `agent_grants` 及按次分享的授权记录。

## 六、界面与体验整改

1. **失败界面**：结构不一致、Worker 依赖缺失、模型未就绪、数据目录不可写各有专门界面，说明原因与动作；诊断信息作为次级动作。
2. **设置信息架构**：按用户任务分为外观、生成与算力、内容安全、LoRA 训练、Agent 与隐私；功能阈值就近出现在功能界面，设置页汇总并可跳转；工程调优不进入界面。字体相关 12 项收拢为界面、等宽、标签三个角色的单一控件。
3. **Agent 授权**：令牌创建页依次为名称与有效期、资源范围、按领域分组的权限级别；授权请求卡片显示命令行确认码与请求的权限；提案与待批准作业集中在一个审阅窗口。
4. **视觉材质**：液态玻璃与半调光学揭示统一放入 `ui/` 材质层，定义等待、进行中、揭示三种语义状态与减弱动态效果下的静态表现；生成进度只由真实作业状态驱动。
5. **内容安全反馈**：NSFW 遮罩显示判定来源（快速筛查或精扫）与置信程度，允许单张覆盖并记为用户数据；模型未就绪时默认遮挡，并在护盾处说明精扫尚未可用；护盾弹出层直接调整判定阈值。

## 七、规模目标

以功能等价的 `v1.0.1` 为基线，Go 实现交付时生产代码不超过 70,000 行，测试代码不超过 12,000 行，功能清单无回退。重写期间 Rust 与 Go 并存，全仓行数会先升后降，因此按语言与区域设预算、按切片核算：

| 区域 | 现状 | 预算 |
| --- | --- | --- |
| Go：机制、契约、授权、能力目录、宿主、命令行、桌面壳 | 对应 Rust 约 21,300 | 不超过 10,000 |
| Go：八个领域包 | 对应 Rust 约 33,200 | 不超过 20,000 |
| TypeScript 与 CSS 界面 | 37,088 | 不超过 29,000 |
| Python Worker、ComfyUI 节点与脚本 | 8,545 | 不超过 9,000 |
| 测试 | 22,906 | 不超过 12,000 |

Go 预算低于 Rust 现状的依据：删除 HTTP、MCP 与拉起握手这些边界；契约只写一次 Go 类型，TypeScript 与 JSON Schema 全部生成；错误投影、配置读取、权限检查、事件发布各只有一处；Colab 编排只留在 Python 一侧。某个切片超出预算时，必须在台账里指出多出的代码对应哪些新增行为，否则先删减再合入。

## 八、实施次序

详见 [路线图](superpowers/plans/2026-12-13-roadmap.md)。

1. **门禁与行为基线**：双轨行数统计、真实视觉 Worker 冒烟、交付物门禁、前端错误边界、行为台账与已知缺陷、基线数据夹具。
2. **Go 地基**：诊断、工作、存储与指纹、配置、外部接入、契约生成、授权、能力目录、宿主、本地通道、命令行引擎与结构门禁。
3. **领域切片一**：词典、工作流与合集、生成与运行、素材与媒体。
4. **领域切片二**：视觉与内容安全、模型与预热分层、算力与 Colab、LoRA 训练。
5. **Wails 桌面壳与前端切换**：嵌入宿主、生成绑定、删除旧调用层后由编译器驱动的全量切换、依赖清点、真实桌面界面冒烟、删除全部 Rust 与旧产物。
6. **前端单拓扑与界面**：领域目录、样式层级、设置、授权、材质、失败与内容安全界面。
7. **迁移与交付**：一次性迁移工具与升级门禁、结构门禁收口、结构图生成与文档收敛、在用户环境迁移后删除迁移工具与台账。

## 附录：配置清单

载体：**偏好** 为 `preferences.toml`（用户可见，就近暴露）；**调优** 为 `tuning.json`（命令行可改，不进入界面）；**清单** 为 `manifest.toml` 模型条目；**词表** 为可编辑数据文件；**代码** 为保留在源码中的命名常量。

“现值”与“现位置”取自旧 Rust 与 Python 实现，只用于核对。键、载体与暴露位置是目标；默认值是否沿用由行为台账决定，用户已经质疑过的阈值（NSFW 判定）在台账中登记为“修正”，需要用标注样本重新校准。

### 内容安全与视觉

| 键 | 现值 | 现位置 | 载体 | 暴露位置 |
| --- | --- | --- | --- | --- |
| `vision.nsfw.explicitThreshold` | 0.32 | `crates/vision/src/nsfw_eval.rs` | 偏好 | 护盾弹出层 |
| `vision.nsfw.explicitCooccurMin` | 0.22 | 同上 | 偏好 | 护盾弹出层高级区 |
| `vision.nsfw.suggestiveCooccurMin` | 0.38 | 同上 | 偏好 | 同上 |
| `vision.nsfw.ratingExplicitMin` | 0.25 | 同上，行内字面量 | 偏好 | 同上 |
| `vision.nsfw.ratingQuestionableMin` | 0.45 / 0.42 | 同上，行内字面量 | 偏好 | 同上 |
| `vision.nsfw.fast.explicitScore` | 0.62 | `crates/vision/src/nsfw_fast.rs` 行内 | 偏好 | 同上 |
| `vision.nsfw.fast.torsoRatioMin` | 0.34 | 同上 | 偏好 | 同上 |
| `vision.nsfw.fast.suggestiveScore` | 0.42 | 同上 | 偏好 | 同上 |
| `vision.nsfw.fast.skinRatioMin` | 0.18 | 同上 | 偏好 | 同上 |
| `vision.nsfw.fast.sampleSide` | 96 | 同上 | 调优 | — |
| `vision.nsfw.keywords` | 内嵌字符串 | `crates/vision/src/nsfw_eval.rs` | 词表 | 护盾弹出层“编辑关键词” |
| `vision.tagging.rawThreshold` | 0.10 | `cloud.rs`、`nsfw_queue.rs`、`service.rs`、`pixai.py`、`cloud_vision.py` | 偏好 | 视觉检查器 |
| `vision.tagging.generalThreshold` | 0.35 / 0.5 | `crates/training/src/audit.rs`、`cloud_vision.py` | 偏好 | 视觉检查器 |
| `vision.watermark.confidenceMin` | 0.25 | `python/workbench_worker/vision/watermark.py` | 偏好 | 水印面板 |
| `vision.watermark.maxRegions` | 32 | `crates/vision/src/store_ops.rs`、`watermark.py` | 调优 | — |
| `vision.colors.maxColors` | 3 | `character_colors/algorithm.py` | 偏好 | 角色配色面板 |
| `vision.colors.familyThreshold` / `jnd` | 30.0 / 2.3 | `character_colors/palette_core.py` | 调优 | — |
| `vision.worker.idleTimeout` | 5 分钟 | `crates/vision/src/workers.rs` | 调优 | — |
| `vision.worker.cvTimeout` / `cancelGrace` / `shutdownGrace` | 12 秒 / 2 秒 / 3 秒 | 同上 | 调优 | — |
| `vision.worker.reapInterval` | 1 分钟 | `crates/core/src/lifecycle.rs` | 调优 | — |

### LoRA 训练

| 键 | 现值 | 现位置 | 载体 | 暴露位置 |
| --- | --- | --- | --- | --- |
| `lora.audit.minShortSideWarn` / `recommendedShortSide` / `maxLongSide` | 512 / 768 / 1536 | `crates/training/src/audit.rs` | 偏好 | 审计面板 |
| `lora.audit.charQuotaWarnPct` | 25 | 同上 | 偏好 | 审计面板 |
| `lora.audit.tagScoreStrong` / `tagScoreWeak` | 0.40 / 0.25 | 同上，行内 | 偏好 | 审计面板 |
| `lora.audit.cleanedTagCount` | 12–60 | 同上，行内 | 偏好 | 审计面板 |
| `lora.audit.topTagLimit` | 100 | 同上，行内 | 调优 | — |
| `lora.bucket.area` / `minSide` / `maxSide` / `step` | 1024² / 512 / 1536 / 64 | 同上，行内 | 偏好 | 训练配置 |
| `lora.train.resolution` / `seed` / `textEncoderLr` | 1024 / 42 / 0.0 | `crates/training/src/train_plan.rs` | 偏好 | 训练配置默认值 |
| `lora.train.vramTiers` | 16000 / 21000 / 70000 MiB | 同上 | 调优 | — |
| `lora.calibration.*` | 约 20 个 Lab 阈值 | `crates/training/src/calibration.rs` 行内 | 调优 | — |
| `lora.calibration.nightTags` / `sunsetTags` | 内嵌列表 | 同上 | 词表 | 色彩校准面板 |
| `lora.quickTags.maxGroups` / `maxGroupNameLen` / `maxTagsPerGroup` | 24 / 64 / 100 | `crates/training/src/quick_tags.rs` | 调优 | — |
| `lora.progress.headLines` / `tailLines` | 100 / 2000 | `crates/training/src/runner_stages.rs` | 调优 | — |
| `lora.cloud.driveRoot` / `loraRoot` | `/content/drive/MyDrive/ComfyUI_Cloud`… | `crates/training/src/remote_scripts.rs` | 偏好 | 云端设置 |

### 算力与 Colab

| 键 | 现值 | 现位置 | 载体 | 暴露位置 |
| --- | --- | --- | --- | --- |
| `compute.colab.gpuRetryAttempts` / `gpuRetryDelay` | 3 / 5 秒 | `crates/compute/src/colab_ops.rs` | 偏好 | 创建 Colab 对话框 |
| `compute.colab.assignTimeout` / `queryTimeout` | 180 秒 / 20 秒 | `python/workbench_worker/colab/runner.py` | 调优 | — |
| `compute.colab.minFreeVramMib` | 18000 | `colab/remote/runtime_probe.py` | 调优 | — |
| `compute.colab.uploadPartBytes` | 4 MiB | `colab_jobs.rs`、`colab/remote_io.py` | 调优 | — |
| `compute.colab.execChunkBytes` | 512 KiB | `crates/compute/src/colab_jobs.rs` | 调优 | — |
| `compute.stager.*` | 余量 8 GiB、直连阈值 500 MiB、每文件 4 流、2/4 个工作线程、分块与缓冲 | `colab/remote/nvme_stager.py` | 调优 | — |
| `compute.tunnel.startupTimeout` / `readyTimeout` | 30 秒 / 20 秒 | `ssh_tunnel.rs`、`service.rs` | 调优 | — |
| `compute.tunnel.max429Recoveries` / `stderrTail` | 2 / 60 | `crates/compute/src/ssh_tunnel.rs` | 调优 | — |
| `compute.probeTimeout` | 2 秒 | `colab.rs`、`local.rs`、`external.rs` | 调优 | — |
| `compute.statusRpcTimeout` / `preflightAuthTimeout` / `cancelGrace` | 10 秒 / 10 秒 / 5 秒 | `service.rs`、`preflight.rs`、`colab.rs` | 调优 | — |
| `compute.startupTunnelTimeout` / `shutdownLocalGrace` | 10 秒 / 3 秒 | `crates/core/src/lifecycle.rs` | 调优 | — |

### 生成与 Studio

| 键 | 现值 | 现位置 | 载体 | 暴露位置 |
| --- | --- | --- | --- | --- |
| `generation.runWaitTimeout` | 10 分钟 | `crates/generation/src/service.rs` | 偏好 | 生成设置 |
| `generation.historyPollInterval` / `historyPollTimeout` | 1 秒 / 5 秒 | `crates/generation/src/runner.rs` | 调优 | — |
| `generation.previewMetadataEvery` | 4 | `crates/generation/src/ws_bridge.rs` | 调优 | — |
| `ui.gallery.pageSize` | 80 | `apps/desktop/src/api/media.ts` | 偏好 | 画廊视图菜单 |
| `studio.referenceGallery.limit` | 24 | `studio/hooks/useReferenceGallery.ts` | 偏好 | 参考图面板 |
| `studio.preview.*` | 调色间隔 160 ms、采样 32、色相族 24、最多 4 色 | `PreviewStage.tsx`、`studio/lib/previewColors.ts` | 调优 | — |
| `ui.jobLog.maxLines` | 5000 | `hooks/jobLogStore.ts` | 调优 | — |
| `ui.nsfwGuard.batchSize` / `batchDebounce` | 12 / 16 ms | `hooks/useNsfwGuard.tsx` | 调优 | — |
| `ui.dictionary.searchCache` / `lookupCache` | 120 / 1000 | `lib/dictionary.ts` | 调优 | — |
| `ui.subjectCanvas.maxPreviewDim` | 1024 | `VisionSubjectCanvas.tsx` | 调优 | — |
| `ui.lora.groupChipLimit` / `flatChipLimit` | 48 / 80 | `LoraAuditTagStatsCard.tsx` | 调优 | — |

### 词典、存储与基础设施

| 键 | 现值 | 现位置 | 载体 |
| --- | --- | --- | --- |
| `dict.search.defaultLimit` / `singleCharScan` | 40 / 4000 | `crates/dictionary/src/search.rs` | 调优 |
| `dict.index.prefixBucket` / `spellBucket` | 512 / 64 | `index.rs`、`spell.rs` | 调优 |
| `dict.overlay.maxCsvBytes` | 50 MiB | `overlay.rs` | 调优 |
| `store.readPoolSize` | 4 | `crates/platform/src/store/mod.rs` | 调优，需重启 |
| `store.sqlInChunk` | 400 | `metadata_batch.rs`、`store_batches.rs`、`store_runs.rs` | 调优 |
| `work.events.busCapacity` / `replayCapacity` | 512 / 512 | `crates/core/src/builders.rs`、`crates/platform/src/events/mod.rs` | 调优，需重启 |
| `work.slots.localGpu` / `remoteSession` / `localCpu` / `network` | 新增，1 / 1 / 2 / 4 | 现由各模块自行并发 | 调优 |
| `work.shutdownGrace` | 新增，10 秒 | — | 调优 |
| `diag.stream.maxBytes` / `keepFiles` | 10 MiB / 3 | `crates/platform/src/telemetry.rs` | 调优 |
| `external.http.maxRedirects` | 10 | `crates/platform/src/network/mod.rs` | 调优 |
| `external.transfer.progressInterval` / `progressBytes` | 250 ms / 1 MiB | `crates/platform/src/transfer/mod.rs` | 调优 |
| `external.process.stderrRing` | 200 | `crates/platform/src/process/jsonrpc.rs` | 调优 |
| `assets.thumbnailDim` / `lruEvictEvery` | 384 / 32 | 媒体路由、`crates/assets/src/thumbnails.rs` | 调优 |
| `auth.proposals.maxBatch` | 500 | `crates/auth/src/governance.rs` | 调优 |
| `auth.login.requestTtl` | 新增，10 分钟 | — | 调优 |
| `cli.hostLaunchTimeout` | 新增，30 秒 | — | 调优 |
| `ui.trace.ringSize` / `ui.trace.flushInterval` | 新增，200 / 2 秒 | — | 调优 |
| `auth.token.defaultExpiry` / `maxExpiry` | 30 天 / 新增 | 新增 | 偏好 |

### 随入口删除而消失

签名媒体有效期（`crates/api`、`crates/assets`、`crates/generation`、`crates/training` 四处 15 分钟）、上传上限 64 MiB、SSE 保活 15 秒、桌面壳启动、关闭与监视超时、命令行 MCP 探测与超时、服务端附着重试窗口、`API_VERSION`。

### 保留为代码常量或模型清单

- **代码**：CIE Lab 常数 `LAB_EPS` / `LAB_KAPPA` / `LAB_DELTA`、亮度系数 0.299 / 0.587 / 0.114、ComfyUI 节点模式 `MODE_ACTIVE` / `MODE_MUTED` / `MODE_BYPASSED`、JSON-RPC 错误码、字节单位、词典构建工具的压缩级别与别名上限。
- **清单**：PixAI 输入边长 1008 与标签数 30877、U²-Net 输入边长 320，写入 `manifest.toml` 对应模型条目。
