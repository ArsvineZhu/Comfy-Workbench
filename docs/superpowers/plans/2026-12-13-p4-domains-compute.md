# 计划 4：领域切片二 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 实现模型与预热分层、算力与 Colab、视觉与内容安全、LoRA 训练四个领域，以及 Python 视觉 Worker 与 Colab Worker 的适配器；修正台账中这些区域的已知缺陷。

**Architecture:** 同计划 3 的切片流程与包结构。Python Worker 经 `internal/adapter/visionworker` 与 `internal/adapter/colab` 访问，Worker 不持有任何已注册配置项的默认值，所需参数随请求提供。Colab 在语言边界只留一侧：Python Worker 执行 SDK 调用、远端部署与远端脚本；Go 只提交作业、维护会话状态与 SSH 隧道。领域依赖：`compute → models`、`vision → assets、models`、`training → assets、vision、compute、models`；跨领域调用使用消费方定义的接口，由宿主装配。

**Tech Stack:** Go；`golang.org/x/crypto/ssh`（隧道与密钥，取代 `ssh` 与 `ssh-keygen` 子进程）；Python 3.14（Worker 协议调整）。

**Spec:** [路线图](2026-12-13-roadmap.md)；台账区域 `models`、`compute`、`vision`、`training`；[计划 3](2026-12-13-p3-domains-core.md) 的切片流程；[架构审计与整改方案](../../architecture-refactor-plan.md) P1-2、P1-4 与附录配置清单的“内容安全与视觉”“LoRA 训练”“算力与 Colab”。

## Global Constraints

- 路线图的全局约束与计划 3 的切片流程全部适用。
- Python 侧改动只限：请求参数改为必填并删除对应默认值与模块常量；`$/progress`、`$/output`、`$/log` 三条通道分离；Colab 编排从 Go 侧收归到 Colab Worker；远端脚本从启动时写入的 `workbench_tuning.json` 读取参数。
- 本计划新增 Go 代码不超过 11,000 行；与计划 3 合计不超过 20,000 行。
- 不运行真实 Colab 会话；Colab 相关测试使用 `tests/sim/` 中的模拟 Colab Worker。

## Review Focus

- 视觉模型未安装：所有未判定图片默认遮挡，快速筛查照常给出初判，界面与命令行提示“安装模型”。
- 训练进行中 Colab 会话断开：作业转为中断，保留已同步的检查点信息，用户可以重新连接后继续或放弃。
- 本机没有可用 GPU：本地 ComfyUI 启动失败时给出明确原因，视觉推理自动回退 CPU。
- 预热配置中同一模型同时被“必需”和“可选”引用：按必需处理且只下载一次。
- 用户把 NSFW 强度调到极端值：判定立即按新值执行，界面不阻止但显示当前值的含义。

---

## File Structure

| 路径 | 职责 |
| --- | --- |
| `internal/adapter/visionworker/` | 视觉与 CV Worker 进程池、空闲回收、请求参数组装 |
| `internal/adapter/colab/` | Colab Worker 客户端：会话分配、部署、同步、远端执行、释放 |
| `internal/domain/models/` | 清单、库存、校验、断点下载、预热配置与分层 |
| `internal/domain/compute/` | 本地与外部实例、Colab 会话、SSH 隧道、预检、内置节点同步、活跃实例 |
| `internal/domain/vision/` | 打标、色板、角色配色、水印候选与区域、快速筛查、精扫判定、扫描队列、云端视觉 |
| `internal/domain/training/` | LoRA 工程与条目、标注、快捷标签、审计、色彩校准、数据集准备、训练计划与运行 |
| `python/workbench_worker/**` | 协议与参数调整 |
| `data/vision/nsfw_keywords.txt`、`data/training/{night_tags.txt,sunset_tags.txt}` | 可编辑词表 |

---

### Task 1: 模型与预热分层

**Files:**
- Create: `internal/domain/models/{module.go,manifest.go,inventory.go,download.go,profiles.go,schema.go}`
- Test: `tests/kernel/domain/models/`、`tests/e2e/models_test.go`

**Interfaces:**
- 唯一的模型与预热配置来源：`manifest.toml` 的模型条目与预热配置；算力与训练都只通过本包的 `Profiles` 接口取模型集合（修正台账中“算力与 LoRA 训练各管一套模型配置”）
- 分层：`Required`、`StyleLora`、`CharacterLora`、`OptionalExtra`；`ResolveProfile(name string, include []Tier, extras []string) ([]ModelRef, error)` 去重，同一模型多处引用时按最高层级计
- 作业种类：`models.install`（`Network`，令牌发起时为受保护操作）
- 操作：`model.list`、`model.verify`、`model.install`、`model.warmup`（按分层预热到目标实例）、`compute.profile.list|view|set`
- 表：`remote_model_catalogs`（Derived）
- 模型固有参数（PixAI 输入边长 1008 与标签数 30877、U²-Net 输入边长 320）写入 `manifest.toml` 对应条目

- [ ] **Step 1–5:** 按切片流程执行；不变量测试覆盖分层去重与重复引用；端到端覆盖校验损坏文件被识别、下载中断后续传。
- [ ] **Step 6: 提交** — `git commit -m "feat(models): single model and profile source with tiered warmup"`

### Task 2: 算力与 Colab

**Files:**
- Create: `internal/adapter/colab/{client.go,types.go}`、`internal/domain/compute/{module.go,local.go,external.go,colab.go,tunnel.go,preflight.go,sync.go,schema.go}`
- Modify: `python/workbench_worker/colab/**`（编排收归、参数从请求与 `workbench_tuning.json` 读取）、远端脚本以 `embed` 打包
- Test: `tests/kernel/domain/compute/`、`tests/e2e/compute_test.go`

**Interfaces:**
- 导出给其他领域：`ActiveTarget(ctx context.Context) (Target, error)`（计划 3 中消费方接口的实现）、`Submit(ctx context.Context, script RemoteScript, j *work.Job) error`（训练用）
- 作业种类：`compute.local.start`（`LocalCPU`）、`compute.colab.up`（`RemoteSession`，令牌发起时受保护）、`compute.colab.sync`、`compute.colab.down`
- SSH：Go 生成 ed25519 密钥对（私钥存钥匙串），隧道用 `x/crypto/ssh` 建立并在会话期间作为宿主服务保持；断线按 `compute.tunnel.*` 退避重连；429 恢复次数来自配置
- 操作：`compute.status`、`compute.start`、`compute.stop`、`compute.instances`、`compute.select`、`compute.preflight`、`compute.sync`、`compute.colab.login`、`compute.colab.logout`、`compute.colab.share`
- 表：`compute_sessions`（Working，取代通用 `runtime_state` 中的 `compute.*` 键）
- 配置：附录“算力与 Colab”全部键，以及原 `config/settings.json` 中的 `compute.*` 偏好（`computeTarget`、`visionCompute`、`defaultGpu`、`defaultStageProfile`、`defaultStageInclude`、`defaultStageDriveLoras`）与 `compute.local.{host,port}`、`compute.healthProbeTimeout`

- [ ] **Step 1–5:** 按切片流程执行；端到端用模拟 Colab Worker 覆盖：令牌启动 Colab 进入待批准、批准后会话就绪并注册实例、隧道断开后自动重连、停止后实例注销、本机无可用 GPU 启动本地 ComfyUI 失败时给出明确原因。
- [ ] **Step 6: 提交** — `git commit -m "feat(compute): local, external and Colab sessions with native SSH tunnel"`

### Task 3: 视觉与内容安全

**Files:**
- Create: `internal/adapter/visionworker/{pool.go,requests.go}`、`internal/domain/vision/{module.go,analyze.go,fastscreen.go,verdict.go,scan.go,watermark.go,colors.go,cloud.go,schema.go,snapshot.go}`、`data/vision/nsfw_keywords.txt`
- Modify: `python/workbench_worker/{vision_worker.py,cv_worker.py,vision/*.py,colab/cloud_vision.py}`、`scripts/smoke_vision.py`（传入必填阈值参数，默认值从 `config/registry.toml` 读取）
- Test: `tests/kernel/domain/vision/`、`tests/e2e/vision_test.go`、`tests/e2e/vision_smoke_test.go`（构建标签 `smoke`）、`python/tests/test_worker_params.py`、`tests/test_architecture_boundaries.py`（增加 Python AST 校验：Worker 不为已注册键定义默认数值）

**Interfaces:**
- 快速筛查与精扫判定是纯函数：`FastScreen(img image.Image, t FastThresholds) Verdict`、`Judge(tags []Tag, t JudgeThresholds) Verdict`；阈值结构由调用方从配置快照取出
- 判定合成规则（修正台账中“模型未就绪时不遮挡”）：没有任何判定时为 `Unknown`，界面默认遮挡；快速筛查不依赖模型、导入后立即执行；精扫可用时覆盖快速筛查；手动覆盖优先于一切
- 作业种类：`vision.scan`（`LocalCPU`，Worker 自行选择 DirectML 或 CPU）、`vision.analyze`
- 操作：`asset.analyze`、`asset.nsfw.set`（手动覆盖）、`asset.nsfw.evaluate`（新增：读取用户提供的标注 CSV，输出当前阈值下的查准率与查全率，供用户自行校准；不读取除标注所列之外的图片）、`asset.watermark.save`（可提案）、`asset.watermark.dismiss`、`asset.colors`
- Worker 请求参数必填：`vision.tag{rawThreshold, generalThreshold}`、`vision.detect_watermarks{confidenceMin, maxRegions}`、`cv.extract_character_colors{maxColors, familyThreshold, jnd}`；缺失返回参数错误
- 表：`asset_tags`、`asset_palettes`、`asset_character_colors`、`asset_watermark_candidates`、`media_nsfw_cache`（Derived），`asset_watermark_regions`（User）
- 配置：附录“内容安全与视觉”全部键；关键词词表路径 `vision.nsfw.keywordsFile`
- 宿主级冒烟：`vision_smoke_test.go` 用 `.cache/smoke-data` 中已安装的模型经命令行执行 `asset import` 与 `asset analyze`，断言标签、色板与判定存在；`verify_repo.py smoke` 同时运行它与计划 1 的 Worker 级冒烟

- [ ] **Step 1–5:** 按切片流程执行；不变量测试覆盖：调高明确阈值使临界样本降为暗示、极端阈值立即生效、快速筛查使用传入的肤色比例阈值、无判定时为 `Unknown`、手动覆盖优先、无 GPU 环境视觉推理自动回退 CPU。
- [ ] **Step 6: 提交** — `git commit -m "feat(vision): fail-closed content safety, registered thresholds and worker params"`

### Task 4: LoRA 训练

**Files:**
- Create: `internal/domain/training/{module.go,projects.go,items.go,captions.go,quicktags.go,audit.go,calibration.go,prepare.go,plan.go,run.go,schema.go,snapshot.go}`、`data/training/{night_tags.txt,sunset_tags.txt}`
- Modify: `python/workbench_worker/colab/remote/{setup_train_env.py,run_train.py}`（参数来源）、`custom_nodes/ComfyUI-Prompt-IDE/prompt_ide/color_profiles.py`（删除 `version != 1` 检查与对应文档注释，并更新其测试以 `verify_repo.py prompt-ide` 验证）
- Test: `tests/kernel/domain/training/`、`tests/e2e/training_test.go`

**Interfaces:**
- 审计结果只含码与参数：`AuditFinding{Code AuditCode; Params map[string]any}`，文案在界面
- 色彩校准：CIE Lab 常数为代码常量（登记于 `tools/archgate/allow.toml`），判定阈值注册为 `lora.calibration.*`，夜景与日落标签来自词表文件
- 训练：`training.run` 作业（`RemoteSession`，受保护），经 `compute.Submit` 运行远端训练脚本；进度解析头尾行数来自配置；模型集合经 `models.Profiles` 取得
- 操作：`lora.list|view|create|edit|audit|calibrate|prepare|train|watch|baseModels`、`lora.item.list|add|remove|caption`
- 可提案：`lora.edit`、`lora.item.add`、`lora.item.remove`、`lora.item.caption`；快照器按 `loraProject` 资源保存工程配置与条目标注
- 表：`lora_projects`、`lora_project_items`（User）
- 配置：附录“LoRA 训练”全部键

- [ ] **Step 1–5:** 按切片流程执行；端到端覆盖：令牌修改标注生成提案、所有者合并后标注变化、撤销恢复；审计告警数随 `lora.audit.minShortSideWarn` 变化；训练在模拟 Colab 上完成并产出权重记录；训练中途 Colab 会话断开时作业转为 `interrupted` 且保留已同步检查点信息。
- [ ] **Step 6: 账目** — `scripts/loc.py --budget` 通过。
- [ ] **Step 7: 提交** — `git commit -m "feat(training): LoRA projects, audit, calibration and remote training"`
