import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Eye, EyeOff, ShieldAlert, ShieldCheck } from "lucide-react";
import { useNsfwGuard, useNsfwVerdict } from "@/hooks/useNsfwGuard";
import { useI18n } from "@/i18n";
import {
  type NsfwCheckItem,
  type NsfwVerdict,
  hasExplicitPromptTags,
  shouldSupersedeNsfwVerdict,
} from "@/lib/nsfw";
import { cn } from "@/lib/utils";
import { observeNsfwBlur } from "@/lib/nsfwBlur";
import "./NsfwShieldToggle.css";
import "./SafeImage.css";

interface SafeMediaBaseProps {
  nsfwKey?: string;
  check?: NsfwCheckItem;
  knownVerdict?: NsfwVerdict | null;
  explicitHint?: boolean;
  promptHint?: string;
  showBadge?: boolean;
  allowReveal?: boolean;
  presentation?: "compact" | "featured";
}

function useBlurSizing(ref: RefObject<HTMLElement | null>, active: boolean, key: string | undefined, nested: boolean) {
  useLayoutEffect(() => {
    const filtered = ref.current;
    if (!active || !filtered) return;
    const media = nested ? filtered.querySelector("img, canvas") ?? filtered : filtered;
    return observeNsfwBlur(media, filtered);
  }, [active, key, nested, ref]);
}

function useResolvedNsfwBlur(props: SafeMediaBaseProps, shouldRequestCheck = true) {
  const { blurEnabled, store } = useNsfwGuard();
  const [revealed, setRevealed] = useState(false);

  const key = props.nsfwKey ?? props.check?.id ?? "";
  const known = props.knownVerdict ?? undefined;
  const cached = useNsfwVerdict(key);
  const verdict =
    cached && known
      ? shouldSupersedeNsfwVerdict(known, cached)
        ? cached
        : known
      : (known ?? cached);

  useEffect(() => {
    if (key && known) {
      store.seedVerdict(key, known);
    }
  }, [key, known, store]);

  useEffect(() => {
    setRevealed(false);
  }, [key]);

  const checkId = props.check?.id;
  const checkSha256 = props.check?.sha256;
  const checkScope = props.check?.scope;
  const checkPath = props.check?.path;
  const checkRemote = props.check?.remote;
  const checkModelKind = props.check?.modelKind;
  const checkModelPath = props.check?.modelPath;
  const checkPromptText = props.check?.promptText;
  const checkImageOnly = props.check?.imageOnly;

  useEffect(() => {
    if (shouldRequestCheck && !known && !cached && checkId && key && !props.explicitHint) {
      store.requestCheck({
        id: checkId,
        ...(checkSha256 ? { sha256: checkSha256 } : {}),
        ...(checkScope ? { scope: checkScope } : {}),
        ...(checkPath ? { path: checkPath } : {}),
        ...(checkRemote ? { remote: checkRemote } : {}),
        ...(checkModelKind ? { modelKind: checkModelKind } : {}),
        ...(checkModelPath ? { modelPath: checkModelPath } : {}),
        ...(checkPromptText ? { promptText: checkPromptText } : {}),
        ...(checkImageOnly ? { imageOnly: true } : {}),
      });
    }
  }, [
    cached,
    checkId,
    checkImageOnly,
    checkModelKind,
    checkModelPath,
    checkPath,
    checkPromptText,
    checkRemote,
    checkScope,
    checkSha256,
    key,
    known,
    props.explicitHint,
    shouldRequestCheck,
    store,
  ]);

  const promptExplicit = props.promptHint ? hasExplicitPromptTags(props.promptHint) : false;
  const explicit = Boolean(props.explicitHint || promptExplicit || verdict?.isNsfw);
  const checking = Boolean(!explicit && !verdict && checkId && blurEnabled && !revealed);
  const shouldBlur = Boolean(blurEnabled && !revealed && (explicit || checking));

  return {
    explicit,
    checking,
    shouldBlur,
    revealed,
    toggleReveal: () => setRevealed((v) => !v),
    blurEnabled,
  };
}

function SafeMediaOverlay({ state, showBadge, allowReveal, presentation, frame }: {
  state: ReturnType<typeof useResolvedNsfwBlur>;
  showBadge: boolean;
  allowReveal: boolean;
  presentation: "compact" | "featured";
  frame: boolean;
}) {
  const { t } = useI18n();
  const descriptionId = useId();
  const featured = presentation === "featured" && state.blurEnabled && state.explicit;
  const revealButton = useRef<HTMLButtonElement>(null);
  const rehideButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useLayoutEffect(() => {
    if (restoreFocus.current) {
      (state.revealed ? rehideButton.current : revealButton.current)?.focus();
      restoreFocus.current = false;
    }
  }, [state.revealed]);
  const toggle = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    restoreFocus.current = featured && document.activeElement === event.currentTarget;
    state.toggleReveal();
  };
  return (
    <>
      {featured ? (
        <div className="safe-media__notice" data-visible={state.shouldBlur} inert={!state.shouldBlur}
          aria-hidden={!state.shouldBlur}>
          <div className="safe-media__notice-content">
            <ShieldAlert aria-hidden="true" className="safe-media__notice-icon" />
            <span id={descriptionId} className="safe-media__notice-title">{t("nsfw.imageWarning")}</span>
            {allowReveal ? (
              <button ref={revealButton} type="button" className="safe-media__notice-button" aria-describedby={descriptionId}
                onClick={toggle}>
                {t("nsfw.showShort")}
              </button>
            ) : null}
          </div>
        </div>
      ) : showBadge && state.shouldBlur && state.explicit ? (
        <span className={cn("safe-media__badge", frame && "safe-media__badge--frame")}>{t("nsfw.badge")}</span>
      ) : null}
      {allowReveal && state.blurEnabled && state.explicit && (!featured || state.revealed) ? (
        <button ref={rehideButton} type="button" onClick={toggle}
          aria-label={state.revealed ? t("nsfw.rehide") : t("nsfw.reveal")}
          title={state.revealed ? t("nsfw.rehide") : t("nsfw.reveal")}
          className={cn("safe-media__toggle", frame && "safe-media__toggle--frame")}>
          {state.revealed ? <EyeOff /> : <Eye />}
          {frame ? <span>{state.revealed ? t("nsfw.hideShort") : t("nsfw.showShort")}</span> : null}
        </button>
      ) : null}
    </>
  );
}

export function SafeImage({
  nsfwKey,
  check,
  knownVerdict,
  explicitHint,
  promptHint,
  showBadge = true,
  allowReveal = false,
  presentation = "compact",
  className,
  wrapperClassName,
  alt,
  onLoad,
  onError,
  ...imgProps
}: SafeMediaBaseProps &
  React.ImgHTMLAttributes<HTMLImageElement> & {
    wrapperClassName?: string;
  }) {
  const [loadedSource, setLoadedSource] = useState<string>();
  const [failedSource, setFailedSource] = useState<string>();
  const imageSource = imgProps.src ?? imgProps.srcSet;
  const imageReady = !imageSource || loadedSource === imageSource || failedSource === imageSource;
  const waitForImage = imgProps.loading === "lazy" && loadedSource !== imageSource;
  const state = useResolvedNsfwBlur({
    nsfwKey,
    check,
    knownVerdict,
    explicitHint,
    promptHint,
  }, !waitForImage);
  const imageRef = useRef<HTMLImageElement>(null);
  useBlurSizing(imageRef, state.shouldBlur, nsfwKey ?? imageSource, false);
  const handleLoad: React.ReactEventHandler<HTMLImageElement> = (event) => {
    setLoadedSource(imageSource);
    onLoad?.(event);
  };
  const handleError: React.ReactEventHandler<HTMLImageElement> = (event) => {
    setFailedSource(imageSource);
    onError?.(event);
  };

  const needsOverlay = state.explicit || state.checking || state.revealed;
  if (!needsOverlay && !wrapperClassName) {
    return <img {...imgProps} ref={imageRef} alt={alt} className={cn("motion-image", className)} data-image-loaded={imageReady} onLoad={handleLoad} onError={handleError} />;
  }

  return (
    <div className={cn("relative overflow-hidden", wrapperClassName ?? "h-full w-full")}>
      <img
        {...imgProps}
        ref={imageRef}
        alt={alt}
        onLoad={handleLoad}
        onError={handleError}
        data-image-loaded={imageReady}
        className={cn(
          className,
          "motion-image safe-media__content safe-media__content--image",
          state.shouldBlur && (state.explicit ? "safe-media__content--explicit" : "safe-media__content--checking"),
        )}
      />
      <SafeMediaOverlay state={state} showBadge={showBadge} allowReveal={allowReveal} presentation={presentation} frame={false} />
    </div>
  );
}

export function SafeMediaFrame({
  nsfwKey,
  check,
  knownVerdict,
  explicitHint,
  promptHint,
  showBadge = true,
  allowReveal = true,
  presentation = "compact",
  className,
  children,
}: SafeMediaBaseProps & {
  className?: string;
  children: React.ReactNode;
}) {
  const state = useResolvedNsfwBlur({
    nsfwKey,
    check,
    knownVerdict,
    explicitHint,
    promptHint,
  });
  const contentRef = useRef<HTMLDivElement>(null);
  useBlurSizing(contentRef, state.shouldBlur, nsfwKey, true);

  return (
    <div className={cn("relative overflow-hidden", className)}>
      <div
        ref={contentRef}
        className={cn(
          "safe-media__content h-full w-full transition-[filter,transform] duration-150",
          state.shouldBlur && (state.explicit ? "safe-media__content--explicit pointer-events-none" : "safe-media__content--checking"),
        )}
      >
        {children}
      </div>
      <SafeMediaOverlay state={state} showBadge={showBadge} allowReveal={allowReveal} presentation={presentation} frame />
    </div>
  );
}

export function NsfwShieldToggle() {
  const { t } = useI18n();
  const { blurEnabled, toggleBlur } = useNsfwGuard();
  return (
    <div className="nsfw-shield">
      <button
        type="button"
        onClick={toggleBlur}
        aria-label={t("nsfw.visibility")}
        aria-pressed={!blurEnabled}
        title={blurEnabled ? t("nsfw.shieldOnTip") : t("nsfw.shieldOffTip")}
        className="nsfw-shield__button"
      >
        <span aria-hidden="true" className="nsfw-shield__icon">
          {blurEnabled ? <ShieldCheck className="h-3.5 w-3.5" /> : <ShieldAlert className="h-3.5 w-3.5" />}
        </span>
        <span aria-hidden="true" className="nsfw-shield__label">
          <span className="nsfw-shield__text">
            {t(blurEnabled ? "nsfw.shieldOnLabel" : "nsfw.shieldOffLabel")}
          </span>
        </span>
      </button>
    </div>
  );
}
