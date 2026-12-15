import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ImgHTMLAttributes,
  type ReactNode,
  type RefObject,
} from "react";
import type {
  MediaPolicyMode,
  MediaVariant,
  SafetyLevel,
  SafetyView,
} from "@comfy-workbench/protocol";
import { CheckCircle2, Eye, EyeOff, ShieldAlert, ShieldCheck } from "lucide-react";
import { useI18n } from "@/infra/i18n";
import { mediaUrl } from "@/infra/ipc";
import { useOpMutation } from "@/infra/query";
import { Badge } from "./badge";
import { Button } from "./button";
import { cn } from "./utils";
import "@/styles/ui/media.css";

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
  const toggleShield = useCallback(() => setPolicy((p) => (p === "show" ? "blur" : "show")), []);
  const value = useMemo(() => ({ policy, setPolicy, toggleShield }), [policy, toggleShield]);
  return <SafetyShieldContext.Provider value={value}>{children}</SafetyShieldContext.Provider>;
}

export function useSafetyShield(): SafetyShieldContextValue {
  return useContext(SafetyShieldContext);
}

export type ShieldVisualMode = "none" | "blur" | "blackout";

export function evaluateFailClosedShield(
  safety: SafetyView | null | undefined,
  policy: MediaPolicyMode,
  explicitHint = false,
): {
  readonly level: SafetyLevel;
  readonly requiresShield: boolean;
  readonly mode: ShieldVisualMode;
} {
  const level: SafetyLevel = explicitHint ? "explicit" : safety?.level || "unknown";
  if (policy === "show" || (level === "safe" && !safety?.blurred)) {
    return { level, requiresShield: false, mode: "none" };
  }
  return {
    level,
    requiresShield: true,
    mode: level === "explicit" || policy === "hide" ? "blackout" : "blur",
  };
}

const resizeListeners = new WeakMap<Element, (w: number, h: number) => void>();
let sharedResizeObserver: ResizeObserver | null = null;

function observeMediaSize(el: Element, onSize: (w: number, h: number) => void): () => void {
  if (typeof ResizeObserver === "undefined") return () => {};
  if (!sharedResizeObserver) {
    sharedResizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        resizeListeners.get(entry.target)?.(entry.contentRect.width, entry.contentRect.height);
      }
    });
  }
  resizeListeners.set(el, onSize);
  sharedResizeObserver.observe(el);
  return () => {
    resizeListeners.delete(el);
    sharedResizeObserver?.unobserve(el);
  };
}

const SAFETY_UI = {
  safe: { badge: "nsfw.badge", warning: "nsfw.unknownWarning", variant: "green" },
  unknown: { badge: "nsfw.badgeUnverified", warning: "nsfw.unknownWarning", variant: "outline" },
  questionable: { badge: "nsfw.badgeSensitive", warning: "nsfw.imageWarning", variant: "amber" },
  explicit: { badge: "nsfw.badge", warning: "nsfw.explicitWarning", variant: "red" },
} as const;

const SAFETY_INVALIDATE_DOMAINS = ["vision", "assets", "runs", "studio", "lora"] as const;

export interface ShieldMediaProps {
  readonly sha256?: string;
  readonly safety?: SafetyView | null;
  readonly policy?: MediaPolicyMode;
  readonly explicitHint?: boolean;
  readonly allowReveal?: boolean;
  readonly allowOverride?: boolean;
  readonly showBadge?: boolean;
  readonly presentation?: "compact" | "featured";
}

function useMediaShield(
  ref: RefObject<HTMLElement | null>,
  props: ShieldMediaProps & {
    identityKey: string;
    controlledRevealed?: boolean;
    onToggleReveal?: () => void;
    onQuickMarkSafe?: () => void;
    noticeTestId?: string;
  },
) {
  const { t } = useI18n();
  const { policy: contextPolicy } = useSafetyShield();
  const effectivePolicy = props.policy ?? contextPolicy;
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const overrideMut = useOpMutation("vision.nsfw.setOverride", {
    invalidateDomains: SAFETY_INVALIDATE_DOMAINS,
  });

  const revealed = props.controlledRevealed ?? revealedKey === props.identityKey;
  const evalState = evaluateFailClosedShield(props.safety, effectivePolicy, props.explicitHint);
  const activelyShielded = evalState.requiresShield && !revealed;
  const activeMode: ShieldVisualMode = activelyShielded ? evalState.mode : "none";

  useEffect(() => {
    const el = ref.current;
    if (!el || activeMode !== "blur") return;
    return observeMediaSize(el, (w, h) => {
      if (w > 0 && h > 0) {
        el.style.setProperty(
          "--nsfw-blur",
          `${Math.min(48, Math.max(10, Math.min(w, h) * 0.14)).toFixed(2)}px`,
        );
      }
    });
  }, [ref, activeMode]);

  const toggleReveal =
    props.onToggleReveal ??
    (() => setRevealedKey((p) => (p === props.identityKey ? null : props.identityKey)));
  const presentation = props.presentation ?? "compact";
  const allowReveal = props.allowReveal ?? true;
  const meta = SAFETY_UI[evalState.level];
  const canMarkSafe = Boolean(
    props.onQuickMarkSafe ||
    (props.allowOverride && props.sha256 && !props.sha256.startsWith("preview:")),
  );

  const overlay = (
    <>
      {activelyShielded && presentation === "featured" ? (
        <div
          data-testid={props.noticeTestId ?? "safe-media-shield"}
          className={cn(
            "safe-media__notice",
            evalState.mode === "blackout"
              ? "safe-media__notice--blackout"
              : "safe-media__notice--blur",
          )}
        >
          <ShieldAlert
            className={cn(
              "h-6 w-6",
              evalState.level === "explicit"
                ? "text-[var(--geist-red)]"
                : "text-[var(--geist-amber)]",
            )}
            aria-hidden="true"
          />
          <Badge variant={meta.variant}>{t(meta.badge)}</Badge>
          <p className="max-w-md text-xs text-[var(--fg-secondary)]">{t(meta.warning)}</p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            {allowReveal ? (
              <Button
                size="sm"
                variant="secondary"
                onClick={(e) => {
                  e.stopPropagation();
                  toggleReveal();
                }}
              >
                <Eye className="h-3.5 w-3.5" />
                <span>{t("nsfw.reveal")}</span>
              </Button>
            ) : null}
            {canMarkSafe ? (
              <Button
                size="sm"
                variant="outline"
                disabled={overrideMut.isPending}
                onClick={(e) => {
                  e.stopPropagation();
                  if (props.onQuickMarkSafe) return props.onQuickMarkSafe();
                  if (!props.sha256 || props.sha256.startsWith("preview:")) return;
                  overrideMut.mutate({ sha256: props.sha256, level: "safe" });
                }}
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>{t("nsfw.alwaysAllow")}</span>
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {activelyShielded && (props.showBadge ?? true) && presentation === "compact" ? (
        <span className="safe-media__badge">{t(meta.badge)}</span>
      ) : null}
      {allowReveal && evalState.requiresShield && (presentation === "compact" || revealed) ? (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            toggleReveal();
          }}
          aria-label={revealed ? t("nsfw.rehide") : t("nsfw.reveal")}
          title={revealed ? t("nsfw.rehide") : t("nsfw.reveal")}
          className={
            presentation === "compact" ? "safe-media__toggle--tile" : "safe-media__toggle--stage"
          }
        >
          {revealed ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
          {presentation === "featured" ? <span>{t("nsfw.hideShort")}</span> : null}
        </button>
      ) : null}
    </>
  );

  const containerProps = {
    "data-safety-level": evalState.level,
    "data-safety-policy": effectivePolicy,
    "data-safety-mode": activeMode,
    "data-safety-presentation": presentation,
    "data-safety-shielded": activelyShielded ? "true" : "false",
  };

  return { activeMode, overlay, containerProps };
}

export function resolveSafeMediaSrc(
  src: string | undefined,
  sha256: string | undefined,
  variant: MediaVariant | "original" | "preview" = "thumb",
  cacheKey?: string | number,
): string {
  if (src)
    return src.startsWith("preview:") || src.startsWith("/_wb/media/preview/")
      ? mediaUrl("preview", src, cacheKey)
      : src;
  return sha256 ? mediaUrl(variant, sha256, cacheKey) : "";
}

export interface SafeImageProps
  extends ShieldMediaProps, Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> {
  readonly src?: string;
  readonly variant?: MediaVariant | "original" | "preview";
  readonly cacheKey?: string | number;
  readonly wrapperClassName?: string;
}

export function SafeImage({
  src,
  sha256,
  variant = "thumb",
  cacheKey,
  safety,
  policy,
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
  const frameRef = useRef<HTMLDivElement>(null);
  const resolvedSrc = resolveSafeMediaSrc(src, sha256, variant, cacheKey);
  const s = useMediaShield(frameRef, {
    sha256,
    safety,
    policy,
    explicitHint,
    allowReveal,
    allowOverride,
    showBadge,
    presentation,
    identityKey: `${resolvedSrc}|${sha256 ?? ""}|${safety?.level ?? "unknown"}|${policy ?? ""}`,
  });

  return (
    <div
      ref={frameRef}
      data-testid="safe-image"
      {...s.containerProps}
      className={cn("safe-media", wrapperClassName ?? "h-full w-full")}
    >
      {s.activeMode !== "blackout" ? (
        <img
          {...imgProps}
          src={resolvedSrc}
          alt={alt}
          className={cn(
            "motion-image block h-full w-full object-cover",
            s.activeMode === "blur" && "safe-media__content--blur pointer-events-none select-none",
            className,
          )}
        />
      ) : (
        <div data-testid="safe-image-hidden-placeholder" className="safe-media__blackout" />
      )}
      {s.overlay}
    </div>
  );
}

export interface SafeMediaFrameProps extends ShieldMediaProps {
  readonly revealed?: boolean;
  readonly onToggleReveal?: () => void;
  readonly onQuickMarkSafe?: () => void;
  readonly topRightActions?: ReactNode;
  readonly noticeTestId?: string;
  readonly className?: string;
  readonly contentClassName?: string;
  readonly style?: CSSProperties;
  readonly children: ReactNode;
}

export function SafeMediaFrame({
  sha256,
  safety,
  policy,
  explicitHint = false,
  allowReveal = true,
  allowOverride = false,
  showBadge = true,
  presentation = "featured",
  revealed,
  onToggleReveal,
  onQuickMarkSafe,
  topRightActions,
  noticeTestId,
  className,
  contentClassName,
  style,
  children,
}: SafeMediaFrameProps) {
  const frameRef = useRef<HTMLDivElement>(null);
  const s = useMediaShield(frameRef, {
    sha256,
    safety,
    policy,
    explicitHint,
    allowReveal,
    allowOverride,
    showBadge,
    presentation,
    identityKey: `${sha256 ?? ""}|${safety?.level ?? "unknown"}`,
    controlledRevealed: revealed,
    onToggleReveal,
    onQuickMarkSafe,
    noticeTestId,
  });

  return (
    <div ref={frameRef} {...s.containerProps} style={style} className={cn("safe-media", className)}>
      {topRightActions ? <div className="safe-media__top-right">{topRightActions}</div> : null}
      <div
        className={cn(
          "flex h-full w-full items-center justify-center",
          s.activeMode === "blur" && "safe-media__content--blur pointer-events-none select-none",
          s.activeMode === "blackout" && "safe-media__content--blackout",
          contentClassName,
        )}
      >
        {children}
      </div>
      {s.overlay}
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
      {shieldActive ? (
        <ShieldCheck className="h-3.5 w-3.5 text-[var(--geist-green)]" aria-hidden="true" />
      ) : (
        <ShieldAlert className="h-3.5 w-3.5 text-[var(--geist-amber)]" aria-hidden="true" />
      )}
      <span>{t(shieldActive ? "nsfw.shieldOnLabel" : "nsfw.shieldOffLabel")}</span>
    </button>
  );
}
