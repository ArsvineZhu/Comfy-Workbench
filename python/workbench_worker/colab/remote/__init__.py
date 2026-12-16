from __future__ import annotations

import ast
import base64
import json
import pathlib
from collections.abc import Mapping

REMOTE_DIR = pathlib.Path(__file__).resolve().parent


def read_remote_script(filename: str) -> str:
    return (REMOTE_DIR / filename).read_text(encoding="utf-8")


def inject_cfg_b64(script_source: str, payload: Mapping[str, object]) -> str:
    encoded = base64.b64encode(json.dumps(dict(payload), ensure_ascii=False).encode("utf-8")).decode("ascii")
    needle = '_CFG_B64 = ""'
    if needle not in script_source:
        raise RuntimeError("Remote script template is missing _CFG_B64 placeholder.")
    return script_source.replace(needle, f'_CFG_B64 = "{encoded}"', 1)


def _strip_prologue_and_relative_imports(source: str) -> str:
    tree = ast.parse(source)
    lines = source.splitlines(keepends=True)
    skip: set[int] = set()
    for node in tree.body:
        if isinstance(node, ast.ImportFrom) and (
            (node.module == "__future__" and any(a.name == "annotations" for a in node.names)) or node.level > 0
        ):
            skip.update(range(node.lineno, (node.end_lineno or node.lineno) + 1))
    return "".join(ln for idx, ln in enumerate(lines, 1) if idx not in skip)


def compose_remote_script(
    entry: str,
    payload: Mapping[str, object] | None = None,
    *,
    deps: tuple[str, ...] = (),
) -> str:
    bodies = [
        f"{s}\n\n"
        for mod in (*deps, entry)
        if (s := _strip_prologue_and_relative_imports(read_remote_script(mod)).strip())
    ]
    composed = "from __future__ import annotations\n\n" + "".join(bodies)
    return inject_cfg_b64(composed, payload) if payload is not None else composed
