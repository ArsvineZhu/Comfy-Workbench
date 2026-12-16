from __future__ import annotations

import json
import os
import pathlib
import subprocess
import sys
from typing import cast


def main() -> int:
    cfg = cast("dict[str, object]", json.loads(sys.argv[1]))
    cmd = [str(x) for x in cast("list[object]", cfg["cmd"])]
    env = {**os.environ, "PYTHONPATH": str(cfg["py_path"]), "PYTHONUTF8": "1"}
    with open(str(cfg["log"]), "w", encoding="utf-8") as log_fh:
        proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=log_fh, stderr=subprocess.STDOUT, env=env)
        pathlib.Path(str(cfg["pid"])).write_text(str(proc.pid), encoding="utf-8")
        rc = proc.wait()
        pathlib.Path(str(cfg["exit"])).write_text(str(rc), encoding="utf-8")
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
