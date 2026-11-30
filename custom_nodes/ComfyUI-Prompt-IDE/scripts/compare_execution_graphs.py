from __future__ import annotations

import argparse
import json
from collections.abc import Mapping
from pathlib import Path
from typing import TypedDict, TypeGuard


class CanonicalNode(TypedDict):
    class_type: str
    inputs: dict[str, object]


type PromptGraph = dict[str, dict[str, object]]
type CanonicalGraph = dict[str, CanonicalNode]


def _is_raw_dict(value: object) -> TypeGuard[dict[object, object]]:
    return isinstance(value, dict)


def _is_str_dict(value: object) -> TypeGuard[dict[str, object]]:
    return _is_raw_dict(value) and all(isinstance(key, str) for key in value)


def _is_obj_list(value: object) -> TypeGuard[list[object]]:
    return isinstance(value, list)


def read_json(path: Path) -> object:
    return json.loads(path.read_text(encoding="utf-8-sig"))


def read_prompt_graph(path: Path) -> PromptGraph:
    raw = read_json(path)
    if not _is_str_dict(raw):
        raise ValueError(f"Expected object graph in {path}")
    graph: PromptGraph = {}
    for node_id, node in raw.items():
        if not _is_str_dict(node):
            raise ValueError(f"Invalid node #{node_id} in {path}")
        graph[node_id] = node
    return graph


def is_link(value: object) -> TypeGuard[list[object]]:
    return _is_obj_list(value) and len(value) == 2 and isinstance(value[0], str) and type(value[1]) is int


def _str_field(mapping: Mapping[str, object], key: str) -> str:
    value = mapping.get(key)
    if not isinstance(value, str):
        raise ValueError(f"Expected string field {key}")
    return value


def _inputs_field(mapping: Mapping[str, object]) -> dict[str, object]:
    value = mapping.get("inputs")
    if not _is_str_dict(value):
        raise ValueError("Expected dict inputs field")
    return value


def canonical_graph(prompt: PromptGraph, id_map: Mapping[str, str]) -> CanonicalGraph:
    keys: dict[str, str] = {}
    for node_id, node in prompt.items():
        key = id_map.get(node_id, node_id)
        if node.get("class_type") == "ComfySwitchNode":
            meta = node.get("_meta")
            title = _str_field(meta, "title") if _is_str_dict(meta) else node_id
            key = f"switch:{title}"
        keys[node_id] = key
    if len(set(keys.values())) != len(keys):
        raise ValueError("The original node mapping has an ambiguous ID")
    result: CanonicalGraph = {}
    for node_id, node in prompt.items():
        inputs = _inputs_field(node)
        result[keys[node_id]] = {
            "class_type": _str_field(node, "class_type"),
            "inputs": {
                name: [keys[str(value[0])], value[1]] if is_link(value) else value
                for name, value in inputs.items()
            },
        }
    return result


def comparison(left: CanonicalGraph, right: CanonicalGraph) -> list[str]:
    issues: list[str] = []
    for node_id in sorted(set(left).union(right)):
        if node_id not in left or node_id not in right:
            issues.append(f"#{node_id} only in {'right' if node_id not in left else 'left'} graph")
            continue
        old, new = left[node_id], right[node_id]
        if old["class_type"] != new["class_type"]:
            issues.append(f"#{node_id}.class_type: {old['class_type']} != {new['class_type']}")
        for name in sorted(set(old["inputs"]).union(new["inputs"])):
            old_value = old["inputs"].get(name, "[missing input]")
            new_value = new["inputs"].get(name, "[missing input]")
            if old_value != new_value or type(old_value) is not type(new_value):
                issues.append(f"#{node_id}.{name}: {old_value!r} != {new_value!r}")
    return issues


def baseline_comparison(
    baseline_raw: PromptGraph,
    flat_raw: PromptGraph,
    local_assets: Mapping[str, str],
) -> list[str]:
    flat = canonical_graph(flat_raw, {})
    baseline = canonical_graph(baseline_raw, {})
    skip = {"12", "18", "57", "58", "59"}
    prompt_keys = {node_id for node_id, node in flat.items() if node["class_type"] == "PromptIDE"}
    modes_keys = {node_id for node_id, node in flat.items() if node["class_type"] == "PromptIDEWorkflowModes"}
    if len(prompt_keys) != 1 or len(modes_keys) != 1:
        raise ValueError("The production graph needs exactly one PromptIDE node and one Modes node")
    prompt_key = next(iter(prompt_keys))
    mode_key = next(iter(modes_keys))

    def resolve(value: object) -> object:
        if not is_link(value):
            return value
        source = str(value[0])
        slot = value[1]
        if type(slot) is not int:
            return value
        if source == prompt_key:
            return flat[prompt_key]["inputs"][("positive", "negative")[slot]]
        if source == mode_key:
            if slot != 9:
                raise ValueError(f"Unexpected Modes slot {slot} on an original node")
            return flat[mode_key]["inputs"]["img2img_denoise"]
        if source.startswith("switch:"):
            return resolve(flat[source]["inputs"]["on_true"])
        return value

    left: CanonicalGraph = {}
    right: CanonicalGraph = {}
    for node_id in set(baseline).difference(skip):
        old = baseline[node_id]
        if node_id in local_assets:
            old["inputs"]["image"] = local_assets[node_id]
        if old["class_type"] == "FineFloat":
            old["class_type"] = "PrimitiveFloat"
        if old["class_type"] == "FineShiftImage":
            old["class_type"] = "PromptIDEImagePlacement"
        if node_id == "54":
            old["inputs"]["force_inpaint"] = False
        left[node_id] = old
        if node_id in flat:
            current = flat[node_id]
            right[node_id] = {
                "class_type": current["class_type"],
                "inputs": {name: resolve(value) for name, value in current["inputs"].items()},
            }
    return comparison(left, right)


def main() -> int:
    parser = argparse.ArgumentParser(description="Compare native API exports before conversion and after readback.")
    _ = parser.add_argument(
        "--fixtures",
        type=Path,
        default=Path(__file__).resolve().parents[1] / "fixtures/runtime-baseline",
    )
    parsed = parser.parse_args()
    default_fixtures = Path(__file__).resolve().parents[1] / "fixtures/runtime-baseline"
    fixtures_raw: object = getattr(parsed, "fixtures", None)
    directory = fixtures_raw if isinstance(fixtures_raw, Path) else default_fixtures
    baseline = read_prompt_graph(directory / "api-prompt.json")
    flat = read_prompt_graph(directory / "production-flat-prompt.json")
    expanded = read_prompt_graph(directory / "production-expanded-prompt.json")
    readback = read_prompt_graph(directory / "production-readback-prompt.json")
    node_map_raw = read_json(directory / "production-node-map.json")
    local_assets_raw = read_json(directory / "local-assets.json")

    ids: dict[str, str] = {}
    if _is_obj_list(node_map_raw):
        for entry in node_map_raw:
            if _is_str_dict(entry):
                exec_id = entry.get("executionId")
                orig_id = entry.get("originalId")
                if isinstance(exec_id, str) and orig_id is not None:
                    ids[exec_id] = str(orig_id)

    local_assets = (
        {k: v for k, v in local_assets_raw.items() if isinstance(v, str)}
        if _is_str_dict(local_assets_raw)
        else {}
    )
    cases = {
        "Original → default flat workflow": baseline_comparison(baseline, flat, local_assets),
        "Flat → native subgraphs": comparison(canonical_graph(flat, {}), canonical_graph(expanded, ids)),
        "Native subgraphs → export readback": comparison(canonical_graph(expanded, ids), canonical_graph(readback, ids)),
    }
    for label, issues in cases.items():
        print(f"{label}: {len(issues)} differences")
        for issue in issues:
            print(f"  {issue}")
    return int(any(cases.values()))


if __name__ == "__main__":
    raise SystemExit(main())
