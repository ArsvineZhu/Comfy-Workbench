import type { CSSProperties } from "react";

const SAMPLE_SIDE = 32;
const HUE_BUCKETS = 24;
const PALETTE_SWATCHES = 4;

export type RgbUnitTuple = readonly [number, number, number];
export type PreviewPalette = readonly [RgbUnitTuple, RgbUnitTuple, RgbUnitTuple, RgbUnitTuple];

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

export function createPreviewColorContext(): CanvasRenderingContext2D | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = SAMPLE_SIDE;
  canvas.height = SAMPLE_SIDE;
  try {
    return canvas.getContext("2d", { willReadFrequently: true });
  } catch {
    return null;
  }
}

export function extractDominantPreviewPalette(
  context: CanvasRenderingContext2D,
  source: CanvasImageSource,
): PreviewPalette | null {
  context.clearRect(0, 0, SAMPLE_SIDE, SAMPLE_SIDE);
  context.drawImage(source, 0, 0, SAMPLE_SIDE, SAMPLE_SIDE);
  const data = context.getImageData(0, 0, SAMPLE_SIDE, SAMPLE_SIDE).data;
  const buckets: HueAccumulator[] = Array.from({ length: HUE_BUCKETS }, (_, hue) => ({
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
    const bucketIdx = (Math.round(rawHue * (HUE_BUCKETS / 6)) + HUE_BUCKETS) % HUE_BUCKETS;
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
    if (chosen.length >= PALETTE_SWATCHES || candidate.score < threshold) break;
    const tooClose = chosen.some((existing) => {
      const dist = Math.abs(existing.hue - candidate.hue);
      return Math.min(dist, HUE_BUCKETS - dist) <= 1;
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
