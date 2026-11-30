import argparse
import json
import os
from collections.abc import Iterator
from pathlib import Path
from tempfile import NamedTemporaryFile
from zipfile import ZIP_DEFLATED, ZipFile

PREFIX = "ComfyUI-Prompt-IDE"
REQUIRED = [
    "__init__.py",
    "pyproject.toml",
    "requirements.txt",
    "contracts/document.schema.json",
    "data/tags/NOTICE.md",
    "services/semantic/manifest.json",
    "services/semantic/requirements.txt",
    "sources/upstream-lock.json",
    "workflows/portrait-production.json",
    "workflows/erase-mask.png",
    "docs/usage.md",
    "docs/dependencies.md",
    "fixtures/v4-workflow.json",
]
DIRECTORIES = ("prompt_ide", "web", "services/semantic", "docs", "sources", "data/tags")
EXCLUDED = {"__pycache__", ".pytest_cache", ".git", ".venv", "node_modules"}


def archive_entries(root: Path) -> Iterator[tuple[Path, str]]:
    for relative in REQUIRED:
        file = root / relative
        if not file.is_file():
            raise ValueError(f"Missing release file: {relative}")
    scripts = {file.relative_to(root / "web").as_posix() for file in (root / "web").rglob("*.js")}
    if scripts != {"prompt-ide.js"}:
        raise ValueError(f"Expected a single ComfyUI JavaScript entry, got {scripts}")
    if not list((root / "web" / "assets").glob("*.mjs")):
        raise ValueError("Missing compiled worker or feature module")
    workflow = json.loads((root / "workflows" / "portrait-production.json").read_text(encoding="utf-8"))
    if len(workflow.get("definitions", {}).get("subgraphs", [])) != 9:
        raise ValueError("Expected nine native subgraph definitions in the exported production workflow")

    entries = {root / relative for relative in REQUIRED}
    for directory in DIRECTORIES:
        entries.update(file for file in (root / directory).rglob("*") if file.is_file()
                       and file.suffix not in {".pyc", ".pyo"} and not file.is_symlink()
                       and EXCLUDED.isdisjoint(file.relative_to(root).parts))
    # The license text from each copy bundled by Vite accompanies the runtime distribution.
    licenses = {
        "Vue": "vue/LICENSE",
        "Ajv": "ajv/LICENSE",
        "Ajv-formats": "ajv-formats/LICENSE",
        "MiniSearch": "minisearch/LICENSE.txt",
        "YAML": "yaml/LICENSE",
    }
    for name, relative in licenses.items():
        license_path = root / "frontend" / "node_modules" / relative
        if not license_path.is_file():
            raise ValueError(f"Missing {name} license. Install the frozen frontend dependencies before packaging.")
        yield license_path, f"docs/licenses/{name}.txt"
    for file in sorted(entries):
        yield file, file.relative_to(root).as_posix()


def package(root: Path, output: Path) -> None:
    entries = list(archive_entries(root))
    output.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=output.parent, prefix=".prompt-ide-", suffix=".zip", delete=False) as file:
        temporary = Path(file.name)
    try:
        with ZipFile(temporary, "w", compression=ZIP_DEFLATED, compresslevel=6) as archive:
            for file, relative in entries:
                archive.write(file, f"{PREFIX}/{relative}")
        with ZipFile(temporary) as archive:
            damaged = archive.testzip()
            if damaged:
                raise ValueError(f"Corrupt ZIP member: {damaged}")
        os.replace(temporary, output)
    finally:
        temporary.unlink(missing_ok=True)
    print(f"{output} ({len(entries)} files, {output.stat().st_size:,} bytes)")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Package the prebuilt ComfyUI Prompt IDE extension.")
    parser.add_argument("--plugin-root", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--out", type=Path, default=Path("dist/ComfyUI-Prompt-IDE.zip"))
    options = parser.parse_args()
    package(options.plugin_root.resolve(), options.out.resolve())
