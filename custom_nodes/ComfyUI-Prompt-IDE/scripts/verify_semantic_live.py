"""Exercise the actual CPU model after the separately initiated installation."""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
import time
from collections.abc import Callable
from pathlib import Path
from typing import TypedDict

import psutil

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from prompt_ide._types import JsonObject, is_json_dict, is_object_list
from prompt_ide.integrations.semantic_manager import SemanticManager


class StartInfo(TypedDict):
    seconds: float
    pid: int
    processes: list[int]
    status: JsonObject


async def until(predicate: Callable[[], bool], timeout: float) -> None:
    async with asyncio.timeout(timeout):
        while not predicate():
            await asyncio.sleep(0.25)


async def probe(root: Path) -> JsonObject:
    manager = SemanticManager(root, idle_seconds=4)
    peak_rss = 0
    done = asyncio.Event()

    async def sample_memory() -> None:
        nonlocal peak_rss
        while not done.is_set():
            proc = manager.process
            if proc is not None:
                try:
                    pid = psutil.Process(proc.pid)
                    running = [pid, *pid.children(recursive=True)]
                    peak_rss = max(peak_rss, sum(item.memory_info().rss for item in running))
                except psutil.NoSuchProcess:
                    pass
            await asyncio.sleep(0.25)

    async def start_ready() -> StartInfo:
        started = time.perf_counter()
        _ = await manager.start()
        await until(lambda: manager.status()["state"] in {"ready", "error"}, 360)
        status = manager.status()
        if status["state"] != "ready":
            raise RuntimeError(status)
        proc = manager.process
        if proc is None:
            raise RuntimeError("Semantic child process missing after ready state")
        process = psutil.Process(proc.pid)
        return {
            "seconds": round(time.perf_counter() - started, 2),
            "pid": process.pid,
            "processes": [process.pid, *[child.pid for child in process.children(recursive=True)]],
            "status": status,
        }

    sampler = asyncio.create_task(sample_memory())
    try:
        first = await start_ready()
        start_search = time.perf_counter()
        search = await manager.query(
            "/search",
            {"query": "穿白色连衣裙、站在海边的女孩", "limit": 10, "show_nsfw": False},
        )
        search_seconds = round(time.perf_counter() - start_search, 3)
        results_raw = search.get("results")
        if not is_object_list(results_raw) or not results_raw:
            raise AssertionError(search)
        seeds = [
            item["tag"]
            for item in results_raw[:3]
            if is_json_dict(item) and isinstance(item.get("tag"), str)
        ]

        start_related = time.perf_counter()
        related = await manager.query("/related", {"tags": seeds, "limit": 10, "show_nsfw": False})
        related_seconds = round(time.perf_counter() - start_related, 3)
        related_raw = related.get("results")
        if not is_object_list(related_raw) or not related_raw:
            raise AssertionError(related)

        invalid = await manager.query("/related", {"tags": ["prompt_ide_verification_seed_has_no_entry"], "limit": 5})
        if not invalid.get("error"):
            raise AssertionError(invalid)

        await until(
            lambda: manager.status()["state"] == "idle"
            and not any(psutil.pid_exists(pid) for pid in first["processes"]),
            15,
        )
        second = await start_ready()
        if first["pid"] == second["pid"]:
            raise AssertionError("Expected fresh worker PID on restart")
        _ = await manager.stop()
        await until(
            lambda: manager.status()["state"] == "idle"
            and not any(psutil.pid_exists(pid) for pid in second["processes"]),
            15,
        )
        return {
            "firstStart": first,
            "secondStart": second,
            "peakRssMiB": round(peak_rss / 1024**2, 1),
            "searchSeconds": search_seconds,
            "relatedSeconds": related_seconds,
            "searchTags": seeds,
            "relatedTags": [
                item["tag"]
                for item in related_raw[:10]
                if is_json_dict(item) and isinstance(item.get("tag"), str)
            ],
            "invalidSeed": invalid,
            "idleReaped": True,
            "explicitStopReaped": True,
        }
    finally:
        done.set()
        await sampler
        await manager.close()


async def main(root: Path, out: Path, installer_pid: int | None) -> None:
    marker = root / "installed.json"
    if installer_pid:
        while not marker.is_file():
            if not psutil.pid_exists(installer_pid):
                raise RuntimeError("Installer ended before the semantic assets were complete.")
            await asyncio.sleep(5)
    result = await probe(root)
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Verified real CPU model lifecycle: {out}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    _ = parser.add_argument("--root", type=Path, required=True)
    _ = parser.add_argument("--out", type=Path, required=True)
    _ = parser.add_argument("--installer-pid", type=int)
    args = parser.parse_args()
    root_arg = getattr(args, "root", None)
    out_arg = getattr(args, "out", None)
    pid_arg = getattr(args, "installer_pid", None)
    if not isinstance(root_arg, Path) or not isinstance(out_arg, Path):
        raise SystemExit("Invalid --root or --out arguments")
    asyncio.run(main(root_arg, out_arg, pid_arg if isinstance(pid_arg, int) else None))
