import crypto from "node:crypto";
import zlib from "node:zlib";

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    const byte = buf[i] ?? 0;
    c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbaPng(
  width: number,
  height: number,
  pixelAt: (x: number, y: number) => readonly [number, number, number, number],
  textChunks?: Readonly<Record<string, string>>,
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = pixelAt(x, y);
      const px = rowStart + 1 + x * 4;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = a;
    }
  }
  const idat = zlib.deflateSync(raw);

  const chunks: Buffer[] = [PNG_SIGNATURE, pngChunk("IHDR", ihdr)];
  if (textChunks) {
    for (const [key, value] of Object.entries(textChunks)) {
      const payload = Buffer.concat([
        Buffer.from(key, "latin1"),
        Buffer.from([0]),
        Buffer.from(value, "latin1"),
      ]);
      chunks.push(pngChunk("tEXt", payload));
    }
  }
  chunks.push(pngChunk("IDAT", idat), pngChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

export interface SyntheticPngOptions {
  width?: number;
  height?: number;
  rgba?: readonly [number, number, number, number];
  textChunks?: Readonly<Record<string, string>>;
}

export function makeSyntheticPng(options: SyntheticPngOptions = {}): Buffer {
  const width = options.width ?? 64;
  const height = options.height ?? 64;
  const rgba = options.rgba ?? ([72, 136, 214, 255] as const);
  return encodeRgbaPng(width, height, () => rgba, options.textChunks);
}

export interface MultiColorPngOptions {
  width?: number;
  height?: number;
  bands?: ReadonlyArray<readonly [number, number, number, number]>;
  layout?: "horizontal" | "vertical" | "quadrants";
  textChunks?: Readonly<Record<string, string>>;
}

const DEFAULT_MULTI_BANDS: ReadonlyArray<readonly [number, number, number, number]> = [
  [220, 60, 80, 255],
  [40, 140, 230, 255],
  [240, 195, 70, 255],
  [45, 190, 130, 255],
];

export function makeMultiColorPng(options: MultiColorPngOptions = {}): Buffer {
  const width = options.width ?? 128;
  const height = options.height ?? 128;
  const bands = options.bands && options.bands.length > 0 ? options.bands : DEFAULT_MULTI_BANDS;
  const layout = options.layout ?? "vertical";
  const fallback = bands[0] ?? ([72, 136, 214, 255] as const);

  return encodeRgbaPng(
    width,
    height,
    (x, y) => {
      if (layout === "horizontal") {
        const idx = Math.min(bands.length - 1, Math.floor((y / Math.max(1, height)) * bands.length));
        return bands[idx] ?? fallback;
      }
      if (layout === "quadrants") {
        const qx = x < width / 2 ? 0 : 1;
        const qy = y < height / 2 ? 0 : 1;
        const idx = (qy * 2 + qx) % bands.length;
        return bands[idx] ?? fallback;
      }
      const idx = Math.min(bands.length - 1, Math.floor((x / Math.max(1, width)) * bands.length));
      return bands[idx] ?? fallback;
    },
    options.textChunks,
  );
}

export function sha256Hex(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}
