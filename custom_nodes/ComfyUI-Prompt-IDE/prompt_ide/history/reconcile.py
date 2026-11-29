import asyncio
import logging
from datetime import datetime, timezone

from ..storage import StorageError
from .repository import TERMINAL, read_run, scan_runs, summary, update_run

log = logging.getLogger(__name__)


def _association(item):
    png = item[3].get("extra_pnginfo")
    run = png.get("prompt_ide") if isinstance(png, dict) else None
    submission_id = run.get("submissionId") if isinstance(run, dict) else None
    return submission_id if isinstance(submission_id, str) else None


def _history_result(entry):
    item = entry["prompt"]
    status = entry.get("status") or {}
    messages = {name: value for name, value in status.get("messages", [])}
    cached = {str(node) for node in messages.get("execution_cached", {}).get("nodes", [])}
    outputs = [
        {"nodeExecutionId": str(node_id), "filename": image["filename"],
         "subfolder": image.get("subfolder", ""), "type": image["type"],
         "cached": str(node_id) in cached}
        for node_id, payload in entry.get("outputs", {}).items()
        if isinstance(payload, dict)
        for media in payload.values() if isinstance(media, list)
        for image in media
        if isinstance(image, dict) and isinstance(image.get("filename"), str)
        and image.get("type") in {"input", "output", "temp"}
    ]
    result = {"promptId": item[1], "actualPrompt": item[2], "outputs": outputs, "error": None}
    if "execution_interrupted" in messages:
        result.update(state="interrupted", error={"phase": "execute", "code": "INTERRUPTED",
                                                   "message": "生成已中断。"})
    elif "execution_error" in messages or status.get("status_str") == "error":
        error = messages.get("execution_error", {})
        result.update(state="failed", error={"phase": "execute",
            "code": error.get("exception_type", "EXECUTION_FAILED"),
            "message": error.get("exception_message", "ComfyUI 执行失败。")})
    else:
        result["state"] = "succeeded"
    return result


def _age(run):
    return (datetime.now(timezone.utc) - datetime.fromisoformat(run["createdAt"])).total_seconds()


class RunReconciler:
    def __init__(self, server):
        self.server = server
        self.task = None
        self.accepted_here = {}
        self.lock = asyncio.Lock()

    def accepted(self, run):
        if run.get("promptId") and run["state"] not in TERMINAL:
            self.accepted_here.setdefault(run["submissionId"], asyncio.get_running_loop().time())

    def ensure(self):
        if self.task is None or self.task.done():
            self.task = asyncio.create_task(self.watch())

    async def close(self, _app):
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)

    async def watch(self):
        while True:
            await asyncio.sleep(2)
            try:
                runs = await self.reconcile()
            except (OSError, StorageError):
                log.exception("Prompt IDE could not reconcile generation history")
                continue
            if not any(run["state"] not in TERMINAL and (
                run["state"] != "submission_unknown" or _age(run) < 180
            ) for run in runs):
                return

    async def reconcile(self, submission_ids=None):
        async with self.lock:
            runs = ((await scan_runs())["objects"] if submission_ids is None
                    else [await read_run(submission_id) for submission_id in submission_ids])
            pending = [run for run in runs if run["state"] not in TERMINAL]
            if not pending:
                return runs
            queue = self.server.prompt_queue
            running, queued = queue.get_current_queue_volatile()
            jobs = {item[1]: (state, item) for state, items in (("queued", queued), ("running", running))
                    for item in items}
            history = queue.get_history()
            job_ids = {_association(item): job_id for job_id, (_, item) in jobs.items()}
            history_ids = {_association(entry["prompt"]): job_id for job_id, entry in history.items()}
            updated = {}
            now = asyncio.get_running_loop().time()
            for run in pending:
                submission_id = run["submissionId"]
                job_id = history_ids.get(submission_id) or job_ids.get(submission_id) or run.get("promptId")
                if job_id in history:
                    delta = _history_result(history[job_id])
                elif job_id in jobs:
                    state, item = jobs[job_id]
                    self.accepted(run | {"promptId": job_id})
                    delta = {"state": state, "promptId": job_id, "actualPrompt": item[2], "error": None}
                elif submission_id in self.accepted_here and now - self.accepted_here[submission_id] > 5:
                    delta = {"state": "removed"}
                elif submission_id not in self.accepted_here and (job_id or _age(run) > 90):
                    delta = {"state": "submission_unknown", "error": run.get("error") or {
                        "phase": "submit", "code": "SUBMISSION_UNKNOWN", "message": "还未在 ComfyUI 找到这次提交。",
                    }}
                else:
                    continue

                def transition(current):
                    if current["state"] in TERMINAL:
                        return None
                    if delta["state"] == "submission_unknown" and current.get("promptId") != run.get("promptId"):
                        return None
                    return delta

                updated[submission_id] = await update_run(submission_id, transition)
                if updated[submission_id]["state"] in TERMINAL:
                    self.accepted_here.pop(submission_id, None)
            return [updated.get(run["submissionId"], run) for run in runs]

    async def summaries(self):
        return [summary(run) for run in await self.reconcile()]
