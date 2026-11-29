"""FineKnobs - small utility nodes for Arsvine's console-style workflows.

FineFloat: a primitive float knob with a fine 0.01 step (vs PrimitiveFloat's 0.1).
FineShiftImage: paste an image onto a background at an (x, y) offset, cropping
whatever falls outside the background. Unlike ImageCompositeMasked it accepts
negative / overflowing offsets without erroring; a fully off-canvas paste
returns the plain background.
"""


class FineFloat:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "value": ("FLOAT", {
                    "default": 0.0,
                    "min": -1000.0,
                    "max": 1000.0,
                    "step": 0.01,
                }),
            }
        }

    RETURN_TYPES = ("FLOAT",)
    RETURN_NAMES = ("FLOAT",)
    FUNCTION = "get_value"
    CATEGORY = "utils/knobs"

    def get_value(self, value):
        return (value,)


class FineShiftImage:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "background": ("IMAGE",),
                "image": ("IMAGE",),
                "x": ("INT", {"default": 0, "min": -16384, "max": 16384}),
                "y": ("INT", {"default": 0, "min": -16384, "max": 16384}),
            }
        }

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("IMAGE",)
    FUNCTION = "shift"
    CATEGORY = "utils/knobs"

    def shift(self, background, image, x, y):
        out = background.clone()
        bh, bw = background.shape[1], background.shape[2]
        sh, sw = image.shape[1], image.shape[2]
        dx0, dy0 = max(0, x), max(0, y)
        dx1, dy1 = min(bw, x + sw), min(bh, y + sh)
        if dx1 > dx0 and dy1 > dy0:
            sx0, sy0 = dx0 - x, dy0 - y
            out[:, dy0:dy1, dx0:dx1, :] = image[
                :, sy0:sy0 + (dy1 - dy0), sx0:sx0 + (dx1 - dx0), :
            ]
        return (out,)


NODE_CLASS_MAPPINGS = {"FineFloat": FineFloat, "FineShiftImage": FineShiftImage}
NODE_DISPLAY_NAME_MAPPINGS = {
    "FineFloat": "Fine Float (step 0.01)",
    "FineShiftImage": "Fine Shift Image (crop overflow)",
}
