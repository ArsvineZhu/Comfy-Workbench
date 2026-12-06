"""Character color extraction for the visual workspace."""

from __future__ import annotations

from pathlib import Path


def extract_character_colors(image: Path) -> list[str]:
    # Load the relatively heavy numerical libraries only when this feature is used.
    from .algorithm import extract

    colors: list[str] = []
    for candidate in extract(image):
        value = candidate.get("hex")
        if isinstance(value, str) and len(value) == 7 and value[0] == "#":
            try:
                int(value[1:], 16)
            except ValueError:
                continue
            colors.append(value.upper())
    if not colors:
        raise ValueError("No character colors could be extracted")
    return colors
