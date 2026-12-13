import type { AssetNsfwVerdict } from "@comfy-workbench/protocol";

export interface NsfwCheckItem {
  id: string;
  sha256: string;
}

const EXPLICIT_PROMPT_RE =
  /(?:^|[,;\n|])\s*\(*\s*(?:rating\s*:\s*e|rating\s*:\s*explicit|nude|completely[_ ]nude|naked|topless|bottomless|nipples|erect[_ ]nipples|areolae|pussy|vaginal|clitoris|labia|vulva|penis|erection|erect[_ ]penis|testicles|scrotum|anus|butthole|genitals|sex|group[_ ]sex|threesome|orgy|gangbang|penetration|anal[_ ]sex|fellatio|cunnilingus|paizuri|titjob|handjob|masturbation|fingering|ahegao|uncensored|mosaic[_ ]censoring|bar[_ ]censor|hentai|r-?18|nsfw)\s*(?::[-+]?\d+(?:\.\d+)?)?\s*\)*\s*(?:$|[,;\n|])/i;

export function hasExplicitPromptTags(prompt: string): boolean {
  return Boolean(prompt && EXPLICIT_PROMPT_RE.test(prompt));
}

export function assetNsfwKey(sha256: string): string {
  return `asset:${sha256}`;
}

export function nsfwCheckForAsset(sha256: string): NsfwCheckItem {
  return {
    id: assetNsfwKey(sha256),
    sha256,
  };
}

export function nsfwCheckForAssetPixels(sha256: string): NsfwCheckItem {
  return { id: `asset-visual:${sha256}`, sha256 };
}

const SOURCE_PRIORITY: Record<string, number> = {
  error: 0,
  unavailable: 0,
  none: 1,
  missing: 1,
  pending: 1,
  fast_visual: 2,
  visual_heuristic: 2,
  prompt_tags: 3,
  prompt_meta: 4,
  prompt_metadata: 4,
  pixai_tags: 5,
  pixai: 6,
  manual: 10,
};

function verdictPriority(source: string): number {
  const key = source.trim().toLowerCase();
  return SOURCE_PRIORITY[key] ?? 3;
}

type NsfwVerdictLike = Pick<AssetNsfwVerdict, "isNsfw" | "level" | "score" | "source">;

export function shouldSupersedeNsfwVerdict(
  existing: NsfwVerdictLike | undefined,
  incoming: NsfwVerdictLike,
): boolean {
  if (!existing) {
    return true;
  }
  const prevPrio = verdictPriority(existing.source);
  const nextPrio = verdictPriority(incoming.source);
  if (nextPrio !== prevPrio) {
    return nextPrio > prevPrio;
  }
  return (
    existing.isNsfw !== incoming.isNsfw ||
    existing.level !== incoming.level ||
    Math.abs(existing.score - incoming.score) > 1e-4 ||
    existing.source !== incoming.source
  );
}
