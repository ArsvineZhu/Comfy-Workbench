from __future__ import annotations

import asyncio
import logging
from collections.abc import Mapping
from datetime import UTC, datetime

from .._types import (
    HistoryServerProtocol,
    JsonObject,
    QueueTuple,
    is_json_dict,
    is_object_list,
    is_object_sequence,
    is_object_tuple,
)
from ..storage import StorageError
from .repository import TERMINAL, RunTransition, read_run, scan_runs, summary, update_run

log = logging.getLogger(__name__)


def _association(item: QueueTuple) -> str | None:
    if len(item) < 4:
        return None
    extra = item[3]
    png = extra.get("extra_pnginfo") if is_json_dict(extra) else None
    run = png.get("prompt_ide") if is_json_dict(png) else None
    submission_id = run.get("submissionId") if is_json_dict(run) else None
    return submission_id if isinstance(submission_id, str) else None


def _as_queue_tuple(value: object) -> QueueTuple | None:
    if is_object_tuple(value) and len(value) >= 5:
        item_0 = value[0]
        item_1 = value[1]
        item_2 = value[2]
        item_3 = value[3]
        item_4 = value[4]
        if (
            isinstance(item_0, int | str)
            and isinstance(item_1, str)
            and is_json_dict(item_2)
            and is_json_dict(item_3)
            and is_object_list(item_4)
        ):
            prompt_map = {k: v for k, v in item_2.items() if is_json_dict(v)}
            tags = [x for x in item_4 if isinstance(x, str)]
            return (item_0, item_1, prompt_map, item_3, tags)
    return None


def _history_result(entry: Mapping[str, object]) -> JsonObject:
    raw_prompt = entry.get("prompt")
    item = _as_queue_tuple(raw_prompt)
    prompt_id = item[1] if item is not None else None
    actual_prompt = item[2] if item is not None else None

    raw_status = entry.get("status")
    status: JsonObject = raw_status if is_json_dict(raw_status) else {}
    messages: dict[str, object] = {}
    raw_messages = status.get("messages")
    if is_object_list(raw_messages):
        for pair_item in raw_messages:
            if is_object_sequence(pair_item) and len(pair_item) == 2:
                msg_name = pair_item[0]
                msg_val = pair_item[1]
                if isinstance(msg_name, str):
                    messages[msg_name] = msg_val

    cached_entry = messages.get("execution_cached")
    cached_nodes_raw = cached_entry.get("nodes") if is_json_dict(cached_entry) else None
    cached: set[str] = {str(node) for node in cached_nodes_raw} if is_object_list(cached_nodes_raw) else set()

    outputs: list[JsonObject] = []
    raw_outputs = entry.get("outputs")
    if is_json_dict(raw_outputs):
        for node_id, payload in raw_outputs.items():
            if not is_json_dict(payload):
                continue
            for media in payload.values():
                if not is_object_list(media):
                    continue
                for image in media:
                    if not is_json_dict(image):
                        continue
                    filename = image.get("filename")
                    image_type = image.get("type")
                    subfolder = image.get("subfolder", "")
                    if isinstance(filename, str) and image_type in {"input", "output", "temp"}:
                        outputs.append({
                            "nodeExecutionId": str(node_id),
                            "filename": filename,
                            "subfolder": subfolder if isinstance(subfolder, str) else "",
                            "type": image_type,
                            "cached": str(node_id) in cached,
                        })

    result: JsonObject = {"promptId": prompt_id, "actualPrompt": actual_prompt, "outputs": outputs, "error": None}
    if "execution_interrupted" in messages:
        result.update(
            state="interrupted",
            error={"phase": "execute", "code": "INTERRUPTED", "message": "生成已中断。"},
        )
    elif "execution_error" in messages or status.get("status_str") == "error":
        raw_err = messages.get("execution_error")
        error = raw_err if is_json_dict(raw_err) else {}
        err_type = error.get("exception_type")
        err_msg = error.get("exception_message")
        result.update(
            state="failed",
            error={
                "phase": "execute",
                "code": err_type if isinstance(err_type, str) else "EXECUTION_FAILED",
                "message": err_msg if isinstance(err_msg, str) else "ComfyUI 执行失败。",
            },
        )
    else:
        result["state"] = "succeeded"
    return result


def _age(run: Mapping[str, object]) -> float:
    created_at = run.get("createdAt")
    if not isinstance(created_at, str):
        return 0.0
    return (datetime.now(UTC) - datetime.fromisoformat(created_at)).total_seconds()


def _str_id(run: Mapping[str, object]) -> str:
    value = run.get("submissionId")
    if not isinstance(value, str):
        raise StorageError("INVALID_RUN", "运行记录缺少 submissionId。")
    return value


def _make_transition(next_delta: JsonObject, prior_prompt_id: object) -> RunTransition:
    def transition(current: JsonObject) -> JsonObject | None:
        if current.get("state") in TERMINAL:
            return None
        if next_delta.get("state") == "submission_unknown" and current.get("promptId") != prior_prompt_id:
            return None
        return next_delta

    return transition


class RunReconciler:
    def __init__(self, server: HistoryServerProtocol) -> None:
        self.server = server
        self.task: asyncio.Task[None] | None = None
        self.accepted_here: dict[str, float] = {}
        self.lock = asyncio.Lock()

    def accepted(self, run: Mapping[str, object]) -> None:
        if run.get("promptId") and run.get("state") not in TERMINAL:
            self.accepted_here.setdefault(_str_id(run), asyncio.get_running_loop().time())

    def ensure(self) -> None:
        if self.task is None or self.task.done():
            self.task = asyncio.create_task(self.watch())

    async def close(self, _app: object) -> None:
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)

    async def watch(self) -> None:
        while True:
            await asyncio.sleep(2)
            try:
                runs = await self.reconcile()
            except (OSError, StorageError):
                log.exception("Prompt IDE could not reconcile generation history")
                continue
            if not any(
                run.get("state") not in TERMINAL
                and (run.get("state") != "submission_unknown" or _age(run) < 180)
                for run in runs
            ):
                return

    async def reconcile(self, submission_ids: list[str] | None = None) -> list[JsonObject]:
        async with self.lock:
            runs = (
                (await scan_runs())["objects"]
                if submission_ids is None
                else [await read_run(submission_id) for submission_id in submission_ids]
            )
            pending = [run for run in runs if run.get("state") not in TERMINAL]
            if not pending:
                return runs
            queue = self.server.prompt_queue
            running, queued = queue.get_current_queue_volatile()
            jobs: dict[str, tuple[str, QueueTuple]] = {
                item[1]: (state, item)
                for state, items in (("queued", queued), ("running", running))
                for item in items
            }
            history = queue.get_history()
            job_ids: dict[str, str] = {}
            for job_id, (_, item) in jobs.items():
                assoc = _association(item)
                if assoc is not None:
                    job_ids[assoc] = job_id
            history_ids: dict[str, str] = {}
            for job_id, entry in history.items():
                prompt_tuple = _as_queue_tuple(entry.get("prompt"))
                if prompt_tuple is not None:
                    assoc = _association(prompt_tuple)
                    if assoc is not None:
                        history_ids[assoc] = job_id

            updated: dict[str, JsonObject] = {}
            now = asyncio.get_running_loop().time()
            for run in pending:
                submission_id = _str_id(run)
                existing_prompt_id = run.get("promptId")
                job_id = (
                    history_ids.get(submission_id)
                    or job_ids.get(submission_id)
                    or (existing_prompt_id if isinstance(existing_prompt_id, str) else None)
                )
                delta: JsonObject
                if job_id is not None and job_id in history:
                    delta = _history_result(history[job_id])
                elif job_id is not None and job_id in jobs:
                    state, item = jobs[job_id]
                    self.accepted({**run, "promptId": job_id})
                    delta = {"state": state, "promptId": job_id, "actualPrompt": item[2], "error": None}
                elif submission_id in self.accepted_here and now - self.accepted_here[submission_id] > 5:
                    delta = {"state": "removed"}
                elif submission_id not in self.accepted_here and (job_id or _age(run) > 90):
                    delta = {
                        "state": "submission_unknown",
                        "error": run.get("error") or {
                            "phase": "submit",
                            "code": "SUBMISSION_UNKNOWN",
                            "message": "还未在 ComfyUI 找到这次提交。",
                        },
                    }
                else:
                    continue

                record = await update_run(submission_id, _make_transition(delta, existing_prompt_id))
                updated[submission_id] = record
                if record.get("state") in TERMINAL:
                    self.accepted_here.pop(submission_id, None)
            return [updated.get(_str_id(run), run) for run in runs]

    async def summaries(self) -> list[JsonObject]:
        return [summary(run) for run in await self.reconcile()]
