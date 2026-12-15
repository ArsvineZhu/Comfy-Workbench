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
import { callOp, subscribeEvents } from "../../../infra/ipc";
import { canonicalTagName } from "../model/studioDocument";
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
  const [lintRules, setLintRules] = useState<LintRulesDocument | null>(null);
  const [translations, setTranslations] = useState<ReadonlyMap<string, TagEntry>>(new Map());
  const [compileTick, setCompileTick] = useState(0);

  const compileReqSeqRef = useRef(0);
  const lastEntityKeyRef = useRef("");
  const knownTagsCacheRef = useRef(new Map<string, TagEntry | null>());

  const hasTarget = Boolean(collection && scene);
  const compiled = hasTarget ? compileState.compiled : EMPTY_COMPILE_OUTPUT;
  const compiling = hasTarget ? compileState.compiling : false;
  const compileError = hasTarget ? compileState.compileError : null;

  const refreshCompile = useCallback(() => {
    setCompileTick((n) => n + 1);
  }, []);

  const loadLintRules = useCallback(async () => {
    try {
      const doc = await callOp("dictionary.lintRules.get", {});
      if (doc && Array.isArray(doc.rules)) {
        setLintRules(doc);
      }
    } catch {
      // Non-fatal if caller lacks studio read grant or dictionary rules are uninitialized.
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void callOp("dictionary.lintRules.get", {})
      .then((doc) => {
        if (!cancelled && doc && Array.isArray(doc.rules)) {
          setLintRules(doc);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    return subscribeEvents((ev) => {
      if (ev.event.kind === "resourceChanged" && ev.domains.includes("dictionary")) {
        void loadLintRules();
        refreshCompile();
      }
    });
  }, [loadLintRules, refreshCompile]);

  useEffect(() => {
    if (!collection || !scene) {
      return;
    }
    const entityKey = `${collection.id}:${scene.id}:${workflowName}:${redactNsfw}:${compileTick}`;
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
  }, [collection, scene, preset, workflowName, redactNsfw, compileTick]);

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
    return [...keys];
  }, [collection, compiled.negativeTokens, compiled.positiveTokens, scene]);

  useEffect(() => {
    const missing = visibleTagKeys.filter((k) => !knownTagsCacheRef.current.has(k));
    if (missing.length === 0) return;
    let cancelled = false;
    void callOp("dictionary.lookup", { tags: missing })
      .then((res) => {
        if (cancelled) return;
        const entries = res?.entries && typeof res.entries === "object" ? res.entries : {};
        for (const key of missing) {
          const hit = entries[key] ?? null;
          knownTagsCacheRef.current.set(key, hit);
        }
        const nextMap = new Map<string, TagEntry>();
        for (const [k, v] of knownTagsCacheRef.current.entries()) {
          if (v) nextMap.set(k, v);
        }
        setTranslations(nextMap);
      })
      .catch(() => {
        // Ignore dictionary lookup errors silently when dictionary corpus is empty in unit tests.
      });
    return () => {
      cancelled = true;
    };
  }, [visibleTagKeys]);

  const saveLintRules = useCallback(
    async (nextDoc: LintRulesDocument) => {
      const updated = await callOp("dictionary.lintRules.update", nextDoc);
      if (updated && Array.isArray(updated.rules)) {
        setLintRules(updated);
      }
      refreshCompile();
      return updated;
    },
    [refreshCompile],
  );

  const whitelistTag = useCallback(
    async (rawTag: string, category?: number, zh?: string) => {
      const tag = canonicalTagName(rawTag) || rawTag.trim();
      if (!tag) return null;
      try {
        const entry = await callOp("dictionary.whitelistTag", {
          tag,
          ...(category !== undefined ? { category } : {}),
          ...(zh ? { zh } : {}),
        });
        knownTagsCacheRef.current.delete(tag);
        refreshCompile();
        return entry;
      } catch (err) {
        onNotifyRef.current(formatWorkbenchErrorMessage(err), "error");
        return null;
      }
    },
    [refreshCompile],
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
    const pos = compiled.positiveTokens.filter((e) => e.layer === "preset" || e.layer === "shared");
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
