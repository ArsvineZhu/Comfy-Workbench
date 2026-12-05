"""Public share tunnels for a running Colab session (cloudflared quick tunnels).

`up --share` / `share` install cloudflared on the Colab VM, point it at the
remote ComfyUI port, and surface the resulting ``*.trycloudflare.com`` URL so
the UI can be opened from a phone browser. The URL is public (anyone who has
it can use that ComfyUI), random per tunnel, and dies with the session.
"""

from __future__ import annotations

import re

from comfy_kit.cloud.colab_runner import exec_script
from comfy_kit.cloud.colab_sdk_adapter import ColabCliError

SHARE_URL_RE = re.compile(r"https://[a-z0-9-]+\.trycloudflare\.com")

_CLOUDFLARED_URL = "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64"

_SHARE_SCRIPT_TEMPLATE = """
import os
import re
import subprocess
import time

PORT = __PORT__
LOG_PATH = "/tmp/cloudflared.log"
DOWNLOAD_URL = "__DOWNLOAD_URL__"
URL_RE = re.compile(__URL_PATTERN__)


def find_binary():
    for cand in ("/usr/local/bin/cloudflared", "/tmp/cloudflared", os.path.expanduser("~/cloudflared")):
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    return None


binary = find_binary()
if binary is None:
    print("[share] Installing cloudflared...", flush=True)
    dest = "/usr/local/bin/cloudflared"
    try:
        subprocess.run(["curl", "-fsSL", "-o", dest, DOWNLOAD_URL], check=True)
    except (subprocess.CalledProcessError, OSError):
        dest = "/tmp/cloudflared"
        subprocess.run(["curl", "-fsSL", "-o", dest, DOWNLOAD_URL], check=True)
    os.chmod(dest, 0o755)
    binary = dest

subprocess.run(["pkill", "-f", "cloudflared tunnel"], check=False)
time.sleep(1)

with open(LOG_PATH, "w") as log_file:
    subprocess.Popen(
        [binary, "tunnel", "--url", "http://127.0.0.1:%d" % PORT, "--no-autoupdate"],
        stdout=log_file,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )

url = None
deadline = time.time() + 60
while time.time() < deadline:
    try:
        with open(LOG_PATH) as fh:
            match = URL_RE.search(fh.read())
        if match:
            url = match.group(0)
            break
    except FileNotFoundError:
        pass
    time.sleep(2)

if not url:
    try:
        with open(LOG_PATH) as fh:
            print(fh.read(), flush=True)
    except FileNotFoundError:
        print("[share] cloudflared produced no log", flush=True)
    raise SystemExit("[share] cloudflared did not produce a public URL in time")

print("SHARE_URL=" + url, flush=True)
"""


def extract_share_url(text: str) -> str | None:
    """Pull the first trycloudflare URL out of cloudflared/exec output text."""
    match = SHARE_URL_RE.search(text or "")
    return match.group(0) if match else None


def build_share_script(remote_port: int) -> str:
    """Render the on-VM script that installs (if needed) and starts cloudflared."""
    return (
        _SHARE_SCRIPT_TEMPLATE.replace("__PORT__", str(remote_port))
        .replace("__DOWNLOAD_URL__", _CLOUDFLARED_URL)
        .replace("__URL_PATTERN__", repr(SHARE_URL_RE.pattern))
    )


def print_share_banner(url: str) -> None:
    print(
        "[comfy-cloud] Phone share URL (public: anyone with this link can use the "
        "ComfyUI; it dies when the session stops):",
        flush=True,
    )
    print(url, flush=True)


def start_share_tunnel(session: str, remote_port: int) -> str:
    """Start a cloudflared quick tunnel on the session's VM; return its public URL."""
    rc, out = exec_script(session, build_share_script(remote_port), timeout=300, stream=False)
    url = extract_share_url(out)
    if rc != 0 or url is None:
        tail = "\n".join((out or "").splitlines()[-20:])
        raise ColabCliError(f"Share tunnel failed on '{session}' (exit {rc}). Output tail:\n{tail}")
    return url
