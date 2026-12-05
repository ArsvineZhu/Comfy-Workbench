"""Zero-vision dataset Markdown audit renderer and disk entrypoints."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any, cast

from .audit_data import (
    ImageAudit,
    assign_sdxl_bucket,
    build_audit_data,
    cleaned_general_tags,
    cluster_duplicates,
    compute_dhash,
    hamming_distance,
    inspect_images,
)
from .project import (
    CONFIGS_DIR,
    ProjectConfig,
    ProjectPaths,
    atomic_write_text,
    discover_raw_images,
    load_exclude_set,
    load_project_config,
    load_raw_tags_cache,
)

__all__ = [
    "ImageAudit",
    "assign_sdxl_bucket",
    "cleaned_general_tags",
    "cluster_duplicates",
    "compute_dhash",
    "hamming_distance",
    "inspect_images",
    "render_audit_markdown",
    "run_audit",
    "write_audit_bundle",
    "write_audit_report",
]


def render_audit_markdown(data: Mapping[str, Any]) -> str:
    """Render structured `build_audit_data` output to a human-readable Markdown report."""
    summary = cast(dict[str, Any], data["summary"])
    lines: list[str] = [
        f"# LoRA 数据集无视觉审计报告 — {data['projectName']}",
        "",
        "## 1. 总览摘要",
        "",
        "| 指标 | 数量 | 说明 |",
        "| --- | --- | --- |",
        f"| 原始图片总数 | {summary['totalRaw']} | 扫描自 `01_raw/` |",
        f"| `exclude.txt` 排除数 | {summary['excludedCount']} | 已按路径或文件名排除 |",
        f"| 损坏/不可解码 | {summary['corruptCount']} | 无法通过 Pillow 校验 |",
        f"| 当前有效样本数 | {summary['activeCount']} | 建议目标 100\u2013150 张 |",
        f"| 黄金分辨率 (短边>=768) | {summary['goldResCount']} | 原生质量 |",
        f"| 中等分辨率 (512\u2013767) | {summary['mediumResCount']} | 保持 `bucket_no_upscale=true` |",
        f"| 低分辨率警告 (<{summary['minShortSideWarn']}) | {summary['lowResCount']} | 建议剔除或确认后再用 |",
        f"| 超大图需缩至<={summary['maxLongSide']} | {summary['downscaleCount']} | Prepare 阶段自动 Lanczos 缩放 |",
        f"| 疑似重复/差分簇 | {summary['duplicateClusterCount']} | dHash 汉明距离 <= {summary['dhashMaxDistance']} |",
        f"| 尚未打标样本数 | {summary['untaggedCount']} | 运行 `tag` 后补全字符/光影/画风分析 |",
        "",
    ]

    corrupt = cast(list[dict[str, Any]], data["corruptFiles"])
    if corrupt:
        lines.extend(["## 2. 损坏文件", *(f"- `{rec['relPath']}`: {rec['error']}" for rec in corrupt), ""])

    low_res = cast(list[dict[str, Any]], data["lowResFiles"])
    if low_res:
        lines.extend(
            [
                f"## 3. 低分辨率警告 (短边 < {summary['minShortSideWarn']})",
                "",
                *(f"- `{rec['relPath']}` ({rec['width']}x{rec['height']})" for rec in low_res),
                "",
            ]
        )

    lines.extend(["## 4. SDXL 分桶分布", "", "| 桶尺寸 | 图片数 | 占比 |", "| --- | --- | --- |"])
    for b in cast(list[dict[str, Any]], data["buckets"]):
        lines.append(f"| {b['label']} | {b['count']} | {b['percent']:.1f}% |")
    lines.append("")

    lines.extend(
        [
            f"## 5. 目录角色配额分布 (警告阈值 > {summary['charQuotaWarnPct']:.0f}%)",
            "",
            "| 子目录名 | 数量 | 占比 | 状态 |",
            "| --- | --- | --- | --- |",
        ]
    )
    for f in cast(list[dict[str, Any]], data["folders"]):
        warn = "WARN 超配额" if f["warn"] else "OK"
        lines.append(f"| `{f['folder']}` | {f['count']} | {f['percent']:.1f}% | {warn} |")
    lines.append("")

    clusters = cast(list[dict[str, Any]], data["duplicateClusters"])
    if clusters:
        lines.extend(
            ["## 6. 疑似重复与差分图簇", "", "将不需要保留的差分路径粘贴到 `03_reports/exclude.txt` 即可自动排除。", ""]
        )
        for cluster in clusters:
            members = cast(list[dict[str, Any]], cluster["members"])
            lines.append(f"### 簇 {cluster['index']} ({len(members)} 张)")
            for m in members:
                lines.append(f"- `{m['relPath']}` ({m['width']}x{m['height']}, min_dhash_dist={m['minDistance']})")
            lines.append("")

    tagged_count = int(summary["taggedCount"])
    if tagged_count:
        lines.extend(
            [
                f"## 7. PixAI 角色分布统计 (已打标 {tagged_count} 张)",
                "",
                "| 预测角色 | 出现图数 | 占比 | 状态 |",
                "| --- | --- | --- | --- |",
            ]
        )
        characters = cast(list[dict[str, Any]], data["characters"])
        for c in characters:
            warn = "WARN 超配额" if c["warn"] else "OK"
            lines.append(f"| `{c['name']}` | {c['count']} | {c['percent']:.1f}% | {warn} |")
        if not characters:
            lines.append("| (无 >=0.40 角色标签) | 0 | 0.0% | OK |")
        lines.append("")

        lines.extend(["## 8. PixAI 画风头统计 (仅作参考\uff0c训练时已丢弃)", ""])
        for s in cast(list[dict[str, Any]], data["styles"]):
            lines.append(f"- `{s['name']}`: {s['count']} 张 ({s['percent']:.1f}%)")
        lines.append("")

        covered = int(summary["lightingCoveredCount"])
        missing_light_count = max(0, tagged_count - covered)
        lines.extend([f"## 9. 光影与场景词覆盖统计 ({covered}/{tagged_count} 张含光影词)", ""])
        for lt in cast(list[dict[str, Any]], data["lighting"]):
            lines.append(f"- `{lt['name']}`: {lt['count']} 张 ({lt['percent']:.1f}%)")
        no_lighting = cast(list[str], data["noLightingFiles"])
        if missing_light_count:
            lines.append("")
            lines.append(f"无光影/环境词图片共 {missing_light_count} 张\uff08若含强逆光或夜景请抽查补充\uff09\uff1a")
            lines.extend(f"- `{rel_p}`" for rel_p in no_lighting)
        lines.append("")

        outliers = cast(list[dict[str, Any]], data["tagOutliers"])
        if outliers:
            lines.extend(["## 10. 清洗后标签数异常 (<12 或 >60)", ""])
            lines.extend(f"- `{o['relPath']}`: {o['count']} 个标签" for o in outliers)
            lines.append("")

        tag_stats = cast(list[dict[str, Any]], data.get("tagStats") or [])
        if tag_stats:
            unique_cnt = int(summary.get("uniqueTagCount", len(tag_stats)))
            avg_cnt = float(summary.get("avgTagsPerImage", 0.0))
            lines.extend([f"## 11. 高频词条统计 (共 {unique_cnt} 词\uff0c均 {avg_cnt:.1f} 词/图)", ""])
            lines.extend(f"- `{ts['name']}`: {ts['count']} 张 ({ts['percent']:.1f}%)" for ts in tag_stats[:30])
            lines.append("")

    return "\n".join(lines).rstrip() + "\n"


def write_audit_bundle(
    project_dir: Path,
    audits: Sequence[ImageAudit],
    raw_tags: Mapping[str, Mapping[str, object]],
    cfg: ProjectConfig,
    *,
    configs_dir: Path = CONFIGS_DIR,
    caption_overrides: Mapping[str, str] | None = None,
) -> tuple[Path, dict[str, Any]]:
    paths = ProjectPaths(project_dir.resolve())
    data = build_audit_data(audits, raw_tags, cfg, configs_dir=configs_dir, caption_overrides=caption_overrides)
    atomic_write_text(paths.audit_report_file, render_audit_markdown(data))
    return paths.audit_report_file, data


def write_audit_report(
    project_dir: Path,
    audits: Sequence[ImageAudit],
    raw_tags: Mapping[str, Mapping[str, object]],
    cfg: ProjectConfig,
    *,
    configs_dir: Path = CONFIGS_DIR,
    caption_overrides: Mapping[str, str] | None = None,
) -> Path:
    report_path, _data = write_audit_bundle(
        project_dir, audits, raw_tags, cfg, configs_dir=configs_dir, caption_overrides=caption_overrides
    )
    return report_path


def run_audit(project_dir: Path, *, configs_dir: Path = CONFIGS_DIR) -> tuple[list[ImageAudit], Path]:
    cfg = load_project_config(project_dir)
    audits = inspect_images(discover_raw_images(project_dir), load_exclude_set(project_dir))
    raw_tags = load_raw_tags_cache(project_dir)
    report_path = write_audit_report(project_dir, audits, raw_tags, cfg, configs_dir=configs_dir)
    return audits, report_path
