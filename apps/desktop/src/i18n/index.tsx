import { createContext, useCallback, useContext, useMemo } from "react";
import type { Locale } from "@/api/system";
import { commonEn, commonZh } from "./messages/common";
import { computeEn, computeZh } from "./messages/compute";
import { loraEn, loraZh } from "./messages/lora";
import { loraColabEn, loraColabZh } from "./messages/loraColab";
import { promptsEn, promptsZh } from "./messages/prompts";
import { visionEn, visionZh } from "./messages/vision";

const zhCatalog = {
  ...commonZh,
  ...visionZh,
  ...promptsZh,
  ...loraZh,
  ...loraColabZh,
  ...computeZh,
} as const;

export type MessageKey = keyof typeof zhCatalog;

const enCatalog: Record<MessageKey, string> = {
  ...commonEn,
  ...visionEn,
  ...promptsEn,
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

interface I18nContextValue {
  locale: Locale;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextValue>({
  locale: "zh-CN",
  t: (key, vars) => formatMessage(zhCatalog[key], vars),
});

export function I18nProvider({ locale, children }: { locale: Locale; children: React.ReactNode }) {
  const t = useCallback(
    (key: MessageKey, vars?: Record<string, string | number>) => formatMessage(CATALOGS[locale][key], vars),
    [locale],
  );

  const value = useMemo(() => ({ locale, t }), [locale, t]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
