from __future__ import annotations

import argparse
import datetime as dt
import fnmatch
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tomllib
from collections.abc import Mapping
from pathlib import Path
from typing import cast
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parents[1]
IGNORED_PARTS = frozenset({"__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", "tests"})
STATIC_FILES = (
    "manifest.toml",
    "local.toml.example",
    "config/registry.toml",
    "bootstrap.cmd",
    "start.cmd",
    "studio.cmd",
    "scripts/launch.py",
    "python/pyproject.toml",
)
TREE_SUBDIRS = ("data/tags", "data/vision", "data/training", "python/workbench_worker")
EXCLUDED_SUFFIXES = (".wbdict.zst", ".pyc")


def _as_table(value: object) -> dict[str, object]:
    return cast("dict[str, object]", value) if isinstance(value, dict) else {}


def _as_str_list(value: object) -> list[str]:
    return [it for it in cast("list[object]", value) if isinstance(it, str)] if isinstance(value, list) else []


def resolve_build_stamp(root: Path = ROOT, explicit: str | None = None) -> str:
    if explicit and explicit.strip():
        return explicit.strip()
    now_stamp = dt.datetime.now(dt.UTC).strftime("%Y%m%d.%H%M")
    sha7 = "unknown"
    if git_bin := shutil.which("git"):
        proc = subprocess.run(
            [git_bin, "-C", str(root), "rev-parse", "--short=7", "HEAD"], capture_output=True, text=True, check=False
        )
        if proc.returncode == 0 and proc.stdout.strip():
            sha7 = proc.stdout.strip()
    return f"{now_stamp}+{sha7}"


def sha256_file(path: Path) -> str:
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def _copy_file(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst)


def select_bundled_node_files(root: Path, manifest: Mapping[str, object]) -> dict[str, list[tuple[Path, Path]]]:
    selected: dict[str, list[tuple[Path, Path]]] = {}
    for node_name, raw_spec in _as_table(_as_table(manifest.get("sync")).get("bundled_nodes")).items():
        spec = _as_table(raw_spec)
        node_root = root / "custom_nodes" / node_name
        if not node_root.is_dir():
            raise FileNotFoundError(f"Bundled node directory missing: {node_root}")
        excludes = _as_str_list(spec.get("exclude_globs"))
        seen = dict[str, tuple[Path, Path]]()
        for rel_file in _as_str_list(spec.get("files")):
            rp = Path(rel_file)
            if (node_root / rp).is_file() and not any(fnmatch.fnmatchcase(rp.as_posix(), p) for p in excludes):
                seen[rp.as_posix()] = (node_root / rp, rp)
        for rel_dir in _as_str_list(spec.get("dirs")):
            if (dir_path := node_root / rel_dir).is_dir():
                for item in sorted(dir_path.rglob("*")):
                    if item.is_file() and item.suffix != ".pyc":
                        rp = item.relative_to(node_root)
                        if not any(p in IGNORED_PARTS for p in rp.parts) and not any(
                            fnmatch.fnmatchcase(rp.as_posix(), p) for p in excludes
                        ):
                            seen[rp.as_posix()] = (item, rp)
        selected[node_name] = [seen[k] for k in sorted(seen)]
    return selected


def compile_portable_binaries(stage_dir: Path, build_stamp: str, root: Path = ROOT) -> None:
    pnpm_bin = shutil.which("pnpm.cmd" if os.name == "nt" else "pnpm") or shutil.which("pnpm")
    go_bin = shutil.which("go")
    if not pnpm_bin or not go_bin:
        raise FileNotFoundError(f"Required build tool not found: {'pnpm' if not pnpm_bin else 'go'}")
    subprocess.run(
        [pnpm_bin, "--dir", str(root / "apps/desktop"), "run", "build"], cwd=root, stdout=sys.stderr, check=True
    )
    if not (root / "apps/desktop/dist/index.html").is_file():
        raise FileNotFoundError("Frontend build did not produce apps/desktop/dist/index.html")
    go_env = {**os.environ, "GOOS": "windows", "GOARCH": "amd64", "CGO_ENABLED": "0"}
    base_ld = f"-s -w -X comfy-workbench/internal/contract.Build={build_stamp}"
    desktop_pkg = "./cmd/desktop" if (root / "cmd/desktop").is_dir() else "./cmd/workbench"
    for out_name, ld, pkg in (
        ("workbench.exe", base_ld, "./cmd/workbench"),
        ("comfy-workbench.exe", f"-H=windowsgui {base_ld}", desktop_pkg),
    ):
        subprocess.run(
            [go_bin, "build", "-trimpath", "-ldflags", ld, "-o", str(stage_dir / out_name), pkg],
            cwd=root,
            env=go_env,
            stdout=sys.stderr,
            check=True,
        )


def stage_portable_resources(stage_dir: Path, root: Path = ROOT) -> None:
    for rel_str in STATIC_FILES:
        if (src := root / rel_str).is_file():
            _copy_file(src, stage_dir / rel_str)
    manifest = tomllib.loads((root / "manifest.toml").read_text(encoding="utf-8"))
    for wf_name in _as_str_list(_as_table(manifest.get("sync")).get("workflows")):
        if (wf_src := root / "workflows" / wf_name).is_file():
            _copy_file(wf_src, stage_dir / "workflows" / wf_name)
    for sub in TREE_SUBDIRS:
        if (sub_root := root / sub).is_dir():
            for item in sorted(sub_root.rglob("*")):
                if (
                    item.is_file()
                    and not item.name.endswith(EXCLUDED_SUFFIXES)
                    and not any(p in IGNORED_PARTS for p in item.relative_to(root).parts)
                ):
                    _copy_file(item, stage_dir / item.relative_to(root))
    if (dist_root := root / "apps/desktop/dist").is_dir():
        for asset in sorted(dist_root.rglob("*")):
            if asset.is_file():
                _copy_file(asset, stage_dir / "dist" / asset.relative_to(dist_root))
    for node_name, pairs in select_bundled_node_files(root, manifest).items():
        for src, rel_in_node in pairs:
            _copy_file(src, stage_dir / "custom_nodes" / node_name / rel_in_node)


def write_build_manifest(stage_dir: Path, build_stamp: str) -> Path:
    manifest_path = stage_dir / "BUILD_MANIFEST.json"
    entries = sorted(
        (
            {"bytes": it.stat().st_size, "path": it.relative_to(stage_dir).as_posix(), "sha256": sha256_file(it)}
            for it in stage_dir.rglob("*")
            if it.is_file() and it != manifest_path
        ),
        key=lambda row: str(row["path"]),
    )
    doc: dict[str, object] = {
        "app": "comfy-workbench",
        "binaries": ["comfy-workbench.exe", "workbench.exe"],
        "build": build_stamp,
        "files": entries,
        "target": "windows-amd64",
    }
    manifest_path.write_text(json.dumps(doc, indent=2, sort_keys=True) + "\n", encoding="utf-8", newline="\n")
    return manifest_path


def build_portable_package(
    output_dir: Path,
    *,
    root: Path = ROOT,
    build_stamp: str | None = None,
    stage_only: bool = False,
    prebuilt_binaries: Mapping[str, bytes] | None = None,
) -> Path:
    resolved_build = resolve_build_stamp(root, build_stamp)
    bundle_name = f"Comfy-Workbench-{resolved_build.replace('+', '-')}-windows-x64"
    if (stage_dir := output_dir / bundle_name).exists():
        shutil.rmtree(stage_dir)
    stage_dir.mkdir(parents=True, exist_ok=True)
    if prebuilt_binaries is not None:
        for bin_name, payload in prebuilt_binaries.items():
            (stage_dir / bin_name).write_bytes(payload)
    else:
        compile_portable_binaries(stage_dir, resolved_build, root)
    stage_portable_resources(stage_dir, root)
    write_build_manifest(stage_dir, resolved_build)
    if stage_only:
        return stage_dir
    zip_path = output_dir / f"{bundle_name}.zip"
    with ZipFile(zip_path, "w", compression=ZIP_DEFLATED, compresslevel=6) as zf:
        for item in sorted(stage_dir.rglob("*")):
            if item.is_file():
                zf.write(item, item.relative_to(output_dir).as_posix())
    return zip_path


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "dist/portable")
    parser.add_argument("--build", default=None)
    for flag in ("--stage-only", "--dry-run"):
        parser.add_argument(flag, action="store_true")
    args = parser.parse_args(argv)
    stamp = resolve_build_stamp(ROOT, args.build)
    if args.dry_run:
        print(json.dumps({"build": stamp, "output": str(args.output.resolve()), "target": "windows-amd64"}))
        return 0
    print(build_portable_package(args.output.resolve(), root=ROOT, build_stamp=stamp, stage_only=bool(args.stage_only)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
