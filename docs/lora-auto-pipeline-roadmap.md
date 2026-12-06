# Comfy Workbench Hub — LoRA Phase 2 Auto-Curation & Tagging Roadmap

This document tracks LoRA dataset automation and the remaining ideas for extending tagging, review, and audit workflows.

## 1. Multi-Model Tag Fusion (Colab GPU Batch Stage)

- **Ensemble candidates**: Run `EVA02` (`wd-eva02-large-tagger-v3`), `Camie v2`, and `PixAI` taggers on GPU in `cloud_vision.py`, writing fused per-category confidences into `03_reports/raw_tags.json`.
- **Conflict resolution**: Use consensus voting + model-calibrated thresholds for anatomy, clothing, lighting, and perspective tags, keeping all outputs normalized via `normalize_tag()` so downstream caption generation requires zero schema changes.

## 2. VLM Semantic Gap-Fill

- **Target gaps**: Optional cloud VLM pass (OpenAI-compatible vision endpoint or local VLM) limited to missing framing, camera angle, background props, and occlusion cues where fixed-vocabulary Danbooru classifiers under-trigger.
- **Safety boundary**: Map VLM phrases through Prompt IDE's bilingual Danbooru lexicon and frequency prior before writing optional suggested tags into `raw_tags.json` metadata rather than overwriting user `captionOverride` entries.

## 3. Watermark Review

Watermark detection runs locally on individual images or as a LoRA project job. The detector stores suggestions by image identity; the shared region editor lets users review suggestions or draw regions manually. Confirmed regions accompany an image added from Vision to LoRA, where project-specific masks remain editable and feed `03_reports/watermark_masks.json` and masked-loss dataset preparation. The [YOLO11 ONNX model](https://huggingface.co/ayan4m1/Watermark-Detection-YOLO11-ONNX) is downloaded on first use and is licensed AGPL-3.0.

## 4. Perceptual Clustering & Pose/Shot Balancing

- **Embedding index**: Complement current `dhash` clustering in `audit.py` with DINOv2 image embeddings and HDBSCAN/agglomerative clustering in `03_reports/audit_data.json`.
- **Actionable quotas**: Surface over-represented outfits, poses, or aspect buckets directly inside `LoraAuditDashboard` with one-click exclusion suggestions.
