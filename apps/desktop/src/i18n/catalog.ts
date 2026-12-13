import { agentEn, agentZh } from "./messages/agent";
import { commonEn, commonZh } from "./messages/common";
import { computeEn, computeZh } from "./messages/compute";
import { environmentEn, environmentZh } from "./messages/environment";
import { loraEn, loraZh } from "./messages/lora";
import { loraColabEn, loraColabZh } from "./messages/loraColab";
import { promptsEn, promptsZh } from "./messages/prompts";
import { studioEn, studioZh } from "./messages/studio";
import { visionEn, visionZh } from "./messages/vision";

export type Locale = "zh-CN" | "en-US";

const zhCatalog = {
  ...agentZh,
  ...commonZh,
  ...computeZh,
  ...environmentZh,
  ...loraZh,
  ...loraColabZh,
  ...promptsZh,
  ...studioZh,
  ...visionZh,
} as const;

export type MessageKey = keyof typeof zhCatalog;
export type LocalizedMessages = Record<Locale, Partial<Record<MessageKey, string>>>;

const enCatalog: Record<MessageKey, string> = {
  ...agentEn,
  ...commonEn,
  ...computeEn,
  ...environmentEn,
  ...loraEn,
  ...loraColabEn,
  ...promptsEn,
  ...studioEn,
  ...visionEn,
};

const CATALOGS: LocalizedMessages = {
  "zh-CN": zhCatalog,
  "en-US": enCatalog,
};

const MESSAGE_KEY_SET: ReadonlySet<string> = new Set(Object.keys(zhCatalog));

export function isMessageKey(value: string): value is MessageKey {
  return MESSAGE_KEY_SET.has(value);
}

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

export function translateMessage(
  locale: Locale,
  key: MessageKey,
  vars?: Record<string, string | number>,
  messages?: LocalizedMessages,
): string {
  const template = messages?.[locale][key] ?? CATALOGS[locale][key] ?? key;
  return formatMessage(template, vars);
}

export const defaultTranslate: Translate = (key, vars) => translateMessage("zh-CN", key, vars);
