import type { Locale } from "@/api/system";
import type { HubMessageKey } from "./hubCatalog";
import { agentEn, agentZh } from "./messages/agent";
import { commonEn, commonZh } from "./messages/common";
import { environmentEn, environmentZh } from "./messages/environment";
import { promptsEn, promptsZh } from "./messages/prompts";
import { studioEn, studioZh } from "./messages/studio";

const zhCatalog = {
  ...agentZh,
  ...commonZh,
  ...environmentZh,
  ...promptsZh,
  ...studioZh,
} as const;

type BaseMessageKey = keyof typeof zhCatalog;
export type MessageKey = BaseMessageKey | HubMessageKey;
export type LocalizedMessages = Record<Locale, Partial<Record<MessageKey, string>>>;

const enCatalog: Record<BaseMessageKey, string> = {
  ...agentEn,
  ...commonEn,
  ...environmentEn,
  ...promptsEn,
  ...studioEn,
};

const CATALOGS: LocalizedMessages = {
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
