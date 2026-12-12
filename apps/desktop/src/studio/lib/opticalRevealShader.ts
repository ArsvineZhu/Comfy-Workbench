import type { PreviewPalette } from "./previewColors";

export const OPTICAL_REVEAL_DEFAULTS = {
  density: 50,
  dispersion: 0.15,
  warp: 0.05,
  speed: 1.25,
  colorMode: 1 as 0 | 1 | 2,
} as const;

interface OpticalDrawParams {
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

const VS_SOURCE = `#version 300 es
  in vec2 a_position;
  void main() {
    gl_Position = vec4(a_position, 0.0, 1.0);
  }
`;

const FS_SOURCE = `#version 300 es
  precision highp float;
  out vec4 fragColor;

  uniform vec2 u_resolution;
  uniform float u_time;
  uniform float u_density;
  uniform float u_dispersion;
  uniform float u_warp;
  uniform float u_progress;
  uniform float u_overlayMode;
  uniform float u_dotsEnabled;
  uniform int u_colorMode;
  uniform float u_hasPreview;
  uniform sampler2D u_previewTex;
  uniform vec3 u_palette[4];

  vec3 mod289(vec3 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
  vec2 mod289(vec2 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
  vec3 permute(vec3 x) { return mod289(((x * 34.0) + 1.0) * x); }

  float snoise(vec2 v) {
    const vec4 C = vec4(
      0.211324865405187,
      0.366025403784439,
     -0.577350269189626,
      0.024390243902439
    );
    vec2 i = floor(v + dot(v, C.yy));
    vec2 x0 = v - i + dot(i, C.xx);
    vec2 i1 = (x0.x > x0.y) ? vec2(1.0, 0.0) : vec2(0.0, 1.0);
    vec4 x12 = x0.xyxy + C.xxzz;
    x12.xy -= i1;
    i = mod289(i);
    vec3 p = permute(permute(i.y + vec3(0.0, i1.y, 1.0)) + i.x + vec3(0.0, i1.x, 1.0));
    vec3 m = max(0.5 - vec3(dot(x0, x0), dot(x12.xy, x12.xy), dot(x12.zw, x12.zw)), 0.0);
    m = m * m;
    m = m * m;
    vec3 x = 2.0 * fract(p * C.www) - 1.0;
    vec3 h = abs(x) - 0.5;
    vec3 ox = floor(x + 0.5);
    vec3 a0 = x - ox;
    m *= 1.79284291400159 - 0.85373472095314 * (a0 * a0 + h * h);
    vec3 g;
    g.x = a0.x * x0.x + h.x * x0.y;
    g.yz = a0.yz * x12.xz + h.yz * x12.yw;
    return 130.0 * dot(m, g);
  }

  mat2 rot2(float a) {
    float s = sin(a), c = cos(a);
    return mat2(c, -s, s, c);
  }

  float clothHeight(vec2 p, float t) {
    float n = snoise(p * 0.72 + vec2(t * 0.09, -t * 0.07));
    float w1 = sin(p.x * 1.95 + p.y * 1.45 - t * 0.72 + n * 1.05);
    float w2 = cos(p.x * -1.40 + p.y * 2.05 + t * 0.54 + n * 0.85);
    return 0.50 * w1 + 0.34 * w2 + 0.28 * n;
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
    vec2 dispShift = vec2(dispOffset * 1.45, -dispOffset * 0.95);
    vec2 q = (rot2(0.46) * (p + grad * u_warp * (1.0 + dispOffset * 0.85)) * (1.0 - 0.13 * h)) * u_density + dispShift;

    // Analytic band-limiting attenuates sub-pixel lattice compression to prevent moire fringes.
    float fw = max(length(fwidth(q.x)), length(fwidth(q.y)));
    float antiMoire = 1.0 - smoothstep(0.32, 0.62, fw);

    vec2 cell = fract(q) - 0.5;
    float d = length(cell);
    float aa = max(0.035, fw * 0.95);
    float radius = mix(0.11, 0.34, pow(env, 0.86));
    float dotMask = smoothstep(radius + aa, radius - aa, d) * antiMoire;

    return vec2(dotMask * env * u_dotsEnabled, pow(env, 1.50) * 0.24);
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

      float pWeight = clamp(0.5 + 0.5 * H, 0.0, 1.0);
      vec3 pMixA = mix(u_palette[0], u_palette[1], smoothstep(-0.6, 0.6, p.x));
      vec3 pMixB = mix(u_palette[2], u_palette[3], smoothstep(-0.6, 0.6, p.y));
      paletteGlow = mix(pMixA, pMixB, pWeight);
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

    vec2 boxHalf = (u_resolution.xy / minDim) * 0.5 - 0.035;
    float boxDist = sdRoundedBox(p, boxHalf, 0.085);
    float vignette = 1.0 - smoothstep(-0.14, 0.035, boxDist);

    float revealAlpha = 1.0;
    if (u_overlayMode > 0.5) {
      float radial = length((uv - 0.5) * vec2(1.0, u_resolution.y / max(u_resolution.x, 1.0)));
      float centerOpen = smoothstep(0.18, 0.90, u_progress);
      float rimBand = smoothstep(0.06, 0.44, radial);
      float crestFlicker = clamp(envLuma, 0.0, 1.0) * 0.20;
      float fadeOut = 1.0 - smoothstep(0.92, 1.0, u_progress);
      revealAlpha = mix(0.86, clamp(rimBand * 0.72 + crestFlicker, 0.06, 0.85), centerOpen) * fadeOut;
    }

    vec3 baseDark = vec3(0.066, 0.066, 0.078);
    vec3 lightSum = hazeColor + dotColor;

    if (u_overlayMode > 0.5) {
      vec3 outCol = lightSum * vignette * revealAlpha;
      fragColor = vec4(outCol, 1.0);
    } else {
      vec3 outCol = mix(vec3(0.045, 0.045, 0.055), baseDark + lightSum, vignette);
      fragColor = vec4(outCol, 1.0);
    }
  }
`;

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

export function createOpticalRevealRenderer(canvas: HTMLCanvasElement): OpticalRevealRenderer | null {
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    powerPreference: "high-performance",
  });
  if (!gl) return null;

  const vs = compileShader(gl, gl.VERTEX_SHADER, VS_SOURCE);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, FS_SOURCE);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }

  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }

  const buf = gl.createBuffer();
  const tex = gl.createTexture();
  const posLoc = gl.getAttribLocation(prog, "a_position");
  if (!buf || !tex || posLoc < 0) {
    if (buf) gl.deleteBuffer(buf);
    if (tex) gl.deleteTexture(tex);
    gl.deleteProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }

  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
    gl.STATIC_DRAW,
  );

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

  const uLoc = {
    resolution: gl.getUniformLocation(prog, "u_resolution"),
    time: gl.getUniformLocation(prog, "u_time"),
    density: gl.getUniformLocation(prog, "u_density"),
    dispersion: gl.getUniformLocation(prog, "u_dispersion"),
    warp: gl.getUniformLocation(prog, "u_warp"),
    progress: gl.getUniformLocation(prog, "u_progress"),
    overlayMode: gl.getUniformLocation(prog, "u_overlayMode"),
    dotsEnabled: gl.getUniformLocation(prog, "u_dotsEnabled"),
    colorMode: gl.getUniformLocation(prog, "u_colorMode"),
    hasPreview: gl.getUniformLocation(prog, "u_hasPreview"),
    previewTex: gl.getUniformLocation(prog, "u_previewTex"),
    palette0: gl.getUniformLocation(prog, "u_palette[0]"),
    palette1: gl.getUniformLocation(prog, "u_palette[1]"),
    palette2: gl.getUniformLocation(prog, "u_palette[2]"),
    palette3: gl.getUniformLocation(prog, "u_palette[3]"),
  };

  let disposed = false;

  return {
    uploadPreview(source) {
      if (disposed || gl.isContextLost()) return;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    },
    draw(params) {
      if (disposed || gl.isContextLost()) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(2, Math.floor(canvas.clientWidth * dpr));
      const h = Math.max(2, Math.floor(canvas.clientHeight * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }

      gl.viewport(0, 0, w, h);
      gl.useProgram(prog);
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.enableVertexAttribArray(posLoc);
      gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(uLoc.previewTex, 0);

      gl.uniform2f(uLoc.resolution, w, h);
      gl.uniform1f(uLoc.time, params.time);
      gl.uniform1f(uLoc.density, params.density);
      gl.uniform1f(uLoc.dispersion, params.dispersion);
      gl.uniform1f(uLoc.warp, params.warp);
      gl.uniform1f(uLoc.progress, params.progress);
      gl.uniform1f(uLoc.overlayMode, params.overlayMode ? 1.0 : 0.0);
      gl.uniform1f(uLoc.dotsEnabled, params.dotsEnabled ? 1.0 : 0.0);
      gl.uniform1i(uLoc.colorMode, params.colorMode);
      gl.uniform1f(uLoc.hasPreview, params.hasPreview ? 1.0 : 0.0);
      gl.uniform3fv(uLoc.palette0, params.palette[0]);
      gl.uniform3fv(uLoc.palette1, params.palette[1]);
      gl.uniform3fv(uLoc.palette2, params.palette[2]);
      gl.uniform3fv(uLoc.palette3, params.palette[3]);

      gl.drawArrays(gl.TRIANGLES, 0, 6);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      gl.deleteTexture(tex);
      gl.deleteBuffer(buf);
      gl.deleteProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
    },
  };
}
