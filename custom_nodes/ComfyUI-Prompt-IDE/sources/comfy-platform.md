# ComfyUI 平台与工作流源码依据

本表中的仓库路径属于上游；`docs/specs/03-comfy-workflow.md`、`docs/plans/02-comfy-workflow-plan.md` 中另行标明的路径属于未来的 `ComfyUI-Prompt-IDE/` 项目。源码读取日期为 2026-11-28。研究 checkout 位于工作区 `research/comfy/`，不作为产品源码分发。

## 锁定的实现目标

| 组件 | 读取的版本 / 提交 | 对本项目的作用 |
| --- | --- | --- |
| ComfyUI | **v0.46.0**, `a277b5bf213e8a44fa34817b7770b54f86ef4cea` | 目标后端；该 release 的 `requirements.txt` 固定 frontend **1.59.6** |
| ComfyUI_frontend | **v1.59.6**, `c62d747f378e0fa277cbb5137bffaf282598c64c` | 与用户工作流记录一致；扩展、子图、App Mode、序列化和排队接口的源码基线 |
| ComfyUI-AnimePose | `315e758b17a578a7efb9b3eb95fdf4061d256866`, 包版本 0.1.0 | `AnimePoseEstimator`；保留现有姿态算法 |
| ComfyUI_IPAdapter_plus | `a0f451a5113cf9becb0847b92884cb10cbdec0ef`, 包版本 2.0.0 | `IPAdapterModelLoader`、`IPAdapterAdvanced` |
| ComfyUI-Impact-Pack | `e136e628d0113985afb8cf0a15e53af33e95bf11`, 包版本 9.3.1 | `FaceDetailer`；额外研究了它的 lazy / select-on-prompt 开关 |
| ComfyUI-Impact-Subpack | `b4bf952cde06df01eb3deff27d6dc6a9fc9d464a`, 包版本 1.3.6 | `UltralyticsDetectorProvider`，需要单独安装 |
| ComfyUI_UltimateSDUpscale | `a5547db9e1d07d3318bb21e9e9c474f4c1e9c8df`, 包版本 1.7.2 | `UltimateSDUpscale` |
| ComfyUI-Easy-Use（仅研究） | `f141539dfea4e69ac742967d5380cf97d60c007d` | 对照 lazy 开关；产品不新增这个依赖 |

用户实际后端和自定义节点包版本未包含在 v4 JSON 中。实施时先保留当前可运行环境导出基线，再在上述目标环境完成转换。工作流文件已完整读取，68 个节点、107 条连线；本次没有访问用户 GPU、模型文件和输入图片，也没有生成声称可直接运行的子图成品。

## 官方接口证据

| 标记 | 一手出处 | 已核实的实现事实 |
| --- | --- | --- |
| C01 | [v0.46.0 requirements](https://github.com/Comfy-Org/ComfyUI/blob/a277b5bf213e8a44fa34817b7770b54f86ef4cea/requirements.txt)、[release](https://github.com/Comfy-Org/ComfyUI/releases/tag/v0.46.0) | 稳定 release 与 frontend 1.59.6 的配套关系 |
| C02 | [ComfyExtension 接口](https://github.com/Comfy-Org/ComfyUI_frontend/blob/c62d747f378e0fa277cbb5137bffaf282598c64c/src/types/comfy.ts) | `setup`、`nodeCreated`、`loadedGraphNode`、`beforeRegisterNodeDef`、`beforeConfigureGraph`、`afterConfigureGraph` 等真实钩子；没有 `beforeQueuedPrompt` 扩展钩子 |
| C03 | [app.ts](https://github.com/Comfy-Org/ComfyUI_frontend/blob/c62d747f378e0fa277cbb5137bffaf282598c64c/src/scripts/app.ts) | `queuePrompt(number,batchCount,options)` 调用各 widget 的 `beforeQueued`，再调用 `graphToPrompt` 和 `api.queuePrompt`；返回的 `prompt_id` 才是受理结果 |
| C04 | [executionUtil.ts](https://github.com/Comfy-Org/ComfyUI_frontend/blob/c62d747f378e0fa277cbb5137bffaf282598c64c/src/utils/executionUtil.ts) | 先 `graph.serialize()`，再逐个导出 API widgets；`widget.options.serialize === false` 排除 API 输入；子图通过 `ExecutableNodeDTO` 展开；API 与工作流序列化有不同时间边界 |
| C05 | [api.ts](https://github.com/Comfy-Org/ComfyUI_frontend/blob/c62d747f378e0fa277cbb5137bffaf282598c64c/src/scripts/api.ts) | `api.queuePrompt(number,{output,workflow},options?)` 构造 POST `/prompt`；`extra_data.extra_pnginfo.workflow` 携带完整 UI 工作流；第三参包括 partial execution 和 preview 选项 |
| C06 | [widgets.ts](https://github.com/Comfy-Org/ComfyUI_frontend/blob/c62d747f378e0fa277cbb5137bffaf282598c64c/src/scripts/widgets.ts)、[useStringWidget.ts](https://github.com/Comfy-Org/ComfyUI_frontend/blob/c62d747f378e0fa277cbb5137bffaf282598c64c/src/renderer/extensions/vueNodes/widgets/composables/useStringWidget.ts)、[widgets 类型](https://github.com/Comfy-Org/ComfyUI_frontend/blob/c62d747f378e0fa277cbb5137bffaf282598c64c/src/lib/litegraph/src/types/widgets.ts) | `ComfyWidgets.STRING`、`dynamicPrompts`、`widget.hidden`、`widget.serialize`、`widget.options.serialize`、callback 实参均有源码定义；多行原生元素现名 `widget.element` |
| C07 | [extensionTypes.ts](https://github.com/Comfy-Org/ComfyUI_frontend/blob/c62d747f378e0fa277cbb5137bffaf282598c64c/src/types/extensionTypes.ts)、[Sidebar Tabs 文档](https://docs.comfy.org/custom-nodes/js/javascript_sidebar_tabs)、[Dialog API](https://docs.comfy.org/custom-nodes/js/javascript_dialog) | Sidebar `type:'custom'` 使用 `render(container)` 与独立 `destroy`；host dialog 有 prompt / confirm 与 keyed extension dialog；不依赖文档示例中 render 返回 cleanup 的假设 |
| C08 | [server.py](https://github.com/Comfy-Org/ComfyUI/blob/a277b5bf213e8a44fa34817b7770b54f86ef4cea/server.py) | `/extensions` 对 WEB_DIRECTORY 递归扫描 `**/*.js`；`add_on_prompt_handler` 在校验前运行；handler 异常会被捕获记录，因此它不能充当抛异常即拒绝请求的通用路由；`/queue`、`/history/{prompt_id}` 的真实入口 |
| C09 | [execution.py](https://github.com/Comfy-Org/ComfyUI/blob/a277b5bf213e8a44fa34817b7770b54f86ef4cea/execution.py)、[caching.py](https://github.com/Comfy-Org/ComfyUI/blob/a277b5bf213e8a44fa34817b7770b54f86ef4cea/comfy_execution/caching.py) | validation 会沿已连的 lazy 输入递归；此时 VALIDATE_INPUTS 收到 linked 值 None、PROMPT hidden 值为空对象；返回错误字符串使依赖输出失效，全部输出失效时拒绝入队。执行时 check_lazy_status 只索取选中输入；缓存键包含节点所有 literal input 及祖先签名；history 保存最终队列 prompt、outputs、status/messages |
| C10 | [nodes.py](https://github.com/Comfy-Org/ComfyUI/blob/a277b5bf213e8a44fa34817b7770b54f86ef4cea/nodes.py)、[folder_paths.py](https://github.com/Comfy-Org/ComfyUI/blob/a277b5bf213e8a44fa34817b7770b54f86ef4cea/folder_paths.py) | SaveImage 把 `prompt` 与 `extra_pnginfo` 各项写入 PNG；PreviewImage 也是 OUTPUT_NODE；LoadImage 的 MASK 为 `1-alpha`，无 alpha 得零 mask；路径支持 `[input]` / `[output]` / `[temp]` 注解；用户目录由宿主提供 |
| C11 | [nodes_logic.py](https://github.com/Comfy-Org/ComfyUI/blob/a277b5bf213e8a44fa34817b7770b54f86ef4cea/comfy_extras/nodes_logic.py) | 原生 `ComfySwitchNode` 的 `switch` 为 BOOLEAN，`on_false/on_true` 是同一个 MatchType 的可选 lazy 输入，输出一个匹配类型；本项目固定采用此节点 |
| C12 | [nodes_primitive.py](https://github.com/Comfy-Org/ComfyUI/blob/a277b5bf213e8a44fa34817b7770b54f86ef4cea/comfy_extras/nodes_primitive.py)、[nodes_math.py](https://github.com/Comfy-Org/ComfyUI/blob/a277b5bf213e8a44fa34817b7770b54f86ef4cea/comfy_extras/nodes_math.py) | `PrimitiveFloat` 是核心 passthrough float；`ComfyMathExpression` 是核心节点，采用 simpleeval，输入 `values.a` 等，输出 FLOAT/INT/BOOLEAN；Modes 编译不再解释这些数学节点 |
| C13 | [nodes_mask.py](https://github.com/Comfy-Org/ComfyUI/blob/a277b5bf213e8a44fa34817b7770b54f86ef4cea/comfy_extras/nodes_mask.py)、[mask saver](https://github.com/Comfy-Org/ComfyUI_frontend/blob/c62d747f378e0fa277cbb5137bffaf282598c64c/src/renderer/extensions/maskEditor/composables/useMaskEditorSaver.ts) | 原生 mask editor 把绘制 mask 的反值写到图片 alpha；RGB 涂白图片的亮度不会自动变成 LoadImage.MASK。ImageCompositeMasked 声明 x/y 最小 0，其负索引路径不符合本图任意负偏移裁剪要求 |
| C14 | [LGraph.ts](https://github.com/Comfy-Org/ComfyUI_frontend/blob/c62d747f378e0fa277cbb5137bffaf282598c64c/src/lib/litegraph/src/LGraph.ts)、[useSubgraphOperations.ts](https://github.com/Comfy-Org/ComfyUI_frontend/blob/c62d747f378e0fa277cbb5137bffaf282598c64c/src/composables/graph/useSubgraphOperations.ts) | `graph.convertToSubgraph(Set<Positionable>) -> {subgraph,node}` 自动创建 UUID、收集边界、重接线；保存图包含原生 definitions；构造真实子图必须走这些运行时操作 |
| C15 | [SubgraphInput.ts](https://github.com/Comfy-Org/ComfyUI_frontend/blob/c62d747f378e0fa277cbb5137bffaf282598c64c/src/lib/litegraph/src/subgraph/SubgraphInput.ts)、[SubgraphNode.ts](https://github.com/Comfy-Org/ComfyUI_frontend/blob/c62d747f378e0fa277cbb5137bffaf282598c64c/src/lib/litegraph/src/subgraph/SubgraphNode.ts)、[Subgraph docs](https://docs.comfy.org/custom-nodes/js/subgraphs) | `subgraph.addInput(name,type).connect(inputSlot,innerNode)` 连到 widget slot 会提升控件；host 持有提升后的值；UI locator 与 backend execution ID 是不同标识 |
| C16 | [LGraphNode.ts](https://github.com/Comfy-Org/ComfyUI_frontend/blob/c62d747f378e0fa277cbb5137bffaf282598c64c/src/lib/litegraph/src/LGraphNode.ts)、[coreSettings.ts](https://github.com/Comfy-Org/ComfyUI_frontend/blob/c62d747f378e0fa277cbb5137bffaf282598c64c/src/platform/settings/constants/coreSettings.ts) | `Comfy.Workflow.NamedValuesRestore` 默认 false；开启时按 named 值恢复；正常 serialize 会从同一活 widget 同时产生 positional/named 值 |
| C17 | [App Mode docs](https://docs.comfy.org/interface/app-mode)、[Subgraph user docs](https://docs.comfy.org/interface/features/subgraph) | 文档的功能下限分别是 frontend 1.41.13 / 1.24.3；子图库发布下限 1.27.7。本项目的全部支持范围固定在 1.59.6 |
| C18 | [LinearView.vue](https://github.com/Comfy-Org/ComfyUI_frontend/blob/c62d747f378e0fa277cbb5137bffaf282598c64c/src/views/LinearView.vue)、[SideToolbar.vue](https://github.com/Comfy-Org/ComfyUI_frontend/blob/c62d747f378e0fa277cbb5137bffaf282598c64c/src/components/sidebar/SideToolbar.vue)、[menuItemStore.ts](https://github.com/Comfy-Org/ComfyUI_frontend/blob/c62d747f378e0fa277cbb5137bffaf282598c64c/src/stores/menuItemStore.ts) | App Mode 仅列出 assets/apps tabs；ComfyMenuButton 仍显示，扩展 menuCommands 加入其菜单；共同 OpenEditor 命令和菜单保持入口 |
| C19 | [workflowSchema.ts](https://github.com/Comfy-Org/ComfyUI_frontend/blob/c62d747f378e0fa277cbb5137bffaf282598c64c/src/platform/workflow/validation/schemas/workflowSchema.ts)、[appModeStore.ts](https://github.com/Comfy-Org/ComfyUI_frontend/blob/c62d747f378e0fa277cbb5137bffaf282598c64c/src/stores/appModeStore.ts) | App Mode 使用 `extra.linearMode` 和 `extra.linearData.inputs/outputs`；由 builder 生成和导出，不手写假定稳定的内部 widget ID |
| C20 | [nodeIdentification.ts](https://github.com/Comfy-Org/ComfyUI_frontend/blob/c62d747f378e0fa277cbb5137bffaf282598c64c/src/types/nodeIdentification.ts)、[graphTraversalUtil.ts](https://github.com/Comfy-Org/ComfyUI_frontend/blob/c62d747f378e0fa277cbb5137bffaf282598c64c/src/utils/graphTraversalUtil.ts) | NodeLocatorId 使用子图定义 UUID 和本地节点 ID；含冒号的本地 ID 有明确 URI 编码形式；NodeExecutionId 使用实例路径。rootGraph/subgraphs/getNodeById 可以解析定位，提升参数应绑定实例 host |

## 自定义节点与开关取舍

- **AnimePose**：[节点定义](https://github.com/dalai2/ComfyUI-AnimePose/blob/315e758b17a578a7efb9b3eb95fdf4061d256866/anime_pose/__init__.py) 的 `estimate(image, confidence, mask_gate, mask_tolerance, border_margin, bbox_trim)` 返回同形状黑底骨骼 IMAGE。该仓库为 AGPL-3.0，作为独立节点包安装；本项目不复制其模型或实现。
- **IPAdapter**：[IPAdapterPlus.py](https://github.com/cubiq/ComfyUI_IPAdapter_plus/blob/a0f451a5113cf9becb0847b92884cb10cbdec0ef/IPAdapterPlus.py) 的 `IPAdapterAdvanced.apply_ipadapter` 与现有 #36 端口对应，保留 linear/concat/V only 与现有时间段。
- **修脸**：[FaceDetailer](https://github.com/ltdrdata/ComfyUI-Impact-Pack/blob/e136e628d0113985afb8cf0a15e53af33e95bf11/modules/impact/impact_pack.py) 的 IMAGE/MODEL/CLIP/VAE/conditioning/detector 输入对应 #54；[Subpack 节点](https://github.com/ltdrdata/ComfyUI-Impact-Subpack/blob/b4bf952cde06df01eb3deff27d6dc6a9fc9d464a/modules/subpack_nodes.py) 单独提供 #53。
- **分块精修**：[usdu_nodes.py](https://github.com/ssitu/ComfyUI_UltimateSDUpscale/blob/a5547db9e1d07d3318bb21e9e9c474f4c1e9c8df/usdu_nodes.py) 与 #42 参数对应。安装时包含上游 submodule `repositories/ultimate_sd_upscale`，以该提交记录的 submodule commit 为准。
- **Impact Switch**：[util_nodes.py](https://github.com/ltdrdata/ComfyUI-Impact-Pack/blob/e136e628d0113985afb8cf0a15e53af33e95bf11/modules/impact/util_nodes.py) 有 lazy `check_lazy_status`；[impact_server.py](https://github.com/ltdrdata/ComfyUI-Impact-Pack/blob/e136e628d0113985afb8cf0a15e53af33e95bf11/modules/impact/impact_server.py) 的 select-on-prompt 删未选边，但输入 selector 解析只认特定节点，标签读取又用原图 node ID。生产图采用核心 MatchType switch，并用本图 Modes 的明确计算负责验证前裁剪。
- **Easy Use**：[logic.py](https://github.com/yolain/ComfyUI-Easy-Use/blob/f141539dfea4e69ac742967d5380cf97d60c007d/py/nodes/logic.py) 的 index/ifElse lazy 实现经过读取；它没有为本任务带来需要新增整个依赖包的能力。
- **FineFloat / FineShiftImage**：原文件未记录包 ID，公开源码搜索未定位，输入材料也无对应 Python 文件。数值源在生产图直接替换为核心 PrimitiveFloat；平移由本项目的 `PromptIDEImagePlacement` 执行明确的矩形交集裁剪，删除私人节点依赖。原环境的 `GET /object_info/FineShiftImage` 和 `inspect.getfile(nodes.NODE_CLASS_MAPPINGS['FineShiftImage'])` 仅用于旧图基线定位，后续实现无须猜它的来源。

## 本机实施时需要补齐的事实

当前 GPU、Torch/CUDA 组合、实际 custom_nodes 版本、模型文件、五张输入图片、加载后的 widget 值与原图实际 API prompt，由用户运行环境提供。实施计划 W1 指定了导出接口和记录格式；W2/W3/W4 指定了裸 API、完整生成与关闭分支的操作。源码已确定 API、子图构造、模式语义和文件职责，实施阶段据此连接本机资源并运行。
