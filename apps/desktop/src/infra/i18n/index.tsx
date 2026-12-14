import { createContext, useCallback, useContext, useMemo, type ReactNode } from "react";
import {
  defaultTranslate,
  translateMessage,
  type Locale,
  type LocalizedMessages,
  type Translate,
} from "./catalog";

export {
  defaultTranslate,
  isMessageKey,
  translateMessage,
  type CustomMessageKey,
  type Locale,
  type LocalizedMessages,
  type MessageKey,
  type Translate,
} from "./catalog";

export interface I18nContextValue {
  readonly locale: Locale;
  readonly setLocale?: (next: Locale) => void;
  readonly t: Translate;
}

const I18nContext = createContext<I18nContextValue>({
  locale: "zh-CN",
  t: defaultTranslate,
});

export function I18nProvider({
  locale,
  setLocale,
  messages,
  children,
}: {
  locale: Locale;
  setLocale?: (next: Locale) => void;
  messages?: LocalizedMessages;
  children: ReactNode;
}) {
  const t = useCallback<Translate>(
    (key, vars) => translateMessage(locale, key, vars, messages),
    [locale, messages],
  );
  const value = useMemo(() => ({ locale, setLocale, t }), [locale, setLocale, t]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
