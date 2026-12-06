"""Command-line entry point for the Comfy Workbench backend (Studio and Hub)."""

from __future__ import annotations

import argparse
import json
import os
import sys
from contextlib import redirect_stderr
from pathlib import Path
from typing import TYPE_CHECKING, Any

from comfy_studio.paths import default_data_dir
from comfy_studio.settings import settings_schema

if TYPE_CHECKING:
    from comfy_studio.api.routes_core import StudioContext


def parser() -> argparse.ArgumentParser:
    root = argparse.ArgumentParser(prog="comfy-studio", description="Comfy Workbench backend CLI (Studio and Hub).")
    root.add_argument("--data-dir", type=Path)
    commands = root.add_subparsers(dest="command", required=True)
    server = commands.add_parser("serve")
    server.add_argument("--port", type=int, default=0)
    server.add_argument("--host", default="127.0.0.1")
    server.add_argument("--web", action="store_true")
    server.add_argument("--open", action="store_true")
    server.add_argument("--token-env", default="COMFY_STUDIO_TOKEN")
    server.add_argument("--backend-log", action="store_true", help=argparse.SUPPRESS)
    server.add_argument("--desktop-sidecar", action="store_true", help=argparse.SUPPRESS)
    commands.add_parser("settings").add_subparsers(dest="action", required=True).add_parser("schema")
    models = commands.add_parser("models").add_subparsers(dest="action", required=True)
    models.add_parser("status")
    download = models.add_parser("download")
    download.add_argument("id")
    analyze = commands.add_parser("analyze")
    analyze.add_argument("image", type=Path)
    analyze.add_argument("--no-subject-mask", action="store_true")
    analyze.add_argument("--threshold", type=float, default=0.5)
    analyze.add_argument("--color-count", type=int, default=5)
    cal = commands.add_parser("calibrate")
    cal.add_argument("folder", type=Path)
    cal.add_argument("--name")
    cal.add_argument("--strategy", choices=["semantic", "cluster"], default="semantic")
    cal.add_argument("--clusters", type=int, default=3)
    cal.add_argument("--out", type=Path)
    lora = commands.add_parser("lora").add_subparsers(dest="action", required=True)
    init = lora.add_parser("init")
    init.add_argument("name")
    init.add_argument("--preset", choices=["lora", "locon"], default="locon")
    init.add_argument("--trigger-word", default="")
    for name in ("audit", "tag", "prepare", "plan-train", "calibrate"):
        action = lora.add_parser(name)
        action.add_argument("name")
        if name == "tag":
            action.add_argument("--force", action="store_true")
        if name == "plan-train":
            action.add_argument("--preset", choices=["lora", "locon"])
            action.add_argument("--target-steps", type=int)
        if name == "calibrate":
            action.add_argument("--strategy", choices=["semantic", "cluster"], default="semantic")
            action.add_argument("--clusters", type=int, default=3)
            action.add_argument("--force", action="store_true")
            action.add_argument("--reset-overrides", action="store_true")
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


def _execute_with_ctx(ctx: StudioContext, args: argparse.Namespace) -> Any:
    from dataclasses import asdict
    from typing import cast

    from comfy_studio.api.routes_core import camel
    from comfy_studio.lora import colab_ops
    from comfy_studio.lora.color_calibration import calibrate_folder, publish_color_profile
    from comfy_studio.lora.train_builder import build_train_plan
    from comfy_studio.paths import atomic_write_json
    from comfy_studio.services import lora_calibration, lora_item_ops
    from comfy_studio.services import lora_workspace as ws

    if args.command == "models":
        if args.action == "status":
            return {"models": [camel(asdict(item)) for item in ctx.model_store.status_all()]}
        return {"model": camel(asdict(ctx.model_store.download(args.id)))}
    if args.command == "analyze":
        asset = ctx.import_bytes(args.image.read_bytes())
        return ctx.analyze(
            asset["sha256"],
            {"useSubjectMask": not args.no_subject_mask, "threshold": args.threshold, "colorCount": args.color_count},
        )
    if args.command == "calibrate":
        profile_name = args.name or args.folder.resolve().name
        workspace = calibrate_folder(
            args.folder,
            profile_name=profile_name,
            strategy=args.strategy,
            cluster_count=args.clusters,
        )
        profile = cast(dict[str, Any], workspace["profile"])
        published = publish_color_profile(profile, targets=lora_calibration.resolve_publish_dirs(ctx))
        if args.out is not None:
            out_path = args.out.resolve()
            atomic_write_json(out_path, profile, indent=2)
            published.append(out_path)
        return {"profile": profile, "publishedPaths": [str(p) for p in published]}
    if args.action == "init":
        return {
            "project": ws.create_project(
                ctx, {"name": args.name, "preset": args.preset, "triggerWord": args.trigger_word}
            )
        }
    if args.action == "colab-sync":
        return colab_ops.colab_sync(session=args.session)
    if args.action == "colab-setup":
        return colab_ops.colab_setup(session=args.session)

    name = ws.slug(args.name)
    if args.action in {"audit", "tag", "prepare", "plan-train", "calibrate"}:
        ws.project_info(ctx, name)
        root = ws.project_path(ctx, name)
        if args.action == "audit":
            report_text, audit_data = ws.run_and_cache_audit(
                root, caption_overrides=ws.load_caption_overrides(ctx, name)
            )
            return {"auditReport": report_text, "auditData": audit_data}
        if args.action == "tag":
            return lora_item_ops.tag_project(ctx, name, root, {"force": bool(getattr(args, "force", False))})
        if args.action == "prepare":
            return lora_item_ops.prepare(ctx, name)
        if args.action == "calibrate":
            return lora_calibration.run_project_calibration(
                ctx,
                name,
                root,
                {
                    "strategy": args.strategy,
                    "clusterCount": args.clusters,
                    "force": bool(args.force),
                    "resetOverrides": bool(args.reset_overrides),
                },
            )
        plan = build_train_plan(
            root,
            preset=cast(str | None, getattr(args, "preset", None)),
            target_steps=cast(int | None, getattr(args, "target_steps", None)),
        )
        result = camel(asdict(plan))
        result.pop("datasetConfigPath")
        return {"plan": result}

    if args.action == "colab-init":
        return colab_ops.colab_init(session=args.session, project=name, preset=args.preset)
    if args.action == "colab-push-dataset":
        return colab_ops.colab_push_dataset(
            session=args.session, project=name, local_project_dir=ws.project_path(ctx, name)
        )
    if args.action == "colab-train":
        return colab_ops.start_detached_colab_train(
            session=args.session, project=name, preset=args.preset, resume=args.resume, target_steps=args.target_steps
        )
    if args.action == "colab-pull-reports":
        return [
            str(path)
            for path in colab_ops.colab_pull_reports(
                session=args.session, project=name, local_project_dir=ws.project_path(ctx, name)
            )
        ]
    return colab_ops.colab_deploy_lora(session=args.session, project=name, checkpoint_name=args.checkpoint_name)


def execute(args: argparse.Namespace) -> Any:
    if args.command == "settings":
        return settings_schema()
    if args.command == "serve":
        from comfy_studio.api.server import serve

        port = 8765 if (args.web and args.port == 0) else args.port
        serve(
            port,
            host=args.host,
            data_dir=args.data_dir,
            token=os.environ.get(args.token_env, ""),
            open_browser=bool(args.open),
            desktop_sidecar=bool(args.desktop_sidecar),
        )
        return None
    from comfy_studio.api.routes_core import StudioContext

    ctx = StudioContext(args.data_dir)
    try:
        return _execute_with_ctx(ctx, args)
    finally:
        ctx.close()


def main() -> int:
    args = parser().parse_args()
    if args.command == "serve" and args.backend_log:
        try:
            args.data_dir = (args.data_dir or default_data_dir()).expanduser().resolve()
            args.data_dir.mkdir(parents=True, exist_ok=True)
            log = (args.data_dir / "backend-stderr.log").open("w", encoding="utf-8", buffering=1)
        except OSError as exc:
            print(f"Unable to open backend log: {exc}", file=sys.stderr)
        else:
            with log, redirect_stderr(log):
                return _run(args)
    return _run(args)


def _run(args: argparse.Namespace) -> int:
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
