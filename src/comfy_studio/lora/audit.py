"""Zero-vision image integrity, SDXL bucket geometry, perceptual dHash dedupe, and audit reports."""

from __future__ import annotations

from collections import Counter
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import cast

from PIL import Image, ImageOps

from .project import (
    CONFIGS_DIR,
    ProjectConfig,
    ProjectPaths,
    RawImage,
    atomic_write_text,
    build_blacklist,
    discover_raw_images,
    is_excluded,
    load_exclude_set,
    load_project_config,
    load_raw_tags_cache,
    load_word_list,
    normalize_tag,
)


@dataclass(frozen=True, slots=True)
class ImageAudit:
    raw: RawImage
    excluded: bool
    corrupt: bool
    error: str
    width: int
    height: int
    mode: str
    short_side: int
    long_side: int
    bucket: tuple[int, int]
    dhash: int


def compute_dhash(image: Image.Image) -> int:
    gray = image.convert("L").resize((9, 8), Image.Resampling.LANCZOS)
    pixels = gray.tobytes()
    bits = 0
    bit_index = 0
    for y in range(8):
        offset = y * 9
        for x in range(8):
            if pixels[offset + x] > pixels[offset + x + 1]:
                bits |= 1 << bit_index
            bit_index += 1
    return bits


def hamming_distance(a: int, b: int) -> int:
    return (a ^ b).bit_count()


def assign_sdxl_bucket(
    width: int,
    height: int,
    *,
    target_area: int = 1024 * 1024,
    min_reso: int = 512,
    max_reso: int = 1536,
    step: int = 64,
    no_upscale: bool = True,
) -> tuple[int, int]:
    if width <= 0 or height <= 0:
        return (1024, 1024)
    target_ar = width / height
    max_w = min(max_reso, max(min_reso, (width // step) * step)) if no_upscale else max_reso
    max_h = min(max_reso, max(min_reso, (height // step) * step)) if no_upscale else max_reso
    area_cap = min(target_area, width * height) if no_upscale else target_area

    best: tuple[int, int] = (min_reso, min_reso)
    best_score: tuple[float, int] = (float("inf"), 1)
    for bw in range(min_reso, max_w + 1, step):
        for bh in range(min_reso, max_h + 1, step):
            area = bw * bh
            if area > area_cap:
                continue
            ar_err = abs((bw / bh) - target_ar)
            score = (round(ar_err, 6), -area)
            if score < best_score:
                best_score = score
                best = (bw, bh)
    return best


def inspect_images(raw_images: Sequence[RawImage], exclude_set: set[str]) -> list[ImageAudit]:
    audits: list[ImageAudit] = []
    for item in raw_images:
        excluded = is_excluded(item.rel_path, exclude_set)
        try:
            with Image.open(item.path) as opened:
                img = ImageOps.exif_transpose(opened)
                img.load()
                width, height = img.size
                mode = img.mode
                dhash = 0 if excluded else compute_dhash(img)
            short_side, long_side = min(width, height), max(width, height)
            bucket = assign_sdxl_bucket(width, height)
            audits.append(
                ImageAudit(
                    raw=item,
                    excluded=excluded,
                    corrupt=False,
                    error="",
                    width=width,
                    height=height,
                    mode=mode,
                    short_side=short_side,
                    long_side=long_side,
                    bucket=bucket,
                    dhash=dhash,
                )
            )
        except (OSError, ValueError) as exc:
            audits.append(
                ImageAudit(
                    raw=item,
                    excluded=excluded,
                    corrupt=True,
                    error=str(exc) or exc.__class__.__name__,
                    width=0,
                    height=0,
                    mode="",
                    short_side=0,
                    long_side=0,
                    bucket=(0, 0),
                    dhash=0,
                )
            )
    return audits


def cluster_duplicates(records: Sequence[ImageAudit], max_distance: int) -> list[list[tuple[ImageAudit, int]]]:
    eligible = [rec for rec in records if not rec.excluded and not rec.corrupt]
    n = len(eligible)
    if n < 2:
        return []
    parent = list(range(n))

    def find(x: int) -> int:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    min_dist: dict[int, int] = {}
    for i in range(n):
        hi = eligible[i].dhash
        for j in range(i + 1, n):
            dist = hamming_distance(hi, eligible[j].dhash)
            if dist <= max_distance:
                ri, rj = find(i), find(j)
                if ri != rj:
                    parent[rj] = ri
                min_dist[i] = min(min_dist.get(i, dist), dist)
                min_dist[j] = min(min_dist.get(j, dist), dist)

    groups: dict[int, list[tuple[ImageAudit, int]]] = {}
    for idx, rec in enumerate(eligible):
        if idx in min_dist:
            groups.setdefault(find(idx), []).append((rec, min_dist[idx]))
    clusters = [members for members in groups.values() if len(members) >= 2]
    clusters.sort(key=lambda members: (-len(members), members[0][0].raw.rel_path))
    return clusters


def cleaned_general_tags(
    categories: Mapping[str, object],
    cfg: ProjectConfig,
    blacklist: set[str],
) -> list[str]:
    general = categories.get("general")
    if not isinstance(general, dict):
        return []
    scored = [
        (normalize_tag(str(tag)), float(score))
        for tag, score in cast(dict[str, object], general).items()
        if isinstance(score, int | float) and float(score) >= cfg.general_threshold
    ]
    scored.sort(key=lambda pair: (-pair[1], pair[0]))

    seen: set[str] = set()
    cleaned: list[str] = []
    if cfg.trigger_word.strip():
        tw = normalize_tag(cfg.trigger_word)
        seen.add(tw)
        cleaned.append(tw)

    for tag, _score in scored:
        if not tag or tag in blacklist or tag in seen:
            continue
        seen.add(tag)
        cleaned.append(tag)
    return cleaned


def _format_pct(part: int, total: int) -> str:
    return f"{(part / total * 100.0):.1f}%" if total else "0.0%"


def write_audit_report(
    project_dir: Path,
    audits: Sequence[ImageAudit],
    raw_tags: Mapping[str, Mapping[str, object]],
    cfg: ProjectConfig,
    *,
    configs_dir: Path = CONFIGS_DIR,
) -> Path:
    paths = ProjectPaths(project_dir.resolve())
    blacklist = build_blacklist(cfg, configs_dir)
    lighting_vocab = load_word_list(configs_dir / "lighting_tags.txt")

    active = [a for a in audits if not a.excluded and not a.corrupt]
    excluded = [a for a in audits if a.excluded]
    corrupt = [a for a in audits if not a.excluded and a.corrupt]
    low_res = [a for a in active if a.short_side < cfg.min_short_side_warn]
    med_res = [a for a in active if cfg.min_short_side_warn <= a.short_side < 768]
    gold_res = [a for a in active if a.short_side >= 768]
    downscale_candidates = [a for a in active if a.long_side > cfg.max_long_side]
    clusters = cluster_duplicates(audits, cfg.dhash_max_distance)

    untagged = [a for a in active if a.raw.sha256 not in raw_tags]
    tagged = [a for a in active if a.raw.sha256 in raw_tags]

    lines: list[str] = [
        f"# LoRA 数据集无视觉审计报告 — {cfg.name}",
        "",
        "## 1. 总览摘要",
        "",
        "| 指标 | 数量 | 说明 |",
        "| --- | --- | --- |",
        f"| 原始图片总数 | {len(audits)} | 扫描自 `01_raw/` |",
        f"| `exclude.txt` 排除数 | {len(excluded)} | 已按路径或文件名排除 |",
        f"| 损坏/不可解码 | {len(corrupt)} | 无法通过 Pillow 校验 |",
        f"| 当前有效样本数 | {len(active)} | 建议目标 100\u2013150 张 |",
        f"| 黄金分辨率 (短边>=768) | {len(gold_res)} | 原生质量 |",
        f"| 中等分辨率 (512\u2013767) | {len(med_res)} | 保持 `bucket_no_upscale=true` |",
        f"| 低分辨率警告 (<{cfg.min_short_side_warn}) | {len(low_res)} | 建议剔除或确认后再用 |",
        f"| 超大图需缩至<={cfg.max_long_side} | {len(downscale_candidates)} | Prepare 阶段自动 Lanczos 缩放 |",
        f"| 疑似重复/差分簇 | {len(clusters)} | dHash 汉明距离 <= {cfg.dhash_max_distance} |",
        f"| 尚未打标样本数 | {len(untagged)} | 运行 `tag` 后补全字符/光影/画风分析 |",
        "",
    ]

    if corrupt:
        lines.extend(["## 2. 损坏文件", ""])
        for rec in corrupt:
            lines.append(f"- `{rec.raw.rel_path}`: {rec.error}")
        lines.append("")

    if low_res:
        lines.extend([f"## 3. 低分辨率警告 (短边 < {cfg.min_short_side_warn})", ""])
        for rec in low_res:
            lines.append(f"- `{rec.raw.rel_path}` ({rec.width}x{rec.height})")
        lines.append("")

    bucket_counts = Counter(rec.bucket for rec in active)
    lines.extend(["## 4. SDXL 分桶分布", "", "| 桶尺寸 | 图片数 | 占比 |", "| --- | --- | --- |"])
    for (bw, bh), cnt in sorted(bucket_counts.items(), key=lambda kv: (-kv[1], kv[0])):
        lines.append(f"| {bw}x{bh} | {cnt} | {_format_pct(cnt, len(active))} |")
    lines.append("")

    folder_counts = Counter(rec.raw.group_folder for rec in active)
    lines.extend(
        [
            f"## 5. 目录角色配额分布 (警告阈值 > {cfg.char_quota_warn_pct:.0f}%)",
            "",
            "| 子目录名 | 数量 | 占比 | 状态 |",
            "| --- | --- | --- | --- |",
        ]
    )
    for folder, cnt in sorted(folder_counts.items(), key=lambda kv: (-kv[1], kv[0])):
        pct = (cnt / len(active) * 100.0) if active else 0.0
        warn = "WARN 超配额" if folder != "_root" and pct > cfg.char_quota_warn_pct else "OK"
        lines.append(f"| `{folder}` | {cnt} | {pct:.1f}% | {warn} |")
    lines.append("")

    if clusters:
        lines.extend(
            ["## 6. 疑似重复与差分图簇", "", "将不需要保留的差分路径粘贴到 `03_reports/exclude.txt` 即可自动排除。", ""]
        )
        for idx, members in enumerate(clusters, start=1):
            lines.append(f"### 簇 {idx} ({len(members)} 张)")
            for rec, dist in members:
                lines.append(f"- `{rec.raw.rel_path}` ({rec.width}x{rec.height}, min_dhash_dist={dist})")
            lines.append("")

    if tagged:
        char_counts: Counter[str] = Counter()
        style_counts: Counter[str] = Counter()
        lighting_counts: Counter[str] = Counter()
        no_lighting: list[str] = []
        tag_outliers: list[tuple[str, int]] = []

        for rec in tagged:
            entry = raw_tags[rec.raw.sha256]
            cats = entry.get("categories")
            if not isinstance(cats, dict):
                continue
            categories = cast(dict[str, object], cats)
            chars = categories.get("character")
            if isinstance(chars, dict):
                for cname, score in cast(dict[str, object], chars).items():
                    if isinstance(score, int | float) and float(score) >= 0.40:
                        char_counts[normalize_tag(str(cname))] += 1
            styles = categories.get("style")
            if isinstance(styles, dict):
                for sname, score in cast(dict[str, object], styles).items():
                    if isinstance(score, int | float) and float(score) >= 0.25:
                        style_counts[normalize_tag(str(sname))] += 1

            cleaned = cleaned_general_tags(categories, cfg, blacklist)
            if len(cleaned) < 12 or len(cleaned) > 60:
                tag_outliers.append((rec.raw.rel_path, len(cleaned)))
            matched_lights = [t for t in cleaned if t in lighting_vocab]
            if matched_lights:
                for lt in matched_lights:
                    lighting_counts[lt] += 1
            else:
                no_lighting.append(rec.raw.rel_path)

        lines.extend(
            [
                f"## 7. PixAI 角色分布统计 (已打标 {len(tagged)} 张)",
                "",
                "| 预测角色 | 出现图数 | 占比 | 状态 |",
                "| --- | --- | --- | --- |",
            ]
        )
        for cname, cnt in char_counts.most_common(25):
            pct = (cnt / len(tagged) * 100.0) if tagged else 0.0
            warn = "WARN 超配额" if pct > cfg.char_quota_warn_pct else "OK"
            lines.append(f"| `{cname}` | {cnt} | {pct:.1f}% | {warn} |")
        if not char_counts:
            lines.append("| (无 >=0.40 角色标签) | 0 | 0.0% | OK |")
        lines.append("")

        lines.extend(["## 8. PixAI 画风头统计 (仅作参考\uff0c训练时已丢弃)", ""])
        for sname, cnt in style_counts.most_common(15):
            lines.append(f"- `{sname}`: {cnt} 张 ({_format_pct(cnt, len(tagged))})")
        lines.append("")

        lines.extend([f"## 9. 光影与场景词覆盖统计 ({len(tagged) - len(no_lighting)}/{len(tagged)} 张含光影词)", ""])
        for lt, cnt in lighting_counts.most_common(20):
            lines.append(f"- `{lt}`: {cnt} 张 ({_format_pct(cnt, len(tagged))})")
        if no_lighting:
            lines.append("")
            lines.append(f"无光影/环境词图片共 {len(no_lighting)} 张\uff08若含强逆光或夜景请抽查补充\uff09\uff1a")
            for rel_p in no_lighting[:30]:
                lines.append(f"- `{rel_p}`")
        lines.append("")

        if tag_outliers:
            lines.extend(["## 10. 清洗后标签数异常 (<12 或 >60)", ""])
            for rel_p, cnt in tag_outliers[:30]:
                lines.append(f"- `{rel_p}`: {cnt} 个标签")
            lines.append("")

    atomic_write_text(paths.audit_report_file, "\n".join(lines).rstrip() + "\n")
    return paths.audit_report_file


def run_audit(project_dir: Path, *, configs_dir: Path = CONFIGS_DIR) -> tuple[list[ImageAudit], Path]:
    cfg = load_project_config(project_dir)
    raw_images = discover_raw_images(project_dir)
    exclude_set = load_exclude_set(project_dir)
    audits = inspect_images(raw_images, exclude_set)
    raw_tags = load_raw_tags_cache(project_dir)
    report_path = write_audit_report(project_dir, audits, raw_tags, cfg, configs_dir=configs_dir)
    return audits, report_path
