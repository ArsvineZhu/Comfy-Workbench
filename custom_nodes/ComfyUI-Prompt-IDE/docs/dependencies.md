# 宿主、素材与来源

生产图面向 ComfyUI **0.46.0** 和前端 **1.59.6**。安装相同版本的节点包后打开工作流。模型放在本地 ComfyUI 模型目录中，实际选择由各 Loader 提供。

| 节点包 | 版本 | 用途 |
| --- | --- | --- |
| ComfyUI-AnimePose | 0.1.0 | 从姿态图估算骨骼 |
| ComfyUI_IPAdapter_plus | 2.0.0 | 从参考图提取配色 |
| ComfyUI_UltimateSDUpscale | 1.7.2 | 分块精修 |
| ComfyUI-Impact-Pack | 9.3.1 | FaceDetailer 修脸 |
| ComfyUI-Impact-Subpack | 1.3.6 | Ultralytics 人脸检测 |
| ComfyUI-Majoor-AssetsManager | 2.5.4 | 可选，浏览图库、读图片历史、暂存参考图 |
| ComfyUI-Lora-Manager | 1.3.0 | 可选，浏览本地模型、读取模型元数据与触发词 |

| 目录 | 文件 |
| --- | --- |
| `models/checkpoints` | `waiIllustriousSDXL_v170.safetensors` |
| `models/loras` | `si_illustrious_v1.safetensors`、`CunnystyleV9.2.safetensors` |
| `models/controlnet` | `openpose_noob.safetensors` |
| `models/ipadapter` | `NoobIPA-Mark1.safetensors` |
| `models/clip_vision` | `CLIP-ViT-bigG-14-laion2B-39B-b160k.safetensors` |
| `models/upscale_models` | `4x-AnimeSharp.safetensors` |
| `models/ultralytics/bbox` | `anime_face_v1.4_s.pt` |
| `models/anime_pose` | 上游节点所需的姿态和分割权重 |

图库、模型管理和生成节点包各自安装。完整的源码版本、下载源、上游许可证和依赖见 [上游项目](../sources/upstream-projects.md)、[ComfyUI 平台](../sources/comfy-platform.md) 和 [源锁](../sources/upstream-lock.json)。

生产工作流的数值使用 ComfyUI 核心 `PrimitiveInt` 和 `PrimitiveFloat`，骨骼平移使用随本插件安装的 `PromptIDEImagePlacement`。原 v4 对照图的 `FineFloat`、`FineShiftImage` 来自本机 FineKnobs。需要原样打开 v4 对照图时使用该私人节点包，生产图可直接打开。

`workflows/erase-mask.png` 是完全不透明的 RGBA 初始擦除板。复制到 `ComfyUI/input/prompt-ide/` 后，默认槽位可以直接打开宿主遮罩编辑器。其余图片通过节点自身的上传或文件选择控件接入。可在 [生产工作流](workflow.md) 查到默认素材及替换位置。

## 随包资源

- 英文标签、别名、中文译名与一句话释义结合了 Prompt Bridge（DominikDoom / byzod）及 `amenorira/danbooru-tags-data-zh` 锁定 MIT 副本。词典许可和署名见 [词典声明](../data/tags/NOTICE.md)；另支持把自定义 `.csv` 放入 `ComfyUI/user/prompt-ide/tags/` 进行本机覆盖或扩展。
- 前端构建编入 Vue、Ajv、Ajv Formats、MiniSearch 和 YAML。MIT 许可证副本位于发行包的 `docs/licenses/`。
- 语义安装器从原作者下载 GPL-3.0 服务源码和发布数据，从 BAAI 下载 MIT 模型。固定 revision 和文件完整性信息随安装清单提供。[语义清单](../services/semantic/manifest.json)
- 插件 ZIP 随附规范生产工作流 `workflows/CunnyLite-EX-V1.json`。图片和生成模型由使用者在宿主中选择。
