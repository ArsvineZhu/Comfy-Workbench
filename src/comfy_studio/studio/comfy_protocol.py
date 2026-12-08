"""ComfyUI media payloads shared by the live stream and output archive."""

from __future__ import annotations

import base64
import json
import os
import struct
from collections.abc import Generator, Iterable, Mapping
from contextlib import ExitStack, contextmanager
from itertools import chain
from pathlib import Path
from uuid import uuid4

from .types import JsonObject, is_json_dict, is_object_list


@contextmanager
def multipart_image(
    field_name: str,
    filename: str,
    data: bytes | Path,
    mime: str,
    fields: Mapping[str, str],
) -> Generator[tuple[Iterable[bytes], dict[str, str]]]:
    boundary = f"----ComfyWorkbenchBoundary{uuid4().hex}"
    chunks: list[bytes] = []
    for key, val in fields.items():
        if not val:
            continue
        chunks.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{val}\r\n'.encode())
    safe_name = filename.replace('"', "_")
    chunks.append(
        (
            f'--{boundary}\r\nContent-Disposition: form-data; name="{field_name}"; filename="{safe_name}"\r\n'
            f"Content-Type: {mime}\r\n\r\n"
        ).encode()
    )
    prefix = b"".join(chunks)
    suffix = f"\r\n--{boundary}--\r\n".encode()
    with ExitStack() as stack:
        if isinstance(data, Path):
            stream = stack.enter_context(data.open("rb"))
            size = os.fstat(stream.fileno()).st_size
            parts = iter(lambda: stream.read(256 * 1024), b"")
        else:
            size = len(data)
            parts = iter((data,))
        yield (
            chain((prefix,), parts, (suffix,)),
            {
                "Content-Type": f"multipart/form-data; boundary={boundary}",
                "Content-Length": str(len(prefix) + size + len(suffix)),
            },
        )


def extract_image_outputs(history_entry: Mapping[str, object]) -> list[JsonObject]:
    raw_outputs = history_entry.get("outputs")
    if not is_json_dict(raw_outputs):
        return []
    found: list[JsonObject] = []
    for node_id, node_out in raw_outputs.items():
        if not is_json_dict(node_out):
            continue
        images = node_out.get("images")
        if not is_object_list(images):
            continue
        for img in images:
            if not is_json_dict(img):
                continue
            fname = img.get("filename")
            if not isinstance(fname, str) or not fname:
                continue
            sub = img.get("subfolder")
            ftype = img.get("type")
            found.append(
                {
                    "filename": fname,
                    "subfolder": str(sub) if isinstance(sub, str) else "",
                    "type": str(ftype) if isinstance(ftype, str) else "output",
                    "nodeExecutionId": node_id,
                    "cached": False,
                }
            )
    return found


def decode_preview(message: bytes) -> JsonObject | None:
    if len(message) <= 8:
        return None
    event_type, metadata_size = struct.unpack_from(">II", message)
    image_start = 8 + metadata_size
    if event_type != 4 or image_start >= len(message):
        return None
    try:
        meta: object = json.loads(message[8:image_start])
    except (ValueError, UnicodeError):
        return None
    if not is_json_dict(meta):
        return None
    prompt_id, mime = meta.get("prompt_id"), meta.get("image_type")
    if not isinstance(prompt_id, str) or mime not in ("image/png", "image/jpeg"):
        return None
    node_id = meta.get("node_id")
    b64 = base64.b64encode(message[image_start:]).decode("ascii")
    return {
        "type": "preview",
        "promptId": prompt_id,
        "nodeId": node_id if isinstance(node_id, str) else None,
        "dataUrl": f"data:{mime};base64,{b64}",
    }
