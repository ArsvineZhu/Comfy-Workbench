import { createContext, useCallback, useContext, useMemo } from "react";
import {
  defaultTranslate,
  translateMessage,
  type Locale,
  type LocalizedMessages,
  type Translate,
} from "./catalog";
export { defaultTranslate, isMessageKey, type Locale, type MessageKey, type Translate } from "./catalog";

interface I18nContextValue {
  locale: Locale;
  t: Translate;
}

const I18nContext = createContext<I18nContextValue>({
  locale: "zh-CN",
  t: defaultTranslate,
});

export function I18nProvider({
  locale,
  messages,
  children,
}: {
  locale: Locale;
  messages?: LocalizedMessages;
  children: React.ReactNode;
}) {
  const t = useCallback<Translate>((key, vars) => translateMessage(locale, key, vars, messages), [locale, messages]);

  const value = useMemo(() => ({ locale, t }), [locale, t]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
