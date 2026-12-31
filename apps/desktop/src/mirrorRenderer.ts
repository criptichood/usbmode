/**
 * GPU-accelerated WebGL2 renderer for WebCodecs VideoFrame output.
 *
 * Design goals (see docs/MIRROR_CLARITY_PLAN.md):
 * - Upload decoded VideoFrames directly to a GPU texture instead of CPU 2D canvas copies.
 * - Size the canvas backing store to CSS size × DPR so the browser compositor performs no
 *   secondary scaling.
 * - Downscale large phone frames (e.g. 1080×2400 → ~700×1600) with mipmaps + a negative LOD
 *   bias so thin text strokes stay crisp instead of being blurred by plain trilinear filtering.
 * - Apply a light 5-tap Contrast Adaptive Sharpening pass in output-pixel space.
 * - Keep the last uploaded texture so resizing/zooming a static screen can redraw immediately
 *   without waiting for Android to emit a new video frame.
 * - Fall back transparently to 2D Canvas if WebGL2 is unavailable.
 */

const DEFAULT_LOD_BIAS = -0.75;

const VERTEX_SHADER_SRC = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

// 5-tap ANSI/AMD FidelityFX CAS-style sharpening in output-pixel space.
// The texture lookup uses an explicit negative LOD bias so mipmapped downscaling keeps
// fine UI/text detail instead of averaging it away (scrcpy issue #40).
const FRAGMENT_SHADER_SRC = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uTexelSize;
uniform float uSharpness;
uniform float uLodBias;
in vec2 vUv;
out vec4 fragColor;

void main() {
  vec3 c = texture(uTex, vUv, uLodBias).rgb;
  if (uSharpness <= 0.001) {
    fragColor = vec4(c, 1.0);
    return;
  }

  vec3 n = texture(uTex, vUv + vec2(0.0, -uTexelSize.y), uLodBias).rgb;
  vec3 s = texture(uTex, vUv + vec2(0.0,  uTexelSize.y), uLodBias).rgb;
  vec3 w = texture(uTex, vUv + vec2(-uTexelSize.x, 0.0), uLodBias).rgb;
  vec3 e = texture(uTex, vUv + vec2( uTexelSize.x, 0.0), uLodBias).rgb;

  vec3 minRGB = min(c, min(min(n, s), min(w, e)));
  vec3 maxRGB = max(c, max(max(n, s), max(w, e)));

  // Adaptive weight lowers sharpening on already extreme high-contrast edges to prevent halos.
  vec3 amp = clamp(min(minRGB, 1.0 - maxRGB) / max(maxRGB, vec3(0.0001)), 0.0, 1.0);
  vec3 weight = sqrt(amp) * (-uSharpness * 0.22);

  vec3 sharpened = (c + (n + s + w + e) * weight) / (1.0 + 4.0 * weight);
  fragColor = vec4(clamp(sharpened, 0.0, 1.0), 1.0);
}
`;

export interface MirrorRenderer {
  readonly backend: 'webgl2' | '2d';
  render(frame: VideoFrame): void;
  /** Redraws the last uploaded frame after a canvas/window resize or view zoom change. */
  redraw(): void;
  /** Captures the currently displayed frame as a PNG blob (full current canvas resolution). */
  capturePng(): Promise<Blob | null>;
  /** Captures the latest camera/source frame at native resolution as PNG or JPEG. */
  captureImage(type?: string, quality?: number): Promise<Blob | null>;
  setSharpness(value: number): void;
  dispose(): void;
}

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

function backingStoreSize(canvas: HTMLCanvasElement, fallbackW: number, fallbackH: number): [number, number] {
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  const rect = canvas.getBoundingClientRect();
  const cssW = rect.width > 0 ? rect.width : canvas.clientWidth;
  const cssH = rect.height > 0 ? rect.height : canvas.clientHeight;
  const targetW = cssW > 0 ? Math.max(1, Math.round(cssW * dpr)) : Math.max(1, fallbackW);
  const targetH = cssH > 0 ? Math.max(1, Math.round(cssH * dpr)) : Math.max(1, fallbackH);
  return [targetW, targetH];
}

function createWebGL2Renderer(canvas: HTMLCanvasElement, initialSharpness: number): MirrorRenderer | null {
  const gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference: 'high-performance',
    // Screenshots use the native adb screencap path first; avoid forcing an extra
    // per-frame GPU copy just for a rarely used canvas fallback.
    preserveDrawingBuffer: false,
    desynchronized: true,
  });
  if (!gl) return null;

  const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SRC);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }

  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);

  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }

  const vao = gl.createVertexArray();
  const vbo = gl.createBuffer();
  const tex = gl.createTexture();
  if (!vao || !vbo || !tex) {
    if (vao) gl.deleteVertexArray(vao);
    if (vbo) gl.deleteBuffer(vbo);
    if (tex) gl.deleteTexture(tex);
    gl.deleteProgram(program);
    return null;
  }

  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
    gl.STATIC_DRAW
  );
  const aPos = gl.getAttribLocation(program, 'aPos');
  gl.enableVertexAttribArray(aPos);
  gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);

  gl.useProgram(program);
  const uTex = gl.getUniformLocation(program, 'uTex');
  const uTexelSize = gl.getUniformLocation(program, 'uTexelSize');
  const uSharpness = gl.getUniformLocation(program, 'uSharpness');
  const uLodBias = gl.getUniformLocation(program, 'uLodBias');
  gl.uniform1i(uTex, 0);

  let sharpness = Math.max(0, Math.min(1, initialSharpness));
  let disposed = false;
  let hasFrame = false;
  let mipsValid = false;
  let sourceW = 0;
  let sourceH = 0;

  const renderTarget = (outW: number, outH: number) => {
    gl.viewport(0, 0, outW, outH);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    // Only build mipmaps when we are actually minifying (zoomed out / fit view).
    // At 1:1 or zoomed-in view we sample the full-resolution texture directly.
    const minifying = sourceW > outW * 1.02 || sourceH > outH * 1.02;
    if (minifying) {
      if (!mipsValid) {
        gl.generateMipmap(gl.TEXTURE_2D);
        mipsValid = true;
      }
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    } else {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    }

    gl.useProgram(program);
    gl.uniform2f(uTexelSize, 1.0 / outW, 1.0 / outH);
    gl.uniform1f(uSharpness, sharpness);
    gl.uniform1f(uLodBias, DEFAULT_LOD_BIAS);
    gl.bindVertexArray(vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  };

  const draw = () => {
    if (disposed || !hasFrame || gl.isContextLost()) return;
    const [outW, outH] = backingStoreSize(canvas, sourceW, sourceH);
    if (canvas.width !== outW || canvas.height !== outH) {
      canvas.width = outW;
      canvas.height = outH;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    renderTarget(outW, outH);
  };

  const captureWebglImage = (type: string, quality: number | undefined): Promise<Blob | null> => {
    if (disposed || !hasFrame || gl.isContextLost()) return Promise.resolve(null);
    const w = sourceW;
    const h = sourceH;
    if (w <= 0 || h <= 0) return Promise.resolve(null);
    const fb = gl.createFramebuffer();
    const outTex = gl.createTexture();
    if (!fb || !outTex) {
      if (fb) gl.deleteFramebuffer(fb);
      if (outTex) gl.deleteTexture(outTex);
      return Promise.resolve(null);
    }
    try {
      gl.bindTexture(gl.TEXTURE_2D, outTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, outTex, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        return Promise.resolve(null);
      }
      renderTarget(w, h);
      const pixels = new Uint8Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      draw();
      // WebGL framebuffer origin is bottom-left; flip rows for ImageData (top-left origin).
      const flipped = new Uint8ClampedArray(w * h * 4);
      const rowBytes = w * 4;
      for (let y = 0; y < h; y++) {
        flipped.set(pixels.subarray((h - 1 - y) * rowBytes, (h - y) * rowBytes), y * rowBytes);
      }
      const offscreen = document.createElement('canvas');
      offscreen.width = w;
      offscreen.height = h;
      const ctx = offscreen.getContext('2d');
      if (!ctx) return Promise.resolve(null);
      ctx.putImageData(new ImageData(flipped, w, h), 0, 0);
      return new Promise<Blob | null>((resolve) => offscreen.toBlob((blob) => resolve(blob), type, quality));
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(fb);
      gl.deleteTexture(outTex);
    }
  };

  return {
    backend: 'webgl2',
    setSharpness(value: number) {
      sharpness = Math.max(0, Math.min(1, value));
      draw();
    },
    render(frame: VideoFrame) {
      if (disposed || gl.isContextLost()) return;
      const fw = frame.displayWidth;
      const fh = frame.displayHeight;
      if (fw <= 0 || fh <= 0) return;

      sourceW = fw;
      sourceH = fh;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      hasFrame = true;
      mipsValid = false;
      draw();
    },
    redraw() {
      draw();
    },
    capturePng() {
      return captureWebglImage('image/png', undefined);
    },
    captureImage(type = 'image/png', quality) {
      return captureWebglImage(type, quality);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      gl.deleteTexture(tex);
      gl.deleteBuffer(vbo);
      gl.deleteVertexArray(vao);
      gl.deleteProgram(program);
    },
  };
}

function create2DRenderer(canvas: HTMLCanvasElement): MirrorRenderer {
  let ctx: CanvasRenderingContext2D | null = null;
  let disposed = false;
  let lastBitmap: ImageBitmap | null = null;
  let lastSourceW = 0;
  let lastSourceH = 0;
  let latestSeq = 0;

  const ensureContext = () => {
    if (!ctx) ctx = canvas.getContext('2d', { alpha: false });
    return ctx;
  };

  const resizeAndClear = (fallbackW: number, fallbackH: number) => {
    const [outW, outH] = backingStoreSize(canvas, fallbackW, fallbackH);
    if (canvas.width !== outW || canvas.height !== outH) {
      canvas.width = outW;
      canvas.height = outH;
    }
    return ensureContext();
  };

  const drawBitmap = () => {
    if (disposed || !lastBitmap) return;
    const c = resizeAndClear(lastSourceW, lastSourceH);
    if (!c) return;
    c.imageSmoothingEnabled = true;
    c.imageSmoothingQuality = 'high';
    c.drawImage(lastBitmap, 0, 0, canvas.width, canvas.height);
  };

  const captureImage = (type = 'image/png', quality?: number): Promise<Blob | null> => {
    if (disposed) return Promise.resolve(null);
    if (lastBitmap && lastSourceW > 0 && lastSourceH > 0) {
      const offscreen = document.createElement('canvas');
      offscreen.width = lastSourceW;
      offscreen.height = lastSourceH;
      const c = offscreen.getContext('2d');
      if (c) {
        c.imageSmoothingEnabled = true;
        c.imageSmoothingQuality = 'high';
        c.drawImage(lastBitmap, 0, 0, lastSourceW, lastSourceH);
        return new Promise<Blob | null>((resolve) =>
          offscreen.toBlob((blob) => resolve(blob), type, quality)
        );
      }
    }
    return new Promise<Blob | null>((resolve) =>
      canvas.toBlob((blob) => resolve(blob), type, quality)
    );
  };

  return {
    backend: '2d',
    setSharpness() {
      // No-op in the 2D fallback.
    },
    render(frame: VideoFrame) {
      if (disposed) return;
      const fw = frame.displayWidth;
      const fh = frame.displayHeight;
      if (fw <= 0 || fh <= 0) return;
      lastSourceW = fw;
      lastSourceH = fh;
      const c = resizeAndClear(fw, fh);
      if (c) {
        c.imageSmoothingEnabled = true;
        c.imageSmoothingQuality = 'high';
        c.drawImage(frame, 0, 0, canvas.width, canvas.height);
      }
      // Keep a bitmap of the latest frame so static screens can redraw on resize/zoom.
      const seq = ++latestSeq;
      void createImageBitmap(frame)
        .then((bitmap) => {
          if (disposed || seq < latestSeq) {
            bitmap.close();
            return;
          }
          if (lastBitmap) lastBitmap.close();
          lastBitmap = bitmap;
        })
        .catch(() => {
          // Best-effort: the synchronous frame draw above already showed it.
        });
    },
    redraw() {
      drawBitmap();
    },
    capturePng() {
      return captureImage('image/png');
    },
    captureImage,
    dispose() {
      if (disposed) return;
      disposed = true;
      if (lastBitmap) {
        lastBitmap.close();
        lastBitmap = null;
      }
    },
  };
}

export function createMirrorRenderer(
  canvas: HTMLCanvasElement,
  initialSharpness = 0.35
): MirrorRenderer {
  return createWebGL2Renderer(canvas, initialSharpness) ?? create2DRenderer(canvas);
}
