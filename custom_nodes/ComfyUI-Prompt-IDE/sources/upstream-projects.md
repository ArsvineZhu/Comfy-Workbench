# 上游项目、实际接口与复用决定

核实日期为 2026-11-28。本清单依据指定 Git 提交中的实际源码、GitHub/Hugging Face API 和包注册表；提交时间、上传时间保留提供方返回值。机器可读的完整提交、数据文件、大小、哈希与依赖列表见 [upstream-lock.json](upstream-lock.json)。这些锁定项用于复现本 Spec 的事实和选择。

## 1. 选择总表

| 项目 | 已读取提交 | 版本与许可 | 决定 |
| --- | --- | --- | --- |
| ComfyUI-WebUI-Prompt-Bridge | `00b5db390b9f67a052820251c5a7b1c1e96ddc3a` | 0.4.38，MIT | 复用随附英文标签、别名与基础中文翻译 |
| amenorira/danbooru-tags-data-zh | `8e73f3b1c15b30f873c11a8c65d2d8264cdf0224` | MIT | 合并全分类中文译名、别名与一句话注释，提升离线中文字典覆盖率 |
| MiniSearch | `3d239d1c3ae7aef1bf5d8945dd7b5f0709f646f5` | 7.2.0，MIT | 作为前端 Worker 中的实际关键词检索库 |
| DanbooruSearchOnline | `07d0d6a2b1186680da1cc5f0e78f2bd0dc892af6` | FastAPI app version 1.0.0，GPL-3.0 | 原服务独立 CPU 运行，复用语义和关联检索 |
| ComfyUI-Majoor-AssetsManager | `d89b3e89e5fc90a08bd0b262b012d2aeb92663ad` | 2.5.4，GPL-3.0 | 用户独立安装；本项目读写实际 API，完成图片应用与历史读取 |
| ComfyUI-Lora-Manager | `c53ba1206a4fb392dad2515ff7938f4a0b42fe80` | 1.3.0，GPL-3.0 | 用户独立安装；读取模型、精确路径元数据与触发词 |
| ComfyUI-DanbooruSearcher | `3522854610d9cb51193ffcdd5b9a3059d4a686be` | pyproject 1.2.7；仓库未找到 LICENSE | 设计参考，直接复用选择有明确许可的 Online 服务 |
| danbooru-tag-pipeline | `a5a2d0ef085748eaa4a67e77eecee37a6680f776` | 未找到 LICENSE | 核对数据来源；本产品不运行采集、翻译或训练流程 |
| comfyui_prompt_composer | `afc2d9a40b8a9c77b9897a0c355ae401103526a4` | 1.0.261007，GPL-3.0 | 交互与模块划分参考，不引入第二套 prompt 状态与存储 |

## 2. Prompt Bridge 与 MIT 双语词典

读取了 `web/webui_prompt_bridge.js`、`nodes.py`、项目声明、LICENSE 和第三方说明。前端是依赖 ComfyUI app/api、节点状态和生成控制的大型脚本，候选拆分与编辑逻辑没有独立的库导出。`nodes.py` 的 `_load_tag_autocomplete_items` 与 `_read_tag_translation_csv` 给出了明确 CSV 结构；其搜索函数每次遍历标签。本项目使用原数据、标准 CSV 解析和 MiniSearch 索引。

实际英文文件 140,782 条、3,518,020 字节；中文翻译文件 10,633 条有效记录、310,341 字节。英文 CSV 的 alias 列可含带引号的逗号；中文文件有空行。分类、中文和别名均作 metadata，canonical 保持原字符。

关键来源：

- [nodes.py：数据加载与查询实现](https://github.com/dianfangsihuo/ComfyUI-WebUI-Prompt-Bridge/blob/00b5db390b9f67a052820251c5a7b1c1e96ddc3a/nodes.py)
- [THIRD_PARTY_NOTICES.md：英文与中文词典来源](https://github.com/dianfangsihuo/ComfyUI-WebUI-Prompt-Bridge/blob/00b5db390b9f67a052820251c5a7b1c1e96ddc3a/THIRD_PARTY_NOTICES.md)
- [实际随附数据目录](https://github.com/dianfangsihuo/ComfyUI-WebUI-Prompt-Bridge/tree/00b5db390b9f67a052820251c5a7b1c1e96ddc3a/data/a1111-sd-webui-tagcomplete/tags)

词典上游许可也已核对：[DominikDoom LICENSE](https://github.com/DominikDoom/a1111-sd-webui-tagcomplete/blob/2706e306f65fb1d3f4a150e6eb57b874ab8ee240/LICENSE)、[byzod 中文词典 LICENSE](https://github.com/byzod/a1111-sd-webui-tagcomplete-CN/blob/78ed7862b8cb22df58efad19b5bd4bcf8160d7c7/LICENSE)。实际交付数据仍取 Bridge 的同一固定副本，避免混合不同日期词表。

## 3. MiniSearch 的实际复用

源码提供自定义 `tokenize/processTerm`、字段权重、prefix/fuzzy、`addAllAsync`、序列化及加载函数。它足以覆盖中英文关键词、别名与容错检索；本项目只编写适配字段和 Worker 消息层。npm 7.2.0 的 tarball 与 integrity 已记录。

- [MiniSearch 7.2.0 源码](https://github.com/lucaong/minisearch/blob/3d239d1c3ae7aef1bf5d8945dd7b5f0709f646f5/src/MiniSearch.ts)
- [LICENSE](https://github.com/lucaong/minisearch/blob/3d239d1c3ae7aef1bf5d8945dd7b5f0709f646f5/LICENSE.txt)
- [npm 版本元数据](https://registry.npmjs.org/minisearch/7.2.0)

## 4. DanbooruSearchOnline：真正可接的服务

`api_fastapi.py` 直接定义无前缀 `POST /search`、`POST /related`、`GET /health`。NiceGUI 的 `/api` 是挂载行为。本项目选择独立 uvicorn app，固定不带 `/api`。

`/search` 返回 tag、中文解释、类别、分数、次数、wiki 等；上限通过 limit 控制，无分页 cursor。`/related` 序列化的字段更少，没有分数和次数；所有 seed 无效时返回 HTTP 200 并带 error。`/health` 会调用 singleton 初始化，首次请求会加载模型和数据。以上差异已写入适配器契约。

`core/engine.py` 已处理四路 embedding、中文分词、类别筛选、别名和共现数据。缓存缺失或 schema 改变会重建向量，因此本项目先核对整组数据，再调用引擎。运行时固定 CPU、单进程和按需启动，不将它接到 ComfyUI 节点执行队列中。

- [api_fastapi.py：路由与真实返回值](https://github.com/SuzumiyaAkizuki/DanbooruSearchOnline/blob/07d0d6a2b1186680da1cc5f0e78f2bd0dc892af6/api_fastapi.py)
- [core/engine.py：模型、缓存、资源与检索实现](https://github.com/SuzumiyaAkizuki/DanbooruSearchOnline/blob/07d0d6a2b1186680da1cc5f0e78f2bd0dc892af6/core/engine.py)
- [platform_utils.py：本地/云环境检测与模型路径](https://github.com/SuzumiyaAkizuki/DanbooruSearchOnline/blob/07d0d6a2b1186680da1cc5f0e78f2bd0dc892af6/platform_utils.py)

### 已发布数据与模型

作者当前 Space 使用 bucket 挂载。正确文件来源为 `SAkizuki/DanbooruSearchEmbedding`，共 9 个文件、506,089,272 字节，版本描述为 schema 4。Space Git 中残留的 schema 3 文件不能混入这组资源。读取 safetensors 头确认四路矩阵均为 FP16、55,028 行、1,024 维；源码加载成 FP32，矩阵本体约 901.6 MB。

BAAI/bge-m3 锁定 revision `5617a9f61b028005a4858fdac845db406aefb181`，必要的 10 文件共 2,293,315,801 字节。模型与数据合计 2,799,405,073 字节。作者缓存未记录构建向量时的模型 revision；本包保持源码指定的 BAAI/bge-m3 和实际维度，并锁定本次可读取的模型 revision。安装完成后的联合预热在实施计划中执行。

- [bucket 文件清单 API](https://huggingface.co/api/buckets/SAkizuki/DanbooruSearchEmbedding/tree)
- [bucket schema 文件](https://huggingface.co/buckets/SAkizuki/DanbooruSearchEmbedding/tree/tags_embedding/version_data.json)
- [BAAI/bge-m3 固定 revision](https://huggingface.co/BAAI/bge-m3/tree/5617a9f61b028005a4858fdac845db406aefb181)

Online 服务代码为 GPL-3.0，模型卡为 MIT。bucket 未单列数据许可证，数据来源含 Danbooru 与作者扩展内容；安装器从作者源下载并保留来源。项目不制作另一份语料采集或 embedding 生产系统。

## 5. Majoor：真实图库闭环

实际路由为 `/mjr/am`；读取了 list/search/detail、metadata、thumbnail/viewer、custom roots、stage、auth、integration handler 和索引 hydration。列表用 offset/limit，响应为 `{ok,data,error,code,meta}`；业务失败常保留 HTTP 200。

关键可直接集成的动作是 `stage-to-input`：请求 `files[{filename,subfolder,type,root_id?,dest_subfolder}]`，返回 `staged[{name,subfolder,path}]` 和 errors。文件复制/hardlink、同名处理和根目录判断都由上游完成；本项目使用返回的文件名绑定宿主 LoadImage。缩略图真实参数为 filepath/size，模型化的 `/thumbnail/{id}` 路由未被选用。

完整历史参数从 `geninfo`、prompt 和 workflow 读取。`positive_prompt` 便捷字段会截断，导入不使用它。模型/图库数据库、文件 watcher 和索引仍由 Majoor 负责；其可选向量插件并非本集成的依赖。基础依赖包含 aiohttp、aiosqlite、numpy、Pillow、av、hachoir、watchdog 等，完整依赖由 Majoor 自身安装管理。

- [search_impl.py：列表、搜索与详情](https://github.com/MajoorWaldi/ComfyUI-Majoor-AssetsManager/blob/d89b3e89e5fc90a08bd0b262b012d2aeb92663ad/mjr_am_backend/routes/handlers/search_impl.py)
- [scan_staging.py：文件暂存到 input](https://github.com/MajoorWaldi/ComfyUI-Majoor-AssetsManager/blob/d89b3e89e5fc90a08bd0b262b012d2aeb92663ad/mjr_am_backend/routes/handlers/scan_staging.py)
- [clientAuth.ts：同源写权限与内存 token](https://github.com/MajoorWaldi/ComfyUI-Majoor-AssetsManager/blob/d89b3e89e5fc90a08bd0b262b012d2aeb92663ad/ui/api/clientAuth.ts)

## 6. LoRA Manager：列表与路径精确详情

实际前缀为 `/api/lm/loras` 和 `/api/lm/checkpoints`。列表使用 page/page_size，返回 items/total/page/page_size/total_pages。LoRA 序列化保留 `civitai.trainedWords`，可以直接对应列表中选中的完整 file_path。

详情选择 `/metadata?file_path=...`，成功返回 success/metadata/partial/offline。源码中的 `/get-trigger-words?name=...` 会按 basename 或后缀取首个匹配，因此本项目不用它来解析已选模型。同名不同目录保留为不同候选。宿主 combo 选择用 folder/file_name 相对路径，元数据查询用 exact file_path。

上游负责扫描、SQLite 索引、预览和 CivitAI 信息。项目不重复扫描模型目录，也不把触发词中的模型名字当作新的模型加载命令。依赖包括 aiohttp、Jinja2、safetensors、Pillow、GitPython、aiosqlite、natsort 等，模型插件独立维护。

- [model_route_registrar.py：实际路由注册](https://github.com/willmiao/ComfyUI-Lora-Manager/blob/c53ba1206a4fb392dad2515ff7938f4a0b42fe80/py/routes/model_route_registrar.py)
- [model_handlers.py：分页、metadata 与错误形态](https://github.com/willmiao/ComfyUI-Lora-Manager/blob/c53ba1206a4fb392dad2515ff7938f4a0b42fe80/py/routes/handlers/model_handlers.py)
- [lora_service.py：列表输出字段](https://github.com/willmiao/ComfyUI-Lora-Manager/blob/c53ba1206a4fb392dad2515ff7938f4a0b42fe80/py/services/lora_service.py)

## 7. 作为设计或数据来源参考的项目

### ComfyUI-DanbooruSearcher

读取节点代码、引擎入口和 pyproject。节点运行会触发语义检索，设备可随 CUDA 可用性选择；项目声明引用 LICENSE，但该提交的树中没有该文件。产品选用许可明确、带原生 HTTP API 的 Online 服务，搜索不进入采样节点执行路径。

- [nodes.py](https://github.com/SuzumiyaAkizuki/ComfyUI-DanbooruSearcher/blob/3522854610d9cb51193ffcdd5b9a3059d4a686be/nodes.py)
- [pyproject.toml](https://github.com/SuzumiyaAkizuki/ComfyUI-DanbooruSearcher/blob/3522854610d9cb51193ffcdd5b9a3059d4a686be/pyproject.toml)

### danbooru-tag-pipeline

读取流程入口、配置以及抓取 wiki、标签与 LLM 扩展模块。它是作者数据生产工具，运行需要外部数据源和模型调用；本产品使用已发布快照，不重复生产语义词库。

- [main.py](https://github.com/SuzumiyaAkizuki/danbooru-tag-pipeline/blob/a5a2d0ef085748eaa4a67e77eecee37a6680f776/main.py)
- [fetch_wiki.py](https://github.com/SuzumiyaAkizuki/danbooru-tag-pipeline/blob/a5a2d0ef085748eaa4a67e77eecee37a6680f776/modules/fetch_wiki.py)
- [配置](https://github.com/SuzumiyaAkizuki/danbooru-tag-pipeline/blob/a5a2d0ef085748eaa4a67e77eecee37a6680f776/config.yaml)

### Prompt Composer

源码已分为 composer_state、library_search、workflow_restore 等模块。library_search 仍是对条目做空白分词与评分的线性库搜索，适合其自己的小型库。本项目保留自身正负作品模型与唯一 compiler，参考其分组操作，不复制另一个库管理器。实际许可证为 GPL-3.0。

- [composer_state.js](https://github.com/d3vamin/comfyui_prompt_composer/blob/afc2d9a40b8a9c77b9897a0c355ae401103526a4/web/js/composer_state.js)
- [library_search.js](https://github.com/d3vamin/comfyui_prompt_composer/blob/afc2d9a40b8a9c77b9897a0c355ae401103526a4/web/js/library_search.js)
- [LICENSE](https://github.com/d3vamin/comfyui_prompt_composer/blob/afc2d9a40b8a9c77b9897a0c355ae401103526a4/LICENSE)

## 8. 工具链与安装依据

前端选择注册表实际最新稳定组合：Vue 3.5.46、TypeScript 7.0.2、Vite 8.4.0、Vitest 5.1.2。Vite 要求 Node `^20.19.0 || >=22.12.0`；Vitest 要求 `^22.12.0 || ^24.0.0 || >=26.0.0`，并接受 Vite 8。已知本机 Node 24.22.3 满足该组合。原注册表元数据保存在源锁文件，不按旧印象回退 TypeScript 版本。

Vue SFC 使用 `@vitejs/plugin-vue 6.0.11` 与 `vue-tsc 3.3.14`；包管理器固定 `pnpm 12.23.0`。文档结构验证使用 `ajv 8.20.0`、`ajv-formats 3.0.1` 和 Python `jsonschema 4.26.0`，共用同一份 JSON Schema。各包实际 peer/engine 字段与精确 registry URL 在源锁文件中保留。

语义运行时采用 uv 0.13.10 管理 CPython 3.12.16；CPU Torch wheel 的 Windows/Linux 下载地址和摘要已记录。保留上游完整依赖集合并固定版本，本轮通过 uv 成功解析 Linux 111 项、Windows 112 项。实际导入与模型预热属于实施阶段的运行结果。

- [uv 0.13.10 发行](https://github.com/astral-sh/uv/releases/tag/0.13.10)
- [uv Python 管理](https://docs.astral.sh/uv/concepts/python-versions/)
- [Hugging Face bucket 下载 API](https://huggingface.co/docs/huggingface_hub/guides/buckets)
- [PyTorch CPU wheel 索引](https://download.pytorch.org/whl/cpu/torch/)

各条来源的具体字段与完整下载清单均可在 [upstream-lock.json](upstream-lock.json) 中定位；集成行为、错误和请求样例见 [集成 Spec](../docs/specs/04-integrations.md)。
