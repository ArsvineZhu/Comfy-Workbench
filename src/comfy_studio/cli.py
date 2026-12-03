"""Command-line entry point for the ComfyStudio backend."""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Any

from comfy_studio.api import routes_lora
from comfy_studio.api.routes_core import StudioContext, camel
from comfy_studio.api.server import serve
from comfy_studio.lora import colab_ops


def parser() -> argparse.ArgumentParser:
    root = argparse.ArgumentParser(prog="comfy-studio")
    root.add_argument("--data-dir", type=Path)
    commands = root.add_subparsers(dest="command", required=True)
    server = commands.add_parser("serve")
    server.add_argument("--port", type=int, default=0)
    server.add_argument("--host", choices=["127.0.0.1"], default="127.0.0.1")
    server.add_argument("--token-env", default="COMFY_STUDIO_TOKEN")
    models = commands.add_parser("models").add_subparsers(dest="action", required=True)
    models.add_parser("status")
    download = models.add_parser("download")
    download.add_argument("id")
    analyze = commands.add_parser("analyze")
    analyze.add_argument("image", type=Path)
    analyze.add_argument("--no-subject-mask", action="store_true")
    analyze.add_argument("--threshold", type=float, default=0.5)
    analyze.add_argument("--color-count", type=int, default=5)
    lora = commands.add_parser("lora").add_subparsers(dest="action", required=True)
    init = lora.add_parser("init")
    init.add_argument("name")
    init.add_argument("--preset", choices=["lora", "locon"], default="locon")
    init.add_argument("--trigger-word", default="")
    for name in ("audit", "tag", "prepare", "plan-train"):
        action = lora.add_parser(name)
        action.add_argument("name")
        if name == "tag":
            action.add_argument("--force", action="store_true")
        if name == "plan-train":
            action.add_argument("--preset", choices=["lora", "locon"])
            action.add_argument("--target-steps", type=int)
    for name in (
        "colab-init",
        "colab-sync",
        "colab-push-dataset",
        "colab-setup",
        "colab-train",
        "colab-pull-reports",
        "colab-deploy-lora",
    ):
        action = lora.add_parser(name)
        action.add_argument("--session", required=True)
        if name not in {"colab-sync", "colab-setup"}:
            action.add_argument("name")
        if name in {"colab-init", "colab-train"}:
            action.add_argument(
                "--preset", choices=["lora", "locon"], default="locon" if name == "colab-init" else None
            )
        if name == "colab-train":
            action.add_argument("--resume", action="store_true")
            action.add_argument("--target-steps", type=int)
        if name == "colab-deploy-lora":
            action.add_argument("--checkpoint-name")
    return root


def execute(args: argparse.Namespace) -> Any:
    if args.command == "serve":
        serve(args.port, data_dir=args.data_dir, token=os.environ.get(args.token_env, ""))
        return None
    ctx = StudioContext(args.data_dir)
    if args.command == "models":
        if args.action == "status":
            from dataclasses import asdict

            return {"models": [camel(asdict(item)) for item in ctx.model_store.status_all()]}
        from dataclasses import asdict

        return {"model": camel(asdict(ctx.model_store.download(args.id)))}
    if args.command == "analyze":
        asset = ctx.import_bytes(args.image.read_bytes())
        return ctx.analyze(
            asset["sha256"],
            {"useSubjectMask": not args.no_subject_mask, "threshold": args.threshold, "colorCount": args.color_count},
        )
    if args.action == "init":
        return {
            "project": routes_lora.create_project(
                ctx, {"name": args.name, "preset": args.preset, "triggerWord": args.trigger_word}
            )
        }
    if args.action in {"audit", "tag", "prepare", "plan-train"}:
        action = "plan" if args.action == "plan-train" else args.action
        body = {
            "force": getattr(args, "force", False),
            "preset": getattr(args, "preset", None),
            "targetSteps": getattr(args, "target_steps", None),
        }
        return routes_lora.route(ctx, "POST", f"/api/lora/projects/{args.name}/{action}", body)
    if args.action == "colab-sync":
        return colab_ops.colab_sync(session=args.session)
    if args.action == "colab-setup":
        return colab_ops.colab_setup(session=args.session)
    name = routes_lora.slug(args.name)
    if args.action == "colab-init":
        return colab_ops.colab_init(session=args.session, project=name, preset=args.preset)
    if args.action == "colab-push-dataset":
        return colab_ops.colab_push_dataset(
            session=args.session, project=name, local_project_dir=routes_lora.project_path(ctx, name)
        )
    if args.action == "colab-train":
        return colab_ops.start_detached_colab_train(
            session=args.session, project=name, preset=args.preset, resume=args.resume, target_steps=args.target_steps
        )
    if args.action == "colab-pull-reports":
        return [
            str(path)
            for path in colab_ops.colab_pull_reports(
                session=args.session, project=name, local_project_dir=routes_lora.project_path(ctx, name)
            )
        ]
    return colab_ops.colab_deploy_lora(session=args.session, project=name, checkpoint_name=args.checkpoint_name)


def main() -> int:
    args = parser().parse_args()
    try:
        result = execute(args)
    except (OSError, ValueError, RuntimeError, KeyError, ImportError) as exc:
        print(str(exc), file=sys.stderr)
        return 1
    if result is not None:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
