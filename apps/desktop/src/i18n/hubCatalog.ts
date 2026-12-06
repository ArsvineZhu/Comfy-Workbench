import { computeEn, computeZh } from "./messages/compute";
import { loraEn, loraZh } from "./messages/lora";
import { loraColabEn, loraColabZh } from "./messages/loraColab";
import { visionEn, visionZh } from "./messages/vision";

const zh = { ...visionZh, ...loraZh, ...loraColabZh, ...computeZh };
export type HubMessageKey = keyof typeof zh;

const en: Record<HubMessageKey, string> = { ...visionEn, ...loraEn, ...loraColabEn, ...computeEn };

export const hubCatalog = { "zh-CN": zh, "en-US": en };
