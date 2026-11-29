import asyncio
import hashlib
import json
import os
import platform
import shutil
import sys
import tarfile
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from zipfile import ZipFile

SERVICE = Path(__file__).resolve().parents[2] / "services" / "semantic"
MANIFEST = json.loads((SERVICE / "manifest.json").read_text(encoding="utf-8"))
RUNTIME = MANIFEST["runtime"]
REVISION = MANIFEST["revision"]


def python_path(root: Path) -> Path:
    return root / "venv" / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")


def environment(root: Path, *, offline: bool) -> dict[str, str]:
    env = os.environ.copy()
    for key in (*RUNTIME["removeInheritedEnvironment"], "VIRTUAL_ENV", "PYTHONHOME", "PYTHONPATH",
                "CONDA_PREFIX", "UV_PROJECT_ENVIRONMENT", "UV_PYTHON", "HF_ENDPOINT"):
        env.pop(key, None)
    env.update(RUNTIME["environment"])
    if not offline:
        env.update(HF_HUB_OFFLINE="0", TRANSFORMERS_OFFLINE="0")
    env.update(
        UV_PYTHON_INSTALL_DIR=str(root / "python"),
        UV_CACHE_DIR=str(root / "uv-cache"),
        HF_HOME=str(root / "hf-cache"),
        PYTHONUTF8="1",
        PYTHONUNBUFFERED="1",
    )
    return env


def download(url: str, destination: Path) -> None:
    partial = destination.with_suffix(destination.suffix + ".part")
    request = Request(url, headers={"User-Agent": "ComfyUI-Prompt-IDE"})
    for attempt in range(3):
        try:
            with urlopen(request, timeout=60) as response, partial.open("wb") as output:
                shutil.copyfileobj(response, output, length=1024 * 1024)
            partial.replace(destination)
            return
        except (URLError, TimeoutError) as error:
            if attempt == 2 or isinstance(error, HTTPError) and error.code < 500:
                raise
            time.sleep(2 ** attempt)


def prepare_uv(root: Path) -> Path:
    if platform.machine().lower() not in {"amd64", "x86_64"} or sys.platform not in {"win32", "linux"}:
        raise RuntimeError("中文语义检索需要 Windows x64 或 Linux x64。")
    windows = sys.platform == "win32"
    asset = next(item for item in RUNTIME["uvAssets"] if ("windows" in item["name"]) == windows)
    folder = root / "uv"
    folder.mkdir(exist_ok=True)
    archive = folder / asset["name"]

    def matches():
        if not archive.is_file() or archive.stat().st_size != asset["bytes"]:
            return False
        with archive.open("rb") as stream:
            return "sha256:" + hashlib.file_digest(stream, "sha256").hexdigest() == asset["digest"]

    if not matches():
        download(asset["url"], archive)
        if not matches():
            raise RuntimeError("uv 压缩包摘要与发行记录不符。")
    executable = folder / ("uv.exe" if windows else "uv")
    partial = executable.with_suffix(executable.suffix + ".part")
    with partial.open("wb") as output:
        if windows:
            with ZipFile(archive) as package, package.open("uv.exe") as stream:
                shutil.copyfileobj(stream, output)
        else:
            with tarfile.open(archive) as package:
                name = asset["name"].removesuffix(".tar.gz")
                with package.extractfile(f"{name}/uv") as stream:
                    shutil.copyfileobj(stream, output)
    partial.chmod(0o755)
    partial.replace(executable)
    return executable


def prepare_source(root: Path) -> None:
    destination = root / "upstream"
    marker = destination / ".prompt-ide-revision"
    if marker.is_file() and marker.read_text(encoding="utf-8") == REVISION:
        if all((destination / name).is_file() for name in ("LICENSE", "api_fastapi.py", "core/engine.py")):
            return
    archive = root / f"upstream-{REVISION}.tar.gz"
    package_root = f"{MANIFEST['repository'].split('/')[-1]}-{REVISION}"

    def matches():
        try:
            with tarfile.open(archive) as package:
                names = {member.name for member in package.getmembers() if member.isfile()}
                required = ("LICENSE", "api_fastapi.py", "core/engine.py")
                return all(f"{package_root}/{name}" in names for name in required)
        except (OSError, tarfile.TarError, EOFError):
            return False

    if not matches():
        download(f"https://codeload.github.com/{MANIFEST['repository']}/tar.gz/{REVISION}", archive)
        if not matches():
            raise RuntimeError("语义服务源码归档与锁定提交不符。")
    staging = root / "source-staging"
    staging.mkdir(exist_ok=True)
    with tarfile.open(archive) as package:
        for member in package.getmembers():
            relative = Path(member.name)
            if (relative.is_absolute() or ".." in relative.parts or len(relative.parts) < 2
                    or relative.parts[0] != package_root):
                if member.isdir() and relative.parts == (package_root,):
                    continue
                raise RuntimeError("上游语义服务压缩包包含意外路径。")
            target = staging.joinpath(*relative.parts[1:])
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
            elif member.isfile():
                target.parent.mkdir(parents=True, exist_ok=True)
                with package.extractfile(member) as source, target.open("wb") as output:
                    shutil.copyfileobj(source, output)
            else:
                raise RuntimeError("上游语义服务压缩包包含非常规文件。")
    if not all((staging / name).is_file() for name in ("LICENSE", "api_fastapi.py", "core/engine.py")):
        raise RuntimeError("语义服务源码不完整。")
    (staging / marker.name).write_text(REVISION, encoding="utf-8")
    if destination.exists():
        shutil.rmtree(destination)
    staging.replace(destination)


async def run_install(
    root: Path,
    phase,
    run_child,
) -> None:
    root.mkdir(parents=True, exist_ok=True)
    env = environment(root, offline=False)
    phase("runtime")
    uv = await asyncio.to_thread(prepare_uv, root)
    version = RUNTIME["pythonVersion"]
    isolation_flags = ["--no-bin"]
    if sys.platform == "win32":
        isolation_flags.append("--no-registry")
    await run_child([uv, "python", "install", *isolation_flags, version], env)
    venv_python = python_path(root)
    if not venv_python.is_file():
        await run_child([uv, "venv", "--managed-python", "--python", version, root / "venv"], env)

    phase("source")
    await asyncio.to_thread(prepare_source, root)
    phase("dependencies")
    requirements = SERVICE / ("requirements-windows.txt" if sys.platform == "win32" else "requirements-linux.txt")
    await run_child([uv, "pip", "sync", "--python", venv_python, "--torch-backend", "cpu", requirements], env)
    phase("data")
    await run_child([venv_python, SERVICE / "download_assets.py", "--root", root], env)
    marker = root / "installed.json"
    pending = marker.with_suffix(".tmp")
    pending.write_text(json.dumps({"revision": REVISION, "model": MANIFEST["model"]["revision"]}), encoding="utf-8")
    pending.replace(marker)
