# 计划 5：Wails 桌面壳与前端切换 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 用 Wails 3 构建桌面应用并在进程内嵌入宿主；前端一次性切换到由契约生成的调用层，切换过程由编译器列出全部待改处；清点前端依赖；用真实桌面程序做界面冒烟；删除仓库中全部 Rust。

**Architecture:** `cmd/desktop` 是 Wails 应用：启动时在进程内运行 `host.Start`，向前端绑定一个 `Bridge` 服务（调用能力目录、订阅事件、读取宿主状态），事件经 Wails 事件推送，媒体字节经 Wails 资源处理器的 `/media/<变体>/<sha256>` 路径读取（WebView 内部协议，不监听端口）。前端只有 `infra/ipc.ts` 一个调用入口，类型来自 `packages/protocol` 的生成物。

**Tech Stack:** Wails 3（`github.com/wailsapp/wails/v3`、`@wailsio/runtime`，接入前核对正式版 API）、TypeScript、Vite、Vitest、knip、Playwright（经 CDP 连接 WebView2，仅用于界面冒烟）、`github.com/kbinani/screenshot`（若台账保留截图取色）。

**Spec:** [路线图](2026-12-13-roadmap.md)；[通用架构规范](../../architecture-principles.md) 第二章第 10–11 条；台账区域 `desktop`；[架构审计与整改方案](../../architecture-refactor-plan.md) 第二节、P1-1、P1-3。

## Global Constraints

- 路线图的全局约束全部适用。
- 前端切换禁止新旧调用层并存：先删除旧调用层再修编译错误；禁止 `as` 断言调用结果、禁止 `any`、禁止 `// @ts-` 注释；每个修过的调用点都只调用 `call()`、`subscribeEvents()` 或 `mediaUrl()`。
- 前端依赖全部升级到最新稳定版，删除 knip 报告的未使用依赖、导出与文件，lockfile 重新生成。
- 本计划结束时仓库中没有 `.rs` 文件、`Cargo.toml` 与 Rust 工具链配置；Python 与测试预算加入 `tools/loc-budget.toml` 并通过。
- 桌面壳代码计入 Go 机制与入口区域预算。

## Review Focus

- 命令行在桌面程序未运行时调用：桌面程序以后台托盘模式启动，命令行在超时内连上。
- 已有 `workbench host` 占用同一数据目录时打开桌面程序：显示“另一个 Comfy Workbench 正在使用这个数据目录”，不崩溃。
- 关闭窗口时有运行中的作业：应用驻留托盘，作业继续；托盘“退出”在有作业时先确认。
- 媒体请求的 SHA 格式非法或不存在：返回 404，界面显示占位而非报错弹窗。
- 再次启动桌面程序（例如双击快捷方式）：唤起已运行的窗口，后台模式启动时不弹窗。

---

## File Structure

| 路径 | 职责 |
| --- | --- |
| `cmd/desktop/{main.go,bridge.go,assets.go,tray.go,lifecycle.go}` | Wails 应用、`Bridge` 服务、资源处理器、托盘、窗口与单实例 |
| `apps/desktop/src/infra/{ipc.ts,events.ts,media.ts,hostStatus.ts,errors.ts,trace.ts}` | 唯一调用、事件、媒体、宿主状态、错误与诊断入口 |
| `packages/protocol/src/generated/`（生成） | 契约与操作映射 |
| `apps/desktop/tests/ui/`（新） | 经 CDP 驱动真实桌面程序的界面冒烟 |
| `scripts/{launch.py,build_windows_portable.py,verify_artifact.py,verify_repo.py}` | 构建、启动与门禁改为 Go 与 Wails |
| 删除 | `crates/`、`apps/server/`、`apps/cli/`、`apps/desktop/src-tauri/`、`Cargo.toml`、`Cargo.lock`、`rust-toolchain.toml`、`.cargo/`、`deny.toml`、`.config/nextest.toml`、`packages/client/`、`e2e/`、`config/settings.json`、`apps/desktop/src/api/`、`apps/desktop/src/hooks/{useBackendRuntime,useJobPoller}.ts`、`@tauri-apps/*` 依赖 |

---

### Task 1: Wails 应用与 `Bridge`

**Files:**
- Create: `cmd/desktop/{main.go,bridge.go,assets.go,tray.go,lifecycle.go}`
- Test: `tests/kernel/desktop/assets_test.go`

**Interfaces:**
- `type Bridge struct`（Wails 服务）：`Call(op string, input json.RawMessage, traceID string) (json.RawMessage, error)`（调用者固定为所有者，`via = ui`）；`Subscribe(fromSeq uint64) error`（经 Wails 事件 `workbench:event` 推送 `TaggedEvent`）；`HostStatus() contract.HostStatus`（`starting`、`ready{build}`、`failed{error}`，状态变化时推送 `workbench:host`）
- 资源处理器：`/media/<blob|thumb|mask>/<sha256>` 交给 `Catalog.ReadMedia`；其余路径返回嵌入的前端构建产物
- 启动参数：`--background`（不显示窗口）、`--data-dir`；单实例：第二次启动时唤起窗口，带 `--background` 时什么也不做
- 托盘菜单“显示 Comfy Workbench”“退出”；关闭窗口时若有运行中作业则隐藏到托盘，否则退出并按宿主关闭顺序清理
- 前端诊断事件经 `Call("diag.record", ...)` 并入核心诊断流

- [ ] **Step 1:** 写失败测试：资源处理器对非法 SHA 返回 404、对 `thumb` 返回 `image/*` 内容类型、对未知路径回落到前端产物。
- [ ] **Step 2–4:** 运行确认失败、实现、运行确认通过；`wails3 build` 产出可执行文件，手动启动确认窗口、托盘与后台模式。
- [ ] **Step 5: 提交** — `git commit -m "feat(desktop): Wails shell embedding the host"`

### Task 2: 前端调用层与编译器驱动的切换

**Files:**
- Create: `apps/desktop/src/infra/{ipc.ts,events.ts,media.ts,hostStatus.ts,errors.ts}`
- Modify: 全部引用旧调用层的文件（由编译器列出）、`apps/desktop/src/infra/trace.ts`、`apps/desktop/src/App.tsx`、`apps/desktop/package.json`、`apps/desktop/vite.config.ts`
- Delete: `packages/client/`、`apps/desktop/src/api/`、`apps/desktop/src/hooks/{useBackendRuntime,useJobPoller}.ts`、`apps/desktop/src/api/studioEvents.ts`、`@tauri-apps/*` 依赖与相关代码、只服务于旧调用层的测试
- Test: `apps/desktop/tests/infra/ipc.test.ts`

**Interfaces:**
- `call<N extends OperationName>(op: N, input: OperationInput<N>, opts?: { signal?: AbortSignal }): Promise<OperationOutput<N>>`；失败抛出 `WorkbenchError`（携带 `APIError` 字段与 `traceId`）
- `subscribeEvents(onEvent: (e: TaggedEvent) => void, fromSeq?: number): () => void`；React Query 缓存只由事件失效，无定时轮询
- `mediaUrl(variant: "blob" | "thumb" | "mask", sha256: string): string`
- `useHostStatus(): HostStatus`；`starting` 显示启动画面，`failed` 显示按错误码区分的失败界面（`DATA_DIR_LOCKED`、`DATA_DIR_UNUSABLE`、`DATA_SCHEMA_MISMATCH`、`HOST_BOOT`）
- 剪贴板、打开外部链接、打开本地路径改用 Wails 运行时；截图取色若台账保留，经新增操作 `system.screenshot`（隐藏）在 Go 侧实现

- [ ] **Step 1:** 先实现 `infra/` 五个模块与其测试（`ipc.test.ts` 用 `@wailsio/runtime` 的测试替身替代进程边界）。
- [ ] **Step 2:** 删除旧调用层与 Tauri 依赖。
- [ ] **Step 3:** 运行 `pnpm --filter comfy-workbench-desktop exec tsc --noEmit`，把错误按文件统计写入提交说明作为待改清单。
- [ ] **Step 4:** 逐文件改到新调用层，直到 `tsc` 零错误；每改完一个领域运行该领域测试。
- [ ] **Step 5:** 运行 `knip`，删除全部未使用的依赖、导出与文件，直到零报告。
- [ ] **Step 6:** `uv run --no-sync python scripts/verify_repo.py desktop contracts` 全绿。
- [ ] **Step 7: 提交** — `git commit -m "refactor(desktop): compiler-driven switch to generated IPC layer"`

### Task 3: 前端依赖清点

**Files:**
- Modify: `apps/desktop/package.json`、`packages/protocol/package.json`、`pnpm-workspace.yaml`、`pnpm-lock.yaml`

- [ ] **Step 1:** `pnpm outdated -r`，把全部依赖升级到最新稳定版；有破坏性变更的逐个阅读迁移说明并修改调用处。
- [ ] **Step 2:** 删除 `pnpm-lock.yaml` 后重新安装，`verify_repo.py desktop` 全绿。
- [ ] **Step 3:** 提交说明列出升级、删除的依赖与修改的调用处。
- [ ] **Step 4: 提交** — `git commit -m "build(desktop): dependency inventory and upgrade"`

### Task 4: 构建、启动与交付物门禁改为 Go 与 Wails

**Files:**
- Modify: `scripts/launch.py`、`scripts/build_windows_portable.py`、`scripts/verify_artifact.py`、`scripts/verify_repo.py`、`studio.cmd`、`studio.sh`、`bootstrap.cmd`、`bootstrap.sh`、`justfile`、`.github/workflows/ci.yml`

**Interfaces:**
- 便携包内容：`Comfy Workbench.exe`（Wails）、`workbench.exe`（命令行与 `workbench host`）、`runtime/python`、`manifest.toml`、`config/registry.toml`、`workflows/`、`data/`、`custom_nodes/` 中的内置节点；包名 `Comfy-Workbench-<构建号>-windows-x64.zip`；两个可执行文件都以 `-ldflags -X` 注入构建号
- `verify_artifact.launch_and_probe`：分两段。无界面段：从产物目录运行 `workbench.exe host --data-dir <tmp>`，发起 `auth login --owner` 并向宿主标准输入写 `y`，执行 `status --json`、`asset import` 一张合成图片、`diag show`，再向宿主发送中断信号，10 秒内以 0 退出。桌面段：在未启动任何宿主的状态下直接从产物目录执行 `workbench.exe status --json --data-dir <tmp2>`，验证命令行自动以 `--background` 拉起同目录桌面程序并在超时内返回 `ready`，确认诊断流存在，再以非强制方式结束后台桌面进程并等待其退出（窗口关闭与托盘驻留路径由界面冒烟覆盖）
- `verify_repo.py`：删除 `rust`、`tauri`、`hygiene` 中的 Rust 检查；`go`、`contracts`、`desktop`、`py-worker`、`prompt-ide`、`scripts`、`ledger`、`loc` 进入默认全量

- [ ] **Step 1–2:** 修改并运行 `uv run --no-sync python scripts/verify_artifact.py --build` 通过。
- [ ] **Step 3: 提交** — `git commit -m "build: Go and Wails build, launch and artifact gate"`

### Task 5: 真实桌面界面冒烟

**Files:**
- Create: `apps/desktop/tests/ui/{playwright.config.ts,harness.ts,smoke.spec.ts}`
- Modify: `scripts/verify_repo.py`（新增 `ui` 范围，不在默认全量）

**Interfaces:**
- 工具：构建桌面程序，以临时数据目录与环境变量 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<随机端口>` 启动，Playwright `chromium.connectOverCDP` 连接真实窗口；ComfyUI 使用 `tests/sim/fake_local_comfy.py`
- 场景（只断言用户能看到的结果）：宿主就绪后进入 Studio；新建合集与场景；提交生成后看到进度并在画廊中出现产出；打开 LoRA、视觉、算力页面不出现失败卡片；修改一项设置后重启仍保留；先运行 `workbench host` 占用数据目录再打开桌面程序，看到数据目录被占用的失败界面；有运行中作业时关闭窗口仍可通过 `workbench status --json` 观测到宿主驻留运行，作业结束后退出清理完毕
- 目标耗时不超过 90 秒

- [ ] **Step 1–2:** 实现并运行 `uv run --no-sync python scripts/verify_repo.py ui` 通过。
- [ ] **Step 3: 提交** — `git commit -m "test(ui): real desktop smoke over WebView2 CDP"`

### Task 6: 删除 Rust 与旧产物

**Files:**
- Delete: 文件结构表中的删除项；`tests/test_architecture_boundaries.py` 中只针对 Rust 的规则
- Modify: `AGENTS.md`、`INDEX.md`、`README.md`、`GLOSSARY.md`、`docs/architecture.md`、`docs/agent-workflow.md`（全部改写为 Go 与 Wails 的当前事实）、`tools/loc-budget.toml`（加入 Python 与测试区域）

- [ ] **Step 1:** 删除并运行 `uv run --no-sync python scripts/verify_repo.py` 与 `verify_repo.py smoke artifact ui`，全部通过。
- [ ] **Step 2:** `git ls-files '*.rs' 'Cargo.*' 'rust-toolchain*'` 输出为空。
- [ ] **Step 3:** `scripts/loc.py --budget` 通过；`desktop` 区域台账条目的 `ops` 全部存在。
- [ ] **Step 4: 提交** — `git commit -m "chore: remove Rust implementation and legacy transports"`
