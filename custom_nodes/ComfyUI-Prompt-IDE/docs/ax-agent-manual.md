# Prompt IDE AX 模式 Agent 操作手册

本文档面向通过 HTTP/WebSocket 桥接或页面内 API 接入 ComfyUI Prompt IDE 的外部 Agent，规范探测、读写、脱敏校验、错误恢复与撤销收尾的标准流程。

---

## 1. 模式启用与接入架构

### 1.1 启动与打开 AX 模式

用户需先打开包含 Prompt IDE 节点的 ComfyUI 页面（应用模式、节点图侧栏或扩大编辑器均可）或前端开发预览页，再通过以下任一方式启用 AX 模式：

- UI 操作：点击编辑器头部 **更多编辑操作（`…`）→ Agent 模式 (AX)**。
- URL 参数：访问 `http://<host>:<port>/?agent=1`（开发预览或页面挂载时自动进入受限协作）。
- 页面内调用：`window.__PROMPT_IDE_AGENT__.setAgentMode(true)`。

启用后编辑区顶部出现 **Agent 协作控制条**，前端通过 `WebSocket /prompt-ide/ax/ws` 注册会话到 ComfyUI 服务端 `AxBridgeHub`，默认处于 **AX 受限协作（`restricted`）**。

### 1.2 双通道接入方式

| 接入通道 | 适用 Agent | 入口地址 / 全局对象 | 说明 |
| --- | --- | --- | --- |
| 服务端 HTTP 桥接 | CLI / 终端 Agent / 外部脚本 | `http://127.0.0.1:<port>/prompt-ide/ax/*` | 由后端经 WebSocket RPC 转发给活跃浏览器标签页，并发放脱敏后的历史运行与作品数据 |
| 页面内 JS Bridge | Playwright / 浏览器扩展 Agent | `window.__PROMPT_IDE_AGENT__` | 直接调用已挂载编辑器的同步/异步接口，并可结合 `data-ax-region` 定位界面元素 |

> **硬性边界**：受限模式下，外部 Agent 不得直接读取 ComfyUI 磁盘上的 `user/prompt-ide/`（含 `works/`、`runs/`、`ax-policy.json`）或绕过 `/prompt-ide/ax/*` 访问宿主 `/prompt-ide/library/*` 与 `/view` 图片接口。所有状态、历史和作品读写必须通过 AX 接口完成。

---

## 2. 端口探测与多会话路由

### 2.1 前置探测清单

在执行任何读取或编辑前，按顺序探测：

1. 确定 ComfyUI 服务端口（常规默认 `8188`，本地并行测试或隧道映射可能为 `8189` 等）。
2. 请求 `GET /prompt-ide/ax/status`，确认以下字段均满足：
   - `ok === true`
   - `data.enabled === true`（`accessMode !== "off"`）
   - `data.connectedSessions >= 1` 且 `data.activeSessionId` 非空（说明已有浏览器标签页在线挂载并连上桥接）。
3. 核对 `data.accessMode`（`"restricted"` 或 `"full-access"`）与 `data.imageAccess`（布尔值）。

`GET /prompt-ide/ax/status` 示例返回：

```json
{
  "ok": true,
  "data": {
    "enabled": true,
    "accessMode": "restricted",
    "imageAccess": false,
    "redaction": {
      "enabled": true,
      "alwaysRedactNsfw": true,
      "patternCount": 2,
      "redactModelTriggers": false,
      "nsfwCatalog": {
        "loaded": true,
        "tagCount": 4600,
        "sources": ["tags_enhanced.csv", "tags-C35in0YM.json"]
      }
    },
    "connectedSessions": 1,
    "activeSessionId": "a606db3d-5dfa-4277-8fc7-dc148d1d7a9b",
    "endpoints": {
      "state": "/prompt-ide/ax/state",
      "yaml": "/prompt-ide/ax/yaml",
      "command": "/prompt-ide/ax/command",
      "undo": "/prompt-ide/ax/undo",
      "redo": "/prompt-ide/ax/redo",
      "save": "/prompt-ide/ax/save",
      "selectGroup": "/prompt-ide/ax/select-group",
      "importYaml": "/prompt-ide/ax/import-yaml",
      "works": "/prompt-ide/ax/works",
      "runs": "/prompt-ide/ax/runs",
      "image": "/prompt-ide/ax/image"
    }
  }
}
```

### 2.2 多标签页路由与超时降级

- 服务端默认把 RPC 发往 `activeSessionId`（最近注册或最近推送 `state-update` 的浏览器标签页）。
- 需要锁定特定标签页时，为所有带 RPC 的 HTTP 请求附加查询参数 `?sessionId=<activeSessionId>`（支持 `state`、`yaml`、`command`、`undo`、`redo`、`save`、`select-group`、`import-yaml`）。
- 每次 WebSocket RPC 默认超时为 **10 秒**。仅当调用 `GET /state` 发生 `RPC_TIMEOUT`（504）且该会话此前缓存过同策略下的快照时，服务端才回退返回缓存状态；其余写操作超时直接返回 504 `RPC_TIMEOUT`。

---

## 3. 访问权限、脱敏规则与锁语义

### 3.1 三档访问模式对比

| 模式 `accessMode` | 开启条件与生命周期 | 文本与结构脱敏 | 图片读取与工作流图字段 | 受保护节点写入权限 |
| --- | --- | --- | --- | --- |
| `off` | 未开启或用户点 **退出 AX** | 拒绝一切读写（403 `AX_DISABLED`） | 全部拒绝 | 全部拒绝 |
| `restricted` | 默认开启档位；页面刷新或最后一个客户端断连时强制回落到此档 | 显式保密、用户正则、触发词（按需）与 Tag 库 NSFW 词条全部替换为 `[REDACTED]`，`sourceMap` 置空 | `GET /image` 返回 403；参考绑定 `label` 与运行图文件名替换为 `[REDACTED IMAGE]` | 禁止修改、重排、删除或撤销跨保密或 NSFW 节点的历史步骤（403 `REDACTED_TARGET`） |
| `full-access` | 仅限用户主动点击 **开启完全访问**；内存中生效，不跨重启保留 | 开放用户显式保密/正则/触发词原文，但 **Tag 库 NSFW 词条及子串仍始终遮盖为 `[REDACTED]`** | `imageAccess: true`，允许 `GET /image` 读取白名单目录图片 | 允许操作非 NSFW 保密节点；`set-redacted` 与命中 NSFW 词库的节点仍返回 `403 REDACTED_TARGET` |

### 3.2 `Tag [REDACTED]`、`[REDACTED IMAGE]` 与 Tag 库 NSFW 遮盖

以下来源分为“全模式强制生效”与“受限模式生效”两层：

1. **Tag 库 NSFW 词条与子串（`alwaysRedactNsfw: true`，`restricted` 与 `full-access` 均强制生效）**：
   - 数据来源直接读取本地 Tag 库，优先加载 `user/prompt-ide/integrations/semantic/data/origin_database/tags_enhanced.csv`（GB18030 编码）的 `nsfw` 列，过滤通用分类（`category === "0"` 或无分类，避免误伤角色名/作品名，如 `ganyu_(genshin_impact)`、`fate/stay_night`），并从随包通用词典（`web/assets/tags-*.json` / `data/tags/danbooru.csv`）补充等价英文别名。
   - 用户也可在 `user/prompt-ide/tags/*.csv` 中放置带 `nsfw` 列的 CSV 进行覆盖或扩充：`nsfw=1` 增加拦截词条，`nsfw=0` 取消误报标记（例如将默认偏保守的 `pov`、`choker` 等标记为 `0`）；未纳入通用 Danbooru 词库的自定义触发词或俚语亦可在此补充 `nsfw=1`。
   - 匹配引擎兼顾词串与无冲突子串安全：数值或符号短标签（如 `69`）仅全词或外层权重剥离后精确匹配（匹配 `(69:1.2)`，不误伤 `(1girl:0.69)`）；经全量 SFW 词库校验证明无构词冲突的长单词按子串匹配（覆盖如 `pussylips`、`hugebreasts` 等连写变体）；短单词（如 `ass`、`pee`、`loli`、`cum`）及多词短语按词边界匹配，避免误伤 `glasses`、`speech_bubble`、`gothic_lolita`、`dark-skinned_female`。
   - 无论用户是否开启 `full-access` 或关闭自定义保护，服务端与前端都会持续将命中词条、子串、`opaque` 片段子项及分组备注替换为 `[REDACTED]`，并在 `/state`、`/yaml`、`/works/{id}`、`/runs/{id}`、`/command`、`/save`、`/import-yaml` 与 `undo`/`redo` 中维持保护与 `403 REDACTED_TARGET` 拦截。
2. **显式保密标记（仅受限模式）**：节点上的 `redacted: true`（支持在 `block`、`group`、`run`、`item` 任意层级标记，父级保密会向所有子孙节点继承）。
3. **自定义关键词与正则规则（仅受限模式）**：用户在控制条 **脱敏规则** 中配置并持久化到 `user/prompt-ide/ax-policy.json` 的规则。纯文本不区分大小写且把 `_` 视作空格等价匹配；`/pattern/flags` 形式支持 `i` / `m` / `s`（前端同步支持 `u`）。若分词的 `opaque` 片段包含多个逗号/分号/换行子项，仅把命中的子项替换为 `[REDACTED]`。
4. **模型触发词开关（仅受限模式）**：当 `redactModelTriggers === true` 时，自动将标题属于触发词分组（如 `模型触发`、`触发词与主体` 或含 `触发词`）、分类 key 为 `model-triggers` / `subject` 的分组，以及 `origin.kind === "model-trigger"` 的片段或词条全部脱敏。
5. **图片隐私保护（仅受限模式）**：
   - `GET /state` 中 `workflowTargets` 里 `role === "reference"` 的目标 `label` 改为 `[REDACTED IMAGE]`。
   - `Document.references` 与 `Asset.references` 中 `kind === "image"` 的 `id`、`name`、`fileName` 改为 `[REDACTED IMAGE]`。
   - `GET /runs` 列表仅保留 `outputs` 占位对象 `{"nodeExecutionId", "redacted": true, "kind": "image"}`。
   - `GET /runs/{id}` 中隐藏 `outputs` 详情、移除 `workflow.extra.prompt_ide`、并将主图及子图 `LoadImage*` 节点的 `widgets_values`、`widgets_values_named`、`properties` 及其嵌套字段和 `submittedPrompt`/`normalizedPrompt`/`actualPrompt` 中的图片引用统一替换为 `[REDACTED IMAGE]`。

此外，`GET /state`、`GET /yaml`、`GET /works/{id}`、`GET /runs/{id}` 以及 `POST /command`（`data.change.document`）、`POST /save`（`StoredWork` 与冲突时的 `error.details.current`）、`POST /import-yaml` 均在前后端双端执行对应模式下的脱敏与 NSFW 遮盖。`GET /state` 中 `redaction` 附带 `alwaysRedactNsfw`、`nsfwCatalogLoaded`、`nsfwTagCount` 状态标识，分组保留 `tokenCount` 与真实词数估算 `approxPositiveTokens` / `approxNegativeTokens`，诊断信息若触及受保护目标会被重写为 `"重复描述：[REDACTED]"`、`"正负两侧都有：[REDACTED]"` 或通用提示。

### 3.3 `locked` 与 `redacted` 的协作规范

必须严格区分这两种保护机制：

- **`locked`（防用户误改，允许 Agent 协作解锁）**：例如 `模型触发`、`画质与色调`、`人物锚定` 等常用分组在工作流里常默认设为 `locked: true`。直接对锁定分组发送词条或启用编辑会返回 `409 LOCKED_TARGET`。因为锁定仅用于避免人工误触，**外部 Agent 在任务需要修改且目标不包含保密或 NSFW 内容时，可以先发送 `set-locked` 将 `locked` 设为 `false`，完成编辑后视需要再恢复为 `true`**。
- **`redacted` 与 NSFW 防护（只读边界，命中 NSFW 时全模式强制只读）**：一旦分组、片段或词条显示 `redacted: true` 或 `raw === "[REDACTED]"`，在对应生效策略下禁止对其进行任何修改、移动、删除、启停、加解锁、整段覆盖或撤销重做；其中 Tag 库 NSFW 词条在 `full-access` 下同样保持遮盖与只读，且 **`set-redacted` 在任何访问模式下都禁止外部调用**（始终返回 `403 REDACTED_TARGET`）。

---

## 4. HTTP 与 WebSocket API 参考

所有 HTTP 接口成功返回 `{"ok": true, "data": ...}`，失败返回 `{"ok": false, "error": {"code": "...", "message": "...", "retryable": false, "details": ...}}`。

### 4.1 端点总览

| 方法与路径 | 查询参数 / 请求体 | 关键返回值 | 权限与脱敏说明 |
| --- | --- | --- | --- |
| `GET /prompt-ide/ax/status` | 无 | `enabled`, `accessMode`, `imageAccess`, `redaction`, `connectedSessions`, `activeSessionId`, `endpoints` | `off` 模式亦可调用，用于连接探活 |
| `GET /prompt-ide/ax/state` | `?sessionId=` | 完整 `AgentStateSnapshot` JSON | 需 `enabled`；受限模式下返回脱敏快照，超时可回退缓存 |
| `GET /prompt-ide/ax/yaml` | `?sessionId=` | `{"yaml": "..."}` | 需 `enabled`；受限模式下输出已替换 `[REDACTED]` 的完整文档 YAML |
| `POST /prompt-ide/ax/select-group` | `?sessionId=`<br>`{"groupId": "...", "polarity"?: "positive" \| "negative"}` | `{"ok": true}` | 切换编辑器聚焦分组与正反侧；不存在时返回 `404 TARGET_MISSING` |
| `POST /prompt-ide/ax/command` | `?sessionId=`<br>`{"command": EditCommand}` | `{"ok": true, "change": {"document", "changed", "affected", "focus"?}}` | 核心结构化编辑入口；受限模式下拦截保密目标并将返回 `document` 脱敏 |
| `POST /prompt-ide/ax/undo` | `?sessionId=` | `{"ok": true, "changed": boolean}` | 撤销一步；若涉及保密历史差异则在受限模式下返回 `403 REDACTED_TARGET` |
| `POST /prompt-ide/ax/redo` | `?sessionId=` | `{"ok": true, "changed": boolean}` | 重做一步；保密检查与撤销相同 |
| `POST /prompt-ide/ax/save` | `?sessionId=` | `StoredWork`（含 `revision`, `updatedAt`, `freeze`） | 保存到作品库（不保存 ComfyUI 工作流 JSON）；双端在受限模式下对成功及 `409 REVISION_MISMATCH` 的 `current` 脱敏 |
| `POST /prompt-ide/ax/import-yaml` | `?sessionId=`<br>`{"yaml": "...", "mode"?: "replace" \| "new"}` | `replace`: `EditResult`；`new`: `{"ok": true, "workId"}` | 默认 `mode: "replace"`；当前作品含保密项时受限模式禁止 `replace`（403）。`new` 会切换当前打开作品 |
| `GET /prompt-ide/ax/works` | `?limit=50&cursor=&q=` | `{"items": WorkSummary[], "nextCursor", "unreadable"}` | `limit` 上限 200，仅返回摘要（`id`, `title`, `revision`, `updatedAt`） |
| `GET /prompt-ide/ax/works/{id}` | 无 | `StoredWork` | 受限模式下对 `freeze` 文档与正负面编译结果脱敏并清空 `sourceMap` |
| `GET /prompt-ide/ax/runs` | `?limit=50&cursor=` | `{"items": RunSummary[], "nextCursor", "unreadable"}` | `limit` 上限 100；受限模式下 `outputs` 脱敏为 `redacted: true` 占位 |
| `GET /prompt-ide/ax/runs/{id}` | 无 | `RunRecord` 详情 | 受限模式下全面脱敏文档、Prompt 映射、工作流/子图节点文字与图片引用 |
| `GET /prompt-ide/ax/image` | `?type=output\|input\|temp&subfolder=&filename=` | 图片二进制流 | 仅 `full-access` 允许；其余返回 `403 IMAGE_ACCESS_DENIED`。支持 `.png/.jpg/.jpeg/.webp/.gif`，严控路径越界 |
| `WS /prompt-ide/ax/ws` | WebSocket 长连接 | `welcome` / `rpc` 下行帧 | 供前端桥接客户端内部使用，外部 Agent 应走 HTTP 端口 |

### 4.2 `GET /prompt-ide/ax/state` 快照结构

调用 `GET /prompt-ide/ax/state` 后最常用的字段位置：

- **作品与编辑器光标**：`workId`、`title`、`dirty`（相对已保存作品是否有未存变更）、`tab`（`"editor" | "search" | "assets" | "history"`）、`activeBlockId`（`instanceId` 常用来源）、`activeGroupId`、`side`（`"positive" | "negative"`）、`selection`、`binding`（`{"workflowId", "nodeLocatorId"}`）。
- **编译输出与诊断**：`positive`、`negative`（均为受限脱敏后的最终文本）、`diagnostics`（结构 `{ "code", "severity", "message" }` 数组）。
- **分组清单 `groups[]`**：每项包含 `id`、`blockId`、`blockLabel`、`title`、`note?`、`enabled`、`locked`、`redacted`、`redactedItemCount`、`positive`、`negative`、`tokenCount`、`approxPositiveTokens`、`approxNegativeTokens` 以及 `items: { positive: AgentItemSummary[], negative: AgentItemSummary[] }`。每条 `AgentItemSummary` 含有 `{ "id", "runId", "raw", "enabled", "locked", "redacted", "approxTokens" }`。
- **工作流绑定槽位 `workflowTargets[]`**：每项包含 `{ "key", "role", "label", "expectedNodeType", "inputName" }`。注意若需把工作流切到对应图片，受限模式下无法读取真实图名。

---

## 5. `EditCommand` 全量操作参考

### 5.1 七种定位器结构（注意 `kind` 字段差异）

下表严格对应契约定义。**注意：`ItemLocator`、`RunLocator`、`InsertTarget` 与 `MoveGroupCommand.target` 都不含 `kind` 字段；带 `kind` 会被 TypeScript/契约或服务端拒绝**。

| 定位器类型 | 必填字段 | 使用场景 |
| --- | --- | --- |
| `BlockLocator`（无 `kind`） | `{"instanceId": "..."}` | `move-block.instanceId`、`replace-preset.instanceId`、`insert-group.instanceId` |
| `GroupLocator`（无 `kind`） | `{"instanceId": "...", "groupId": "..."}` | `move-group.target` |
| `ItemLocator`（无 `kind`） | `{"instanceId": "...", "groupId": "...", "polarity": "positive"\|"negative", "runId": "...", "itemId": "..."}` | `set-weight.target`、`move-item.source` |
| `RunLocator`（无 `kind`） | `{"instanceId": "...", "groupId": "...", "polarity": "positive"\|"negative", "runId": "..."}` | `split-raw-run.target` |
| `InsertTarget`（无 `kind`） | `{"instanceId": "...", "groupId": "...", "polarity": "positive"\|"negative", "runId": "...\|null", "afterItemId": "...\|null"}` | `insert-items.target`、`move-item.target`（`runId: null` 时 `afterItemId` 必须为 `null`，表示追加到侧末尾新建 `TokenRun`） |
| `EditableLocator`（带 `kind`） | `{"kind": "item", ...ItemLocator}` 或 `{"kind": "opaque-run", ...RunLocator}` | `edit-raw.target` |
| `NodeLocator`（带 `kind`） | `kind` 取 `"block" \| "group" \| "lane" \| "run" \| "item"` 并附对应层级 ID | `set-enabled`、`set-locked`（禁用 `"lane"`）、`set-redacted`（禁用 `"lane"`）、`remove`（禁用 `"lane"`）、`reset-override`（禁用 `"lane"`） |

### 5.2 全部 17 种指令载荷示例

#### A. 词条与文本片段编辑

1. **`insert-items`**：向指定侧插入一个或多个词条。

```json
{
  "command": {
    "type": "insert-items",
    "target": {
      "instanceId": "<blockId>",
      "groupId": "<groupId>",
      "polarity": "positive",
      "runId": null,
      "afterItemId": null
    },
    "items": [
      { "raw": "bright sunlight", "origin": { "kind": "manual" } }
    ]
  }
}
```

2. **`edit-raw`**：修改单个词条或未拆分 `opaque` 片段原文。

```json
{
  "command": {
    "type": "edit-raw",
    "target": {
      "kind": "item",
      "instanceId": "<blockId>",
      "groupId": "<groupId>",
      "polarity": "positive",
      "runId": "<runId>",
      "itemId": "<itemId>"
    },
    "raw": "warm lighting"
  }
}
```

3. **`set-weight`**：调整词条权重。`mode: "wrap"` 为整体包裹 `(<raw>:<value>)`；`mode: "edit-outer"` 仅替换最外层已有权重，当 `value: null` 时剥除最外层权重括号。`value` 必须是非负有限十进制字符串（如 `"1.15"`）。

```json
{
  "command": {
    "type": "set-weight",
    "target": {
      "instanceId": "<blockId>",
      "groupId": "<groupId>",
      "polarity": "positive",
      "runId": "<runId>",
      "itemId": "<itemId>"
    },
    "mode": "wrap",
    "value": "1.15"
  }
}
```

4. **`move-item`**：在同一分组或跨分组、跨正反侧移动词条位置。

```json
{
  "command": {
    "type": "move-item",
    "source": {
      "instanceId": "<blockId>",
      "groupId": "<srcGroupId>",
      "polarity": "positive",
      "runId": "<srcRunId>",
      "itemId": "<itemId>"
    },
    "target": {
      "instanceId": "<blockId>",
      "groupId": "<dstGroupId>",
      "polarity": "positive",
      "runId": null,
      "afterItemId": null
    }
  }
}
```

5. **`split-raw-run`**：将 `opaque` 原文片段无损拆分为独立词条（`TokenRun`）。`partition` 中 `prefix`、每个词条的 `before` 与 `raw`、`suffix` 必须使用 UTF-16 索引且从 `0` 严丝合缝连续拼接到 `sourceRaw.length`，且首个词条 `before` 必须为空区间，所有 `item.raw` 必须非空。

```json
{
  "command": {
    "type": "split-raw-run",
    "target": {
      "instanceId": "<blockId>",
      "groupId": "<groupId>",
      "polarity": "positive",
      "runId": "<runId>"
    },
    "partition": {
      "sourceRaw": "alpha, beta",
      "prefix": { "start": 0, "end": 0 },
      "items": [
        { "before": { "start": 0, "end": 0 }, "raw": { "start": 0, "end": 5 }, "interpretation": { "kind": "opaque" } },
        { "before": { "start": 5, "end": 7 }, "raw": { "start": 7, "end": 11 }, "interpretation": { "kind": "opaque" } }
      ],
      "suffix": { "start": 11, "end": 11 }
    }
  }
}
```

#### B. 启用、锁定与保密

6. **`set-enabled`**：开关 `block` / `group` / `lane` / `run` / `item`。示例以关闭词条为例：

```json
{
  "command": {
    "type": "set-enabled",
    "target": {
      "kind": "item",
      "instanceId": "<blockId>",
      "groupId": "<groupId>",
      "polarity": "positive",
      "runId": "<runId>",
      "itemId": "<itemId>"
    },
    "enabled": false
  }
}
```

7. **`set-locked`**：解锁或锁定 `block` / `group` / `run` / `item`（不可用于 `lane`）。受限模式下仅当目标及其内部不包含保密内容时可用：

```json
{
  "command": {
    "type": "set-locked",
    "target": { "kind": "group", "instanceId": "<blockId>", "groupId": "<groupId>" },
    "locked": false
  }
}
```

8. **`set-redacted`**：**禁止外部 Agent 调用**，无论 `restricted` 还是 `full-access` 模式均返回 `403 REDACTED_TARGET`。仅限用户在浏览器界面人工操作。

#### C. 分组与区块结构操作

9. **`insert-group`**：在指定 `block` 的 `afterGroupId` 之后插入新分组（`afterGroupId: null` 插入首部）。`scope` 常用如 `{"key": "work", "label": "作品"}`。

```json
{
  "command": {
    "type": "insert-group",
    "instanceId": "<blockId>",
    "afterGroupId": "<prevGroupId>",
    "group": {
      "title": "新增光影组",
      "scope": { "key": "work", "label": "作品" },
      "categories": [],
      "items": {
        "positive": [{ "raw": "rim light" }],
        "negative": []
      }
    }
  }
}
```

10. **`move-group`**：移动分组位置，`afterGroupId: null` 移动到目标 `block` 首部；可选 `destinationInstanceId` 实现跨 `block` 移动。

```json
{
  "command": {
    "type": "move-group",
    "target": { "instanceId": "<blockId>", "groupId": "<groupId>" },
    "afterGroupId": null
  }
}
```

11. **`insert-block`**：插入本地块（`payload.kind === "local"`）或资产快照块（`payload.kind === "asset"`）。**注意：文档校验器强制校验 schema，所有显式传入的 `id` 与 `revision` 字段必须为标准 UUID（如 `uuid.uuid4()`）**。

```json
{
  "command": {
    "type": "insert-block",
    "afterInstanceId": null,
    "payload": {
      "kind": "local",
      "label": "额外场景块",
      "groups": [
        {
          "title": "景别",
          "scope": { "key": "work", "label": "作品" },
          "categories": [],
          "items": { "positive": [{ "raw": "wide shot" }], "negative": [] }
        }
      ]
    }
  }
}
```

12. **`move-block`**：调整区块顺序，`afterInstanceId: null` 表示移到最前。

```json
{
  "command": {
    "type": "move-block",
    "instanceId": "<blockId>",
    "afterInstanceId": null
  }
}
```

13. **`remove`**：删除 `block`、`group`、`run` 或 `item`（不可用于 `lane`）。目标及其内部不得处于锁定或受限保密状态。

```json
{
  "command": {
    "type": "remove",
    "target": { "kind": "group", "instanceId": "<blockId>", "groupId": "<groupId>" }
  }
}
```

#### D. 元数据、资产预设与整段替换

14. **`set-metadata`**：支持四种目标：
    - 文档标题：`{"type": "set-metadata", "target": {"kind": "document"}, "title": "新标题"}`
    - 区块：`{"type": "set-metadata", "target": {"kind": "block", "instanceId": "..."}, "label": "名称", "slot": null}`
    - 分组：`{"type": "set-metadata", "target": {"kind": "group", "instanceId": "...", "groupId": "..."}, "title": "...", "scope": {"key": "work", "label": "作品"}, "categories": [], "note": "..."}`（受限模式下原 `note` 命中脱敏规则时不许覆盖）
    - 词条分类：`{"type": "set-metadata", "target": {"kind": "item", ...ItemLocator}, "categories": [{"key": "tag", "label": "标签"}]}`
15. **`replace-preset`**：替换 `asset` 类型区块所绑定的快照（清空 `working` 覆盖）。本地 `local` 区块调用返回 `422 SOURCE_IS_LOCAL`：

```json
{
  "command": {
    "type": "replace-preset",
    "instanceId": "<assetBlockId>",
    "snapshot": { "revision": "<uuid>", "asset": { "...": "完整 PromptAsset 结构（所有 ID 须为 UUID）" } }
  }
}
```

16. **`reset-override`**：把 `asset` 区块中指定 `block`、`group`、`run` 或 `item` 还原为 `pinned.asset` 原值：

```json
{
  "command": {
    "type": "reset-override",
    "target": { "kind": "block", "instanceId": "<assetBlockId>" }
  }
}
```

17. **`replace-entire-prompt`**：用纯文本重写整份文档并重建单一 `自由文本` 分组。**全文档任意区块存在未解锁节点时报 `409 LOCKED_TARGET`；受限模式下只要文档含任何保密内容即报 `403 REDACTED_TARGET`**。

```json
{
  "command": {
    "type": "replace-entire-prompt",
    "positive": "masterpiece, best quality, 1girl",
    "negative": "lowres, worst quality"
  }
}
```

---

## 6. 错误码与处理策略表

| HTTP 状态码 | 错误码 `code` | 触发原因 | Agent 推荐处理策略 |
| --- | --- | --- | --- |
| `400` | `INVALID_REQUEST` | JSON 格式非法、缺失 `command` 或 `groupId`/`yaml` 等字段无效 | 修正请求体并重发 |
| `400` | `INVALID_IMAGE_REQUEST` | `folder` 类型非法、文件名空白、含 `..` 或后缀不支持 | 仅读取允许的后缀图片与合法相对路径 |
| `403` | `AX_DISABLED` | 当前处于 `off` 模式 | 提示用户先在 Prompt IDE 中开启 AX 模式 |
| `403` | `REDACTED_TARGET` | 修改或读写受限模式保密项、任何模式下修改命中 NSFW 词库的词条/备注、整段替换含受保护作品，或外部调用 `set-redacted` | **立即停止改写该目标**。跳过受保护分组仅操作公开区域；若仅为非 NSFW 保密内容，可提示用户开启完全访问或人工修改 |
| `403` | `IMAGE_ACCESS_DENIED` | 受限模式下请求 `/prompt-ide/ax/image` | 向用户说明需先点 **开启完全访问**，不得尝试绕过本地文件读取 |
| `404` | `TARGET_MISSING` / `NOT_FOUND` | 分组、词条、作品、运行记录或图片文件不存在（或已被前一步修改删去） | 重新请求 `GET /state` 获取最新节点 ID 后重试 |
| `409` | `LOCKED_TARGET` | 目标或其父/子级 `locked === true` | 对非保密分组按需发 `set-locked` 临时解锁后再编辑，结束后恢复锁定；保密组直接跳过 |
| `409` | `REVISION_MISMATCH` | `POST /save` 时远端作品库已被另一窗口更新 | 将冲突信息反馈给用户决策，或确认合并后再保存（受限模式下响应内 `details.current` 已自动脱敏） |
| `409` | `HOST_INPUT_CHANGED` | 联合写入宿主输入前发现宿主节点控件值已被人工更改 | 重新读取状态并确认宿主控件最新值后再操作 |
| `422` | `INVALID_PARAMS` | RPC 方法参数校验失败（如未知 `command.type`、非法 `tab`/`polarity`） | 对照第 5 节修正命令结构与定位器 `kind` 字段 |
| `422` | `INVALID_DOCUMENT` | 改后文档未通过 `document.schema.json` 校验（常见于非 UUID 的 ID） | 生成标准 RFC 4122 UUID 后重新提交 |
| `422` | `INVALID_YAML` | `import-yaml` 语法错或缺少 `groups` 结构 | 修正 YAML 缩进和顶层键后再导入 |
| `422` | `INVALID_WEIGHT` | `set-weight` 数值非法，或对无外层权重的词条使用 `edit-outer` | 改用合法非负小数或使用 `mode: "wrap"` |
| `422` | `INVALID_PARTITION` | `split-raw-run` 原文已变、区间未从 `0` 连续拼接或首项 `before` 非空 | 重新 `GET /state` 读取最新原文和索引后计算区间 |
| `422` | `TARGET_NOT_TOKEN_RUN` / `SOURCE_IS_LOCAL` | 向未拆分的 `opaque` run 插入词条，或对 `local` 块执行预设操作 | 插入前设 `runId: null`，或先用 `split-raw-run` 拆分 |
| `503` | `NO_ACTIVE_SESSION` | 没有任何活跃浏览器的 Prompt IDE 标签页连接到 `/ws` | 提示用户打开 ComfyUI 中的 Prompt IDE 页面或重连 |
| `504` | `RPC_TIMEOUT` | 等待浏览器响应超过 10 秒 | 检查浏览器标签页是否处于休眠或卡死；读状态外不重试未确认的写操作前先查 `/state` |

---

## 7. 页面内 API、DOM 钩子与 WebSocket 协议

### 7.1 `window.__PROMPT_IDE_AGENT__`

浏览器内挂载 Agent（例如 Playwright）可直接调用以下方法，其受限脱敏语义与服务端 HTTP 接口一致：

- `describe()`：返回 `{ name, version, agentMode, accessMode, imageAccess, tabs, shortcuts, capabilities }`。
- `getState()`：返回 `AgentStateSnapshot | null`。
- `setAgentMode(enabled: boolean)`：在 `off` 与 `restricted` 之间切换。
- `setTab(tab: "editor" | "search" | "assets" | "history")`：切换主面板标签页（仅页面内桥接与 `ws` RPC 直接支持）。
- `selectGroup(groupId: string, polarity?: "positive" | "negative")`：聚焦分组与正反侧。
- `dispatch(command: EditCommand)` / `undo()` / `redo()` / `save()` / `exportYaml()` / `importYaml(yaml, mode?)`。

### 7.2 稳定 DOM 选择器属性

- 容器区域 `data-ax-region`：`"prompt-ide-shell"`、`"group-rail"`、`"group-editor"`、`"lane-positive"`、`"lane-negative"`、`"compiled-output"`、`"search-and-assets"`、`"library"`、`"history"`、`"agent-bar"`、`"tag-discovery"`、`"gallery-picker"`、`"model-picker"`、`"integration-settings"`。
- 词条芯片状态 `data-ax-state`：`"ready"`、`"editing"`、`"disabled"`、`"locked"`。

### 7.3 `/prompt-ide/ax/ws` 帧摘要

服务端连接后先发送 `welcome` 帧（含当前服务端持久化的 `autoRedactPatterns` 与 `redactModelTriggers`），前端随后发送 `hello` 帧（携带 `sessionId`、`accessMode` 与初始 `state`）。编辑变更防抖 150ms 后前端推送 `state-update`；用户在控制条修改权限或脱敏规则时发送 `set-policy` 同步落盘 `ax-policy.json` 并清空后端旧缓存；服务端下发 `rpc` 请求，前端处理完毕后回传 `rpc-result` 并触发 UI 提示可 `Ctrl+Z` 撤销。

---

## 8. 标准 Agent 协作流程与调用示例

### 8.1 推荐七步工作流

1. **探活与定调**：调用 `GET /prompt-ide/ax/status`，核对 `enabled: true` 与 `connectedSessions >= 1`，记住 `activeSessionId`。
2. **拉取快照定位**：调用 `GET /prompt-ide/ax/state`，找到目标分组的 `id` 与所属 `blockId`，避开 `redacted === true` 的分组与词条。
3. **聚焦编辑视野（可选）**：调用 `POST /prompt-ide/ax/select-group` 把用户视图切到正在协作的分组。
4. **处理非保密锁定组（按需）**：若目标 `locked === true` 且 `redacted === false`，先发 `set-locked: false` 解锁。
5. **粒度可控地修改**：优先使用 `insert-items`、`edit-raw`、`set-weight`、`set-enabled`、`move-item`，尽量避免无把握的 `replace-entire-prompt`。
6. **回读状态与诊断**：编辑后调用 `GET /prompt-ide/ax/state` 检查 `positive`、`negative` 与 `diagnostics`（如重复词或正反冲突提醒）。若此前临时解锁过分组，编辑完成后发 `set-locked: true` 恢复锁定。
7. **异常回滚与保存纪律**：遇到错误或偏离预期立刻按步调用 `POST /prompt-ide/ax/undo`。除非用户明确要求落盘，否则不要自动调用 `POST /prompt-ide/ax/save` 或 `import-yaml(mode="new")`，让用户在编辑器 `dirty: true` 状态下审阅。

### 8.2 最小可运行 Python 示例

```python
import json
import urllib.request

BASE = "http://127.0.0.1:8188/prompt-ide/ax"

def ax_call(method: str, path: str, body: dict | None = None) -> dict:
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    req = urllib.request.Request(BASE + path, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=10) as resp:
        return json.loads(resp.read().decode("utf-8"))

status = ax_call("GET", "/status")["data"]
assert status["enabled"] and status["connectedSessions"] >= 1
sid = status["activeSessionId"]

state = ax_call("GET", f"/state?sessionId={sid}")["data"]
bid = state["activeBlockId"]
lighting = next(g for g in state["groups"] if g["title"] == "光影设定" and not g["redacted"])

was_locked = lighting["locked"]
if was_locked:
    ax_call("POST", f"/command?sessionId={sid}", {
        "command": {"type": "set-locked", "target": {"kind": "group", "instanceId": bid, "groupId": lighting["id"]}, "locked": False}
    })

try:
    ax_call("POST", f"/command?sessionId={sid}", {
        "command": {
            "type": "insert-items",
            "target": {"instanceId": bid, "groupId": lighting["id"], "polarity": "positive", "runId": None, "afterItemId": None},
            "items": [{"raw": "soft rim light", "origin": {"kind": "manual"}}],
        }
    })
finally:
    if was_locked:
        ax_call("POST", f"/command?sessionId={sid}", {
            "command": {"type": "set-locked", "target": {"kind": "group", "instanceId": bid, "groupId": lighting["id"]}, "locked": True}
        })
```

---

## 9. 高频陷阱速查

- **切勿混淆定位器中的 `kind`**：`set-weight.target`、`split-raw-run.target`、`move-item.source` 与 `move-group.target` 均不能包含 `kind`；`edit-raw`、`set-enabled`、`set-locked`、`remove`、`reset-override`、`set-metadata` 则必须携带正确的 `kind`。
- **切勿把 `[REDACTED]` 当成真实词条写回**：导入 YAML 或编辑时绝对不要将字面量 `"[REDACTED]"` 插入普通分组，它只在脱敏视图里作占位显示。
- **`insert-items` 追加新段规则**：`runId: null` 时 `afterItemId` 必须同时为 `null`；若想插入已有 `TokenRun` 内部，必须保证该 `run` 处于已拆分状态而非 `opaque` 原文片段。
- **`insert-block` / `replace-preset` 必须用标准 UUID**：任意字符串（如 `"tmp-1"`）都会被 `validateDocument` 拒绝并返回 `422 INVALID_DOCUMENT`。
- **`POST /save` 与 ComfyUI 工作流保存是两件事**：`/prompt-ide/ax/save` 仅保存 Prompt IDE 作品库中的 `StoredWork` 与修订号，若用户需要把参数/连接连同提示词存成 `.json` 工作流文件，仍需在 ComfyUI 界面执行工作流保存。
