"""Shared typing primitives, runtime protocols, and JSON narrowing helpers."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from typing import Protocol, TypeGuard

type JsonObject = dict[str, object]
type InputSpec = tuple[str | list[str], JsonObject] | tuple[str]
type PromptNodeMap = dict[str, JsonObject]


class HookServerProtocol(Protocol):
    def add_on_prompt_handler(self, handler: Callable[[JsonObject], JsonObject]) -> object: ...


def is_raw_dict(value: object) -> TypeGuard[dict[object, object]]:
    return isinstance(value, dict)


def is_json_dict(value: object) -> TypeGuard[JsonObject]:
    return is_raw_dict(value) and all(isinstance(key, str) for key in value)


def is_object_list(value: object) -> TypeGuard[list[object]]:
    return isinstance(value, list)


def is_object_tuple(value: object) -> TypeGuard[tuple[object, ...]]:
    return isinstance(value, tuple)


def is_object_sequence(value: object) -> TypeGuard[Sequence[object]]:
    return isinstance(value, list | tuple)
