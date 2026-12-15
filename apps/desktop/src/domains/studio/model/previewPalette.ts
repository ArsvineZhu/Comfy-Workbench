import type { CSSProperties } from "react";

const DEFAULT_SAMPLE_SIDE = 32;
const DEFAULT_HUE_BUCKETS = 24;
const PALETTE_SWATCHES = 4;

export type RgbUnitTuple = readonly [number, number, number];
export type PreviewPalette = readonly [RgbUnitTuple, RgbUnitTuple, RgbUnitTuple, RgbUnitTuple];

export interface PreviewPaletteTuning {
  readonly sampleSide?: number;
  readonly hueFamilies?: number;
  readonly maxColors?: number;
}

const DEFAULT_PREVIEW_PALETTE: PreviewPalette = [
  [0.38, 0.46, 0.91],
  [0.86, 0.35, 0.63],
  [0.24, 0.73, 0.88],
  [0.57, 0.41, 0.93],
];

interface HueAccumulator {
  readonly hue: number;
  score: number;
  r: number;
  g: number;
  b: number;
}

function clampSide(sampleSide?: number): number {
  if (typeof sampleSide !== "number" || !Number.isFinite(sampleSide)) return DEFAULT_SAMPLE_SIDE;
  return Math.max(8, Math.min(128, Math.trunc(sampleSide)));
}

function toNormalizedRgb(acc: { score: number; r: number; g: number; b: number }): RgbUnitTuple {
  const denom = acc.score * 255;
  if (denom <= 0) return [0.45, 0.5, 0.75];
  return [
    Math.min(1, Math.max(0, acc.r / denom)),
    Math.min(1, Math.max(0, acc.g / denom)),
    Math.min(1, Math.max(0, acc.b / denom)),
  ];
}

export function rgbTupleToHex(rgb: RgbUnitTuple): string {
  const toByteHex = (unit: number) =>
    Math.round(Math.min(1, Math.max(0, unit)) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${toByteHex(rgb[0])}${toByteHex(rgb[1])}${toByteHex(rgb[2])}`;
}

export function paletteToStageCssVars(palette: PreviewPalette | null): CSSProperties {
  const active = palette ?? DEFAULT_PREVIEW_PALETTE;
  return {
    "--studio-preview-c0": rgbTupleToHex(active[0]),
    "--studio-preview-c1": rgbTupleToHex(active[1]),
    "--studio-preview-c2": rgbTupleToHex(active[2]),
    "--studio-preview-c3": rgbTupleToHex(active[3]),
  } as CSSProperties;
}

export function createPreviewColorContext(sampleSide?: number): CanvasRenderingContext2D | null {
  if (typeof document === "undefined") return null;
  const side = clampSide(sampleSide);
  const canvas = document.createElement("canvas");
  canvas.width = side;
  canvas.height = side;
  try {
    return canvas.getContext("2d", { willReadFrequently: true });
  } catch {
    return null;
  }
}

export function extractDominantPreviewPalette(
  context: CanvasRenderingContext2D,
  source: CanvasImageSource,
  tuning?: PreviewPaletteTuning,
): PreviewPalette | null {
  const side = clampSide(tuning?.sampleSide);
  const hueBuckets =
    typeof tuning?.hueFamilies === "number" && Number.isFinite(tuning.hueFamilies)
      ? Math.max(6, Math.min(72, Math.trunc(tuning.hueFamilies)))
      : DEFAULT_HUE_BUCKETS;
  const maxDistinct =
    typeof tuning?.maxColors === "number" && Number.isFinite(tuning.maxColors)
      ? Math.max(1, Math.min(PALETTE_SWATCHES, Math.trunc(tuning.maxColors)))
      : PALETTE_SWATCHES;

  if (context.canvas.width !== side || context.canvas.height !== side) {
    context.canvas.width = side;
    context.canvas.height = side;
  }
  context.clearRect(0, 0, side, side);
  context.drawImage(source, 0, 0, side, side);
  const data = context.getImageData(0, 0, side, side).data;
  const buckets: HueAccumulator[] = Array.from({ length: hueBuckets }, (_, hue) => ({
    hue,
    score: 0,
    r: 0,
    g: 0,
    b: 0,
  }));
  const neutral = { score: 0, r: 0, g: 0, b: 0 };
  for (let idx = 0; idx < data.length; idx += 4) {
    const alpha = data[idx + 3] ?? 0;
    if (alpha < 128) continue;
    const r = data[idx] ?? 0;
    const g = data[idx + 1] ?? 0;
    const b = data[idx + 2] ?? 0;
    neutral.score += 1;
    neutral.r += r;
    neutral.g += g;
    neutral.b += b;
    const hi = Math.max(r, g, b);
    const lo = Math.min(r, g, b);
    const chroma = hi - lo;
    if (hi < 26 || chroma < 12) continue;
    const rawHue =
      hi === r ? (g - b) / chroma : hi === g ? (b - r) / chroma + 2 : (r - g) / chroma + 4;
    const bucketIdx = (Math.round(rawHue * (hueBuckets / 6)) + hueBuckets) % hueBuckets;
    const bucket = buckets[bucketIdx];
    if (!bucket) continue;
    const weight = (chroma / hi) * (chroma / 255);
    bucket.score += weight;
    bucket.r += r * weight;
    bucket.g += g * weight;
    bucket.b += b * weight;
  }
  buckets.sort((a, b) => b.score - a.score);
  const topScore = buckets[0]?.score ?? 0;
  const threshold = Math.max(0.45, topScore * 0.1);
  const chosen: HueAccumulator[] = [];
  for (const candidate of buckets) {
    if (chosen.length >= maxDistinct || candidate.score < threshold) break;
    const tooClose = chosen.some((existing) => {
      const dist = Math.abs(existing.hue - candidate.hue);
      return Math.min(dist, hueBuckets - dist) <= 1;
    });
    if (!tooClose) chosen.push(candidate);
  }
  if (chosen.length === 0) {
    if (neutral.score <= 0) return null;
    const avg = toNormalizedRgb(neutral);
    return [avg, avg, avg, avg];
  }
  const ordered = chosen.sort((a, b) => a.hue - b.hue).map(toNormalizedRgb);
  const c0 = ordered[0] ?? DEFAULT_PREVIEW_PALETTE[0];
  const c1 = ordered[1 % ordered.length] ?? c0;
  const c2 = ordered[2 % ordered.length] ?? c0;
  const c3 = ordered[3 % ordered.length] ?? c1;
  return [c0, c1, c2, c3];
}
