import ast
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PROMPT_IDE_ROOT = ROOT / "custom_nodes" / "ComfyUI-Prompt-IDE"

TYPE_IGNORE = "# type" + ": ignore"
PYRIGHT_IGNORE = "# pyright" + ": ignore"
_RUNTIME_MIGRATION_RE = re.compile(r"\b(?:ALTER\s+TABLE|PRAGMA\s+table_info)\b", re.IGNORECASE)
_IMPURE_LORA_FILES = frozenset(
    {
        "tagger.py",
        "colab_ops.py",
        "colab_dataset_sync.py",
        "colab_train_ops.py",
        "colab_remote_scripts.py",
    }
)


def _iter_python_files(*directories: Path) -> list[Path]:
    files: list[Path] = []
    for directory in directories:
        if directory.is_file():
            files.append(directory)
        elif directory.is_dir():
            files.extend(
                path
                for path in sorted(directory.rglob("*.py"))
                if "__pycache__" not in path.parts and ".venv" not in path.parts
            )
    return files


def _imported_targets(path: Path, package_root: Path) -> set[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    rel_parts = list(path.relative_to(package_root).with_suffix("").parts)
    if rel_parts and rel_parts[-1] == "__init__":
        rel_parts.pop()
    targets: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            targets.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            if node.level == 0:
                if node.module:
                    targets.add(node.module)
            else:
                up = node.level - 1
                base = rel_parts[: len(rel_parts) - up] if up <= len(rel_parts) else []
                resolved = ".".join([*base, node.module] if node.module else base)
                if resolved:
                    targets.add(resolved)
    return targets


class ArchitectureBoundaryTests(unittest.TestCase):
    def test_comfy_kit_never_imports_prompt_ide(self) -> None:
        violations: list[str] = []
        for path in _iter_python_files(ROOT / "src" / "comfy_kit", ROOT / "src" / "comfy_studio"):
            for target in _imported_targets(path, ROOT / "src"):
                if target == "prompt_ide" or target.startswith("prompt_ide."):
                    violations.append(f"{path.relative_to(ROOT)} -> {target}")
        self.assertEqual(violations, [])

    def test_colab_cli_isolated_to_sdk_adapter(self) -> None:
        violations: list[str] = []
        allowed = (ROOT / "src" / "comfy_kit" / "cloud" / "colab_sdk_adapter.py").resolve()
        for path in _iter_python_files(ROOT / "src"):
            if path.resolve() == allowed:
                continue
            for target in _imported_targets(path, ROOT / "src"):
                if target == "colab_cli" or target.startswith("colab_cli."):
                    violations.append(f"{path.relative_to(ROOT)} -> {target}")
        self.assertEqual(violations, [])

    def test_sqlite3_isolated_to_db_module(self) -> None:
        violations: list[str] = []
        allowed = (ROOT / "src" / "comfy_studio" / "db.py").resolve()
        for path in _iter_python_files(ROOT / "src"):
            if path.resolve() == allowed:
                continue
            targets = _imported_targets(path, ROOT / "src")
            if any(t == "sqlite3" or t.startswith("sqlite3.") for t in targets):
                violations.append(f"{path.relative_to(ROOT)} imports sqlite3")
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
            for node in ast.walk(tree):
                if (
                    isinstance(node, ast.Attribute)
                    and isinstance(node.value, ast.Name)
                    and node.value.id == "sqlite3"
                    and node.attr == "connect"
                ) or (
                    isinstance(node, ast.ImportFrom)
                    and node.module == "sqlite3"
                    and any(alias.name == "connect" for alias in node.names)
                ):
                    violations.append(f"{path.relative_to(ROOT)} calls sqlite3.connect")
        self.assertEqual(violations, [])

    def test_no_runtime_sqlite_migrations_in_src(self) -> None:
        violations: list[str] = []
        for path in _iter_python_files(ROOT / "src"):
            for lineno, line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
                if _RUNTIME_MIGRATION_RE.search(line):
                    violations.append(f"{path.relative_to(ROOT)}:{lineno}")
        self.assertEqual(violations, [])

    def test_local_toml_parsing_isolated_to_manifest_and_paths(self) -> None:
        allowed = {
            (ROOT / "src" / "comfy_kit" / "manifest.py").resolve(),
            (ROOT / "src" / "comfy_studio" / "paths.py").resolve(),
        }
        violations: list[str] = []
        for path in _iter_python_files(ROOT / "src"):
            if path.resolve() in allowed:
                continue
            source = path.read_text(encoding="utf-8")
            tree = ast.parse(source, filename=str(path))
            has_exact_local_toml = any(
                isinstance(node, ast.Constant) and node.value == "local.toml" for node in ast.walk(tree)
            )
            imports_tomllib = "tomllib" in _imported_targets(path, ROOT / "src")
            if has_exact_local_toml or (imports_tomllib and "local.toml" in source):
                violations.append(str(path.relative_to(ROOT)))
        self.assertEqual(violations, [])

    def test_pure_lora_modules_never_import_api_assets_services_or_comfy_kit(self) -> None:
        lora_dir = ROOT / "src" / "comfy_studio" / "lora"
        pure_files = [
            path
            for path in sorted(lora_dir.glob("*.py"))
            if path.name != "__init__.py" and path.name not in _IMPURE_LORA_FILES
        ]
        violations: list[str] = []
        for path in pure_files:
            for target in _imported_targets(path, ROOT / "src"):
                if any(
                    target == prefix or target.startswith(f"{prefix}.")
                    for prefix in ("comfy_kit", "comfy_studio.api", "comfy_studio.assets", "comfy_studio.services")
                ):
                    violations.append(f"{path.relative_to(ROOT)} -> {target}")
        self.assertEqual(violations, [])

    def test_no_python_type_ignore_suppressions(self) -> None:
        targets = [
            ROOT / "src",
            ROOT / "tests",
            ROOT / "scripts",
            PROMPT_IDE_ROOT / "__init__.py",
            PROMPT_IDE_ROOT / "prompt_ide",
            PROMPT_IDE_ROOT / "tests",
        ]
        offenders: list[str] = []
        for path in _iter_python_files(*targets):
            for lineno, line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
                if TYPE_IGNORE in line or PYRIGHT_IGNORE in line:
                    offenders.append(f"{path.relative_to(ROOT)}:{lineno}")
        self.assertEqual(offenders, [])


if __name__ == "__main__":
    unittest.main()
