import { useEffect, useState } from "react";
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

interface SafeMediaBaseProps {
  nsfwKey?: string;
  check?: NsfwCheckItem;
  knownVerdict?: NsfwVerdict | null;
  explicitHint?: boolean;
  promptHint?: string;
  showBadge?: boolean;
  allowReveal?: boolean;
}

function useResolvedNsfwBlur(props: SafeMediaBaseProps) {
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
  const checkModelKind = props.check?.modelKind;
  const checkModelPath = props.check?.modelPath;
  const checkPromptText = props.check?.promptText;
  const checkImageOnly = props.check?.imageOnly;

  useEffect(() => {
    if (!known && !cached && checkId && key && !props.explicitHint) {
      store.requestCheck({
        id: checkId,
        ...(checkSha256 ? { sha256: checkSha256 } : {}),
        ...(checkScope ? { scope: checkScope } : {}),
        ...(checkPath ? { path: checkPath } : {}),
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
    checkScope,
    checkSha256,
    key,
    known,
    props.explicitHint,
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

export function SafeImage({
  nsfwKey,
  check,
  knownVerdict,
  explicitHint,
  promptHint,
  showBadge = true,
  allowReveal = false,
  className,
  wrapperClassName,
  alt,
  ...imgProps
}: SafeMediaBaseProps &
  React.ImgHTMLAttributes<HTMLImageElement> & {
    wrapperClassName?: string;
  }) {
  const { t } = useI18n();
  const state = useResolvedNsfwBlur({
    nsfwKey,
    check,
    knownVerdict,
    explicitHint,
    promptHint,
  });

  const needsOverlay = state.explicit || state.checking || state.revealed;
  if (!needsOverlay && !wrapperClassName) {
    return <img {...imgProps} alt={alt} className={className} />;
  }

  return (
    <div className={cn("relative overflow-hidden", wrapperClassName ?? "h-full w-full")}>
      <img
        {...imgProps}
        alt={alt}
        className={cn(
          className,
          "transition-[filter,transform] duration-150",
          state.shouldBlur && (state.explicit ? "blur-xl scale-105" : "blur-sm scale-105"),
        )}
      />
      {showBadge && state.shouldBlur && state.explicit ? (
        <span className="pointer-events-none absolute left-1.5 bottom-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-white backdrop-blur-xs">
          {t("nsfw.badge")}
        </span>
      ) : null}
      {allowReveal && state.blurEnabled && state.explicit ? (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            state.toggleReveal();
          }}
          aria-label={state.revealed ? t("nsfw.rehide") : t("nsfw.reveal")}
          title={state.revealed ? t("nsfw.rehide") : t("nsfw.reveal")}
          className="absolute right-1.5 bottom-1.5 z-10 inline-flex h-6 w-6 items-center justify-center rounded-full bg-black/65 text-white/90 hover:bg-black/85 hover:text-white cursor-pointer backdrop-blur-xs"
        >
          {state.revealed ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
        </button>
      ) : null}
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
  className,
  children,
}: SafeMediaBaseProps & {
  className?: string;
  children: React.ReactNode;
}) {
  const { t } = useI18n();
  const state = useResolvedNsfwBlur({
    nsfwKey,
    check,
    knownVerdict,
    explicitHint,
    promptHint,
  });

  return (
    <div className={cn("relative overflow-hidden", className)}>
      <div
        className={cn(
          "h-full w-full transition-[filter,transform] duration-150",
          state.shouldBlur && (state.explicit ? "blur-xl scale-105 pointer-events-none" : "blur-sm"),
        )}
      >
        {children}
      </div>
      {showBadge && state.shouldBlur && state.explicit ? (
        <span className="pointer-events-none absolute left-2 bottom-2 z-10 rounded bg-black/75 px-2 py-0.5 text-[10px] font-semibold text-white backdrop-blur-xs">
          {t("nsfw.badge")}
        </span>
      ) : null}
      {allowReveal && state.blurEnabled && state.explicit ? (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            state.toggleReveal();
          }}
          aria-label={state.revealed ? t("nsfw.rehide") : t("nsfw.reveal")}
          title={state.revealed ? t("nsfw.rehide") : t("nsfw.reveal")}
          className="absolute right-2 bottom-2 z-20 inline-flex items-center gap-1 rounded-full bg-black/70 px-2.5 py-1 text-[10px] font-medium text-white/95 hover:bg-black/85 cursor-pointer backdrop-blur-xs"
        >
          {state.revealed ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
          <span>{state.revealed ? t("nsfw.hideShort") : t("nsfw.showShort")}</span>
        </button>
      ) : null}
    </div>
  );
}

export function NsfwShieldToggle() {
  const { t } = useI18n();
  const { blurEnabled, toggleBlur } = useNsfwGuard();
  return (
    <div className="relative h-7 w-7 shrink-0">
      <button
        type="button"
        onClick={toggleBlur}
        aria-label={t("nsfw.visibility")}
        aria-pressed={!blurEnabled}
        title={blurEnabled ? t("nsfw.shieldOnTip") : t("nsfw.shieldOffTip")}
        className={cn(
          "group absolute top-0 left-0 z-10 flex h-7 w-7 items-center overflow-hidden rounded-full border text-[11px] font-medium transition-[width,background-color,border-color] duration-150 ease-out cursor-pointer lg:hover:w-28 lg:focus-visible:w-28 motion-reduce:transition-none",
          blurEnabled
            ? "border-[var(--border-hairline)] bg-neutral-800 text-white hover:bg-neutral-700"
            : "border-[var(--geist-amber)]/40 bg-[var(--geist-amber-soft)] text-[var(--geist-amber)] hover:border-[var(--geist-amber)]",
        )}
      >
        <span aria-hidden="true" className="grid w-[calc(1.75rem-2px)] shrink-0 place-items-center">
          {blurEnabled ? <ShieldCheck className="h-3.5 w-3.5" /> : <ShieldAlert className="h-3.5 w-3.5" />}
        </span>
        <span aria-hidden="true" className="pointer-events-none absolute inset-0 grid place-items-center whitespace-nowrap leading-none opacity-0 transition-opacity duration-150 lg:group-hover:opacity-100 lg:group-focus-visible:opacity-100">
          {t(blurEnabled ? "nsfw.shieldOnLabel" : "nsfw.shieldOffLabel")}
        </span>
      </button>
    </div>
  );
}
