"""Shared typing primitives, runtime protocols, and JSON narrowing helpers."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from typing import TYPE_CHECKING, Protocol, TypeGuard

if TYPE_CHECKING:
    from aiohttp import web

type JsonObject = dict[str, object]
type JsonScalar = str | int | float | bool | None
type JsonValue = JsonScalar | Sequence[JsonValue] | Mapping[str, JsonValue]
type PromptNodeMap = dict[str, JsonObject]
type QueueTuple = tuple[int | str, str, PromptNodeMap, JsonObject, list[str]]


class RouteServerProtocol(Protocol):
    @property
    def routes(self) -> web.RouteTableDef: ...


class AppRouteServerProtocol(RouteServerProtocol, Protocol):
    @property
    def app(self) -> web.Application: ...


class PromptQueueProtocol(Protocol):
    def get_current_queue_volatile(self) -> tuple[list[QueueTuple], list[QueueTuple]]: ...

    def get_history(self) -> Mapping[str, Mapping[str, object]]: ...


class HistoryServerProtocol(AppRouteServerProtocol, Protocol):
    @property
    def prompt_queue(self) -> PromptQueueProtocol: ...


class HookServerProtocol(Protocol):
    def add_on_prompt_handler(self, handler: Callable[[JsonObject], JsonObject]) -> object: ...


def is_raw_dict(value: object) -> TypeGuard[dict[object, object]]:
    """Narrow an arbitrary value to a raw dictionary."""
    return isinstance(value, dict)


def is_json_dict(value: object) -> TypeGuard[JsonObject]:
    """Narrow an arbitrary value to a string-keyed JSON object."""
    return is_raw_dict(value) and all(isinstance(key, str) for key in value)


def is_object_list(value: object) -> TypeGuard[list[object]]:
    """Narrow an arbitrary value to a list of objects."""
    return isinstance(value, list)


def is_object_tuple(value: object) -> TypeGuard[tuple[object, ...]]:
    """Narrow an arbitrary value to a tuple of objects."""
    return isinstance(value, tuple)


def is_object_sequence(value: object) -> TypeGuard[Sequence[object]]:
    """Narrow an arbitrary value to a list or tuple of objects."""
    return isinstance(value, list | tuple)
