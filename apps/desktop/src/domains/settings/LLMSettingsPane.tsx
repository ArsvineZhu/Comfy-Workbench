import { useState } from "react";
import { AlertCircle, CheckCircle2, Sparkles } from "lucide-react";
import { useI18n } from "@/infra/i18n";
import { useOpMutation, useOpQuery } from "@/infra/query";
import { Button, ErrorCard, Input, Switch } from "@/ui";

const DEFAULT_LLM_MODEL = "gpt-4o-mini";
const DEFAULT_LLM_TIMEOUT_SECONDS = 12;
const DEFAULT_LLM_TEMPERATURE = 0.2;

interface LLMDraftOverrides {
  readonly enabled?: boolean;
  readonly endpoint?: string;
  readonly model?: string;
  readonly timeoutSeconds?: number;
  readonly temperature?: number;
}

interface LLMTestFeedback {
  readonly ok: boolean;
  readonly message: string;
}

export function LLMSettingsPane() {
  const { t } = useI18n();
  const llmQuery = useOpQuery("llm.settings.get");
  const updateMut = useOpMutation("llm.settings.update", {
    invalidateDomains: ["config", "workflows"],
  });
  const testMut = useOpMutation("llm.testConnection");
  const cur = llmQuery.data;

  const [overrides, setOverrides] = useState<LLMDraftOverrides>({});
  const [actionUi, setActionUi] = useState<{
    readonly apiKeyDraft: string;
    readonly testFeedback: LLMTestFeedback | null;
  }>({
    apiKeyDraft: "",
    testFeedback: null,
  });

  const enabled = overrides.enabled ?? cur?.enabled ?? false;
  const endpoint = overrides.endpoint ?? cur?.endpoint ?? "";
  const model = overrides.model ?? (cur?.model?.trim() ? cur.model : DEFAULT_LLM_MODEL);
  const timeoutSeconds =
    overrides.timeoutSeconds ??
    (typeof cur?.timeoutSeconds === "number" && cur.timeoutSeconds > 0
      ? cur.timeoutSeconds
      : DEFAULT_LLM_TIMEOUT_SECONDS);
  const temperature = overrides.temperature ?? cur?.temperature ?? DEFAULT_LLM_TEMPERATURE;

  const handleSave = () => {
    const trimmedKey = actionUi.apiKeyDraft.trim();
    setActionUi({ apiKeyDraft: "", testFeedback: null });
    updateMut.mutate(
      {
        enabled,
        endpoint,
        model,
        timeoutSeconds,
        temperature,
        ...(trimmedKey ? { apiKey: trimmedKey } : {}),
      },
      { onSuccess: () => setOverrides({}) },
    );
  };

  const handleTest = async () => {
    setActionUi((prev) => ({ ...prev, testFeedback: null }));
    try {
      const res = await testMut.mutateAsync({
        endpoint: endpoint || undefined,
        model: model || undefined,
        apiKey: actionUi.apiKeyDraft.trim() || undefined,
      });
      setActionUi((prev) => ({
        ...prev,
        testFeedback: res.ok
          ? { ok: true, message: t("llm.testOk", { model: res.model }) }
          : { ok: false, message: t("llm.testFail") },
      }));
    } catch {
      setActionUi((prev) => ({
        ...prev,
        testFeedback: { ok: false, message: t("llm.testFail") },
      }));
    }
  };

  return (
    <div className="space-y-4">
      {llmQuery.error ? <ErrorCard error={llmQuery.error} /> : null}
      {updateMut.error ? <ErrorCard error={updateMut.error} /> : null}
      <div className="settings-row">
        <div className="settings-row__meta">
          <span className="text-xs font-medium">{t("llm.enabled")}</span>
        </div>
        <Switch
          aria-label={t("llm.enabled")}
          checked={enabled}
          onCheckedChange={(next) => setOverrides((prev) => ({ ...prev, enabled: next }))}
        />
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-xs">
          <span className="text-[var(--fg-secondary)]">{t("llm.endpoint")}</span>
          <Input
            id="llm-endpoint-input"
            value={endpoint}
            onChange={(e) => setOverrides((prev) => ({ ...prev, endpoint: e.target.value }))}
          />
        </label>
        <label className="space-y-1 text-xs">
          <span className="text-[var(--fg-secondary)]">{t("llm.model")}</span>
          <Input
            id="llm-model-input"
            value={model}
            onChange={(e) => setOverrides((prev) => ({ ...prev, model: e.target.value }))}
          />
        </label>
        <label className="space-y-1 text-xs">
          <span className="text-[var(--fg-secondary)]">{t("llm.timeoutSeconds")}</span>
          <div className="settings-compound-control">
            <Input
              id="llm-timeout-input"
              type="number"
              min={1}
              max={300}
              value={String(timeoutSeconds)}
              onChange={(e) => {
                const parsed = Number.parseInt(e.target.value, 10);
                setOverrides((prev) => ({
                  ...prev,
                  timeoutSeconds:
                    Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_LLM_TIMEOUT_SECONDS,
                }));
              }}
            />
            <span className="settings-unit-tag">{t("cfg.unit.s")}</span>
          </div>
        </label>
        <label className="space-y-1 text-xs">
          <span className="text-[var(--fg-secondary)]">{t("llm.temperature")}</span>
          <Input
            id="llm-temp-input"
            type="number"
            step="0.05"
            min={0}
            max={2}
            value={String(temperature)}
            onChange={(e) => {
              const parsed = Number.parseFloat(e.target.value);
              setOverrides((prev) => ({
                ...prev,
                temperature: Number.isFinite(parsed) ? parsed : DEFAULT_LLM_TEMPERATURE,
              }));
            }}
          />
        </label>
      </div>
      <div className="space-y-1 text-xs">
        <div className="flex items-center justify-between">
          <span className="text-[var(--fg-secondary)]">{t("llm.apiKey")}</span>
          {cur?.hasApiKey ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={updateMut.isPending}
              onClick={() => updateMut.mutate({ clearApiKey: true })}
            >
              {t("llm.clearApiKey")}
            </Button>
          ) : null}
        </div>
        <Input
          id="llm-apikey-input"
          type="password"
          value={actionUi.apiKeyDraft}
          onChange={(e) => setActionUi((prev) => ({ ...prev, apiKeyDraft: e.target.value }))}
          placeholder={
            cur?.hasApiKey ? t("llm.apiKeySavedPlaceholder") : t("llm.apiKeyEmptyPlaceholder")
          }
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={testMut.isPending}
            onClick={() => void handleTest()}
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>{t("llm.testConnection")}</span>
          </Button>
          {actionUi.testFeedback ? (
            <span
              data-testid="llm-test-feedback"
              data-status={actionUi.testFeedback.ok ? "ok" : "error"}
              className={
                actionUi.testFeedback.ok
                  ? "inline-flex items-center gap-1 text-xs text-[var(--fg-secondary)]"
                  : "inline-flex items-center gap-1 text-xs text-[var(--geist-red)]"
              }
            >
              {actionUi.testFeedback.ok ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-[var(--geist-green)]" />
              ) : (
                <AlertCircle className="h-3.5 w-3.5 text-[var(--geist-red)]" />
              )}
              <span>{actionUi.testFeedback.message}</span>
            </span>
          ) : null}
        </div>
        <Button size="sm" variant="primary" disabled={updateMut.isPending} onClick={handleSave}>
          {t("llm.save")}
        </Button>
      </div>
    </div>
  );
}
