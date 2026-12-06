import type { Locale } from "@/api/system";
import { commonEn, commonZh } from "./messages/common";
import { computeEn, computeZh } from "./messages/compute";
import { loraEn, loraZh } from "./messages/lora";
import { loraColabEn, loraColabZh } from "./messages/loraColab";
import { promptsEn, promptsZh } from "./messages/prompts";
import { studioEn, studioZh } from "./messages/studio";
import { visionEn, visionZh } from "./messages/vision";

const zhCatalog = {
  ...commonZh,
  ...visionZh,
  ...promptsZh,
  ...studioZh,
  ...loraZh,
  ...loraColabZh,
  ...computeZh,
} as const;

export type MessageKey = keyof typeof zhCatalog;

const enCatalog: Record<MessageKey, string> = {
  ...commonEn,
  ...visionEn,
  ...promptsEn,
  ...studioEn,
  ...loraEn,
  ...loraColabEn,
  ...computeEn,
};

const CATALOGS: Record<Locale, Record<MessageKey, string>> = {
  "zh-CN": zhCatalog,
  "en-US": enCatalog,
};

function formatMessage(template: string, vars?: Record<string, string | number>): string {
  if (!vars) {
    return template;
  }
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) => {
    const val = vars[name];
    return val === undefined ? match : String(val);
  });
}

export type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

export function translateMessage(locale: Locale, key: MessageKey, vars?: Record<string, string | number>): string {
  return formatMessage(CATALOGS[locale][key], vars);
}

export const defaultTranslate: Translate = (key, vars) => translateMessage("zh-CN", key, vars);
