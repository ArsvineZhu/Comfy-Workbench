import argparse
import json
import os
from collections.abc import Iterator
from pathlib import Path
from tempfile import NamedTemporaryFile
from zipfile import ZIP_DEFLATED, ZipFile

PREFIX = "ComfyUI-Prompt-IDE"
CANONICAL_WORKFLOW = "CunnyLite-EX-V1.json"
REQUIRED = [
    "__init__.py",
    "pyproject.toml",
    "requirements.txt",
    "contracts/document.schema.json",
    "data/tags/NOTICE.md",
    "data/tags/LICENSE-TagComplete",
    "data/tags/LICENSE-TagComplete-CN",
    "data/tags/amenorira/LICENSE",
    "services/semantic/manifest.json",
    "services/semantic/requirements.txt",
    "workflows/erase-mask.png",
    "docs/usage.md",
    "docs/dependencies.md",
    "docs/workflow.md",
    "docs/ax-agent-manual.md",
]
DIRECTORIES = ("prompt_ide", "web", "services/semantic")
EXCLUDED = {"__pycache__", ".pytest_cache", ".git", ".venv", "node_modules"}


def resolve_canonical_workflow(root: Path, override: Path | None = None) -> Path:
    if override is not None:
        return override.resolve()
    kit_copy = root.parents[1] / "workflows" / CANONICAL_WORKFLOW
    if kit_copy.is_file():
        return kit_copy
    local_copy = root / "workflows" / CANONICAL_WORKFLOW
    if local_copy.is_file():
        return local_copy
    raise ValueError(f"Missing canonical workflow: {kit_copy}")


def archive_entries(root: Path, workflow_path: Path | None = None) -> Iterator[tuple[Path, str]]:
    for relative in REQUIRED:
        file = root / relative
        if not file.is_file():
            raise ValueError(f"Missing release file: {relative}")
    scripts = {file.relative_to(root / "web").as_posix() for file in (root / "web").rglob("*.js")}
    if scripts != {"prompt-ide.js"}:
        raise ValueError(f"Expected a single ComfyUI JavaScript entry, got {scripts}")
    if not list((root / "web" / "assets").glob("*.mjs")):
        raise ValueError("Missing compiled worker or feature module")
    wf_file = resolve_canonical_workflow(root, workflow_path)
    workflow = json.loads(wf_file.read_text(encoding="utf-8"))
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
    yield wf_file, f"workflows/{CANONICAL_WORKFLOW}"
    for file in sorted(entries):
        yield file, file.relative_to(root).as_posix()


def package(root: Path, output: Path, workflow_path: Path | None = None) -> None:
    entries = list(archive_entries(root, workflow_path))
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
    parser.add_argument("--workflow", type=Path, default=None)
    parser.add_argument("--out", type=Path, default=Path("dist/ComfyUI-Prompt-IDE.zip"))
    options = parser.parse_args()
    package(options.plugin_root.resolve(), options.out.resolve(), options.workflow)
