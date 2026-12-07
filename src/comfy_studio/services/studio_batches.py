"""Recoverable collection queue. One local owner schedules generation and output retrieval."""

from __future__ import annotations

import logging
import secrets
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor, as_completed
from dataclasses import replace
from datetime import datetime
from stat import S_ISREG
from typing import TYPE_CHECKING, Any, cast
from uuid import uuid4

from filelock import FileLock, Timeout

from comfy_studio.db import DbError, utc_now_iso
from comfy_studio.services.studio_runner import prepare_workflow_run
from comfy_studio.studio.batch_store import BatchItem, BatchStore, BatchTarget, SceneRequest
from comfy_studio.studio.comfy_protocol import extract_image_outputs
from comfy_studio.studio.types import JsonObject, StudioApiError, is_json_dict, is_object_list
from comfy_studio.studio.validation import is_valid_sha256, validate_uuid
from comfy_studio.studio.workflows.catalog import load_workflow_json

if TYPE_CHECKING:
    from comfy_studio.api.routes_core import StudioContext

_LOG = logging.getLogger(__name__)
_POLL_SECONDS = 2.0
_MISSING_SECONDS = 25.0


def _image_key(entry: JsonObject) -> tuple[str, ...]:
    return tuple(str(entry.get(field) or "") for field in ("nodeExecutionId", "type", "subfolder", "filename"))


class StudioBatchService:
    def __init__(self, ctx: StudioContext) -> None:
        self._ctx = ctx
        self._store = BatchStore(ctx.db)
        directory = ctx.data_dir / "run"
        directory.mkdir(exist_ok=True)
        self._lock = FileLock(directory / "batch-worker.lock", timeout=0, preserve_lock_file=True)
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True, name="studio-batch-scheduler")

    def start(self) -> None:
        self._thread.start()

    def close(self) -> None:
        self._stop.set()
        self._wake.set()
        if self._thread.ident is not None:
            self._thread.join()

    def list(self) -> JsonObject:
        return {"batches": self._store.list()}

    def get(self, batch_id: str) -> JsonObject:
        item = self._store.get(batch_id)
        if item is None:
            raise StudioApiError("NOT_FOUND", "找不到这次合集批量生成。", status=404)
        return item

    def retains_run(self, submission_id: str) -> bool:
        return self._store.retains_run(submission_id)

    def latest_single(self) -> JsonObject:
        return {"batch": self._store.latest_single()}

    def create_single(self, name: str, body: JsonObject) -> JsonObject:
        request_id = body.get("requestId")
        batch_id = validate_uuid(request_id, "requestId") if request_id is not None else str(uuid4())
        collection_id = str(body.get("collectionId") or "")
        if replay := self._replay(batch_id, collection_id):
            return replay
        target = self._target(body.get("instanceUrl"))
        title = str(body.get("title") or name.removesuffix(".json"))
        workflow = load_workflow_json(name, comfy_root=self._ctx.local_runtime.existing_root)
        item = self._scene_request(batch_id, str(body.get("sceneId") or ""), title, name, workflow, body)
        return self._enqueue(batch_id, collection_id, title, target, [item])

    def _target(self, expected_url: object) -> BatchTarget:
        active = self._ctx.comfy_bridge.active_instance()
        target = BatchTarget(str(active["kind"]), str(active["name"]), str(active["url"]))
        if expected_url is not None and expected_url != target.url:
            raise StudioApiError("INSTANCE_CHANGED", "推理实例已切换。请重新提交。", status=409)
        return target

    @staticmethod
    def _scene_request(
        submission_id: str, scene_id: str, title: str, name: str, workflow: JsonObject, body: JsonObject
    ) -> SceneRequest:
        seed = secrets.randbelow(2**48 - 1) + 1 if body.get("randomSeed") else None
        return SceneRequest(submission_id, scene_id, title, name, workflow, body, seed)

    def create(self, body: JsonObject) -> JsonObject:
        cid = validate_uuid(body.get("collectionId"), "collectionId")
        request_id = body.get("requestId")
        batch_id = validate_uuid(request_id, "requestId") if request_id is not None else str(uuid4())
        if replay := self._replay(batch_id, cid):
            return replay
        collection = cast(JsonObject, self._ctx.studio_store.get_collection(cid)["collection"])
        title = str(collection.get("title") or "")
        scenes = cast(list[JsonObject], collection["scenes"])
        titles = {s["id"]: str(s["title"]) for s in scenes}
        selected = body.get("scenes")
        if not is_object_list(selected) or not selected:
            raise StudioApiError("INVALID_REQUEST", "请选择要生成的场景。")
        target = self._target(body.get("instanceUrl"))
        items: list[SceneRequest] = []
        seen: set[str] = set()
        workflows: dict[str, JsonObject] = {}
        for entry in selected:
            if not is_json_dict(entry):
                raise StudioApiError("INVALID_REQUEST", "场景请求必须是对象。")
            sid, name, request = entry.get("sceneId"), entry.get("workflowName"), entry.get("body")
            if not isinstance(sid, str) or sid not in titles or sid in seen:
                raise StudioApiError("INVALID_REQUEST", "批量生成只能选择这个合集里的场景。每个场景只能选一次。")
            if not isinstance(name, str) or not name or not is_json_dict(request):
                raise StudioApiError("INVALID_REQUEST", "场景缺少工作流或生成参数。")
            seen.add(sid)
            if name not in workflows:
                workflows[name] = load_workflow_json(name, comfy_root=self._ctx.local_runtime.existing_root)
            scene_title = titles[sid]
            snapshot = {
                **request,
                "title": f"{title} · {scene_title}",
                "collectionId": cid,
                "collectionTitle": title,
                "sceneId": sid,
                "sceneTitle": scene_title,
            }
            items.append(self._scene_request(str(uuid4()), sid, scene_title, name, workflows[name], snapshot))
        return self._enqueue(batch_id, cid, title, target, items)

    def _enqueue(
        self, batch_id: str, cid: str, title: str, target: BatchTarget, items: list[SceneRequest]
    ) -> JsonObject:
        try:
            self._store.create(batch_id, cid, title, target, items)
        except DbError:
            if replay := self._replay(batch_id, cid):
                return replay
            raise
        return self._notify(batch_id)

    def _replay(self, batch_id: str, collection_id: str) -> JsonObject | None:
        existing = self._store.get(batch_id)
        if existing is not None and existing["collectionId"] != collection_id:
            raise StudioApiError("BATCH_ID_CONFLICT", "这个请求已用于其他合集。", status=409)
        return existing

    def cancel(self, batch_id: str) -> JsonObject:
        _ = self.get(batch_id)
        self._store.cancel(batch_id)
        return self._notify(batch_id)

    def resume(self, batch_id: str) -> JsonObject:
        _ = self.get(batch_id)
        self._store.resume(batch_id)
        return self._notify(batch_id)

    def _notify(self, batch_id: str) -> JsonObject:
        item = self.get(batch_id)
        self._publish(batch_id, str(item["updatedAt"]))
        self._wake.set()
        return item

    def _publish(self, batch_id: str, updated_at: str, *, output_changed: bool = False) -> None:
        self._ctx.comfy_bridge.publish_event(
            "batch_status", {"id": batch_id, "updatedAt": updated_at, "outputChanged": output_changed}
        )

    def _save(self, item: BatchItem, *, error: str = "", output_changed: bool = False, **updates: Any) -> None:
        if self._stop.is_set():
            return
        updated_at = self._store.update(replace(item, **updates), error=error)
        if output_changed or ("status" in updates and updates["status"] != item.status):
            self._publish(item.batch_id, updated_at, output_changed=output_changed)

    def _run(self) -> None:
        while not self._stop.is_set():
            try:
                with self._lock:
                    self._schedule()
                    return
            except Timeout:
                self._stop.wait(1.0)

    def _schedule(self) -> None:
        pending: dict[str, Future[None]] = {}
        with (
            ThreadPoolExecutor(max_workers=4, thread_name_prefix="studio-batch-control") as control,
            ThreadPoolExecutor(max_workers=2, thread_name_prefix="studio-batch-archive") as archive,
            ThreadPoolExecutor(max_workers=4, thread_name_prefix="studio-batch-download") as downloads,
        ):
            while not self._stop.is_set():
                self._wake.clear()
                for key, work in list(pending.items()):
                    if work.done():
                        del pending[key]
                        if exc := work.exception():
                            _LOG.error("Batch worker failed for %s: %s", key, exc)
                has_work = len(pending) >= 6 or self._dispatch(pending, control, archive, downloads)
                self._wake.wait(0.35 if has_work else 2.0)

    def _dispatch(
        self,
        pending: dict[str, Future[None]],
        control: ThreadPoolExecutor,
        archive: ThreadPoolExecutor,
        downloads: ThreadPoolExecutor,
    ) -> bool:
        items = self._store.live()
        occupied = {
            item.target.key
            for item in items
            if item.expected is None
            and (item.status != "queued" or item.submission_id in pending)
            and not (item.status == "needs_review" and (not item.armed or item.cancel_requested))
        }
        for item in items:
            if len(pending) >= 6 or self._stop.is_set():
                break
            if item.status == "needs_review" or item.submission_id in pending or item.next_at > time.time():
                continue
            if item.status == "queued":
                if item.target.key in occupied:
                    continue
                occupied.add(item.target.key)
            executor = archive if item.expected is not None else control
            pending[item.submission_id] = executor.submit(self._step, item, downloads)
            pending[item.submission_id].add_done_callback(lambda _result: self._wake.set())
        return bool(pending) or any(item.status != "needs_review" for item in items)

    def _endpoint(self, target: BatchTarget) -> JsonObject:
        found = self._ctx.comfy_bridge.resolve_instances()
        instances = cast(list[JsonObject], found["instances"])
        active = cast(JsonObject, found["active"])
        for instance in [*instances, active]:
            if instance.get("kind") != target.kind or not instance.get("online"):
                continue
            if target.kind == "colab" and instance.get("name") == target.name:
                return instance
            if target.kind != "colab" and instance.get("url") == target.url:
                return instance
        raise StudioApiError("COMFYUI_OFFLINE", "等待原推理实例重新上线。", status=503, retryable=True)

    def _step(self, item: BatchItem, downloads: ThreadPoolExecutor) -> None:
        if self._stop.is_set():
            return
        record = self._ctx.prompt_store.get_run(item.submission_id)
        try:
            cancellable_locally = not item.armed
            if self._store.is_cancelled(item.submission_id) and cancellable_locally:
                self._finish(item, record, "cancelled")
                return
            if item.expected is not None:
                if record is None:
                    self._save(item, status="needs_review", error="找不到这次生成的运行档案。")
                    return
                self._archive(item, record, downloads)
            elif not item.armed:
                self._submit(item, self._endpoint(item.target))
            elif record is None:
                self._save(item, status="needs_review", error="找不到已提交任务的运行档案。")
            else:
                self._observe(item, self._endpoint(item.target), record)
        except (StudioApiError, OSError, ValueError) as exc:
            retryable = isinstance(exc, OSError) or (isinstance(exc, StudioApiError) and exc.retryable)
            if retryable:
                delay = min(30, 2 ** min(item.attempts + 1, 5))
                self._save(
                    item,
                    status="reconnecting",
                    error=str(exc),
                    next_at=time.time() + delay,
                    attempts=item.attempts + 1,
                    missing_since=None,
                )
            else:
                self._finish(item, self._ctx.prompt_store.get_run(item.submission_id), "failed", error=str(exc))

    def _submit(self, item: BatchItem, endpoint: JsonObject) -> None:
        self._save(item, status="preparing")
        scene = self._store.request(item.submission_id)
        record, extra, prompt = prepare_workflow_run(
            self._ctx,
            scene.workflow_name,
            scene.workflow,
            scene.body,
            endpoint,
            item.submission_id,
            random_seed_value=scene.seed,
        )
        if self._stop.is_set():
            return
        if self._store.is_cancelled(item.submission_id):
            self._finish(item, None, "cancelled")
            return
        self._ctx.record_studio_run(record)
        updated_at = self._store.arm(item)
        if updated_at is None:
            if self._store.is_cancelled(item.submission_id):
                self._finish(item, record, "cancelled")
            return
        self._publish(item.batch_id, updated_at)
        if self._stop.is_set():
            return
        response = self._ctx.comfy_bridge.submit_prompt(
            str(endpoint["url"]),
            item.submission_id,
            prompt,
            extra,
        )
        self._save(
            item,
            status="reconnecting" if response.get("acknowledged") is False else "waiting",
            attempts=0,
            next_at=time.time() + _POLL_SECONDS,
        )

    def _observe(self, item: BatchItem, endpoint: JsonObject, record: dict[str, Any]) -> None:
        url = str(endpoint["url"])
        self._ctx.comfy_bridge.watch_run(item.submission_id, url)
        job = self._ctx.comfy_bridge.job_status(url, item.submission_id)
        now = time.time()
        if job is None:
            since = item.missing_since or now
            self._save(
                item,
                status="needs_review" if now - since >= _MISSING_SECONDS else "reconnecting",
                error="上游暂时找不到这次提交。恢复会再次查询同一任务。",
                missing_since=since,
                next_at=now + _POLL_SECONDS,
            )
            return
        status = job.get("status")
        if status == "completed":
            self._ctx.comfy_bridge.unwatch_run(item.submission_id)
            self._save(item, status="downloading", expected=_required_outputs(job), attempts=0, next_at=0)
        elif status == "cancelled":
            self._finish(item, record, "cancelled")
        elif status == "failed":
            payload = job.get("execution_error")
            message = payload.get("exception_message") if is_json_dict(payload) else None
            self._finish(item, record, "failed", error=str(message or "工作流执行出错。"))
        else:
            if self._store.is_cancelled(item.submission_id):
                cancelled = self._ctx.comfy_bridge.interrupt(url, item.submission_id)
                if cancelled.get("cancelled"):
                    self._finish(item, record, "cancelled")
                    return
            self._save(
                item,
                status="running" if status in {"in_progress", "running"} else "waiting",
                attempts=0,
                next_at=now + _POLL_SECONDS,
                missing_since=None,
            )

    def _archive(self, item: BatchItem, record: dict[str, Any], downloads: ThreadPoolExecutor) -> None:
        expected = item.expected or []
        saved = cast(list[JsonObject], record["outputs"])
        assets = self._ctx.asset_store.get_assets(
            str(out["localSha256"]) for out in saved if is_valid_sha256(out.get("localSha256"))
        )
        archived: dict[tuple[str, ...], JsonObject] = {}
        for out in saved:
            asset = assets.get(str(out.get("localSha256") or ""))
            if asset is None:
                continue
            try:
                stat = self._ctx.resolve_stored_path(asset.source_path).stat()
            except OSError:
                continue
            if S_ISREG(stat.st_mode) and stat.st_size == asset.size_bytes:
                archived[_image_key(out)] = out

        missing = [out for out in expected if _image_key(out) not in archived]
        if not missing:
            self._finish(replace(item, archived=len(expected)), record, "completed")
            return
        url = str(self._endpoint(item.target)["url"])
        job = self._ctx.comfy_bridge.job_status(url, item.submission_id)
        if (
            job is None
            or job.get("status") != "completed"
            or ({_image_key(out) for out in _required_outputs(job)} != {_image_key(out) for out in expected})
        ):
            self._save(
                item,
                status="needs_review",
                archived=len(expected) - len(missing),
                error="未能在当前推理实例确认原任务的成品。恢复后会继续核对再补传。",
            )
            return

        if self._stop.is_set():
            return
        error = ""
        for offset in range(0, len(missing), 4):
            if self._stop.is_set():
                return
            futures = {
                downloads.submit(self._ctx.archive_comfy_output, url, out, self._stop): out
                for out in missing[offset : offset + 4]
            }
            for future in as_completed(futures):
                out = futures[future]
                try:
                    sha = future.result()
                except (StudioApiError, OSError, ValueError) as exc:
                    error = str(exc)
                    continue
                if self._stop.is_set():
                    return
                archived[_image_key(out)] = {**out, "localSha256": sha}
                record["outputs"] = [archived[_image_key(entry)] for entry in expected if _image_key(entry) in archived]
                record["updatedAt"] = utc_now_iso()
                self._ctx.record_studio_run(record)
                self._save(item, status="downloading", archived=len(archived), output_changed=True)
        if self._stop.is_set():
            return
        current = replace(item, archived=len(archived))
        if len(archived) == len(expected):
            self._finish(current, record, "completed")
        elif error:
            attempts = item.attempts + 1
            self._save(
                current,
                status="needs_review" if attempts >= 4 else "reconnecting",
                attempts=attempts,
                next_at=time.time() + 2**attempts,
                error=f"已归档 {len(archived)}/{len(expected)} 张图。{error}",
            )
        else:
            self._save(current, status="downloading", attempts=0, next_at=0)

    def _finish(self, item: BatchItem, record: dict[str, Any] | None, status: str, *, error: str = "") -> None:
        if self._stop.is_set():
            return
        self._ctx.comfy_bridge.unwatch_run(item.submission_id)
        if record is not None:
            record["state"] = {"completed": "succeeded", "cancelled": "interrupted"}.get(status, status)
            finished_at = utc_now_iso()
            record["updatedAt"] = finished_at
            duration = datetime.fromisoformat(finished_at) - datetime.fromisoformat(record["createdAt"])
            record["params"] = {**record["params"], "durationMs": max(0, round(duration.total_seconds() * 1000))}
            if error:
                record["params"]["errorMessage"] = error
            self._ctx.record_studio_run(record)
        self._save(item, status=status, error=error, output_changed=record is not None)


def _required_outputs(job: JsonObject) -> list[JsonObject]:
    outputs = extract_image_outputs(job)
    saved = [out for out in outputs if out.get("type") == "output"]
    return list({_image_key(out): out for out in saved or outputs}.values())
