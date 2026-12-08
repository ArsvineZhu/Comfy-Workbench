"""Test package override extending lookup into the real python/workbench_worker package."""

from __future__ import annotations

from pathlib import Path

_REAL_PKG = Path(__file__).resolve().parents[4] / "python" / "workbench_worker"
if _REAL_PKG.is_dir():
    _real_str = str(_REAL_PKG)
    if _real_str not in __path__:
        __path__.append(_real_str)
