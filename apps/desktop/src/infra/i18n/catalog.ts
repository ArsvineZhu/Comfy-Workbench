import { agentMessages } from "./messages/agent";
import { commonMessages } from "./messages/common";
import { domainMessages } from "./messages/domains";
import { settingsMessages } from "./messages/settings";
import { studioMessages } from "./messages/studio";

export type Locale = "zh-CN" | "en-US";

const ALL_MESSAGES = {
  ...commonMessages,
  ...agentMessages,
  ...studioMessages,
  ...domainMessages,
  ...settingsMessages,
} as const;

export type MessageKey = keyof typeof ALL_MESSAGES;
export type CustomMessageKey = MessageKey | (string & {});
export type LocalizedMessages = Record<Locale, Partial<Record<string, string>>>;

const MESSAGE_KEY_SET: ReadonlySet<string> = new Set(Object.keys(ALL_MESSAGES));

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

export type Translate = (
  key: CustomMessageKey,
  vars?: Record<string, string | number>,
) => string;

export function translateMessage(
  locale: Locale,
  key: CustomMessageKey,
  vars?: Record<string, string | number>,
  overrides?: LocalizedMessages,
): string {
  const override = overrides?.[locale]?.[key];
  if (override !== undefined) {
    return formatMessage(override, vars);
  }
  const tuple = (ALL_MESSAGES as Readonly<Record<string, readonly [string, string] | undefined>>)[
    key
  ];
  if (!tuple) {
    return formatMessage(key, vars);
  }
  const template = locale === "en-US" ? tuple[1] : tuple[0];
  return formatMessage(template, vars);
}

export const defaultTranslate: Translate = (key, vars) => translateMessage("zh-CN", key, vars);
