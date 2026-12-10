import type { TagGroupId } from "@comfy-workbench/protocol";
import type { TagTranslationEntry } from "@/api/vision";
import type { MessageKey } from "@/i18n";

export const TAG_GROUP_ORDER: readonly TagGroupId[] = [
  "nsfw",
  "subject",
  "appearance",
  "wardrobe",
  "pose",
  "composition",
  "scene",
  "other",
];

const VALID_GROUPS = new Set<TagGroupId>(TAG_GROUP_ORDER);

export const TAG_GROUP_LABEL_KEYS: Record<TagGroupId, MessageKey> = {
  nsfw: "lora.tagGroup.nsfw",
  subject: "lora.tagGroup.subject",
  appearance: "lora.tagGroup.appearance",
  wardrobe: "lora.tagGroup.wardrobe",
  pose: "lora.tagGroup.pose",
  composition: "lora.tagGroup.composition",
  scene: "lora.tagGroup.scene",
  other: "lora.tagGroup.other",
};

export const NSFW_TAG_PILL_CLASS =
  "border-[var(--tag-nsfw-border)] bg-[var(--tag-nsfw-soft)] text-[var(--tag-nsfw)]";

export const NEUTRAL_TAG_PILL_CLASS =
  "border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--fg-primary)]";

export function isExplicitRating(rating: string | null | undefined): boolean {
  if (!rating) {
    return false;
  }
  const normalized = rating.trim().toLowerCase();
  return normalized === "rating:e" || normalized === "rating:explicit";
}

export function resolveTagGroup(entry: TagTranslationEntry | undefined): TagGroupId {
  if (entry?.isNsfw) {
    return "nsfw";
  }
  if (entry?.group && VALID_GROUPS.has(entry.group)) {
    return entry.group;
  }
  return "other";
}
