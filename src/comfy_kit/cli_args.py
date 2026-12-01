"""Typed extraction helpers for `argparse.Namespace` values."""

from __future__ import annotations

import argparse

from comfy_kit.types import as_seq


def opt_str(args: argparse.Namespace, name: str) -> str | None:
    val: object = getattr(args, name, None)
    return val if isinstance(val, str) and val else None


def arg_str(args: argparse.Namespace, name: str, default: str = "") -> str:
    val: object = getattr(args, name, None)
    return val if isinstance(val, str) else default


def opt_int(args: argparse.Namespace, name: str) -> int | None:
    val: object = getattr(args, name, None)
    return val if isinstance(val, int) and not isinstance(val, bool) else None


def arg_int(args: argparse.Namespace, name: str, default: int) -> int:
    val = opt_int(args, name)
    return val if val is not None else default


def arg_bool(args: argparse.Namespace, name: str) -> bool:
    return bool(getattr(args, name, False))


def arg_str_list(args: argparse.Namespace, name: str) -> list[str]:
    val = as_seq(getattr(args, name, None))
    return [str(x) for x in val] if val is not None else []
