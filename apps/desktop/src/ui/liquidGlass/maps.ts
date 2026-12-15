import { MapCache } from "./cache";
import { handleLensMap } from "./handleLens";
import {
  buildDisplacementMap,
  buildInteriorMask,
  buildSpecularMap,
  imageDataToUrl,
  type GlassShape,
  type SurfaceProfile,
} from "./vendor/adapted/maps";

export interface MapRequest {
  width: number;
  height: number;
  radius: number;
  bezel: number;
  thickness: number;
  ior: number;
  profile: SurfaceProfile;
  lightAngle: number;
  dpr: number;
  cornerK?: number;
  rimGlow?: number;
  handle?: boolean;
}

export interface CachedGlassMaps {
  readonly displacement: string;
  readonly specular: string;
  readonly mask: string;
  readonly scale: number;
  readonly width: number;
  readonly height: number;
}

type Encoded = { url: string; scale?: number };

const layers = new MapCache<Encoded>();

/** Position, press, refraction strength and tint do not invalidate shape resources. */
export function mapsFor(request: MapRequest): CachedGlassMaps {
  const { width, height, radius, bezel, thickness, ior, profile, lightAngle, dpr, cornerK } =
    request;
  const shape: GlassShape = {
    width,
    height,
    radius: Math.min(radius, width / 2, height / 2),
    cornerK,
    cached: true,
  };
  const shapeKey = [width, height, shape.radius, cornerK ?? 1].join("|");
  const get = (
    kind: string,
    dependencies: unknown[],
    generate: () => { data: Uint8ClampedArray; width: number; height: number; scale?: number },
  ) => {
    const key = [kind, shapeKey, ...dependencies].join("|");
    const hit = layers.get(key);
    if (hit) return hit;
    const pixels = generate();
    const result: Encoded = {
      url: imageDataToUrl(pixels),
      scale: pixels.scale,
    };
    layers.set(key, result, pixels.width * pixels.height * 4 + result.url.length * 2);
    return result;
  };

  const glowWidth = request.rimGlow ?? Math.min(20, Math.max(4, bezel * 0.6));
  const displacement = get(
    "displacement",
    [bezel, thickness, ior, profile, request.handle ?? false],
    () => {
      const source = buildDisplacementMap(shape, { bezel, thickness, ior, profile });
      return request.handle ? handleLensMap(source, shape) : source;
    },
  );
  const specular = get("specular", [lightAngle, glowWidth, dpr], () =>
    buildSpecularMap(shape, { angle: lightAngle, rimWidth: 1.2, glowWidth }, dpr),
  );
  const mask = get("mask", [bezel], () => buildInteriorMask(shape, bezel, 1));

  return {
    displacement: displacement.url,
    specular: specular.url,
    mask: mask.url,
    scale: displacement.scale ?? 0,
    width,
    height,
  };
}

export function buildSpecularDataUrl(
  shape: GlassShape,
  angleDeg = -135,
  rimWidth = 1.2,
  glowWidth = 8,
): string {
  return imageDataToUrl(buildSpecularMap(shape, { angle: angleDeg, rimWidth, glowWidth }, 1));
}

export function buildInteriorMaskDataUrl(shape: GlassShape, bezel: number): string {
  return imageDataToUrl(buildInteriorMask(shape, bezel, 1));
}

export function getRefractiveGlassMaps(params: {
  width: number;
  height: number;
  radius: number;
  ior: number;
  refraction: number;
  profile?: SurfaceProfile;
  cornerK?: number;
  handle?: boolean;
}): CachedGlassMaps | null {
  const width = Math.round(params.width);
  const height = Math.round(params.height);
  if (width < 4 || height < 4) return null;
  const minSide = Math.min(width, height);
  const bezel = Math.max(6, Math.min(minSide * 0.25, Math.min(params.radius, minSide / 2), 56));
  const base = mapsFor({
    width,
    height,
    radius: params.radius,
    bezel,
    thickness: bezel * 1.5,
    ior: params.ior,
    profile: params.profile ?? "squircle",
    lightAngle: -135,
    dpr: 1,
    cornerK: params.cornerK,
    handle: params.handle,
  });
  return { ...base, scale: base.scale * params.refraction };
}
