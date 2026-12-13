import { describe, expect, it, vi } from "vitest";
import { samplePreviewPalette } from "@/studio/lib/previewColors";

function createMockContext(pixels: Uint8ClampedArray): CanvasRenderingContext2D {
  const image = {} as HTMLImageElement;
  void image;
  const stub = {
    clearRect: vi.fn(),
    drawImage: vi.fn(),
    getImageData: vi.fn(() => ({ data: pixels })),
  };
  return stub as unknown as CanvasRenderingContext2D;
}

function makePixelBuffer(fill: (index: number) => [number, number, number, number]): Uint8ClampedArray {
  const data = new Uint8ClampedArray(32 * 32 * 4);
  for (let i = 0; i < 32 * 32; i += 1) {
    const [r, g, b, a] = fill(i);
    const offset = i * 4;
    data[offset] = r;
    data[offset + 1] = g;
    data[offset + 2] = b;
    data[offset + 3] = a;
  }
  return data;
}

describe("samplePreviewPalette", () => {
  const fakeImage = {} as unknown as HTMLImageElement;

  it("extracts normalized chromatic colors ordered by hue and pads to four entries", () => {
    const pixels = makePixelBuffer((index) => {
      if (index < 512) return [240, 60, 80, 255];
      return [40, 180, 240, 255];
    });
    const ctx = createMockContext(pixels);
    const palette = samplePreviewPalette(ctx, fakeImage);

    expect(palette).not.toBeNull();
    expect(palette).toHaveLength(4);
    for (const color of palette!) {
      expect(color[0]).toBeGreaterThanOrEqual(0);
      expect(color[0]).toBeLessThanOrEqual(1);
      expect(color[1]).toBeGreaterThanOrEqual(0);
      expect(color[1]).toBeLessThanOrEqual(1);
      expect(color[2]).toBeGreaterThanOrEqual(0);
      expect(color[2]).toBeLessThanOrEqual(1);
    }
    expect(palette![0][0]).toBeGreaterThan(0.8);
    expect(palette![1][2]).toBeGreaterThan(0.8);
  });

  it("falls back to neutral average when no chromatic pixels meet the chroma threshold", () => {
    const pixels = makePixelBuffer(() => [102, 102, 102, 255]);
    const ctx = createMockContext(pixels);
    const palette = samplePreviewPalette(ctx, fakeImage);

    expect(palette).not.toBeNull();
    expect(palette).toHaveLength(4);
    expect(palette![0][0]).toBeCloseTo(102 / 255, 4);
    expect(palette![0]).toEqual(palette![3]);
  });

  it("returns null when all sampled pixels are transparent", () => {
    const pixels = makePixelBuffer(() => [255, 0, 0, 0]);
    const ctx = createMockContext(pixels);
    expect(samplePreviewPalette(ctx, fakeImage)).toBeNull();
  });
});
