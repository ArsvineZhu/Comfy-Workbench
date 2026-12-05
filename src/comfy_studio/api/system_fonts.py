"""Installed system font family enumeration."""

from __future__ import annotations

import ctypes
import functools
import shutil
import subprocess
import sys
from ctypes import wintypes

_LF_FACESIZE = 32
_DEFAULT_CHARSET = 1


class _LogFontW(ctypes.Structure):
    _fields_ = [
        ("lfHeight", wintypes.LONG),
        ("lfWidth", wintypes.LONG),
        ("lfEscapement", wintypes.LONG),
        ("lfOrientation", wintypes.LONG),
        ("lfWeight", wintypes.LONG),
        ("lfItalic", wintypes.BYTE),
        ("lfUnderline", wintypes.BYTE),
        ("lfStrikeOut", wintypes.BYTE),
        ("lfCharSet", wintypes.BYTE),
        ("lfOutPrecision", wintypes.BYTE),
        ("lfClipPrecision", wintypes.BYTE),
        ("lfQuality", wintypes.BYTE),
        ("lfPitchAndFamily", wintypes.BYTE),
        ("lfFaceName", wintypes.WCHAR * _LF_FACESIZE),
    ]


def _win32_fonts() -> list[str]:
    windll = getattr(ctypes, "windll", None)
    win_functype = getattr(ctypes, "WINFUNCTYPE", None)
    if windll is None or win_functype is None:
        return []

    families: set[str] = set()
    enum_proc_t = win_functype(
        ctypes.c_int, ctypes.POINTER(_LogFontW), ctypes.c_void_p, wintypes.DWORD, wintypes.LPARAM
    )

    def _collect(lpelfe: object, _lpntme: object, _font_type: int, _lparam: int) -> int:
        contents = getattr(lpelfe, "contents", None)
        name = str(getattr(contents, "lfFaceName", "")).strip()
        if name and not name.startswith("@"):
            families.add(name)
        return 1

    hdc = windll.user32.GetDC(0)
    if not hdc:
        return []
    try:
        lf = _LogFontW()
        lf.lfCharSet = _DEFAULT_CHARSET
        windll.gdi32.EnumFontFamiliesExW(hdc, ctypes.byref(lf), enum_proc_t(_collect), 0, 0)
    finally:
        windll.user32.ReleaseDC(0, hdc)
    return sorted(families, key=str.casefold)


def _fc_list_fonts() -> list[str]:
    exe = shutil.which("fc-list")
    if not exe:
        return []
    try:
        res = subprocess.run([exe, ":", "family"], capture_output=True, text=True, timeout=3, check=False)
    except (OSError, subprocess.SubprocessError):
        return []
    if res.returncode != 0:
        return []
    families = {part.strip() for line in res.stdout.splitlines() for part in line.split(",") if part.strip()}
    return sorted(families, key=str.casefold)


@functools.lru_cache(maxsize=1)
def _cached_system_fonts() -> tuple[str, ...]:
    return tuple(_win32_fonts() if sys.platform == "win32" else _fc_list_fonts())


def list_system_fonts() -> list[str]:
    """Return deduplicated installed system font family names sorted case-insensitively."""
    return list(_cached_system_fonts())
