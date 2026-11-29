from dataclasses import fields

from .workflow_modes import ModeValues, compute_modes


class PromptIDEWorkflowModes:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "source": (["scene", "empty"], {"default": "scene", "tooltip": "scene 使用场景图，empty 从空画布生成"}),
            "pose_source": (["estimated", "drawn"], {"default": "estimated", "tooltip": "estimated 自动提取，drawn 使用手画骨骼"}),
            "controlnet_enabled": ("BOOLEAN", {"default": True}),
            "ipadapter_enabled": ("BOOLEAN", {"default": True}),
            "mask_erase_enabled": ("BOOLEAN", {"default": True}),
            "wash_enabled": ("BOOLEAN", {"default": True}),
            "upscale_enabled": ("BOOLEAN", {"default": True}),
            "face_enabled": ("BOOLEAN", {"default": True}),
            "img2img_denoise": ("FLOAT", {"default": 0.75, "min": 0.0, "max": 1.0, "step": 0.01}),
            "controlnet_strength": ("FLOAT", {"forceInput": True}),
            "ipadapter_strength": ("FLOAT", {"forceInput": True}),
            "lower_erase_ratio": ("FLOAT", {"forceInput": True}),
        }}

    RETURN_TYPES = ("BOOLEAN",) * 9 + ("FLOAT",)
    RETURN_NAMES = tuple(slot.name for slot in fields(ModeValues))
    FUNCTION = "emit"
    CATEGORY = "Prompt IDE"

    @classmethod
    def VALIDATE_INPUTS(cls):
        return "WORKFLOW_MODES_UNCOMPILED: 生成模式尚未完成编译，请检查模式值及选择端连接"

    def emit(self, **inputs):
        return compute_modes(inputs).outputs()


class PromptIDEImagePlacement:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "background": ("IMAGE",),
            "image": ("IMAGE",),
            "x": ("INT", {"default": 0, "min": -0xFFFFFFFF, "max": 0xFFFFFFFF}),
            "y": ("INT", {"default": 0, "min": -0xFFFFFFFF, "max": 0xFFFFFFFF}),
        }}

    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "place"
    CATEGORY = "Prompt IDE"

    def place(self, background, image, x: int, y: int):
        from comfy.utils import repeat_to_batch_size

        if background.ndim != 4 or image.ndim != 4:
            raise ValueError("背景和骨骼图都必须使用 B×H×W×C 的 IMAGE 格式")
        batch, dst_h, dst_w, channels = background.shape
        src_batch, src_h, src_w, src_channels = image.shape
        if src_channels != channels:
            raise ValueError(f"背景有 {channels} 个通道，骨骼图有 {src_channels} 个通道")
        if not batch or not src_batch:
            raise ValueError("背景和骨骼图批次都必须至少包含一张图片")

        dx0, dy0 = max(x, 0), max(y, 0)
        dx1, dy1 = min(x + src_w, dst_w), min(y + src_h, dst_h)
        result = background.clone()
        if dx1 > dx0 and dy1 > dy0:
            image = repeat_to_batch_size(image, batch).to(device=background.device, dtype=background.dtype)
            sx0, sy0 = dx0 - x, dy0 - y
            result[:, dy0:dy1, dx0:dx1, :] = image[:, sy0:sy0 + dy1 - dy0, sx0:sx0 + dx1 - dx0, :]
        return (result,)
