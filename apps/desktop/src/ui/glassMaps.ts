export type SurfaceProfile = "squircle" | "circle" | "lip";

export interface GlassShape {
  readonly width: number;
  readonly height: number;
  readonly radius: number;
}

export interface OpticsOptions {
  readonly bezel: number;
  readonly thickness: number;
  readonly ior: number;
  readonly profile: SurfaceProfile;
}

export interface DisplacementMap {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  readonly scale: number;
}

export interface CachedGlassMaps {
  readonly displacement: string;
  readonly specular: string;
  readonly mask: string;
  readonly scale: number;
  readonly width: number;
  readonly height: number;
}

const SAMPLES = 256;
const MAX_CACHE_ENTRIES = 48;
const glassMapCache = new Map<string, CachedGlassMaps>();

function profileHeight(profile: SurfaceProfile, rawT: number): number {
  const t = Math.min(1, Math.max(0, rawT));
  const sq = Math.pow(1 - Math.pow(1 - t, 4), 0.25);
  if (profile === "circle") return Math.sqrt(1 - (1 - t) * (1 - t));
  if (profile === "lip") {
    const s = t * t * t * (t * (t * 6 - 15) + 10);
    return sq * (1 - s) + (1 - sq * 0.35) * s;
  }
  return sq;
}

export function refractionProfile({ bezel, thickness, ior, profile }: OpticsOptions): Float32Array {
  const out = new Float32Array(SAMPLES);
  const eta = 1 / Math.max(1.01, ior);
  const h = 1e-3;
  const safeBezel = Math.max(1, bezel);
  for (let i = 0; i < SAMPLES; i += 1) {
    const t = (i + 0.5) / SAMPLES;
    const z = profileHeight(profile, t) * thickness;
    const slope = ((profileHeight(profile, t + h) - profileHeight(profile, t - h)) / (2 * h)) * (thickness / safeBezel);
    const inv = 1 / Math.hypot(slope, 1);
    const nx = -slope * inv;
    const nz = inv;
    const k = 1 - eta * eta * (1 - nz * nz);
    if (k < 0) continue;
    const f = eta * nz - Math.sqrt(k);
    out[i] = ((f * nx) / -(-eta + f * nz)) * z;
  }
  return out;
}

function roundedRectField(px: number, py: number, w: number, h: number, r: number) {
  const hw = w / 2;
  const hh = h / 2;
  const dx = px - hw;
  const dy = py - hh;
  const sx = dx < 0 ? -1 : 1;
  const sy = dy < 0 ? -1 : 1;
  const qx = Math.abs(dx) - (hw - r);
  const qy = Math.abs(dy) - (hh - r);
  if (qx > 0 && qy > 0) {
    const len = Math.max(1e-5, Math.hypot(qx, qy));
    return { dist: r - len, nx: (sx * qx) / len, ny: (sy * qy) / len };
  }
  return qx > qy ? { dist: r - qx, nx: sx, ny: 0 } : { dist: r - qy, nx: 0, ny: sy };
}

export function buildDisplacementMap(shape: GlassShape, optics: OpticsOptions): DisplacementMap {
  const width = Math.max(2, Math.round(shape.width));
  const height = Math.max(2, Math.round(shape.height));
  const radius = Math.min(shape.radius, width / 2, height / 2);
  const bezel = Math.max(1, Math.min(optics.bezel, width / 2, height / 2));
  const profile = refractionProfile({ ...optics, bezel });
  let max = 0;
  for (const offset of profile) max = Math.max(max, Math.abs(offset));
  max = max || 1;

  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 4;
      const f = roundedRectField(x + 0.5, y + 0.5, width, height, radius);
      const s = f.dist >= 0 && f.dist < bezel ? (profile[Math.min(SAMPLES - 1, Math.floor((f.dist / bezel) * SAMPLES))] ?? 0) / max : 0;
      data[o] = Math.round(128 - f.nx * s * 127);
      data[o + 1] = Math.round(128 - f.ny * s * 127);
      data[o + 2] = 128;
      data[o + 3] = 255;
    }
  }
  return { data, width, height, scale: max * 2 };
}

function encodeRgbaDataUrl(data: Uint8ClampedArray, width: number, height: number): string {
  if (typeof document === "undefined" || typeof ImageData === "undefined") return "";
  try {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return "";
    const copy = new Uint8ClampedArray(data.length);
    copy.set(data);
    ctx.putImageData(new ImageData(copy, width, height), 0, 0);
    return canvas.toDataURL("image/png");
  } catch {
    return "";
  }
}

export function buildSpecularDataUrl(shape: GlassShape, angleDeg = -135, rimWidth = 1.6, glowWidth = 8): string {
  const width = Math.max(2, Math.round(shape.width));
  const height = Math.max(2, Math.round(shape.height));
  const radius = Math.min(shape.radius, width / 2, height / 2);
  const lx = Math.cos((angleDeg * Math.PI) / 180);
  const ly = Math.sin((angleDeg * Math.PI) / 180);
  const cutoff = Math.max(rimWidth * 5, glowWidth * 3);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const f = roundedRectField(x + 0.5, y + 0.5, width, height, radius);
      if (f.dist < 0 || f.dist > cutoff) continue;
      const facing = f.nx * lx + f.ny * ly;
      const lit = Math.pow(Math.abs(facing), 1.6);
      const directional = facing < 0 ? lit : lit * 0.7;
      const line = Math.exp(-Math.pow(f.dist / rimWidth, 2));
      const glow = Math.exp(-f.dist / glowWidth) * (0.06 + 0.28 * directional);
      const alpha = Math.min(1, (line * (0.3 + directional * 0.7) + glow) * Math.min(1, f.dist + 0.5));
      const o = (y * width + x) * 4;
      data[o] = data[o + 1] = data[o + 2] = 255;
      data[o + 3] = Math.round(alpha * 255);
    }
  }
  return encodeRgbaDataUrl(data, width, height);
}

export function buildInteriorMaskDataUrl(shape: GlassShape, bezel: number): string {
  const width = Math.max(2, Math.round(shape.width));
  const height = Math.max(2, Math.round(shape.height));
  const radius = Math.min(shape.radius, width / 2, height / 2);
  const safeBezel = Math.max(1, Math.min(bezel, width / 2, height / 2));
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const f = roundedRectField(x + 0.5, y + 0.5, width, height, radius);
      const t = Math.min(1, Math.max(0, f.dist / safeBezel));
      const o = (y * width + x) * 4;
      data[o] = data[o + 1] = data[o + 2] = 255;
      data[o + 3] = Math.round((0.25 + 0.75 * t * t * (3 - 2 * t)) * 255);
    }
  }
  return encodeRgbaDataUrl(data, width, height);
}

export function getRefractiveGlassMaps(params: {
  width: number;
  height: number;
  radius: number;
  ior: number;
  refraction: number;
  profile?: SurfaceProfile;
}): CachedGlassMaps | null {
  const width = Math.round(params.width);
  const height = Math.round(params.height);
  if (width < 4 || height < 4) return null;
  const profile = params.profile ?? "squircle";
  const key = `${width}x${height}:${params.radius}:${params.ior}:${params.refraction}:${profile}`;
  const hit = glassMapCache.get(key);
  if (hit) return hit;

  const minSide = Math.min(width, height);
  const bezel = Math.max(4, Math.min(minSide * 0.25, Math.min(params.radius, minSide / 2), 48));
  const disp = buildDisplacementMap({ width, height, radius: params.radius }, { bezel, thickness: bezel * 1.45, ior: params.ior, profile });
  const created: CachedGlassMaps = {
    displacement: encodeRgbaDataUrl(disp.data, disp.width, disp.height),
    specular: buildSpecularDataUrl({ width, height, radius: params.radius }),
    mask: buildInteriorMaskDataUrl({ width, height, radius: params.radius }, bezel),
    scale: disp.scale * params.refraction,
    width,
    height,
  };
  if (glassMapCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = glassMapCache.keys().next().value;
    if (oldest !== undefined) glassMapCache.delete(oldest);
  }
  glassMapCache.set(key, created);
  return created;
}
