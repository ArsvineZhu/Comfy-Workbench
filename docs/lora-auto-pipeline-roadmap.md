# Comfy Workbench Hub — LoRA Phase 2 Auto-Curation & Tagging Roadmap

This document captures deferred Phase 2 automation extensions that plug into Comfy Workbench's Hub LoRA workbench contracts (`03_reports/raw_tags.json`, `03_reports/watermark_masks.json`, `03_reports/audit_data.json`) without modifying Phase 1's lightweight daily workflow (`PixAI ONNX` + `LoRA / LoCon` + manual quick-tag & batch editing).

## 1. Multi-Model Tag Fusion (Colab GPU Batch Stage)

- **Ensemble candidates**: Run `EVA02` (`wd-eva02-large-tagger-v3`), `Camie v2`, and `PixAI` taggers on GPU in `cloud_vision.py`, writing fused per-category confidences into `03_reports/raw_tags.json`.
- **Conflict resolution**: Use consensus voting + model-calibrated thresholds for anatomy, clothing, lighting, and perspective tags, keeping all outputs normalized via `normalize_tag()` so downstream caption generation requires zero schema changes.

## 2. VLM Semantic Gap-Fill

- **Target gaps**: Optional cloud VLM pass (OpenAI-compatible vision endpoint or local VLM) limited to missing framing, camera angle, background props, and occlusion cues where fixed-vocabulary Danbooru classifiers under-trigger.
- **Safety boundary**: Map VLM phrases through Prompt IDE's bilingual Danbooru lexicon and frequency prior before writing optional suggested tags into `raw_tags.json` metadata rather than overwriting user `captionOverride` entries.

## 3. Automated Corner-Watermark Bounding Boxes

- **Detection**: Run a lightweight corner-region object detector (`YOLO` watermark/signature weights) on `01_raw/` images on Colab GPU.
- **Integration**: Convert normalized corner detections into `MaskRect(x, y, w, h)` entries written via `set_image_watermark_masks()` into `03_reports/watermark_masks.json`, letting `LoraWatermarkMaskCanvas` remain the human review and override UI.

## 4. Perceptual Clustering & Pose/Shot Balancing

- **Embedding index**: Complement current `dhash` clustering in `audit.py` with DINOv2 image embeddings and HDBSCAN/agglomerative clustering in `03_reports/audit_data.json`.
- **Actionable quotas**: Surface over-represented outfits, poses, or aspect buckets directly inside `LoraAuditDashboard` with one-click exclusion suggestions.
