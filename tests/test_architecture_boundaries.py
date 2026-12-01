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
        for path in _iter_python_files(ROOT / "src" / "comfy_kit"):
            for target in _imported_targets(path, ROOT / "src"):
                if target == "prompt_ide" or target.startswith("prompt_ide."):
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
