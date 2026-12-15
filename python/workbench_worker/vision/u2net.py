from __future__ import annotations

import io
import os
import tempfile
from dataclasses import dataclass
from pathlib import Path
from threading import Lock

import numpy as np
from numpy.typing import NDArray
from PIL import Image, ImageOps

from .ort import OrtSession, create_session

_MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
_STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)


@dataclass(frozen=True, slots=True)
class SubjectMask:
    width: int
    height: int
    values: NDArray[np.float32]

    def sample_grid(self, image_width: int, image_height: int) -> NDArray[np.float64]:
        x = ((np.arange(image_width, dtype=np.float64) + 0.5) * self.width / image_width - 0.5).clip(0, self.width - 1)
        y = ((np.arange(image_height, dtype=np.float64) + 0.5) * self.height / image_height - 0.5).clip(
            0, self.height - 1
        )
        x0 = x.astype(np.intp)
        y0 = y.astype(np.intp)
        x1 = (x0 + 1).clip(max=self.width - 1)
        y1 = (y0 + 1).clip(max=self.height - 1)
        dx = x - x0
        dy = (y - y0)[:, None]
        vals = self.values.reshape(self.height, self.width)
        top = vals[y0[:, None], x0] * (1.0 - dx) + vals[y0[:, None], x1] * dx
        bot = vals[y1[:, None], x0] * (1.0 - dx) + vals[y1[:, None], x1] * dx
        return top * (1.0 - dy) + bot * dy

    def to_png_bytes(self) -> bytes:
        out = io.BytesIO()
        gray = np.rint(self.values.reshape(self.height, self.width).clip(0.0, 1.0) * 255.0).astype(np.uint8)
        Image.fromarray(gray, mode="L").save(out, format="PNG")
        return out.getvalue()

    def write_png_atomic(self, destination: Path) -> None:
        destination.parent.mkdir(parents=True, exist_ok=True)
        payload = self.to_png_bytes()
        tmp_path = None
        try:
            with tempfile.NamedTemporaryFile(
                dir=destination.parent, prefix=f".{destination.name}.", suffix=".part", delete=False
            ) as fh:
                tmp_path = Path(fh.name)
                fh.write(payload)
            os.replace(tmp_path, destination)
            tmp_path = None
        finally:
            if tmp_path is not None:
                tmp_path.unlink(missing_ok=True)

    @classmethod
    def from_png_bytes(cls, data: bytes) -> SubjectMask:
        with Image.open(io.BytesIO(data)) as img:
            gray = img.convert("L")
            return cls(gray.width, gray.height, (np.asarray(gray, dtype=np.float32) / 255.0).reshape(-1))


def preprocess_u2net_image(image: Image.Image, *, input_side: int) -> NDArray[np.float32]:
    if input_side <= 0:
        raise ValueError("U2Net inputSide must be positive.")
    rgba = (ImageOps.exif_transpose(image) or image).convert("RGBA")
    rgb = Image.alpha_composite(Image.new("RGBA", rgba.size, "white"), rgba).convert("RGB")
    px = np.asarray(rgb.resize((input_side, input_side), Image.Resampling.BILINEAR), dtype=np.float32)
    px /= max(1.0, float(px.max()))
    return np.ascontiguousarray(((px - _MEAN) / _STD).transpose(2, 0, 1)[None, ...])


class U2NetExtractor:
    def __init__(self, model_path: Path, *, session: OrtSession | None = None) -> None:
        if session is None:
            scfg = {"session.intra_op.allow_spinning": "0", "session.inter_op.allow_spinning": "0"}
            self._session, _ = create_session(
                model_path,
                prefer_gpu=False,
                intra_op_num_threads=min(6, os.cpu_count() or 1),
                inter_op_num_threads=1,
                enable_mem_pattern=True,
                graph_optimization="disable",
                sequential=True,
                session_configs=scfg,
            )
        else:
            self._session = session
        ins = self._session.get_inputs()
        outs = self._session.get_outputs()
        self._lock = Lock()
        self._input_name = ins[0].name if ins else "input.1"
        self._output_name = outs[0].name if outs else "1959"
        sh = ins[0].shape if (ins and len(ins[0].shape) == 4) else ()
        self._model_input_side = sh[2] if (sh and isinstance(sh[2], int) and sh[2] > 0 and sh[2] == sh[3]) else None

    def extract(self, image: Image.Image, *, input_side: int | None = None) -> SubjectMask:
        side = input_side if input_side is not None else self._model_input_side
        if side is None or side <= 0:
            raise ValueError("Parameter 'inputSide' is required when U2Net ONNX spatial dimensions are dynamic.")
        if self._model_input_side is not None and side != self._model_input_side:
            raise ValueError(f"U2Net inputSide {side} does not match model input side {self._model_input_side}.")
        tensor = preprocess_u2net_image(image, input_side=side)
        with self._lock:
            (scores,) = self._session.run([self._output_name], {self._input_name: tensor})
        h, w = scores.shape[-2:]
        return SubjectMask(w, h, scores.reshape(-1)[: w * h].clip(0.0, 1.0))
