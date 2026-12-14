"""Character color extraction for the isolated CV worker."""

from __future__ import annotations

from pathlib import Path


def extract_character_colors(
    image: Path,
    *,
    max_colors: int,
    family_threshold: float,
    jnd: float,
) -> list[str]:
    """Extract representative non-skin character hex colors from an image path."""
    from .algorithm import extract

    if max_colors < 1 or max_colors > 12:
        raise ValueError("maxColors must be between 1 and 12.")

    colors: list[str] = []
    for candidate in extract(image, max_colors=max_colors, family_threshold=family_threshold, jnd=jnd):
        value = candidate.hex
        if len(value) == 7 and value[0] == "#":
            try:
                int(value[1:], 16)
            except ValueError:
                continue
            colors.append(value.upper())
    if not colors:
        raise ValueError("No character colors could be extracted")
    return colors
