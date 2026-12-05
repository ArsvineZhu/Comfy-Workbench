# 宿主、节点与模型依赖

生产工作流面向 ComfyUI **0.46.0**，具体提交哈希、下载地址、文件字节数与 SHA-256 校验以仓库根目录 [manifest.toml](../../../manifest.toml) 为唯一真相源。

## 依赖节点包

| 节点包 | 用途 |
| --- | --- |
| `ComfyUI-AnimePose` | 从姿态图估算骨骼 |
| `ComfyUI_IPAdapter_plus` | 从参考图提取配色与风格条件 |
| `ComfyUI_UltimateSDUpscale` | 分块放大与精修 |
| `ComfyUI-Impact-Pack` | `FaceDetailer` 修脸 |
| `ComfyUI-Impact-Subpack` | Ultralytics 人脸检测 |
| `ComfyUI-Prompt-IDE`（内置无头节点包） | 7 个推理与模式裁剪节点及 `on_prompt` Hook |

## 核心模型目录

| 目录 | 核心权重 |
| --- | --- |
| `models/checkpoints` | `waiIllustriousSDXL_v170.safetensors`、`noobai-xl-vpred-v1.0.safetensors` |
| `models/loras` | `si_illustrious_v1.safetensors`、`CunnystyleV9.2.safetensors` |
| `models/controlnet` | `openpose_noob.safetensors` |
| `models/ipadapter` | `NoobIPA-Mark1.safetensors` |
| `models/clip_vision` | `CLIP-ViT-bigG-14-laion2B-39B-b160k.safetensors` |
| `models/upscale_models` | `4x-AnimeSharp.safetensors` |
| `models/ultralytics/bbox` | `anime_face_v1.4_s.pt` |
| `models/anime_pose` | `anime_pose_head.safetensors`、`character_bg_seg.safetensors` |
| `models/parsing/clipseg_rd64_refined` | 离线 CLIPSeg 肌肤分割权重（用于 `PromptIDESkinLightingGrade`） |

## 随包素材与词库来源

- `workflows/erase-mask.png` 为完全不透明的 RGBA 初始擦除板，复制到 `ComfyUI/input/prompt-ide/` 后可直接用于骨骼局部擦除。
- Comfy Workbench 使用的双语 Danbooru 词库源文件位于仓库根目录 `data/tags/`，许可与署名见 [data/tags/NOTICE.md](../../../data/tags/NOTICE.md)。
- 生产工作流位于仓库根目录 [workflows/CunnyLite-EX-V1.json](../../../workflows/CunnyLite-EX-V1.json) 与 [workflows/NoobAI-VPred-V1.json](../../../workflows/NoobAI-VPred-V1.json)。
