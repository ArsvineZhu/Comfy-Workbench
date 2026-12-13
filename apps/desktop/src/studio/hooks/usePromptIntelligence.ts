import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { LintRulesDocument, UpdateLlmSettingsPayload } from "@comfy-workbench/protocol";
import { workbenchApi } from "@/api/http";
import { useShowTagTranslations } from "@/hooks/useTagTranslations";
import { useI18n } from "@/i18n";
import {
  invalidateDictionaryCaches,
  lookupAndCheckTags,
  type SpellcheckHit,
  type TagCategory,
} from "@/lib/dictionary";
import { toCanonicalTagKey } from "@/lib/tagNormalize";
import { errorMessage } from "@/lib/utils";
import type { CompiledSceneOutput } from "@/studio/document/compile";
import type { PromptDiagnosticItem } from "@/studio/document/conflicts";
import { lintCompiledPrompt } from "@/studio/document/lint";
import { normalizeTokenKey, stripWeightFromRaw } from "@/studio/document/raw";
import { studioQueries } from "@/studio/queries";

const EMPTY_TRANSLATIONS: ReadonlyMap<string, string | null> = new Map();

export function usePromptIntelligence(options: {
  compiled: CompiledSceneOutput | null;
  lintEnabled: boolean;
  discoveryOpen: boolean;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const tRef = useRef(t);
  tRef.current = t;
  const showZh = useShowTagTranslations();
  const rulesQuery = useQuery(studioQueries.lintRules());
  const llmQuery = useQuery({ ...studioQueries.llmSettings(), enabled: options.discoveryOpen });
  const lintRules = rulesQuery.data ?? null;
  const [translations, setTranslations] = useState<ReadonlyMap<string, string | null>>(() => new Map());
  const [knownHits, setKnownHits] = useState<ReadonlyMap<string, SpellcheckHit>>(() => new Map());
  const [checkNonce, setCheckNonce] = useState(0);
  const onNotifyRef = useRef(options.onNotify);
  onNotifyRef.current = options.onNotify;

  const queryError = rulesQuery.error ?? (options.discoveryOpen ? llmQuery.error : null);
  useEffect(() => {
    if (queryError) onNotifyRef.current(errorMessage(queryError), "error");
  }, [queryError]);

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
    await workbenchApi.dictionary.addWhitelistTag({ tag, category, translation });
    invalidateDictionaryCaches();
    setCheckNonce((n) => n + 1);
    onNotifyRef.current(tRef.current("studio.tagAllowlisted", { tag }));
  }, []);

  const saveLintRules = useCallback(async (next: LintRulesDocument) => {
    const saved = await workbenchApi.dictionary.updateLintRules(next);
    const { queryKey } = studioQueries.lintRules();
    await queryClient.cancelQueries({ queryKey });
    queryClient.setQueryData(queryKey, saved);
    onNotifyRef.current(tRef.current("studio.rulesSaved"));
    return saved;
  }, [queryClient]);

  const saveLlmSettings = useCallback(async (patch: UpdateLlmSettingsPayload) => {
    const saved = await workbenchApi.studioIntelligence.saveLlmSettings(patch);
    const { queryKey } = studioQueries.llmSettings();
    await queryClient.cancelQueries({ queryKey });
    queryClient.setQueryData(queryKey, saved);
    onNotifyRef.current(tRef.current("studio.llmSettingsSaved"));
    return saved;
  }, [queryClient]);

  return {
    lintRules,
    llmSettings: llmQuery.data ?? null,
    translations: showZh ? translations : EMPTY_TRANSLATIONS,
    diagnostics,
    whitelistTag,
    saveLintRules,
    saveLlmSettings,
    testLlmConnection: () => workbenchApi.studioIntelligence.testLlmConnection(),
    sceneToTags: (description: string, includeSensitive: boolean, useLlm: boolean) =>
      workbenchApi.studioIntelligence.sceneToTags({ description, includeSensitive, useLlm }),
  };
}
