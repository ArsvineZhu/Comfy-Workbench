"""Command handlers for the `comfy-kit` CLI."""

from __future__ import annotations

import argparse
import json
import pathlib
import shutil
from dataclasses import asdict

from comfy_kit.cloud.ssh_tunnel import is_port_open
from comfy_kit.gpu import check_gpu_and_driver
from comfy_kit.local_env import setup_local, start_local, sync_from_local
from comfy_kit.model_manager import import_models_from_dir, sync_models, verify_models
from comfy_kit.release_manager import publish_release, release_status
from comfy_kit.types import KitConfig, as_opt_list
from comfy_kit.verifier import format_verify_summary, probe_endpoint, verify_endpoint

HF_MIRROR_URL = "https://hf-mirror.com"


def _ns_str(args: argparse.Namespace, name: str, default: str = "") -> str:
    val: object = getattr(args, name, None)
    return val if isinstance(val, str) else default


def _ns_opt_str(args: argparse.Namespace, name: str) -> str | None:
    val: object = getattr(args, name, None)
    return val if isinstance(val, str) and val else None


def _ns_int(args: argparse.Namespace, name: str, default: int = 0) -> int:
    val: object = getattr(args, name, None)
    return val if isinstance(val, int) and not isinstance(val, bool) else default


def _ns_bool(args: argparse.Namespace, name: str) -> bool:
    return bool(getattr(args, name, False))


def _ns_str_list(args: argparse.Namespace, name: str) -> list[str]:
    val = as_opt_list(getattr(args, name, None))
    return [str(x) for x in val] if val is not None else []


def _resolve_hf_endpoint(args: argparse.Namespace) -> str | None:
    explicit = _ns_opt_str(args, "hf_endpoint")
    if explicit:
        return explicit
    if _ns_bool(args, "hf_mirror"):
        return HF_MIRROR_URL
    return None


def cmd_setup(cfg: KitConfig, args: argparse.Namespace) -> int:
    setup_local(
        cfg,
        cuda=_ns_opt_str(args, "cuda"),
        skip_deps=_ns_bool(args, "skip_deps"),
        force_workflows=_ns_bool(args, "force_workflows"),
        apply_existing=_ns_bool(args, "apply_existing"),
    )
    if _ns_bool(args, "skip_models"):
        return 0
    res = sync_models(
        cfg,
        group=_ns_str(args, "group", "all"),
        hf_endpoint=_resolve_hf_endpoint(args),
        github_token=_ns_opt_str(args, "github_token"),
        skip_release=_ns_bool(args, "skip_release"),
    )
    return 2 if res["missing"] else 0


def cmd_update(cfg: KitConfig, args: argparse.Namespace) -> int:
    setup_local(
        cfg,
        cuda=_ns_opt_str(args, "cuda"),
        skip_deps=False,
        force_workflows=_ns_bool(args, "force_workflows"),
        apply_existing=_ns_bool(args, "apply_existing"),
    )
    if _ns_bool(args, "skip_models"):
        return 0
    res = sync_models(
        cfg,
        group=_ns_str(args, "group", "all"),
        hf_endpoint=_resolve_hf_endpoint(args),
        github_token=_ns_opt_str(args, "github_token"),
        skip_release=_ns_bool(args, "skip_release"),
    )
    return 2 if res["missing"] else 0


def cmd_start(cfg: KitConfig, args: argparse.Namespace) -> int:
    extra = _ns_str_list(args, "extra")
    if extra and extra[0] == "--":
        extra = extra[1:]
    return start_local(
        cfg,
        port=_ns_int(args, "port", 8188),
        listen=_ns_str(args, "listen", "127.0.0.1"),
        open_browser=_ns_bool(args, "open"),
        verify=not _ns_bool(args, "no_verify"),
        extra_args=extra,
    )


def cmd_verify(cfg: KitConfig, args: argparse.Namespace) -> int:
    port = _ns_int(args, "port", 8188)
    res = verify_endpoint(cfg, port=port, retries=3, delay=1.0)
    if _ns_bool(args, "json"):
        print(json.dumps(asdict(res), indent=2, ensure_ascii=False))
    else:
        print(format_verify_summary(res, port))
    return 0 if res.ok else 1


def cmd_doctor(cfg: KitConfig, args: argparse.Namespace) -> int:
    gpu, warnings, errors = check_gpu_and_driver(cfg, cfg.local.cuda)
    uv_exe = shutil.which("uv")
    git_exe = shutil.which("git")
    gh_exe = shutil.which("gh")
    colab_exe = shutil.which("colab")
    ssh_exe = shutil.which("ssh")

    comfy_ok = (cfg.local.comfy_root / "main.py").is_file()
    py_ok = cfg.local.python_exe.is_file()
    fk_ok = (cfg.repo_root / "custom_nodes/FineKnobs/__init__.py").is_file()
    ide_ok = (cfg.repo_root / "custom_nodes/ComfyUI-Prompt-IDE/__init__.py").is_file()

    statuses = verify_models(cfg, group="all", full_sha256=False)
    ok_models = sum(1 for s in statuses if s.state == "OK")
    missing_models = [s.spec.rel_posix for s in statuses if s.state != "OK"]

    port = _ns_int(args, "port", 8188)
    port_open = is_port_open(port)
    comfy_alive, _ = probe_endpoint(port) if port_open else (False, None)

    issues = list(errors)
    if not git_exe:
        issues.append("`git` not found in PATH")
    if cfg.local.mode == "managed" and not uv_exe:
        issues.append("`uv` not found in PATH (required for managed mode)")
    if not fk_ok or not ide_ok:
        issues.append("Bundled custom_nodes missing inside repo")

    report: dict[str, object] = {
        "repo_root": str(cfg.repo_root),
        "manifest_path": str(cfg.manifest_path),
        "local_config_path": str(cfg.local_config_path) if cfg.local_config_path else None,
        "mode": cfg.local.mode,
        "cuda": cfg.local.cuda,
        "gpu": asdict(gpu) if gpu else None,
        "gpu_warnings": warnings,
        "gpu_errors": errors,
        "tools": {
            "git": git_exe,
            "uv": uv_exe,
            "gh": gh_exe,
            "colab": colab_exe,
            "ssh": ssh_exe,
        },
        "paths": {
            "comfy_root": str(cfg.local.comfy_root),
            "comfy_ok": comfy_ok,
            "python_exe": str(cfg.local.python_exe),
            "python_ok": py_ok,
            "models_root": str(cfg.local.models_root),
            "bundled_fineknobs_ok": fk_ok,
            "bundled_prompt_ide_ok": ide_ok,
        },
        "models": {
            "ok": ok_models,
            "total": len(statuses),
            "missing_or_mismatch": missing_models,
        },
        "port": {
            "port": port,
            "listening": port_open,
            "comfy_responding": comfy_alive,
        },
        "issues": issues,
    }

    if _ns_bool(args, "json"):
        print(json.dumps(report, indent=2, ensure_ascii=False))
        return 1 if issues else 0

    print(f"Repo        : {cfg.repo_root}")
    print(f"Local config: {cfg.local_config_path or '(default managed mode)'} [mode={cfg.local.mode}]")
    if gpu:
        print(f"[OK] GPU    : {gpu.name} ({gpu.vram_mib / 1024:.2f} GiB VRAM, driver {gpu.driver_version})")
    else:
        print("[WARN] GPU  : no NVIDIA GPU detected via nvidia-smi")
    for w in warnings:
        print(f"[WARN]      : {w}")
    for e in errors:
        print(f"[FAIL]      : {e}")

    print(f"[{'OK' if git_exe else 'FAIL'}] git    : {git_exe or 'missing'}")
    uv_tag = "OK" if uv_exe else ("FAIL" if cfg.local.mode == "managed" else "INFO")
    print(f"[{uv_tag}] uv     : {uv_exe or 'not installed'}")
    print(f"[{'OK' if gh_exe else 'INFO'}] gh     : {gh_exe or 'not installed (optional)'}")
    print(f"[{'OK' if colab_exe else 'INFO'}] colab  : {colab_exe or 'not installed (optional, cloud only)'}")
    print(f"[{'OK' if comfy_ok else 'INFO'}] ComfyUI: {cfg.local.comfy_root} (present={comfy_ok})")
    print(f"[{'OK' if py_ok else 'INFO'}] Python : {cfg.local.python_exe} (present={py_ok})")
    print(f"[{'OK' if (fk_ok and ide_ok) else 'FAIL'}] Nodes  : FineKnobs={fk_ok}, Prompt-IDE={ide_ok}")
    model_tag = "OK" if ok_models == len(statuses) else "INFO"
    print(f"[{model_tag}] Models : {ok_models}/{len(statuses)} present & size-matched")
    if port_open:
        print(f"[INFO] port {port}: listening (ComfyUI responding={comfy_alive})")
    else:
        print(f"[OK] port {port}: free")

    return 1 if issues else 0


def cmd_models_list(cfg: KitConfig, args: argparse.Namespace) -> int:
    statuses = verify_models(cfg, group=_ns_str(args, "group", "all"), full_sha256=False)
    if _ns_bool(args, "json"):
        items = [
            {
                "id": st.spec.id,
                "dest": st.spec.dest,
                "save_as": st.spec.save_as,
                "source": st.spec.source,
                "group": st.spec.group,
                "bytes": st.spec.bytes,
                "sha256": st.spec.sha256,
                "release_asset": st.spec.release_asset,
                "state": st.state,
            }
            for st in statuses
        ]
        print(json.dumps(items, indent=2, ensure_ascii=False))
        return 0

    for st in statuses:
        mb = st.spec.bytes / (1024**2)
        print(
            f"[{st.state:13s}] {st.spec.id:18s} {st.spec.group:11s} {st.spec.source:14s} "
            f"{mb:8.2f} MB  {st.spec.rel_posix}"
        )
    return 0


def cmd_models_verify(cfg: KitConfig, args: argparse.Namespace) -> int:
    statuses = verify_models(cfg, group=_ns_str(args, "group", "all"), full_sha256=_ns_bool(args, "sha256"))
    ok_count = sum(1 for st in statuses if st.state == "OK")
    missing = [st for st in statuses if st.state != "OK"]

    if _ns_bool(args, "json"):
        payload: dict[str, object] = {
            "models_root": str(cfg.local.models_root),
            "checked": len(statuses),
            "ok": ok_count,
            "missing": len(missing),
            "items": [
                {
                    "id": st.spec.id,
                    "rel_path": st.spec.rel_posix,
                    "source": st.spec.source,
                    "group": st.spec.group,
                    "state": st.state,
                    "expected_bytes": st.spec.bytes,
                    "actual_bytes": st.actual_bytes,
                    "expected_sha256": st.spec.sha256,
                    "actual_sha256": st.actual_sha256,
                }
                for st in statuses
            ],
        }
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return 0 if not missing else 1

    print(f"Models root: {cfg.local.models_root} ({ok_count}/{len(statuses)} OK)")
    for st in statuses:
        mb = st.spec.bytes / (1024**2)
        print(f"  [{st.state:13s}] {st.spec.rel_posix} ({mb:.2f} MB)")
    return 0 if not missing else 1


def cmd_models_sync(cfg: KitConfig, args: argparse.Namespace) -> int:
    res = sync_models(
        cfg,
        group=_ns_str(args, "group", "all"),
        hf_endpoint=_resolve_hf_endpoint(args),
        github_token=_ns_opt_str(args, "github_token"),
        verify_existing=_ns_bool(args, "verify"),
        skip_release=_ns_bool(args, "skip_release"),
    )
    print(
        f"[comfy-kit] Model sync summary: skipped={len(res['skipped'])}, "
        f"downloaded={len(res['downloaded'])}, missing={len(res['missing'])}"
    )
    return 2 if res["missing"] else 0


def cmd_models_import(cfg: KitConfig, args: argparse.Namespace) -> int:
    res = import_models_from_dir(cfg, pathlib.Path(_ns_str(args, "dir")).resolve(), move=_ns_bool(args, "move"))
    print(
        f"[comfy-kit] Import complete: imported={len(res['imported'])}, "
        f"already_ok={len(res['already_ok'])}, unmatched_same_size={len(res['unmatched_same_size'])}"
    )
    return 0


def cmd_release_publish(cfg: KitConfig, args: argparse.Namespace) -> int:
    src_raw = _ns_opt_str(args, "source_dir")
    src_dir = pathlib.Path(src_raw).resolve() if src_raw else None
    res = publish_release(
        cfg,
        source_models_dir=src_dir,
        dry_run=_ns_bool(args, "dry_run"),
        clobber=_ns_bool(args, "clobber"),
    )
    print(
        f"[comfy-kit] Release `{res['release_tag']}` ({res['repo']}): "
        f"uploaded={len(res['uploaded'])}, skipped={len(res['skipped'])}, total={res['total_assets']}"
    )
    return 0


def cmd_release_status(cfg: KitConfig, args: argparse.Namespace) -> int:
    res = release_status(cfg)
    if _ns_bool(args, "json"):
        print(json.dumps(res, indent=2, ensure_ascii=False))
        return 0 if (res["release_exists"] and not res["missing"]) else 1

    print(f"Release {res['repo']} @ {res['release_tag']} (exists={res['release_exists']})")
    for item in res["assets"]:
        tag = "OK  " if item["ok"] else "MISS"
        mb = item["expected_bytes"] / (1024**2)
        print(f"  [{tag}] {item['asset_name']} -> {item['save_as']} ({mb:.2f} MB)")
    return 0 if (res["release_exists"] and not res["missing"]) else 1


def cmd_sync_from_local(cfg: KitConfig, args: argparse.Namespace) -> int:
    res = sync_from_local(
        cfg,
        force_ide=_ns_bool(args, "force_ide"),
        include_fineknobs=_ns_bool(args, "include_fineknobs"),
    )
    print(
        f"[comfy-kit] Synced workflows={res['workflows']}, "
        f"prompt_ide_files={res['prompt_ide_files']}, fineknobs={res['fineknobs']}"
    )
    if res["prompt_ide_skipped"]:
        print(f"[comfy-kit] Prompt-IDE: {res['prompt_ide_skipped']}")
    return 0
