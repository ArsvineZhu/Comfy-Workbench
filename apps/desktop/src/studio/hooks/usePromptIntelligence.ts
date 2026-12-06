import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShowTagTranslations } from "@/hooks/useTagTranslations";
import { useI18n } from "@/i18n";
import { toCanonicalTagKey } from "@/lib/tagNormalize";
import { errorMessage } from "@/lib/utils";
import { studioApi } from "@/studio/api";
import type {
  LintRulesDocument,
  LlmSettingsPatch,
  LlmSettingsPublic,
  TagCategory,
} from "@/studio/contracts/intelligence";
import type { CompiledSceneOutput } from "@/studio/document/compile";
import type { PromptDiagnosticItem } from "@/studio/document/conflicts";
import { lintCompiledPrompt } from "@/studio/document/lint";
import { normalizeTokenKey, stripWeightFromRaw } from "@/studio/document/raw";
import { applyCustomTags, lookupAndCheckTags } from "@/studio/integrations/keyword/keywordClient";
import type { SpellcheckHit } from "@/studio/integrations/keyword/keywordTypes";

const EMPTY_TRANSLATIONS: ReadonlyMap<string, string | null> = new Map();

export function usePromptIntelligence(options: {
  compiled: CompiledSceneOutput | null;
  lintEnabled: boolean;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}) {
  const { t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  const showZh = useShowTagTranslations();
  const [lintRules, setLintRules] = useState<LintRulesDocument | null>(null);
  const [llmSettings, setLlmSettings] = useState<LlmSettingsPublic | null>(null);
  const [translations, setTranslations] = useState<ReadonlyMap<string, string | null>>(() => new Map());
  const [knownHits, setKnownHits] = useState<ReadonlyMap<string, SpellcheckHit>>(() => new Map());
  const [checkNonce, setCheckNonce] = useState(0);
  const onNotifyRef = useRef(options.onNotify);
  onNotifyRef.current = options.onNotify;

  const loadAll = useCallback(async () => {
    try {
      const [rules, custom, llm] = await Promise.all([
        studioApi.getLintRules(),
        studioApi.getCustomTags(),
        studioApi.getLlmSettings(),
      ]);
      setLintRules(rules);
      setLlmSettings(llm);
      await applyCustomTags(custom);
    } catch (err) {
      onNotifyRef.current(errorMessage(err), "error");
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const allRawTags = useMemo(() => {
    if (!options.compiled) {
      return [] as string[];
    }
    const list: string[] = [];
    for (const entry of [...options.compiled.positiveTokens, ...options.compiled.negativeTokens]) {
      const clean = stripWeightFromRaw(entry.token.raw).trim();
      if (clean && clean !== "BREAK" && clean !== "AND") {
        list.push(clean);
      }
    }
    return [...new Set(list)];
  }, [options.compiled]);

  const allRawTagsRef = useRef(allRawTags);
  allRawTagsRef.current = allRawTags;
  const tagsKey = allRawTags.join("\u0001");

  useEffect(() => {
    let cancelled = false;
    const rawTags = allRawTagsRef.current;
    if (rawTags.length === 0) {
      setTranslations(new Map());
      setKnownHits(new Map());
      return;
    }
    const timer = window.setTimeout(() => {
      void lookupAndCheckTags(rawTags)
        .then((hits) => {
          if (cancelled) {
            return;
          }
          const nextHits = new Map<string, SpellcheckHit>();
          for (const hit of hits) {
            nextHits.set(normalizeTokenKey(hit.key), hit);
          }
          const nextTranslations = new Map<string, string | null>();
          for (const raw of rawTags) {
            const hit = nextHits.get(toCanonicalTagKey(raw));
            nextTranslations.set(raw, hit?.translation ?? null);
          }
          setKnownHits(nextHits);
          setTranslations(nextTranslations);
        })
        .catch(() => undefined);
    }, 180);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [tagsKey, checkNonce]);

  const diagnostics: PromptDiagnosticItem[] = useMemo(() => {
    if (!options.compiled) {
      return [];
    }
    return lintCompiledPrompt(options.compiled, {
      lintEnabled: options.lintEnabled,
      rulesDoc: lintRules,
      knownTags: knownHits,
      translate: t,
    });
  }, [knownHits, lintRules, options.compiled, options.lintEnabled, t]);

  const whitelistTag = useCallback(async (tag: string, category?: TagCategory, translation?: string) => {
    const updated = await studioApi.addWhitelistTag(tag, category, translation);
    await applyCustomTags(updated);
    setCheckNonce((n) => n + 1);
    onNotifyRef.current(tRef.current("studio.tagAllowlisted", { tag }));
  }, []);

  const saveLintRules = useCallback(async (next: LintRulesDocument) => {
    const saved = await studioApi.saveLintRules(next);
    setLintRules(saved);
    onNotifyRef.current(tRef.current("studio.rulesSaved"));
    return saved;
  }, []);

  const saveLlmSettings = useCallback(async (patch: LlmSettingsPatch) => {
    const saved = await studioApi.saveLlmSettings(patch);
    setLlmSettings(saved);
    onNotifyRef.current(tRef.current("studio.llmSettingsSaved"));
    return saved;
  }, []);

  return {
    lintRules,
    llmSettings,
    translations: showZh ? translations : EMPTY_TRANSLATIONS,
    diagnostics,
    whitelistTag,
    saveLintRules,
    saveLlmSettings,
    testLlmConnection: () => studioApi.testLlmConnection(),
    sceneToTags: (description: string, includeSensitive: boolean, useLlm: boolean) =>
      studioApi.sceneToTags(description, includeSensitive, useLlm),
  };
}
