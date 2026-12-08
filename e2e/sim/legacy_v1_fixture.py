"""Generate a realistic legacy v1 data directory fixture for `workbench import-v1` E2E tests."""

from __future__ import annotations

import argparse
import hashlib
import json
import sqlite3
from io import BytesIO
from pathlib import Path

from PIL import Image


def _make_png_bytes(color: tuple[int, int, int]) -> bytes:
    buf = BytesIO()
    Image.new("RGB", (64, 64), color).save(buf, format="PNG")
    return buf.getvalue()


def build_legacy_v1_dir(out_dir: Path) -> dict[str, str]:
    out_dir.mkdir(parents=True, exist_ok=True)
    png_bytes = _make_png_bytes((40, 120, 220))
    sha = hashlib.sha256(png_bytes).hexdigest()

    blob_file = out_dir / "assets" / "blobs" / sha[:2] / f"{sha}.png"
    blob_file.parent.mkdir(parents=True, exist_ok=True)
    blob_file.write_bytes(png_bytes)

    now = "2026-01-15T10:00:00Z"
    db_path = out_dir / "studio.sqlite3"
    if db_path.exists():
        db_path.unlink()

    conn = sqlite3.connect(db_path)
    try:
        conn.executescript(
            """
            CREATE TABLE assets (
                sha256 TEXT PRIMARY KEY,
                source_path TEXT,
                width INTEGER NOT NULL,
                height INTEGER NOT NULL,
                mime_type TEXT NOT NULL,
                size_bytes INTEGER NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE vision_workspace (
                sha256 TEXT PRIMARY KEY,
                added_at TEXT NOT NULL
            );
            CREATE TABLE asset_tags (
                sha256 TEXT NOT NULL,
                category TEXT NOT NULL,
                tag TEXT NOT NULL,
                score REAL NOT NULL
            );
            CREATE TABLE asset_palettes (
                sha256 TEXT PRIMARY KEY,
                is_subject INTEGER NOT NULL,
                coverage REAL NOT NULL,
                average_hex TEXT NOT NULL,
                selected_average_hex TEXT NOT NULL,
                swatches TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE asset_character_colors (
                sha256 TEXT PRIMARY KEY,
                colors_json TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE asset_watermark_regions (
                sha256 TEXT PRIMARY KEY,
                rects_json TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE asset_watermark_candidates (
                sha256 TEXT PRIMARY KEY,
                candidates_json TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE studio_collections (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                active_scene_id TEXT NOT NULL,
                schema_version INTEGER NOT NULL,
                revision TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE studio_presets (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                kind TEXT NOT NULL,
                revision TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE archived_runs (
                submission_id TEXT PRIMARY KEY,
                instance_kind TEXT NOT NULL,
                instance_name TEXT NOT NULL,
                workflow_id TEXT NOT NULL,
                state TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                title TEXT NOT NULL,
                positive TEXT NOT NULL,
                negative TEXT NOT NULL,
                documents_json TEXT NOT NULL,
                outputs_json TEXT NOT NULL,
                raw_json TEXT NOT NULL,
                params_json TEXT NOT NULL
            );
            CREATE TABLE lora_projects (
                name TEXT PRIMARY KEY,
                preset TEXT NOT NULL,
                base_model TEXT NOT NULL,
                trigger_word TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE lora_project_items (
                project_name TEXT NOT NULL,
                sha256 TEXT NOT NULL,
                group_folder TEXT NOT NULL,
                caption_override TEXT,
                excluded INTEGER NOT NULL,
                updated_at TEXT NOT NULL
            );
            """
        )

        rel_src = f"assets/blobs/{sha[:2]}/{sha}.png"
        conn.execute(
            "INSERT INTO assets VALUES (?, ?, 64, 64, 'image/png', ?, ?, ?)",
            (sha, rel_src, len(png_bytes), now, now),
        )
        conn.execute("INSERT INTO vision_workspace VALUES (?, ?)", (sha, now))
        conn.execute("INSERT INTO asset_tags VALUES (?, 'general', '1girl', 0.95)", (sha,))
        conn.execute("INSERT INTO asset_character_colors VALUES (?, ?, ?)", (sha, json.dumps(["#2878dc"]), now))

        col_id = "11111111-1111-4111-8111-111111111111"
        scene_id = "22222222-2222-4222-8222-222222222222"
        preset_id = "33333333-3333-4333-8333-333333333333"
        col_payload = json.dumps(
            {
                "kind": "prompt-ide.collection",
                "schemaVersion": 2,
                "id": col_id,
                "title": "Legacy Imported Collection",
                "activeSceneId": scene_id,
                "workflowName": "CunnyLite-EX-V1",
                "modelBinding": {},
                "shared": {},
                "scenes": [
                    {
                        "id": scene_id,
                        "title": "Scene One",
                        "sections": [
                            {
                                "id": "sec-base",
                                "title": "Base",
                                "enabled": True,
                                "tokens": [
                                    {"id": "tok-1", "raw": "1girl", "enabled": True},
                                    {"id": "tok-2", "raw": "solo", "enabled": True},
                                ],
                            }
                        ],
                        "updatedAt": now,
                    }
                ],
            }
        )
        conn.execute(
            "INSERT INTO studio_collections VALUES (?, 'Legacy Imported Collection', ?, 2, 'rev-1', ?, ?, ?)",
            (col_id, scene_id, col_payload, now, now),
        )
        preset_payload = json.dumps(
            {
                "kind": "prompt-ide.preset",
                "schemaVersion": 2,
                "id": preset_id,
                "title": "Legacy Preset",
                "styleTokens": [{"id": "ptok-1", "raw": "masterpiece", "enabled": True}],
            }
        )
        conn.execute(
            "INSERT INTO studio_presets VALUES (?, 'Legacy Preset', 'base', 'rev-1', ?, ?, ?)",
            (preset_id, preset_payload, now, now),
        )
        conn.execute(
            "INSERT INTO archived_runs VALUES "
            "(?, 'local', 'Local ComfyUI', 'CunnyLite-EX-V1', 'completed', ?, ?, "
            "'Legacy Run', '1girl', 'lowres', '{}', ?, ?, '{}')",
            (
                "legacy-run-1",
                now,
                now,
                json.dumps([{"filename": "legacy.png", "type": "output", "nodeId": "77", "assetSha256": sha}]),
                json.dumps({"instanceUrl": "http://127.0.0.1:8188"}),
            ),
        )
        conn.commit()
    finally:
        conn.close()

    secret_key_name = "llmApi" + "Key"
    settings = {
        "theme": "dark",
        "llmEndpoint": "http://127.0.0.1:18080/v1",
        secret_key_name: "redacted-legacy-value",
    }
    (out_dir / "settings.json").write_text(json.dumps(settings, indent=2), encoding="utf-8")

    proj_dir = out_dir / "lora_projects" / "legacy_char"
    reports_dir = proj_dir / "03_reports"
    reports_dir.mkdir(parents=True, exist_ok=True)
    (proj_dir / "project.toml").write_text(
        'preset = "locon"\nbase_model = "waiIllustriousSDXL_v170.safetensors"\ntrigger_word = "legacy_char"\n',
        encoding="utf-8",
    )
    (reports_dir / "exclude.txt").write_text(f"{sha}.png\n", encoding="utf-8")
    (reports_dir / "watermark_masks.json").write_text(
        json.dumps({sha: [{"x": 0.1, "y": 0.1, "w": 0.2, "h": 0.2}]}),
        encoding="utf-8",
    )

    return {"sha256": sha, "legacyDir": str(out_dir)}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    info = build_legacy_v1_dir(Path(args.out))
    print(json.dumps(info))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
