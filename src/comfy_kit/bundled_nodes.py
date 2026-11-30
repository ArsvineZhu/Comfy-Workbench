"""Select and install Kit's bundled node runtime files."""

from __future__ import annotations

import pathlib
import shutil
import tempfile

from comfy_kit.types import KitConfig

PROMPT_IDE = "ComfyUI-Prompt-IDE"
_EXCLUDED = {"__pycache__", ".cache", "user", "node_modules", "venv"}


def bundled_node_files(cfg: KitConfig) -> dict[str, list[tuple[pathlib.Path, str]]]:
    result: dict[str, list[tuple[pathlib.Path, str]]] = {}
    for name in cfg.bundled_nodes:
        root = cfg.repo_root / "custom_nodes" / name
        files = [root / "__init__.py"]
        if name == PROMPT_IDE:
            files.extend(root / filename for filename in cfg.sync.prompt_ide_files)
            for directory in cfg.sync.prompt_ide_dirs:
                files.extend((root / directory).rglob("*"))
            assets = root / "web/assets"
            if not (root / "web/prompt-ide.js").is_file() or not any(assets.glob("tags-*.json")):
                raise FileNotFoundError(f"Prompt IDE runtime is incomplete. Build the frontend in {root / 'frontend'}.")
        if not (root / "__init__.py").is_file():
            raise FileNotFoundError(f"Bundled node is missing from Kit: {root}")
        selected: list[tuple[pathlib.Path, str]] = []
        for file in sorted(set(files)):
            relative = file.relative_to(root)
            if _EXCLUDED.intersection(relative.parts) or file.suffix in {".pyc", ".pyo"}:
                continue
            if file.is_file() and not file.is_symlink():
                selected.append((file, relative.as_posix()))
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
        if _EXCLUDED.intersection(rel.parts):
            continue
        if entry.is_symlink() or entry.is_file():
            if rel.as_posix() not in expected_files:
                entry.unlink()
        elif entry.is_dir() and not any(entry.iterdir()):
            entry.rmdir()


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
            previous = stage / "previous"
            incoming.mkdir()
            for source, relative in files:
                output = incoming / relative
                output.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(source, output)
            had_target = target.exists() or target.is_symlink()
            if had_target:
                try:
                    target.rename(previous)
                except PermissionError:
                    if target.is_dir() and not target.is_symlink():
                        _sync_directory_in_place(incoming, target)
                        continue
                    raise
            try:
                incoming.rename(target)
            except OSError:
                if had_target:
                    previous.rename(target)
                raise
    return nodes
