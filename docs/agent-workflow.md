# Comfy Workbench 开发与 Agent 指南

用 [仓库索引](../INDEX.md) 定位入口，用[术语表](../GLOSSARY.md) 确认业务对象。修改一条业务路径时，从用户操作跟到它的前端入口、HTTP 或 CLI 入口、业务实现与存储，再沿同一条路径验证结果。需要索引时先运行 `codegraph index`，索引保存在本机，可从源码重建。

## 准备开发环境

```sh
uv sync --locked --extra studio --dev
pnpm --dir apps/desktop install --frozen-lockfile
```

只改 Python 时运行第一条，只改前端时运行第二条。依赖就绪后，通过 `uv run --no-sync` 使用当前环境。使用本机已有的 PyTorch 和 NumPy，可以直接给 Prompt IDE 检查传入 Python 可执行文件。检查也可用 uv 的离线缓存准备仓库下的 `.venv-prompt-ide`。首次缺少 CPU 测试依赖时加 `--install-torch`，之后复用这个环境。

## 检查与耗时

| 变动范围 | 从仓库根目录运行 |
| --- | --- |
| 控制面、CLI、测试与 Python 脚本 | `uv run --no-sync python scripts/verify_repo.py core` |
| Studio、Hub、前端依赖边界与构建 | `uv run --no-sync python scripts/verify_repo.py desktop` |
| 无头 ComfyUI 节点 | `uv run --no-sync python scripts/verify_repo.py prompt-ide --prompt-ide-python PATH` |
| 文件长度 | `uv run --no-sync python scripts/verify_repo.py length` |
| 全仓库 | `uv run --no-sync python scripts/verify_repo.py --prompt-ide-python PATH` |

可以一次指定多个范围，默认并行运行最多三个。可用 `--jobs 1` 串行复测耗时，或用 `--verbose` 查看通过项的工具输出，包括耗时最长的 Python 测试。给 Agent 加 `--json`，可直接读取每项的 `name`、`exit_code`、`seconds`，以及失败或长度警告的 `output`。超出告警行数会报告 `WARN`，超出上限会报告 `BLOCK` 并返回失败。CI 和本地共用同一入口。[校验命令源码](../scripts/verify_repo.py)

## 用合成数据调试

- Studio 的编译、提交、进度和归档可以用 `tests/test_studio_unified.py` 中的 `test_workflows_compile_state_and_mock_run_sse` 验证。测试用临时 SQLite、临时工作区和本机模拟 ComfyUI。执行 `core` 检查时，工具会注入临时运行配置与数据目录。
- Hub 的素材、历史、LoRA 和算力测试见 `tests/test_studio_media_and_nsfw.py`、`tests/test_studio_lora_workbench.py` 和 `tests/test_studio_hub_and_compute.py`。为新的网络场景添加模拟响应时，从 HTTP 请求、事件与持久化记录判断行为。
- 前端只改一条流程时，可以用 `pnpm --dir apps/desktop run test <测试文件>`。检查真实交互时，给开发页面提供合成 API 响应，并验证 loading、成功、失败与返回时的行为。
- 查询工作台设置字段、允许值和默认值，用 `uv run --no-sync comfy-studio settings schema`。它直接读取共享设置定义，适合在修改设置 UI、HTTP 或 CLI 前查看。
- 定位请求耗时，先在浏览器网络面板看 `Server-Timing` 的 `workbench` 指标，再检查响应大小与并行请求。普通接口的指标覆盖读取、业务执行与序列化。生成进度使用事件流，按提交、首帧和归档完成分别计时。

## 让测试保护用户目标

围绕用户操作、业务规则和可观察结果选择测试。模拟网络和模型边界时，让真实界面与业务代码参与；不要用模拟出来的界面证明界面已经工作。色彩提取应检查颜色接近程度、主体与背景的取舍，而不是把某次计算得到的精确色值固定成标准答案。工作流测试应验证控件与场景行为，节点编号可以随工作流整理变化。

数据格式、安全边界和对外协议需要精确断言；内部实现细节只在它们直接影响用户结果时检查。发现旧测试记录了不合理的现状时，先明确期望行为，再调整实现和测试。
