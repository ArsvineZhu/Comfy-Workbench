from __future__ import annotations

import contextlib
import os
import signal
import subprocess
import time


def main() -> int:
    rows: list[tuple[int, int, str, bool]] = []
    listeners: set[int] = set()
    for raw in subprocess.check_output(["ps", "-eo", "pid=,ppid=,comm=,args="], text=True).splitlines():
        parts = raw.strip().split(None, 3)
        if len(parts) == 4 and parts[0].isdigit() and parts[1].isdigit():
            pid, ppid, comm, args = int(parts[0]), int(parts[1]), parts[2], parts[3]
            if comm == "sshd" or args.split(None, 1)[0].endswith("/sshd") or args.startswith("sshd:"):
                is_listener = "[listener]" in args or "-D" in args.split()
                if is_listener:
                    listeners.add(pid)
                rows.append((pid, ppid, args, is_listener))
    workers = [
        pid
        for pid, ppid, args, is_listener in rows
        if not is_listener and pid not in listeners and (ppid in listeners or args.startswith("sshd:"))
    ]
    sigkill = getattr(signal, "SIGKILL", signal.SIGTERM)
    for sig, wait in ((signal.SIGTERM, 0.5), (sigkill, 0.0)):
        for pid in workers:
            with contextlib.suppress(OSError):
                os.kill(pid, sig)
        if workers and wait:
            time.sleep(wait)
    print(f"CLEARED_SSHD_WORKERS {len(workers)}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
