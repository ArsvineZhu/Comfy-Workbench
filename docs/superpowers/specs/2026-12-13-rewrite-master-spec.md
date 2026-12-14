<!-- repo-kit: allow length reason="authoritative master specification" -->
# Comfy Workbench 完全重写总体架构规范与分阶段实施蓝图

> **执行契约（面向开发者与 AI 编码代理）**：本文档是 Comfy Workbench 第二次完全重写的唯一权威设计规格（Design Spec）与端到端实施计划（Implementation Plan）。它融合 `obra/superpowers`（精确文件边界、显式 `Consumes`/`Produces` 接口契约、前置故障焦点 `Review Focus`、高信噪比真实行为测试）与项目内置《通用软件架构规范》《AntiRLHF 宪法》（单态演进、零版本号、删除强制红绿微步骤仪式、零过程脚手架残留、零兼容垫片）。执行者无需回溯历史讨论，直接按本文档定义的模块边界、类型签名、表结构、配置清单与六阶段门禁顺序推进直至最终交付。

**一句话目标**：以 **Go + Wails v3 单进程嵌入架构** 彻底替换全部 Rust 控制面与 Tauri/HTTP/MCP 传输边界，将 React 19 前端一次性收敛为契约生成的单一领域拓扑，将 Python 严格限制于无状态推理、Colab SDK 执行与无头 ComfyUI 节点；最终交付生产代码控制在 **55,000–65,000 行**（硬上限 **68,000 行**，目标区间 **50,000–70,000 行**），测试代码严格控制在生产代码的 **10.0%–15.0%**（目标约 **7,300 行 / 12.1%**，硬上限 **8,800 行**），一次性无损迁移 `59def9b` 用户数据并在交付前彻底清除一切迁移工具与过程脚手架。

---

## 一、实证审计：膨胀根源与对初稿计划的十二项结构性修正

### 1.1 `v1.0.1` 与当前 `HEAD` (`054a22d`) 真实代码账目对比

按统一非生成物源码口径（统计 `.go .rs .ts .tsx .py .css .sh .cmd`，排除锁文件、`data/`、`workflows/`、`packages/protocol/src/generated/`、`python/workbench_worker/schemas/`）：

| 代码区域 | `v1.0.1` 基线 | 当前 `HEAD` (`v2`) | 膨胀倍数 | 核心膨胀病灶 |
| --- | ---: | ---: | ---: | --- |
| 后端基础设施与对外接口面 | ~5,200 | 21,375 | 4.1x | 本地单用户软件拆成独立 HTTP 守护进程（125 条路由）、MCP 服务（55 个工具）、CLI HTTP 客户端、Cookie/HMAC 签名 URL、SSE 与进程拉起握手 |
| 后端领域逻辑与跨语言契约 | 19,882 (`src/`) | 39,264 (`crates/*`) | 2.0x | 按 Python 旧结构逐文件翻译并叠加 29 套独立错误投影、140+ 处散落 `Principal` 权限判断、`*_ops.rs` 碎片文件与双侧 Colab/打标逻辑 |
| 前端源码与客户端 SDK | 28,269 | 39,404 | 1.4x | `components/` 平铺 78 个文件与 `studio/` 双拓扑并存；`studio/document/*` 在前端重复实现后端已有的三层提示词继承编译与规则 Lint；SSE 与 `useJobPoller` 双通道并存 |
| Python Worker、节点与脚本 | 3,774 | 9,707 | 2.6x | Colab 编排在 Rust `remote_scripts.rs` 与 Python `colab/` 各写一半；阈值常量跨语言重复定义 |
| **生产代码合计** | **~55,636** | **~108,489** | **1.95x** | **功能几乎未增，偶然架构边界导致生产代码翻倍** |
| **测试代码合计** | **10,616 (19.1%)** | **25,255 (23.3%)** | **2.38x** | **同一业务在 crate 单测、HTTP 路由、MCP、CLI、前端 Mock 测试五处重复断言；3,049 行模拟器整体替换真实视觉 Worker，掩盖真实故障** |

### 1.2 对现有七份初稿计划（`p1`–`p7`）的十二项关键推翻与修正

仓库 `054a22d` 提交的 `2026-12-13-p1` 至 `p7` 确立了正确的总体技术方向（Go + Wails v3 + 单一 CLI + GitHub 式细粒度令牌），但深入核对真实源码后存在 **12 处会导致二次膨胀、编译死锁、运行时崩溃或脚手架残留的缺陷**。本规范直接作出以下裁决并覆盖原初稿：

| 编号 | 原初稿计划中的设计缺陷 | 实证后果 | 本规范的正式裁决 |
| --- | --- | --- | --- |
| **C-01** | **四阶段新旧并存与双遍前端返工**：`p2`–`p4` 保留 6.8 万行 Rust 与旧配置并存；`p5` 先把 78 个平铺旧组件改到 Wails IPC，`p6` 再把它们搬移重写为单一拓扑 | 产生双套构建门禁与临时 `verify_artifact.py` 脚手架；前端所有文件被翻改两遍，极易诱发 AI 机械平移旧代码 | **隔离重写分支先清场、前端一步到位单拓扑**：在提取 `59def9b` 合成数据夹具后，阶段一即在重写分支清空全部 Rust、`packages/client`、`e2e` 与旧前端平铺调用层（旧代码仅按需经 `git show 59def9b:<path>` 取证）；前端按新拓扑一次性接入 Wails IPC 与新领域目录 |
| **C-02** | **八个领域包构成 10 条边的网状直接导入**（`training → assets,vision,compute,models`、`generation → assets,workflows,compute` 等） | 下游领域直接耦合上游具体包，上游签名微调即触发跨包连锁修改，违背稳定性目标 | **领域包零横向导入铁律（Zero Sibling-Domain Imports）**：`internal/domain/<A>` 严禁导入任何 `internal/domain/<B>`。跨领域协作仅通过消费方包内定义的窄接口（基于 `internal/contract` 值类型，由 `internal/host/wire.go` 唯一装配）或 `internal/work` 事务提交事件完成，由 `archgate` 强制阻断 |
| **C-03** | **未清除前后端双侧重复的提示词编译器与规则 Linter**（`apps/desktop/src/studio/document/{inheritance,compile,conflicts,lint,raw}.ts` 与后端 `workflows` + `dictionary` 重复） | 同一权重解析、`wardrobeMode` 覆盖、`BREAK`/`AND` 拼接与互斥规则在 TS 和 Go 各维护一套，必现漂移且浪费 ~1,500 行前端代码 | **编译与 Lint 归口 Go 单侧所有**：Wails 进程内调用耗时 `<0.5 ms`，新增 `scene.previewCompile` 一次性返回编译文本、分层词条溯源、有效控件值与 Lint 诊断；前端删除 `studio/document/{compile,conflicts,inheritance,lint}.ts`，仅保留纯视图草稿与本地撤销栈 |
| **C-04** | **测试预算与开发流程冲突**：初稿设 12,000 行测试上限（占 6 万行生产代码的 20%），且每步照搬机械的“先写 `function not defined` 失败测试”仪式 | 违反用户 **10%–15% 测试占比** 硬指标，且直接违背《AntiRLHF 宪法》“默认不采用机械红绿循环”的明文规定 | **锁定 10.0%–15.0% 高信噪比测试预算（硬上限 8,800 行，目标 ~7,300 行）**：删除机械红绿微步骤；每个领域切片先写**公开边界端到端验收测试**与**纯算法表驱动不变量测试**，零 getter/DTO/Mock 存在性测试，`scripts/loc.py` 同时校验上限与 `10%–15%` 比例区间 |
| **C-05** | **过程脚手架入库并长期驻留**：初稿把 `tools/ledger/ledger.toml`、`scripts/ledger.py`、`tests/test_ledger.py`、`make_baseline_fixture.py` 与 `baseline-59def9b` 提交进主干直至最后才删 | 增加上千行临时工具与测试代码，且在 `p1` Step 6 引入人工阻塞审批点 | **行为矩阵内化入本规范、临时产物全程驻留 `.cache/`**：完整行为规格与已知缺陷修正清单直接固化在本规范第四章；基线夹具存放在被 `.gitignore` 忽略的 `.cache/baseline-59def9b/`；一次性迁移包 `internal/migrate` 在阶段六完成升级门禁与真实迁移验证后立即在交付提交前物理删除，主干零脚手架残留 |
| **C-06** | **SQLite 单连接池读写死锁与跨包写事务可见性漏洞**：`p2` 用单个 `*sql.DB` 承载 WAL 并发读写，且声称“`store` 对外不导出写事务”却让兄弟包 `internal/work` 开启写事务 | Go 无跨包 `pub(crate)`；单池在 `modernc.org/sqlite` 下要么读升级写触发 `SQLITE_BUSY`，要么 `_txlock=immediate` 把所有只读查询串行化 | **读写双连接池 + 能力句柄物理隔离**：`store.Open` 返回只读 `*store.DB`（`query_only=ON`，并发读池）与独立唯一写能力值 `*store.WritePool`（`MaxOpenConns=1` + `_txlock=immediate`）；`host` 将 `WritePool` 唯一注入 `work.New`，领域包只持有只读 `*store.DB` 与 `*work.Work`，从类型系统根绝私自开写事务与锁冲突 |
| **C-07** | **Colab SSH 隧道协议失真与 `net.Listen` 门禁自相矛盾**：`p4` 写“用 `x/crypto/ssh` 直接建立隧道”，`p2` 写“`net.Listen` 只允许出现在 `internal/external/pipe`” | Colab 无公网入站 TCP 端口，真实链路依赖 `colab ssh --proxy-mode` 标准流桥接；且本地端口转发必须监听 `127.0.0.1:<port>`，会被 `p2` 门禁直接拦截 | **基于 `colab ssh --proxy-mode` 标准流管道的原生 `x/crypto/ssh` 隧道**：`internal/external/tunnel` 负责在 `127.0.0.1` 开启回环转发器，拉起受作业对象监管的 `colab ssh --proxy-mode` 子进程，将其 `stdin/stdout` 封装为 `net.Conn` 交由 Go `x/crypto/ssh` 握手；`archgate` 精确放行 `internal/external/{pipe,tunnel}` 且强制校验 `tunnel` 只绑定 `127.0.0.1` |
| **C-08** | **遗漏 LoRA 训练半数核心生产能力**：`p4` 仅列出 `lora.list|view|create|edit|audit|calibrate|prepare|train|watch|baseModels` | 真实代码与前端依赖的 `plan`（显存分档规划）、`tag`（批量自动打标）、`watermarkScan`（批量水印扫描）、`item.batchTag`、快捷标签组、色彩校准覆盖、Colab 就绪探针、脱离式训练重连 `attach`、权重热部署 `deploy` 全部缺失 | **补齐完整 LoRA 生命周期能力集**（见第四章 4.4 节），并将脱离式训练（`train.pid`/`train.log`/`train.exit` 断点重连与检查点保留）纳入核心状态机契约 |
| **C-09** | **遗漏交互式作业输入通道（`$/prompt_request` ↔ `waitingInput` ↔ `$/prompt_reply`）** | Colab Google Drive 挂载（`drivemount`）与 OAuth 交互授权在 Worker 发起提示时永久挂起 | **打通全栈交互式作业闭环**：`external.WorkerClient` 处理 `$/prompt_request` 驱动 `work.Job.AwaitInput`，持久化 `pending_prompt_json` 并广播事件；前端 `ActiveJobBanner`/`TerminalTray` 与 CLI `job input` / `job watch` 回传输入至 `$/prompt_reply` |
| **C-10** | **持久化 JSON 载荷隐藏版本号导致迁移后必崩**：`studio_collections.payload_json` 与 `studio_presets.payload_json` 内含 `"schemaVersion": 2`，`studio_lint_rules.payload_json` 内含 `"version": 1`，`workflow_modes.json` 内含 `"schemaVersion": 1` | `p3` 开启未知字段严格拒绝（`DisallowUnknownFields`）而 `p7` 对未改表结构的 JSON 原样复制，迁移后首次读取合集、预设或规则即报错崩溃 | **全栈 JSON 载荷彻底去版本化**：移除 `workflow_modes.json` 的 `schemaVersion`；一次性迁移器显式反序列化并剥离 `studio_collections`、`studio_presets`、`studio_lint_rules` JSON 载荷中的 `schemaVersion` / `version` 字段后再按新契约写回 |
| **C-11** | **词库加载方案悬而未决**：`p3` 将“是否保留 `dictionary.wbdict.zst`”留到实现期测速再决定 | 实测 `data/tags/` 全部 CSV 仅 `3.7 MB`（16.2 万行），原二进制快照反而重达 `4.1 MB` 且引入独立构建工具、版本头与漂移门禁 | **确定性裁决：废除二进制词库快照**：Go 启动时用字节流扫描器在 `<60 ms` 内直接从 `data/tags/*.csv` 与 `keyword-lock.json` 构建只读内存索引，物理删除 `dictionary.wbdict.zst` 与构建工具 |
| **C-12** | **前端文件导入沿用浏览器 `<input type="file" webkitdirectory>` 全量读入内存**：一次导入 120 张训练原图会把数百 MB 字节塞进 WebView2 JS 堆再经 JSON 跨桥传输 | 内存峰值剧增、大图批量导入卡顿，且在单进程桌面应用中完全多余 | **原生路径直通导入**：Wails `Bridge` 提供原生系统文件/文件夹选择对话框与窗口文件拖放路径监听（`PickFiles` / `PickDirectory` / 原生 FileDrop），Go `assets.ImportPaths` 直接在本地文件系统流式计算 SHA-256 并硬链/原子归档，零 WebView 字节拷贝 |

---

### 1.3 架构方案比选与定案（Superpowers Approaches Analysis）

围绕“5万–7万行生产代码、10%–15%测试占比、长期修改不腐化、高灵活与高稳定兼得”的核心诉求，对三种可行架构方案裁决如下：

1. **方案 A：在现有 Rust + Tauri v2 上继续削减 HTTP/MCP（否决）**
   - 保留 14 个 Rust crate，将核心嵌入 Tauri 进程并改为 Tauri Command。
   - **否决理由**：Tauri Command 仍受限于跨 crate 错误枚举转换与异步借用约束；Rust 领域层 3.3 万行代码充斥防御性克隆与样板，编译反馈慢，AI 修改时极易再次堆砌适配层，无法在合理工期内压回 6 万行以内。
2. **方案 B：Go + Wails v3 嵌入宿主，但保留领域包间直接 DAG 调用与前后端各自编译提示词（初稿方案，部分修正后升级为方案 C）**
   - 消除了独立守护进程、HTTP 与 MCP 边界，但领域包之间存在 10 条直接导入边，且前端保留了平行编译/校验逻辑与两遍迁移路径。
3. **方案 C（最终选定方案）：Go + Wails v3 单进程微内核能力总线 + 零横向耦合深领域包 + 前端单一事件驱动拓扑**
   - **核心机制层（稳定锚点）**：`diag`、`store`、`config`、`external`、`work`、`auth`、`catalog`、`host` 八个基础设施包一次性封板，接管一切事务、事件、作业、权限证明、配置快照、诊断流与进程监督。
   - **深领域层（灵活扩展点）**：`dictionary`、`models`、`assets`、`workflows`、`generation`、`vision`、`compute`、`training` 八个领域包**互不导入**，各自内聚持有表结构片段、作业执行器、配置键与能力描述符注册。未来新增第 9 个领域或重写任一领域内部逻辑，爆炸半径严格锁定在该包与前端对应 `domains/<name>/` 目录之内。
   - **单一契约投影**：Go `internal/contract` 生成 TypeScript 判别联合与操作映射表，以及 Python Worker 的请求/响应 JSON Schema；CLI 命令树与 Wails `Bridge.Call` 完全由同一份 `catalog.Descriptor` 驱动。

---

### 1.4 生产代码与测试代码精确规模预算账本

由 `scripts/loc.py` 与 `tools/loc-budget.toml` 在每次校验时强制执行。交付验收必须同时满足：**区域上限不超标**、**生产代码总计位于 `50,000–70,000` 行**、**测试代码占生产代码比例严格位于 `10.0%–15.0%`**。

| 预算分区 | 覆盖路径（排除 `generated/` 与 `schemas/`） | 目标行数 | 硬上限 | 相比 `HEAD` 净变化 |
| --- | --- | ---: | ---: | --- |
| **1. Go 机制、契约、入口与门禁工具** | `cmd/{workbench,desktop}`、`internal/{contract,diag,store,config,external,work,auth,catalog,host,cli}`、`tools/{archgate,configgen,contractgen}` | 9,800 | 10,800 | 替代原 Rust `platform+contracts+auth+core+api+mcp+server+cli+src-tauri` (~32,800 行)，**净减 ~23,000 行** |
| **2. Go 八大领域包与四个外部适配器** | `internal/domain/{dictionary,models,assets,workflows,generation,vision,compute,training}`、`internal/adapter/{comfyui,llm,visionworker,colab}` | 17,600 | 19,500 | 替代原 Rust 八大领域 crate (~33,200 行)，**净减 ~15,600 行** |
| **3. 前端单一拓扑桌面界面** | `apps/desktop/src/{app,infra,ui,domains,i18n,styles}` | 24,200 | 27,500 | 替代原 `apps/desktop/src` + `packages/client` (39,404 行)，消除平行编译/轮询/属性钻取/重复 CSS，**净减 ~15,200 行** |
| **4. Python 计算 Worker、无头节点与常驻脚本** | `python/workbench_worker/`、`custom_nodes/ComfyUI-Prompt-IDE/prompt_ide/`、`scripts/` | 8,900 | 9,700 | 参数收归 Go 配置、Colab 编排单侧化、无临时迁移脚本残留，**净减 ~800 行** |
| **生产代码总计** | 全仓非测试、非生成源码 | **60,500** | **67,500** | **相比 `HEAD` (108,489) 净减 ~48,000 行 (-44%)，与 `v1.0.1` (55.6k) 同量级而能力更完整** |
| **5. 全栈高信噪比测试套件** | `tests/{kernel,e2e,sim}/`、`apps/desktop/tests/`、`python/tests/`、`custom_nodes/*/tests/`、`tests/*.py` | **7,300 (12.1%)** | **8,800 (且 `10.0% ≤ test/prod ≤ 15.0%`)** | **相比 `HEAD` (25,255) 砍除 71% 冗余 Mock/多入口重复测试，真实组件与交付物覆盖率反而升至 100%** |

---

## 二、目标仓库拓扑、防腐化分层法则与机器门禁

### 2.1 最终交付态仓库完整目录树（零脚手架残留）

交付提交完成时，磁盘上**只允许**存在以下目录与职责（由 `tests/test_architecture_map.py` 双向校验，多出任何未登记目录即失败）：

```text
Comfy-Workbench/
├── go.mod                          # 单一 Go 模块 comfy-workbench（无版本号概念，CGO_ENABLED=0 可编译核心）
├── go.sum
├── .golangci.yml                   # 零容忍静态分析（exhaustive / errorlint / errcheck / depguard / forbidigo）
├── pnpm-workspace.yaml             # 仅含 apps/desktop 与 packages/protocol（已彻底删除 packages/client 与 e2e）
├── pyproject.toml                  # 根工具脚本检查配置（ruff + basedpyright strict）
├── manifest.toml                   # ComfyUI 版本、37 个生成模型、4 个视觉模型（含固有输入边长/标签数）与预热 Profile 唯一真相源
├── local.toml.example              # 宿主机本地路径与连接覆盖模板
├── config/
│   └── registry.toml               # 全栈 ~95 项用户偏好与工程调优参数的唯一元数据注册表
├── data/
│   ├── tags/                       # 双语 Danbooru 源 CSV 与 keyword-lock.json（已删除 dictionary.wbdict.zst）
│   ├── vision/nsfw_keywords.txt    # 可编辑 NSFW 明确与暗示关键词词表
│   └── training/                   # lighting_tags.txt、tag_blacklist.txt、night_tags.txt、sunset_tags.txt 可编辑词表
├── workflows/                      # CunnyLite-EX-V1.json 与 NoobAI-VPred-V1.json
├── cmd/
│   ├── workbench/main.go           # 唯一程序接口 CLI 二进制（含无头宿主机模式 `workbench host`）
│   └── desktop/                    # Wails v3 原生桌面宿主（嵌入同一 Host 核心，无独立 server 进程）
│       ├── main.go                 # Wails application.New 装配、单实例唤醒与 --background 模式
│       ├── bridge.go               # Wails 服务绑定（Call / Subscribe / HostStatus / PickFiles / PickDirectory）
│       ├── assets.go               # WebView 内部 `/media/{blob,thumb,mask}/{sha256}` 流式处理器与静态资源嵌入
│       ├── tray.go                 # 系统托盘菜单与有活跃作业时关闭窗口驻留逻辑
│       └── lifecycle.go            # 窗口关闭确认钩子与优雅退出编排
├── internal/
│   ├── contract/                   # 跨边界值类型、错误码、领域事件联合、配置描述符与跨领域窄端口类型（零业务依赖）
│   ├── diag/                       # 因果 Trace、单一旋转 diagnostics.jsonl 诊断流、敏感词脱敏、Fault 包装与投影
│   ├── store/                      # 读写双连接池 SQLite WAL、领域 DDL 片段汇总、结构 SHA-256 指纹、原子内容寻址 Blobs
│   ├── config/                     # registry.toml 生成的强类型快照、越界拦截、preferences.toml 与 tuning.json 读写
│   ├── external/                   # 出站 HTTP 策略、进程组/JobObject 监督、Worker JSON-RPC 客户端、本地命名管道、钥匙串、127.0.0.1 隧道转发
│   ├── work/                       # 事务与事件同生同死 Change 入口、有序回放总线、持久作业状态机、四类资源域槽位、取消树
│   ├── auth/                       # 细粒度令牌、设备码登录、不可伪造 Access 权限证明值、审计日志、可撤销快照提案引擎
│   ├── catalog/                    # 能力描述符泛型注册、唯一 Dispatch 管线（校验→鉴权→提案/审批拦截→执行→单点记错）、事件过滤订阅
│   ├── host/                       # 确定性 8 步启动、唯一组合根 wire.go、本地管道帧协议服务端、逆序优雅关闭
│   ├── cli/                        # 基于 catalog 描述符自动合成 cobra 命令树、go-gh 表格/TSV/JSON/JQ/Template 输出、自动后台拉起宿主
│   ├── adapter/                    # 外部系统唯一适配器层（每个外部对象有且仅有一个包）
│   │   ├── comfyui/                # ComfyUI HTTP object_info/prompt/history/interrupt 与 WebSocket 进度/潜空间预览流
│   │   ├── llm/                    # OpenAI 兼容端点自然语言场景扩写客户端
│   │   ├── visionworker/           # Python vision-worker（常驻空闲回收）与 cv-worker（单飞硬超时）池化客户端
│   │   └── colab/                  # Python colab-worker RPC 客户端与 `colab ssh --proxy-mode` 标准流管道握手
│   └── domain/                     # 八大高内聚深领域包（严禁横向互导！）
│       ├── dictionary/             # 16 万双语标签内存索引、前缀/中文/拼写检索、互斥与矛盾 Lint 规则、自定义词条
│       ├── models/                 # manifest 清单解析、本地库存 SHA-256 校验、断点续传下载、四层预热 Profile 去重解析
│       ├── assets/                 # 原生路径/流式去重导入、缩略图按需生成、PNG 元数据提取、用户标签、视觉工作区、孤儿 GC
│       ├── workflows/              # LiteGraph 规范化与子图展开、声明式模式裁剪、控件提取、三层提示词继承编译与预览、合集/预设乐观并发文档
│       ├── generation/             # 单次运行与合集批次调度、四阶段真实进度映射、断线部分产出保护归档
│       ├── vision/                 # 零模型像素快速筛查、PixAI 标签精扫判定、默认遮挡合成规则、标注 CSV 查准/查全评估、水印区域与角色配色
│       ├── compute/                # 本机/外部 ComfyUI 管理、内置节点同步、预检、Colab 会话表与原生 x/crypto/ssh 隧道守护
│       └── training/               # LoRA/LoCon 工程、快捷标签与批量改标、纯错误码数据集审计、CIE Lab 色彩校准、RGBA 遮罩数据集构建、显存分档规划、脱离式云端训练/重连/部署
├── tools/
│   ├── archgate/                   # 基于 go/packages 与 go/ast 的编译级架构门禁（零正则凑数）
│   ├── configgen/                  # 从 config/registry.toml 生成 Go 强类型 Preferences/Tuning 快照与元数据表
│   └── contractgen/                # 从 Go contract 与 catalog 描述符直接生成 TS 判别联合、OperationMap 与 Python JSON Schema
├── packages/
│   └── protocol/src/generated/     # contractgen 自动生成的 contracts.ts 与 operations.ts（纳入字节级零漂移门禁）
├── apps/
│   └── desktop/
│       ├── src/
│       │   ├── main.tsx            # 唯一挂载入口
│       │   ├── app/                # AppShell、空间导航、HostFailureScreen、DomainFailureCard 错误边界
│       │   ├── infra/              # Wails IPC 强类型 call()、统一 EventInvalidator、mediaUrl()、本地纯视图存储、GUI 诊断环
│       │   ├── ui/                 # 基础无状态控件 primitives/ 与语义化材质层 materials/{glass,halftone} + Toast
│       │   ├── domains/            # 七大前端业务领域（studio / lora / vision / compute / runs / agent / settings），仅 index.ts 导出
│       │   ├── i18n/               # 按领域拆分的 zh-CN / en-US 强类型字典（枚举与配置文案键按命名约定自动推导）
│       │   └── styles/             # 按视觉层级组织的 CSS（tokens / materials / primitives / app / domains/<name>）
│       └── tests/                  # 前端架构门禁、纯计算核测试、关键交互行为测试与 WebView2 CDP 真实桌面冒烟
├── python/
│   ├── pyproject.toml              # 精简 ML/CV/Colab 计算虚拟环境（零 HTTP 服务、零 SQLite）
│   ├── workbench_worker/           # vision_worker.py、cv_worker.py、colab_worker.py 及 schemas/*.json
│   └── tests/                      # Worker 必填参数契约与帧协议分流测试
├── custom_nodes/
│   └── ComfyUI-Prompt-IDE/         # 无头 ComfyUI 推理与色彩/模式裁剪节点包（与 workflows 共享无版本号 workflow_modes.json）
├── scripts/                        # verify_repo.py、loc.py、build_windows_portable.py、verify_artifact.py、smoke_vision.py、launch.py、gen_architecture_map.py
└── tests/
    ├── kernel/                     # Go 纯领域不变量与机制表驱动测试（按公开导出接口驱动）
    ├── e2e/                        # 真实 `workbench` CLI ↔ `workbench host` 纵向切片验收测试（总耗时 <30s）
    ├── sim/                        # 仅针对外部进程的轻量替身：fake_local_comfy.py 与 sim_colab_worker.py
    └── test_*.py                   # 跨语言模式一致性、Python AST 边界与架构图零漂移校验
```

---

### 2.2 防腐化核心设计法则（为什么后续频繁改需求也不会腐化）

软件快速腐化的本质原因只有两个：**横向网状依赖导致修改扩散（缺乏稳定性）**，以及**新增或变更一个需求必须跨多层手写胶水代码（缺乏灵活性）**。本架构通过四条硬性结构法则同时锁定灵活性与稳定性：

1. **严格的星型组合与零横向领域耦合（Zero Sibling-Domain Imports）**：
   - 依赖方向严格单向：
     ```mermaid
     flowchart TD
       cmd["cmd/workbench & cmd/desktop"] --> host["internal/host (唯一组合根)"]
       cmd --> cli["internal/cli"]
       host --> catalog["internal/catalog"]
       host --> domains["internal/domain/* (8 个平行孤岛领域包)"]
       host --> adapters["internal/adapter/* (4 个外部适配器)"]
       domains --> catalog
       domains --> auth_proof["internal/auth (仅导入 Access / ImageLevel / WriteMode)"]
       domains --> work["internal/work"]
       domains --> mech["internal/{contract, config, store, diag}"]
       adapters --> external["internal/external"]
       adapters --> mech
     ```
   - **关键不变量**：`internal/domain/training` **不导入** `internal/domain/compute`、`vision`、`models` 或 `assets`。当 `training` 需要获取预热模型集、读取素材字节或向云端提交训练脚本时，它在 `internal/domain/training/ports.go` 中定义 3–5 行基于 `contract.*` 类型的最小消费方接口（例如 `type CloudRunner interface { SubmitScript(ctx context.Context, req contract.RemoteExecSpec, job *work.Job) error }`）。`internal/domain/compute.Service` 天然满足该签名，由 `internal/host/wire.go` 在启动时完成一行注入。
   - **收益**：既无需任何 Adapter 包装结构体（零样板代码），又彻底切断了领域包之间的编译期和语义耦合。日后重构 `compute`（例如增加 RunPod/SSH 直连算力后端）或大改 `vision` 打标管线，`training` 与 `workflows` 连一行代码都不用动。

2. **单一声明驱动全栈（Single-Point Capability Projection）**：
   - 每个业务操作只在所属领域的 `ops.go` 中通过泛型函数 `catalog.Register[In, Out](cat, Descriptor{...}, handler)` 声明一次。
   - 这一次声明自动决定：
     - **鉴权与审计**：`Catalog.Dispatch` 根据 `Descriptor.Requirement` 与 `Descriptor.Resource(rawInput)` 统一调用 `auth.Authorize` 铸造不可伪造的 `auth.Access` 证明值传入 `handler`，领域代码无法漏检也无需触碰 `Caller`。
     - **提案与高危审批**：若 `Access.WriteMode() == auth.WriteProposal` 且描述符声明了 `Proposable`，`Catalog.Dispatch` 自动拦截写入并生成待审阅提案；若 `Descriptor.Risk == catalog.RiskProtected` 且主体为令牌，自动落入 `awaitingApproval` 持久作业。
     - **CLI 与前端契约**：`internal/cli` 在运行时遍历 `Catalog.Descriptors()` 自动构建完整 `cobra` 命令树、参数解析器、列对齐表格与 `--json` 字段投影；`tools/contractgen` 编译期扫描同一注册表生成前端 `OperationName`、`OperationInput<N>` 与 `OperationOutput<N>`。
   - **收益**：后续修改某个功能的入参或返回值时，只需改 Go 侧 `In`/`Out` 结构体与对应前端组件，`tsc --noEmit` 与 `go build` 会在 2 秒内精确指出每一处受影响调用点，彻底消灭“改了路由忘了改 CLI / 忘了改 SDK / 忘了改权限检查”的腐化路径。

3. **状态变更与事件同生同死 + 前端单一事件失效总线**：
   - Go 侧只有 `work.Change(ctx, func(c *work.Change) error)` 能获取 `*sql.Tx` 并调用 `c.Emit(...)`。事务回滚则事件自动丢弃；事务提交成功后事件才赋予单调递增 `seq` 推入回放总线。
   - 前端 `infra/events.ts` 维护全应用唯一的 `subscribeEvents` 连接，按 `TaggedEvent.domains`（如 `["lora", "assets"]`）自动执行 `queryClient.invalidateQueries({ queryKey: [domain] })`。业务组件**严禁**自行轮询或手写监听某个作业完成去刷新另一个查询的 `useEffect` 胶水。

4. **配置元数据单一真相源（零魔法数字）**：
   - `config/registry.toml` 统一定义所有用户偏好（落盘 `preferences.toml`）与工程调优项（落盘 `tuning.json`）。`tools/configgen` 生成嵌套强类型 Go 结构体与描述符清单；前端 `<ConfigField configKey="..." />` 直接按描述符自动渲染滑块、开关、枚举分段控件、依赖禁用态与“恢复默认”动作。新增或调整任何业务阈值只需改 `registry.toml` 一行声明。

---

### 2.3 机器可判定的架构门禁矩阵（`tools/archgate` + 前端/Python AST 门禁）

遵循《通用软件架构规范》第零章“门禁强度分级”，**彻底废除易被换拼写绕过的正则表达式源码扫描**，全部升级为编译器、构建依赖图与 AST 语法树硬门禁：

| 门禁规则标识 | 执行工具（层级） | 精确判定逻辑（违反即构建失败） |
| --- | --- | --- |
| `AG-01` 包依赖方向与领域零互导 | `archgate` (`go/packages`) | 严格校验 `diag ← {store,config,external} ← work ← auth ← catalog ← host ← {cli,cmd/*}`；任一 `internal/domain/<a>` 导入 `internal/domain/<b>` (`a != b`) 或导入 `internal/adapter/*` 之外的宿主/CLI 包即报错（适配器通过接口由 `host` 注入或仅被单一专属领域导入：允许 `workflows→adapter/{comfyui,llm}`、`generation→adapter/comfyui`、`vision→adapter/visionworker`、`compute→adapter/colab`） |
| `AG-02` 权限证明值隔离 | `archgate` (`go/types`) | `internal/domain/*` 从 `internal/auth` 引用的符号集合必须包含于 `{Access, ImageLevel, WriteMode, Snapshotter}`；任何引用 `Caller`、`Token`、`Service` 的代码立即阻断 |
| `AG-03` 写事务唯一所有者 | `archgate` (`go/types`) | `*store.WritePool` 与 `*sql.Tx` 的开启只允许出现在 `internal/store`、`internal/work` 与 `internal/host`（仅构造传递）；领域包只允许通过 `*work.Change.Tx()` 访问写事务 |
| `AG-04` 并发派生收口 | `archgate` (`go/ast`) | `*ast.GoStmt`（`go func...`）全仓只允许出现在 `internal/work`、`internal/external`、`internal/host` 与 `cmd/desktop`；业务领域包零裸 goroutine |
| `AG-05` 网络监听收口 | `archgate` (`go/types`) | `net.Listen` / `net.ListenConfig` 只允许出现在 `internal/external/pipe`（仅当前用户 SID 的本地命名管道/Unix 套接字）与 `internal/external/tunnel`（强制校验绑定主机为 `127.0.0.1` 的 SSH 回环端口转发） |
| `AG-06` 单点错误日志 | `archgate` (`go/types`) | `internal/domain/*` 与 `internal/adapter/*` 严禁调用 `slog.Error*`、`slog.Warn*`、`diag.Stream.LogFailure`、`fmt.Print*` 或 `log.*`；错误只能经 `diag.Wrap` / `fmt.Errorf("%w")` 向上返回 |
| `AG-07` 零版本字段与零兼容命名 | `archgate` (`go/ast` + SQL 解析) | 扫描全部 Go struct 字段、JSON tag 与各领域 `schema.sql` 列名：禁止出现 `version`、`schema_version`、`api_version`、`v1`、`v2`、`legacy`、`compat`、`shim`、`fallback`；禁止包名或文件名使用 `*_ops`、`*_helpers`、`*_utils`、`*_common`、`*_misc`、`*_manager` |
| `AG-08` 领域零未登记魔法数字 | `archgate` (`go/ast`) | `internal/domain/*` 与 `internal/adapter/*` 中的数值字面量（除 `-1, 0, 1, 2, 100`、切片索引及 `tools/archgate/allow.toml` 显式登记的 CIE Lab / 亮度 / 协议常量外）一律阻断，强制从配置快照读取 |
| `AG-09` 生产源码零内嵌测试 | `archgate` + `architecture.test.ts` | `cmd/`、`internal/`、`tools/` 下禁止出现 `*_test.go`；`apps/desktop/src/` 下禁止出现 `*.test.{ts,tsx}` 及 `styles/` 以外的 `*.css` |
| `FE-01` 前端单一拓扑与唯一入口 | `apps/desktop/tests/architecture.test.ts` | `src/` 顶层只允许 `app, infra, ui, domains, i18n, styles, main.tsx, vite-env.d.ts`；`domains/<a>` 跨领域导入 `domains/<b>` 时只允许导入 `@/domains/<b>`（即 `index.ts`）；`ui/` 不得导入 `infra/domains/app`；全生产树零循环依赖、零 `fetch(`、零 `setInterval` 轮询、零 `as any` / `@ts-ignore` |
| `FE-02` 样式按视觉层级不镜像组件 | `apps/desktop/tests/architecture.test.ts` | `src/styles/` 顶层只允许 `tokens, materials, primitives, app, domains, index.css`；任一 `.css` 文件基名不得与任一 `.tsx` 组件文件名相同；所有 `.css` 必须被实际导入 |
| `PY-01` Python Worker 纯计算与零默认阈值 | `tests/test_architecture_boundaries.py` (`ast`) | `python/` 与 `scripts/` 禁止导入 `sqlite3`、HTTP 服务端库；`colab_cli` 仅限 `python/workbench_worker/colab/` 导入；AST 扫描 `python/workbench_worker/` 函数签名与模块级常量，禁止为 `config/registry.toml` 已注册的阈值定义默认数值参数 |
| `DR-01` 生成物与架构图字节级零漂移 | `verify_repo.py contracts` | 顺序执行 `configgen --check`、`contractgen --check`、`gen_architecture_map.py --check`，任何一字节未同步立即阻断 |


---

## 三、核心横切机制与跨边界精确契约规格

本章锁定的八个机制包与两个宿主入口构成系统的静态骨架。所有业务领域必须无条件复用以下签名，严禁在领域层另建平行机制。

### 3.1 契约唯一真相源（`internal/contract` 与 `tools/contractgen`）

1. **构建身份（无版本号）**：
   - `package contract` 定义 `var Build = "dev"`，发布与便携包构建统一通过 `-ldflags "-X comfy-workbench/internal/contract.Build=YYYYMMDD.HHMM+<7位git摘要>"` 注入。全仓任何结构体、表结构、配置文件与协议帧均不含版本号字段。
2. **错误模型**：
   ```go
   type ErrorCode string

   const (
       ErrUnauthorized       ErrorCode = "UNAUTHORIZED"
       ErrForbidden          ErrorCode = "FORBIDDEN"
       ErrGrantRequired      ErrorCode = "GRANT_REQUIRED"
       ErrNotFound           ErrorCode = "NOT_FOUND"
       ErrConflict           ErrorCode = "CONFLICT"
       ErrValidation         ErrorCode = "VALIDATION_ERROR"
       ErrTimeout            ErrorCode = "TIMEOUT"
       ErrCancelled          ErrorCode = "CANCELLED"
       ErrUpstream           ErrorCode = "UPSTREAM_ERROR"
       ErrWorkerUnavailable  ErrorCode = "WORKER_UNAVAILABLE"
       ErrModelNotReady      ErrorCode = "MODEL_NOT_READY"
       ErrGpuUnavailable     ErrorCode = "GPU_UNAVAILABLE"
       ErrDataDirLocked      ErrorCode = "DATA_DIR_LOCKED"
       ErrDataDirUnusable    ErrorCode = "DATA_DIR_UNUSABLE"
       ErrDataSchemaMismatch ErrorCode = "DATA_SCHEMA_MISMATCH"
       ErrHostBoot           ErrorCode = "HOST_BOOT"
       ErrInternal           ErrorCode = "INTERNAL_ERROR"
   )

   type APIError struct {
       Code              ErrorCode      `json:"code"`
       Params            map[string]any `json:"params,omitempty"`
       Retryable         bool           `json:"retryable"`
       TraceID           string         `json:"traceId"`
       MissingPermission string         `json:"missingPermission,omitempty"`
       Suggestion        string         `json:"suggestion,omitempty"`
   }
   ```
3. **判别联合与事件信封**：
   - 所有跨边界和类型（`DomainEvent`、`JobProgress`、`HostStatus`、`AuditFinding`）实现各自带未导出标记方法的接口，并通过 `contract.RegisterUnion[T](discriminatorField string, variants ...T)` 注册，JSON 统一序列化为平铺对象加 `"kind": "<variant>"`。
   - 事件信封携带受影响前端缓存域列表，彻底消除前端组件手写事件到查询键的耦合：
     ```go
     type Sensitivity string // "public" | "metadata" | "safeImage" | "sensitiveImage" | "ownerOnly"

     type ResourceRef struct {
         Kind ResourceKind `json:"kind"` // "collection" | "run" | "loraProject" | "asset"
         ID   string       `json:"id"`
     }

     type TaggedEvent struct {
         Seq         uint64       `json:"seq"`
         At          time.Time    `json:"at"`
         TraceID     string       `json:"traceId"`
         Domains     []string     `json:"domains"`               // 例: ["lora", "assets"]，供前端 EventInvalidator 直接失效缓存
         Resource    *ResourceRef `json:"resource,omitempty"`
         Sensitivity Sensitivity  `json:"sensitivity"`
         Event       DomainEvent  `json:"event"`
     }
     ```
4. **纯 Go 确定性契约生成器（`tools/contractgen`）**：
   - 不依赖第三方 Node Schema 转换器（避免 `json-schema-to-typescript` 展开内联重复类型），直接用 `go/packages` + `go/types` 解析 `internal/contract` 及全仓 `catalog.Register` 调用点，输出两类受控生成物：
     - `packages/protocol/src/generated/contracts.ts` 与 `operations.ts`（含全部 DTO、精确的 TypeScript 判别联合、`OperationName`、`OperationInput<N>`、`OperationOutput<N>` 与 `ConfigKey` 字面量联合）。
     - `python/workbench_worker/schemas/{rpc_envelope,vision_rpc,cv_rpc,colab_rpc}.schema.json`（供 Python Worker 单测与边界校验使用）。

---

### 3.2 单一因果诊断流（`internal/diag`）

1. **显式因果上下文**：
   - `type Trace struct { ID, SpanID, ParentSpanID string }`，`NewTrace() Trace`，`Trace.Child() Trace`，`WithTrace(ctx, t)`，`TraceFrom(ctx)`。每一次 CLI 请求、每一次界面 `Bridge.Call`、每一个定时或后台作业在入口处生成或继承 `Trace`，穿透 SQLite `jobs.trace_id`、子进程 JSON-RPC 请求参数与发出的 `TaggedEvent`。
2. **独占旋转日志流与统一脱敏**：
   - `OpenStream(dataDir string, limits StreamLimits) (*Stream, error)`：数据目录路径一旦解析成功，立即作为宿主第一步打开 `<dataDir>/logs/diagnostics.jsonl`（早于实例锁与数据库打开；若目录只读则返回 `DATA_DIR_UNUSABLE`）。
   - 单文件达 `diag.stream.maxBytes`（默认 10 MiB）时原子轮转，保留 `diag.stream.keepFiles`（默认 3）个历史文件。
   - 宿主（`source: "core"`）、前端经 `diag.record` 上报的异常（`source: "ui"`）、Python Worker 经 `$/log` 输出的诊断事件（`source: "worker:vision" | "worker:cv" | "worker:colab"`）全部汇入这**唯一**文件；写入前统一经过脱敏器擦除 `cw_ag_[A-Za-z0-9_-]+`、`Bearer\s+\S+`、`sk-[A-Za-z0-9_-]+`、`hf_[A-Za-z0-9]+`、`ghp_[A-Za-z0-9]+` 及钥匙串已登记密文。
3. **单点记错与双读者投影**：
   - 领域与适配器错误一律用 `diag.Wrap(err, code, params)` 或 `fmt.Errorf("context: %w", err)` 向上传递，**中间层零日志**。
   - 全仓只有两处调用 `stream.LogFailure(ctx, op, err)`：**`Catalog.Dispatch` 返回错误前**与**`work.Job` 终态转为 `failed` 时**。`diag.Project(ctx, err) contract.APIError` 提取最内层语义 `Fault` 并附上当前 `TraceID`，向用户隐藏内部堆栈与物理路径；维护者通过 `workbench diag show <traceId>` 或界面“复制诊断信息”（均调用 `diag.show`）跨轮转文件检索该 `TraceID` 的完整时间序因果链。

---

### 3.3 读写双池存储、结构指纹与原子内容寻址（`internal/store`）

1. **领域表结构片段与内容指纹**：
   - 每个持有持久化表的包定义自己的 `store.Fragment`：
     ```go
     type DataClass uint8
     const (
         ClassUser    DataClass = iota + 1 // 用户创作与配置资产，迁移必须 100% 校验行数无损
         ClassWorking                      // 运行时会话与排队状态，迁移转换活动态为 interrupted
         ClassDerived                      // 可随时从源文件/模型重算的缓存与索引，迁移直接丢弃重建
     )

     type Fragment struct {
         Owner  string               // 包标识，如 "assets"、"training"、"auth"、"work"
         DDL    string               // 严禁包含 IF NOT EXISTS、ALTER TABLE 或版本列
         Tables map[string]DataClass // DDL 中出现的每张表必须在此唯一登记
     }
     ```
   - `Open(dbPath string, schema Schema, limits Limits) (*DB, *WritePool, error)`：
     - 先在 `:memory:` 库执行合并后的 `schema` DDL，读取 `sqlite_master` 中所有非 `sqlite_%` 的 `table` 与 `index` 定义，经词法空白归一化后按 `(type, name)` 排序拼接并计算 SHA-256，作为代码期望指纹 `expectedFP`。
     - 若目标磁盘库不存在或为空库（0 张表），在单一初始化事务内建表并写入 `PRAGMA user_version = 0`（不使用版本号，实际结构完全以实时读取磁盘库 `sqlite_master` 计算的 `foundFP` 为准）。
     - 若磁盘库非空且 `foundFP != expectedFP`，立即关闭连接并返回 `*ErrSchemaMismatch{Expected: expectedFP, Found: foundFP}`，宿主据此进入 `DATA_SCHEMA_MISMATCH` 受控失败态，**绝不静默建表或部分启动**。
2. **零锁争用读写双连接池（针对 `modernc.org/sqlite` 与 Windows WAL 优化）**：
   - `*WritePool`：独立 `sql.Open("sqlite", dsnWithImmediateTxLock)`，`SetMaxOpenConns(1)`、`SetMaxIdleConns(1)`，开启 `journal_mode=WAL`、`synchronous=NORMAL`、`foreign_keys=ON`、`busy_timeout=5000`、`_txlock=immediate`。`*WritePool` 只在 `host.Start` 中移交给 `work.New`，`*store.DB` 自身**不暴露任何写方法**。
   - `*DB`（只读池）：独立 `sql.Open("sqlite", dsnWithQueryOnly)`，`SetMaxOpenConns(limits.ReadPoolSize)`，开启 `query_only=ON`、`foreign_keys=ON`、`busy_timeout=5000`。对外提供 `func (db *DB) Read(ctx context.Context, fn func(ctx context.Context, q Querier) error) error`。只读查询与单写事务在 WAL 下完全并行，从根源消灭读升级写引发的 `SQLITE_BUSY`。
3. **内容寻址与可变文件原子落盘（`store.Blobs`）**：
   - `Put(r io.Reader) (sha256Hex string, size int64, err error)` 与 `PutFile(srcPath string) (sha256Hex string, size int64, err error)`：先流式写入 `<dataDir>/assets/staging/<random>.part` 并边写边算 SHA-256，执行 `Sync()` 刷盘后，若目标 `<dataDir>/assets/blobs/<sha[0:2]>/<sha>` 已存在则直接删除临时文件，否则 `os.Rename` 原子归档。因为内容寻址文件一旦存在字节永不改变，先落盘 Blob 再在 `work.Change` 写入 SQLite 引用可确保数据库永远不会指向未落盘的残缺文件。
   - `CommitBytes(path string, data []byte) error`：用于配置文件与灰度蒙版缓存（`assets/masks/<sha>.png`），写同目录临时文件、`Sync()`、原子替换。

---

### 3.4 变更、事件、持久作业与交互输入（`internal/work`）

1. **唯一状态变更入口**：
   ```go
   func (w *Work) Change(ctx context.Context, fn func(c *Change) error) error
   // c.Tx() *sql.Tx
   // c.Emit(ev contract.DomainEvent, domains []string, res *contract.ResourceRef, sens contract.Sensitivity)
   ```
   - `fn` 返回 `nil` 且 `tx.Commit()` 成功后，登记的事件按顺序分配单调递增 `uint64` 序号写入内存环形回放缓冲区并扇出给订阅者；`fn` 返回错误或 `Commit` 失败时，暂存事件全部丢弃。
   - `CommitFile(ctx context.Context, path string, data []byte, events ...StagedEvent) error`：先调用原子文件替换，成功后发布事件，实现 `config.Committer` 接口。
2. **八态持久作业机与四类资源域槽位**：
   - 状态集合：`queued`、`awaitingApproval`、`running`、`waitingInput`、`succeeded`、`failed`、`cancelled`、`interrupted`；表 `jobs`（`ClassWorking`）与 `job_outputs`（`ClassUser`，仅存面向用户的训练/部署产品输出，绝不混入诊断日志）。
   - 资源域（`ResourceDomain`）：
     - `DomainLocalGPU`（默认并发 1：本地生图运行）
     - `DomainRemoteSession`（默认并发 1：Colab 会话生命周期、云端生图、云端训练）
     - `DomainLocalCPU`（默认并发 2：本地视觉扫描、数据集构建、孤儿清理、批次协调）
     - `DomainNetwork`（默认并发 4：模型断点下载、HuggingFace/Release 校验）
   - 宿主启动时 `ReconcileOnBoot(ctx)` 将上次意外退出的 `running` / `waitingInput` 作业统一转为 `interrupted` 并发出事件。
3. **交互式作业输入（`waitingInput` 闭环）**：
   - 作业句柄提供 `func (j *Job) AwaitInput(ctx context.Context, prompt contract.InteractivePrompt) (string, error)`：原子将作业状态更新为 `waitingInput`、持久化 `pending_prompt_json` 并发出 `JobPromptRequested` 事件，随后阻塞在绑定作业取消树的单次通道上。
   - 用户在桌面端或 CLI 调用 `job.input`（`Work.SubmitInput(ctx, jobID, reply)`）后，状态切回 `running`、清空 `pending_prompt_json` 并唤醒阻塞协程将应答回传给子进程 `$/prompt_reply`。
4. **取消树**：
   - `Host Root Context → Job Context → Supervised Child Process / Outbound HTTP Request`。`Work.Cancel(ctx, jobID)` 或 `Work.Shutdown(ctx)` 触发时，上下文取消信号立即向子进程发送 `$/cancel` 与进程组终止信号，保证在 `work.shutdownGrace` 内零孤儿进程与零残留 goroutine（由 `goleak.VerifyNone` 在测试中锁定）。

---

### 3.5 声明式配置注册表（`internal/config` 与 `tools/configgen`）

1. **双载体物理隔离**：
   - `config/registry.toml` 声明全仓每一个可调项的 `key`、`kind`（`bool | int | float | string | enum | path | duration | bytes | list`）、`default`、`min`/`max`/`step`、`choices`、`pattern`、`carrier`（`preferences` 或 `tuning`）、`audience`（`owner | token | internal`）、`effect`（`immediate | nextOperation | restart`）、`surface`、`dependsOn` 与 `impact`。
   - 用户偏好载体 `<dataDir>/preferences.toml` 与工程调优载体 `<dataDir>/tuning.json` 均只持久化偏离默认值的键值；加载时遇到未知键、类型错误或越界值**直接返回结构化启动错误（含文件路径、键路径与合法值域）**，严禁静默回退默认值。
2. **无锁快照读取**：
   - `tools/configgen` 生成 `Preferences` 与 `Tuning` 强类型只读结构体（`duration` 字段直接生成为 `time.Duration`）。
   - `Handle.Prefs() *Preferences` 与 `Handle.Tuning() *Tuning` 基于 `atomic.Pointer` 返回不可变快照；每次操作在入口处读取一次快照并在整个调用链内保持一致。`effect == "restart"` 的配置修改写入磁盘并置位 `PendingRestart()`，在重启前不替换内存快照。

---

### 3.6 外部接入机制（`internal/external`）

1. **双策略出站 HTTP（`httpx.go`）**：
   - `PolicyLoopback`（连接本机或 SSH 隧道转发的 ComfyUI）：显式禁用系统代理（`Proxy: nil`），防止 Clash/系统代理劫持 `127.0.0.1` 流量；超时取自 `config`。
   - `PolicyExternal`（连接 HuggingFace、GitHub Release、OpenAI 兼容 LLM）：启用系统环境变量代理，自定义 `CheckRedirect` 在跨主机重定向时强制剥离 `Authorization` 头（防止 GitHub/HF 重定向到 S3/CDN 时泄漏密钥）。两类客户端均自动注入追踪头。
2. **进程组监督与 Worker JSON-RPC 客户端（`proc.go`、`worker.go`）**：
   - Windows 创建匿名 Job Object 并设置 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 与 `CREATE_NO_WINDOW`；Unix 设置独立进程组 `Setpgid: true`。主进程崩溃或退出时操作系统内核立即回收全部 Python 与 ComfyUI 子进程。
   - `WorkerClient` 通过行分隔 JSON-RPC 2.0 通信：请求自动注入 `traceId`；`ctx` 取消时异步写入 `{"jsonrpc":"2.0","method":"$/cancel","params":{"id":reqID}}`；四类服务端通知严格分流：`$/progress` → `Job.Progress`、`$/output` → `Job.Output`、`$/prompt_request` → `Job.AwaitInput` 并回写 `$/prompt_reply`、`$/log` → `diag.Stream.RecordExternal`。
3. **当前用户专属本地通道与回环隧道（`pipe_*.go`、`tunnel.go`）**：
   - 本地 CLI 通道：Windows 使用 `\\.\pipe\comfy-workbench-<数据目录规范化路径SHA256前12位>`，DACL 安全描述符仅授权当前登录用户 SID；Unix 使用 `<dataDir>/.workbench.sock`（父目录 `0700`，套接字 `0600`）。
   - Colab SSH 回环转发（`external/tunnel.go`）：唯一合法持有 `net.Listen("tcp", "127.0.0.1:"+port)` 的机制模块；提供 `NewStdioConn(proc *Proc) net.Conn` 将受监督的 `colab ssh --proxy-mode` 子进程标准输入输出包装为标准 `net.Conn` 供 `golang.org/x/crypto/ssh` 建连。

---

### 3.7 GitHub 式细粒度授权与可撤销提案（`internal/auth`）

1. **主体与单点裁决（编译期不可绕过的 `Access` 证明）**：
   - 主体联合：`Owner`（桌面界面直连，或显式签发的限时所有者令牌）、`Token`（`cw_ag_<32字节base64url>`，数据库中仅存 SHA-256 哈希）、`Anonymous`（未登录 CLI，仅可调 `Public` 操作如 `status` 与 `auth.login.*`）。
   - 权限模型：
     - `ResourceScope`：`metadataOnly` | `all` | `selected`（由 `agent_token_resources(token_id, kind, resource_id)` 维护幂等集合，彻底废除旧版按次叠加的 `agent_grants` 表）。
     - 七个领域权限区：`studio`、`runs`、`assets`、`lora`、`compute`、`models`、`settings`，每区取值 `none | read | write`。
     - 独立图像内容轴 `ImageLevel`：`none | metadataOnly | safeImages | allImages`。
   - `Authorize(ctx, caller, req Requirement, res *contract.ResourceRef, via Via) (Access, error)`：
     - 一次完成过期校验、范围匹配、领域读写级别校验、审计落库（`agent_audit_log`）与 `last_used_at` 更新。
     - 拒绝时返回 `GRANT_REQUIRED`，`MissingPermission: "<area>:<level>"`，`Suggestion: "workbench auth refresh --permission <area>:<level>"`（若属于未加入选定资源，则提示在桌面端将该资源分享给对应令牌）。
     - 返回的 `Access` 结构体字段全部私有，仅提供只读方法 `Images() ImageLevel`、`WriteMode() WriteMode`（令牌对 `studio`、`assets`、`lora` 的写操作固定返回 `WriteProposal`，所有者返回 `WriteDirect`）、`IsOwner() bool`、`CallerID() string`。所有领域服务方法首参之后必须接收 `auth.Access`。
2. **设备码登录与权限提升**：
   - `workbench auth login` 生成高辨识度 8 位确认码 `ABCD-EFGH`（字母表剔除 `0/O/1/I`），桌面端顶部弹出 `LoginRequestCard`（无头 `workbench host` 在终端打印交互确认提示），所有者可按需收窄所请求的权限后批准，明文令牌仅在首轮 `Poll` 响应中返回一次并直接写入系统钥匙串。
3. **可撤销提案机制（`Snapshotter`）**：
   - `workflows`、`assets`、`training` 分别向 `auth.Proposals` 注册对应资源种类的 `Snapshotter`（`Snapshot(ctx, tx, ref) (rawJSON []byte, rev string, err error)` 与 `Restore(ctx, tx, c, ref, rawJSON) error`）。
   - `Proposal.Merge` 在同一 `work.Change` 写事务中校验目标资源当前 `revision == base_revision`（若已被用户改过则返回 `CONFLICT` 并附最新差异），保存合并前快照到 `snapshot_json`，再以 `Owner` 内部执行原操作；已合并提案支持一键 `Revert` 还原快照。

---

### 3.8 能力目录、宿主协议、CLI 引擎与 Wails v3 桌面壳

1. **能力目录（`internal/catalog`）**：
   ```go
   type Risk uint8 // RiskRead | RiskWrite | RiskProtected

   type Proposable struct {
       Title func(in any) string
       Diff  func(ctx context.Context, db *store.DB, in any) (contract.ProposalDiff, error)
   }

   type Descriptor struct {
       Name        string                                    // 例: "lora.item.caption"，与 CLI 路径严格一一对应
       Summary     string                                    // 英文简述，直接生成 CLI Short Help
       Examples    []string                                  // CLI Help 示例
       Requirement auth.Requirement
       Resource    func(raw json.RawMessage) *contract.ResourceRef
       Risk        Risk
       Positional  []string                                  // CLI 位置参数对应的输入结构体 JSON 字段名
       Columns     []string                                  // CLI 表格/TSV 默认输出列序
       Hidden      bool                                      // 仅供 UI 内部调用的操作（如 diag.record、system.screenshot）设为 true
       Proposable  *Proposable
   }

   func Register[In, Out any](c *Catalog, d Descriptor, fn func(ctx context.Context, x * CallCtx, in In) (Out, error))
   ```
   - `Dispatch` 统一对 `raw` 执行 `DisallowUnknownFields` 解码校验 → `Authorize` → 提案转写或受保护作业排队 → 执行 `fn` → 错误单点记日志并投影。
2. **宿主启动序列与本地管道帧协议（`internal/host`）**：
   - 严格 8 步启动：① 解析 `dataDir` → ② 打开 `diag.Stream` → ③ 获取 `<dataDir>/.workbench.lock` 排他文件锁（失败返回 `DATA_DIR_LOCKED`）→ ④ 加载并校验 `config.Handle` → ⑤ `store.Open` 校验全部领域表结构指纹（失配返回 `DATA_SCHEMA_MISMATCH`）→ ⑥ 初始化 `work.Work` 并绑定 `config.BindCommitter` → ⑦ 装配适配器与八大领域模块注册 `Catalog` 与 `JobKind` → ⑧ 执行 `work.ReconcileOnBoot` 并启动本地命名管道监听。
   - 管道帧格式：`[4字节小端 uint32 长度][UTF-8 JSON 载荷]`（最大单帧 8 MiB）。支持 `hello` / `welcome`、`call` / `result` / `error`、`subscribe` / `event`、`readMedia` / `chunk`（64 KiB 流式分块传输媒体字节）、`cancel`（按请求 ID 取消对应调用上下文）。
3. **GitHub CLI 风格命令行（`internal/cli` + `cmd/workbench`）**：
   - 自动将 `lora.item.caption` 映射为 `workbench lora item caption`，基于反射出的输入结构体字段标签自动挂载 `--flag` 及枚举校验，所有命令同时支持 `--input <file|->` 传入完整 JSON。
   - 集成 `github.com/cli/go-gh/v2`：终端 TTY 下输出带色彩与相对时间的对齐表格；管道重定向下输出无色彩固定列制表符（TSV）；`--json` 无参列出可选字段，`--json f1,f2` 精确裁剪字段并支持 `--jq` 与 `--template`；`watch` 命令在 `--json` 下输出 NDJSON 事件流。
   - 自动唤醒：拨号本地管道失败时，自动探测同目录 `Comfy Workbench.exe`（或开发态构建产物）以 `--background --data-dir <dir>` 拉起后台托盘宿主并在 `cli.hostLaunchTimeout` 内重连；无图形环境时提示运行 `workbench host`。
4. **Wails v3 单进程原生桌面壳（`cmd/desktop`）与前端基础设施契约（`apps/desktop/src/infra/`）**：
   - 使用稳定版 `github.com/wailsapp/wails/v3`（`application.New`）：
     - 单实例控制：配置 `SingleInstanceOptions{UniqueID: "comfy-workbench." + dataDirHash12}`，二次双击图标自动激活已有主窗口；若携带 `--background` 参数则静默退出。
     - `Bridge` 服务导出 5 个方法供 `@wailsio/runtime` 绑定：
       1. `Call(op string, input json.RawMessage, traceID string) (json.RawMessage, error)`（固定 `Owner` 主体、`via = ui`）
       2. `Subscribe(fromSeq uint64) error`（后台订阅 `Catalog.Subscribe` 并通过 `app.Event.Emit("workbench:event", taggedEvent)` 实时推送）
       3. `HostStatus() contract.HostStatus`（宿主启动失败时桌面壳依然正常打开窗口，推送 `workbench:host` 事件渲染 `HostFailureScreen`，彻底终结白屏或“后端异常退出”弹窗）
       4. `PickFiles(opts contract.FileDialogOpts) ([]string, error)` 与 `PickDirectory(title string) (string, error)`（调用原生系统对话框直接返回本地绝对路径供 `asset.importPaths` 流式导入）
     - WebView 内部媒体协议：`Assets.Handler` 拦截 `/media/{blob|thumb|mask}/{sha256}`，直接调用 `Catalog.ReadMedia` 流式写入 `http.ResponseWriter`（附带 `Cache-Control: private, max-age=31536000, immutable`，因 SHA-256 内容寻址永不变更，仅 `mask` 使用 `no-cache`），其余路径回落到 `//go:embed` 的 `apps/desktop/dist`。
     - 窗口关闭钩子：`window.RegisterHook(events.Common.WindowClosing, ...)` 检测 `work.HasActiveJobs()`；若有活跃作业则调用 `e.Cancel()` 并隐藏窗口至系统托盘气泡提示，无活跃作业则执行 `host.Shutdown` 优雅退出。
   - 前端唯一通信入口签名（`apps/desktop/src/infra/`）：
     ```ts
     // infra/ipc.ts —— 全前端唯一允许发起后端调用的函数
     export async function call<N extends OperationName>(
       op: N,
       input: OperationInput<N>,
       opts?: { signal?: AbortSignal }
     ): Promise<OperationOutput<N>>;

     // infra/media.ts —— 唯一媒体地址构造器（零签名令牌、零网络端口）
     export function mediaUrl(variant: "blob" | "thumb" | "mask", sha256: string, bustKey?: string): string;

     // infra/events.ts —— 唯一事件订阅与 TanStack Query 自动失效器
     export function mountEventInvalidator(queryClient: QueryClient): () => void;
     ```


---

## 四、全栈领域规格、分包 DDL、能力目录全集与行为基线矩阵

### 4.1 全仓 28 张 SQLite 表分包所有权与数据等级总表

旧实现将 28 张表全部堆放在基础设施 `crates/platform/src/store/schema.sql`。新架构彻底删除 `settings`（迁入 `preferences.toml`）、`runtime_state`（收归强类型 `compute_sessions`）与 `agent_grants`（由幂等 `agent_token_resources` 取代），删除 `studio_collections.schema_version` 列，同时新增 `agent_token_resources`、`compute_sessions` 与 `media_nsfw_overrides` 三张正交表（并将 `job_logs` 升级为仅存产品输出的 `job_outputs`），将 **28 张无版本号正交表** 严格划归各自唯一所有者包：

| 所有者包 | 表名 | 数据等级 | 主键与核心列规格（全部时间戳为 RFC3339 UTC `TEXT NOT NULL`） |
| --- | --- | --- | --- |
| `internal/work` | `jobs` | `Working` | `id TEXT PK, kind TEXT, domain TEXT, label TEXT, status TEXT CHECK(...8态...), caller_id TEXT, trace_id TEXT, resource_kind TEXT, resource_id TEXT, payload_json TEXT, progress_json TEXT, result_json TEXT, error_json TEXT, pending_prompt_json TEXT, created_at, started_at, finished_at, updated_at` |
| `internal/work` | `job_outputs` | `User` | `(job_id REFERENCES jobs ON DELETE CASCADE, seq INTEGER) PK, at TEXT, stream TEXT CHECK IN ('stdout','milestone'), line TEXT` |
| `internal/auth` | `agent_tokens` | `User` | `id TEXT PK, name TEXT, note TEXT, token_hash TEXT UNIQUE, owner_level INTEGER, scope TEXT CHECK IN ('metadataOnly','all','selected'), permissions_json TEXT, image_level TEXT CHECK IN ('none','metadataOnly','safeImages','allImages'), created_at, expires_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT` |
| `internal/auth` | `agent_token_resources` | `User` | `(token_id REFERENCES agent_tokens ON DELETE CASCADE, kind TEXT, resource_id TEXT) PK, added_at TEXT` |
| `internal/auth` | `agent_proposals` | `User` | `id TEXT PK, number INTEGER UNIQUE, token_id REFERENCES agent_tokens ON DELETE CASCADE, op TEXT, input_json TEXT, resource_kind TEXT, resource_id TEXT, base_revision TEXT, title TEXT, summary TEXT, status TEXT CHECK IN ('open','merged','closed'), snapshot_json TEXT, created_at, resolved_at TEXT` |
| `internal/auth` | `agent_audit_log` | `User` | `id INTEGER PK AUTOINCREMENT, token_id TEXT, via TEXT CHECK IN ('cli','ui'), op TEXT, resource_kind TEXT, resource_id TEXT, decision TEXT CHECK IN ('allow','deny','redacted'), trace_id TEXT, created_at` |
| `domain/assets` | `assets` | `User` | `sha256 TEXT PK, rel_path TEXT, width INTEGER, height INTEGER, mime_type TEXT, size_bytes INTEGER, origin_kind TEXT, created_at, updated_at` |
| `domain/assets` | `asset_user_tags` | `User` | `(sha256 REFERENCES assets ON DELETE CASCADE, tag TEXT) PK, state TEXT CHECK IN ('added','removed'), updated_at` |
| `domain/assets` | `vision_workspace` | `User` | `sha256 TEXT PK REFERENCES assets ON DELETE CASCADE, added_at` |
| `domain/dictionary` | `studio_lint_rules` | `User` | `id INTEGER PK CHECK (id = 1), payload_json TEXT（已剥离 version 字段）, updated_at` |
| `domain/workflows` | `studio_collections` | `User` | `id TEXT PK, title TEXT, active_scene_id TEXT, workflow_name TEXT, scene_count INTEGER, character_lora TEXT, revision TEXT, payload_json TEXT（已剥离 schemaVersion 字段）, created_at, updated_at` |
| `domain/workflows` | `studio_presets` | `User` | `id TEXT PK, name TEXT, kind TEXT, revision TEXT, payload_json TEXT（已剥离 schemaVersion 字段）, created_at, updated_at` |
| `domain/generation` | `runs` | `User` | `submission_id TEXT PK, instance_kind TEXT, instance_name TEXT, instance_url TEXT, workflow_id TEXT, state TEXT, title TEXT, positive TEXT, negative TEXT, params_json TEXT, created_at, updated_at` |
| `domain/generation` | `run_outputs` | `User` | `(run_id REFERENCES runs ON DELETE CASCADE, position INTEGER) PK, node_execution_id TEXT, image_type TEXT, filename TEXT, subfolder TEXT, stage TEXT, asset_sha256 TEXT REFERENCES assets ON DELETE SET NULL, instance_url TEXT` |
| `domain/generation` | `batches` | `User` | `id TEXT PK, kind TEXT CHECK IN ('single','collection'), collection_id TEXT, title TEXT, instance_kind TEXT, instance_name TEXT, instance_url TEXT, created_at, updated_at` |
| `domain/generation` | `batch_workflows` | `User` | `(batch_id REFERENCES batches ON DELETE CASCADE, name TEXT) PK, workflow_json TEXT` |
| `domain/generation` | `batch_items` | `User` | `id TEXT PK, batch_id REFERENCES batches ON DELETE CASCADE, position INTEGER, scene_id TEXT, title TEXT, workflow_name TEXT, request_json TEXT, seed INTEGER, status TEXT, error_code TEXT, archived INTEGER, attempts INTEGER, armed INTEGER` |
| `domain/models` | `remote_model_catalogs` | `Derived` | `(kind TEXT, target TEXT) PK, payload_json TEXT, updated_at` |
| `domain/compute` | `compute_sessions` | `Working` | `id TEXT PK, kind TEXT CHECK IN ('local','colab','external'), name TEXT, base_url TEXT, active INTEGER, gpu_tier TEXT, stage_profile TEXT, tunnel_port INTEGER, state_json TEXT, updated_at` |
| `domain/vision` | `asset_watermark_regions` | `User` | `sha256 TEXT PK REFERENCES assets ON DELETE CASCADE, rects_json TEXT, updated_at` |
| `domain/vision` | `media_nsfw_overrides` | `User` | `sha256 TEXT PK REFERENCES assets ON DELETE CASCADE, decision TEXT CHECK IN ('safe','explicit'), updated_at`（新增独立用户表：确保用户手动“始终显示/遮挡”在清空 `Derived` 缓存时绝不丢失！） |
| `domain/vision` | `asset_tags` | `Derived` | `(sha256 REFERENCES assets ON DELETE CASCADE, category TEXT, tag TEXT) PK, score REAL` |
| `domain/vision` | `asset_palettes` | `Derived` | `(sha256 REFERENCES assets ON DELETE CASCADE, is_subject INTEGER) PK, coverage REAL, average_hex TEXT, selected_average_hex TEXT, swatches_json TEXT, updated_at` |
| `domain/vision` | `asset_character_colors` | `Derived` | `sha256 TEXT PK REFERENCES assets ON DELETE CASCADE, colors_json TEXT, updated_at` |
| `domain/vision` | `asset_watermark_candidates` | `Derived` | `sha256 TEXT PK REFERENCES assets ON DELETE CASCADE, candidates_json TEXT, updated_at` |
| `domain/vision` | `media_nsfw_cache` | `Derived` | `sha256 TEXT PK REFERENCES assets ON DELETE CASCADE, level TEXT CHECK IN ('safe','questionable','explicit'), score REAL, source TEXT CHECK IN ('fast','pixai'), threshold_sig TEXT, updated_at`（注：`threshold_sig` 记录判定时的阈值摘要，用户调整 NSFW 阈值后缓存自动按需重算） |
| `domain/training` | `lora_projects` | `User` | `name TEXT PK, preset TEXT CHECK IN ('lora','locon'), base_model TEXT, prediction_type TEXT CHECK IN ('eps','vpred'), trigger_word TEXT, revision TEXT, config_json TEXT, calibration_override_json TEXT, remote_state_json TEXT, created_at, updated_at` |
| `domain/training` | `lora_project_items` | `User` | `(project_name REFERENCES lora_projects ON DELETE CASCADE, sha256 REFERENCES assets ON DELETE CASCADE) PK, group_folder TEXT, caption_override TEXT, excluded INTEGER, mask_rects_json TEXT, updated_at` |

> **关键设计修正点**：表总数精确定格为 **28 张高度正交表**（其中 `User` 19 张、`Working` 2 张、`Derived` 7 张）。特别注意新增的 `media_nsfw_overrides`（`User` 级）与 `media_nsfw_cache`（`Derived` 级）物理拆分：旧实现把用户手动 NSFW 覆盖与机器自动推理混在同一张 `media_nsfw_cache` 表中，导致一旦清理派生缓存或迁移时丢弃 `Derived` 表，用户的手动覆盖记录就会全部丢失；物理拆表后用户裁决永久无损，机器缓存随时可丢弃重算。

---

### 4.2 跨领域零互导消费方端口矩阵（`ports.go`）

每个领域包只允许导入 `internal/{contract,diag,store,config,work,catalog}` 与 `internal/auth.{Access,ImageLevel,WriteMode,Snapshotter}`。任何跨领域协作均由消费方包内 `ports.go` 定义最小接口，由 `internal/host/wire.go` 唯一注入：

| 消费方领域包 | `ports.go` 内定义的窄接口 | 实际满足该接口的生产者包（由 `host/wire.go` 装配） |
| --- | --- | --- |
| `dictionary` | 无（零外部领域依赖） | — |
| `models` | 无（仅读取 `manifest.toml` 与 `external.HTTP`） | — |
| `assets` | 无（仅依赖 `store.Blobs` 与 `golang.org/x/image`） | — |
| `workflows` | `TagDictionary`（`LookupBatch`, `LintPrompt`, `Spellcheck`）；`TargetProbe`（`ActiveObjectInfo(ctx)`） | `dictionary.Service`；`compute.Service` |
| `generation` | `WorkflowCompiler`（`CompileRun`）；`AssetArchiver`（`ImportReader`）；`ComputeRouter`（`ActiveTarget`） | `workflows.Service`；`assets.Service`；`compute.Service` |
| `vision` | `AssetReader`（`ResolveBlobPath`, `ListUnscannedShas`）；`VisionModelLocator`（`EnsureVisionModels`）；`CloudVisionRunner`（`RunCloudVisionBatch`） | `assets.Service`；`models.Service`；`compute.Service` |
| `compute` | `ProfileResolver`（`ResolveStageProfile`, `ListManifestModels`） | `models.Service` |
| `training` | `AssetVault`（`ResolveBlobPath`, `ImportPaths`, `GetAssetMeta`）；`DatasetVision`（`ReadEffectiveTags`, `ReadWatermarkRects`, `EnqueueBatchAnalyze`, `EnqueueBatchWatermark`）；`ModelCatalog`（`ListBaseModels`, `ResolveStageProfile`）；`RemoteExecutor`（`ActiveColabSession`, `ExecRemoteStage`, `UploadDatasetArchive`） | `assets.Service`；`vision.Service`；`models.Service`；`compute.Service` |

---

### 4.3 唯一能力目录全集（92 项标准操作 = 完整 CLI 命令树 = 完整前端 IPC 表）

操作命名严格等于 CLI 子命令空格拼接（唯一顶层快捷命令 `status`），参数与输出 100% 由 `tools/contractgen` 投影至 `operations.ts`：

#### A. 系统、诊断、配置、作业与授权（31 项）

| 操作名（CLI 路径） | 权限要求 | 风险 / 提案 | 核心行为契约 |
| --- | --- | --- | --- |
| `status` | `Public` | `Read` | 返回构建号、数据目录状态、活跃算力目标、运行中作业摘要、待审阅提案数与待批准作业数 |
| `system.fonts` *(Hidden)* | `OwnerOnly` | `Read` | 枚举本机已安装字体族供 `FontRoleControl` 选择 |
| `system.screenshot` *(Hidden)* | `OwnerOnly` | `Read` | 截取屏幕供参考图裁剪/取色模态框使用 |
| `diag.record` *(Hidden)* | `OwnerOnly` | `Write` | 前端错误边界与全局未捕获异常并入 `diagnostics.jsonl`（`source: "ui"`） |
| `diag.show` | `OwnerOnly` | `Read` | 按 `traceId` 跨轮转日志汇总完整因果事件链 |
| `config.schema` | `Metadata` | `Read` | 返回 `config/registry.toml` 全量强类型描述符 |
| `config.list` / `get` / `set` / `reset` | `Area(settings, r/w)` | `Read/Write` | 列出/读取/校验写入/重置配置项（`tuning` 项与系统路径仅 `OwnerOnly` 可写），返回 `effect` 与 `pendingRestart` |
| `auth.login.start` / `poll` *(Hidden)* | `Public` | `Write/Read` | CLI 设备授权发起确认码 `ABCD-EFGH` 并轮询结果（批准后令牌明文仅单次返回） |
| `auth.login.pending` / `approve` / `deny` | `OwnerOnly` | `Read/Write` | 宿主/桌面端查询待确认登录或权限提升请求，支持收窄权限后批准或拒绝 |
| `auth.whoami` | `Public` | `Read` | 返回当前调用主体身份、剩余有效期、资源范围、各区权限与图像级别 |
| `token.list` / `view` / `create` / `edit` / `regenerate` / `revoke` | `OwnerOnly` | `Read/Write` | 细粒度令牌全生命周期管理（必填有效期，支持一键吊销全部活跃令牌 `--all`） |
| `token.resource.add` / `remove` | `OwnerOnly` | `Write` | 幂等将 `collection` / `run` / `loraProject` / `asset` 加入或移出令牌选定资源集 |
| `proposal.list` / `view` / `diff` / `merge` / `close` / `revert` | `Area` / `OwnerOnly` | `Read/Write` | 令牌可查看自身提交的提案；仅所有者可执行 `merge`（乐观并发校验 + 存快照）、`close` 与 `revert` |
| `audit.list` | `OwnerOnly` | `Read` | 分页查询令牌操作审计流水（时间、令牌名、入口、操作、资源、允许/拒绝/脱敏裁决、追踪 ID） |
| `job.list` / `view` / `output` / `cancel` / `approve` / `reject` / `input` | 归属或 `OwnerOnly` | `Read/Write` | 查询持久作业与产品输出流、取消作业树、所有者批准/拒绝高危作业、提交 `waitingInput` 交互应答 |

#### B. 词典、工作流、素材与生成（30 项）

| 操作名（CLI 路径） | 权限要求 | 风险 / 提案 | 核心行为契约 |
| --- | --- | --- | --- |
| `dict.search` / `lookup` / `translate` | `Metadata` | `Read` | 16 万双语标签毫秒级前缀/子串/中文检索、批量精确查询与拼写纠错建议（按调用者 `ImageLevel` 自动脱敏敏感词条） |
| `dict.lint` | `Metadata` | `Read` | 对原始提示词或词条数组执行括号平衡、重复词、正反跨极性冲突、未知词及自定义互斥/矛盾规则检查 |
| `dict.rules.view` / `edit` | `Area(studio, r/w)` | `Read/Write` | 查看或更新全局提示词 Lint 规则文档 |
| `dict.whitelist.add` | `Area(studio, write)` | `Write` | 将自定义画师名/触发词加入本地词库白名单覆盖层 |
| `workflow.list` / `view` | `Metadata` | `Read` | 列出托管工作流；`view` 返回展开子图、应用声明式模式裁剪后的完整分组控件 Schema 与默认绑定 |
| `collection.list` / `view` / `create` / `edit` / `delete` / `export` / `import` | `Area(studio, r/w)` | `edit` 可提案 | 合集 CRUD 与严格无版本号 JSON Bundle 导入导出（未知字段精确报字段路径拒绝，更新强制校验 `revision`） |
| `scene.list` / `view` / `create` / `edit` / `delete` | `Area(studio, r/w)` | 写均归属合集可提案 | 合集内场景与文件夹管理，支持 `wardrobeMode` (`inherit`/`patch`/`replace`) 与 `suppressedTokenIds` |
| `scene.compile` / `scene.previewCompile` | `Area(studio, read)` | `Read` | **唯一编译引擎**：`compile` 编译已保存场景；`previewCompile` 接收前端未保存内存草稿，单次返回正负编译文本、分层词条溯源、有效工作流控件值与全量 Lint 诊断 |
| `preset.list` / `view` / `create` / `edit` / `delete` | `Area(studio, r/w)` | `create/edit` 可提案 | 跨合集共享的风格与质量基底预设 CRUD |
| `intelligence.expand` / `test` | `Area(studio, write)` / `OwnerOnly` | `Write` | 调用已配置 OpenAI 兼容端点将自然语言画面描述结构化拆解为规范 Danbooru 词条分段 |
| `asset.list` / `view` / `import` / `importPaths` / `download` / `tag` / `delete` / `gc` | `Area(assets, r/w)` | `tag` 可提案 | 内容寻址素材库：`importPaths` 直接流式导入本机文件/目录列表（零内存膨胀），`tag` 增删用户覆盖标签，`gc` 异步清理无引用孤儿文件 |
| `workspace.list` / `add` / `remove` | `Area(assets, r/w)` | `Read/Write` | 视觉分析工作区待检素材集合管理 |
| `run.submit` / `list` / `view` / `download` / `cancel` / `delete` | `Area(runs, r/w)` | `Write` | 提交单次推理运行（映射 `queued → sampling → decoding → archiving` 四阶段进度与节流预览帧，中途断线仍保留已归档产出） |
| `batch.submit` / `list` / `view` / `cancel` / `resume` | `Area(runs, r/w)` | 超阈值升为 `Protected` | 单工作流多随机种子或整本合集多场景队列批跑，支持断点恢复未完成项 |

#### C. 模型、算力、视觉安全与 LoRA 训练全生命周期（31 项）

| 操作名（CLI 路径） | 权限要求 | 风险 / 提案 | 核心行为契约 |
| --- | --- | --- | --- |
| `model.list` / `verify` / `install` / `warmup` | `Area(models, r/w)` | `install/warmup` 为 `Protected` | 统一模型库存与 SHA-256 校验、HTTP Range 断点安装、按四层优先级（`Required` / `StyleLora` / `CharacterLora` / `OptionalExtra`）去重预热至目标实例 |
| `compute.profile.list` / `view` / `set` | `Area(compute, r/w)` | `Read/Write` | 统一管理供算力预热与 LoRA 训练共用的模型预热 Profile（彻底终结算力与训练各管一套配置） |
| `compute.status` / `instances` / `select` / `preflight` / `sync` | `Area(compute, r/w)` | `Read/Write` | 汇总本机/外部/Colab 实例健康与 GPU 显存状态、切换活跃推理目标、运行驱动与依赖预检、同步内置无头节点与工作流 |
| `compute.start` / `stop` | `Area(compute, write)` | Colab 启动为 `Protected` | 启动或停止本机托管 ComfyUI 或云端 Colab 会话（含原生 `x/crypto/ssh` 隧道建立、429 残留槽位自动清理与断线退避重连） |
| `compute.colab.login` / `complete` / `logout` / `share` | `OwnerOnly` | `Write` | Google Colab 账号认证、Drive 挂载授权与共享链接同步 |
| `asset.analyze` / `colors` | `Area(assets, write)` | `Write` | 调度真实 `vision-worker`（PixAI + U²-Net + Oklab）与 `cv-worker`（GrabCut 角色主辅色提取），无 GPU 自动降级 CPU |
| `asset.watermark.view` / `detect` / `save` / `dismiss` | `Area(assets, r/w)` | `save` 可提案 | YOLO11 角落水印候选框检测、用户归一化遮罩框 `[0,1]` 编辑保存与忽略 |
| `asset.nsfw.check` / `set` / `scan` / `evaluate` | `Area(assets, r/w)` / `OwnerOnly` | `Read/Write` | **默认安全（Fail-Closed）判定链**：`set` 写 `media_nsfw_overrides`（`User` 表）；`evaluate` 在本地读取用户指定标注 CSV 输出当前阈值查准率/查全率辅助调参 |
| `lora.baseModels` / `list` / `view` / `create` / `edit` / `delete` | `Area(lora, r/w)` | `edit` 可提案 | LoRA / LoCon 工程管理（支持 `eps` 与 `vpred` 如 `NoobAI-XL V-Pred 1.0`、触发词、黑名单、保留词与网络秩参数） |
| `lora.item.list` / `add` / `remove` / `caption` / `batchTag` | `Area(lora, r/w)` | 写均可提案 | 数据集样本分组导入、排除开关、单张 caption 覆盖与全工程批量增删替换标签 |
| `lora.quickTags.view` / `edit` | `Area(lora, r/w)` | `edit` 可提案 | 工程专属快捷打标分组管理 |
| `lora.tag` / `watermarkScan` | `Area(lora, write)` | `Write` | 整套训练集一键批量自动打标（支持本地 ONNX 或云端 Colab 批跑）与批量角落水印扫描 |
| `lora.audit` | `Area(lora, read)` | `Read` | 数据集健康审计（短边分辨率、重复近似图 dHash、角色配额占比、有效标签数分布），只输出强类型 `AuditCode` + 参数 |
| `lora.calibrate` / `calibrate.override` | `Area(lora, r/w)` | `Read/Write` | 基于 CIE Lab 与夜景/日落词表的训练集明度色温分布校准建议及人工覆盖 |
| `lora.prepare` / `plan` | `Area(lora, write/read)` | `Write/Read` | `prepare` 导出带水印 RGBA Alpha 遮罩（自动启用 `masked_loss`）与清洗后 `.txt` 标注的数据集包；`plan` 按四档显存阶梯计算批次、梯度累积、步数与学习率 |
| `lora.colab.readiness` / `train` / `attach` / `deploy` | `Area(lora, r/w)` | `train` 为 `Protected` | `readiness` 探测远端 GPU/Drive/训练环境与运行中 `train.pid`；`train` 执行环境准备+断点上传+脱离式训练并流式回传进度；`attach` 在本地重启后无缝重连远端存活训练进程；`deploy` 将产出的 `.safetensors` 权重一键挂载进当前 Colab ComfyUI 立即验证出图 |

---

### 4.4 全量行为基线与已知缺陷修正矩阵（固化规格，无需额外台账脚手架）

本表已完整吸收 `v1.0.1`、`HEAD` 与用户反馈的全部修正项（`FIX`）与淘汰项（`DROP`），作为阶段一至阶段六验收测试的直接依据：

| 行为编号 | 所属领域 | 裁决 | 精确目标行为规格（验收测试直接断言此列） |
| --- | --- | --- | --- |
| `B-SYS-01` | 系统与启动 | **FIX** | **废除“后端异常退出”黑盒提示**：单进程嵌入宿主后不再存在子服务端崩溃；启动期遇到目录被锁（`DATA_DIR_LOCKED`）、不可写（`DATA_DIR_UNUSABLE`）、旧版数据库结构失配（`DATA_SCHEMA_MISMATCH`）或配置语法错误（`HOST_BOOT`）时，窗口正常打开并展示带具体原因与一键恢复按钮（切换已有窗口 / 选择目录 / 升级数据 / 复制诊断信息）的 `HostFailureScreen` |
| `B-SYS-02` | 接口收敛 | **DROP** | **彻底删除 HTTP 服务端、MCP 服务端、`--web` 浏览器模式、Cookie 会话、HMAC 媒体签名 URL 与 `@comfy-workbench/client`**：唯一自动化与 Agent 程序接口收敛为 `workbench` CLI（`workbench help --json` 提供完整机器可读能力清单） |
| `B-SYS-03` | 生命周期 | **KEEP/FIX** | 关闭桌面主窗口时若仍有 `queued / running / waitingInput` 作业，自动隐藏至系统托盘继续执行；从托盘点击退出且存在活跃作业时弹出二次确认；退出后 10 秒内所有 Python Worker 与托管 ComfyUI 进程组 100% 回收零残留 |
| `B-AUTH-01` | Agent 授权 | **FIX** | **根治重复分享与散落鉴权**：在合集、运行或 LoRA 工程点击“分享给 Agent”时，展示令牌列表并标注“已包含”（幂等集合 `agent_token_resources`）；全部可提案写操作与高危待批准作业集中在桌面端唯一“审阅中心（ReviewWindow）”合并、撤销或批准；全部领域名称与权限描述支持完整中英双语 |
| `B-CFG-01` | 配置与设置 | **FIX** | **消除全部硬编码魔法阈值并按 Apple HIG 重构设置页**：全仓 ~95 项阈值全部纳入 `config/registry.toml`；设置页按用户任务分为“外观 / 生成与算力 / 内容安全 / LoRA 训练 / Agent 与隐私”五栏，12 项碎片字体配置合并为“界面 / 等宽 / 标签”三个 `FontRoleControl`；各业务阈值同时在对应功能区（护盾弹出层、视觉检查器、水印面板、LoRA 审计与训练面板）就近可调 |
| `B-STU-01` | Studio 编排 | **KEEP/FIX** | 完整保留三层提示词继承（基底预设 → 合集共享层 → 场景分段）、服装覆盖模式（`inherit/patch/replace`）、继承词条局部屏蔽、16 万双语词库自动补全与拼写纠错、LLM 场景扩写、乐观并发保存冲突提示与合集 JSON 导入导出，且编译与 Lint 统一由 Go 核心单侧计算 |
| `B-STU-02` | 预览材质 | **FIX** | **修复生图预览退化为一圈流光的问题**：统一抽离 `HalftoneSurface` 光学半调材质层，严格绑定真实作业进度阶段——`queued` 渲染低密度静谧等待点阵，`sampling` 随 `step/total` 单调提升点阵密度与明度并叠合潜空间色彩采样，`decoding/archiving` 完成后平滑揭示成品图；系统开启“减弱动态效果”时全程渲染无动画静态进度帧 |
| `B-VIS-01` | 内容安全 | **FIX** | **默认遮挡（Fail-Closed）与实时可调 NSFW 管线**：尚未获得任何判定的图片一律为 `unknown` 并默认高斯/毛玻璃遮挡；导入后立即运行零模型依赖的 `FastScreen` 像素初筛；本地 PixAI 模型就绪后精扫自动覆盖初筛；`SafeImage` 遮罩明确标注判定来源（快速筛查 / 精扫 / 手动）与分数，支持“本次显示”与“始终显示这张”（持久化至 `User` 级 `media_nsfw_overrides`）；模型未安装时护盾顶部清晰提示并提供一键安装 |
| `B-VIS-02` | 视觉 Worker | **FIX** | **根治打包后自动打标与水印检测不可用**：便携包构建后由交付物门禁强制使用包内 `runtime/python/python.exe` 真实导入 `onnxruntime`、`cv2`、`PIL` 并对真实模型跑通 `vision.tag`、`vision.subject_mask`、`vision.detect_watermarks`；无可用 GPU 时自动回退 CPU 执行而非崩溃 |
| `B-MOD-01` | 模型与预热 | **FIX** | **统一算力与训练的模型配置并实现四层预热**：`manifest.toml` 为唯一模型与 Profile 来源；预热明确拆分为 `Required`（必需基底/核心组件）、`StyleLora`（画风 LoRA）、`CharacterLora`（角色 LoRA）与 `OptionalExtra`（可选扩展）四层，多处重复引用自动按最高优先级去重且只下载/软链一次 |
| `B-LORA-01` | LoRA 工坊 | **FIX** | **保障训练资产零丢失与断线可恢复**：工程配置、样本分组、caption 覆盖与归一化水印遮罩框 100% 以 SQLite `User` 表为唯一真相源（磁盘 `dataset/` 仅作构建导出物）；完整支持 `NoobAI-XL V-Pred 1.0` (`scale_v_pred_loss`) 与 `Illustrious eps`、LoRA 与 LoCon 预设、RGBA 水印遮罩 `masked_loss`；云端训练中途断线或本地重启后，作业保留已同步检查点并可通过 `lora.colab.attach` 重新附着远端 `train.pid` |

---

### 4.5 配置注册表分组与语法树白名单常量契约

1. **`config/registry.toml` 全量注册分组（共 96 项，零遗漏）**：
   - `appearance.*`（8 项 `preferences`，将原 14 项中的 12 项碎片字体设置收敛为 `uiFontRole`、`monoFontRole`、`tagFontRole` 复合对象或 6 项精简族+字号对，加 `locale`、`theme`、`palette`、`accent`、`showTagTranslations`）
   - `compute.*`（21 项：含 `target`、`visionTarget`、`defaultGpu`、`defaultStageProfile`、`defaultStageTiers`、`defaultStageDriveLoras`、`local.{host,port}` 偏好项，以及 `colab.{gpuRetryAttempts,gpuRetryDelay,assignTimeout,queryTimeout,minFreeVramMib,uploadPartBytes,execChunkBytes}`、`stager.*`、`tunnel.{startupTimeout,readyTimeout,max429Recoveries,stderrTail}`、`probeTimeout`、`cancelGrace` 调优项）
   - `vision.*`（21 项：含 `nsfw.{explicitThreshold,explicitCooccurMin,suggestiveCooccurMin,ratingExplicitMin,ratingQuestionableMin,keywordsFile}`、`nsfw.fast.{explicitScore,torsoRatioMin,suggestiveScore,skinRatioMin,sampleSide}`、`tagging.{rawThreshold,generalThreshold}`、`watermark.{confidenceMin,maxRegions}`、`colors.{maxColors,familyThreshold,jnd}`、`worker.{idleTimeout,cvTimeout,cancelGrace,shutdownGrace}`）
   - `lora.*`（20 项：含 `audit.{minShortSideWarn,recommendedShortSide,maxLongSide,dhashMaxDistance,charQuotaWarnPct,tagScoreStrong,tagScoreWeak,cleanedTagMin,cleanedTagMax,topTagLimit}`、`bucket.{area,minSide,maxSide,step}`、`train.{resolution,seed,textEncoderLr,vramTiers}`、`calibration.*` Lab 阈值与词表路径、`quickTags.*`、`progress.{headLines,tailLines}`、`cloud.{driveRoot,loraRoot}`）
   - `generation.*` & `studio.*` & `intelligence.*`（12 项：`runWaitTimeout`、`historyPollInterval`、`historyPollTimeout`、`previewMetadataEvery`、`batchProtectedThreshold`、`studio.referenceGallery.limit`、`studio.preview.*`、`intelligence.{enabled,baseUrl,model,timeout,temperature}`）
   - `dict.*`、`store.*`、`work.*`、`diag.*`、`external.*`、`assets.*`、`auth.*`、`cli.*`、`ui.*`（14 项基础设施容量、并发槽位、轮转上限、缓存大小与设备登录 TTL）
2. **`tools/archgate/allow.toml` 唯一允许保留在源码中的命名科学/协议常量**：
   - CIE Lab 色彩空间标准常数（`LabEpsilon = 216.0 / 24389.0`、`LabKappa = 24389.0 / 27.0`、`LabDelta = 6.0 / 29.0`、D65 白点 `Xn, Yn, Zn`）、ITU-R BT.601/709 相对亮度系数、Oklab 矩阵系数。
   - 外部固定协议常数：LiteGraph 节点模式（`ModeActive = 0`、`ModeMuted = 2`、`ModeBypassed = 4`）、JSON-RPC 2.0 标准错误码（`-32700` 至 `-32600`）、CLI 退出码（`0, 1, 2, 4, 8`）、标准字节换算基数（`1024`）、本地管道帧硬上限（`8 << 20`）。
   - 模型固有张量规格（PixAI `input_side = 1008`、`num_classes = 30877`；U²-Net `input_side = 320`；YOLO11 `full_side = 960`、`crop_side = 640`）全部写入 `manifest.toml` 的 `[vision_models.*]` 对应条目，由 Go 读取后随 RPC 请求传给 Python Worker。


---

## 五、六阶段零脚手架实施蓝图（Superpowers Execution Plan）

> **执行纪律（融合 Superpowers 与 AntiRLHF）**：
> 1. **阶段依赖顺序**：`阶段 1（清场与 Go 地基）→ 阶段 2（核心创作四领域）‖ 阶段 3（执行与算力四领域 + Worker 参数化）→ 阶段 4（Wails v3 壳与前端基座）→ 阶段 5（前端五业务领域一步到位单拓扑与 CDP 冒烟）→ 阶段 6（一次性数据迁移、脚手架物理擦除与终态交付）`。其中阶段 2 与阶段 3 因领域包零互导，可串行亦可由双子代理在独立工作树完全并行推进。
> 2. **验证驱动而非仪式驱动**：删除“先写 `function not defined` 空跑一次”的机械红绿微步骤；每个任务必须先落定公开接口签名与表结构，配套编写**捕获具体真实故障的表驱动不变量测试或公开边界端到端测试**（每条测试命名其捕获的生产破坏点，期望值由手工字面量独立推导，严禁复用被测辅助函数），并在任务收尾一次跑通该范围门禁后提交。
> 3. **过程脚手架不入主干终态**：`.cache/` 全程被 `.gitignore` 忽略；一次性迁移代码仅在阶段 6 生命周期内存活，交付提交前彻底删除。

```mermaid
flowchart LR
  P1["阶段 1: 基线提取、清场与 Go 地基"] --> P2["阶段 2: 创作与资产四领域"]
  P1 --> P3["阶段 3: 执行与算力四领域 + Worker"]
  P2 --> P4["阶段 4: Wails v3 壳与前端基座"]
  P3 --> P4
  P4 --> P5["阶段 5: 前端业务单拓扑与桌面冒烟"]
  P5 --> P6["阶段 6: 59def9b 迁移、脚手架擦除与交付"]
```

---

### 阶段 1：基线夹具提取、旧控制面清场与 Go 核心地基

**阶段目标**：在删除旧代码前于本地 `.cache/` 冻结 `59def9b` 真实合成数据夹具，随即一次性清空全部 Rust、HTTP/MCP 与前端冗余客户端包，建成完整通过 AST 架构门禁与真实进程端到端验证的 Go 核心微内核与 CLI 引擎。

**阶段故障焦点（Review Focus）**：
1. 同一数据目录并发启动第二个 `workbench host`：第二个进程立即以 `DATA_DIR_LOCKED` 退出且绝不截断或覆盖已有日志与数据库锁。
2. `preferences.toml` 含拼写错误的未知键、类型不匹配或越界浮点数：启动立即失败，错误消息精确包含文件路径、键名与允许值域。
3. SQLite 现有数据库缺失一列或多出一张未登记表：`store.Open` 在建连校验阶段立即拒绝并返回 `DATA_SCHEMA_MISMATCH`，零静默建表。
4. CLI 在宿主未运行且桌面可执行文件尚未构建时调用：在超时前立即给出清晰英文提示 `error: host is not running` 与 `hint: run "workbench host" or open Comfy Workbench`，绝不无限挂起。
5. 设备授权登录请求过期或被所有者拒绝：`workbench auth login` 以退出码 `4` 结束，系统钥匙串中零残留凭据。

#### Task 1.1：提取 `59def9b` 合成基线夹具并一次性清空旧控制面

**Files:**
- Modify: `.gitignore`（确保 `.cache/` 被忽略）
- Generate (Local Uncommitted): `.cache/baseline-59def9b/studio_data/` 与 `.cache/baseline-59def9b/expected_counts.json`
- Move:
  - `crates/workflows/spec/{workflow_modes.json,node_specs.json}` → `internal/domain/workflows/spec/`（同步删除两个 `workflow_modes.json` 中的 `"schemaVersion": 1` 字段）
  - `crates/training/spec/{sdxl_locon_wai170.toml,sdxl_lora_wai170.toml}` → `internal/domain/training/spec/{sdxl_locon.toml,sdxl_lora.toml}`
  - `crates/training/spec/{lighting_tags.txt,tag_blacklist.txt}` → `data/training/{lighting_tags.txt,tag_blacklist.txt}`
  - `crates/platform/src/store/schema.sql` → `.cache/baseline-59def9b/baseline_schema.sql`（供阶段 6 一次性迁移器校验源库指纹使用）
  - `e2e/sim/fake_local_comfy.py` → `tests/sim/fake_local_comfy.py`
- Delete: `crates/`、`apps/server/`、`apps/cli/`、`apps/desktop/src-tauri/`、`Cargo.toml`、`Cargo.lock`、`rust-toolchain.toml`、`.cargo/`、`deny.toml`、`.config/nextest.toml`、`packages/client/`、`e2e/`、`config/settings.json`、`data/tags/dictionary.wbdict.zst`、`docs/superpowers/plans/2026-12-13-*.md`

**Interfaces:**
- Consumes: Git 提交 `59def9b`（通过临时 Git worktree 构建运行一次合成写库流程，覆盖全部 28 张旧表：2 个含 `schemaVersion: 2` 的合集、1 个预设、1 条含 `version: 1` 的 Lint 规则、2 次运行、1 个批次、1 个含 3 样本与遮罩框的 LoRA 工程、2 张带用户标签与水印的合成 PNG、1 个带 2 条 `agent_grants` 与 1 条 `pending` 提案的令牌、3 项非默认 `settings` 与 `compute.*` 运行时状态）。
- Produces: `.cache/baseline-59def9b/expected_counts.json`（记录每张旧表精确行数与样本摘要，供阶段 6 升级门禁核对）；干净的无 Rust 仓库工作树。

- [ ] **Step 1**: 在 `.cache/wt-59def9b` 检出 `59def9b` 构建并写入 `.cache/baseline-59def9b/`，校验 `studio.sqlite3` 含全部 28 张表且体积 `< 2 MiB`，随即移除临时 worktree。
- [ ] **Step 2**: 迁移 `workflow_modes.json`、`node_specs.json` 与 `fake_local_comfy.py`，剥离两个 `workflow_modes.json` 及 `custom_nodes/ComfyUI-Prompt-IDE/prompt_ide/{workflow_modes.py,color_profiles.py}` 中的版本号字段与检查。
- [ ] **Step 3**: 执行上述 `Delete` 列表物理删除全部 Rust 控制面、旧 TS 客户端与旧计划初稿，更新 `pnpm-workspace.yaml` 仅保留 `apps/desktop` 与 `packages/protocol`。
- [ ] **Step 4**: 验证 `git ls-files '*.rs' 'Cargo.*' 'packages/client/*'` 输出为空，且 `uv run --no-sync python scripts/verify_repo.py prompt-ide` 通过，提交清场基线。

#### Task 1.2：双轨行数预算门禁与真实视觉 Worker 冒烟工具

**Files:**
- Create: `scripts/loc.py`、`tools/loc-budget.toml`、`scripts/smoke_vision.py`
- Create Test: `tests/test_loc.py`

**Interfaces:**
- Produces:
  - `loc.count(root: Path, ref: str | None = None) -> LocReport`（区分 `prod` 与 `test`，精确排除锁文件、`data/`、`workflows/`、`packages/protocol/src/generated/`、`python/workbench_worker/schemas/` 与 `internal/config/generated.go`）。
  - `loc.check_budget(report: LocReport, budget_path: Path, enforce_final_ratio: bool) -> list[str]`：校验四大生产分区上限（`10,800 / 19,500 / 27,500 / 9,700`）与测试上限（`8,800`）；`--final` 模式下额外强制校验 `50000 <= report.prod <= 70000` 且 `0.10 <= report.test / report.prod <= 0.15`。
  - `smoke_vision.py [--python PATH] [--data-dir PATH]`：按 `manifest.toml` 的 `[vision_models.*]` 断点下载并校验 SHA-256，拉起真实 `workbench_worker.vision_worker` 对 768×768 合成测试图依次执行 `vision.tag`、`vision.subject_mask`、`vision.detect_watermarks`、`vision.unload`，验证输出分数域、蒙版尺寸与进程 0 退出码。

- [ ] **Step 1**: 实现 `scripts/loc.py`、`tools/loc-budget.toml` 与 `tests/test_loc.py`（覆盖生成物排除、区域超限报错、测试比例低于 10% 或高于 15% 在 `--final` 下报错三类边界）。
- [ ] **Step 2**: 实现 `scripts/smoke_vision.py`，支持传入显式阈值参数与自定义解释器路径（供阶段 5 便携包内置 Python 复用）。
- [ ] **Step 3**: 运行 `uv run --no-sync python -m unittest tests.test_loc -v` 与 `uv run --no-sync python scripts/loc.py --budget` 确认通过并提交。

#### Task 1.3：Go 模块初始化、静态检查与 AST 架构门禁（`tools/archgate`）

**Files:**
- Create: `go.mod`、`.golangci.yml`、`tools/archgate/{main.go,rules.go,allow.toml}`
- Create Test: `tests/kernel/archgate/archgate_test.go`

**Interfaces:**
- Produces: `go run ./tools/archgate [--root DIR]`，使用 `golang.org/x/tools/go/packages` 与 `go/ast` 一次性实现第二章 2.3 节定义的 `AG-01` 至 `AG-09` 全部九条编译级规则。

- [ ] **Step 1**: 初始化 `go.mod`（模块名 `comfy-workbench`，锁定最新稳定版 Go 工具链）与 `.golangci.yml`（启用 `errcheck`、`errorlint`、`exhaustive`、`forbidigo`、`gocritic`、`revive`、`unparam`、`nilerr`）。
- [ ] **Step 2**: 实现 `tools/archgate` 与 `allow.toml`，并在 `tests/kernel/archgate/archgate_test.go` 中构造内存/临时目录正反例表驱动测试：验证跨领域互导（`domain/a → domain/b`）、领域导入 `auth.Caller`、领域直接拿 `*store.WritePool`、领域写 `go fn()`、非许可包调 `net.Listen`、隧道包绑定 `0.0.0.0`、领域调 `slog.Error`、结构体含 `SchemaVersion` 字段、领域出现裸浮点 `0.32`、生产包内含 `*_test.go` 或 `*_ops.go` 十种违规均被精确检出且零误报。
- [ ] **Step 3**: 运行 `go test -race ./tests/kernel/archgate/...` 与 `go run ./tools/archgate` 全绿后提交。

#### Task 1.4：核心契约底座、单一因果诊断流与双池 SQLite 存储

**Files:**
- Create: `internal/contract/{build.go,errors.go,events.go,jobs.go,auth.go,config.go,union.go}`
- Create: `internal/diag/{trace.go,event.go,redact.go,stream.go,fault.go,query.go}`
- Create: `internal/store/{open.go,schema.go,fingerprint.go,blobs.go}`
- Create Test: `tests/kernel/diag/diag_test.go`、`tests/kernel/store/store_test.go`

**Interfaces:**
- Consumes: `modernc.org/sqlite`。
- Produces:
  - 第三章 3.1–3.3 节全部导出类型与函数：`contract.RegisterUnion`、`diag.WithTrace/TraceFrom/OpenStream/Wrap/Project`、`store.NewSchema/Open/NewBlobs/CommitBytes`。
  - `*store.DB` 仅含 `Read`、`Fingerprint`、`Close`；`*store.WritePool` 仅含 `BeginImmediate(ctx) (*sql.Tx, error)` 与 `Close`。

- [ ] **Step 1**: 实现 `internal/contract` 基础信封与联合登记表。
- [ ] **Step 2**: 实现 `internal/diag` 及其表驱动核测试（覆盖：`cw_ag_*` 与 `Bearer` 脱敏、跨 3 个轮转文件的 `TraceID` 聚合查询、未包装底层错误统一投影为隐藏内部路径的 `INTERNAL_ERROR` 且保留 `TraceID`）。
- [ ] **Step 3**: 实现 `internal/store` 读写双连接池、`:memory:` 归一化 DDL 指纹比对与原子分阶段 `Blobs`，编写核测试（覆盖：空库初始化、少一列或改索引触发 `ErrSchemaMismatch`、未登记表名被 `NewSchema` 拒绝、4 个并发读协程与持续写事务并行零 `SQLITE_BUSY`、重复导入相同字节内容寻址幂等）。
- [ ] **Step 4**: 运行 `go test -race ./tests/kernel/...` 与 `go run ./tools/archgate` 通过后提交。

#### Task 1.5：全量 96 项声明式配置注册表与强类型快照生成

**Files:**
- Create: `config/registry.toml`、`tools/configgen/main.go`、`internal/config/{handle.go,files.go,ops.go,generated.go}`
- Create Test: `tests/kernel/config/config_test.go`

**Interfaces:**
- Consumes: `github.com/pelletier/go-toml/v2`。
- Produces:
  - `config/registry.toml`（一次性完整录入第四章 4.5 节全部 96 项配置元数据，后续领域切片直接消费强类型字段，不再零散补改注册表）。
  - `config.Load(dataDir string) (*Handle, error)`、`Handle.BindCommitter(c Committer)`、`Handle.Prefs() *Preferences`、`Handle.Tuning() *Tuning`、`Handle.Set(ctx, access, key, val)`、`Handle.Reset(ctx, access, key)`、`Handle.PendingRestart() []string`。

- [ ] **Step 1**: 编写 `config/registry.toml` 全量 96 项声明与 `tools/configgen`，生成嵌套 `Preferences`、`Tuning` 及 `Descriptors`。
- [ ] **Step 2**: 实现 `internal/config` 加载校验与最小差异写回（仅落盘非默认值；`preferences.toml` 与 `tuning.json` 严格拒绝未知键与越界值；`effect == "restart"` 仅落盘并标记待重启而不替换内存指针）。
- [ ] **Step 3**: 编写 `config_test.go` 验证缺省加载、未知键/类型错误带键路径拒绝、边界拦截、重启生效隔离与生成物完整性，通过后提交。

#### Task 1.6：外部接入机制与事务绑定工作引擎（`internal/external` + `internal/work`）

**Files:**
- Create: `internal/external/{httpx.go,proc_windows.go,proc_unix.go,worker.go,pipe_windows.go,pipe_unix.go,tunnel.go,keyring.go,dirs.go}`
- Create: `internal/work/{schema.go,change.go,bus.go,jobs.go,slots.go,prompts.go,ops.go}`
- Create Test: `tests/kernel/external/external_test.go`、`tests/kernel/work/work_test.go`

**Interfaces:**
- Consumes: `internal/{diag,store,config,contract}`、`github.com/Microsoft/go-winio`、`github.com/zalando/go-keyring`、`golang.org/x/sys`。
- Produces:
  - `external.NewHTTP`、`external.StartProc`、`external.StartWorker`（完整支持 `$/progress`、`$/output`、`$/log`、`$/prompt_request` ↔ `$/prompt_reply`、`$/cancel`）、`external.ListenPipe/DialPipe`、`external.NewLoopbackForwarder/NewStdioConn`、`external.Keyring`、`external.ResolveDataDir`。
  - `work.New(wp *store.WritePool, stream *diag.Stream, limits Limits) *Work`、`Work.Change`、`Work.CommitFile`、`Work.Subscribe`、`Work.RegisterJob`、`Work.Enqueue`、`Work.Approve/Reject/Cancel/SubmitInput`、`Work.ReconcileOnBoot`、`Work.HasActiveJobs`、`Work.Shutdown`。

- [ ] **Step 1**: 实现 `internal/external` 全部子模块，用小型内联 Python 测试脚本验证：`$/log` 进诊断流而 `$/output` 进作业输出、`$/prompt_request` 阻塞等待应答、`ctx` 取消发送 `$/cancel` 并在超时后彻底杀死子进程树、跨主机 HTTP 重定向自动剥离 `Authorization` 头。
- [ ] **Step 2**: 实现 `internal/work`，编写核测试（覆盖：写事务回滚零事件泄出、提交后事件严格保序、`DomainLocalGPU` 槽位严格串行、`waitingInput` 交互唤醒、启动时残留 `running`/`waitingInput` 归并为 `interrupted`、`Shutdown` 后 `goleak.VerifyNone` 零泄漏）。
- [ ] **Step 3**: 运行 `go test -race ./tests/kernel/...` 与 `go run ./tools/archgate` 通过后提交。

#### Task 1.7：细粒度授权、能力目录、契约生成器、宿主与 CLI 端到端闭环

**Files:**
- Create: `internal/auth/{schema.go,tokens.go,decide.go,audit.go,login.go,proposals.go,ops.go}`
- Create: `internal/catalog/{descriptor.go,catalog.go,dispatch.go,subscribe.go,media.go}`
- Create: `tools/contractgen/main.go`
- Create: `internal/host/{host.go,boot.go,serve.go,wire.go,status.go}`
- Create: `internal/cli/{root.go,synthesize.go,output.go,exit.go,connect.go,authcmd.go,hostcmd.go}`、`cmd/workbench/main.go`
- Modify: `packages/protocol/package.json`、`scripts/verify_repo.py`（切换为 `go`、`contracts`、`loc`、`scripts`、`prompt-ide`、`smoke` 范围）
- Create Test: `tests/kernel/auth/auth_test.go`、`tests/kernel/catalog/catalog_test.go`、`tests/kernel/cli/cli_test.go`、`tests/e2e/{harness_test.go,foundation_test.go}`

**Interfaces:**
- Consumes: `github.com/spf13/cobra`、`github.com/cli/go-gh/v2`。
- Produces:
  - 完整的系统级、配置级、诊断级、作业级与授权级 31 项操作（第四章 4.3.A 节）；`packages/protocol/src/generated/{contracts.ts,operations.ts}` 首批生成物；可独立运行的 `workbench` 与 `workbench host`。

- [ ] **Step 1**: 实现 `internal/auth` 与表驱动授权矩阵测试（覆盖 Owner / 过期令牌 / `metadataOnly` / `selected` 内外 / `all` 跨 `Public | Metadata | Area(r/w) | OwnerOnly` 全组合、单次明文返回设备登录、权限收窄、重复分享资源幂等、提案 `Merge` 版本冲突与 `Revert` 快照还原）。
- [ ] **Step 2**: 实现 `internal/catalog` 与 `tools/contractgen`，生成 `packages/protocol/src/generated/` 并通过 `pnpm --filter @comfy-workbench/protocol run typecheck`。
- [ ] **Step 3**: 实现 `internal/host`（8 步启动与帧协议服务端）及 `internal/cli` + `cmd/workbench`（描述符合成命令树、`go-gh` 表格/TSV/`--json`/`--jq`/`--template`、退出码映射、设备码登录与前台 `workbench host`）。
- [ ] **Step 4**: 编写 `tests/e2e/foundation_test.go` 驱动真实 `workbench` 二进制连接真实 `workbench host` 子进程，验证：免登录 `status`、终端设备码批准登录、`config set/get` 落盘与越界拦截、无权限返回退出码 `4` 与可执行 `hint`、`diag show <traceId>` 查回失败根因、重复启动第二个宿主立即报 `DATA_DIR_LOCKED`、宿主退出时 `job watch` 以退出码 `1` 干净结束。
- [ ] **Step 5**: 更新 `scripts/verify_repo.py` 接入 `go`、`contracts`、`loc`，运行 `uv run --no-sync python scripts/verify_repo.py` 全绿（耗时 `< 20s`）并提交。

---

### 阶段 2：创作与资产核心领域切片（`dictionary`、`models`、`assets`、`workflows`）

**阶段目标**：在不产生任何领域间直接包导入的前提下，交付双语词库、统一模型与四层预热、内容寻址素材库及工作流/合集/三层提示词单一编译引擎四个核心领域，全部经真实 `workbench` CLI 端到端验收。

**阶段故障焦点（Review Focus）**：
1. 自定义词条覆盖 CSV 某一行列数残缺或编码非法：宿主启动不崩溃，有效词条正常可查，`dict.search` / 诊断事件精确指出损坏文件名与行号。
2. 同一模型在 `manifest.toml` 中既被归入 `core` 组又被用户列入 `OptionalExtra`：`ResolveProfile` 按最高优先级 `Required` 归类且下载/预热列表严格只出现一次；断点续传遇到远端文件与声明 `sha256` 不符时立即删除 `.part` 报错，绝不把损坏权重标记为就绪。
3. 数据库存在素材记录但磁盘 `assets/blobs/` 下对应文件被外部误删：`asset.list` 正常返回并置位 `blobMissing: true`，`ReadMedia` 与 `asset.download` 返回 `NOT_FOUND` 而非崩溃。
4. 两个客户端基于同一 `revision` 并发编辑同一合集：后写入者收到 `CONFLICT` 且不覆盖前写入者变更；导入含 `"schemaVersion": 2` 或任何未知字段的 JSON 合集包时，`collection.import` 直接拒绝并指出精确 JSON 字段路径。

#### Task 2.1：双语词典与提示词规则 Lint 领域（`internal/domain/dictionary`）

**Files:**
- Create: `internal/domain/dictionary/{module.go,schema.go,loader.go,search.go,spell.go,lint.go,overlay.go,ops.go}`
- Create Test: `tests/kernel/domain/dictionary/dictionary_test.go`、`tests/e2e/dictionary_test.go`

**Interfaces:**
- Consumes: `data/tags/{danbooru.csv,Tags-zh-full-pack.csv,keyword-lock.json,amenorira/*}`、`internal/{contract,store,config,work,catalog,auth}`。
- Produces:
  - `dictionary.New(db *store.DB, w *work.Work, cfg *config.Handle, dataRoot string) (*Service, error)`（启动流式解析 3.7 MB 源 CSV 构建前缀桶、中文倒排与拼写桶，实测 `< 60 ms`）。
  - 导出满足 `workflows.TagDictionary` 的方法：`LookupBatch`、`LintPrompt`、`Spellcheck`。
  - 注册能力：`dict.search`、`dict.lookup`、`dict.translate`、`dict.lint`、`dict.rules.view`、`dict.rules.edit`、`dict.whitelist.add`。

- [ ] **Step 1**: 实现无快照 CSV 高速扫描器、前缀/中文/别名打分排序、Damerau-Levenshtein 拼写纠错、基于 `ImageLevel` 的敏感词条裁剪、括号平衡/重复词/正反冲突/互斥矛盾规则检查器及 `studio_lint_rules` 存储。
- [ ] **Step 2**: 编写不变量核测试（英文前缀与中文子串排序、权重剥离 `(tag:1.2)` 归一化、互斥与矛盾规则命中、自定义 CSV 坏行定位、`metadataOnly` 令牌敏感词脱敏）与 CLI `dictionary_test.go` 端到端测试，全绿提交。

#### Task 2.2：统一模型清单与四层预热领域（`internal/domain/models`）

**Files:**
- Modify: `manifest.toml`（在 `[vision_models.*]` 补齐模型固有张量参数 `input_side`、`num_classes`、`full_side`、`crop_side`）
- Create: `internal/domain/models/{module.go,schema.go,manifest.go,inventory.go,download.go,profiles.go,ops.go}`
- Create Test: `tests/kernel/domain/models/models_test.go`、`tests/e2e/models_test.go`

**Interfaces:**
- Consumes: `manifest.toml`、`external.NewHTTP(PolicyExternal)`、`work.DomainNetwork`。
- Produces:
  - 四层预热枚举 `StageTier`（`Required > StyleLora > CharacterLora > OptionalExtra`）及去重解析器 `ResolveStageProfile(profile string, includeTiers []StageTier, extraIDs []string) ([]contract.ModelSpec, error)`。
  - 持久作业 `models.install`（支持 HTTP `Range: bytes=<offset>-` 断点续传、流式进度回调与提交前完整 SHA-256 核验）。
  - 注册能力：`model.list`、`model.verify`、`model.install`、`model.warmup`、`compute.profile.list`、`compute.profile.view`、`compute.profile.set`。

- [ ] **Step 1**: 更新 `manifest.toml` 视觉模型固有参数并实现清单解析、本地库存快速大小+按需全量 SHA-256 校验、断点续传作业与四层 Profile 去重解析器。
- [ ] **Step 2**: 编写分层去重不变量测试与本地测试 HTTP Range 服务端驱动的 `models_test.go`（验证半截 `.part` 文件断点续传成功、篡改 1 字节触发 SHA-256 拒绝并清理临时文件、非所有者令牌调用 `model.install` 自动进入 `awaitingApproval`），全绿提交。

#### Task 2.3：内容寻址素材、缩略图与媒体授权领域（`internal/domain/assets`）

**Files:**
- Create: `internal/domain/assets/{module.go,schema.go,assets.go,pngmeta.go,thumbs.go,tags.go,workspace.go,media.go,gc.go,snapshot.go,ops.go}`
- Create Test: `tests/kernel/domain/assets/assets_test.go`、`tests/e2e/assets_test.go`

**Interfaces:**
- Consumes: `golang.org/x/image/draw`、`store.Blobs`。
- Produces:
  - `ImportReader`（供 `generation` 归档产出）与 `ImportPaths`（原生本地文件/目录递归流式导入，供桌面文件选择器与 LoRA 样本库直通调用）。
  - `Catalog.ReadMedia` 三个变体读取器：`blob`、`thumb`（首次访问按 `assets.thumbnailDim` 双三次缩放缓存在 `<dataDir>/assets/thumbs/<sha>.jpg`）、`mask`（读取 `<dataDir>/assets/masks/<sha>.png`），并在字节打开前强制核验 `Access.Images()` 与 NSFW 判定级别。
  - `asset.tag` 提案快照器与 `assets.gc` 孤儿清理作业。
  - 注册能力：`asset.list`、`asset.view`、`asset.import`、`asset.importPaths`、`asset.download`、`asset.tag`、`asset.delete`、`asset.gc`、`workspace.list`、`workspace.add`、`workspace.remove`。

- [ ] **Step 1**: 实现 PNG `tEXt`/`iTXt` ComfyUI `prompt`/`workflow` 块解析与脱敏、流式导入、缩略图缓存、用户标签提案快照器、媒体权限门禁与孤儿 GC。
- [ ] **Step 2**: 编写核测试与 `assets_test.go` 端到端测试（验证目录批量路径直通导入、物理删除单个 blob 后列表标记 `blobMissing` 且下载报 `NOT_FOUND`、`metadataOnly` 令牌读取图像字节被拒、令牌打标生成可撤销提案），全绿提交。

#### Task 2.4：ComfyUI/LLM 适配器与工作流及三层提示词单一编译引擎（`internal/domain/workflows`）

**Files:**
- Create: `internal/adapter/comfyui/{client.go,ws.go,types.go}`、`internal/adapter/llm/client.go`
- Create: `internal/domain/workflows/{module.go,ports.go,schema.go,catalog.go,graph.go,modes.go,controls.go,sanitize.go,documents.go,compile.go,preview.go,expand.go,snapshot.go,ops.go}`
- Modify: `tests/test_workflow_modes_parity.py`（指向 `internal/domain/workflows/spec/workflow_modes.json`）
- Create Test: `tests/kernel/adapter/comfyui_test.go`、`tests/kernel/domain/workflows/{modes_golden_test.go,compile_test.go}`、`tests/e2e/workflows_test.go`

**Interfaces:**
- Consumes: `github.com/coder/websocket`、`workflows/{CunnyLite-EX-V1,NoobAI-VPred-V1}.json`、`internal/domain/workflows/spec/{workflow_modes,node_specs}.json`、端口 `TagDictionary` 与 `TargetProbe`。
- Produces:
  - `comfyui.Client`（`ObjectInfo`、`Submit`、`History`、`Interrupt`、`Watch` WebSocket 帧流含二进制潜空间预览 PNG 解包）与 `llm.Client`（从钥匙串取 API Key，结构化 JSON Schema 约束输出场景分段词条）。
  - 单一提示词编译与实时预览引擎：`CompileScene` 与 `PreviewCompile`（一次计算 `Preset → CollectionShared → Scene` 三层继承、`wardrobeMode` 覆盖、`suppressedTokenIds` 屏蔽、`BREAK`/`AND` 权重去重拼接、基于 `Access.Images()` 的敏感词 `•••` 遮罩、有效工作流控件溯源 `default|collection|scene` 及全量 `TagDictionary.LintPrompt` 诊断）。
  - 注册能力：`workflow.list`、`workflow.view`、`collection.{list,view,create,edit,delete,export,import}`、`scene.{list,view,create,edit,delete,compile,previewCompile}`、`preset.{list,view,create,edit,delete}`、`intelligence.{expand,test}`。

- [ ] **Step 1**: 实现 `adapter/comfyui` 与 `adapter/llm`，用 `tests/sim/fake_local_comfy.py` 验证提交、进度帧、预览帧节流与断线分类错误。
- [ ] **Step 2**: 实现 LiteGraph 图规范化、子图扁平化、声明式模式求值裁剪、控件结构提取与工作流净化器，跑通 `modes_golden_test.go`（与 Python 无头节点共用 `tests/fixtures/workflow_modes_golden.json` 黄金集）及 `test_workflow_modes_parity.py`。
- [ ] **Step 3**: 实现三层提示词编译、`scene.previewCompile`、乐观并发合集/预设存储、可撤销提案快照器与严格无版本号 Bundle 导入导出。
- [ ] **Step 4**: 运行 `workflows_test.go` 端到端测试（验证并发编辑 `revision` 冲突返回 `CONFLICT`、导入带未知字段或旧 `schemaVersion` 的 JSON 报错指明路径、令牌修改场景自动转为提案、合并后再撤销完整恢复原稿），运行 `verify_repo.py` 全绿提交。

---

### 阶段 3：执行、智能、算力与 LoRA 训练领域切片 + Python Worker 纯参数化

**阶段目标**：彻底剥离 Python Worker 中的硬编码阈值并将 Colab 编排收归 Python 单侧，完成生图运行、默认安全视觉分析、原生 SSH 隧道算力管理与完整 LoRA/LoCon 训练生命周期四个领域，八大领域包在 `internal/host/wire.go` 全量合龙且保持零横向包导入。

**阶段故障焦点（Review Focus）**：
1. ComfyUI 在多图生成批次中途崩溃或连接断开：当前运行标记为 `failed` 并投影 `UPSTREAM_ERROR`，断线前已产出的图像依然完整归档进素材库且关联到 `run_outputs`。
2. 全新环境尚未下载 1 GB 视觉模型：导入或生成的图片初始状态为 `unknown` 并**默认遮挡**；像素级 `FastScreen` 立即给出初筛结果；CLI 与状态输出明确提示 `MODEL_NOT_READY` 及可执行命令 `workbench model install --vision`。
3. 本机无独显或 DirectML 初始化失败：`vision-worker` 自动降级至 CPU `CPUExecutionProvider` 完成推理，本机托管 ComfyUI 启动预检则立即明确报告无可用 NVIDIA GPU 而非盲目拉起崩溃。
4. Colab SSH 远端槽位因上次网络闪断残留导致 HTTP `429 already-active`：隧道守护器自动调用 `colab.clear_ssh_sessions` 清理孤儿 `sshd` 后重试建连，无需人工介入。
5. LoRA 云端脱离式训练进行中本机休眠或宿主重启：重启后原本地作业归为 `interrupted` 但保留最新已同步检查点；执行 `workbench lora colab readiness <project>` 探测到远端存活 `train.pid`，执行 `workbench lora colab attach <project>` 无缝恢复实时进度与 `TerminalTray` 输出流。

#### Task 3.1：Python Worker 零默认阈值改造、四通道分流与 Colab 单侧收口

**Files:**
- Modify: `python/workbench_worker/{rpc.py,vision_worker.py,cv_worker.py,colab_worker.py}`、`python/workbench_worker/vision/{pixai,watermark,u2net,oklab}.py`、`python/workbench_worker/vision/character_colors/{algorithm,palette_core}.py`、`python/workbench_worker/colab/**`
- Modify: `tests/test_architecture_boundaries.py`、`python/tests/`

**Interfaces:**
- Produces:
  - `rpc.py` 严格区分四类通知：`send_progress` (`$/progress`)、`send_output` (`$/output`，面向用户的训练/部署终端行)、`send_log` (`$/log`，结构化内部诊断事件)、`request_prompt` (`$/prompt_request` ↔ `$/prompt_reply`)。
  - `vision.tag` 必填 `{imagePath, modelPath, configPath, inputSide, numClasses, rawThreshold, generalThreshold}`；`vision.detect_watermarks` 必填 `{imagePath, modelPath, fullSide, cropSide, confidenceMin, maxRegions}`；`cv.extract_character_colors` 必填 `{imagePath, maskPath, maxColors, familyThreshold, jnd}`——缺失任一阈值立即返回 JSON-RPC `-32602 Invalid params`。
  - `colab_worker.py` 统一接管远端环境脚本注入与 `workbench_tuning.json` 写入，Go 侧不再拼接任何 Python 脚本源码或 `# __INJECT_CFG__` 字符串替换。

- [ ] **Step 1**: 改造 `rpc.py` 与三个 Worker 入口，删除 Python 模块内所有与 `config/registry.toml` 重复的默认阈值常量，将 Colab 远端脚本参数改为从 Worker 写入的 `workbench_tuning.json` 读取。
- [ ] **Step 2**: 在 `tests/test_architecture_boundaries.py` 中启用 `PY-01` Python AST 扫描门禁（拦截 `sqlite3`、越界 `colab_cli` 导入及任何已注册阈值名的默认参数字面量），补齐 `python/tests/test_worker_contracts.py` 验证缺参报 `-32602` 与四通道通知格式，跑通 `verify_repo.py py-worker scripts` 提交。

#### Task 3.2：生图运行与批次协调领域（`internal/domain/generation`）

**Files:**
- Create: `internal/domain/generation/{module.go,ports.go,schema.go,runs.go,batches.go,runner.go,progress.go,ops.go}`
- Create Test: `tests/kernel/domain/generation/generation_test.go`、`tests/e2e/generation_test.go`

**Interfaces:**
- Consumes: `adapter/comfyui`、端口 `WorkflowCompiler`、`AssetArchiver`、`ComputeRouter`。
- Produces:
  - 持久作业 `generation.run`（按目标实例自动路由至 `DomainLocalGPU` 或 `DomainRemoteSession`）与 `generation.batch`（`DomainLocalCPU` 协调器，总张数超过 `generation.batchProtectedThreshold` 且调用者为令牌时自动升为 `RiskProtected`）。
  - 精确四阶段进度事件：`contract.RunProgress{Phase: "queued" | "sampling" | "decoding" | "archiving", Step, Total int, PreviewSHA string}`。
  - 注册能力：`run.{submit,list,view,download,cancel,delete}`、`batch.{submit,list,view,cancel,resume}`（CLI `--wait` 通过订阅事件流阻塞直至作业终态并映射退出码）。

- [ ] **Step 1**: 实现单次运行、潜空间预览帧按 `generation.previewMetadataEvery` 节流写入与最终图像在单一 `work.Change` 内关联 `assets` + `run_outputs`，实现单工作流与整本合集批次排队、取消中断转发及 `batch.resume` 断点续跑。
- [ ] **Step 2**: 编写 `generation_test.go` 驱动真实 CLI 与 `fake_local_comfy.py` 验证：提交等待完成并自动入库素材、运行中 `run cancel` 立即向 ComfyUI 发送 `/interrupt`、模拟中途断开 WebSocket 时已生成的首张产出保留且状态准确标为 `failed`、令牌提交超阈值大批次进入 `awaitingApproval`（`--wait` 退出码 `8`），全绿提交。

#### Task 3.3：默认安全视觉分析与阈值校准领域（`internal/domain/vision`）

**Files:**
- Create: `internal/adapter/visionworker/{pool.go,types.go}`、`data/vision/nsfw_keywords.txt`
- Create: `internal/domain/vision/{module.go,ports.go,schema.go,fastscreen.go,verdict.go,evaluate.go,analyze.go,scan.go,watermark.go,colors.go,snapshot.go,ops.go}`
- Modify: `scripts/smoke_vision.py`（从 `config/registry.toml` 与 `manifest.toml` 读取参数传入 Worker）
- Create Test: `tests/kernel/domain/vision/verdict_test.go`、`tests/e2e/{vision_test.go,vision_smoke_test.go}`

**Interfaces:**
- Consumes: `data/vision/nsfw_keywords.txt`、端口 `AssetReader`、`VisionModelLocator`、`CloudVisionRunner`。
- Produces:
  - 常驻空闲自动回收的 `vision-worker` 池与单飞硬超时的 `cv-worker` 适配器。
  - Fail-Closed 判定合成器 `ResolveSafety(override *Override, cached *CachedVerdict, curThresholdSig string) SafetyView`：优先级 `ManualOverride (User表) > ValidPixAIScan > ValidFastScreen > Unknown (默认遮挡)`；一旦用户修改 `vision.nsfw.*` 配置导致 `curThresholdSig` 变化，旧缓存自动降级触发重算而手动覆盖永久保留。
  - 本地离线阈值评估器 `asset.nsfw.evaluate`（仅读取用户显式传入的标注 CSV 所列样本计算查准率、查全率与混淆统计，严禁扫描未列举的用户私有目录）。
  - 注册能力：`asset.{analyze,colors}`、`asset.watermark.{view,detect,save,dismiss}`、`asset.nsfw.{check,set,scan,evaluate}`。

- [ ] **Step 1**: 实现 `adapter/visionworker`、可编辑关键词词表加载、纯函数 `FastScreen` 与 `Judge`、Fail-Closed 合成器、水印区域提案快照器与标注 CSV 评估器。
- [ ] **Step 2**: 编写 `verdict_test.go` 表驱动不变量测试（无记录返回 `Unknown` 遮挡、调高阈值立即使临界样本重算降级、手动覆盖不受阈值变更与缓存清理影响、无 GPU 回退 CPU）与 `vision_test.go` + 真实模型驱动的 `vision_smoke_test.go`（`-tags=smoke`），运行 `verify_repo.py smoke` 全绿提交。

#### Task 3.4：本机/外部算力与原生 SSH 隧道 Colab 会话领域（`internal/domain/compute`）

**Files:**
- Create: `internal/adapter/colab/{client.go,proxy.go,types.go}`
- Create: `internal/domain/compute/{module.go,ports.go,schema.go,local.go,external.go,colab.go,tunnel.go,preflight.go,sync.go,ops.go}`
- Create: `tests/sim/sim_colab_worker.py`
- Create Test: `tests/kernel/domain/compute/tunnel_test.go`、`tests/e2e/compute_test.go`

**Interfaces:**
- Consumes: `golang.org/x/crypto/ssh`、`external.{Keyring,NewLoopbackForwarder,NewStdioConn,StartProc}`、端口 `ProfileResolver`。
- Produces:
  - 原生 SSH 回环隧道守护器：在钥匙串生成并持久化 Ed25519 密钥对，仅在建连期间于 `<dataDir>/runtime/ssh/colab_ed25519` 以当前用户专属权限物化身份文件供 `colab ssh --proxy-mode` 握手，通过 `NewStdioConn` 承载 `x/crypto/ssh` 客户端并在 `127.0.0.1:<port>` 转发远端 ComfyUI；捕获 `429` 槽位占满时自动调 `colab.clear_ssh_sessions` 自愈，断线按配置指数退避重连。
  - 实现 `workflows.TargetProbe`、`generation.ComputeRouter`、`vision.CloudVisionRunner` 与 `training.RemoteExecutor` 四个跨领域生产方法。
  - 注册能力：`compute.{status,instances,select,preflight,sync,start,stop}`、`compute.colab.{login,complete,logout,share}`。

- [ ] **Step 1**: 实现 `adapter/colab`、原生 `x/crypto/ssh` 管道隧道、内置节点同步（严格遵守 `manifest.toml` 的 `exclude_globs` 排除 `color_profiles/*.json`）、本机 GPU/驱动预检及 `compute_sessions` 状态机。
- [ ] **Step 2**: 编写基于内存 SSH 服务端的 `tunnel_test.go`（验证管道转发、429 槽位恢复、断线重连与宿主关闭零协程残留）及 `compute_test.go`（用 `sim_colab_worker.py` 验证令牌启动 Colab 触发 `awaitingApproval`、交互式 Drive 挂载 `waitingInput` 应答闭环、实例切换与停止注销），全绿提交。

#### Task 3.5：LoRA / LoCon 训练全生命周期领域与后端总合龙（`internal/domain/training` + `host/wire.go`）

**Files:**
- Create: `data/training/{night_tags.txt,sunset_tags.txt}`
- Create: `internal/domain/training/{module.go,ports.go,schema.go,projects.go,items.go,quicktags.go,audit.go,calibration.go,prepare.go,plan.go,remote.go,snapshot.go,ops.go}`
- Modify: `internal/host/wire.go`（一次性装配全部 4 个适配器与 8 个孤岛领域包）、`tools/contractgen`（导出全部 92 项操作契约）
- Create Test: `tests/kernel/domain/training/{audit_test.go,calibration_test.go,plan_test.go}`、`tests/e2e/training_test.go`

**Interfaces:**
- Consumes: 端口 `AssetVault`、`DatasetVision`、`ModelCatalog`、`RemoteExecutor`。
- Produces:
  - 完整 LoRA/LoCon 能力集（第四章 4.3.C 节全部 19 项 `lora.*` 操作）：含纯码化 `AuditFinding{Code, Params}`（零硬编码中文文案）、CIE Lab 色彩校准与覆盖、带归一化水印框 RGBA Alpha 通道写出与自动开启 `masked_loss` 的 `prepare`、四档显存阶梯与 `NoobAI V-Pred` (`scale_v_pred_loss`) 参数规划器 `plan`、云端 `readiness / train / attach / deploy` 全阶段协调与可撤销工程快照器。

- [ ] **Step 1**: 实现工程与样本存储、快捷标签组、批量标签编辑、数据集审计、Lab 色彩校准、RGBA 遮罩数据集打包与四档显存训练规划器，编写对应纯函数表驱动核测试。
- [ ] **Step 2**: 实现云端训练编排（`readiness` 探针、环境初始化、断点归档上传、脱离式 `train.pid` 启动与进度头尾日志解析、断线保留检查点、`attach` 重新附着存活训练进程、`deploy` 部署产出的 `.safetensors` 至活跃 ComfyUI），并在 `internal/host/wire.go` 完成八大领域合龙与 `contractgen` 全量导出。
- [ ] **Step 3**: 运行 `training_test.go` 端到端测试（验证提案改 caption 与撤销、阈值变更驱动审计告警数变化、模拟 Colab 完整训练与中途断线后 `attach` 恢复、`deploy` 权重就绪），验证 `archgate`（8 领域包 0 互导）、`loc.py --budget`（Go 机制+领域总计 `<= 30,300` 行）与全套 CLI E2E `< 30s` 全绿提交。


---

### 阶段 4：Wails v3 单进程桌面壳与前端单一拓扑基座

**阶段目标**：构建进程内嵌入 `host.Host` 的 Wails v3 原生桌面可执行文件，一次性清点前端依赖并率先立起前端单一拓扑门禁（`FE-01`、`FE-02`），完成 `infra/`、`ui/`（含语义化光学材质层）、`app/`（含四类结构化启动失败界面与区域级错误边界）、`domains/settings/` 与 `domains/agent/`。

**阶段故障焦点（Review Focus）**：
1. 桌面程序未启动时用户在终端执行 `workbench status`：CLI 自动探测并带 `--background` 拉起同目录桌面程序，不弹出主窗口、系统托盘图标正常就绪，CLI 在超时内成功返回 JSON。
2. 终端已运行 `workbench host` 占用同一数据目录时双击打开桌面程序：窗口秒开并展示 `HostFailureScreen`（`DATA_DIR_LOCKED`：“另一个 Comfy Workbench 正在使用此数据目录”），绝不白屏或崩溃；桌面程序已运行时二次双击快捷方式则直接唤起已有主窗口。
3. 关闭主窗口时后台仍有生成或训练作业运行：窗口拦截关闭事件自动隐藏至托盘且作业继续推进；用户在托盘菜单点击“退出”时弹出确认提示，无活跃作业时点击关闭则按宿主逆序 10 秒内干净退出。
4. 操作系统开启“减弱动态效果（`prefers-reduced-motion: reduce`）”：`HalftoneSurface` 在 `wait`、`progress`、`reveal` 三种状态下全部渲染确定性静态帧，进度推进仅单调更新点阵密度与亮度，零定时器循环动画。
5. 合并 Agent 提案时用户已提前手动修改过同一合集或样本：`ReviewWindow` 捕获 `CONFLICT`，保持提案处于打开状态并即时刷新展示最新差异对比。

#### Task 4.1：Wails v3 原生桌面宿主（`cmd/desktop`）

**Files:**
- Create: `cmd/desktop/{main.go,bridge.go,assets.go,tray.go,lifecycle.go}`
- Create Test: `tests/kernel/desktop/assets_test.go`

**Interfaces:**
- Consumes: `github.com/wailsapp/wails/v3`、`internal/host`、`internal/catalog`。
- Produces:
  - 第三章 3.8.4 节定义的 Wails `Bridge` 服务（`Call`、`Subscribe`、`HostStatus`、`PickFiles`、`PickDirectory`）、`/media/{blob,thumb,mask}/{sha256}` 内部流式资源处理器、单实例控制、托盘驻留与窗口关闭钩子。

- [ ] **Step 1**: 实现 `cmd/desktop` 五个文件（业务零侵入，所有操作统一经 `Bridge.Call` 委派 `Catalog.Dispatch`），使用 `wails3 generate bindings` 生成强类型前端运行时桥接。
- [ ] **Step 2**: 编写 `assets_test.go` 测试媒体资源处理器（验证非法 SHA 返回 `404`、`blob/thumb` 返回不可变缓存头而 `mask` 返回 `no-cache`、未知静态路径回落到前端 `index.html`），确认 `go build ./cmd/desktop` 与 `archgate` 通过后提交。

#### Task 4.2：前端依赖升级、旧调用层一次性切除与单一拓扑门禁先行

**Files:**
- Modify: `apps/desktop/package.json`、`apps/desktop/vite.config.ts`、`.oxlintrc.json`、`apps/desktop/tests/architecture.test.ts`
- Delete: `apps/desktop/src/api/`、`apps/desktop/src/hooks/{useBackendRuntime.ts,useJobPoller.ts,useSignedAssetUrl.ts}`、`apps/desktop/src/studio/document/{compile.ts,conflicts.ts,inheritance.ts,lint.ts}`、`apps/desktop/src/lib/agentLabels.ts`

**Interfaces:**
- Produces:
  - 升级至最新稳定版的 React 19、TanStack Query v5、Radix UI、Tailwind CSS v4、`@wailsio/runtime`、`react-error-boundary`（彻底移除 `@tauri-apps/*` 与 `@comfy-workbench/client`）。
  - `architecture.test.ts` 完整实现 `FE-01` 与 `FE-02`（校验顶层目录白名单、跨领域仅允许导入 `@/domains/<name>` 出口、层间单向依赖、零循环依赖、零 `fetch(`、零 `setInterval` 轮询、样式视觉分层且禁止与组件同名），`.oxlintrc.json` 对 `src/domains/` 开启 `no-magic-numbers`。

- [ ] **Step 1**: 升级 `package.json` 依赖并重生成干净 `pnpm-lock.yaml`，物理删除上述旧 HTTP/SSE/Tauri 调用层与前端重复的提示词编译/Lint 文件（让 TypeScript 编译器完整暴露所有待迁移调用点，杜绝新旧两套调用并存）。
- [ ] **Step 2**: 写入终态 `architecture.test.ts` 与 `.oxlintrc.json` 规则并提交门禁基线。

#### Task 4.3：前端 `infra/`、语义材质层 `ui/`、分层基础样式与 `app/` 失败边界壳

**Files:**
- Create: `apps/desktop/src/infra/{ipc.ts,events.ts,media.ts,hostStatus.ts,storage.ts,trace.ts,platform.ts}`
- Create: `apps/desktop/src/ui/primitives/*`（收拢并精简原 `components/ui/*` 无状态控件 + `ToastProvider`）
- Create: `apps/desktop/src/ui/materials/{index.ts,GlassSurface.tsx,HalftoneSurface.tsx,halftoneMath.ts}`
- Create: `apps/desktop/src/app/{AppShell.tsx,HubShell.tsx,PageHeader.tsx,failures/HostFailureScreen.tsx,failures/DomainFailureCard.tsx}`
- Create: `apps/desktop/src/styles/{index.css,tokens/tokens.css,materials/glass.css,materials/halftone.css,primitives/controls.css,app/shell.css}`
- Create Test: `apps/desktop/tests/infra/ipc.test.ts`、`apps/desktop/tests/kernel/halftone.test.ts`、`apps/desktop/tests/app/failures.test.tsx`

**Interfaces:**
- Consumes: `@comfy-workbench/protocol` 生成物、`@wailsio/runtime`。
- Produces:
  - `call()`、`mediaUrl()`、`mountEventInvalidator()`、`useHostStatus()`、`recordGuiEvent()`（宿主就绪后自动通过 `diag.record` 刷入核心诊断流，未就绪时驻留容量 `ui.trace.ringSize` 的内存环供一键复制）。
  - `HalftoneSurface({ state, palette })` 与纯计算核 `halftoneFrameParams(state, reducedMotion)`（`wait | progress(0..1) | reveal` 三态语义与减弱动态静态帧）。
  - `HostFailureScreen`（针对 `DATA_DIR_LOCKED`、`DATA_DIR_UNUSABLE`、`DATA_SCHEMA_MISMATCH`、`HOST_BOOT` 四类错误码渲染明确人话原因与恢复按钮）与包裹每个领域的 `DomainFailureCard`（局部渲染异常不牵连顶栏导航与其他领域）。

- [ ] **Step 1**: 实现 `src/infra/` 全部模块与 `ipc.test.ts`（验证强类型调用、结构化 `WorkbenchError` 解包、`TaggedEvent.domains` 自动驱动 Query Key 失效、未捕获异常落入诊断环）。
- [ ] **Step 2**: 迁入并去重 `src/ui/primitives/`、实现 `src/ui/materials/` 及 `halftone.test.ts`（断言进度值单调增加时点阵密度与明度单调递增、`reducedMotion=true` 时帧参数对时间恒定不变）。
- [ ] **Step 3**: 实现 `src/styles/{tokens,materials,primitives,app}/` 与精简版 `src/app/AppShell.tsx`（仅负责空间路由、全局 Provider、`HostStatus` 门控与领域级 `ErrorBoundary`，彻底清除旧 `App.tsx` 的 15 个杂糅业务 `useState`）及 `failures.test.tsx`，验证通过后提交。

#### Task 4.4：注册表驱动设置领域与细粒度授权审阅领域（`domains/settings` + `domains/agent`）

**Files:**
- Create: `apps/desktop/src/domains/settings/{index.ts,useConfig.ts,ConfigField.tsx,FontRoleControl.tsx,SettingsWindow.tsx}`
- Create: `apps/desktop/src/domains/agent/{index.ts,TokensPane.tsx,TokenEditor.tsx,LoginRequestCard.tsx,ShareToTokenDialog.tsx,ReviewWindow.tsx}`
- Create: `apps/desktop/src/styles/domains/{settings/layout.css,agent/review.css}`
- Modify: `apps/desktop/src/i18n/`（按 `settings.<key>.{label,description}` 与 `agent.area.<area>.label` 命名约定自动映射，零手写映射表）
- Delete: 原 `components/{AppPreferencesDialog,FontCombobox,Agent*,ShareWithAgentDialog,LoraProposalsBanner}.tsx` 及对应镜像 CSS
- Create Test: `apps/desktop/tests/domains/settings/settings.test.tsx`、`apps/desktop/tests/domains/agent/agent.test.tsx`

**Interfaces:**
- Produces:
  - `domains/settings/index.ts` 仅导出 `useConfig`、`ConfigField`、`SettingsWindow`：支持五栏 Apple HIG 任务分类、跨标题与描述即时搜索、依赖未满足自动置灰提示、`restart` 生效提示与“在功能中查看”深链跳转；`FontRoleControl` 将界面、等宽、标签收拢为三组统一角色选择器。
  - `domains/agent/index.ts` 仅导出 `LoginRequestCard`、`ShareToTokenDialog`、`ReviewWindow`、`TokensPane`：完整实现 GitHub 风格令牌签发（单次明文展示）、设备码大字确认与权限收窄、幂等资源分享（已包含项置灰标明“已包含”）、提案差异合并/撤销与高危作业批准合一审阅中心。

- [ ] **Step 1**: 实现 `domains/settings` 与 `settings.test.tsx`（验证滑块严格取描述符 `min/max/step` 并写回 `config.set`、重启项提示、依赖联动禁用、搜索过滤与三角色字体切换）。
- [ ] **Step 2**: 实现 `domains/agent` 与 `agent.test.tsx`（验证令牌明文只展示一次、已包含资源的令牌禁止重复勾选、提案合并 `CONFLICT` 时保持打开并刷新最新 Diff），提交。

---

### 阶段 5：前端五大业务领域一步到位单拓扑重构、便携包构建与真实桌面冒烟

**阶段目标**：将 `studio`、`runs`、`vision`、`compute`、`lora` 五大业务领域一次性迁入 `src/domains/<name>/` 单一拓扑并接通 Wails `call()` 与事件失效总线，彻底清空全部旧平铺目录（`src/{components,views,hooks,lib,studio}`），打通 Windows 便携包交付物门禁与 WebView2 CDP 真实桌面端到端冒烟。

**阶段故障焦点（Review Focus）**：
1. Studio 快速连续编辑词条或切换服装覆盖模式：前端通过防抖 `AbortSignal` 调用 `scene.previewCompile`，过期响应被丢弃，编译结果与 CLI `workbench scene compile` 字节级完全一致。
2. 后台作业进入 `waitingInput`（如 Colab Google Drive 挂载请求输入授权码）：顶栏 `ActiveJobBanner` 与悬浮 `TerminalTray` 同步高亮展示提示文本与输入框，提交后作业立即切回 `running`。
3. 视觉模型未安装状态下浏览画廊与参考图：`SafeImage` 对所有 `unknown` 图像强制施加遮挡，护盾弹出层顶部显示“精扫模型尚未安装，当前启用快速像素筛查”并提供一键安装按钮；点击单张“始终显示这张”立即持久化至 `media_nsfw_overrides`。
4. LoRA 样本库通过“导入文件夹”选择含 120 张高分辨率原图的本地目录：经 Wails 原生 `PickDirectory` + `asset.importPaths` 流式入库，WebView2 内存无尖峰且不卡顿。
5. 窗口缩至最小支持宽度：设置窗口、审阅中心与工作区面板平滑切换为单栏滚动布局，零控件截断或水平溢出。

#### Task 5.1：Studio 创作领域一步到位重构（`domains/studio`）

**Files:**
- Create/Consolidate: `apps/desktop/src/domains/studio/{index.ts,StudioWorkspace.tsx,CollectionRail.tsx,CollectionBaseEditor.tsx,SceneWorkspace.tsx,PreviewStage.tsx,WorkflowInspector.tsx,TagDiscoveryPanel.tsx,ProposalBanner.tsx,draftHistory.ts,useStudioDraft.ts}` 及内部子模块、`apps/desktop/src/styles/domains/studio/{workspace.css,stage.css,tokens.css}`
- Delete: `apps/desktop/src/studio/`、`apps/desktop/src/components/{StudioEnvironmentPopover,StudioMediaGrid}.tsx`、`apps/desktop/src/hooks/{useKeywordSearch,useTagTranslations,useDebouncedKeepaliveSave}.ts`、`apps/desktop/src/lib/{dictionary,tagNormalize}.ts` 及 `styles/studio/*`
- Create Test: `apps/desktop/tests/domains/studio/studio.test.tsx`

**Interfaces:**
- Consumes: `call("collection.*" | "scene.*" | "preset.*" | "workflow.*" | "dict.*" | "intelligence.*" | "run.submit" | "batch.submit")`、`HalftoneSurface`、`GlassSurface`、`ConfigField`。
- Produces: `domains/studio/index.ts`（唯一导出 `StudioWorkspace`）。本地仅维护未保存草稿的不可变撤销/重做栈 `EditHistory`（纯结构编辑），编译文本、继承溯源、控件有效值与 Lint 诊断全部由 `scene.previewCompile` 提供；`PreviewStage` 直接将当前运行进度阶段映射为 `HalftoneSurface` 的 `wait / progress / reveal` 三态。

- [ ] **Step 1**: 按新目录一步到位重组 `domains/studio` 与 `styles/domains/studio/`，接入 `scene.previewCompile`、`HalftoneSurface` 与原生路径参考图选择，删除旧 `src/studio/` 全部文件。
- [ ] **Step 2**: 编写 `studio.test.tsx` 验证撤销/重做历史、防抖预览编译同步、乐观并发保存冲突恢复提示与进度阶段到 `HalftoneSurface` 的精确映射，通过后提交。

#### Task 5.2：运行历史、交互式作业横幅与悬浮终端领域（`domains/runs`）

**Files:**
- Create/Consolidate: `apps/desktop/src/domains/runs/{index.ts,RunHistoryView.tsx,RunOutputGallery.tsx,RunParamsCard.tsx,ActiveJobBanner.tsx,TerminalTray.tsx,ImageViewer.tsx,jobOutputRing.ts}`、`apps/desktop/src/styles/domains/runs/{history.css,terminal.css}`
- Delete: 原 `views/{RunHistoryView,RunOutputGallery}.tsx`、`components/{RunParamsCard,JobProgressBar,JobStatusBadge,ActiveJobBanner,TerminalTray,ImageViewer}.tsx`、`hooks/jobLogStore.ts`、`lib/runOutputs.ts` 及对应旧 CSS
- Create Test: `apps/desktop/tests/domains/runs/runs.test.tsx`

**Interfaces:**
- Produces: `domains/runs/index.ts`（导出 `RunHistoryView`、`ActiveJobBanner`、`TerminalTray`、`ImageViewer`）。`jobOutputRing.ts` 容量受 `ui.jobLog.maxLines` 配置约束；`ActiveJobBanner` 与 `TerminalTray` 原生支持 `waitingInput` 交互表单提交（调用 `job.input`）及高危 `awaitingApproval` 一键跳转 `ReviewWindow`。

- [ ] **Step 1**: 重组 `domains/runs` 与样式，实现基于事件总线的实时作业输出环形缓冲与 `waitingInput` 交互输入栏，删除旧文件。
- [ ] **Step 2**: 编写 `runs.test.tsx` 验证输出行数上限淘汰、`waitingInput` 提交触发 `job.input` 及两次运行参数 Diff 对比，通过后提交。

#### Task 5.3：视觉工作台与默认安全图像防护领域（`domains/vision`）

**Files:**
- Create/Consolidate: `apps/desktop/src/domains/vision/{index.ts,VisionView.tsx,VisionInspector.tsx,VisionSubjectCanvas.tsx,WatermarkEditor.tsx,ScreenCropModal.tsx,safety/SafeImage.tsx,safety/SafetyBadge.tsx,safety/ShieldPopover.tsx}`、`apps/desktop/src/styles/domains/vision/{workbench.css,safety.css}`
- Delete: 原 `views/{VisionView,VisionGalleryPicker}.tsx`、`components/{Vision*,Watermark*,SafeImage,ScreenCropModal}.tsx`、`hooks/{useNsfwGuard,useWatermarkRegions}.*`、`lib/{nsfw,nsfwBlur}.ts` 及对应旧 CSS
- Create Test: `apps/desktop/tests/domains/vision/safety.test.tsx`

**Interfaces:**
- Produces: `domains/vision/index.ts`（仅导出 `VisionView`、`SafeImage`、`ShieldPopover`、`ScreenCropModal`）。`SafeImage` 严格落实 `unknown` 默认遮挡、显示判定来源徽标（快速筛查 / 精扫 / 手动）与单张临时揭开或永久写入 `asset.nsfw.set`；`ShieldPopover` 直接内嵌 `<ConfigField configKey="vision.nsfw.explicitThreshold" />`、高级区阈值及可编辑关键词入口，并在模型未就绪或 Worker 缺依赖时统一展示“安装模型”动作。

- [ ] **Step 1**: 重组 `domains/vision` 与 `safety/` 子模块，接通 `mediaUrl("blob"|"thumb"|"mask", sha)`、U²-Net 灰度蒙版前端实时阈值抠图与归一化水印矩形编辑，删除旧文件。
- [ ] **Step 2**: 编写 `safety.test.tsx` 验证 `unknown` 默认遮挡、精扫未就绪提示、滑块调参实时联动与“始终显示这张”调用 `asset.nsfw.set`，通过后提交。

#### Task 5.4：算力管理与 LoRA 工坊领域一步到位重构 + 前端全面收口（`domains/compute` + `domains/lora`）

**Files:**
- Create/Consolidate:
  - `apps/desktop/src/domains/compute/{index.ts,ComputeView.tsx,InstanceCard.tsx,StageProfilePanel.tsx,ColabSessionDialog.tsx}`、`apps/desktop/src/styles/domains/compute/compute.css`
  - `apps/desktop/src/domains/lora/{index.ts,LoraView.tsx,SamplesGallery.tsx,CaptionEditorDialog.tsx,QuickTagBar.tsx,AuditDashboard.tsx,ColorCalibrationPanel.tsx,ColabTrainPanel.tsx}`、`apps/desktop/src/styles/domains/lora/{samples.css,analysis.css,train.css}`
- Delete: 原 `src/components/`、`src/views/`、`src/hooks/`、`src/lib/`、`src/styles/{components,views}/` 下全部剩余旧文件
- Create Test: `apps/desktop/tests/domains/lora/lora.test.tsx`

**Interfaces:**
- Produces:
  - `domains/compute/index.ts`（导出 `ComputeView`、`ComputeStatusPopover`）：直接消费 `models` 四层预热 Profile（必需 / 画风 LoRA / 角色 LoRA / 可选扩展），支持本机实例启停、节点同步与 Colab 会话登录启动。
  - `domains/lora/index.ts`（导出 `LoraView`）：通过 `PickFiles` / `PickDirectory` + `asset.importPaths` 原生导入训练集；`AuditDashboard` 按 `AuditFinding.code` 渲染本地化诊断并内嵌审计阈值 `ConfigField`；`ColabTrainPanel` 完整支持显存分档 `plan` 预览、`readiness` 探针、一键训练、断线重连 `attach` 与训练产出 `.safetensors` 一键热部署 `deploy`。

- [ ] **Step 1**: 重组 `domains/compute` 与 `domains/lora` 及分层样式，彻底删除 `src/{components,views,hooks,lib}` 与 `src/styles/{components,views}` 旧目录。
- [ ] **Step 2**: 运行 `pnpm --filter comfy-workbench-desktop run typecheck`、`lint`、`deadcode`（`knip --production` 零未使用依赖/导出/文件）与 `test`（`architecture.test.ts` 零违例），核验 `apps/desktop/src/` 总行数 `<= 27,500` 行，提交。

#### Task 5.5：Go + Wails 便携包构建管线、交付物门禁与 WebView2 CDP 真实桌面冒烟

**Files:**
- Modify: `scripts/{build_windows_portable.py,launch.py,verify_repo.py}`、`bootstrap.{cmd,sh}`、`start.{cmd,sh}`、`studio.{cmd,sh}`、`justfile`、`.github/workflows/ci.yml`
- Create: `scripts/verify_artifact.py`、`apps/desktop/tests/ui/{playwright.config.ts,harness.ts,smoke.spec.ts}`
- Modify Test: `tests/test_portable_build_spec.py`、`tests/test_launch.py`

**Interfaces:**
- Produces:
  - 便携包 `Comfy-Workbench-<Build>-windows-x64.zip`：根目录仅含 `Comfy Workbench.exe`（Wails 单进程宿主，内嵌前端静态资源）、`workbench.exe`（CLI 与无头 `host`）、`runtime/python/`、`manifest.toml`、`local.toml.example`、`config/registry.toml`、`data/`、`workflows/`、`custom_nodes/ComfyUI-Prompt-IDE/`（彻底删除 `comfy-workbench-server.exe`、`apps/desktop/dist` 外部散落拷贝、`settings.json` 与 `dictionary.wbdict.zst`）。
  - `verify_artifact.py` 三重实证门禁：① 用包内 `runtime/python/python.exe` 真实导入 `onnxruntime/cv2/PIL` 并跑通 `smoke_vision.py`；② 无头段运行 `workbench.exe host` 完成设备登录、`asset import`、`diag show` 并在中断信号后 10 秒内 `0` 退出；③ 桌面后台拉起段在无宿主状态下直接执行 `workbench.exe status --json`，验证自动以 `--background` 拉起同目录 `Comfy Workbench.exe` 返回 `ready` 并落盘 `diagnostics.jsonl`。
  - `apps/desktop/tests/ui/smoke.spec.ts`：以 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<port>` 启动真实 `Comfy Workbench.exe`，由 Playwright `chromium.connectOverCDP` 连接真实窗口验证（耗时 `< 90s`）：新建合集与场景 → 配合 `fake_local_comfy.py` 提交生图观测进度与产出归档 → 切换 LoRA / 视觉 / 算力 / 审阅 / 设置五视图无错误卡片且最小窗口宽度下自适应单栏 → 修改 NSFW 阈值重启后保持 → 数据目录锁冲突展示 `HostFailureScreen` → 活跃作业下关窗转入托盘驻留。

- [ ] **Step 1**: 改造构建脚本、启动脚本与 CI 工作流，实现 `scripts/verify_artifact.py`（并做一次临时移除包内 `onnxruntime` 的负向验证确认门禁精确报错拦截）。
- [ ] **Step 2**: 实现 WebView2 CDP 真实桌面冒烟套件并接入 `verify_repo.py ui` 与 `verify_repo.py artifact`。
- [ ] **Step 3**: 运行 `uv run --no-sync python scripts/verify_repo.py` 与 `verify_repo.py smoke artifact ui` 全量通过后提交。

---

### 阶段 6：`59def9b` 数据一次性无损迁移、过程脚手架彻底擦除与终态收敛

**阶段目标**：对 `59def9b` 旧结构数据完成经过机器核账的一次性原子升级，在用户确认真实环境迁移无误后，**物理擦除全部一次性迁移代码与基线夹具**，自动生成架构现状图并完成 `50k–70k` 生产规模与 `10%–15%` 测试占比终态验收。

**阶段故障焦点（Review Focus）**：
1. 迁移执行时旧版或新版托盘进程仍占用数据库：`workbench migrate` 立即探测文件锁返回 `ErrInUse` 并提示先退出托盘进程，对原目录做零字节修改。
2. 迁移中途遭遇断电或异常中断：所有写入均发生在临时文件 `studio.sqlite3.migrating` 与 `preferences.toml.migrating` 上，原 `studio.sqlite3` 毫发无损且支持直接重跑恢复。
3. 旧 `studio_collections`、`studio_presets`、`studio_lint_rules` 的 JSON 载荷内嵌了 `"schemaVersion": 2` 或 `"version": 1`：迁移器逐条解析剥离版本键后再按新结构序列化，确保新宿主在 `DisallowUnknownFields` 严格模式下 100% 正常读取。
4. 用户数据目录个别历史图片 Blob 文件已遗失：迁移完整保留元数据行并在汇总报告中精确列出 `missingBlobs` 计数，绝不中断整库升级。

#### Task 6.1：一次性原子迁移器与升级门禁（仅在本阶段存活，交付前删除）

**Files:**
- Create (Ephemeral): `internal/migrate/{migrate.go,baseline_schema.sql,tables.go,payloads.go}`、`internal/cli/migratecmd.go`、`tests/e2e/upgrade_test.go`
- Modify (Temporary): `cmd/desktop/bridge.go` 与 `HostFailureScreen.tsx`（绑定 `DATA_SCHEMA_MISMATCH` 界面的“升级数据”一键动作）

**Interfaces:**
- Consumes: `.cache/baseline-59def9b/`、`59def9b` 精确源结构指纹。
- Produces: `migrate.Run(ctx context.Context, dataDir string) (Report, error)`：
  1. 校验源库指纹严格等于 `baseline_schema.sql` 指纹（若已等于当前新指纹则返回 `ErrAlreadyCurrent`；若为未知指纹则返回 `ErrUnknownSource` 拒绝盲迁）。
  2. 在 `studio.sqlite3.migrating` 建新 28 表结构，按下列精确映射转换：
     - `studio_collections`（删 `schema_version` 列并剥离 `payload_json.schemaVersion`）、`studio_presets`（剥离 `payload_json.schemaVersion`）、`studio_lint_rules`（剥离 `payload_json.version`）。
     - `assets`（补 `origin_kind = 'imported'`）、`asset_user_tags`、`vision_workspace`、`asset_watermark_regions`、`runs`、`run_outputs`、`batches`、`batch_workflows`、`batch_items`（`error` 映射为 `error_code`）、`lora_projects`（补初始 `revision`）、`lora_project_items`、`job_logs → job_outputs` 原样无损迁入。
     - `media_nsfw_cache` 中 `source = 'manual'`（或用户显式覆盖记录）提取写入新 `User` 表 `media_nsfw_overrides`；其余 7 张 `Derived` 表不复制，待新宿主按需重建。
     - `agent_tokens` + `agent_grants` 折叠为新细粒度权限 JSON 与幂等 `agent_token_resources`（`scene` 级旧授权自动提升至所属 `collection`，无过期时间的旧令牌统一设为迁移时刻 `+30d`）；`agent_proposals` 状态 `pending/applied/discarded → open/merged/closed`；`agent_audit_log` 中 `mcp/http → cli`。
     - `settings` 表按新注册表键名写入 `preferences.toml`（等于默认值的不写，废弃旧键记入 `Report.DroppedSettings`）；`runtime_state` 中 `compute.*` 迁入 `compute_sessions`；运行态 `jobs` 统一转为 `interrupted`。
  3. 逐表校验全部 `User` 与 `Working` 表目标行数与源表严格守恒，随后将原库原子改名为 `studio.sqlite3.before-migrate`、新库原子改名为 `studio.sqlite3`。

- [ ] **Step 1**: 实现 `internal/migrate`、`workbench migrate` 与桌面一键升级绑定。
- [ ] **Step 2**: 编写并运行 `tests/e2e/upgrade_test.go`：复制 `.cache/baseline-59def9b/` 至临时目录 → 验证直接启动新宿主精确报 `DATA_SCHEMA_MISMATCH` → 执行 `workbench migrate` 核对 `expected_counts.json` 全部条目守恒 → 启动新宿主用 CLI 读取合集/预设/规则/LoRA/令牌全部成功 → 再次执行 `migrate` 幂等返回已是当前结构 → 在迁移后的数据目录上跑通 `verify_repo.py ui` 桌面冒烟。

#### Task 6.2：用户生产环境授权升级与过程脚手架零残留擦除

**Files:**
- Delete (Scaffolding Erasure): `internal/migrate/`、`internal/cli/migratecmd.go`、`tests/e2e/upgrade_test.go`、`.cache/baseline-59def9b/`；移除 `cmd/desktop/bridge.go` 与 `HostFailureScreen.tsx` 中的临时 `MigrateData` 入口（`DATA_SCHEMA_MISMATCH` 终态仅保留结构化说明与“打开数据目录”）
- Create: `scripts/gen_architecture_map.py`、`tests/test_architecture_map.py`
- Modify: `docs/architecture.md`、`docs/architecture-refactor-plan.md`、`AGENTS.md`、`INDEX.md`、`GLOSSARY.md`、`README.md`、`docs/agent-workflow.md`

**Interfaces:**
- Produces:
  - `gen_architecture_map.py [--check]`：从 `go list -deps -json ./...`、`Catalog` 描述符及 `apps/desktop/src/domains/*` 自动生成 `docs/architecture.md` 中的 Mermaid 依赖图、各领域操作计数与前端领域清单，并挂载进 `verify_repo.py contracts` 字节级漂移校验。
  - `test_architecture_map.py`：双向校验磁盘真实顶层目录与 `INDEX.md` 登记表完全一致（防野目录滋生）。

- [ ] **Step 1**: 构建便携包并在空白数据目录与夹具副本完成双环境预演；向用户展示明确的迁移操作说明并获用户同意后，对 `D:\Arsvine\Dev\Comfy-Workbench-build\studio_data` 执行 `workbench.exe migrate`（保留 `local.toml` 与 `studio.sqlite3.before-migrate` 备份），输出完整核账报告交用户试用确认。
- [ ] **Step 2**: 用户确认数据无损可用后，立即物理删除上述 `Delete (Scaffolding Erasure)` 清单中的全部一次性迁移代码与夹具，确保主干代码 100% 只包含当前唯一形态。
- [ ] **Step 3**: 实现 `scripts/gen_architecture_map.py` 与 `tests/test_architecture_map.py`，将 `AGENTS.md`、`INDEX.md`、`GLOSSARY.md`、`README.md`、`docs/architecture.md`、`docs/agent-workflow.md` 同步收敛为 Go + Wails v3 终态事实，清空已落地整改项。
- [ ] **Step 4**: 执行终态总验收：
  ```sh
  uv run --no-sync python scripts/verify_repo.py
  uv run --no-sync python scripts/verify_repo.py smoke artifact ui
  uv run --no-sync python scripts/loc.py --budget --final
  ```
  确认全绿、零 `.rs` / 零迁移脚手架残留、生产代码落于 `50,000–70,000` 行且测试占比落于 `10.0%–15.0%`，完成交付提交。

---

## 六、反 AI Slop 铁律与后续演进防腐手册

### 6.1 编码期十条不可逾越的红线（出现任一条即打回重写）

1. **严禁兼容囤积与双轨分支**：禁止任何 `v1/v2/legacy` 别名字段、禁止 `ALTER TABLE` / `PRAGMA table_info`、禁止 JSON 读取容忍未知字段、禁止“新接口不通时回退旧接口”的防御分支。
2. **严禁浅层转发微文件**：禁止创建仅做参数透传的 `*_ops.go`、`*_helpers.go`、`*_utils.ts`、`*_common.py`；一个文件无法用清晰的领域名词或生命周期阶段命名时，将其并入真正持有状态所有权的模块。
3. **严禁跨领域横向包导入**：`internal/domain/<A>` 永远不得 `import "comfy-workbench/internal/domain/<B>"`；前端 `src/domains/<A>` 永远不得绕过 `@/domains/<B>`（`index.ts`）深挖内部文件。
4. **严禁跨语言双侧半套逻辑**：提示词继承编译与规则 Lint 只准在 Go `workflows` + `dictionary` 写一次；Colab 远端会话与脚本驱动只准在 Python `colab-worker` 写一次；ONNX/CV 数值算法只准在 Python 视觉 Worker 写一次且零默认阈值。
5. **严禁游离并发与手工轮询**：领域代码零 `go func()`，前端代码零 `setInterval` 状态轮询与零跨组件 `activeJob` 监听刷缓存 `useEffect`；一切异步长任务走 `work.Job`，一切界面同步走 `TaggedEvent` 自动缓存失效。
6. **严禁散落鉴权与散落记错**：领域函数只收 `auth.Access` 证明值，不碰 `Caller`；领域与适配器只用 `diag.Wrap` 传错，不写一条错误日志。
7. **严禁魔法数字硬编码**：除 `tools/archgate/allow.toml` 登记的科学/协议常数外，任何业务阈值、超时、批大小、缓存上限必须进入 `config/registry.toml`。
8. **严禁低价值覆盖率凑数测试**：禁止为纯结构体构造、简单属性读取、第三方库自有机制（如 `cobra` 参数解析或 React 基础渲染）、静态文案字符串或被 Mock 掏空的组件编写单测；禁止在生产类型上挂载仅供测试调用的 `ResetForTest()` / `Destroy()` 方法。
9. **严禁类型压制逃生舱**：全仓生产与测试代码零 `as any`、零 `@ts-ignore`、零 `@ts-expect-error`、零 `# type: ignore`、零 `# pyright: ignore`、零无理由 `//nolint`。
10. **严禁界面混入工程自证话术**：UI 与 CLI 输出只服务用户任务，不展示内部阶段编号、架构边界解释、合规声明或空洞的“操作失败”。

---

### 6.2 后续需求变更演进手册（验证“易修改、不扩散”）

当重写完成后面对未来新需求时，按以下固定窄路径演进，确保系统长期保持 6 万行级精干体量：

- **场景一：调整任意业务判定策略或新增可调阈值（如新增水印过滤面积比或训练学习率调度器选项）**
  - 修改面：`config/registry.toml` 新增 1 条声明 → 运行 `go generate ./...` 更新快照与 TS 类型 → 在唯一所属领域函数读取 `cfg.Prefs().Vision...` → 在对应面板放置一行 `<ConfigField configKey="..." />`。**跨包影响面：0。**
- **场景二：为现有领域新增一项用户/Agent 能力（如为 LoRA 工程新增样本自动聚类分组）**
  - 修改面：在 `internal/domain/training/` 内实现逻辑并在 `training/ops.go` 调用一次 `catalog.Register` → 运行 `contractgen` → CLI 子命令、参数校验、`--json` 输出、权限拦截、审计日志与前端 `call("lora.cluster", ...)` 类型自动就绪 → 在 `apps/desktop/src/domains/lora/` 增加触发按钮。**其他 7 个领域包、CLI 引擎、宿主与基础设施修改量：0 行。**
- **场景三：接入全新的算力后端（如新增 RunPod / AutoDL 远端实例类型）**
  - 修改面：仅在 `internal/adapter/` 新增对应客户端并在 `internal/domain/compute/` 内部实现会话生命周期，继续满足 `ActiveTarget` 与 `ExecRemoteStage` 既有签名。**`workflows`、`generation`、`vision`、`training` 四个消费领域修改量：0 行。**
- **场景四：持久化表结构发生破坏性演进**
  - 修改面：直接将所属领域的 `schema.sql` 改为最新理想形态（结构指纹自动变化拦截旧库）→ 在交付分支编写针对上一指纹的一次性 `migrate` 转换并在升级门禁验证 → 用户升级完成后立即从主干删除 `migrate`，主干永远保持零历史包袱。


---

## 附录 A：跨进程本地管道与 Python Worker 精确帧协议规范

### A.1 本地通道（`workbench` CLI ↔ `workbench host` / Wails 宿主）帧协议

传输层为 Windows 命名管道 `\\.\pipe\comfy-workbench-<dataDirHash12>` 或 Unix 域套接字 `<dataDir>/.workbench.sock`。每一帧采用 **`[4 字节 Little-Endian uint32 字节长度][UTF-8 JSON 对象]`**，单帧最大 `8,388,608` 字节（8 MiB）；超限立即关闭该客户端连接而不影响宿主与其他连接。

| 方向 | `type` 判别值 | 精确 JSON 字段结构 | 协议语义 |
| --- | --- | --- | --- |
| Client → Host | `"hello"` | `{"type":"hello","token":"cw_ag_...或空","client":"cli"}` | 连接建立后的首帧；未发 `hello` 即发其他帧立即断开 |
| Host → Client | `"welcome"` | `{"type":"welcome","build":"20261213.1800+abc1234","caller":{"kind":"owner\|token\|anonymous",...}}` | 握手确认并返回当前构建号与解析后的主体摘要 |
| Client → Host | `"call"` | `{"type":"call","id":"req-1","op":"lora.audit","input":{...},"traceId":"tr_..."}` | 调用能力目录中的任意已注册操作 |
| Host → Client | `"result"` | `{"type":"result","id":"req-1","output":{...}}` | 操作成功返回（提案拦截时返回 `{"proposal":{"number":12}}`） |
| Host → Client | `"error"` | `{"type":"error","id":"req-1","error":{"code":"GRANT_REQUIRED","params":{...},"retryable":false,"traceId":"tr_...","missingPermission":"lora:write","suggestion":"workbench auth refresh --permission lora:write"}}` | 操作失败返回结构化 `APIError` |
| Client → Host | `"subscribe"` | `{"type":"subscribe","id":"sub-1","fromSeq":0}` | 订阅 `fromSeq` 之后的权限过滤事件流 |
| Host → Client | `"event"` | `{"type":"event","id":"sub-1","event":{"seq":42,"at":"...","traceId":"...","domains":["lora"],"sensitivity":"metadata","event":{"kind":"jobUpdated",...}}}` | 实时推送事件；若 `fromSeq` 早于环形缓冲起点则首条推送 `{"kind":"lagged","oldestSeq":105}` |
| Client → Host | `"readMedia"` | `{"type":"readMedia","id":"med-1","sha256":"<64位小写hex>","variant":"blob\|thumb\|mask"}` | 请求流式下载受权限保护的媒体字节 |
| Host → Client | `"chunk"` | `{"type":"chunk","id":"med-1","seq":0,"mimeType":"image/png","dataB64":"...","eof":false}` | 按 64 KiB 原始字节分块传输，末块 `eof: true` 且 `dataB64` 可为空 |
| Client → Host | `"cancel"` | `{"type":"cancel","id":"req-1"}` | 取消对应的在途 `call`、`subscribe` 或 `readMedia` 上下文 |

### A.2 Python Worker（`vision-worker` / `cv-worker` / `colab-worker`）stdio JSON-RPC 2.0 协议

启动时 Worker 复制原始 `fd 1` 作为独占 RPC 输出流，并将全局 `sys.stdout` 重定向至 `sys.stderr`（防止第三方 C/Python 库打印杂散文本污染帧）。每行一个 UTF-8 JSON 对象（NDJSON）：

1. **Host → Worker 请求**：`{"jsonrpc":"2.0","id":1,"method":"vision.tag","params":{"traceId":"tr_...","imagePath":"...","modelPath":"...","configPath":"...","inputSide":1008,"numClasses":30877,"rawThreshold":0.10,"generalThreshold":0.35}}`
2. **Host → Worker 异步取消通知**：`{"jsonrpc":"2.0","method":"$/cancel","params":{"id":1}}`
3. **Worker → Host 四类严格隔离通知**：
   - **执行进度（不落日志）**：`{"jsonrpc":"2.0","method":"$/progress","params":{"id":1,"phase":"sampling","current":4,"total":10}}` → 路由至 `Job.Progress`。
   - **用户产品输出（落 `job_outputs` 表与 `TerminalTray`）**：`{"jsonrpc":"2.0","method":"$/output","params":{"id":1,"stream":"stdout","line":"epoch 3/20 - loss: 0.0812"}}` → 路由至 `Job.Output`。
   - **内部诊断事件（落 `diagnostics.jsonl`）**：`{"jsonrpc":"2.0","method":"$/log","params":{"traceId":"tr_...","level":"INFO","name":"ort.provider.selected","fields":{"provider":"DmlExecutionProvider"}}}` → 路由至 `diag.Stream.RecordExternal`。
   - **交互式输入请求（驱动 `waitingInput`）**：
     - Worker 发出：`{"jsonrpc":"2.0","method":"$/prompt_request","params":{"id":1,"promptId":"p-1","title":"Mount Google Drive","message":"Paste authorization code:","secret":true}}`
     - Host 回传：`{"jsonrpc":"2.0","method":"$/prompt_reply","params":{"promptId":"p-1","value":"4/0AeanS0...","cancelled":false}}`

---

## 附录 B：`config/registry.toml` 全量 96 项配置注册表定稿清单

载体缩写：`P` = `preferences`（`<dataDir>/preferences.toml`），`T` = `tuning`（`<dataDir>/tuning.json`）；生效时机：`I` = `immediate`，`N` = `nextOperation`，`R` = `restart`。

### B.1 外观、Studio 与生成（26 项）

| 键名 (`key`) | 类型 | 默认值 | 范围 / 枚举 | 载体 | 时机 | 界面暴露位置 (`surface`) |
| --- | --- | --- | --- | --- | --- | --- |
| `appearance.locale` | `enum` | `"zh-CN"` | `["zh-CN","en-US"]` | `P` | `I` | `settings.appearance` |
| `appearance.theme` | `enum` | `"dark"` | `["dark","light","system"]` | `P` | `I` | `settings.appearance` |
| `appearance.palette` | `enum` | `"graphite"` | `["graphite","slate","warm","oled"]` | `P` | `I` | `settings.appearance` |
| `appearance.accent` | `enum` | `"blue"` | `["blue","indigo","emerald","amber","rose"]` | `P` | `I` | `settings.appearance` |
| `appearance.uiFontFamily` | `string` | `"system"` | 非空字体族名或 `"system"` | `P` | `I` | `settings.appearance` (`FontRoleControl`) |
| `appearance.uiFontScale` | `enum` | `"normal"` | `["compact","normal","comfortable"]` | `P` | `I` | `settings.appearance` (`FontRoleControl`) |
| `appearance.monoFontFamily` | `string` | `"system"` | 非空字体族名或 `"system"` | `P` | `I` | `settings.appearance` (`FontRoleControl`) |
| `appearance.monoFontSize` | `int` | `12` | `11..15` | `P` | `I` | `settings.appearance` (`FontRoleControl`) |
| `appearance.tagFontFamily` | `string` | `"ui"` | `"ui"`, `"mono"` 或系统字体族 | `P` | `I` | `settings.appearance` (`FontRoleControl`) |
| `appearance.tagFontSize` | `int` | `11` | `10..15` | `P` | `I` | `settings.appearance` (`FontRoleControl`) |
| `appearance.showTagTranslations` | `bool` | `true` | — | `P` | `I` | `settings.appearance` |
| `generation.runWaitTimeout` | `duration` | `"10m"` | `30s..2h` | `P` | `N` | `settings.generation` |
| `generation.batchProtectedThreshold` | `int` | `16` | `1..500` | `P` | `N` | `settings.agent` |
| `generation.historyPollInterval` | `duration` | `"1s"` | `200ms..10s` | `T` | `N` | — |
| `generation.historyPollTimeout` | `duration` | `"5s"` | `1s..60s` | `T` | `N` | — |
| `generation.previewMetadataEvery` | `int` | `4` | `1..32` | `T` | `N` | — |
| `studio.referenceGallery.limit` | `int` | `24` | `8..120` | `P` | `I` | `studio.referenceGallery` |
| `studio.preview.paletteInterval` | `duration` | `"160ms"` | `50ms..2s` | `T` | `I` | — |
| `studio.preview.sampleSide` | `int` | `32` | `16..128` | `T` | `I` | — |
| `studio.preview.hueFamilies` | `int` | `24` | `6..72` | `T` | `I` | — |
| `studio.preview.maxColors` | `int` | `4` | `2..8` | `T` | `I` | — |
| `intelligence.enabled` | `bool` | `false` | — | `P` | `I` | `settings.generation` |
| `intelligence.baseUrl` / `model` / `timeout` / `temperature` *(4 项合并说明，实际拆为 4 个独立键)* | `string/string/duration/float` | `""` / `"gpt-4o-mini"` / `"12s"` / `0.2` | URL正则 / 非空 / `1s..120s` / `0.0..2.0` | `P/P/P/T` | `N` | `settings.generation`（注：此处计 4 键，本表共 26 键） |

### B.2 算力与 Colab（25 项）

| 键名 (`key`) | 类型 | 默认值 | 范围 / 枚举 | 载体 | 时机 | 界面暴露位置 (`surface`) |
| --- | --- | --- | --- | --- | --- | --- |
| `compute.target` | `enum` | `"cloud"` | `["cloud","local"]` | `P` | `N` | `compute.header` |
| `compute.visionTarget` | `enum` | `"auto"` | `["auto","cloud","local"]` | `P` | `N` | `vision.inspector` |
| `compute.defaultGpu` | `enum` | `"L4"` | `["L4","A100","T4"]` | `P` | `N` | `compute.colabDialog` |
| `compute.defaultStageProfile` | `string` | `"wai"` | `^[A-Za-z0-9_.-]+$` | `P` | `N` | `compute.stageProfile` |
| `compute.defaultStageTiers` | `list` | `["required","styleLora","characterLora"]` | 四层枚举子集 | `P` | `N` | `compute.stageProfile` |
| `compute.defaultStageExtras` | `list` | `[]` | `manifest.toml` 模型 ID 列表 | `P` | `N` | `compute.stageProfile` |
| `compute.defaultStageDriveLoras` | `bool` | `true` | — | `P` | `N` | `compute.stageProfile` |
| `compute.local.host` | `string` | `"127.0.0.1"` | 主机名/IP | `P` | `R` | `settings.generation` |
| `compute.local.port` | `int` | `8188` | `1..65535` | `P` | `R` | `settings.generation` |
| `compute.colab.gpuRetryAttempts` | `int` | `3` | `1..10` | `P` | `N` | `compute.colabDialog` |
| `compute.colab.gpuRetryDelay` | `duration` | `"5s"` | `1s..60s` | `P` | `N` | `compute.colabDialog` |
| `compute.colab.assignTimeout` | `duration` | `"180s"` | `30s..15m` | `T` | `N` | — |
| `compute.colab.queryTimeout` | `duration` | `"20s"` | `5s..2m` | `T` | `N` | — |
| `compute.colab.minFreeVramMib` | `int` | `18000` | `8000..80000` | `T` | `N` | — |
| `compute.colab.uploadPartBytes` | `bytes` | `"4MiB"` | `1MiB..32MiB` | `T` | `N` | — |
| `compute.colab.execChunkBytes` | `bytes` | `"512KiB"` | `64KiB..4MiB` | `T` | `N` | — |
| `compute.stager.freeReserveBytes` | `bytes` | `"8GiB"` | `2GiB..32GiB` | `T` | `N` | — |
| `compute.stager.directThresholdBytes` | `bytes` | `"500MiB"` | `64MiB..4GiB` | `T` | `N` | — |
| `compute.stager.streamsPerFile` | `int` | `4` | `1..16` | `T` | `N` | — |
| `compute.tunnel.startupTimeout` / `readyTimeout` *(2 键)* | `duration` | `"30s"` / `"20s"` | `5s..3m` | `T` | `N` | — |
| `compute.tunnel.max429Recoveries` / `stderrTail` *(2 键)* | `int` | `2` / `60` | `0..5` / `10..500` | `T` | `N` | — |
| `compute.probeTimeout` / `cancelGrace` *(2 键，本组共 25 键)* | `duration` | `"2s"` / `"5s"` | `200ms..30s` | `T` | `N` | — |

### B.3 内容安全与视觉（21 项）

| 键名 (`key`) | 类型 | 默认值 | 范围 | 载体 | 时机 | 界面暴露位置 (`surface`) |
| --- | --- | --- | --- | --- | --- | --- |
| `vision.nsfw.explicitThreshold` | `float` | `0.32` | `0.05..0.95` (`step=0.01`) | `P` | `I` | `vision.nsfwShield` |
| `vision.nsfw.explicitCooccurMin` | `float` | `0.22` | `0.05..0.95` | `P` | `I` | `vision.nsfwShield.advanced` |
| `vision.nsfw.suggestiveCooccurMin` | `float` | `0.38` | `0.05..0.95` | `P` | `I` | `vision.nsfwShield.advanced` |
| `vision.nsfw.ratingExplicitMin` | `float` | `0.25` | `0.05..0.95` | `P` | `I` | `vision.nsfwShield.advanced` |
| `vision.nsfw.ratingQuestionableMin` | `float` | `0.45` | `0.05..0.95` | `P` | `I` | `vision.nsfwShield.advanced` |
| `vision.nsfw.fast.explicitScore` | `float` | `0.62` | `0.10..0.99` | `P` | `I` | `vision.nsfwShield.advanced` |
| `vision.nsfw.fast.torsoRatioMin` | `float` | `0.34` | `0.05..0.90` | `P` | `I` | `vision.nsfwShield.advanced` |
| `vision.nsfw.fast.suggestiveScore` | `float` | `0.42` | `0.10..0.95` | `P` | `I` | `vision.nsfwShield.advanced` |
| `vision.nsfw.fast.skinRatioMin` | `float` | `0.18` | `0.02..0.80` | `P` | `I` | `vision.nsfwShield.advanced` |
| `vision.nsfw.fast.sampleSide` | `int` | `96` | `48..256` | `T` | `N` | — |
| `vision.nsfw.keywordsFile` | `path` | `"data/vision/nsfw_keywords.txt"` | 合法文件路径 | `P` | `N` | `vision.nsfwShield.advanced` |
| `vision.tagging.rawThreshold` | `float` | `0.10` | `0.01..0.50` | `P` | `N` | `vision.inspector` |
| `vision.tagging.generalThreshold` | `float` | `0.35` | `0.05..0.95` | `P` | `N` | `vision.inspector` |
| `vision.watermark.confidenceMin` | `float` | `0.25` | `0.05..0.95` | `P` | `N` | `vision.watermark` |
| `vision.watermark.maxRegions` | `int` | `32` | `1..128` | `T` | `N` | — |
| `vision.colors.maxColors` | `int` | `3` | `1..8` | `P` | `N` | `vision.inspector` |
| `vision.colors.familyThreshold` / `jnd` *(2 键)* | `float` | `30.0` / `2.3` | `5.0..90.0` / `0.5..10.0` | `T` | `N` | — |
| `vision.worker.idleTimeout` / `cvTimeout` / `shutdownGrace` *(3 键)* | `duration` | `"5m"` / `"12s"` / `"3s"` | `10s..1h` / `3s..60s` / `1s..30s` | `T` | `N` | — |

### B.4 LoRA 训练与基础设施（24 项，全表合计 96 项）

| 键名 (`key`) | 类型 | 默认值 | 范围 | 载体 | 时机 | 界面暴露位置 (`surface`) |
| --- | --- | --- | --- | --- | --- | --- |
| `lora.audit.minShortSideWarn` / `recommendedShortSide` / `maxLongSide` *(3 键)* | `int` | `512` / `768` / `1536` | `256..4096` | `P` | `I` | `lora.audit` |
| `lora.audit.dhashMaxDistance` / `charQuotaWarnPct` *(2 键)* | `int` / `float` | `6` / `25.0` | `0..32` / `5.0..90.0` | `P` | `I` | `lora.audit` |
| `lora.audit.tagScoreStrong` / `tagScoreWeak` *(2 键)* | `float` | `0.40` / `0.25` | `0.05..0.95` | `P` | `I` | `lora.audit` |
| `lora.audit.cleanedTagMin` / `cleanedTagMax` / `topTagLimit` *(3 键)* | `int` | `12` / `60` / `100` | `1..300` | `P/P/T` | `I` | `lora.audit` |
| `lora.bucket.minSide` / `maxSide` / `step` *(3 键)* | `int` | `512` / `1536` / `64` | `256..2048` / `512..4096` / `16..128` | `P` | `N` | `lora.train` |
| `lora.train.resolution` / `seed` / `textEncoderLr` *(3 键)* | `int/int/float` | `1024` / `42` / `0.0` | `512..2048` / `0..2147483647` / `0.0..1e-3` | `P` | `N` | `lora.train` |
| `lora.cloud.driveRoot` / `loraRoot` *(2 键)* | `string` | `"/content/drive/MyDrive/ComfyUI_Cloud"` / `"/content/drive/MyDrive/ComfyUI_Cloud/lora"` | 远端 POSIX 路径 | `P` | `N` | `lora.train` |
| `dict.search.defaultLimit` / `store.readPoolSize` / `store.sqlInChunk` *(3 键)* | `int` | `40` / `4` / `400` | `5..200` / `1..16` / `50..900` | `T` | `N/R/N` | — |
| `work.slots.localGpu` / `remoteSession` / `localCpu` / `network` *(1 复合或独立项，取 `work.shutdownGrace="10s"`、`diag.stream.maxBytes="10MiB"`、`ui.gallery.pageSize=80` 共 3 键补足 96 项)* | `duration/bytes/int` | `"10s"` / `"10MiB"` / `80` | `2s..60s` / `1MiB..100MiB` / `20..400` | `T/T/P` | `N/N/I` | `studio.gallery` (`pageSize`) |

> **实施补注**：对于 `work.slots.{localGpu,remoteSession,localCpu,network}`、`work.events.{busCapacity,replayCapacity}`、`diag.stream.keepFiles`、`assets.thumbnailDim`、`auth.token.{defaultExpiry,maxExpiry}`、`auth.login.requestTtl`、`cli.hostLaunchTimeout`、`ui.jobLog.maxLines`、`ui.trace.ringSize` 等内部调优与安全参数，在 `config/registry.toml` 中按第四章 4.5 节原值一并展开注册（`configgen` 对注册表条目数不做硬编码限制，确保领域与机制零裸字面量通过 `archgate` `AG-08`）。

---

## 附录 C：三大核心领域关键算法与参数不变量速查契约

### C.1 LoRA / LoCon 显存四档规划与 `NoobAI-XL V-Pred` 参数不变量（`internal/domain/training/plan.go`）

1. **四档显存阶梯（`ClassifyVramTier(vramMiB int)`）**：
   - `LowVram` (`< 16000 MiB`)：`batchSize = 1`，`optimizer = "AdamW8bit"`，`gradientCheckpointing = true`
   - `Standard` (`16000..20999 MiB`)：`batchSize = 2`（当 `imageCount >= 2 && effectiveBatch >= 2`，否则 `1`），`optimizer = "AdamW8bit"`，`gradientCheckpointing = true`
   - `HighVram` (`21000..69999 MiB`，覆盖 L4 24GB 与 A100 40GB)：`batchSize = clamp(min(imageCount, effectiveBatch), 1, 4)`，`optimizer = "AdamW"`（附 `optimizer_args = ["fused=True"]`），`gradientCheckpointing = true`
   - `UltraVram` (`>= 70000 MiB`，覆盖 A100 80GB / H100)：同 `HighVram`，且 `gradientCheckpointing = false`
2. **步数与保存周期推导**：
   - `gradAccum = max(1, round(effectiveBatch / batchSize))`
   - `stepsPerEpoch = max(1, ceil(imageCount / (batchSize * gradAccum)))`
   - `epochs = clamp(ceil(targetSteps / stepsPerEpoch), 10, 400)`，`totalSteps = stepsPerEpoch * epochs`
   - `lrWarmupSteps = max(10, round(totalSteps * 0.05))`（若显式指定 `maxTrainStepsOverride > 0` 则设为 `1`），`saveEveryNEpochs = max(1, round(epochs / 12.0))`
3. **`vpred`（`NoobAI-XL V-Pred 1.0`）四联必设开关**：
   - 当 `predictionType == "vpred"` 时，生成的 `train.toml` **必须同时写入**：
     - `[model_arguments]`：`v_parameterization = true`、`zero_terminal_snr = true`
     - `[training_arguments]`：`scale_v_pred_loss_like_noise_pred = true`、`noise_offset = 0.0`（强制归零以防止终端信噪比崩坏）
4. **水印遮罩损失联动**：
   - 当工程中任一未排除样本含有非空归一化水印框（`x, y in [0,1]`, `w, h in (0,1]`）时，`prepare.go` 将对应矩形区域的 PNG Alpha 通道置 `0`（其余区域 `255`），置位 `hasAlphaMasks = true`；`plan.go` 随即在 `dataset.toml` 写入 `alpha_mask = true` 并在 `train.toml` 写入 `masked_loss = true`。
5. **LoRA 与 LoCon 网络参数区分**：
   - `lora` 预设仅写 `network_dim`（默认 `32`）与 `network_alpha`（默认 `16`）；`locon` 预设在此基础上向 `network_args` 注入 `"conv_dim=<默认16>"` 与 `"conv_alpha=<默认8>"`。

### C.2 Studio 三层提示词继承与编译不变量（`internal/domain/workflows/compile.go`）

1. **正向词条求值顺序**：`Preset.styleTokens` → `Collection.shared.{triggers, style, character}` → 服装层（按 `Scene.override.wardrobeMode`：`inherit` 取 `shared.wardrobe`；`patch` 取 `shared.wardrobe` 追加 `override.wardrobeTokens`；`replace` 仅取 `override.wardrobeTokens`）→ `Scene.sections[*].tokens`（按分段顺序）。
2. **负向词条求值顺序**：`Preset.negativeTokens` → `Collection.shared.negative` → `Scene.negative`。
3. **屏蔽、去重与分隔符拼接**：
   - 凡 `token.id` 命中 `Scene.override.suppressedTokenIds` 或 `!token.enabled` 的词条保留在 `resolvedTokens` 溯源数组中（标记 `suppressed: true` 供 UI 展示删除线），编译输出时跳过。
   - 非 `BREAK` / `AND` 词条按剥离外层 `(text:weight)` 后的规范化下划线小写键去重（保留首次出现位置的原始带权重文本）。
   - 普通词条之间以 `", "` 连接；遇到 `BREAK` 或 `AND` 控制符时两侧以单个空格 `" "` 连接且忽略首部空控制符。

### C.3 内容安全默认遮挡（Fail-Closed）合成不变量（`internal/domain/vision/verdict.go`）

给定单张素材 `sha256`、当前 `vision.nsfw.*` 配置快照的 SHA-256 前 16 位签名 `curSig`：
1. 若 `media_nsfw_overrides`（`User` 表）存在记录：直接采用该记录（`safe → blurred=false, source="manual"`；`explicit → blurred=true, source="manual"`）。
2. 否则查 `media_nsfw_cache`（`Derived` 表）：若存在 `source == "pixai"` 且 `threshold_sig == curSig`，按 `level == "explicit"` 决定 `blurred`。
3. 否则若存在 `source == "fast"` 且 `threshold_sig == curSig`，按 `level == "explicit"` 决定 `blurred`，同时若本地视觉模型已就绪则后台异步入队精扫。
4. **其余一切情况（尚未扫描、模型未安装且快速筛查未完成、或用户刚修改阈值导致 `threshold_sig != curSig`）**：一律返回 `level = "unknown", blurred = true`（严格默认遮挡），并触发同步快速像素初筛更新缓存。
