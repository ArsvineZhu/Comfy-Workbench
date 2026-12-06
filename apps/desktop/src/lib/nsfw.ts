type NsfwLevel = "safe" | "questionable" | "explicit";

export interface NsfwVerdict {
  isNsfw: boolean;
  level: NsfwLevel;
  score: number;
  source: string;
}

export interface RemoteStudioMedia {
  instance: string;
  version: string;
  nsfwKey: string;
}

export interface NsfwCheckItem {
  id: string;
  sha256?: string;
  scope?: "output" | "input";
  path?: string;
  remote?: RemoteStudioMedia;
  modelKind?: "lora" | "checkpoint";
  modelPath?: string;
  promptText?: string;
  imageOnly?: boolean;
}

const EXPLICIT_PROMPT_RE =
  /(?:^|[,;\n|])\s*\(*\s*(?:rating\s*:\s*e|rating\s*:\s*explicit|nude|completely[_ ]nude|naked|topless|bottomless|nipples|erect[_ ]nipples|areolae|pussy|vaginal|clitoris|labia|vulva|penis|erection|erect[_ ]penis|testicles|scrotum|anus|butthole|genitals|sex|group[_ ]sex|threesome|orgy|gangbang|penetration|anal[_ ]sex|fellatio|cunnilingus|paizuri|titjob|handjob|masturbation|fingering|ahegao|uncensored|mosaic[_ ]censoring|bar[_ ]censor|hentai|r-?18|nsfw)\s*(?::[-+]?\d+(?:\.\d+)?)?\s*\)*\s*(?:$|[,;\n|])/i;

export function hasExplicitPromptTags(prompt: string): boolean {
  return Boolean(prompt && EXPLICIT_PROMPT_RE.test(prompt));
}

export function assetNsfwKey(sha256: string): string {
  return `asset:${sha256}`;
}

export function modelNsfwKey(modelKind: "lora" | "checkpoint", modelPath: string): string {
  return `model:${modelKind}:${modelPath}`;
}

export function studioMediaNsfwKey(scope: "output" | "input", relPath: string): string {
  const norm = relPath.replaceAll("\\", "/").replace(/^\/+/, "");
  return `studio:${scope}:${norm}`;
}

export function nsfwCheckForAsset(sha256: string, promptText?: string): NsfwCheckItem {
  return {
    id: assetNsfwKey(sha256),
    sha256,
    ...(promptText ? { promptText } : {}),
  };
}

export function nsfwCheckForAssetPixels(sha256: string): NsfwCheckItem {
  return { id: `asset-visual:${sha256}`, sha256, imageOnly: true };
}

export function nsfwCheckForModel(modelKind: "lora" | "checkpoint", modelPath: string): NsfwCheckItem {
  return {
    id: modelNsfwKey(modelKind, modelPath),
    modelKind,
    modelPath,
  };
}

export function nsfwCheckForStudioMedia(
  scope: "output" | "input",
  relPath: string,
  localSha256?: string | null,
  remote?: RemoteStudioMedia,
): NsfwCheckItem {
  if (localSha256) {
    return nsfwCheckForAsset(localSha256);
  }
  return {
    id: remote?.nsfwKey ?? studioMediaNsfwKey(scope, relPath),
    scope,
    path: relPath,
    ...(remote ? { remote } : {}),
  };
}

const SOURCE_PRIORITY: Record<string, number> = {
  error: 0,
  unavailable: 0,
  none: 1,
  missing: 1,
  fast_visual: 2,
  visual_heuristic: 2,
  prompt_tags: 3,
  prompt_metadata: 4,
  pixai_tags: 5,
  pixai: 6,
};

function verdictPriority(source: string): number {
  const key = source.trim().toLowerCase();
  return SOURCE_PRIORITY[key] ?? 3;
}

export function shouldSupersedeNsfwVerdict(existing: NsfwVerdict | undefined, incoming: NsfwVerdict): boolean {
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
