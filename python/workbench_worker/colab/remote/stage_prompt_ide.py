from __future__ import annotations

import pathlib
import shutil
import sys

from .runtime_probe import extract_tar_b64_safe, load_cfg_b64, resolve_drive_root

_CFG_B64 = ""


def main() -> int:
    cfg = load_cfg_b64(_CFG_B64)
    try:
        drive_root = resolve_drive_root(cfg, default_fallback=False)
    except RuntimeError as exc:
        print(str(exc), file=sys.stderr)
        return 1
    dest_dir, comfy_cn_dir = pathlib.Path(str(cfg["dest_dir"])), pathlib.Path(str(cfg["comfy_custom_node_dir"]))
    if str(drive_root) == "/content/comfy_workspace" and not str(cfg["drive_root"]).startswith(str(drive_root)):
        dest_dir = drive_root / "local_custom_nodes" / comfy_cn_dir.name
    extract_tar_b64_safe(str(cfg["archive_b64"]), dest_dir)
    if comfy_cn_dir.parent.is_dir():
        if comfy_cn_dir.exists():
            shutil.rmtree(comfy_cn_dir)
        shutil.copytree(dest_dir, comfy_cn_dir, ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "*.pyo"))
    print(f"PROMPT_IDE_STAGED {dest_dir}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
