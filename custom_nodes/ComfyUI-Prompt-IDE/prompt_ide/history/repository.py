from __future__ import annotations

from collections.abc import Callable, Mapping
from datetime import datetime

from .._types import JsonObject, PromptNodeMap, is_json_dict, is_object_list
from ..http import decode_cursor, encode_cursor
from ..storage import AtomicJsonStore, StorageError, StoredJsonScan, is_canonical_uuid
from ..validation import validate
from ..workflow_modes import normalize_production_prompt

_runs = AtomicJsonStore("runs")
TERMINAL = frozenset({"succeeded", "failed", "interrupted", "removed"})
SUMMARY_FIELDS = (
    "submissionId", "revision", "createdAt", "updatedAt", "workflowId",
    "state", "promptId", "outputs", "error",
)
PREPARED_FIELDS = (
    "createdAt", "workflowId", "documents", "workflow", "submittedPrompt",
    "partialExecutionTargets",
)

type RunTransition = Callable[[JsonObject], JsonObject | None]


def summary(run: Mapping[str, object]) -> JsonObject:
    return {key: run[key] for key in SUMMARY_FIELDS if key in run and run[key] is not None}


def run_key(run: Mapping[str, object]) -> tuple[str, str]:
    created_at = run.get("createdAt")
    submission_id = run.get("submissionId")
    if not isinstance(created_at, str) or not isinstance(submission_id, str):
        raise StorageError("INVALID_RUN", "运行记录缺少排序字段。")
    return created_at, submission_id


def paginate_runs(
    scan: StoredJsonScan,
    query: Mapping[str, str],
    *,
    transform: Callable[[JsonObject], JsonObject] = summary,
) -> JsonObject:
    try:
        requested = int(query.get("limit", "50"))
        if requested < 1:
            raise ValueError("Invalid page size")
        limit = min(100, requested)
    except (ValueError, TypeError) as error:
        raise StorageError("INVALID_QUERY", "每页数量必须是正整数。") from error
    runs = sorted(scan["objects"], key=run_key, reverse=True)
    cursor = query.get("cursor")
    if cursor:
        key = decode_cursor(cursor)
        runs = [run for run in runs if run_key(run) < key]
    page = runs[:limit]
    return {
        "items": [transform(run) for run in page],
        "nextCursor": encode_cursor(run_key(page[-1])) if len(runs) > limit and page else None,
        "unreadable": scan["unreadable"],
    }


def invalid(message: str) -> StorageError:
    return StorageError("INVALID_RUN", message)


def prepared_fields(fields: object) -> JsonObject:
    if not is_json_dict(fields):
        raise invalid("运行记录必须为 JSON 对象。")
    created_at = fields.get("createdAt")
    if not isinstance(created_at, str):
        raise invalid("运行时间格式无效。")
    try:
        if datetime.fromisoformat(created_at).tzinfo is None:
            raise ValueError
    except ValueError:
        raise invalid("运行时间格式无效。") from None
    if not isinstance(fields.get("workflowId"), str):
        raise invalid("运行记录缺少工作流标识。")
    documents = fields.get("documents")
    workflow = fields.get("workflow")
    prompt_raw = fields.get("submittedPrompt")
    if (
        not is_object_list(documents)
        or not is_json_dict(workflow)
        or not is_object_list(workflow.get("nodes"))
        or not is_json_dict(prompt_raw)
    ):
        raise invalid("运行记录缺少工作流、执行图或文档快照。")

    prompt: PromptNodeMap = {}
    for node_id, node in prompt_raw.items():
        if not is_json_dict(node) or not is_json_dict(node.get("inputs")) or not isinstance(node.get("class_type"), str):
            raise invalid("执行图包含无效节点。")
        prompt[node_id] = node

    seen: set[str] = set()
    for snapshot in documents:
        execution_id = snapshot.get("nodeExecutionId") if is_json_dict(snapshot) else None
        if not isinstance(execution_id, str) or execution_id in seen:
            raise invalid("运行记录包含无效或重复的文档节点。")
        seen.add(execution_id)
        freeze = validate(snapshot.get("freeze") if is_json_dict(snapshot) else None, "FrozenPromptDocument")
        node = prompt.get(execution_id)
        node_inputs = node.get("inputs") if node is not None else None
        if (
            node is None
            or node.get("class_type") != "PromptIDE"
            or not is_json_dict(node_inputs)
            or any(node_inputs.get(side) != freeze.get(side) for side in ("positive", "negative"))
        ):
            raise invalid("文档快照和执行图的提示词不一致。")

    if "partialExecutionTargets" in fields:
        targets = fields.get("partialExecutionTargets")
        if not is_object_list(targets) or any(not isinstance(item, str) for item in targets):
            raise invalid("局部执行目标必须是节点 ID 列表。")
    return {key: fields[key] for key in PREPARED_FIELDS if key in fields}


async def prepare_run(submission_id: str, fields: object) -> tuple[JsonObject, bool]:
    prepared = prepared_fields(fields)
    workflow = prepared["workflow"]
    if not is_json_dict(workflow):
        raise invalid("运行记录缺少工作流标识。")
    extra = workflow.get("extra")
    extension = extra.get("prompt_ide") if is_json_dict(extra) else None
    association = extension.get("run") if is_json_dict(extension) else None
    if (
        not is_json_dict(association)
        or association.get("submissionId") != submission_id
        or association.get("createdAt") != prepared["createdAt"]
        or ("documents" in association and association.get("documents") != prepared["documents"])
    ):
        raise invalid("工作流中的运行关联与本次提交不一致。")

    prompt_raw = prepared["submittedPrompt"]
    prompt: PromptNodeMap = {}
    if not is_json_dict(prompt_raw):
        raise invalid("执行图包含无效节点。")
    for node_id, node in prompt_raw.items():
        if not is_json_dict(node):
            raise invalid("执行图包含无效节点。")
        prompt[node_id] = node

    raw_targets = prepared.get("partialExecutionTargets")
    targets = [t for t in raw_targets if isinstance(t, str)] if is_object_list(raw_targets) else None
    normalized = normalize_production_prompt(prompt, targets)
    payload: JsonObject = {
        **prepared,
        "normalizedPrompt": normalized,
        "submissionId": submission_id,
        "state": "prepared",
        "outputs": [],
    }
    try:
        return await _runs.put(submission_id, payload, expected_revision=None, create=True), True
    except StorageError as error:
        if error.code != "REVISION_MISMATCH":
            raise
    existing = await _runs.read(submission_id)
    if all(existing.get(key) == prepared.get(key) for key in PREPARED_FIELDS):
        return existing, False
    raise StorageError("RUN_ID_CONFLICT", "此提交标识已用于另一份运行记录。")


async def read_run(submission_id: str) -> JsonObject:
    return await _runs.read(submission_id)


async def scan_runs() -> StoredJsonScan:
    return await _runs.list()


async def update_run(submission_id: str, transition: RunTransition) -> JsonObject:
    for _ in range(5):
        previous = await _runs.read(submission_id)
        delta = transition(previous)
        if not delta or all(previous.get(key) == value for key, value in delta.items()):
            return previous
        body: JsonObject = {key: value for key, value in previous.items() if key not in {"revision", "updatedAt"}}
        body.update(delta)
        revision = previous.get("revision")
        expected_revision = revision if isinstance(revision, str) else None
        try:
            return await _runs.put(submission_id, body, expected_revision=expected_revision)
        except StorageError as error:
            if error.code != "REVISION_MISMATCH":
                raise
    raise StorageError("REVISION_MISMATCH", "运行记录正在更新，请重试。")


async def record_submission(submission_id: str, event: object) -> JsonObject:
    if not is_json_dict(event):
        raise invalid("提交结果必须为 JSON 对象。")
    kind = event.get("kind")
    if kind == "accepted":
        prompt_id = event.get("promptId")
        if not is_canonical_uuid(prompt_id) or not isinstance(prompt_id, str):
            raise invalid("ComfyUI 返回的任务标识格式无效。")

        def accepted(run: JsonObject) -> JsonObject | None:
            if run.get("state") in TERMINAL or run.get("promptId") not in (None, prompt_id):
                return None
            return {
                "promptId": prompt_id,
                "state": "running" if run.get("state") == "running" else "queued",
                "error": None,
            }

        return await update_run(submission_id, accepted)

    error = event.get("error")
    if not is_json_dict(error):
        raise invalid("提交结果无效。")
    code = error.get("code")
    message = error.get("message")
    if kind not in {"rejected", "unknown"} or not isinstance(code, str) or not isinstance(message, str):
        raise invalid("提交结果无效。")

    def unsuccessful(run: JsonObject) -> JsonObject | None:
        if run.get("state") in ("prepared", "submission_unknown") and not run.get("promptId"):
            return {
                "state": "failed" if kind == "rejected" else "submission_unknown",
                "error": {"phase": "submit", "code": code, "message": message},
            }
        return None

    return await update_run(submission_id, unsuccessful)
