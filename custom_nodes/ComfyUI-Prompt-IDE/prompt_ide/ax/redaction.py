"""Server-side redaction engine mirroring frontend Tag [REDACTED] semantics."""

from __future__ import annotations

import copy
import re
from collections.abc import Callable, Mapping, Sequence

from .._types import JsonObject, is_json_dict, is_object_list
from .compiler import compile_document_sides
from .nsfw_catalog import NsfwCatalog

REDACTED_TOKEN = "[REDACTED]"
REDACTED_IMAGE_TOKEN = "[REDACTED IMAGE]"
IMAGE_SUFFIXES = frozenset({".png", ".jpg", ".jpeg", ".webp", ".gif"})
_OPAQUE_SPLIT_RE = re.compile(r"([,\n;]+)")

type _PatternFn = Callable[[str, str], bool]


def _compile_pattern(raw_pattern: str) -> _PatternFn | None:
    trimmed = raw_pattern.strip()
    if not trimmed:
        return None
    if trimmed.startswith("/") and trimmed.rfind("/") > 0:
        split = trimmed.rfind("/")
        body = trimmed[1:split]
        flags_str = trimmed[split + 1 :]
        flags = 0
        if "i" in flags_str:
            flags |= re.IGNORECASE
        if "m" in flags_str:
            flags |= re.MULTILINE
        if "s" in flags_str:
            flags |= re.DOTALL
        try:
            regex = re.compile(body, flags)
            return lambda text, normalized: bool(regex.search(text) or regex.search(normalized))
        except re.error:
            pass
    needle = trimmed.casefold()
    norm_needle = needle.replace("_", " ")
    return lambda text, normalized: needle in text or norm_needle in normalized


class RedactionMatcher:
    def __init__(
        self,
        patterns: Sequence[str],
        *,
        redact_model_triggers: bool = False,
        respect_explicit_flags: bool = True,
        scrub_images: bool = True,
        nsfw_catalog: NsfwCatalog | None = None,
    ) -> None:
        self.redact_model_triggers: bool = bool(redact_model_triggers)
        self.respect_explicit_flags: bool = bool(respect_explicit_flags)
        self.scrub_images: bool = bool(scrub_images)
        self._nsfw_catalog: NsfwCatalog = nsfw_catalog if nsfw_catalog is not None else NsfwCatalog.empty()
        self._tests: list[_PatternFn] = []
        for entry in patterns:
            compiled = _compile_pattern(entry)
            if compiled is not None:
                self._tests.append(compiled)

    @classmethod
    def nsfw_only(cls, nsfw_catalog: NsfwCatalog | None = None) -> RedactionMatcher:
        return cls(
            (),
            redact_model_triggers=False,
            respect_explicit_flags=False,
            scrub_images=False,
            nsfw_catalog=nsfw_catalog,
        )

    @property
    def pattern_count(self) -> int:
        return len(self._tests)

    def matches_text(self, text: str) -> bool:
        if not text:
            return False
        lower = text.casefold()
        normalized = lower.replace("_", " ")
        return any(fn(lower, normalized) for fn in self._tests) or self._nsfw_catalog.matches_text(text)

    def redact_opaque(self, raw: str) -> str:
        if not raw.strip():
            return raw
        parts = _OPAQUE_SPLIT_RE.split(raw)
        changed = False
        out: list[str] = []
        for index, part in enumerate(parts):
            if index % 2 == 1:
                out.append(part)
                continue
            trimmed = part.strip()
            if not trimmed or not self.matches_text(trimmed):
                out.append(part)
                continue
            changed = True
            start = part.index(trimmed)
            out.append(f"{part[:start]}{REDACTED_TOKEN}{part[start + len(trimmed) :]}")
        if changed:
            return "".join(out)
        return REDACTED_TOKEN if self.matches_text(raw) else raw


def _is_model_trigger_group(group: Mapping[str, object]) -> bool:
    title = group.get("title")
    if isinstance(title, str):
        clean = title.strip()
        if clean in {"模型触发", "触发词与主体"} or "触发词" in clean:
            return True
    categories = group.get("categories")
    if is_object_list(categories):
        for category in categories:
            if is_json_dict(category) and category.get("key") in {"model-triggers", "subject"}:
                return True
    return False


def _scrub_origin(origin: object) -> object:
    if not is_json_dict(origin):
        return origin
    kind = origin.get("kind")
    if kind == "search":
        return {"kind": "search", "provider": origin.get("provider", "")}
    if kind == "model-trigger":
        return {"kind": "model-trigger", "provider": origin.get("provider", ""), "modelId": REDACTED_TOKEN}
    if kind == "import":
        return {k: v for k, v in origin.items() if k != "originalRange"}
    return origin


def _scrub_image_references(refs: object) -> None:
    if not is_object_list(refs):
        return
    for ref in refs:
        if is_json_dict(ref) and ref.get("kind") == "image":
            ref["id"] = REDACTED_IMAGE_TOKEN
            if "name" in ref:
                ref["name"] = REDACTED_IMAGE_TOKEN
            if "fileName" in ref:
                ref["fileName"] = REDACTED_IMAGE_TOKEN


def _redact_group_in_place(group: JsonObject, block_redacted: bool, matcher: RedactionMatcher) -> None:
    group_redacted = bool(matcher.respect_explicit_flags and (block_redacted or group.get("redacted")))
    in_trigger_group = _is_model_trigger_group(group)

    note = group.get("note")
    if isinstance(note, str) and note and (group_redacted or matcher.matches_text(note)):
        group["note"] = REDACTED_TOKEN

    lanes = group.get("lanes")
    if not is_json_dict(lanes):
        return
    for side in ("positive", "negative"):
        lane = lanes.get(side)
        if not is_json_dict(lane):
            continue
        runs_raw = lane.get("runs")
        if not is_object_list(runs_raw):
            continue
        for run in runs_raw:
            if not is_json_dict(run):
                continue
            origin = run.get("origin")
            origin_is_trigger = is_json_dict(origin) and origin.get("kind") == "model-trigger"
            run_redacted = bool(
                group_redacted
                or (matcher.respect_explicit_flags and run.get("redacted"))
                or (matcher.redact_model_triggers and (in_trigger_group or origin_is_trigger))
            )
            if run.get("kind") == "opaque":
                raw = run.get("raw")
                if not isinstance(raw, str):
                    continue
                if run_redacted:
                    if raw.strip():
                        run["raw"] = REDACTED_TOKEN
                    run["origin"] = _scrub_origin(origin)
                else:
                    masked = matcher.redact_opaque(raw)
                    if masked != raw:
                        run["raw"] = masked
                        run["origin"] = _scrub_origin(origin)
            else:
                items_raw = run.get("items")
                if not is_object_list(items_raw):
                    continue
                for item in items_raw:
                    if not is_json_dict(item):
                        continue
                    item_origin = item.get("origin")
                    item_trigger = is_json_dict(item_origin) and item_origin.get("kind") == "model-trigger"
                    raw = item.get("raw")
                    raw_str = raw if isinstance(raw, str) else ""
                    interp = item.get("interpretation")
                    raw_canonical = (
                        interp.get("canonical") if is_json_dict(interp) and interp.get("kind") == "tag" else None
                    )
                    canonical = raw_canonical if isinstance(raw_canonical, str) else ""
                    is_redacted = bool(
                        run_redacted
                        or (matcher.respect_explicit_flags and item.get("redacted"))
                        or (matcher.redact_model_triggers and item_trigger)
                        or matcher.matches_text(raw_str)
                        or (canonical and matcher.matches_text(canonical))
                    )
                    if is_redacted:
                        item["raw"] = REDACTED_TOKEN
                        item["interpretation"] = {"kind": "opaque"}
                        item["origin"] = _scrub_origin(item_origin)


def _block_contents_for_redaction(block: JsonObject, *, scrub_images: bool) -> list[JsonObject]:
    contents: list[JsonObject] = []
    if block.get("kind") == "asset":
        working = block.get("working")
        if is_json_dict(working):
            contents.append(working)
        pinned = block.get("pinned")
        asset = pinned.get("asset") if is_json_dict(pinned) else None
        if is_json_dict(asset):
            if scrub_images:
                _scrub_image_references(asset.get("references"))
            pinned_content = asset.get("content")
            if is_json_dict(pinned_content):
                contents.append(pinned_content)
        return contents
    content = block.get("content")
    if is_json_dict(content):
        contents.append(content)
    return contents


def redact_document_in_place(doc: JsonObject, matcher: RedactionMatcher) -> tuple[str, str]:
    if matcher.scrub_images:
        _scrub_image_references(doc.get("references"))
    blocks = doc.get("blocks")
    if is_object_list(blocks):
        for block in blocks:
            if not is_json_dict(block):
                continue
            block_redacted = bool(matcher.respect_explicit_flags and block.get("redacted"))
            for content in _block_contents_for_redaction(block, scrub_images=matcher.scrub_images):
                groups = content.get("groups")
                if not is_object_list(groups):
                    continue
                for group in groups:
                    if is_json_dict(group):
                        _redact_group_in_place(group, block_redacted, matcher)
    return compile_document_sides(doc)


def redact_work_record(record: JsonObject, matcher: RedactionMatcher) -> JsonObject:
    cloned = copy.deepcopy(record)
    freeze = cloned.get("freeze")
    if is_json_dict(freeze):
        document = freeze.get("document")
        if is_json_dict(document):
            pos, neg = redact_document_in_place(document, matcher)
            freeze["positive"] = pos
            freeze["negative"] = neg
            freeze["sourceMap"] = {"positive": [], "negative": []}
    return cloned


def redact_rpc_payload(payload: object, matcher: RedactionMatcher) -> object:
    if not is_json_dict(payload):
        return payload
    if is_json_dict(payload.get("freeze")):
        return redact_work_record(payload, matcher)
    cloned: JsonObject = copy.deepcopy(dict(payload))
    change = cloned.get("change")
    if is_json_dict(change):
        document = change.get("document")
        if is_json_dict(document):
            _ = redact_document_in_place(document, matcher)
    inner_data = cloned.get("data")
    if is_json_dict(inner_data) and is_json_dict(inner_data.get("freeze")):
        cloned["data"] = redact_work_record(inner_data, matcher)
    error = cloned.get("error")
    if is_json_dict(error):
        details = error.get("details")
        if is_json_dict(details):
            current = details.get("current")
            if is_json_dict(current) and is_json_dict(current.get("freeze")):
                details["current"] = redact_work_record(current, matcher)
    return cloned
