import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  LintDiagnostic,
  LintRule,
  LintRulesDocument,
  PreviewCompileOutput,
  PromptBasePreset,
  PromptCollection,
  PromptScene,
  ResolvedTokenEntry,
  TagEntry,
} from "@comfy-workbench/protocol";
import { callOp } from "../../../infra/ipc";
import { useOpMutation, useOpQuery } from "../../../infra/query";
import { canonicalTagName } from "../../../infra/tagSyntax";
import { formatWorkbenchErrorMessage } from "../model/studioText";

const PREVIEW_COMPILE_DEBOUNCE_MS = 80;

const EMPTY_COMPILE_OUTPUT: PreviewCompileOutput = {
  positive: "",
  negative: "",
  displayPositive: "",
  displayNegative: "",
  positiveTokens: [],
  negativeTokens: [],
  effectiveControls: {},
  controlProvenance: {},
  diagnostics: [],
};

function normalizePreviewCompileOutput(
  candidate: PreviewCompileOutput | undefined | null,
): PreviewCompileOutput {
  if (!candidate || typeof candidate !== "object") {
    return EMPTY_COMPILE_OUTPUT;
  }
  return {
    positive: typeof candidate.positive === "string" ? candidate.positive : "",
    negative: typeof candidate.negative === "string" ? candidate.negative : "",
    displayPositive: typeof candidate.displayPositive === "string" ? candidate.displayPositive : "",
    displayNegative: typeof candidate.displayNegative === "string" ? candidate.displayNegative : "",
    positiveTokens: Array.isArray(candidate.positiveTokens) ? candidate.positiveTokens : [],
    negativeTokens: Array.isArray(candidate.negativeTokens) ? candidate.negativeTokens : [],
    effectiveControls:
      candidate.effectiveControls && typeof candidate.effectiveControls === "object"
        ? candidate.effectiveControls
        : {},
    controlProvenance:
      candidate.controlProvenance && typeof candidate.controlProvenance === "object"
        ? candidate.controlProvenance
        : {},
    diagnostics: Array.isArray(candidate.diagnostics) ? candidate.diagnostics : [],
  };
}

interface CompileSnapshotState {
  readonly compiled: PreviewCompileOutput;
  readonly compiling: boolean;
  readonly compileError: string | null;
}

export function usePreviewCompiler(options: {
  collection: PromptCollection | null;
  scene: PromptScene | null;
  preset: PromptBasePreset | null;
  workflowName: string;
  redactNsfw: boolean;
  onNotify: (message: string, tone?: "default" | "error") => void;
}) {
  const { collection, scene, preset, workflowName, redactNsfw, onNotify } = options;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  const [compileState, setCompileState] = useState<CompileSnapshotState>({
    compiled: EMPTY_COMPILE_OUTPUT,
    compiling: false,
    compileError: null,
  });
  const [lintEnabled, setLintEnabled] = useState(true);
  const [compileTick, setCompileTick] = useState(0);

  const compileReqSeqRef = useRef(0);
  const lastEntityKeyRef = useRef("");

  const lintRulesQuery = useOpQuery("dictionary.lintRules.get", {});
  const updateLintRulesMut = useOpMutation("dictionary.lintRules.update", {
    invalidateDomains: ["dictionary", "studio"],
  });
  const whitelistTagMut = useOpMutation("dictionary.whitelistTag", {
    invalidateDomains: ["dictionary", "studio"],
  });

  const lintRules = useMemo<LintRulesDocument | null>(
    () =>
      lintRulesQuery.data && Array.isArray(lintRulesQuery.data.rules) ? lintRulesQuery.data : null,
    [lintRulesQuery.data],
  );

  const hasTarget = Boolean(collection && scene);
  const compiled = hasTarget ? compileState.compiled : EMPTY_COMPILE_OUTPUT;
  const compiling = hasTarget ? compileState.compiling : false;
  const compileError = hasTarget ? compileState.compileError : null;

  const refreshCompile = useCallback(() => {
    setCompileTick((n) => n + 1);
  }, []);

  const dictionaryRevision = lintRulesQuery.dataUpdatedAt;

  useEffect(() => {
    if (!collection || !scene) {
      return;
    }
    const entityKey = `${collection.id}:${scene.id}:${workflowName}:${redactNsfw}:${compileTick}:${dictionaryRevision}`;
    const immediate = entityKey !== lastEntityKeyRef.current;
    lastEntityKeyRef.current = entityKey;
    const seq = ++compileReqSeqRef.current;

    const executeCompile = async () => {
      setCompileState((prev) => ({ ...prev, compiling: true }));
      try {
        const res = await callOp("scene.previewCompile", {
          collectionId: collection.id,
          sceneId: scene.id,
          ...(workflowName ? { workflowName } : {}),
          collection,
          scene,
          ...(preset ? { preset } : {}),
          redactNsfw,
        });
        if (seq === compileReqSeqRef.current) {
          setCompileState({
            compiled: normalizePreviewCompileOutput(res),
            compiling: false,
            compileError: null,
          });
        }
      } catch (err) {
        if (seq === compileReqSeqRef.current) {
          setCompileState((prev) => ({
            ...prev,
            compiling: false,
            compileError: formatWorkbenchErrorMessage(err),
          }));
        }
      }
    };

    const timer = setTimeout(
      () => {
        void executeCompile();
      },
      immediate ? 0 : PREVIEW_COMPILE_DEBOUNCE_MS,
    );

    return () => {
      clearTimeout(timer);
    };
  }, [collection, compileTick, dictionaryRevision, preset, redactNsfw, scene, workflowName]);

  const visibleTagKeys = useMemo(() => {
    const keys = new Set<string>();
    const collect = (raw: string) => {
      const norm = canonicalTagName(raw);
      if (norm) keys.add(norm);
    };
    if (collection) {
      for (const t of collection.shared.triggers) collect(t.raw);
      for (const t of collection.shared.style) collect(t.raw);
      for (const t of collection.shared.character) collect(t.raw);
      for (const t of collection.shared.wardrobe) collect(t.raw);
      for (const t of collection.shared.negative) collect(t.raw);
    }
    if (scene) {
      for (const sec of scene.sections) {
        for (const t of sec.tokens) collect(t.raw);
      }
      for (const t of scene.override.wardrobeTokens) collect(t.raw);
      for (const t of scene.negative) collect(t.raw);
    }
    for (const entry of compiled.positiveTokens) collect(entry.token.raw);
    for (const entry of compiled.negativeTokens) collect(entry.token.raw);
    return [...keys].sort();
  }, [collection, compiled.negativeTokens, compiled.positiveTokens, scene]);

  const lookupQuery = useOpQuery(
    "dictionary.lookup",
    { tags: visibleTagKeys },
    {
      enabled: visibleTagKeys.length > 0,
      placeholderData: (prev) => prev,
    },
  );

  const translations = useMemo<ReadonlyMap<string, TagEntry>>(() => {
    const nextMap = new Map<string, TagEntry>();
    const entries = lookupQuery.data?.entries;
    if (entries && typeof entries === "object") {
      for (const [k, v] of Object.entries(entries)) {
        if (v) nextMap.set(k, v);
      }
    }
    return nextMap;
  }, [lookupQuery.data?.entries]);

  const saveLintRules = useCallback(
    async (nextDoc: LintRulesDocument) => {
      const updated = await updateLintRulesMut.mutateAsync(nextDoc);
      refreshCompile();
      return updated;
    },
    [refreshCompile, updateLintRulesMut],
  );

  const whitelistTag = useCallback(
    async (rawTag: string, category?: number, zh?: string) => {
      const tag = canonicalTagName(rawTag) || rawTag.trim();
      if (!tag) return null;
      try {
        const entry = await whitelistTagMut.mutateAsync({
          tag,
          ...(category !== undefined ? { category } : {}),
          ...(zh ? { zh } : {}),
        });
        refreshCompile();
        return entry;
      } catch (err) {
        onNotifyRef.current(formatWorkbenchErrorMessage(err), "error");
        return null;
      }
    },
    [refreshCompile, whitelistTagMut],
  );

  const activeDiagnostics: readonly LintDiagnostic[] = useMemo(
    () => (lintEnabled ? compiled.diagnostics : []),
    [compiled.diagnostics, lintEnabled],
  );
  const rulesById = useMemo(() => {
    const map = new Map<string, LintRule>();
    for (const rule of lintRules?.rules ?? []) {
      map.set(rule.id, rule);
    }
    return map;
  }, [lintRules]);
  const tokenEntriesById = useMemo(() => {
    const map = new Map<string, ResolvedTokenEntry>();
    for (const entry of compiled.positiveTokens) {
      if (!map.has(entry.token.id)) map.set(entry.token.id, entry);
    }
    for (const entry of compiled.negativeTokens) {
      if (!map.has(entry.token.id)) map.set(entry.token.id, entry);
    }
    return map;
  }, [compiled.negativeTokens, compiled.positiveTokens]);
  const inheritedEntries = useMemo(() => {
    const pos = compiled.positiveTokens.filter(
      (e) => (e.layer === "preset" || e.layer === "shared") && e.sharedKey !== "wardrobe",
    );
    const neg = compiled.negativeTokens.filter((e) => e.layer === "preset" || e.layer === "shared");
    const all = [...pos, ...neg];
    const suppressedCount = all.filter((e) => e.suppressed).length;
    return { positive: pos, negative: neg, all, suppressedCount };
  }, [compiled.negativeTokens, compiled.positiveTokens]);
  const diagnosticsByTokenId = useMemo(() => {
    const map = new Map<string, LintDiagnostic[]>();
    for (const diag of activeDiagnostics) {
      for (const tid of diag.tokenIds ?? []) {
        const list = map.get(tid);
        if (list) {
          list.push(diag);
        } else {
          map.set(tid, [diag]);
        }
      }
    }
    return map;
  }, [activeDiagnostics]);

  return {
    compiled,
    compiling,
    compileError,
    lintEnabled,
    setLintEnabled,
    lintRules,
    rulesById,
    saveLintRules,
    whitelistTag,
    translations,
    diagnostics: activeDiagnostics,
    tokenEntriesById,
    inheritedEntries,
    diagnosticsByTokenId,
    refreshCompile,
  };
}
