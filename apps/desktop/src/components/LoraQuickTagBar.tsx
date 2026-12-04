import { useState } from "react";
import type { TagTranslationEntry } from "@/api/types";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

export interface QuickTagCategory {
  readonly id: "camera" | "framing" | "pose" | "lighting";
  readonly tags: readonly string[];
}

export const QUICK_TAG_CATEGORIES: readonly QuickTagCategory[] = [
  {
    id: "camera",
    tags: [
      "from below",
      "from above",
      "from behind",
      "from side",
      "dutch angle",
      "pov",
      "fisheye",
      "foreshortening",
      "eye level",
      "perspective",
    ],
  },
  {
    id: "framing",
    tags: [
      "full body",
      "cowboy shot",
      "upper body",
      "portrait",
      "close-up",
      "wide shot",
      "very wide shot",
      "cropped legs",
      "out of frame",
      "centered",
    ],
  },
  {
    id: "pose",
    tags: [
      "standing",
      "sitting",
      "kneeling",
      "lying",
      "on back",
      "on stomach",
      "leaning forward",
      "looking at viewer",
      "looking back",
      "looking away",
      "arms up",
      "crossed arms",
      "walking",
      "running",
      "floating",
      "bent over",
    ],
  },
  {
    id: "lighting",
    tags: [
      "sunlight",
      "backlighting",
      "dappled sunlight",
      "sunbeam",
      "sunset",
      "night",
      "dim lighting",
      "shadow",
      "warm lighting",
      "cool lighting",
      "rim lighting",
      "chiaroscuro",
    ],
  },
];

export const ALL_QUICK_TAGS: readonly string[] = Array.from(
  new Set(QUICK_TAG_CATEGORIES.flatMap((category) => category.tags)),
);

const CATEGORY_LABEL_KEYS: Record<QuickTagCategory["id"], "lora.editor.quickCatCamera" | "lora.editor.quickCatFraming" | "lora.editor.quickCatPose" | "lora.editor.quickCatLighting"> = {
  camera: "lora.editor.quickCatCamera",
  framing: "lora.editor.quickCatFraming",
  pose: "lora.editor.quickCatPose",
  lighting: "lora.editor.quickCatLighting",
};

interface LoraQuickTagBarProps {
  tagSet: ReadonlySet<string>;
  disabled: boolean;
  getTagTranslation: (tag: string) => TagTranslationEntry | undefined;
  onToggleTag: (tag: string) => void;
}

export function LoraQuickTagBar({
  tagSet,
  disabled,
  getTagTranslation,
  onToggleTag,
}: LoraQuickTagBarProps) {
  const { t } = useI18n();
  const [activeCat, setActiveCat] = useState<QuickTagCategory["id"]>("camera");
  const current = QUICK_TAG_CATEGORIES.find((cat) => cat.id === activeCat) ?? QUICK_TAG_CATEGORIES[0];

  return (
    <div className="space-y-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2">
      <div className="flex flex-wrap items-center gap-1">
        {QUICK_TAG_CATEGORIES.map((category) => (
          <button
            key={category.id}
            type="button"
            disabled={disabled}
            onClick={() => setActiveCat(category.id)}
            className={cn(
              "rounded border px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer",
              activeCat === category.id
                ? "border-[var(--geist-blue)] bg-[var(--geist-blue-soft)] text-[var(--geist-blue)]"
                : "border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
            )}
          >
            {t(CATEGORY_LABEL_KEYS[category.id])}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-1">
        {current?.tags.map((tag) => {
          const active = tagSet.has(tag.toLowerCase());
          const tr = getTagTranslation(tag);
          return (
            <button
              key={tag}
              type="button"
              disabled={disabled}
              onClick={() => onToggleTag(tag)}
              className={cn(
                "font-tag inline-flex items-center gap-1 rounded border px-1.5 py-0.5 cursor-pointer",
                active
                  ? "border-[var(--geist-blue)] bg-[var(--geist-blue-soft)] text-[var(--geist-blue)]"
                  : "border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--fg-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--fg-primary)]",
              )}
            >
              <span>{active ? `✓ ${tag}` : `+ ${tag}`}</span>
              {tr?.chinese ? <span className="opacity-75">{tr.chinese}</span> : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}
