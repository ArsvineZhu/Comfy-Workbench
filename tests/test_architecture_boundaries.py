"""Repository-wide v2 architecture boundary and hygiene tests."""

from __future__ import annotations

import ast
import json
import re
import subprocess
import tomllib
import unittest
from pathlib import Path
from typing import cast

ROOT = Path(__file__).resolve().parents[1]
PRIVACY_EXCLUDES = (
    ":(exclude)local.toml",
    ":(exclude)studio_data",
    ":(exclude)legacy-readable-export",
    ":(exclude)user/prompt-ide",
    ":(exclude)custom_nodes/ComfyUI-Prompt-IDE/user",
)
FORBIDDEN_PY_MARKERS = ("# " + "type: ignore", "# " + "pyright: ignore")
FORBIDDEN_TS_MARKERS = ("@" + "ts-ignore", "@" + "ts-expect-error")
FORBIDDEN_AS_ANY = re.compile(r"\bas\s+any\b")
RUSQLITE_USE_RE = re.compile(r"\brusqlite\b")
FORBIDDEN_MIGRATION_RE = re.compile(r"\bALTER\s+TABLE\b|\bPRAGMA\s+table_info\b", re.IGNORECASE)


def _tracked_files(*prefixes: str) -> list[Path]:
    result = subprocess.run(
        ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", *prefixes, *PRIVACY_EXCLUDES],
        cwd=ROOT,
        capture_output=True,
        encoding="utf-8",
        check=True,
    )
    files: list[Path] = []
    for rel in result.stdout.rstrip("\0").split("\0"):
        if not rel:
            continue
        path = ROOT / rel
        if path.is_file() and not path.is_symlink():
            files.append(path)
    return files


def _imported_roots(source: str) -> set[str]:
    tree = ast.parse(source)
    roots: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                roots.add(alias.name.split(".", 1)[0])
        elif isinstance(node, ast.ImportFrom) and node.module:
            roots.add(node.module.split(".", 1)[0])
    return roots


class ArchitectureBoundaryTests(unittest.TestCase):
    def test_python_worker_sqlite_and_colab_boundaries(self) -> None:
        for path in _tracked_files("python", "scripts"):
            if path.suffix != ".py":
                continue
            rel = path.relative_to(ROOT).as_posix()
            imports = _imported_roots(path.read_text(encoding="utf-8"))
            self.assertNotIn("sqlite3", imports, f"sqlite3 must not be imported in {rel}")
            if "colab_cli" in imports:
                self.assertTrue(
                    rel.startswith("python/workbench_worker/colab/"),
                    f"colab_cli may only be imported under python/workbench_worker/colab/, found in {rel}",
                )

    def test_rust_sqlite_boundary(self) -> None:
        allowed_rusqlite = (
            "crates/platform/src/store/",
            "crates/platform/src/jobs/",
        )
        allowed_open = ("crates/platform/src/store/",)
        for path in _tracked_files("crates", "apps"):
            if path.suffix != ".rs":
                continue
            rel = path.relative_to(ROOT).as_posix()
            if "/tests/" in rel or rel.endswith("Cargo.toml"):
                continue
            text = path.read_text(encoding="utf-8")
            if RUSQLITE_USE_RE.search(text):
                self.assertTrue(
                    rel.startswith(allowed_rusqlite),
                    f"Direct rusqlite usage found outside crates/platform/src/{{store,jobs}} boundary: {rel}",
                )
            if "Connection::open" in text:
                self.assertTrue(
                    rel.startswith(allowed_open),
                    f"SQLite Connection::open found outside crates/platform/src/store/: {rel}",
                )

    def test_no_runtime_sqlite_migrations_in_crates(self) -> None:
        for path in _tracked_files("crates", "apps"):
            if path.suffix != ".rs":
                continue
            rel = path.relative_to(ROOT).as_posix()
            if "/tests/" in rel or rel.endswith("_tests.rs"):
                continue
            text = path.read_text(encoding="utf-8")
            self.assertIsNone(
                FORBIDDEN_MIGRATION_RE.search(text),
                f"Runtime SQLite migration (ALTER TABLE / PRAGMA table_info) forbidden in {rel}",
            )

    def test_cargo_workspace_layering(self) -> None:
        def workspace_deps(manifest_rel: str) -> set[str]:
            parsed = tomllib.loads((ROOT / manifest_rel).read_text(encoding="utf-8"))
            deps = cast("dict[str, object]", parsed.get("dependencies") or {})
            return {name for name in deps if name.startswith("workbench-")}

        self.assertEqual(
            workspace_deps("crates/contracts/Cargo.toml"),
            set(),
            "crates/contracts must not depend on any other workbench-* crate",
        )
        self.assertLessEqual(
            workspace_deps("crates/platform/Cargo.toml"),
            {"workbench-contracts"},
            "crates/platform may only depend on workbench-contracts among workspace crates",
        )
        self.assertLessEqual(
            workspace_deps("apps/server/Cargo.toml"),
            {"workbench-api", "workbench-contracts", "workbench-core", "workbench-platform"},
            "apps/server must wire through crates/{core,api,platform,contracts} rather than domain crates directly",
        )
        self.assertNotIn(
            "workbench-platform",
            workspace_deps("apps/cli/Cargo.toml"),
            "apps/cli must not depend directly on workbench-platform",
        )
        self.assertNotIn(
            "workbench-api",
            workspace_deps("apps/cli/Cargo.toml"),
            "apps/cli must not depend directly on workbench-api",
        )

    def test_no_type_suppression_markers_in_production_sources(self) -> None:
        for path in _tracked_files("python", "scripts", "apps", "packages", "crates", "custom_nodes", "e2e"):
            rel = path.relative_to(ROOT).as_posix()
            if (
                "/tests/" in rel
                or rel.endswith((".test.ts", ".test.tsx"))
                or rel.startswith(("packages/protocol/src/generated/", "python/workbench_worker/schemas/"))
            ):
                continue
            if path.suffix == ".py":
                text = path.read_text(encoding="utf-8")
                for marker in FORBIDDEN_PY_MARKERS:
                    self.assertNotIn(marker, text, f"Forbidden Python suppression '{marker}' in {rel}")
            elif path.suffix in {".ts", ".tsx"}:
                text = path.read_text(encoding="utf-8")
                for marker in FORBIDDEN_TS_MARKERS:
                    self.assertNotIn(marker, text, f"Forbidden TS suppression '{marker}' in {rel}")
                self.assertIsNone(FORBIDDEN_AS_ANY.search(text), f"Forbidden 'as any' cast in {rel}")

    def test_manifest_and_settings_specs_are_valid(self) -> None:
        manifest = tomllib.loads((ROOT / "manifest.toml").read_text(encoding="utf-8"))
        for key in ("repo", "runtime", "local_defaults", "comfyui", "sync", "verify", "colab_defaults", "models"):
            self.assertIn(key, manifest, f"manifest.toml missing section [{key}]")
        models = cast("list[object]", manifest["models"])
        self.assertGreater(len(models), 0)

        settings = json.loads((ROOT / "config" / "settings.json").read_text(encoding="utf-8"))
        self.assertIsInstance(settings, dict)
        self.assertIn("compute", settings)
        self.assertIn("appearance", settings)
        for group_name in ("compute", "appearance"):
            group = cast("dict[str, dict[str, object]]", settings[group_name])
            self.assertGreater(len(group), 0)
            for key, spec in group.items():
                self.assertIn("default", spec, f"settings.json {group_name}.{key} missing 'default'")
        self.assertTrue((ROOT / "data" / "tags" / "dictionary.wbdict.zst").is_file())


if __name__ == "__main__":
    _ = unittest.main()
