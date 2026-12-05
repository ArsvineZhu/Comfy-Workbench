# 人像生产工作流

仓库随附两套生产工作流：[CunnyLite-EX-V1.json](../../../workflows/CunnyLite-EX-V1.json)（Illustrious 路线，含 9 个子图与独立洗平阶段）和 [NoobAI-VPred-V1.json](../../../workflows/NoobAI-VPred-V1.json)（NoobAI V-Pred 路线，含 8 个子图与 `ModelSamplingDiscrete` + `RescaleCFG`）。提示词编排、参数微调、实时预览与运行历史对照统一在 Comfy Workbench（Studio / Hub）中完成；ComfyUI 仅作为无头推理执行后端。

## 素材与生成模式

| 控件 | 用法 |
| --- | --- |
| 场景图 | 将图片放入 `ComfyUI/input`（或经 Comfy Workbench 上传）后在 `LoadImage` 选择。`scene` 使用场景图及设定的图生图降噪，`empty` 从空 latent 开始并将主采样降噪固定为 1.0。 |
| 姿态参考图 | 在 `estimated` 模式下，由 AnimePose 自动提取骨骼。 |
| 手画骨骼 | 在 `drawn` 模式下，选择黑底骨骼图。手画和自动提取的图共用等比缩放、偏移和擦除。 |
| 配色参考图 | IPAdapter 以选中图片提供配色条件。关闭开关或将配色参考强度设为 0 可以关闭配色参考。 |
| 骨骼擦除蒙版 | 将随包 `workflows/erase-mask.png` 放到 `ComfyUI/input/prompt-ide/`。在要擦除骨骼的位置涂抹并保存；遮罩取透明度的反值，完全不透明时擦除量为零。 |
| 画布、偏移、底部擦除 | 宽高以 8 的倍数为宜。偏移向右和向下为正，向左和向上为负。画布外裁去，剩余区域仍用目标画布尺寸。去腿比例 0 保留全图，1 擦满底部支路。 |

导出的生产工作流以 `"example.png"` 作为场景图、姿态参考图与配色参考图 `LoadImage` 槽位默认占位；使用前请按本机 `ComfyUI/input/` 中的实际素材选图。只用纯生成时可关闭 ControlNet、配色参考和后期，从主生成检查点开始。

## 模型与检查点

在基础模型子图选择底模、角色 LoRA 与主风格 LoRA（均通过 `PromptIDELoraBlockWeight` 支持 IN / MID / OUT 分层权重）；`CunnyLite-EX-V1.json` 的洗平阶段可单独选模型与风格 LoRA，后期阶段可独立启停并由 `PromptIDEWorkflowModes` `on_prompt` Hook 在提交前自动裁剪未启用支路。

| 检查点 | 查看内容 |
| --- | --- |
| 最终骨骼 | 核对姿态、偏移和擦除。关闭 ControlNet 或将强度设为 0 时显示黑底。 |
| 成型 | 主采样并解码后的图片，由 `SaveImage` 存档。 |
| 洗平预览（仅 EX） | 洗平结果。关闭洗平时显示成型图。 |
| 分块精修预览 | 放大及分块重绘结果。关闭时显示该阶段收到的上游图。 |
| 最终成品 | 修脸后的图。关闭修脸时直接存档上一步结果。 |

如需检查底层节点与连线，可直接在 ComfyUI 节点图中展开对应子图；相关依赖详见 [依赖说明](dependencies.md)。
