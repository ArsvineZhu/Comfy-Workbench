import { newGroup, newId, pair } from "./model";
import type { PromptGroup } from "./types";

export interface PromptGroupPreset {
  readonly key: string;
  readonly title: string;
  readonly summary: string;
  readonly positiveHint: string;
  readonly negativeHint: string;
}

export const PRODUCTION_WORKFLOW_ID = "e4f05503-254d-440f-af31-13e24da53edb";
export const PRODUCTION_PROMPT_NODE_ID = "97";

export const promptGroupCatalog: readonly PromptGroupPreset[] = Object.freeze([
  {
    key: "subject",
    title: "触发词与主体",
    summary: "LoRA / 角色触发词、人数与主体身份",
    positiveHint: "1girl, solo, 角色触发词, 风格触发词",
    negativeHint: "multiple girls, 2girls, extra people",
  },
  {
    key: "style-quality",
    title: "画风与画质",
    summary: "质量词、上色与线稿风格，负面放畸形、水印、写实与厚涂",
    positiveHint: "masterpiece, best quality, anime coloring, cel shading, flat color, clean lineart",
    negativeHint: "worst quality, lowres, 3d, realistic, painterly, bad anatomy, bad hands, watermark",
  },
  {
    key: "appearance",
    title: "外貌特征",
    summary: "发型发色、瞳色、肤色、体型与种族特征，不含穿戴衣物",
    positiveHint: "long hair, blunt bangs, blue eyes, pale skin, petite, pointy ears, horns, tail",
    negativeHint: "cat ears, animal ears, extra limbs",
  },
  {
    key: "wardrobe",
    title: "服装与配饰",
    summary: "所有穿戴物：衣服、裙裤、鞋袜、头饰、首饰与内衣",
    positiveHint: "white dress, detached sleeves, hairband, earrings, thighhighs, ribbons",
    negativeHint: "pantyhose, hat, glasses",
  },
  {
    key: "pose-expression",
    title: "动作与表情",
    summary: "姿势动作、手脚摆放、表情神态与视线方向",
    positiveHint: "standing, sitting, looking at viewer, smile, parted lips",
    negativeHint: "closed eyes, hands behind head, stiff pose",
  },
  {
    key: "composition",
    title: "镜头与构图",
    summary: "景别、机位角度、焦段景深与画面裁切限制",
    positiveHint: "full body, upper body, wide shot, from below, depth of field",
    negativeHint: "cropped, cropped legs, close-up, out of frame",
  },
  {
    key: "scene-lighting",
    title: "场景与光影",
    summary: "地点环境、背景道具、光源方向、明暗与色温氛围",
    positiveHint: "indoors, outdoor, sunlight, warm lighting, bright",
    negativeHint: "dark, dim lighting, gloomy, overcast, backlighting, simple background",
  },
]);

const legacyGroupGuides: readonly PromptGroupPreset[] = [
  {
    key: "model-triggers",
    title: "模型触发",
    summary: "LoRA、画风与角色触发词（建议放最前组保证 CLIP 权重）",
    positiveHint: "角色触发词, 风格触发词",
    negativeHint: "不需要的反触发词",
  },
  {
    key: "quality",
    title: "画质与色调",
    summary: "质量词、色彩倾向，以及负面畸形、水印与低画质词",
    positiveHint: "masterpiece, best quality, vibrant colors, flat color",
    negativeHint: "worst quality, lowres, bad anatomy, bad hands, watermark",
  },
  {
    key: "character",
    title: "人物锚定",
    summary: "人数、发型发色、瞳色、体型与角色固有特征",
    positiveHint: "1girl, solo, long hair, blue eyes, pointy ears, tail",
    negativeHint: "cat ears, animal ears, extra limbs",
  },
  {
    key: "composition",
    title: "构图与背景",
    summary: "景别、镜头角度、人物裁切限制与背景环境元素",
    positiveHint: "full body, wide shot, indoors, depth of field",
    negativeHint: "cropped, cropped legs, simple background",
  },
  {
    key: "lighting",
    title: "光影设定",
    summary: "主光源方向、冷暖对比、明暗与空气感氛围",
    positiveHint: "sunlight, warm lighting, bright, clean shadows",
    negativeHint: "dark, dim lighting, overcast, backlighting, spotlight",
  },
  {
    key: "medium",
    title: "媒介限制",
    summary: "媒介画风限定与负面 3D、写实排斥词",
    positiveHint: "anime style, illustration",
    negativeHint: "3d, render, cgi, realistic, photo",
  },
  {
    key: "pose",
    title: "姿态与角色限制",
    summary: "动作姿态、视线表情与禁止出现的动作特征",
    positiveHint: "standing, looking at viewer, smile",
    negativeHint: "closed legs, hands behind head, stiff pose",
  },
  {
    key: "finish",
    title: "线条与材质",
    summary: "上色方式、线稿粗细与反厚涂、反金属质感词",
    positiveHint: "anime coloring, cel shading, clean lineart",
    negativeHint: "painterly, glossy skin, metallic, airbrushed, heavy shading",
  },
];

const catalogByKey = new Map(promptGroupCatalog.map((preset) => [preset.key, preset] as const));
const legacyByTitle = new Map(legacyGroupGuides.map((preset) => [preset.title, preset] as const));
const legacyByKey = new Map(legacyGroupGuides.map((preset) => [preset.key, preset] as const));

export function resolveGroupGuide(group: Pick<PromptGroup, "title" | "categories">): PromptGroupPreset | undefined {
  const title = group.title.trim();
  if (title) {
    const byTitle = promptGroupCatalog.find((entry) => entry.title === title) ?? legacyByTitle.get(title);
    if (byTitle) return byTitle;
  }
  for (const category of group.categories) {
    const byKey = catalogByKey.get(category.key) ?? legacyByKey.get(category.key);
    if (byKey) return byKey;
  }
  return undefined;
}

export function isModelTriggerGroup(group: Pick<PromptGroup, "title" | "categories">): boolean {
  const title = group.title.trim();
  if (title === "模型触发" || title === "触发词与主体" || title.includes("触发词")) return true;
  return group.categories.some((category) => category.key === "model-triggers" || category.key === "subject");
}

export function createPresetGroup(key: string, title: string): PromptGroup {
  return newGroup(
    {
      title,
      scope: { key: "work", label: "作品" },
      categories: key ? [{ key, label: title }] : [],
      items: pair(() => []),
    },
    newId,
  );
}
