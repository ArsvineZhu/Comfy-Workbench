import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ImgHTMLAttributes,
  type ReactNode,
} from "react";
import type { MediaPolicyMode, MediaVariant, SafetyLevel, SafetyView } from "@comfy-workbench/protocol";
import { CheckCircle2, Eye, EyeOff, ShieldAlert, ShieldCheck } from "lucide-react";
import { useI18n } from "@/infra/i18n";
import { callOp, mediaUrl } from "@/infra/ipc";
import { cn } from "./utils";

export interface SafetyShieldContextValue {
  readonly policy: MediaPolicyMode;
  readonly setPolicy: (policy: MediaPolicyMode) => void;
  readonly toggleShield: () => void;
}

const SafetyShieldContext = createContext<SafetyShieldContextValue>({
  policy: "blur",
  setPolicy: () => {},
  toggleShield: () => {},
});

export function SafetyShieldProvider({
  initialPolicy = "blur",
  children,
}: {
  initialPolicy?: MediaPolicyMode;
  children: ReactNode;
}) {
  const [policy, setPolicy] = useState<MediaPolicyMode>(initialPolicy);
  const toggleShield = useCallback(() => setPolicy((prev) => (prev === "show" ? "blur" : "show")), []);
  const value = useMemo(() => ({ policy, setPolicy, toggleShield }), [policy, toggleShield]);
  return <SafetyShieldContext.Provider value={value}>{children}</SafetyShieldContext.Provider>;
}

export function useSafetyShield(): SafetyShieldContextValue {
  return useContext(SafetyShieldContext);
}

export function evaluateFailClosedShield(
  safety: SafetyView | null | undefined,
  policy: MediaPolicyMode,
  explicitHint = false,
): { readonly level: SafetyLevel; readonly requiresShield: boolean; readonly mode: "none" | "blur" | "hide" } {
  const level: SafetyLevel = explicitHint ? "explicit" : (safety?.level ?? "unknown");
  if (policy === "show") return { level, requiresShield: false, mode: "none" };
  const requiresShield = level !== "safe" || Boolean(safety?.blurred);
  if (!requiresShield) return { level, requiresShield: false, mode: "none" };
  return { level, requiresShield: true, mode: policy === "hide" ? "hide" : "blur" };
}

export interface SafeImageProps extends Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> {
  readonly src?: string;
  readonly sha256?: string;
  readonly variant?: MediaVariant | "original";
  readonly cacheKey?: string | number;
  readonly safety?: SafetyView | null;
  readonly policy?: MediaPolicyMode;
  readonly explicitHint?: boolean;
  readonly allowReveal?: boolean;
  readonly allowOverride?: boolean;
  readonly showBadge?: boolean;
  readonly presentation?: "compact" | "featured";
  readonly wrapperClassName?: string;
}

export function SafeImage({
  src,
  sha256,
  variant = "thumb",
  cacheKey,
  safety,
  policy: policyOverride,
  explicitHint = false,
  allowReveal = true,
  allowOverride = false,
  showBadge = true,
  presentation = "compact",
  className,
  wrapperClassName,
  alt = "",
  ...imgProps
}: SafeImageProps) {
  const { t } = useI18n();
  const { policy: contextPolicy } = useSafetyShield();
  const effectivePolicy = policyOverride ?? contextPolicy;
  const resolvedSrc = src ?? (sha256 ? mediaUrl(variant, sha256, cacheKey) : "");
  const shieldIdentityKey = `${resolvedSrc}|${sha256 ?? ""}|${safety?.level ?? "unknown"}|${effectivePolicy}`;
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [overridePending, setOverridePending] = useState(false);

  const revealed = revealedKey === shieldIdentityKey;
  const evalState = evaluateFailClosedShield(safety, effectivePolicy, explicitHint);
  const activelyShielded = evalState.requiresShield && !revealed;
  const isHidden = activelyShielded && evalState.mode === "hide";
  const isBlurred = activelyShielded && evalState.mode === "blur";
  const badgeText = evalState.level === "unknown" ? "UNVERIFIED" : evalState.level === "questionable" ? "SENSITIVE" : t("nsfw.badge");

  return (
    <div
      data-testid="safe-image"
      data-safety-level={evalState.level}
      data-safety-policy={effectivePolicy}
      data-safety-shielded={activelyShielded ? "true" : "false"}
      className={cn("relative overflow-hidden", wrapperClassName ?? "h-full w-full")}
    >
      {!isHidden ? (
        <img
          {...imgProps}
          src={resolvedSrc}
          alt={alt}
          className={cn("motion-image block h-full w-full object-cover", isBlurred && "safe-media__content--shielded pointer-events-none select-none", className)}
        />
      ) : (
        <div data-testid="safe-image-hidden-placeholder" className="flex h-full min-h-24 w-full items-center justify-center bg-[var(--bg-elevated)] p-3 text-xs text-[var(--fg-muted)]" />
      )}

      {activelyShielded && presentation === "featured" ? (
        <div className="safe-media__notice">
          <div className="flex flex-col items-center gap-2">
            <ShieldAlert className="h-5 w-5 text-[var(--geist-amber)]" aria-hidden="true" />
            <span className="text-xs font-medium">{evalState.level === "unknown" ? t("nsfw.unknownWarning") : t("nsfw.imageWarning")}</span>
            <div className="flex items-center gap-2">
              {allowReveal ? (
                <button type="button" onClick={(e) => { e.stopPropagation(); setRevealedKey(shieldIdentityKey); }} className="rounded-full border border-white/40 bg-black/40 px-3 py-1 text-xs font-medium text-white hover:bg-white/15">
                  {t("nsfw.showShort")}
                </button>
              ) : null}
              {allowOverride && sha256 ? (
                <button type="button" disabled={overridePending} onClick={(e) => { e.stopPropagation(); void (async () => { setOverridePending(true); try { await callOp("vision.nsfw.setOverride", { sha256, level: "safe" }); } finally { setOverridePending(false); } })(); }} className="inline-flex items-center gap-1 rounded-full border border-white/30 bg-black/40 px-2.5 py-1 text-xs text-white hover:bg-white/15">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  <span>{t("nsfw.alwaysAllow")}</span>
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {activelyShielded && showBadge && presentation === "compact" ? <span className="safe-media__badge">{badgeText}</span> : null}

      {allowReveal && evalState.requiresShield && (presentation === "compact" || revealed) ? (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setRevealedKey((prev) => (prev === shieldIdentityKey ? null : shieldIdentityKey));
          }}
          aria-label={revealed ? t("nsfw.rehide") : t("nsfw.reveal")}
          title={revealed ? t("nsfw.rehide") : t("nsfw.reveal")}
          className="safe-media__toggle"
        >
          {revealed ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
        </button>
      ) : null}
    </div>
  );
}

export function SafeMediaFrame({
  safety,
  policy,
  explicitHint = false,
  allowReveal = true,
  className,
  children,
}: {
  safety?: SafetyView | null;
  policy?: MediaPolicyMode;
  explicitHint?: boolean;
  allowReveal?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const { policy: contextPolicy } = useSafetyShield();
  const [revealed, setRevealed] = useState(false);
  const evalState = evaluateFailClosedShield(safety, policy ?? contextPolicy, explicitHint);
  const shielded = evalState.requiresShield && !revealed;
  return (
    <div data-safety-level={evalState.level} data-safety-shielded={shielded ? "true" : "false"} className={cn("relative overflow-hidden", className)}>
      <div className={cn("h-full w-full", shielded && (evalState.mode === "hide" ? "safe-media__content--hidden" : "safe-media__content--shielded pointer-events-none"))}>
        {children}
      </div>
      {allowReveal && evalState.requiresShield ? (
        <button type="button" onClick={() => setRevealed((v) => !v)} aria-label={revealed ? t("nsfw.rehide") : t("nsfw.reveal")} className="safe-media__toggle">
          {revealed ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
        </button>
      ) : null}
    </div>
  );
}

export function NsfwShieldToggle() {
  const { t } = useI18n();
  const { policy, toggleShield } = useSafetyShield();
  const shieldActive = policy !== "show";
  return (
    <button
      type="button"
      onClick={toggleShield}
      aria-label={t("nsfw.visibility")}
      aria-pressed={!shieldActive}
      title={shieldActive ? t("nsfw.shieldOnTip") : t("nsfw.shieldOffTip")}
      className="nsfw-shield__button"
    >
      {shieldActive ? <ShieldCheck className="h-3.5 w-3.5 text-[var(--geist-green)]" aria-hidden="true" /> : <ShieldAlert className="h-3.5 w-3.5 text-[var(--geist-amber)]" aria-hidden="true" />}
      <span>{t(shieldActive ? "nsfw.shieldOnLabel" : "nsfw.shieldOffLabel")}</span>
    </button>
  );
}
