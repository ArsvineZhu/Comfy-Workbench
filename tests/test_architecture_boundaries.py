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
FORBIDDEN_WIN_OS_RE = re.compile(r"0x0800_0000|\bCREATE_NO_WINDOW\b|\bMoveFileExW\b|\\\\\?\\")
FORBIDDEN_LEGACY_BRAND_RE = re.compile(r"\bcomfy_studio\b|comfystudio", re.IGNORECASE)
FORBIDDEN_RAW_INTERNAL_API_ERROR_RE = re.compile(
    r"ApiError::new\(\s*ErrorCode::InternalError\s*,\s*[^)]*\bto_string\s*\(\)",
    re.DOTALL,
)
EXPECTED_VISION_MODELS = ("watermark_detector", "pixai_onnx", "pixai_config", "u2net")
VALID_CONFIG_KINDS = {"enum", "bool", "int", "float", "string", "path"}
VALID_CONFIG_AUDIENCES = {"owner", "agent", "internal"}
VALID_CONFIG_MUTABILITY = {"hotReload", "restartRequired", "bootOnly"}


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


def _is_prod_source(rel: str) -> bool:
    return (
        "/tests/" not in rel
        and not rel.endswith(("_tests.rs", ".test.ts", ".test.tsx"))
        and not rel.startswith(("packages/protocol/src/generated/", "python/workbench_worker/schemas/"))
    )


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
            if not _is_prod_source(rel):
                continue
            text = path.read_text(encoding="utf-8")
            self.assertIsNone(
                FORBIDDEN_MIGRATION_RE.search(text),
                f"Runtime SQLite migration (ALTER TABLE / PRAGMA table_info) forbidden in {rel}",
            )

    def test_no_inline_rust_tests_inside_src_directories(self) -> None:
        for path in _tracked_files("crates", "apps"):
            if path.suffix != ".rs":
                continue
            rel = path.relative_to(ROOT).as_posix()
            if "/src/" not in rel:
                continue
            self.assertFalse(
                rel.endswith("_tests.rs"),
                f"Rust test file must live under tests/ rather than src/: {rel}",
            )
            text = path.read_text(encoding="utf-8")
            self.assertIsNone(
                re.search(r"#\[\s*cfg\s*\(\s*test\s*\)\s*\]", text),
                f"Inline #[cfg(test)] forbidden inside src/; move tests to crate/app tests/: {rel}",
            )

    def test_frontend_styles_and_tests_separated_from_src(self) -> None:
        for path in _tracked_files("apps/desktop/src", "packages/client/src"):
            rel = path.relative_to(ROOT).as_posix()
            self.assertFalse(
                rel.endswith((".test.ts", ".test.tsx")),
                f"Frontend test file must live under tests/ rather than src/: {rel}",
            )
            if rel.startswith("apps/desktop/src/") and path.suffix == ".css":
                self.assertTrue(
                    rel.startswith("apps/desktop/src/styles/"),
                    f"Stylesheet must live under apps/desktop/src/styles/: {rel}",
                )

    def test_root_launchers_are_thin_shims_with_no_ps1(self) -> None:
        ps1_at_root = [
            path.relative_to(ROOT).as_posix()
            for path in _tracked_files(".")
            if path.parent == ROOT and path.suffix == ".ps1"
        ]
        self.assertEqual(ps1_at_root, [], f"Root .ps1 launchers must be replaced by .cmd/.sh shims: {ps1_at_root}")

        for stem in ("bootstrap", "start", "studio"):
            for ext in (".cmd", ".sh"):
                shim = ROOT / f"{stem}{ext}"
                self.assertTrue(shim.is_file(), f"Missing root launcher shim: {shim.name}")
                text = shim.read_text(encoding="utf-8")
                lines = text.splitlines()
                self.assertLessEqual(
                    len(lines),
                    25,
                    f"Root launcher shim {shim.name} must remain <= 25 lines (found {len(lines)})",
                )
                self.assertIsNotNone(
                    re.search(rf"launch\.py[\"']?\s+{stem}\b", text),
                    f"Root launcher shim {shim.name} must delegate to scripts/launch.py {stem}",
                )

    def test_windows_os_primitives_contained_in_platform_or_tauri_allowlist(self) -> None:
        tauri_allowlist = {
            "apps/desktop/src-tauri/src/lib.rs",
            "apps/desktop/src-tauri/src/sidecar.rs",
            "apps/desktop/src-tauri/src/window_transitions.rs",
        }
        for path in _tracked_files("crates", "apps"):
            if path.suffix != ".rs":
                continue
            rel = path.relative_to(ROOT).as_posix()
            if not _is_prod_source(rel):
                continue
            if rel.startswith("crates/platform/") or rel in tauri_allowlist:
                continue
            text = path.read_text(encoding="utf-8")
            self.assertIsNone(
                FORBIDDEN_WIN_OS_RE.search(text),
                f"Windows OS primitive (CREATE_NO_WINDOW / MoveFileExW / \\\\?\\) must stay in crates/platform/: {rel}",
            )

    def test_no_legacy_brand_identifiers_in_production_sources(self) -> None:
        for path in _tracked_files("crates", "apps", "packages", "python", "scripts", "custom_nodes"):
            if path.suffix not in {".rs", ".ts", ".tsx", ".py", ".ps1", ".sh"} and path.name not in {
                "Cargo.toml",
                "package.json",
            }:
                continue
            rel = path.relative_to(ROOT).as_posix()
            if not _is_prod_source(rel):
                continue
            text = path.read_text(encoding="utf-8")
            self.assertIsNone(
                FORBIDDEN_LEGACY_BRAND_RE.search(text),
                f"Legacy brand identifier (comfy_studio / comfystudio) forbidden in production source {rel}",
            )

    def test_no_raw_internal_error_to_string_in_domains_or_mcp(self) -> None:
        checked_prefixes = (
            "crates/auth/src/",
            "crates/assets/src/",
            "crates/dictionary/src/",
            "crates/models/src/",
            "crates/workflows/src/",
            "crates/generation/src/",
            "crates/compute/src/",
            "crates/vision/src/",
            "crates/training/src/",
            "crates/mcp/src/",
        )
        for path in _tracked_files("crates"):
            if path.suffix != ".rs":
                continue
            rel = path.relative_to(ROOT).as_posix()
            if not _is_prod_source(rel) or not rel.startswith(checked_prefixes):
                continue
            text = path.read_text(encoding="utf-8")
            self.assertIsNone(
                FORBIDDEN_RAW_INTERNAL_API_ERROR_RE.search(text),
                f"Raw InternalError from .to_string() forbidden in {rel}; project via DiagnosticError::to_api_error()",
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
            if not _is_prod_source(rel):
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
        for key in (
            "repo",
            "runtime",
            "vision_models",
            "local_defaults",
            "comfyui",
            "sync",
            "verify",
            "colab_defaults",
            "models",
        ):
            self.assertIn(key, manifest, f"manifest.toml missing section [{key}]")
        models = cast("list[object]", manifest["models"])
        self.assertGreater(len(models), 0)

        vision_models = cast("dict[str, dict[str, object]]", manifest["vision_models"])
        for model_key in EXPECTED_VISION_MODELS:
            self.assertIn(model_key, vision_models, f"manifest.toml missing [vision_models.{model_key}]")
            entry = vision_models[model_key]
            for field in ("name", "path", "url"):
                val = entry.get(field)
                self.assertIsInstance(val, str, f"manifest.toml [vision_models.{model_key}].{field} must be string")
                self.assertTrue(
                    str(val).strip(), f"manifest.toml [vision_models.{model_key}].{field} must be non-empty"
                )

        manifest_rs = (ROOT / "crates" / "platform" / "src" / "config" / "manifest.rs").read_text(encoding="utf-8")
        self.assertNotIn(
            "builtin_vision_models",
            manifest_rs,
            "crates/platform/src/config/manifest.rs must not hardcode builtin_vision_models fallback",
        )

        settings = json.loads((ROOT / "config" / "settings.json").read_text(encoding="utf-8"))
        self.assertIsInstance(settings, dict)
        for group_name in ("compute", "appearance", "runtime", "intelligence"):
            self.assertIn(group_name, settings, f"settings.json missing category '{group_name}'")
            group = cast("dict[str, dict[str, object]]", settings[group_name])
            self.assertGreater(len(group), 0)
            for key, spec in group.items():
                for field in (
                    "key",
                    "category",
                    "kind",
                    "default",
                    "descriptionKey",
                    "audience",
                    "mutability",
                    "impact",
                    "dependencies",
                ):
                    self.assertIn(field, spec, f"settings.json {group_name}.{key} missing '{field}'")
                self.assertEqual(spec["key"], key)
                self.assertEqual(spec["category"], group_name)
                kind = spec["kind"]
                default = spec["default"]
                self.assertIn(kind, VALID_CONFIG_KINDS, f"Invalid kind {kind!r} on {group_name}.{key}")
                self.assertIsInstance(default, str)
                self.assertIn(spec["audience"], VALID_CONFIG_AUDIENCES)
                self.assertIn(spec["mutability"], VALID_CONFIG_MUTABILITY)
                self.assertIsInstance(spec["impact"], str)
                self.assertTrue(str(spec["impact"]).strip())
                self.assertIsInstance(spec["dependencies"], list)
                if kind == "enum":
                    choices = spec.get("choices")
                    self.assertIsInstance(choices, list)
                    choices_list = cast("list[object]", choices)
                    self.assertGreater(len(choices_list), 0)
                    self.assertIn(default, choices_list, f"{group_name}.{key} default {default!r} not in choices")
                elif kind == "bool":
                    self.assertIn(default, ("true", "false"))
                elif kind in {"int", "float"}:
                    parsed = float(str(default))
                    if "min" in spec:
                        self.assertGreaterEqual(parsed, float(cast("int | float", spec["min"])))
                    if "max" in spec:
                        self.assertLessEqual(parsed, float(cast("int | float", spec["max"])))

        self.assertTrue((ROOT / "data" / "tags" / "dictionary.wbdict.zst").is_file())


if __name__ == "__main__":
    _ = unittest.main()
