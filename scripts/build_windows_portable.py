"""Build a relocatable Windows x64 Comfy Workbench v2 ZIP from locked dependencies."""

from __future__ import annotations

import argparse
import fnmatch
import hashlib
import platform
import shutil
import subprocess
import sys
import tomllib
import urllib.request
from collections.abc import Mapping
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import cast
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parents[1]
DESKTOP = ROOT / "apps" / "desktop"
TAURI = DESKTOP / "src-tauri"
PY_WORKER = ROOT / "python"
DICTIONARY_SNAPSHOT = Path("data/tags/dictionary.wbdict.zst")
SETTINGS_SPEC = Path("config/settings.json")
PYTHON_VERSION = "3.14.10"
PYTHON_URL = f"https://www.python.org/ftp/python/{PYTHON_VERSION}/python-{PYTHON_VERSION}-embed-amd64.zip"
PYTHON_SHA256 = "90905e64a840557d8c1bc4f5b74db3d7ee85e3ffb217611cac1c7813acea4159"
IGNORED_PARTS = frozenset({"__pycache__", ".pytest_cache", ".mypy_cache"})


def _as_table(value: object) -> dict[str, object]:
    return cast("dict[str, object]", value) if isinstance(value, dict) else {}


def _as_str_list(value: object) -> list[str]:
    if not isinstance(value, list):
        return []
    return [item for item in cast("list[object]", value) if isinstance(item, str)]


def run_tool(name: str, *args: str, cwd: Path = ROOT) -> None:
    executable = shutil.which(name)
    if not executable:
        raise FileNotFoundError(f"Required build tool not found: {name}")
    _ = subprocess.run([executable, *args], cwd=cwd, check=True)


def verify_version_parity(root: Path = ROOT) -> str:
    workspace_toml = tomllib.loads((root / "Cargo.toml").read_text(encoding="utf-8"))
    workspace_pkg = _as_table(_as_table(workspace_toml.get("workspace")).get("package"))
    workspace_version = workspace_pkg.get("version")
    if not isinstance(workspace_version, str) or not workspace_version.strip():
        raise ValueError("Missing [workspace.package].version in root Cargo.toml")

    tauri_toml = tomllib.loads((root / "apps/desktop/src-tauri/Cargo.toml").read_text(encoding="utf-8"))
    tauri_pkg = _as_table(tauri_toml.get("package"))
    tauri_version = tauri_pkg.get("version")
    if tauri_version != workspace_version:
        raise ValueError(f"Workbench version mismatch: workspace {workspace_version}, tauri {tauri_version!r}")
    return workspace_version


def _matches_exclude(rel_posix: str, patterns: list[str]) -> bool:
    return any(fnmatch.fnmatchcase(rel_posix, pat) for pat in patterns)


def select_bundled_node_files(root: Path, manifest: Mapping[str, object]) -> dict[str, list[tuple[Path, Path]]]:
    """Select custom_nodes files declared in manifest [sync.bundled_nodes], applying exclude_globs."""
    sync_tbl = _as_table(manifest.get("sync"))
    bundled_tbl = _as_table(sync_tbl.get("bundled_nodes"))
    selected: dict[str, list[tuple[Path, Path]]] = {}
    for node_name, raw_spec in bundled_tbl.items():
        spec = _as_table(raw_spec)
        node_root = root / "custom_nodes" / node_name
        if not node_root.is_dir():
            raise FileNotFoundError(f"Bundled node directory not found: {node_root}")
        excludes = _as_str_list(spec.get("exclude_globs"))
        seen: dict[str, tuple[Path, Path]] = {}

        for rel_file in _as_str_list(spec.get("files")):
            rel_path = Path(rel_file)
            rel_posix = rel_path.as_posix()
            src = node_root / rel_path
            if src.is_file() and not _matches_exclude(rel_posix, excludes):
                seen[rel_posix] = (src, rel_path)

        for rel_dir in _as_str_list(spec.get("dirs")):
            dir_path = node_root / rel_dir
            if not dir_path.is_dir():
                continue
            for file in sorted(dir_path.rglob("*")):
                if not file.is_file() or file.suffix == ".pyc":
                    continue
                rel_path = file.relative_to(node_root)
                if any(part in IGNORED_PARTS for part in rel_path.parts):
                    continue
                rel_posix = rel_path.as_posix()
                if not _matches_exclude(rel_posix, excludes):
                    seen[rel_posix] = (file, rel_path)

        selected[node_name] = [seen[key] for key in sorted(seen)]
    return selected


def build_binaries(rust_target: Path, tauri_target: Path) -> tuple[Path, Path, Path]:
    run_tool("pnpm", "run", "build", cwd=DESKTOP)
    run_tool(
        "cargo",
        "build",
        "--locked",
        "--release",
        "-p",
        "comfy-workbench-server",
        "-p",
        "workbench-cli",
        "--target-dir",
        str(rust_target),
        cwd=ROOT,
    )
    run_tool(
        "cargo",
        "build",
        "--locked",
        "--release",
        "--features",
        "custom-protocol",
        "--target-dir",
        str(tauri_target),
        "--bin",
        "comfy-workbench",
        cwd=TAURI,
    )
    return (
        tauri_target / "release" / "comfy-workbench.exe",
        rust_target / "release" / "comfy-workbench-server.exe",
        rust_target / "release" / "workbench.exe",
    )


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
        "--project",
        str(PY_WORKER),
        "--extra",
        "colab",
        "--no-emit-project",
        "--output-file",
        str(requirements),
        "--quiet",
    )
    install = ("pip", "install", "--python", str(interpreter), "--target", str(site_packages))
    run_tool("uv", *install, "--only-binary", ":all:", "--require-hashes", "-r", str(requirements))

    wheel_source = workspace / "wheel-source"
    _ = shutil.copytree(
        PY_WORKER,
        wheel_source,
        ignore=shutil.ignore_patterns("__pycache__", "*.egg-info", ".venv", "tests"),
    )
    wheel_dir = workspace / "wheels"
    run_tool("uv", "build", "--wheel", "--out-dir", str(wheel_dir), cwd=wheel_source)
    (wheel,) = wheel_dir.glob("*.whl")
    run_tool("uv", *install, "--no-deps", str(wheel))

    scripts_dir = runtime / "Scripts"
    scripts_dir.mkdir(parents=True, exist_ok=True)
    launcher = (
        '@echo off\r\n"%~dp0..\\python.exe" -c "import sys; from colab_cli.cli import main; sys.exit(main())" %*\r\n'
    )
    _ = (scripts_dir / "colab.cmd").write_bytes(launcher.encode("ascii"))


def stage_resources(bundle: Path, root: Path = ROOT) -> None:
    for relative in (Path("manifest.toml"), Path("local.toml.example"), SETTINGS_SPEC, DICTIONARY_SNAPSHOT):
        target = bundle / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        _ = shutil.copy2(root / relative, target)

    _ = shutil.copytree(root / "apps/desktop/dist", bundle / "apps/desktop/dist")
    manifest = tomllib.loads((root / "manifest.toml").read_text(encoding="utf-8"))
    workflows = _as_str_list(_as_table(manifest.get("sync")).get("workflows"))
    (bundle / "workflows").mkdir(exist_ok=True)
    for workflow in workflows:
        _ = shutil.copy2(root / "workflows" / workflow, bundle / "workflows" / workflow)

    for node_name, files in select_bundled_node_files(root, manifest).items():
        for source, relative in files:
            target = bundle / "custom_nodes" / node_name / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            _ = shutil.copy2(source, target)


def build(output: Path, rust_target: Path, tauri_target: Path, python_archive: Path | None) -> Path:
    if sys.platform != "win32" or platform.machine().lower() not in {"amd64", "x86_64"}:
        raise ValueError("Build the Windows x64 portable archive on a Windows x64 host")
    version = verify_version_parity(ROOT)
    name = f"Comfy-Workbench-{version}-windows-x64"
    archive = output / f"{name}.zip"
    if archive.exists():
        raise FileExistsError(f"Output archive already exists: {archive}")
    output.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix=".comfy-portable-", dir=output) as temporary:
        workspace = Path(temporary)
        bundle = workspace / name
        bundle.mkdir()
        desktop_exe, server_exe, cli_exe = build_binaries(rust_target, tauri_target)
        _ = shutil.copy2(desktop_exe, bundle / "Comfy Workbench.exe")
        _ = shutil.copy2(server_exe, bundle / "comfy-workbench-server.exe")
        _ = shutil.copy2(cli_exe, bundle / "workbench.exe")
        stage_resources(bundle, ROOT)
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
    parser.add_argument("--rust-target", type=Path, default=ROOT / "target/portable")
    parser.add_argument("--cargo-target", type=Path, default=TAURI / "target/portable")
    parser.add_argument("--python-archive", type=Path, help="Use an already downloaded embeddable Python ZIP")
    args = parser.parse_args()
    print(build(args.output.resolve(), args.rust_target.resolve(), args.cargo_target.resolve(), args.python_archive))


if __name__ == "__main__":
    main()
