"""Generate SDXL LoCon/LoRA training and dataset TOML configurations."""

from __future__ import annotations

import math
import tomllib
from dataclasses import dataclass
from pathlib import Path
from typing import cast

from .project import CONFIGS_DIR, IMAGE_SUFFIXES, ProjectPaths, atomic_write_text, load_project_config


@dataclass(frozen=True, slots=True)
class TrainPlan:
    preset: str
    image_count: int
    batch_size: int
    grad_accum: int
    steps_per_epoch: int
    max_train_epochs: int
    total_steps: int
    lr_warmup_steps: int
    save_every_n_epochs: int
    train_config_path: Path
    dataset_config_path: Path


def _format_toml_value(value: object) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        return repr(value)
    if isinstance(value, str):
        escaped = value.replace("\\", "\\\\").replace('"', '\\"')
        return f'"{escaped}"'
    if isinstance(value, list):
        return "[" + ", ".join(_format_toml_value(item) for item in cast(list[object], value)) + "]"
    raise TypeError(f"Unsupported TOML value: {value!r}")


def _dump_toml(sections: dict[str, dict[str, object]]) -> str:
    lines: list[str] = []
    for section, mapping in sections.items():
        lines.append(f"[{section}]")
        for key, value in mapping.items():
            lines.append(f"{key} = {_format_toml_value(value)}")
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def _count_prepared_images(dataset_subset_dir: Path) -> int:
    if not dataset_subset_dir.is_dir():
        return 0
    return sum(
        1 for child in dataset_subset_dir.iterdir() if child.is_file() and child.suffix.lower() in IMAGE_SUFFIXES
    )


def build_train_plan(
    project_dir: Path,
    *,
    preset: str | None = None,
    target_steps: int | None = None,
    max_train_steps_override: int | None = None,
    base_model_path: str | None = None,
    runtime_subset_dir: str | None = None,
    runtime_output_dir: str | None = None,
    runtime_logging_dir: str | None = None,
    out_config_dir: Path | None = None,
    image_count_override: int | None = None,
    configs_dir: Path = CONFIGS_DIR,
) -> TrainPlan:
    paths = ProjectPaths(project_dir.resolve())
    cfg = load_project_config(project_dir)
    selected_preset = (preset or cfg.preset).strip().lower()
    if selected_preset not in {"locon", "lora"}:
        raise ValueError(f"Unsupported preset '{selected_preset}', expected 'locon' or 'lora'.")

    template_name = "sdxl_locon_wai170.toml" if selected_preset == "locon" else "sdxl_lora_wai170.toml"
    template_path = configs_dir / template_name
    base_sections = tomllib.loads(template_path.read_text(encoding="utf-8"))

    image_count = (
        image_count_override if image_count_override is not None else _count_prepared_images(paths.dataset_subset_dir)
    )
    if image_count <= 0:
        raise RuntimeError(f"No prepared dataset images found in {paths.dataset_subset_dir}. Run `prepare` first.")

    effective_batch = max(1, cfg.effective_batch)
    batch_size = 2 if (image_count >= 2 and effective_batch >= 2) else 1
    grad_accum = max(1, round(effective_batch / batch_size))
    actual_effective = batch_size * grad_accum
    steps_per_epoch = max(1, math.ceil(image_count / actual_effective))
    desired_steps = target_steps if target_steps is not None else cfg.target_steps
    max_train_epochs = max(10, min(120, math.ceil(desired_steps / steps_per_epoch)))
    total_steps = steps_per_epoch * max_train_epochs
    lr_warmup_steps = max(10, round(total_steps * 0.05))
    save_every_n_epochs = max(1, min(6, round(max_train_epochs / 9)))

    target_dir = out_config_dir.resolve() if out_config_dir is not None else paths.output_dir
    train_config_path = target_dir / "train_config.toml"
    dataset_config_path = target_dir / "dataset.toml"

    subset_dir_str = runtime_subset_dir or paths.dataset_subset_dir.as_posix()
    output_dir_str = runtime_output_dir or paths.checkpoints_dir.as_posix()
    logging_dir_str = runtime_logging_dir or paths.logs_dir.as_posix()
    model_str = base_model_path or f"/content/models_nvme/checkpoints/{cfg.base_model}"

    ds_args = dict(base_sections.get("dataset_arguments", {}))
    keep_tokens = 1 if cfg.trigger_word.strip() else 0
    dataset_toml = (
        "[general]\n"
        f"shuffle_caption = {_format_toml_value(bool(ds_args.get('shuffle_caption', True)))}\n"
        'caption_extension = ".txt"\n'
        f"caption_tag_dropout_rate = {float(ds_args.get('caption_tag_dropout_rate', 0.1))}\n"
        f"caption_dropout_rate = {float(ds_args.get('caption_dropout_rate', 0.05))}\n"
        f"keep_tokens = {keep_tokens}\n"
        f"enable_bucket = {_format_toml_value(bool(ds_args.get('enable_bucket', True)))}\n"
        f"min_bucket_reso = {int(ds_args.get('min_bucket_reso', 512))}\n"
        f"max_bucket_reso = {int(ds_args.get('max_bucket_reso', 1536))}\n"
        f"bucket_reso_steps = {int(ds_args.get('bucket_reso_steps', 64))}\n"
        f"bucket_no_upscale = {_format_toml_value(bool(ds_args.get('bucket_no_upscale', True)))}\n"
        "resolution = [1024, 1024]\n\n"
        "[[datasets]]\n"
        f"batch_size = {batch_size}\n\n"
        "  [[datasets.subsets]]\n"
        f"  image_dir = {_format_toml_value(subset_dir_str)}\n"
        "  num_repeats = 1\n"
    )
    atomic_write_text(dataset_config_path, dataset_toml)

    is_vpred = cfg.prediction_type == "v_prediction"
    model_sec = dict(base_sections.get("model_arguments", {}))
    model_sec["pretrained_model_name_or_path"] = model_str
    model_sec["v_parameterization"] = is_vpred
    model_sec["zero_terminal_snr"] = is_vpred

    dataset_sec: dict[str, object] = {
        "dataset_config": dataset_config_path.as_posix(),
        "cache_latents": bool(ds_args.get("cache_latents", True)),
        "cache_latents_to_disk": bool(ds_args.get("cache_latents_to_disk", True)),
        "cache_text_encoder_outputs": bool(ds_args.get("cache_text_encoder_outputs", False)),
    }

    net_sec = dict(base_sections.get("network_arguments", {}))
    opt_sec = dict(base_sections.get("optimizer_arguments", {}))
    opt_sec["lr_warmup_steps"] = 1 if max_train_steps_override else lr_warmup_steps

    train_sec = dict(base_sections.get("training_arguments", {}))
    train_sec["gradient_accumulation_steps"] = grad_accum
    if max_train_steps_override is not None and max_train_steps_override > 0:
        total_steps = max_train_steps_override
        train_sec["max_train_steps"] = max_train_steps_override
    else:
        train_sec["max_train_epochs"] = max_train_epochs

    save_sec = dict(base_sections.get("saving_arguments", {}))
    save_sec["output_dir"] = output_dir_str
    save_sec["output_name"] = f"{cfg.name}_{selected_preset}"
    save_sec["save_every_n_epochs"] = save_every_n_epochs
    save_sec["logging_dir"] = logging_dir_str
    save_sec["log_prefix"] = f"{cfg.name}_{selected_preset}"

    atomic_write_text(
        train_config_path,
        _dump_toml(
            {
                "model_arguments": model_sec,
                "dataset_arguments": dataset_sec,
                "network_arguments": net_sec,
                "optimizer_arguments": opt_sec,
                "training_arguments": train_sec,
                "saving_arguments": save_sec,
            }
        ),
    )

    return TrainPlan(
        preset=selected_preset,
        image_count=image_count,
        batch_size=batch_size,
        grad_accum=grad_accum,
        steps_per_epoch=steps_per_epoch,
        max_train_epochs=max_train_epochs,
        total_steps=total_steps,
        lr_warmup_steps=lr_warmup_steps,
        save_every_n_epochs=save_every_n_epochs,
        train_config_path=train_config_path,
        dataset_config_path=dataset_config_path,
    )
