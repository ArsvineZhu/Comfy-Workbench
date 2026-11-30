# comfy-kit

统一的 ComfyUI 可迁移工作台：一套代码与 [manifest.toml](manifest.toml) 清单同时支持：

1. **朋友本地 PC（Windows + RTX 5070 Ti 16G / 32G RAM 等，无需 Google 账号或 Colab）**：零系统 Python 污染，一键创建独立 Python 3.13 + PyTorch `cu130`（原生支持 Blackwell `sm_120`）环境，锁定 ComfyUI 与全部插件 commit，自动断点续传下载并按 SHA256 校验全部模型。
2. **作者本机（复用已有 `ComfyUI_windows_portable`）**：通过 `local.toml` 开启 `mode = "existing"`，原地复用现有 16 GB 模型与环境，同步工作流或向私有 GitHub Release 发版模型。
3. **作者云端 Colab**：内置完整 `comfy-kit cloud` / 兼容别名 `comfy-cloud`，与本地共享同一份 `manifest.toml` 版本与模型元数据。

> **隐私与边界说明**：本仓库不包含任何生成结果（`output/`）与参考素材（`input/`）；如果某条工作流需要参考图/遮罩图，请单独获取并放入对应 ComfyUI 的 `input/` 目录。仓库内的所有 `.safetensors` / `.pt` / `.pth` 等权重文件不进入 Git，而是通过 **公开 HuggingFace / GitHub 直链 + 私有 GitHub Release（`models-v1`）+ 离线导入** 分发。

---

## 一、部署指南

### 1. 前置条件

1. **NVIDIA 显卡驱动 ≥ 572.x**（RTX 5070 Ti / 50 系列必须使用支持 CUDA 12.8/13.0 的驱动）。
2. 安装 **Git for Windows**：<https://git-scm.com/download/win>
3. 私有 LoRA 获取方式二选一（**均无需注册 GitHub 账号**）：
   - **在线拉取（推荐）**：向作者索取一个仅针对 `comfy-kit` 仓库的只读 Fine-grained PAT（仅 `Contents: Read-only`）。
   - **离线导入**：如果作者直接把 LoRA 文件夹发给了你，记住目录路径即可。

### 2. 一键初始化与下载模型

**方式 A：无 GitHub 账号 + 只读 PAT 一条龙拉齐（推荐，全程自动下载全部 26 个模型 ≈ 15.73 GiB）**

```powershell
git clone https://x-access-token:<作者发的只读PAT>@github.com/ArsvineZhu/comfy-kit.git
cd comfy-kit
.\bootstrap.ps1
```

> 使用上述 URL 克隆后，`comfy-kit` 会自动从本地 `git origin` 读取同款只读 PAT 拉取 `models-v1` 私有 LoRA，后续 `git pull` 与 `comfy-kit update` 也无需再次输入 `-GithubToken` 或登录 `gh`。

**方式 B：已有协作账号登录（`gh auth login`）或离线 LoRA 目录**

```powershell
git clone https://github.com/ArsvineZhu/comfy-kit.git
cd comfy-kit
.\bootstrap.ps1
```

常用可选参数：

- **使用 HuggingFace 国内镜像**：
  ```powershell
  .\bootstrap.ps1 -HfMirror
  ```
- **已离线拿到 LoRA 文件夹**（先自动按 SHA256 归位本地文件夹，其余公开大模型再从网上下）：
  ```powershell
  .\bootstrap.ps1 -ImportDir "D:\收到的LoRA文件夹" -SkipRelease
  ```
- **先只拉核心模型（约 14.3 GiB，跳过额外角色 LoRA 加快体验）**：
  ```powershell
  .\bootstrap.ps1 -Group core
  ```
- **用普通 URL 克隆后临时传入只读 PAT 下载私有 Release**：
  ```powershell
  .\bootstrap.ps1 -GithubToken "github_pat_xxx"
  ```

> 说明：16 GB 显存 + 32 GB 内存请直接使用默认配置运行，**不要加 `--lowvram`**。全部运行文件装在仓库内被 `.gitignore` 忽略的 `runtime/` 目录中，不会改动系统全局 Python。

### 3. 日常启动、自检与同步更新

```powershell
# 启动本机 ComfyUI 并自动校验节点/模型后打开浏览器 http://127.0.0.1:8188
.\start.ps1
# 或直接调用全局命令：
comfy-kit start --open

# 环境与驱动/模型自检
comfy-kit doctor
comfy-kit models verify --sha256

# 跟进作者后续推送的工作流或插件更新
git pull
comfy-kit update
```

如后续想再补齐离线传入的模型或切换 `hf-mirror` 长期配置，可复制 [local.toml.example](local.toml.example) 为 `local.toml`（已被 `.gitignore` 忽略）。

---

## 二、作者维护与云端指南（本机 `existing` + Release + Colab）

### 1. 本机 `local.toml`（已忽略，不入库）

在本机 `comfy-kit/local.toml` 中设置：

```toml
[local]
mode = "existing"
comfy_root = "C:/Users/Arsvine/ComfyUI/ComfyUI_windows_portable/ComfyUI"
python_exe = "C:/Users/Arsvine/ComfyUI/ComfyUI_windows_portable/python_embeded/python.exe"
```

### 2. 日常维护与 Release 发版

```powershell
# 查看 26 个模型本地状态
comfy-kit models verify

# 将本机编辑过的工作流导入 Kit
comfy-kit sync-from-local

# 把新增/替换的私有 LoRA 或 TAESD 上传到私有 Release (`models-v1`)
comfy-kit release publish --source-dir "C:\Users\Arsvine\ComfyUI\ComfyUI_windows_portable\ComfyUI_Cloud_Upload\models"
comfy-kit release status
```

### Prompt IDE 开发与部署

在 `custom_nodes/ComfyUI-Prompt-IDE/` 编辑源码。使用 Node.js 24.22.3 或满足前端版本要求的新版 Node.js，并使用 `frontend/package.json` 指定的 pnpm。在 Kit 根目录运行以下命令。

```powershell
pnpm --dir custom_nodes/ComfyUI-Prompt-IDE/frontend install --frozen-lockfile
pnpm --dir custom_nodes/ComfyUI-Prompt-IDE/frontend run typecheck
pnpm --dir custom_nodes/ComfyUI-Prompt-IDE/frontend run test
pnpm --dir custom_nodes/ComfyUI-Prompt-IDE/frontend run build

# 更新 local.toml 指向的本机 ComfyUI
comfy-kit sync-to-local

# 更新 Colab 当前虚拟机和 Google Drive 的插件
comfy-cloud sync --live --plugins-only -s comfy-l4
```

提交前端源码时一起提交构建生成的 `web/`。安装和同步使用 Kit 的插件运行文件白名单，用户工作流仍由 `sync-from-local` 单独导入。使用前重启目标 ComfyUI，让它加载新的 Python 节点和前端资源。全套验证与独立 ZIP 打包命令见 [插件维护指南](custom_nodes/ComfyUI-Prompt-IDE/AGENTS.md)。

### 2.1 给朋友生成单仓库只读 Fine-grained PAT（免对方注册 GitHub 账号）

1. 打开 <https://github.com/settings/personal-access-tokens/new>（或在 GitHub 右上角头像 -> `Settings` -> `Developer settings` -> `Personal access tokens` -> `Fine-grained tokens`）。
2. `Repository access` 选择 **Only select repositories** -> 仅勾选 **`ArsvineZhu/comfy-kit`**。
3. `Permissions -> Repository permissions` 中仅将 **`Contents`** 设为 **`Read-only`**（其余全部保留 No access），设定有效期后生成。
4. 把 `git clone https://x-access-token:<PAT>@github.com/ArsvineZhu/comfy-kit.git` 发给朋友即可；随时在同页面 `Revoke` 即可立即收回访问权限。

### 3. Google Colab 云端调度（兼容原 `comfy-cloud` 命令）

`comfy-kit cloud ...` 与 `comfy-cloud ...` 完全等价，均读取同一份 `manifest.toml`：

```powershell
comfy-cloud doctor
comfy-cloud status
comfy-cloud up --gpu L4 --fallback A100 --open
comfy-cloud watch --gpu L4 --up
comfy-cloud sync --live -s comfy-l4 --restart
comfy-cloud down comfy-l4
comfy-cloud up --gpu L4 --share   # 起会话时附带一个手机能打开的公网链接
comfy-cloud share -s comfy-l4     # 给已在运行的会话补开手机链接
```

Prompt IDE 的离线词库随 `web/` 一起同步到 Colab。通过 SSH 隧道或分享链接打开 ComfyUI 时，浏览器从云端宿主获取词库和查词程序。启动检查会显示 `Prompt IDE keyword dictionary: ready`。若显示不可用，重新同步完整插件并重启云端 ComfyUI。

> `down` 同样能关掉在 Colab 网页端开启的会话（这类会话在 `colab sessions` 里显示为 `[?]`，官方 CLI 按名字关不掉）：它会按 endpoint 直接终止，并核实会话确实从服务器消失后才报告成功；只要还有会话在跑，退出码就是非零。
>
> `--share` / `share` 会在 Colab VM 上拉起 cloudflared 快速隧道并打印一个 `*.trycloudflare.com` 链接，手机浏览器打开即是 ComfyUI。链接是公开的（有链接就能用），每次随机、随会话关闭失效，别外传。
