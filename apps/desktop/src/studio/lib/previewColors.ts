const SAMPLE_SIZE = 32;
const HUE_FAMILIES = 24;
const MAX_COLORS = 4;

type ColorBucket = { score: number; r: number; g: number; b: number };

function bucketColor({ r, g, b, score }: ColorBucket): string {
  return `rgb(${Math.round(r / score)} ${Math.round(g / score)} ${Math.round(b / score)})`;
}

export function samplePreviewColors(context: CanvasRenderingContext2D, image: HTMLImageElement): string[] {
  context.clearRect(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
  context.drawImage(image, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
  const pixels = context.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE).data;
  const families = Array.from({ length: HUE_FAMILIES }, (_, hue) => ({ hue, score: 0, r: 0, g: 0, b: 0 }));
  const neutral = { score: 0, r: 0, g: 0, b: 0 };
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3]! < 128) continue;
    const r = pixels[i]!;
    const g = pixels[i + 1]!;
    const b = pixels[i + 2]!;
    neutral.score += 1;
    neutral.r += r;
    neutral.g += g;
    neutral.b += b;
    const high = Math.max(r, g, b);
    const low = Math.min(r, g, b);
    const chroma = high - low;
    if (high < 28 || chroma < 12) continue;
    const hue = high === r ? (g - b) / chroma : high === g ? (b - r) / chroma + 2 : (r - g) / chroma + 4;
    const family = families[(Math.round(hue * (HUE_FAMILIES / 6)) + HUE_FAMILIES) % HUE_FAMILIES]!;
    const weight = (chroma / high) * (chroma / 255);
    family.score += weight;
    family.r += r * weight;
    family.g += g * weight;
    family.b += b * weight;
  }
  families.sort((a, b) => b.score - a.score);
  const cutoff = Math.max(0.5, (families[0]?.score ?? 0) * 0.1);
  const picked: typeof families = [];
  for (const family of families) {
    if (picked.length === MAX_COLORS || family.score < cutoff) break;
    if (picked.some(({ hue }) => {
      const distance = Math.abs(hue - family.hue);
      return Math.min(distance, HUE_FAMILIES - distance) <= 1;
    })) continue;
    picked.push(family);
  }
  if (!picked.length) return neutral.score ? [bucketColor(neutral)] : [];
  return picked.sort((a, b) => a.hue - b.hue).map(bucketColor);
}

export function createPreviewColorContext(): CanvasRenderingContext2D | null {
  const canvas = document.createElement("canvas");
  canvas.width = SAMPLE_SIZE;
  canvas.height = SAMPLE_SIZE;
  return canvas.getContext("2d", { willReadFrequently: true });
}
