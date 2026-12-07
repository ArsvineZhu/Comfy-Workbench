"""Run native image analysis outside the Workbench server process."""

import json
import sys
from pathlib import Path

import cv2

from . import extract_character_colors


def main() -> int:
    cv2.setNumThreads(1)
    for line in sys.stdin:
        try:
            path: object = json.loads(line)
            if not isinstance(path, str):
                raise ValueError("Expected an image path.")
            result = {"colors": extract_character_colors(Path(path))}
        except ValueError as error:
            print(json.dumps({"error": str(error)}), flush=True)
        else:
            print(json.dumps(result), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
