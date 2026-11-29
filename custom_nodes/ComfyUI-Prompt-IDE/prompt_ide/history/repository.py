from datetime import datetime
from uuid import UUID

from ..library.validation import validate
from ..storage import AtomicJsonStore, StorageError
from ..workflow_modes import normalize_production_prompt

_runs = AtomicJsonStore("runs")
TERMINAL = frozenset({"succeeded", "failed", "interrupted", "removed"})
SUMMARY_FIELDS = ("submissionId", "revision", "createdAt", "updatedAt", "workflowId",
                  "state", "promptId", "outputs", "error")
PREPARED_FIELDS = ("createdAt", "workflowId", "documents", "workflow", "submittedPrompt",
                   "partialExecutionTargets")


def summary(run: dict) -> dict:
    return {key: run[key] for key in SUMMARY_FIELDS if key in run and run[key] is not None}


def canonical_id(value) -> bool:
    try:
        return str(UUID(value)) == value
    except (TypeError, AttributeError, ValueError):
        return False


def invalid(message: str) -> StorageError:
    return StorageError("INVALID_RUN", message)


def prepared_fields(fields: dict) -> dict:
    if not isinstance(fields, dict):
        raise invalid("运行记录必须为 JSON 对象。")
    created_at = fields.get("createdAt")
    try:
        if datetime.fromisoformat(created_at).tzinfo is None:
            raise ValueError
    except (TypeError, ValueError):
        raise invalid("运行时间格式无效。") from None
    if not isinstance(fields.get("workflowId"), str):
        raise invalid("运行记录缺少工作流标识。")
    documents = fields.get("documents")
    workflow = fields.get("workflow")
    prompt = fields.get("submittedPrompt")
    if (not isinstance(documents, list) or not isinstance(workflow, dict)
            or not isinstance(workflow.get("nodes"), list) or not isinstance(prompt, dict)):
        raise invalid("运行记录缺少工作流、执行图或文档快照。")
    if any(not isinstance(node, dict) or not isinstance(node.get("inputs"), dict)
           or not isinstance(node.get("class_type"), str) for node in prompt.values()):
        raise invalid("执行图包含无效节点。")
    seen = set()
    for snapshot in documents:
        execution_id = snapshot.get("nodeExecutionId") if isinstance(snapshot, dict) else None
        if not isinstance(execution_id, str) or execution_id in seen:
            raise invalid("运行记录包含无效或重复的文档节点。")
        seen.add(execution_id)
        freeze = snapshot.get("freeze")
        validate(freeze, "FrozenPromptDocument")
        node = prompt.get(execution_id, {})
        if node.get("class_type") != "PromptIDE" or any(
            node["inputs"].get(side) != freeze[side] for side in ("positive", "negative")
        ):
            raise invalid("文档快照和执行图的提示词不一致。")
    targets = fields.get("partialExecutionTargets")
    if "partialExecutionTargets" in fields and (
            not isinstance(targets, list) or any(not isinstance(item, str) for item in targets)):
        raise invalid("局部执行目标必须是节点 ID 列表。")
    return {key: fields[key] for key in PREPARED_FIELDS if key in fields}


async def prepare_run(submission_id: str, fields: dict) -> tuple[dict, bool]:
    prepared = prepared_fields(fields)
    workflow = prepared["workflow"]
    extra = workflow.get("extra", {})
    extension = extra.get("prompt_ide") if isinstance(extra, dict) else None
    association = extension.get("run") if isinstance(extension, dict) else None
    if not isinstance(association, dict) or any(
        association.get(key) != expected for key, expected in (
            ("submissionId", submission_id),
            ("createdAt", prepared["createdAt"]),
            ("documents", prepared["documents"]),
        )
    ):
        raise invalid("工作流中的运行关联与本次提交不一致。")
    normalized = normalize_production_prompt(prepared["submittedPrompt"], prepared.get("partialExecutionTargets"))
    payload = {**prepared, "normalizedPrompt": normalized, "submissionId": submission_id,
               "state": "prepared", "outputs": []}
    try:
        return await _runs.put(submission_id, payload, expected_revision=None, create=True), True
    except StorageError as error:
        if error.code != "REVISION_MISMATCH":
            raise
    existing = await _runs.read(submission_id)
    if all(existing.get(key) == prepared.get(key) for key in PREPARED_FIELDS):
        return existing, False
    raise StorageError("RUN_ID_CONFLICT", "此提交标识已用于另一份运行记录。")


async def read_run(submission_id: str) -> dict:
    return await _runs.read(submission_id)


async def scan_runs() -> dict:
    return await _runs.list()


async def update_run(submission_id: str, transition) -> dict:
    for _ in range(5):
        previous = await _runs.read(submission_id)
        delta = transition(previous)
        if not delta or all(previous.get(key) == value for key, value in delta.items()):
            return previous
        body = {key: value for key, value in previous.items() if key not in {"revision", "updatedAt"}}
        body.update(delta)
        try:
            return await _runs.put(submission_id, body, expected_revision=previous["revision"])
        except StorageError as error:
            if error.code != "REVISION_MISMATCH":
                raise
    raise StorageError("REVISION_MISMATCH", "运行记录正在更新，请重试。")


async def record_submission(submission_id: str, event: dict) -> dict:
    if not isinstance(event, dict):
        raise invalid("提交结果必须为 JSON 对象。")
    kind = event.get("kind")
    if kind == "accepted":
        prompt_id = event.get("promptId")
        if not canonical_id(prompt_id):
            raise invalid("ComfyUI 返回的任务标识格式无效。")

        def accepted(run):
            if run["state"] in TERMINAL or run.get("promptId") not in (None, prompt_id):
                return None
            return {"promptId": prompt_id, "state": "running" if run["state"] == "running" else "queued",
                    "error": None}

        return await update_run(submission_id, accepted)
    error = event.get("error")
    if (kind not in {"rejected", "unknown"} or not isinstance(error, dict)
            or not all(isinstance(error.get(key), str) for key in ("code", "message"))):
        raise invalid("提交结果无效。")

    def unsuccessful(run):
        if run["state"] in ("prepared", "submission_unknown") and not run.get("promptId"):
            return {"state": "failed" if kind == "rejected" else "submission_unknown",
                    "error": {"phase": "submit", "code": error["code"], "message": error["message"]}}
        return None

    return await update_run(submission_id, unsuccessful)
