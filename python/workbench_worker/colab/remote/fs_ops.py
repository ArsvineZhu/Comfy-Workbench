from __future__ import annotations

import base64
import json
import os
import pathlib
import shutil
import sys
from typing import cast

_CFG_B64 = ""


def _install_ssh_key(key: str) -> None:
    if not key:
        return
    ssh_dir = pathlib.Path.home() / ".ssh"
    ssh_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    ak = ssh_dir / "authorized_keys"
    lines = ak.read_text(encoding="utf-8").splitlines() if ak.is_file() else []
    if key not in lines:
        ak.write_text("\n".join([*lines, key]) + "\n", encoding="utf-8")
    ak.chmod(0o600)


def main() -> int:
    cfg = cast("dict[str, object]", json.loads(base64.b64decode(_CFG_B64).decode("utf-8")))
    op = str(cfg["op"])
    if op == "check_paths":
        paths = [pathlib.Path(str(p)) for p in cast("list[object]", cfg["paths"])]
        print(str(cfg["ok_marker"]) if all(p.is_file() for p in paths) else str(cfg["missing_marker"]), flush=True)
        return 0
    if op == "check_drive":
        mount_base, drive_root = str(cfg["mount_base"]), str(cfg["drive_root"])
        ok = os.path.isdir(mount_base)
        if ok:
            os.makedirs(drive_root, exist_ok=True)
            ok = os.path.isdir(drive_root)
        print("DRIVE_MOUNTED_OK" if ok else "DRIVE_MOUNTED_NO", flush=True)
        return 0 if ok else 2
    if op == "mkdir":
        pathlib.Path(str(cfg["path"])).mkdir(parents=True, exist_ok=True)
    elif op == "rmtree":
        shutil.rmtree(pathlib.Path(str(cfg["path"])), ignore_errors=True)
    elif op == "install_ssh_key":
        _install_ssh_key(str(cfg["public_key"]).strip())
    else:
        raise ValueError(f"Unsupported fs_ops op: {op!r}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
