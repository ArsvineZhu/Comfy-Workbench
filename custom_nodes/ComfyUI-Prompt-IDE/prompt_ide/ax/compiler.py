"""Document compilation helper used after server-side AX redaction."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from typing import Literal

from .._types import JsonObject, is_json_dict, is_object_list


def active_block_content(block: Mapping[str, object]) -> JsonObject | None:
    if block.get("kind") == "asset":
        working = block.get("working")
        if is_json_dict(working):
            return working
        pinned = block.get("pinned")
        if is_json_dict(pinned):
            asset = pinned.get("asset")
            if is_json_dict(asset):
                content = asset.get("content")
                return content if is_json_dict(content) else None
        return None
    content = block.get("content")
    return content if is_json_dict(content) else None


def _compile_sequence(
    items: Sequence[object],
    default_sep: str,
    before_fn: Callable[[JsonObject], str | None],
    body_fn: Callable[[JsonObject], str],
) -> str:
    pieces: list[str] = []
    for child in items:
        if not is_json_dict(child) or not child.get("enabled", True):
            continue
        body = body_fn(child)
        if not body:
            continue
        gap = before_fn(child)
        if pieces:
            pieces.append(default_sep if gap is None else gap)
        pieces.append(body)
    return "".join(pieces)


def _before_side(side: Literal["positive", "negative"]) -> Callable[[JsonObject], str | None]:
    def getter(node: JsonObject) -> str | None:
        before = node.get("before")
        if not is_json_dict(before):
            return None
        val = before.get(side)
        return val if isinstance(val, str) else None

    return getter


def _before_single(node: JsonObject) -> str | None:
    val = node.get("before")
    return val if isinstance(val, str) else None


def _item_raw_text(item: JsonObject) -> str:
    raw = item.get("raw")
    return raw if isinstance(raw, str) else ""


def _str_or_default(mapping: object, key: str, default: str) -> str:
    if is_json_dict(mapping):
        value = mapping.get(key)
        if isinstance(value, str):
            return value
    return default


def _compile_run(run: JsonObject) -> str:
    if run.get("kind") == "opaque":
        raw = run.get("raw")
        return raw if isinstance(raw, str) else ""
    items_raw = run.get("items")
    if not is_object_list(items_raw):
        return ""
    sep = _str_or_default(run, "separator", ", ")
    joined = _compile_sequence(items_raw, sep, _before_single, _item_raw_text)
    if not joined:
        return ""
    prefix = _str_or_default(run, "prefix", "")
    suffix = _str_or_default(run, "suffix", "")
    return f"{prefix}{joined}{suffix}"


def _compile_side(doc: Mapping[str, object], side: Literal["positive", "negative"]) -> str:
    blocks_raw = doc.get("blocks")
    if not is_object_list(blocks_raw):
        return ""
    block_sep = _str_or_default(doc.get("blockSeparator"), side, "\n")

    def compile_group(group: JsonObject) -> str:
        lanes = group.get("lanes")
        if not is_json_dict(lanes):
            return ""
        lane = lanes.get(side)
        if not is_json_dict(lane) or not lane.get("enabled", True):
            return ""
        runs_raw = lane.get("runs")
        if not is_object_list(runs_raw):
            return ""
        lane_sep = _str_or_default(lane, "separator", ", ")
        return _compile_sequence(runs_raw, lane_sep, _before_single, _compile_run)

    def compile_block(block: JsonObject) -> str:
        content = active_block_content(block)
        if content is None:
            return ""
        groups_raw = content.get("groups")
        if not is_object_list(groups_raw):
            return ""
        group_sep = _str_or_default(content.get("groupSeparator"), side, "\n")
        return _compile_sequence(groups_raw, group_sep, _before_side(side), compile_group)

    return _compile_sequence(blocks_raw, block_sep, _before_side(side), compile_block)


def compile_document_sides(doc: Mapping[str, object]) -> tuple[str, str]:
    """Compile positive and negative prompt strings from a prompt document mapping."""
    return _compile_side(doc, "positive"), _compile_side(doc, "negative")
