"""Dry unit tests for scripts/build_windows_portable.py (zero network calls)."""

from __future__ import annotations

import shutil
import tomllib
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from scripts.build_windows_portable import select_bundled_node_files, verify_version_parity

ROOT = Path(__file__).resolve().parents[1]


class PortableBuildSpecTests(unittest.TestCase):
    def test_workspace_and_tauri_versions_match(self) -> None:
        version = verify_version_parity(ROOT)
        self.assertTrue(version.startswith("2."), f"Expected v2 version, got {version!r}")

    def test_version_parity_rejects_mismatch(self) -> None:
        with TemporaryDirectory(prefix="portable-ver-") as tmp:
            root = Path(tmp)
            (root / "Cargo.toml").write_text('[workspace.package]\nversion = "2.0.0"\n', encoding="utf-8")
            tauri = root / "apps" / "desktop" / "src-tauri"
            tauri.mkdir(parents=True)
            (tauri / "Cargo.toml").write_text(
                '[package]\nname = "comfy-workbench"\nversion = "1.9.9"\n', encoding="utf-8"
            )
            with self.assertRaises(ValueError):
                _ = verify_version_parity(root)

    def test_bundled_node_selector_excludes_color_profiles_and_pycache(self) -> None:
        manifest = tomllib.loads((ROOT / "manifest.toml").read_text(encoding="utf-8"))
        with TemporaryDirectory(prefix="portable-nodes-") as tmp:
            root = Path(tmp)
            node_dir = root / "custom_nodes" / "ComfyUI-Prompt-IDE"
            _ = shutil.copytree(
                ROOT / "custom_nodes" / "ComfyUI-Prompt-IDE",
                node_dir,
                ignore=shutil.ignore_patterns("__pycache__", "user", ".venv*"),
            )
            profiles = node_dir / "prompt_ide" / "color_profiles"
            profiles.mkdir(parents=True, exist_ok=True)
            (profiles / "synthetic_user_profile.json").write_text("{}", encoding="utf-8")
            cache_dir = node_dir / "prompt_ide" / "__pycache__"
            cache_dir.mkdir(parents=True, exist_ok=True)
            (cache_dir / "stale.cpython-312.pyc").write_bytes(b"\x00\x00")

            selected = select_bundled_node_files(root, manifest)
            self.assertIn("ComfyUI-Prompt-IDE", selected)
            rel_paths = {rel.as_posix() for _, rel in selected["ComfyUI-Prompt-IDE"]}
            self.assertIn("__init__.py", rel_paths)
            self.assertIn("pyproject.toml", rel_paths)
            self.assertIn("workflows/erase-mask.png", rel_paths)
            self.assertIn("prompt_ide/workflow_modes.json", rel_paths)
            self.assertNotIn("prompt_ide/color_profiles/synthetic_user_profile.json", rel_paths)
            self.assertFalse(any("__pycache__" in rel or rel.endswith(".pyc") for rel in rel_paths))


if __name__ == "__main__":
    _ = unittest.main()
