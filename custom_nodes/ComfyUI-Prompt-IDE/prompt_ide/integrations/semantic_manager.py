from __future__ import annotations

import asyncio
import atexit
import json
import subprocess
import time
import weakref
from collections.abc import Callable, Sequence
from contextlib import suppress
from pathlib import Path

from aiohttp import ClientError, ClientSession, ClientTimeout

from .._types import JsonObject, is_json_dict
from ..storage import atomic_write_json
from . import semantic_install
from .semantic_install import ChildArg, run_install

DEFAULT_PORT = semantic_install.DEPLOYMENT["defaultPort"]
QUIET_PROCESS: int = getattr(subprocess, "CREATE_NO_WINDOW", 0)
IPC_PREFIX = b"PROMPT_IDE "
_OWNED_MANAGERS: weakref.WeakSet[SemanticManager] = weakref.WeakSet()


@atexit.register
def _cleanup_owned_managers() -> None:
    for manager in list(_OWNED_MANAGERS):
        manager.kill_owned()


class IntegrationError(Exception):
    def __init__(
        self, code: str, message: str, status: int = 503, *, retryable: bool = True, details: JsonObject | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.error: JsonObject = {"code": code, "message": message, "retryable": retryable}
        if details is not None:
            self.error["details"] = details


class SemanticManager:
    def __init__(self, root: Path, *, idle_seconds: float = semantic_install.DEPLOYMENT["idleSeconds"]) -> None:
        self.root = root.resolve()
        self.idle_seconds = idle_seconds
        self._install_task: asyncio.Task[None] | None = None
        self._start_task: asyncio.Task[None] | None = None
        self._idle_task: asyncio.Task[None] | None = None
        self._monitor_task: asyncio.Task[None] | None = None
        self._install_process: asyncio.subprocess.Process | None = None
        self._process: asyncio.subprocess.Process | None = None
        self._running = False
        self._last_finished = time.monotonic()
        self._active_queries = 0
        self._phase: str | None = None
        self._progress: dict[str, object] | None = None
        self._error: JsonObject | None = None
        self._operation = asyncio.Lock()
        self.port: int = self._read_port()
        _OWNED_MANAGERS.add(self)

    @property
    def process(self) -> asyncio.subprocess.Process | None:
        return self._process

    @property
    def install_task(self) -> asyncio.Task[None] | None:
        return self._install_task

    @property
    def start_task(self) -> asyncio.Task[None] | None:
        return self._start_task

    def _read_port(self) -> int:
        try:
            raw: object = json.loads((self.root / "settings.json").read_text(encoding="utf-8"))
            if is_json_dict(raw):
                port = raw.get("port")
                if type(port) is int and 1024 <= port <= 65535:
                    return port
        except (OSError, ValueError, KeyError, TypeError):
            pass
        return DEFAULT_PORT

    def _installed(self) -> bool:
        try:
            marker: object = json.loads((self.root / "installed.json").read_text(encoding="utf-8"))
            return (
                is_json_dict(marker)
                and marker.get("revision") == semantic_install.REVISION
                and marker.get("model") == semantic_install.MODEL_REVISION
                and semantic_install.python_path(self.root).is_file()
            )
        except (OSError, ValueError, KeyError, TypeError):
            return False

    def status(self) -> JsonObject:
        installed = self._installed()
        state = "not_installed"
        if self._busy(self._install_task) or self._busy(self._start_task):
            state = "loading"
        elif self._running and self._process is not None and self._process.returncode is None:
            state = "ready"
        elif self._error is not None:
            state = "error"
        elif installed:
            state = "idle"
        result: JsonObject = {"id": "semantic", "state": state, "capabilities": ["search", "related"]}
        if installed:
            result["installedRevision"] = semantic_install.REVISION
        if state == "loading" and self._phase:
            result["phase"] = self._phase
            if self._progress is not None:
                result["progress"] = self._progress
        if state == "error" and self._error is not None:
            result["error"] = self._error
        return result

    @staticmethod
    def _busy(task: asyncio.Task[None] | None) -> bool:
        return task is not None and not task.done()

    def _set_phase(self, phase: str | None) -> None:
        self._phase = phase
        self._progress = None

    async def set_port(self, port: int) -> JsonObject:
        async with self._operation:
            if self._busy(self._start_task) or self._process is not None:
                raise IntegrationError("PROVIDER_UNAVAILABLE", "请先停止语义服务，再更改本机端口。", 409)
            atomic_write_json(self.root / "settings.json", {"port": port})
            self.port = port
            self._error = None
            return {"port": port}

    async def _spawn(self, argv: Sequence[ChildArg], env: dict[str, str]) -> asyncio.subprocess.Process:
        return await asyncio.create_subprocess_exec(
            *map(str, argv),
            cwd=self.root,
            env=env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
            limit=1024 * 1024,
            creationflags=QUIET_PROCESS,
        )

    async def _read_child(
        self,
        process: asyncio.subprocess.Process,
        log: str,
        on_event: Callable[[JsonObject], None],
    ) -> int:
        with (self.root / log).open("wb") as trace:
            if process.stdout is not None:
                while line := await process.stdout.readline():
                    trace.write(line)
                    trace.flush()
                    if line.startswith(IPC_PREFIX):
                        with suppress(ValueError, UnicodeError):
                            parsed: object = json.loads(line.removeprefix(IPC_PREFIX))
                            if is_json_dict(parsed):
                                on_event(parsed)
        return await process.wait()

    @staticmethod
    async def _terminate(process: asyncio.subprocess.Process | None) -> None:
        if process is None or process.returncode is not None:
            return
        with suppress(ProcessLookupError):
            process.terminate()
        try:
            await asyncio.wait_for(process.wait(), 5)
        except TimeoutError:
            with suppress(ProcessLookupError):
                process.kill()
            await process.wait()

    def _record_child_error(self, info: JsonObject, default_code: str) -> None:
        err = info.get("error")
        if isinstance(err, str):
            code = info.get("code")
            self._error = IntegrationError(code if isinstance(code, str) else default_code, err).error

    def _install_event(self, info: JsonObject) -> None:
        phase = info.get("phase")
        if isinstance(phase, str) and phase != self._phase:
            self._set_phase(phase)
        if "completedBytes" in info:
            self._progress = {name: info[name] for name in ("completedBytes", "totalBytes") if name in info}
        self._record_child_error(info, "INSTALL_FAILED")

    async def _install_child(self, argv: Sequence[ChildArg], env: dict[str, str]) -> None:
        process = await self._spawn(argv, env)
        self._install_process = process
        current_log = f"install-{self._phase}.log"
        try:
            if await self._read_child(process, current_log, self._install_event) != 0:
                raise RuntimeError(f"安装步骤失败（{current_log}）。")
        finally:
            await self._terminate(process)
            self._install_process = None

    async def _install(self) -> None:
        try:
            await run_install(self.root, self._set_phase, self._install_child)
        except Exception as error:
            if self._error is None:
                self._error = IntegrationError(
                    "INSTALL_FAILED",
                    f"语义安装失败：{error}",
                    details={"phase": self._phase},
                ).error
        finally:
            self._set_phase(None)

    async def install(self) -> JsonObject:
        async with self._operation:
            if self._busy(self._install_task):
                return self.status()
            if self._process is not None or self._busy(self._start_task):
                return self.status()
            if self._installed() and self._error is None:
                return self.status()
            self._error = None
            self._set_phase("runtime")
            self._install_task = asyncio.create_task(self._install())
            return self.status()

    async def _monitor(self, process: asyncio.subprocess.Process, listening: asyncio.Event) -> None:
        def event(info: JsonObject) -> None:
            if info.get("listening"):
                listening.set()
            self._record_child_error(info, "PROVIDER_UNAVAILABLE")

        await self._read_child(process, "service.log", event)
        listening.set()
        if self._process is process:
            if self._idle_task is not None:
                self._idle_task.cancel()
                self._idle_task = None
            self._running = False
            self._process = None
            if self._error is None:
                self._error = IntegrationError("PROVIDER_UNAVAILABLE", "中文语义服务已退出。").error

    async def _start(self) -> None:
        try:
            async with asyncio.timeout(semantic_install.DEPLOYMENT["startupDeadlineSeconds"]):
                process = await self._spawn(
                    [
                        semantic_install.python_path(self.root),
                        semantic_install.SERVICE / "serve.py",
                        "--root",
                        self.root,
                        "--port",
                        str(self.port),
                    ],
                    semantic_install.environment(self.root, offline=True),
                )
                self._process = process
                listening = asyncio.Event()
                self._monitor_task = asyncio.create_task(self._monitor(process, listening))
                await listening.wait()
                if self._process is not process or process.returncode is not None:
                    return
                async with (
                    ClientSession(timeout=ClientTimeout(total=10), trust_env=False) as session,
                    session.get(f"http://127.0.0.1:{self.port}/health") as response,
                ):
                    health: object = await response.json()
                    loaded = health.get("loaded") if is_json_dict(health) else None
                    if not response.ok or loaded is not True:
                        raise RuntimeError("服务没有完成预热。")
                self._running = True
                self._last_finished = time.monotonic()
                self._idle_task = asyncio.create_task(self._watch_idle())
        except asyncio.CancelledError:
            await self._stop_process()
            raise
        except Exception as error:
            await self._stop_process()
            message = "语义服务预热超时。" if isinstance(error, TimeoutError) else f"语义服务启动失败：{error}"
            self._error = IntegrationError("PROVIDER_UNAVAILABLE", message).error
        finally:
            self._set_phase(None)

    async def start(self) -> JsonObject:
        async with self._operation:
            if self._busy(self._install_task):
                raise IntegrationError("PROVIDER_LOADING", "中文语义资源正在安装。", 409)
            if not self._installed():
                raise IntegrationError("PROVIDER_NOT_INSTALLED", "请先启用中文语义检索。", 409)
            if self._running or self._busy(self._start_task):
                return self.status()
            self._error = None
            self._set_phase("warming")
            self._start_task = asyncio.create_task(self._start())
            return self.status()

    async def _watch_idle(self) -> None:
        while self._running:
            await asyncio.sleep(min(5, self.idle_seconds))
            async with self._operation:
                if self._active_queries or time.monotonic() - self._last_finished < self.idle_seconds:
                    continue
                self._idle_task = None
                await self._stop_process()
                return

    async def _stop_process(self) -> None:
        process, self._process = self._process, None
        monitor, self._monitor_task = self._monitor_task, None
        self._running = False
        await self._terminate(process)
        if monitor:
            with suppress(asyncio.CancelledError):
                await monitor

    async def stop(self) -> JsonObject:
        async with self._operation:
            idle, self._idle_task = self._idle_task, None
            if idle and idle is not asyncio.current_task():
                idle.cancel()
            start_task = self._start_task
            if start_task is not None and not start_task.done():
                start_task.cancel()
                with suppress(asyncio.CancelledError):
                    await start_task
            await self._stop_process()
            if not self._busy(self._install_task):
                self._error = None
            return self.status()

    async def query(self, route: str, payload: JsonObject) -> JsonObject:
        if route not in {"/search", "/related"}:
            raise ValueError("Unsupported semantic route")
        async with self._operation:
            if not self._running:
                status = self.status()
                if status["state"] == "loading":
                    raise IntegrationError("PROVIDER_LOADING", "中文语义服务正在加载。", 409)
                if not self._installed():
                    raise IntegrationError("PROVIDER_NOT_INSTALLED", "请先启用中文语义检索。", 409)
                raise IntegrationError("PROVIDER_UNAVAILABLE", "请启动中文语义服务后重试。", 409)
            self._active_queries += 1
            port = self.port
        # Keep the processing window active if the browser cancels a request that has reached the engine.
        task = asyncio.create_task(self._query(port, route, payload))
        task.add_done_callback(lambda result: None if result.cancelled() else result.exception())
        return await asyncio.shield(task)

    async def _query(self, port: int, route: str, payload: JsonObject) -> JsonObject:
        try:
            timeout = semantic_install.DEPLOYMENT["queryUpstreamTimeoutSeconds"] + 5
            async with (
                ClientSession(timeout=ClientTimeout(total=timeout), trust_env=False) as session,
                session.post(f"http://127.0.0.1:{port}{route}", json=payload) as response,
            ):
                try:
                    data: object = await response.json()
                except (ValueError, ClientError) as error:
                    raise IntegrationError("UPSTREAM_INVALID_RESPONSE", "语义服务返回了无法读取的结果。", 502) from error
                detail = data.get("detail", "") if is_json_dict(data) else ""
                if response.status == 503 and "120s" in str(detail):
                    raise TimeoutError
                if not response.ok:
                    raise IntegrationError("UPSTREAM_REJECTED", "语义服务拒绝了查询。", 502, details={"upstreamStatus": response.status})
                if not is_json_dict(data):
                    raise IntegrationError("UPSTREAM_INVALID_RESPONSE", "语义服务返回了无法读取的结果。", 502)
                return data
        except TimeoutError as error:
            raise IntegrationError("SEMANTIC_TIMEOUT", "语义查询超时，请简化描述后重试。", 504) from error
        except ClientError as error:
            raise IntegrationError("PROVIDER_UNAVAILABLE", "语义服务连接中断，请重试。") from error
        finally:
            self._active_queries -= 1
            self._last_finished = time.monotonic()

    def kill_owned(self) -> None:
        for process in (self._process, self._install_process):
            if process is not None and process.returncode is None:
                with suppress(ProcessLookupError, RuntimeError, OSError):
                    process.kill()

    async def close(self) -> None:
        await self.stop()
        install_task = self._install_task
        if install_task is not None and not install_task.done():
            install_task.cancel()
            with suppress(asyncio.CancelledError):
                await install_task
        _OWNED_MANAGERS.discard(self)
