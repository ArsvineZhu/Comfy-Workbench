import ast
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PROMPT_IDE_ROOT = ROOT / "custom_nodes" / "ComfyUI-Prompt-IDE"

TYPE_IGNORE = "# type" + ": ignore"
PYRIGHT_IGNORE = "# pyright" + ": ignore"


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

    def test_sqlite3_isolated_to_stores_and_error_boundary(self) -> None:
        violations: list[str] = []
        allowed_stores = {
            (ROOT / "src" / "comfy_studio" / "assets" / "store.py").resolve(),
            (ROOT / "src" / "comfy_studio" / "api" / "prompt_store.py").resolve(),
        }
        allowed_imports = allowed_stores | {(ROOT / "src" / "comfy_studio" / "api" / "server.py").resolve()}
        for path in _iter_python_files(ROOT / "src"):
            resolved = path.resolve()
            targets = _imported_targets(path, ROOT / "src")
            if resolved not in allowed_imports and any(t == "sqlite3" or t.startswith("sqlite3.") for t in targets):
                violations.append(f"{path.relative_to(ROOT)} imports sqlite3")
            if resolved not in allowed_stores:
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

    def test_pure_lora_modules_never_import_api_assets_or_comfy_kit(self) -> None:
        lora_dir = ROOT / "src" / "comfy_studio" / "lora"
        pure_files = [
            lora_dir / name
            for name in (
                "audit.py",
                "audit_data.py",
                "masks.py",
                "prepare.py",
                "project.py",
                "train_builder.py",
                "train_progress.py",
            )
        ]
        violations: list[str] = []
        for path in _iter_python_files(*pure_files):
            for target in _imported_targets(path, ROOT / "src"):
                if any(
                    target == prefix or target.startswith(f"{prefix}.")
                    for prefix in ("comfy_kit", "comfy_studio.api", "comfy_studio.assets")
                ):
                    violations.append(f"{path.relative_to(ROOT)} -> {target}")
        self.assertEqual(violations, [])

    def test_prompt_ide_ax_never_imports_integrations(self) -> None:
        package_root = PROMPT_IDE_ROOT / "prompt_ide"
        violations: list[str] = []
        for path in _iter_python_files(package_root / "ax"):
            for target in _imported_targets(path, package_root):
                if (
                    target == "integrations"
                    or target.startswith("integrations.")
                    or target == "prompt_ide.integrations"
                    or target.startswith("prompt_ide.integrations.")
                ):
                    violations.append(f"{path.relative_to(ROOT)} -> {target}")
        self.assertEqual(violations, [])

    def test_prompt_ide_library_never_imports_ax_or_integrations(self) -> None:
        package_root = PROMPT_IDE_ROOT / "prompt_ide"
        violations: list[str] = []
        for path in _iter_python_files(package_root / "library"):
            for target in _imported_targets(path, package_root):
                if any(
                    target == forbidden
                    or target.startswith(f"{forbidden}.")
                    or target == f"prompt_ide.{forbidden}"
                    or target.startswith(f"prompt_ide.{forbidden}.")
                    for forbidden in ("ax", "integrations")
                ):
                    violations.append(f"{path.relative_to(ROOT)} -> {target}")
        self.assertEqual(violations, [])

    def test_no_python_type_ignore_suppressions(self) -> None:
        targets = [
            ROOT / "src",
            ROOT / "tests",
            ROOT / "scripts",
            ROOT / "custom_nodes" / "FineKnobs",
            PROMPT_IDE_ROOT / "__init__.py",
            PROMPT_IDE_ROOT / "prompt_ide",
            PROMPT_IDE_ROOT / "scripts",
            PROMPT_IDE_ROOT / "services" / "semantic",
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
