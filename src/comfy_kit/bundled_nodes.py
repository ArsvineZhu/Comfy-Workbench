"""Select and install Kit's bundled node runtime files."""

from __future__ import annotations

import fnmatch
import pathlib
import shutil
import tempfile

from comfy_kit.types import BundledNodeSyncSpec, KitConfig

_EXCLUDED_PARTS = frozenset({"__pycache__"})
_EXCLUDED_SUFFIXES = frozenset({".pyc", ".pyo"})


def _matches_any_glob(rel_posix: str, patterns: tuple[str, ...]) -> bool:
    return any(fnmatch.fnmatch(rel_posix, pattern) for pattern in patterns)


def bundled_node_files(cfg: KitConfig) -> dict[str, list[tuple[pathlib.Path, str]]]:
    result: dict[str, list[tuple[pathlib.Path, str]]] = {}
    for name in cfg.bundled_nodes:
        root = cfg.repo_root / "custom_nodes" / name
        if not (root / "__init__.py").is_file():
            raise FileNotFoundError(f"Bundled node is missing from Kit: {root}")
        spec = cfg.sync.bundled_nodes.get(name, BundledNodeSyncSpec())
        files = [root / "__init__.py", *(root / filename for filename in spec.files)]
        for directory in spec.dirs:
            files.extend((root / directory).rglob("*"))
        selected: list[tuple[pathlib.Path, str]] = []
        for file in sorted(set(files)):
            relative = file.relative_to(root)
            rel_posix = relative.as_posix()
            if (
                _EXCLUDED_PARTS.intersection(relative.parts)
                or file.suffix in _EXCLUDED_SUFFIXES
                or _matches_any_glob(rel_posix, spec.exclude_globs)
            ):
                continue
            if file.is_file() and not file.is_symlink():
                selected.append((file, rel_posix))
        result[name] = selected
    return result


def _sync_directory_in_place(incoming: pathlib.Path, target: pathlib.Path) -> None:
    expected_files: set[str] = set()
    for src in incoming.rglob("*"):
        if not src.is_file():
            continue
        rel = src.relative_to(incoming)
        expected_files.add(rel.as_posix())
        dst = target / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)

    for entry in sorted(target.rglob("*"), key=lambda path: len(path.parts), reverse=True):
        rel = entry.relative_to(target)
        if _EXCLUDED_PARTS.intersection(rel.parts):
            continue
        if entry.is_symlink() or entry.is_file():
            if rel.as_posix() not in expected_files:
                entry.unlink()
        elif entry.is_dir() and not any(entry.iterdir()):
            entry.rmdir()


def atomic_replace_directory(incoming: pathlib.Path, target: pathlib.Path, *, stage_dir: pathlib.Path) -> None:
    """Replace `target` with `incoming` atomically, falling back to in-place sync when locked on Windows."""
    previous = stage_dir / "previous"
    had_target = target.exists() or target.is_symlink()
    if had_target:
        try:
            target.rename(previous)
        except PermissionError:
            if target.is_dir() and not target.is_symlink():
                _sync_directory_in_place(incoming, target)
                return
            raise
    try:
        incoming.rename(target)
    except OSError:
        if had_target:
            previous.rename(target)
        raise


def install_bundled_nodes(cfg: KitConfig, target_dir: pathlib.Path) -> dict[str, list[tuple[pathlib.Path, str]]]:
    """Copy only the runtime to a host or staging directory."""
    source_dir = (cfg.repo_root / "custom_nodes").resolve()
    if target_dir.resolve().is_relative_to(source_dir):
        raise ValueError(f"Cannot install bundled nodes over Kit source: {target_dir}")

    nodes = bundled_node_files(cfg)
    target_dir.mkdir(parents=True, exist_ok=True)
    for name, files in nodes.items():
        target = target_dir / name
        with tempfile.TemporaryDirectory(prefix=".comfy-node-", dir=target_dir.parent) as staging:
            stage = pathlib.Path(staging)
            incoming = stage / "incoming"
            incoming.mkdir()
            for source, relative in files:
                output = incoming / relative
                output.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(source, output)
            atomic_replace_directory(incoming, target, stage_dir=stage)
    return nodes
