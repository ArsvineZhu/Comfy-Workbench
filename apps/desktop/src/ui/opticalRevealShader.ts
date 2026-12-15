export type RgbTriplet = readonly [number, number, number];
export type PreviewPalette = readonly [RgbTriplet, RgbTriplet, RgbTriplet, RgbTriplet];

export const DEFAULT_PREVIEW_PALETTE: PreviewPalette = [
  [0.24, 0.56, 0.98],
  [0.48, 0.44, 0.96],
  [0.18, 0.78, 0.66],
  [0.92, 0.48, 0.62],
] as const;

export const OPTICAL_REVEAL_DEFAULTS = {
  density: 50,
  dispersion: 0.15,
  warp: 0.05,
  speed: 1.25,
  colorMode: 1 as 0 | 1 | 2,
} as const;

export interface OpticalDrawParams {
  time: number;
  density: number;
  dispersion: number;
  warp: number;
  progress: number;
  overlayMode: boolean;
  dotsEnabled: boolean;
  colorMode: 0 | 1 | 2;
  hasPreview: boolean;
  palette: PreviewPalette;
}

export interface OpticalRevealRenderer {
  uploadPreview: (source: TexImageSource) => void;
  draw: (params: OpticalDrawParams) => void;
  dispose: () => void;
}

export interface FullscreenQuadPass {
  readonly gl: WebGL2RenderingContext;
  readonly program: WebGLProgram;
  readonly uniform: (name: string) => WebGLUniformLocation | null;
  readonly drawQuad: (width: number, height: number) => void;
  readonly dispose: () => void;
  readonly isDisposed: () => boolean;
}

export const OPTICAL_REVEAL_VS_SOURCE = `#version 300 es
  in vec2 a_position;
  void main() { gl_Position = vec4(a_position, 0.0, 1.0); }
`;

export const OPTICAL_REVEAL_FS_SOURCE = `#version 300 es
  precision highp float;
  out vec4 fragColor;
  uniform vec2 u_resolution;
  uniform float u_time, u_density, u_dispersion, u_warp, u_progress, u_overlayMode, u_dotsEnabled, u_hasPreview;
  uniform int u_colorMode;
  uniform sampler2D u_previewTex;
  uniform vec3 u_palette[4];

  vec3 mod289(vec3 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
  vec2 mod289(vec2 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
  vec3 permute(vec3 x) { return mod289(((x * 34.0) + 1.0) * x); }

  float snoise(vec2 v) {
    const vec4 C = vec4(0.211324865405187, 0.366025403784439, -0.577350269189626, 0.024390243902439);
    vec2 i = floor(v + dot(v, C.yy));
    vec2 x0 = v - i + dot(i, C.xx);
    vec2 i1 = (x0.x > x0.y) ? vec2(1.0, 0.0) : vec2(0.0, 1.0);
    vec4 x12 = x0.xyxy + C.xxzz;
    x12.xy -= i1;
    i = mod289(i);
    vec3 p = permute(permute(i.y + vec3(0.0, i1.y, 1.0)) + i.x + vec3(0.0, i1.x, 1.0));
    vec3 m = max(0.5 - vec3(dot(x0, x0), dot(x12.xy, x12.xy), dot(x12.zw, x12.zw)), 0.0);
    m = m * m * m * m;
    vec3 x = 2.0 * fract(p * C.www) - 1.0;
    vec3 h = abs(x) - 0.5;
    vec3 ox = floor(x + 0.5);
    vec3 a0 = x - ox;
    m *= 1.79284291400159 - 0.85373472095314 * (a0 * a0 + h * h);
    vec3 g = vec3(a0.x * x0.x + h.x * x0.y, a0.yz * x12.xz + h.yz * x12.yw);
    return 130.0 * dot(m, g);
  }

  mat2 rot2(float a) { float s = sin(a), c = cos(a); return mat2(c, -s, s, c); }

  float clothHeight(vec2 p, float t) {
    float n = snoise(p * 0.72 + vec2(t * 0.09, -t * 0.07));
    return 0.50 * sin(p.x * 1.95 + p.y * 1.45 - t * 0.72 + n * 1.05)
         + 0.34 * cos(p.x * -1.40 + p.y * 2.05 + t * 0.54 + n * 0.85) + 0.28 * n;
  }

  float waveEnvelope(vec2 p, float t, float h) {
    float driftMask = snoise(p * 0.58 + vec2(-t * 0.08, t * 0.06));
    float crest = smoothstep(-0.24, 0.74, h * 0.76 + driftMask * 0.52);
    float ridge = exp(-pow((h - 0.18) * 1.65, 2.0)) * 0.68;
    return clamp(crest * 0.90 + ridge * 0.32, 0.0, 1.0);
  }

  vec2 evalChannel(vec2 p, float t, float dispOffset) {
    float h = clothHeight(p, t);
    float eps = 0.032;
    float hx = clothHeight(p + vec2(eps, 0.0), t) - clothHeight(p - vec2(eps, 0.0), t);
    float hy = clothHeight(p + vec2(0.0, eps), t) - clothHeight(p - vec2(0.0, eps), t);
    vec2 grad = tanh(vec2(hx, hy) / (2.0 * eps) * 0.85);
    float env = waveEnvelope(p, t, h);
    vec2 q = (rot2(0.46) * (p + grad * u_warp * (1.0 + dispOffset * 0.85)) * (1.0 - 0.13 * h)) * u_density
           + vec2(dispOffset * 1.45, -dispOffset * 0.95);
    float fw = max(length(fwidth(q.x)), length(fwidth(q.y)));
    float antiMoire = 1.0 - smoothstep(0.32, 0.62, fw);
    float d = length(fract(q) - 0.5);
    float aa = max(0.035, fw * 0.95);
    float radius = mix(0.11, 0.34, pow(env, 0.86));
    return vec2(smoothstep(radius + aa, radius - aa, d) * antiMoire * env * u_dotsEnabled, pow(env, 1.50) * 0.24);
  }

  float sdRoundedBox(vec2 p, vec2 b, float r) {
    vec2 q = abs(p) - b + r;
    return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
  }

  void main() {
    vec2 uv = gl_FragCoord.xy / u_resolution.xy;
    float minDim = min(u_resolution.x, u_resolution.y);
    vec2 p = (gl_FragCoord.xy - 0.5 * u_resolution.xy) / minDim;
    float lag = u_dispersion * 0.72;
    vec2 chR = evalChannel(p, u_time - lag, u_dispersion);
    vec2 chG = evalChannel(p, u_time, 0.0);
    vec2 chB = evalChannel(p, u_time + lag, -u_dispersion);
    vec3 dotRGB = vec3(chR.x, chG.x, chB.x);
    vec3 hazeRGB = vec3(chR.y, chG.y, chB.y);
    float envLuma = dot(hazeRGB, vec3(0.30, 0.52, 0.18)) * 4.0;
    float H = clothHeight(p, u_time);

    vec3 localSample = vec3(1.0);
    vec3 paletteGlow = vec3(0.42, 0.48, 0.88);
    if (u_hasPreview > 0.5) {
      localSample = texture(u_previewTex, vec2(uv.x, 1.0 - uv.y)).rgb;
      float luma = dot(localSample, vec3(0.299, 0.587, 0.114));
      localSample = clamp(mix(vec3(luma), localSample, 1.45) * 1.18, 0.14, 1.25);
      vec3 pMixA = mix(u_palette[0], u_palette[1], smoothstep(-0.6, 0.6, p.x));
      vec3 pMixB = mix(u_palette[2], u_palette[3], smoothstep(-0.6, 0.6, p.y));
      paletteGlow = mix(pMixA, pMixB, clamp(0.5 + 0.5 * H, 0.0, 1.0));
    }

    vec3 dotColor = dotRGB * 1.38;
    vec3 hazeColor = hazeRGB;
    if (u_hasPreview > 0.5 && u_colorMode == 1) {
      float dotEnv = max(dotRGB.r, max(dotRGB.g, dotRGB.b));
      dotColor = mix(dotColor, localSample * (dotEnv * 0.65 + dotRGB * 0.55) * 1.24, 0.66);
      hazeColor = mix(hazeColor, localSample * envLuma * 0.28, 0.72);
    } else if (u_hasPreview > 0.5 && u_colorMode == 2) {
      hazeColor = mix(hazeColor, paletteGlow * envLuma * 0.30, 0.78);
    }

    float vignette = 1.0 - smoothstep(-0.14, 0.035, sdRoundedBox(p, (u_resolution.xy / minDim) * 0.5 - 0.035, 0.085));
    if (u_overlayMode > 0.5) {
      float radial = length((uv - 0.5) * vec2(1.0, u_resolution.y / max(u_resolution.x, 1.0)));
      float revealAlpha = mix(0.86, clamp(smoothstep(0.06, 0.44, radial) * 0.72 + clamp(envLuma, 0.0, 1.0) * 0.20, 0.06, 0.85), smoothstep(0.18, 0.90, u_progress)) * (1.0 - smoothstep(0.92, 1.0, u_progress));
      fragColor = vec4((hazeColor + dotColor) * vignette * revealAlpha, 1.0);
    } else {
      fragColor = vec4(mix(vec3(0.045, 0.045, 0.055), vec3(0.066, 0.066, 0.078) + hazeColor + dotColor, vignette), 1.0);
    }
  }
`;

export function createFullscreenQuadPass(
  canvas: HTMLCanvasElement,
  fsSource: string,
): FullscreenQuadPass | null {
  let gl: WebGL2RenderingContext | null = null;
  try {
    gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      powerPreference: "high-performance",
    });
  } catch {
    gl = null;
  }
  if (!gl) return null;

  const compile = (type: number, source: string) => {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, source);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  };

  const vs = compile(gl.VERTEX_SHADER, OPTICAL_REVEAL_VS_SOURCE);
  const fs = compile(gl.FRAGMENT_SHADER, fsSource);
  const program = gl.createProgram();
  if (!vs || !fs || !program) return null;
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;

  const buf = gl.createBuffer();
  const posLoc = gl.getAttribLocation(program, "a_position");
  if (!buf || posLoc < 0) return null;
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
    gl.STATIC_DRAW,
  );

  const uCache = new Map<string, WebGLUniformLocation | null>();
  let disposed = false;

  return {
    gl,
    program,
    uniform(name) {
      if (!uCache.has(name)) uCache.set(name, gl.getUniformLocation(program, name));
      return uCache.get(name) ?? null;
    },
    drawQuad(width, height) {
      if (disposed || gl.isContextLost()) return;
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      gl.viewport(0, 0, width, height);
      gl.useProgram(program);
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.enableVertexAttribArray(posLoc);
      gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      gl.deleteBuffer(buf);
      gl.deleteProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
    },
    isDisposed: () => disposed || gl.isContextLost(),
  };
}

export function createOpticalRevealRenderer(
  canvas: HTMLCanvasElement,
): OpticalRevealRenderer | null {
  const pass = createFullscreenQuadPass(canvas, OPTICAL_REVEAL_FS_SOURCE);
  if (!pass) return null;
  const { gl } = pass;
  const tex = gl.createTexture();
  if (!tex) {
    pass.dispose();
    return null;
  }
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA,
    1,
    1,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    new Uint8Array([128, 128, 128, 255]),
  );

  return {
    uploadPreview(source) {
      if (pass.isDisposed()) return;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    },
    draw(params) {
      if (pass.isDisposed()) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(2, Math.floor((canvas.clientWidth || 64) * dpr));
      const h = Math.max(2, Math.floor((canvas.clientHeight || 64) * dpr));
      gl.useProgram(pass.program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(pass.uniform("u_previewTex"), 0);
      gl.uniform2f(pass.uniform("u_resolution"), w, h);
      gl.uniform1f(pass.uniform("u_time"), params.time);
      gl.uniform1f(pass.uniform("u_density"), params.density);
      gl.uniform1f(pass.uniform("u_dispersion"), params.dispersion);
      gl.uniform1f(pass.uniform("u_warp"), params.warp);
      gl.uniform1f(pass.uniform("u_progress"), params.progress);
      gl.uniform1f(pass.uniform("u_overlayMode"), params.overlayMode ? 1 : 0);
      gl.uniform1f(pass.uniform("u_dotsEnabled"), params.dotsEnabled ? 1 : 0);
      gl.uniform1i(pass.uniform("u_colorMode"), params.colorMode);
      gl.uniform1f(pass.uniform("u_hasPreview"), params.hasPreview ? 1 : 0);
      for (let i = 0; i < 4; i += 1)
        gl.uniform3fv(pass.uniform(`u_palette[${i}]`), params.palette[i]!);
      pass.drawQuad(w, h);
    },
    dispose() {
      if (!pass.isDisposed()) gl.deleteTexture(tex);
      pass.dispose();
    },
  };
}
