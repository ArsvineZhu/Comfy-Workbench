"""FineKnobs - small utility nodes for Arsvine's console-style workflows.

FineFloat: a primitive float knob with a fine 0.01 step (vs PrimitiveFloat's 0.1).
FineShiftImage: paste an image onto a background at an (x, y) offset, cropping
whatever falls outside the background. Unlike ImageCompositeMasked it accepts
negative / overflowing offsets without erroring; a fully off-canvas paste
returns the plain background.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, ClassVar, Literal

if TYPE_CHECKING:
    from torch import Tensor

type FloatInput = tuple[Literal["FLOAT"], dict[str, float]]
type ImageInput = tuple[Literal["IMAGE"]]
type IntInput = tuple[Literal["INT"], dict[str, int]]


class FineFloat:
    @classmethod
    def INPUT_TYPES(cls) -> dict[Literal["required"], dict[Literal["value"], FloatInput]]:
        return {
            "required": {
                "value": (
                    "FLOAT",
                    {
                        "default": 0.0,
                        "min": -1000.0,
                        "max": 1000.0,
                        "step": 0.01,
                    },
                ),
            }
        }

    RETURN_TYPES: ClassVar[tuple[str]] = ("FLOAT",)
    RETURN_NAMES: ClassVar[tuple[str]] = ("FLOAT",)
    FUNCTION: ClassVar[str] = "get_value"
    CATEGORY: ClassVar[str] = "utils/knobs"

    def get_value(self, value: float) -> tuple[float]:
        return (value,)


class FineShiftImage:
    @classmethod
    def INPUT_TYPES(cls) -> dict[Literal["required"], dict[str, ImageInput | IntInput]]:
        return {
            "required": {
                "background": ("IMAGE",),
                "image": ("IMAGE",),
                "x": ("INT", {"default": 0, "min": -16384, "max": 16384}),
                "y": ("INT", {"default": 0, "min": -16384, "max": 16384}),
            }
        }

    RETURN_TYPES: ClassVar[tuple[str]] = ("IMAGE",)
    RETURN_NAMES: ClassVar[tuple[str]] = ("IMAGE",)
    FUNCTION: ClassVar[str] = "shift"
    CATEGORY: ClassVar[str] = "utils/knobs"

    def shift(self, background: Tensor, image: Tensor, x: int, y: int) -> tuple[Tensor]:
        out = background.clone()
        bh, bw = background.shape[1], background.shape[2]
        sh, sw = image.shape[1], image.shape[2]
        dx0, dy0 = max(0, x), max(0, y)
        dx1, dy1 = min(bw, x + sw), min(bh, y + sh)
        if dx1 > dx0 and dy1 > dy0:
            sx0, sy0 = dx0 - x, dy0 - y
            out[:, dy0:dy1, dx0:dx1, :] = image[:, sy0 : sy0 + (dy1 - dy0), sx0 : sx0 + (dx1 - dx0), :]
        return (out,)


NODE_CLASS_MAPPINGS: dict[str, type[FineFloat] | type[FineShiftImage]] = {
    "FineFloat": FineFloat,
    "FineShiftImage": FineShiftImage,
}
NODE_DISPLAY_NAME_MAPPINGS: dict[str, str] = {
    "FineFloat": "Fine Float (step 0.01)",
    "FineShiftImage": "Fine Shift Image (crop overflow)",
}
