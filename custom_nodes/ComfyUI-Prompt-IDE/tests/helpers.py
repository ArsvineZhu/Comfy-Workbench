"""Shared HTTP test harness and JSON narrowing helpers for Prompt IDE backend tests."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from uuid import uuid4

from aiohttp import web

from prompt_ide._types import JsonObject, is_json_dict, is_object_list


class FakeAppServer:
    def __init__(self) -> None:
        self.app: web.Application = web.Application()
        self.routes: web.RouteTableDef = web.RouteTableDef()


class FakeLibraryServer:
    def __init__(self, routes: web.RouteTableDef) -> None:
        self.routes: web.RouteTableDef = routes


def as_dict(value: object) -> JsonObject:
    if not is_json_dict(value):
        raise AssertionError(f"Expected JSON object, got {value!r}")
    return value


def as_list(value: object) -> list[object]:
    if not is_object_list(value):
        raise AssertionError(f"Expected JSON array, got {value!r}")
    return value


def as_str(value: object) -> str:
    if not isinstance(value, str):
        raise AssertionError(f"Expected str, got {value!r}")
    return value


async def wait_until(predicate: Callable[[], bool], *, timeout: float = 2.0) -> None:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while not predicate():
        if loop.time() >= deadline:
            raise AssertionError("Timed out waiting for async condition")
        await asyncio.sleep(0.005)


def sample_freeze(work_id: str, *, redacted_item: bool = True, trigger_raw: str = "si_endfield") -> JsonObject:
    return {
        "freezeId": str(uuid4()),
        "createdAt": "2026-12-01T12:00:00Z",
        "positive": f"{trigger_raw}, 1girl\nwide shot",
        "negative": "secret_neg, worst quality",
        "sourceMap": {"positive": [], "negative": []},
        "document": {
            "kind": "prompt-ide.document",
            "id": work_id,
            "title": "隐私测试作品",
            "references": [{"kind": "image", "provider": "comfy", "id": "secret-img-1", "name": "private_ref.png"}],
            "blockSeparator": {"positive": "\n", "negative": "\n"},
            "blocks": [
                {
                    "kind": "local",
                    "id": str(uuid4()),
                    "label": "本地分组",
                    "slot": None,
                    "enabled": True,
                    "locked": False,
                    "before": {"positive": None, "negative": None},
                    "content": {
                        "groupSeparator": {"positive": "\n", "negative": "\n"},
                        "groups": [
                            {
                                "id": str(uuid4()),
                                "title": "模型触发",
                                "note": "含私有触发词",
                                "scope": {"key": "work", "label": "作品"},
                                "categories": [{"key": "model-triggers", "label": "模型触发"}],
                                "enabled": True,
                                "locked": False,
                                "before": {"positive": None, "negative": None},
                                "lanes": {
                                    "positive": {
                                        "enabled": True,
                                        "separator": ", ",
                                        "runs": [
                                            {
                                                "kind": "tokens",
                                                "id": str(uuid4()),
                                                "before": None,
                                                "enabled": True,
                                                "locked": False,
                                                "origin": {"kind": "manual"},
                                                "prefix": "",
                                                "suffix": "",
                                                "separator": ", ",
                                                "items": [
                                                    {
                                                        "id": str(uuid4()),
                                                        "before": None,
                                                        "raw": trigger_raw,
                                                        "enabled": True,
                                                        "locked": False,
                                                        "redacted": redacted_item,
                                                        "interpretation": {"kind": "tag", "canonical": trigger_raw},
                                                        "origin": {"kind": "manual"},
                                                        "categories": [],
                                                    },
                                                    {
                                                        "id": str(uuid4()),
                                                        "before": None,
                                                        "raw": "1girl",
                                                        "enabled": True,
                                                        "locked": False,
                                                        "interpretation": {"kind": "tag", "canonical": "1girl"},
                                                        "origin": {"kind": "manual"},
                                                        "categories": [],
                                                    },
                                                ],
                                            }
                                        ],
                                    },
                                    "negative": {
                                        "enabled": True,
                                        "separator": ", ",
                                        "runs": [
                                            {
                                                "kind": "opaque",
                                                "id": str(uuid4()),
                                                "before": None,
                                                "enabled": True,
                                                "locked": False,
                                                "origin": {"kind": "manual"},
                                                "raw": "secret_neg, worst quality",
                                            }
                                        ],
                                    },
                                },
                            },
                        ],
                    },
                }
            ],
        },
    }
