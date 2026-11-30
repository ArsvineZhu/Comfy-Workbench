# 集成运行验证

2026-11-28 至 29 日，在 Windows x64 ComfyUI Portable 和 Chrome 中验证。ComfyUI 测试实例使用隔离的配置、素材、输出和模型目录。图库与模型目录分别使用锁定的 Majoor Assets Manager 2.5.4 和 LoRA Manager 1.3.0。

## 离线查词

- 两份锁定 CSV 的 SHA-256 和构建输出通过 `python scripts/build_tag_dictionary.py --check`。读取 140,782 个英文标签和 10,633 条中文翻译记录。
- 浏览器仅允许请求本机 ComfyUI。查找 `longhair` 时，界面显示命中别名与原标签 `long_hair`。选入当前正向分组后，词条保留 `long_hair`。中文「长发」也匹配该标签。
- 实际浏览器加载的 Worker 文件为 `.mjs`，词典为静态 UTF-8 JSON。初次请求含索引构建耗时 3.48 秒。20 个中英文、下划线和别名查询的预热往返 P95 为 4.3 毫秒。
- 在没有加载图库和模型管理器、未安装语义模型的独立宿主中，Chrome 只允许本机流量。分别从英文别名 `longhair` 和中文「长发」把 `long_hair` 插入正面与负面，锁定分组后追加被拒绝。保存并在重载后从作品库打开，正负文本进入实际生产图的两个 CLIPTextEncode。用固定种子在 RTX 3060 上生成 384×512 样图，语义启动请求为零。[离线创作记录](offline-runtime.json)

## 图库

- 对验证目录中既有的 `portrait-baseline.png` 调用 Majoor 原生收录接口。图库搜索返回该图，浏览器原图解码为 768 × 1368。
- 从图库将图片应用至隔离图的真实 LoadImage。Majoor 通过浏览器同源授权和暂存接口返回文件名，控件得到 `prompt-ide/portrait-baseline.png [input]`。
- 从该 PNG 的实际 API prompt 经 ComfySwitchNode、ControlNetApplyAdvanced 与 CLIPTextEncode 读取完整原文。界面导入 722 个正向字符、817 个负向字符作为两个原文片段。Majoor 在该图上的生成信息解析结果只有引擎和尺寸。
- 从 ComfyUI 重新提交 LoadImage → PreviewImage，宿主执行完成。复测记录的 prompt ID 为 `88ff0efb-c9fa-42bf-be62-874c70a52abd`。同名暂存返回新文件名和撤销恢复旧引用均通过集成测试。
- 普通生成后，浏览器通过 `integration/send-from-node` 收录宿主输出。实测 Majoor 回应 HTTP 200 并登记 `pi-output-index-d8f3d1e1_00001_.png`；收录使用现有 SaveImage 文件。

## 模型

- 模型库使用两个隔离目录的同名 `fixture.safetensors`。两者是不同真实本地模型权重，验证用元数据各自提供 `si_endfield` 或 `cunnystyle` 触发词。通过 LoRA Manager 首次扫描后，在浏览器选中 `test-role-b/fixture.safetensors`。
- 选中 `cunnystyle`、模型路径与强度 0.4，一次应用。宿主展开的 API prompt 中有一个 LoraLoader，选择值为 `test-role-b\fixture.safetensors`，`strength_model` 指向实际 PrimitiveFloat，值为 0.4。一次撤销恢复原模型、强度和作品内容。
- 一次撤销和写入回调失败的原子恢复通过集成测试。
- 将选中权重的本机文件和 0.4 强度用在生产图副本，在 RTX 3060 上用固定种子 `113635873431034` 生成 384×512 样图，实际 API 图只有一个 Loader 引用该相对路径。运行 `be96bee6-bde9-4e2a-af99-d0547f83186f`，输出 `output/prompt-ide-validation/model-apply_00001_.png`。

## 图库与模型复测

在同一隔离 ComfyUI 实例的独立 Chrome 会话中，使用实际 Majoor 和 LoRA Manager 接口复测。

- 在 `input/prompt-ide/` 预放与输出图同名、字节不同的 PNG。Majoor 把 `pi-collision-1ab77935.png` 暂存为 `pi-collision-1ab77935_1.png`，LoadImage 使用返回的路径。SHA-256 校验确认同名旧文件原样保留，暂存文件与被选输出图一致。一次撤销恢复 `image.png`。
- 再次发送同一输出的暂存请求。浏览器收到 Majoor 成功返回的 `pi-collision-1ab77935_2.png` 前保留了响应，在此期间切到另一份含同 ID LoadImage 节点的工作流。释放响应后，旧图中的输入仍为 `image.png`，新图中的输入仍为 `erase-mask.png`。
- 将先前 A/B 运行中的 B 输出作为图库历史图片。恢复到当前作品后，正负提示词与该次执行快照一致，作品 ID 与标题保留，一次撤销恢复原内容。按「另存为新作品」后，当前作品取得新 ID，并保留该快照的正负文本。按「载入图片中的完整工作流」后，宿主载入归档中的图 `98ce82b9-5a5d-41bc-b2e9-2702de5d0095`，节点为 PromptIDE、EmptyImage 和 SaveImage。
- 单独插入 `cunnystyle` 时，展开图中的 LoRA Loader 数量及全部输入保持一致，一次撤销移除触发词。只应用 `test-role-b/fixture.safetensors` 并留空权重输入时，PrimitiveFloat 保持 0.67，CLIP 强度保持 1。
- 在测试图的 Checkpoint 控件为空时，从模型面板选择并应用 `waiIllustriousSDXL_v170.safetensors`。实际 CheckpointLoaderSimple 控件和展开后的 API 输入均为该文件，LoRA 路径和强度保持原值。

## 中文语义

- 独立路径启用安装。官方 uv 0.13.10 的归档大小和 SHA-256 匹配锁定记录。uv 已下载并使用 CPython 3.12.16 创建独立的 `venv`。
- GitHub 首次源码请求出现 TLS EOF。取得固定提交的官方 38,651,122 字节 tar.gz 后，安装器复用了该归档并解包源码。uv 实际解析 Windows 的 112 个锁定依赖，用时 5 分 59 秒，随后开始下载 CPU Torch 等 wheel。作者 bucket 的 9 个文件、Xet 标识、大小与上传时间均与清单对应。
- 112 个依赖已安装。在独立环境成功导入 Torch 2.15.0+cpu、SentenceTransformer、Hugging Face bucket SDK 和上游 FastAPI，CUDA 不可用。上游应用注册了 `/search`、`/related` 和 `/health`。
- 并行下载依赖期间，含解包文件的 uv 缓存在 27.09 秒内增加约 55.0 MB。Hugging Face 的两个 1 MiB 范围请求均返回 HTTP 206，BAAI 权重约 264 kB/s，词库向量约 87.8 kB/s。作者 bucket 的九个文件已下载并校验，合计 506,089,272 字节，其中 schema 4 四路向量文件 450,789,720 字节。
- 实际下载的 CSV 经上游预处理后与 Parquet 元数据的 55,028 个标签一一对应。影响增量构建判断的六个字段逐行一致。
- 在隔离副本中模拟缺少一个别名元数据文件。真实 bucket API 仅下载缺失的 `origin_database/tag_aliases_metadata.json`，其余八个文件按已校验的摘要复用。修复后完整校验通过。
- 语义生命周期测试验证启用前状态、重复启用复用同一安装任务，以及服务子进程退出时保留缺少缓存的诊断。另用本机 HTTP 与测试子进程验证活动查询期间保活、请求完成后空闲回收。网关测试覆盖上游 HTTP 200 的无效关联种子响应和关联条目字段。
- Windows CPU 环境已下载并校验 BAAI/bge-m3 的固定 revision，模型文件合计 2,293,315,801 字节。实际服务在 CPU 上使用 Torch 2.15.0+cpu，首轮就绪 43.76 秒，再启动 39.15 秒，进程树峰值工作集 3954.6 MiB。
- 查询「穿白色连衣裙、站在海边的女孩」耗时 0.288 秒，前三项为 `white_dress`、`white_jumpsuit` 和 `white_romper`。关联词查询耗时 0.019 秒，返回 `romper`、`jumpsuit` 等候选。无效标签收到上游 HTTP 200 业务错误。缩短空闲期后确认第一轮进程树回收，再次启动使用新 PID，显式停止后第二轮也完成回收。[实际结果](semantic-runtime.json)
- Chrome 在 ComfyUI 中从「查词」发起语义搜索，按需启动独立服务。查询和关联词均返回 HTTP 200，勾选候选时文本保持原样，确认插入后正面成为 `soft lighting, white_dress`。切到集成设置再返回，查询原文仍在。相同无效种子通过实际插件路由返回 HTTP 422 和 `NO_VALID_SEED_TAGS`。[浏览器与服务记录](semantic-runtime.json)
- Linux x64 有锁定平台清单，未运行实机安装。

## 复查命令

```powershell
python scripts/build_tag_dictionary.py --check
pnpm --dir frontend typecheck
pnpm --dir frontend test integrations
python -m unittest discover -s tests/integrations
```
