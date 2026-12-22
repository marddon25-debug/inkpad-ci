// The few WebGL2 helpers INK Launcher's moving parts share. No library: the whole engine is a few KB, loaded after the
// page is already readable (components/inkpad/InkStage.tsx), and a browser that cannot run it keeps the still picture.
export type Gl = WebGL2RenderingContext;

const VS = `#version 300 es
in vec2 a; out vec2 uv;
void main(){ uv = a*.5+.5; gl_Position = vec4(a,0.,1.); }`;

export interface Prog { p: WebGLProgram; u: Record<string, WebGLUniformLocation | null> }

/** Starts every program at once and calls back when all are linked, without freezing the page while they compile. */
export function programs(gl: Gl, sources: string[], done: (list: Prog[]) => void, fail: (why: string) => void): () => void {
  const shader = (type: number, src: string) => {
    const s = gl.createShader(type);
    if (s) { gl.shaderSource(s, src); gl.compileShader(s); }
    return s;
  };
  const vs = shader(gl.VERTEX_SHADER, VS);
  const list = sources.map((src) => {
    const fs = shader(gl.FRAGMENT_SHADER, src);
    const p = gl.createProgram();
    if (p && vs && fs) { gl.attachShader(p, vs); gl.attachShader(p, fs); gl.bindAttribLocation(p, 0, "a"); gl.linkProgram(p); }
    return { p, fs };
  });
  const par = gl.getExtension("KHR_parallel_shader_compile") as { COMPLETION_STATUS_KHR: number } | null;
  let id = 0;
  const check = () => {
    if (gl.isContextLost()) return fail("lost");
    if (par && list.some((x) => x.p && !gl.getProgramParameter(x.p, par.COMPLETION_STATUS_KHR))) { id = requestAnimationFrame(check); return; }
    const out: Prog[] = [];
    for (const { p, fs } of list) {
      if (!p || !gl.getProgramParameter(p, gl.LINK_STATUS)) return fail((fs && gl.getShaderInfoLog(fs)) || (p && gl.getProgramInfoLog(p)) || "link");
      const u: Prog["u"] = {};
      const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) as number;
      for (let i = 0; i < n; i++) {
        const info = gl.getActiveUniform(p, i);
        if (info) u[info.name.replace(/\[0\]$/, "")] = gl.getUniformLocation(p, info.name);
      }
      out.push({ p, u });
    }
    done(out);
  };
  id = requestAnimationFrame(check);
  return () => cancelAnimationFrame(id);
}

/** One triangle that covers the screen: everything here is drawn by fragment programs. */
export function screen(gl: Gl): () => void {
  const b = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, b);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  return () => gl.drawArrays(gl.TRIANGLES, 0, 3);
}

export interface Buf { t: WebGLTexture | null; f: WebGLFramebuffer | null; w: number; h: number }
export interface Pair { a: Buf; b: Buf; swap(): void }

function buf(gl: Gl, w: number, h: number, fmt: [number, number]): Buf | null {
  const t = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, fmt[0], w, h, 0, fmt[1], gl.HALF_FLOAT, null);
  const f = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, f);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) { gl.deleteTexture(t); gl.deleteFramebuffer(f); return null; }
  gl.viewport(0, 0, w, h);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  return { t, f, w, h };
}

/** A half-float buffer of 1, 2 or 4 numbers a pixel, or the next wider one a phone's GPU can draw into. */
export function floatBuf(gl: Gl, w: number, h: number, n: 1 | 2 | 4): Buf | null {
  const all: [number, [number, number]][] = [[1, [gl.R16F, gl.RED]], [2, [gl.RG16F, gl.RG]], [4, [gl.RGBA16F, gl.RGBA]]];
  for (const [k, fmt] of all) if (k >= n) { const b = buf(gl, w, h, fmt); if (b) return b; }
  return null;
}
export function pair(gl: Gl, w: number, h: number, n: 1 | 2 | 4): Pair | null {
  const a = floatBuf(gl, w, h, n), b = floatBuf(gl, w, h, n);
  if (!a || !b) return null;
  const p: Pair = { a, b, swap() { const x = p.a; p.a = p.b; p.b = x; } };
  return p;
}
export function drop(gl: Gl, ...list: (Buf | Pair | null | undefined)[]) {
  for (const x of list) {
    if (!x) continue;
    for (const b of "a" in x ? [x.a, x.b] : [x]) { gl.deleteTexture(b.t); gl.deleteFramebuffer(b.f); }
  }
}

/** True where drawing would run on the processor instead of a graphics chip (a remote desktop, a test machine): there
 *  the still picture is the better page. `?motion=force` turns the drawing on anyway, for the browser tests. */
export function softwareGl(gl: Gl): boolean {
  const ext = gl.getExtension("WEBGL_debug_renderer_info") as { UNMASKED_RENDERER_WEBGL: number } | null;
  const name = String((ext && gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) || gl.getParameter(gl.RENDERER) || "");
  return /swiftshader|llvmpipe|softpipe|software|basic render/i.test(name);
}

const PX = new Uint8Array(4);
/** Waits until everything asked of the graphics chip is done. Two of these around a picture give the time it really takes:
 *  a browser that shows few pictures a second (a window behind another, a phone saving power) is not a slow machine. */
export function finish(gl: Gl): number { gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, PX); return performance.now(); }
