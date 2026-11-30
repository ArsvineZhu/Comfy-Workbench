from __future__ import annotations

import asyncio
import hashlib
import json
import os
import platform
import shutil
import sys
import tarfile
import time
from collections.abc import Awaitable, Callable, Sequence
from pathlib import Path
from typing import TypedDict
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from zipfile import ZipFile

from .._types import JsonObject, is_json_dict, is_object_list

type ChildArg = str | Path
type ProgressPhaseCallback = Callable[[str | None], None]
type RunChildCallback = Callable[[Sequence[ChildArg], dict[str, str]], Awaitable[None]]


class UvAsset(TypedDict):
    platform: str
    name: str
    url: str
    bytes: int
    digest: str


class SemanticDeploymentConfig(TypedDict):
    defaultPort: int
    idleSeconds: float
    startupDeadlineSeconds: float
    queryUpstreamTimeoutSeconds: float


class SemanticRuntimeConfig(TypedDict):
    pythonVersion: str
    removeInheritedEnvironment: list[str]
    environment: dict[str, str]
    uvAssets: list[UvAsset]


def _expect_str(obj: JsonObject, key: str) -> str:
    val = obj.get(key)
    if not isinstance(val, str):
        raise RuntimeError(f"Invalid manifest field: {key}")
    return val


def _expect_int(obj: JsonObject, key: str) -> int:
    val = obj.get(key)
    if type(val) is not int:
        raise RuntimeError(f"Invalid manifest int field: {key}")
    return val


def _expect_float(obj: JsonObject, key: str) -> float:
    val = obj.get(key)
    if type(val) is int:
        return float(val)
    if type(val) is float:
        return val
    raise RuntimeError(f"Invalid manifest float field: {key}")


def _load_manifest() -> tuple[str, str, str, SemanticRuntimeConfig, SemanticDeploymentConfig]:
    raw: object = json.loads((SERVICE / "manifest.json").read_text(encoding="utf-8"))
    if not is_json_dict(raw):
        raise RuntimeError("Invalid services/semantic/manifest.json")
    revision = _expect_str(raw, "revision")
    repository = _expect_str(raw, "repository")
    model_raw = raw.get("model")
    if not is_json_dict(model_raw):
        raise RuntimeError("Invalid manifest model section")
    model_revision = _expect_str(model_raw, "revision")

    rt_raw = raw.get("runtime")
    if not is_json_dict(rt_raw):
        raise RuntimeError("Invalid manifest runtime section")
    remove_raw = rt_raw.get("removeInheritedEnvironment")
    env_raw = rt_raw.get("environment")
    assets_raw = rt_raw.get("uvAssets")
    if not is_object_list(remove_raw) or not is_json_dict(env_raw) or not is_object_list(assets_raw):
        raise RuntimeError("Invalid manifest runtime entries")

    assets: list[UvAsset] = []
    for item in assets_raw:
        if not is_json_dict(item):
            raise RuntimeError("Invalid manifest uvAsset item")
        assets.append({
            "platform": _expect_str(item, "platform"),
            "name": _expect_str(item, "name"),
            "url": _expect_str(item, "url"),
            "bytes": _expect_int(item, "bytes"),
            "digest": _expect_str(item, "digest"),
        })

    runtime: SemanticRuntimeConfig = {
        "pythonVersion": _expect_str(rt_raw, "pythonVersion"),
        "removeInheritedEnvironment": [item for item in remove_raw if isinstance(item, str)],
        "environment": {k: v for k, v in env_raw.items() if isinstance(v, str)},
        "uvAssets": assets,
    }

    dep_raw = raw.get("deployment")
    if not is_json_dict(dep_raw):
        raise RuntimeError("Invalid manifest deployment section")
    deployment: SemanticDeploymentConfig = {
        "defaultPort": _expect_int(dep_raw, "defaultPort"),
        "idleSeconds": _expect_float(dep_raw, "idleSeconds"),
        "startupDeadlineSeconds": _expect_float(dep_raw, "startupDeadlineSeconds"),
        "queryUpstreamTimeoutSeconds": _expect_float(dep_raw, "queryUpstreamTimeoutSeconds"),
    }
    return revision, repository, model_revision, runtime, deployment


SERVICE = Path(__file__).resolve().parents[2] / "services" / "semantic"
REVISION, REPOSITORY, MODEL_REVISION, RUNTIME, DEPLOYMENT = _load_manifest()


def python_path(root: Path) -> Path:
    return root / "venv" / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")


def environment(root: Path, *, offline: bool) -> dict[str, str]:
    env = os.environ.copy()
    for key in (
        *RUNTIME["removeInheritedEnvironment"],
        "VIRTUAL_ENV",
        "PYTHONHOME",
        "PYTHONPATH",
        "CONDA_PREFIX",
        "UV_PROJECT_ENVIRONMENT",
        "UV_PYTHON",
        "HF_ENDPOINT",
    ):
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
            if attempt == 2 or (isinstance(error, HTTPError) and error.code < 500):
                raise
            time.sleep(2 ** attempt)


def prepare_uv(root: Path) -> Path:
    machine = platform.machine().lower()
    architecture = {"amd64": "x86_64", "arm64": "aarch64"}.get(machine, machine)
    target = {"win32": "pc-windows-msvc", "linux": "unknown-linux-gnu", "darwin": "apple-darwin"}.get(sys.platform)
    asset = next((item for item in RUNTIME["uvAssets"] if item["platform"] == f"{architecture}-{target}"), None)
    if asset is None:
        raise RuntimeError("中文语义检索支持 Windows x64、Linux x64 和搭载 Apple 芯片的 Mac（macOS 14 或更新版本）。")
    if sys.platform == "darwin" and int(platform.mac_ver()[0].split(".")[0]) < 14:
        raise RuntimeError("中文语义检索需要 macOS 14 或更新版本。")
    windows = sys.platform == "win32"
    folder = root / "uv"
    folder.mkdir(exist_ok=True)
    archive = folder / asset["name"]

    def matches() -> bool:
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
                stream = package.extractfile(f"{name}/uv")
                if stream is None:
                    raise RuntimeError("uv 压缩包中缺少可执行文件。")
                with stream:
                    shutil.copyfileobj(stream, output)
    partial.chmod(0o755)
    partial.replace(executable)
    return executable


def prepare_source(root: Path) -> None:
    destination = root / "upstream"
    marker = destination / ".prompt-ide-revision"
    if marker.is_file() and marker.read_text(encoding="utf-8") == REVISION and all(
        (destination / name).is_file() for name in ("LICENSE", "api_fastapi.py", "core/engine.py")
    ):
        return
    archive = root / f"upstream-{REVISION}.tar.gz"
    package_root = f"{REPOSITORY.split('/')[-1]}-{REVISION}"

    def matches() -> bool:
        try:
            with tarfile.open(archive) as package:
                names = {member.name for member in package.getmembers() if member.isfile()}
                required = ("LICENSE", "api_fastapi.py", "core/engine.py")
                return all(f"{package_root}/{name}" in names for name in required)
        except (OSError, tarfile.TarError, EOFError):
            return False

    if not matches():
        download(f"https://codeload.github.com/{REPOSITORY}/tar.gz/{REVISION}", archive)
        if not matches():
            raise RuntimeError("语义服务源码归档与锁定提交不符。")
    staging = root / "source-staging"
    staging.mkdir(exist_ok=True)
    with tarfile.open(archive) as package:
        for member in package.getmembers():
            relative = Path(member.name)
            if (
                relative.is_absolute()
                or ".." in relative.parts
                or len(relative.parts) < 2
                or relative.parts[0] != package_root
            ):
                if member.isdir() and relative.parts == (package_root,):
                    continue
                raise RuntimeError("上游语义服务压缩包包含意外路径。")
            target = staging.joinpath(*relative.parts[1:])
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
            elif member.isfile():
                target.parent.mkdir(parents=True, exist_ok=True)
                source = package.extractfile(member)
                if source is None:
                    raise RuntimeError("无法读取上游压缩包文件。")
                with source, target.open("wb") as output:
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
    phase: ProgressPhaseCallback,
    run_child: RunChildCallback,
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
    requirements = SERVICE / "requirements.txt"
    await run_child([uv, "pip", "sync", "--python", venv_python, "--torch-backend", "cpu", requirements], env)
    phase("data")
    await run_child([venv_python, SERVICE / "download_assets.py", "--root", root], env)
    marker = root / "installed.json"
    pending = marker.with_suffix(".tmp")
    pending.write_text(json.dumps({"revision": REVISION, "model": MODEL_REVISION}), encoding="utf-8")
    pending.replace(marker)
