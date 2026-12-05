"""Compute control plane HTTP routes under /api/compute/*."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from . import colab_auth

if TYPE_CHECKING:
    from .routes_core import StudioContext


def route(ctx: StudioContext, method: str, path: str, body: dict[str, Any]) -> dict[str, Any]:
    if path == "/api/compute/status" and method == "GET":
        return ctx.compute.status()
    if path == "/api/compute/preflight" and method == "GET":
        return colab_auth.build_compute_preflight()
    if path == "/api/compute/auth/start" and method == "POST":
        return colab_auth.start_google_oauth()
    if path == "/api/compute/auth/complete" and method == "POST":
        return colab_auth.complete_google_oauth(str(body.get("flowId") or ""), str(body.get("code") or ""))
    if path == "/api/compute/auth/logout" and method == "POST":
        return colab_auth.logout_google_oauth()
    if path == "/api/compute/ssh-key" and method == "POST":
        return ctx.compute.create_ssh_key()
    if path == "/api/compute/colab/fetch-models" and method == "POST":
        return ctx.compute.colab_fetch_models(body)
    if path == "/api/compute/colab/up" and method == "POST":
        return ctx.compute.colab_up(body)
    if path == "/api/compute/colab/tunnel" and method == "POST":
        return ctx.compute.colab_tunnel(body)
    if path == "/api/compute/colab/sync" and method == "POST":
        return ctx.compute.colab_sync(body)
    if path == "/api/compute/colab/share" and method == "POST":
        return ctx.compute.colab_share(body)
    if path == "/api/compute/colab/down" and method == "POST":
        return ctx.compute.colab_down(body)
    if path == "/api/compute/local/start" and method == "POST":
        return ctx.compute.local_start()
    if path == "/api/compute/local/sync" and method == "POST":
        return ctx.compute.local_sync()
    raise NotImplementedError("Route not found")
