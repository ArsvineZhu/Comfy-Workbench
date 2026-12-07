"""Build a relocatable Windows x64 Workbench ZIP from the locked dependencies."""

from __future__ import annotations

import argparse
import hashlib
import platform
import shutil
import subprocess
import sys
import tomllib
import urllib.request
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import cast
from zipfile import ZIP_DEFLATED, ZipFile

from comfy_kit.bundled_nodes import bundled_node_files
from comfy_kit.manifest import load_kit_config

ROOT = Path(__file__).resolve().parents[1]
DESKTOP = ROOT / "apps" / "desktop"
TAURI = DESKTOP / "src-tauri"
TAG_DATABASE = Path("apps/desktop/src/studio/integrations/keyword/data/tags.json")
WINDOWS_TARGET = "x86_64-pc-windows-msvc"
PYTHON_VERSION = "3.14.10"
PYTHON_URL = f"https://www.python.org/ftp/python/{PYTHON_VERSION}/python-{PYTHON_VERSION}-embed-amd64.zip"
PYTHON_SHA256 = "90905e64a840557d8c1bc4f5b74db3d7ee85e3ffb217611cac1c7813acea4159"


def run_tool(name: str, *args: str, cwd: Path = ROOT) -> None:
    executable = shutil.which(name)
    if not executable:
        raise FileNotFoundError(f"Required build tool not found: {name}")
    _ = subprocess.run([executable, *args], cwd=cwd, check=True)


def build_desktop(target: Path) -> Path:
    run_tool("pnpm", "run", "build", cwd=DESKTOP)
    run_tool(
        "cargo",
        "build",
        "--locked",
        "--release",
        "--features",
        "custom-protocol",
        "--target-dir",
        str(target),
        "--bin",
        "comfy-studio",
        cwd=TAURI,
    )
    return target / "release" / "comfy-studio.exe"


def embed_python(runtime: Path, workspace: Path, source_archive: Path | None) -> None:
    archive = source_archive
    if archive is None:
        archive = workspace / "python.zip"
        with urllib.request.urlopen(PYTHON_URL, timeout=60) as response, archive.open("wb") as output:
            shutil.copyfileobj(response, output)
    with archive.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != PYTHON_SHA256:
            raise ValueError(f"Invalid CPython {PYTHON_VERSION} Windows archive SHA-256")
    with ZipFile(archive) as source:
        source.extractall(runtime)

    interpreter = runtime / "python.exe"
    site_packages = runtime / "Lib" / "site-packages"
    (runtime / "python314._pth").write_text("python314.zip\n.\nLib/site-packages\nimport site\n", encoding="utf-8")
    requirements = workspace / "requirements.txt"
    run_tool(
        "uv",
        "export",
        "--locked",
        "--no-dev",
        "--extra",
        "studio",
        "--extra",
        "cloud",
        "--no-emit-project",
        "--output-file",
        str(requirements),
        "--quiet",
    )
    install = ("pip", "install", "--python", str(interpreter), "--target", str(site_packages))
    run_tool("uv", *install, "--only-binary", ":all:", "--require-hashes", "-r", str(requirements))

    wheel_source = workspace / "wheel-source"
    wheel_source.mkdir()
    for name in ("pyproject.toml", "README.md"):
        _ = shutil.copy2(ROOT / name, wheel_source / name)
    _ = shutil.copytree(
        ROOT / "src",
        wheel_source / "src",
        ignore=shutil.ignore_patterns("__pycache__", "*.egg-info"),
    )
    wheel_dir = workspace / "wheels"
    run_tool("uv", "build", "--wheel", "--out-dir", str(wheel_dir), cwd=wheel_source)
    (wheel,) = wheel_dir.glob("*.whl")
    run_tool("uv", *install, "--no-deps", str(wheel))
    # Wheel launchers point at the build directory. The shipped launcher finds Python beside itself.
    run_tool(
        "rustc",
        "--edition=2021",
        "--target",
        WINDOWS_TARGET,
        "-C",
        "opt-level=s",
        "-C",
        "strip=symbols",
        str(TAURI / "src" / "colab_launcher.rs"),
        "-o",
        str(runtime / "colab.exe"),
    )


def resources(bundle: Path, workspace: Path) -> None:
    for relative in (Path("manifest.toml"), Path("local.toml.example"), TAG_DATABASE):
        target = bundle / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        _ = shutil.copy2(ROOT / relative, target)

    _ = shutil.copytree(DESKTOP / "dist", bundle / "apps/desktop/dist")
    empty_overrides = workspace / "build-overrides.toml"
    _ = empty_overrides.write_text("", encoding="utf-8")
    config = load_kit_config(manifest_path=ROOT / "manifest.toml", local_path=empty_overrides)
    (bundle / "workflows").mkdir()
    for workflow in config.sync.workflows:
        _ = shutil.copy2(ROOT / "workflows" / workflow, bundle / "workflows" / workflow)
    for name, files in bundled_node_files(config).items():
        for source, relative in files:
            target = bundle / "custom_nodes" / name / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            _ = shutil.copy2(source, target)


def build(output: Path, target: Path, python_archive: Path | None) -> Path:
    if sys.platform != "win32" or platform.machine().lower() not in {"amd64", "x86_64"}:
        raise ValueError("Build the Windows x64 portable archive on a Windows x64 host")
    project = cast(dict[str, str], tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))["project"])
    version = project["version"]
    desktop = cast(dict[str, str], tomllib.loads((TAURI / "Cargo.toml").read_text(encoding="utf-8"))["package"])
    if desktop["version"] != version:
        raise ValueError(f"Workbench version mismatch: Python {version}, desktop {desktop['version']}")
    name = f"Comfy-Workbench-{version}-windows-x64"
    archive = output / f"{name}.zip"
    if archive.exists():
        raise FileExistsError(f"Output archive already exists: {archive}")
    output.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix=".comfy-portable-", dir=output) as temporary:
        workspace = Path(temporary)
        bundle = workspace / name
        bundle.mkdir()
        executable = build_desktop(target)
        _ = shutil.copy2(executable, bundle / "Comfy Workbench.exe")
        resources(bundle, workspace)
        runtime = bundle / "runtime/python"
        embed_python(runtime, workspace, python_archive)
        package_launchers = runtime / "Lib/site-packages/bin"
        candidate = workspace / archive.name
        with ZipFile(candidate, "w", compression=ZIP_DEFLATED, compresslevel=5) as package:
            for path in sorted(bundle.rglob("*")):
                if path.is_file() and not path.is_relative_to(package_launchers):
                    package.write(path, path.relative_to(workspace).as_posix())
        _ = candidate.rename(archive)
    return archive


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "dist/portable")
    parser.add_argument("--cargo-target", type=Path, default=TAURI / "target/portable")
    parser.add_argument("--python-archive", type=Path, help="Use an already downloaded embeddable Python ZIP")
    args = parser.parse_args()
    print(build(args.output.resolve(), args.cargo_target.resolve(), args.python_archive))


if __name__ == "__main__":
    main()
