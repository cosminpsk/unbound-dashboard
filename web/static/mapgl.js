'use strict';
// The world map drawn on the graphics chip (WebGL 2), in one canvas:
//
//   1. the board: a fixed grid of discs over the screen, lit where there's
//      land under the disc's centre. A fragment shader looks each disc up
//      in the land mask, so a pan or zoom is just new numbers for it.
//   2. pulses: each request, as Pi-hole logs it, runs out from home and
//      lights the board's discs as it passes, with a short fading trail,
//      like a flip-dot sign; the disc it lands on flashes.
//   3. the arcs, as thin ribbons with a soft glow.
//   4. marks: places, groups and home, as discs with a rim, each on the
//      board disc it falls in.
//
// Positions stay in map units on the chip; the view (offset and scale to
// screen px) is a uniform. Script work per frame is placing the ~40 pulses.
// createMapGL returns null when WebGL 2 is missing or would run in software
// (a slow fallback renderer): the caller then draws the map the 2D way.

const MAPGL_VS_BOARD = `#version 300 es
in vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }`;

const MAPGL_FS_BOARD = `#version 300 es
precision highp float;
uniform sampler2D uMask;
uniform vec2 uWorld;   // map size, map units
uniform vec3 uView;    // ox, oy (css px), k (css px per map unit)
uniform vec2 uSize;    // canvas size, css px
uniform float uDpr, uPitch, uRadius;
uniform vec2 uGrid;    // top-left of the disc grid, css px
uniform vec4 uSea, uLand, uPlate;
out vec4 o;
void main() {
  vec2 css = vec2(gl_FragCoord.x, uSize.y * uDpr - gl_FragCoord.y) / uDpr;
  vec2 cell = floor((css - uGrid) / uPitch);
  vec2 c = uGrid + (cell + 0.5) * uPitch;
  vec2 uv = (c - uView.xy) / uView.z / uWorld;
  float land = all(greaterThanEqual(uv, vec2(0.0))) && all(lessThan(uv, vec2(1.0))) ? texture(uMask, uv).r : 0.0;
  float a = clamp((uRadius - length(css - c)) * uDpr + 0.5, 0.0, 1.0);
  o = mix(uPlate, mix(uSea, uLand, land), a);
}`;

// Discs with a rim: marks (positions in map units) and lit board discs
// (positions in css px). Fill and rim colours are premultiplied.
const MAPGL_VS_DISC = `#version 300 es
in vec2 aCorner;
in vec4 aGeom;   // x, y, radius px, rim width px
in vec4 aFill, aRim;
in float aScreen; // 1: x, y are css px (already on a board disc); 0: map units, onto a board disc; -1: map units, exactly
uniform vec3 uView;
uniform vec2 uSize, uGrid;
uniform float uDpr, uPitch;
out vec2 vLocal;
out float vR, vW;
out vec4 vFill, vRim;
void main() {
  vec2 c = aScreen > 0.5 ? aGeom.xy : uView.xy + aGeom.xy * uView.z;
  if (abs(aScreen) < 0.5) c = uGrid + (floor((c - uGrid) / uPitch) + 0.5) * uPitch; // onto its board disc
  float ext = aGeom.z + aGeom.w * 0.5 + 1.0;
  vLocal = aCorner * ext;
  vec2 css = c + vLocal;
  gl_Position = vec4(css.x / uSize.x * 2.0 - 1.0, 1.0 - css.y / uSize.y * 2.0, 0.0, 1.0);
  vR = aGeom.z; vW = aGeom.w; vFill = aFill; vRim = aRim;
}`;

const MAPGL_FS_DISC = `#version 300 es
precision highp float;
in vec2 vLocal;
in float vR, vW;
in vec4 vFill, vRim;
uniform float uDpr;
out vec4 o;
void main() {
  float d = length(vLocal);
  float f = clamp((vR - d) * uDpr + 0.5, 0.0, 1.0);
  float r = vW > 0.0 ? clamp((vW * 0.5 - abs(d - vR)) * uDpr + 0.5, 0.0, 1.0) : 0.0;
  o = vRim * r + vFill * f * (1.0 - r * vRim.a);
  if (o.a <= 0.0) discard;
}`;

// Arc segments: one ribbon quad per segment, wide enough for the glow.
const MAPGL_VS_ARC = `#version 300 es
in vec2 aCorner;  // x: 0 start / 1 end, y: side -1 / 1
in vec4 aSeg;     // start and end, map units
in float aAlpha;
uniform vec3 uView;
uniform vec2 uSize;
uniform float uDpr, uWidth;
out float vSide, vAlpha;
void main() {
  vec2 a = uView.xy + aSeg.xy * uView.z, b = uView.xy + aSeg.zw * uView.z;
  vec2 dir = b - a;
  float len = length(dir);
  dir = len > 0.0 ? dir / len : vec2(1.0, 0.0);
  vec2 n = vec2(-dir.y, dir.x);
  float hw = uWidth * 0.5 + 6.0 + 1.0 / uDpr; // line, glow, edge
  vec2 css = mix(a, b, aCorner.x) + n * aCorner.y * hw;
  vSide = aCorner.y * hw; vAlpha = aAlpha;
  gl_Position = vec4(css.x / uSize.x * 2.0 - 1.0, 1.0 - css.y / uSize.y * 2.0, 0.0, 1.0);
}`;

const MAPGL_FS_ARC = `#version 300 es
precision highp float;
in float vSide, vAlpha;
uniform float uDpr, uWidth;
uniform vec4 uColor; // straight alpha
out vec4 o;
void main() {
  float d = abs(vSide); // css px from the line's centre
  float core = clamp((uWidth * 0.5 - d) * uDpr + 0.5, 0.0, 1.0);
  float glow = exp(-d * d / 8.0) * 0.42 + exp(-d * d / 30.0) * 0.12; // a tight halo and a wider haze
  float a = max(core, glow) * vAlpha * uColor.a;
  o = vec4(uColor.rgb * a, a);
}`;

// A CSS colour as [r, g, b, a] in 0–1 (straight alpha).
function mapglColor(css, fallback = [0, 0, 0, 1]) {
  const m = /rgba?\(([^)]+)\)/.exec(css || '');
  if (!m) {
    const hex = /^#([0-9a-f]{6})$/i.exec((css || '').trim());
    if (!hex) return fallback;
    const n = parseInt(hex[1], 16);
    return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, 1];
  }
  const p = m[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
  return [p[0] / 255, p[1] / 255, p[2] / 255, p.length > 3 ? p[3] : 1];
}

// ---- Shared with the three.js renderer (mapthree.js): instance data in
// the layouts the shaders above read.
const MAPGL_DISC = 13; // x, y, r, w, fill rgba, rim rgba, screen
const MAPGL_ARC = 5;   // x0, y0, x1, y1, alpha
const MAPGL_QUAD = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]);   // strip order
const MAPGL_RIBBON = new Float32Array([0, -1, 1, -1, 0, 1, 1, 1]);
// arcs: [{ x0, y0, cx, cy, x1, y1, alpha }] (quadratic curves, map units)
function mapglArcData(arcs) {
  const N = 48, d = new Float32Array(arcs.length * N * MAPGL_ARC);
  let i = 0;
  for (const a of arcs) {
    let px = a.x0, py = a.y0;
    for (let j = 1; j <= N; j++) {
      const t = j / N, u = 1 - t;
      const x = u * u * a.x0 + 2 * u * t * a.cx + t * t * a.x1, y = u * u * a.y0 + 2 * u * t * a.cy + t * t * a.y1;
      d.set([px, py, x, y, a.alpha], i * MAPGL_ARC); i++;
      px = x; py = y;
    }
  }
  return { data: d, n: i };
}
// marks: [{ x, y (map units), r, w (css px), fill, rim ([r,g,b,a] straight), exact? }]
// A mark sits on the board disc it falls in, unless exact (it has a label).
function mapglMarkData(list) {
  const d = new Float32Array(list.length * MAPGL_DISC);
  list.forEach((m, i) => {
    const f = m.fill || [0, 0, 0, 0], s = m.rim || [0, 0, 0, 0];
    d.set([m.x, m.y, m.r, m.w || 0, f[0] * f[3], f[1] * f[3], f[2] * f[3], f[3], s[0] * s[3], s[1] * s[3], s[2] * s[3], s[3], m.exact ? -1 : 0], i * MAPGL_DISC);
  });
  return d;
}
// Top-left of the disc grid, centred in the canvas (css px).
function mapglGrid(cw, ch, pitch) {
  const cols = Math.ceil(cw / pitch), rows = Math.ceil(ch / pitch);
  return { gx: Math.floor((cw - cols * pitch) / 2), gy: Math.floor((ch - rows * pitch) / 2) };
}
// Pulses: each lights the board disc under it and the two behind it, in
// its device's colour (pl.rgb, else fallback). Brightest light wins where
// trails cross. Writes lit discs into out.data (grown as needed); returns
// how many. A pulse with t0 runs once, from t0: when it lands, the disc
// at its end flashes for MAPGL_FLASH ms, then the pulse is taken out of
// the list (so the caller's loop stops when none are left).
const mapglFade = (t) => (t < 0.12 ? t / 0.12 : t > 0.8 ? (1 - t) / 0.2 : 1);
const MAPGL_FLASH = 700;
function mapglAt(pl, dist) {
  const { lut } = pl;
  let j = 1;
  while (j < lut.length / 3 - 1 && lut[j * 3 + 2] < dist) j++;
  const l0 = lut[(j - 1) * 3 + 2], l1 = lut[j * 3 + 2], f = l1 > l0 ? (dist - l0) / (l1 - l0) : 0;
  return [lut[(j - 1) * 3] + (lut[j * 3] - lut[(j - 1) * 3]) * f, lut[(j - 1) * 3 + 1] + (lut[j * 3 + 1] - lut[(j - 1) * 3 + 1]) * f];
}
function mapglLit(pulses, view, pitch, cw, ch, now, fallback, cells, out) {
  cells.clear();
  if (!pulses.length) return 0;
  const { gx, gy } = mapglGrid(cw, ch, pitch), step = pitch / view.k; // one disc, in map units
  const light = (x, y, v, c) => {
    const cx = Math.floor((view.ox + x * view.k - gx) / pitch), cy = Math.floor((view.oy + y * view.k - gy) / pitch);
    if (cx < 0 || cy < 0 || cx * pitch + gx > cw || cy * pitch + gy > ch) return;
    const key = cy * 4096 + cx, was = cells.get(key);
    if (!was || v > was.v) cells.set(key, { v, c });
  };
  for (let i = pulses.length - 1; i >= 0; i--) {
    const pl = pulses[i], c = pl.rgb || fallback;
    let t, head;
    if (pl.t0 != null) {
      t = (now - pl.t0) / pl.dur;
      if (t < 0) continue;
      if (t >= 1) { // landed
        const f = 1 - (now - pl.t0 - pl.dur) / MAPGL_FLASH;
        if (f <= 0) pulses.splice(i, 1);
        else light(pl.lut[pl.lut.length - 3], pl.lut[pl.lut.length - 2], f, c);
        continue;
      }
      head = Math.min(1, t / 0.08) * 0.95;
    } else {
      t = ((now + pl.off) % pl.dur) / pl.dur;
      head = mapglFade(t) * 0.95;
    }
    for (let j = 0; j < 3; j++) {
      const s = t * pl.len - j * step;
      if (s < 0) break;
      const [x, y] = mapglAt(pl, s);
      light(x, y, head * (j === 0 ? 1 : j === 1 ? 0.5 : 0.22), c);
    }
  }
  const n = cells.size;
  if (out.data.length < n * MAPGL_DISC) out.data = new Float32Array(Math.max(64, n * 2) * MAPGL_DISC);
  const d = out.data, r = pitch * 0.36;
  let i = 0;
  for (const [key, { v, c }] of cells) {
    const cx = key % 4096, cy = (key - cx) / 4096;
    d.set([gx + (cx + 0.5) * pitch, gy + (cy + 0.5) * pitch, r, 0, c[0] * v, c[1] * v, c[2] * v, v, 0, 0, 0, 0, 1], i * MAPGL_DISC);
    i++;
  }
  return n;
}
// The land mask as one byte per pixel, for a texture.
function mapglMaskBytes(mask) {
  const bytes = new Uint8Array(mask.bits.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = mask.bits[i] ? 255 : 0;
  return bytes;
}

function createMapGL(canvas, mask) {
  const force = localStorage.getItem('mapGL') === 'force';
  if (localStorage.getItem('mapGL') === 'off') return null;
  const DISC = MAPGL_DISC;
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false,
    premultipliedAlpha: true, failIfMajorPerformanceCaveat: !force });
  if (!gl) return null;

  const compile = (vs, fs) => {
    const p = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      gl.attachShader(p, s);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {}, a = {};
    for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) { const n = gl.getActiveUniform(p, i).name; u[n] = gl.getUniformLocation(p, n); }
    for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_ATTRIBUTES); i++) { const n = gl.getActiveAttrib(p, i).name; a[n] = gl.getAttribLocation(p, n); }
    return { p, u, a };
  };
  let board, disc, arc;
  try {
    board = compile(MAPGL_VS_BOARD, MAPGL_FS_BOARD);
    disc = compile(MAPGL_VS_DISC, MAPGL_FS_DISC);
    arc = compile(MAPGL_VS_ARC, MAPGL_FS_ARC);
  } catch (e) {
    console.warn('map: WebGL shaders failed, using the 2D map', e);
    return null;
  }

  // Land mask: one byte per mask pixel.
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, mask.MW, mask.MH, 0, gl.RED, gl.UNSIGNED_BYTE, mapglMaskBytes(mask));
  for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST],
    [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);

  const buffer = (data, usage = gl.STATIC_DRAW) => { const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, data, usage); return b; };
  const quad = buffer(MAPGL_QUAD);
  const ribbon = buffer(MAPGL_RIBBON);

  // Vertex arrays.
  const boardVA = gl.createVertexArray();
  gl.bindVertexArray(boardVA);
  gl.bindBuffer(gl.ARRAY_BUFFER, quad);
  gl.enableVertexAttribArray(board.a.aPos);
  gl.vertexAttribPointer(board.a.aPos, 2, gl.FLOAT, false, 0, 0);

  // Disc instances: x, y, r, w, fill rgba, rim rgba, screen = 13 floats.
  const discLayer = () => {
    const va = gl.createVertexArray(), buf = gl.createBuffer();
    gl.bindVertexArray(va);
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.enableVertexAttribArray(disc.a.aCorner);
    gl.vertexAttribPointer(disc.a.aCorner, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    const attr = (name, size, off) => {
      gl.enableVertexAttribArray(disc.a[name]);
      gl.vertexAttribPointer(disc.a[name], size, gl.FLOAT, false, DISC * 4, off * 4);
      gl.vertexAttribDivisor(disc.a[name], 1);
    };
    attr('aGeom', 4, 0); attr('aFill', 4, 4); attr('aRim', 4, 8); attr('aScreen', 1, 12);
    return { va, buf, n: 0, data: new Float32Array(0) };
  };
  const marks = discLayer(), lit = discLayer();

  const arcVA = gl.createVertexArray(), arcBuf = gl.createBuffer();
  gl.bindVertexArray(arcVA);
  gl.bindBuffer(gl.ARRAY_BUFFER, ribbon);
  gl.enableVertexAttribArray(arc.a.aCorner);
  gl.vertexAttribPointer(arc.a.aCorner, 2, gl.FLOAT, false, 0, 0);
  gl.bindBuffer(gl.ARRAY_BUFFER, arcBuf);
  gl.enableVertexAttribArray(arc.a.aSeg);
  gl.vertexAttribPointer(arc.a.aSeg, 4, gl.FLOAT, false, 20, 0);
  gl.vertexAttribDivisor(arc.a.aSeg, 1);
  gl.enableVertexAttribArray(arc.a.aAlpha);
  gl.vertexAttribPointer(arc.a.aAlpha, 1, gl.FLOAT, false, 20, 16);
  gl.vertexAttribDivisor(arc.a.aAlpha, 1);
  gl.bindVertexArray(null);
  let arcN = 0;

  // Colours from the stylesheet (.map-gl custom properties).
  const css = getComputedStyle(canvas);
  const cssColor = (name, fb) => mapglColor(css.getPropertyValue(name).trim(), fb);
  const SEA = cssColor('--sea', [0.09, 0.09, 0.11, 1]), LAND = cssColor('--land', [0.23, 0.25, 0.28, 1]);
  const PLATE = cssColor('--plate', [0.05, 0.05, 0.06, 1]), PULSE = cssColor('--pulse', [0.84, 0.9, 0.99, 1]);
  let arcColor = [0.36, 0.62, 0.96, 1], arcWidth = 1;

  let view = { ox: 0, oy: 0, k: 1 }, cw = 0, ch = 0, dpr = 1, pitch = 7;
  let pulses = [], raf = 0, visible = true, lost = false, dead = false;

  gl.disable(gl.DEPTH_TEST);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); // premultiplied

  const litCells = new Map();
  function placePulses(now) {
    const n = mapglLit(pulses, view, pitch, cw, ch, now, PULSE, litCells, lit);
    if (n) {
      gl.bindBuffer(gl.ARRAY_BUFFER, lit.buf);
      gl.bufferData(gl.ARRAY_BUFFER, lit.data.subarray(0, n * DISC), gl.STREAM_DRAW);
    }
    return n;
  }

  function draw(now) {
    raf = 0;
    if (dead || lost || !cw || !ch) return;
    const W = Math.round(cw * dpr), H = Math.round(ch * dpr);
    if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
    gl.viewport(0, 0, W, H);
    const { gx, gy } = mapglGrid(cw, ch, pitch);

    gl.useProgram(board.p);
    gl.bindVertexArray(boardVA);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(board.u.uMask, 0);
    gl.uniform2f(board.u.uWorld, mask.w, mask.h);
    gl.uniform3f(board.u.uView, view.ox, view.oy, view.k);
    gl.uniform2f(board.u.uSize, cw, ch);
    gl.uniform1f(board.u.uDpr, dpr);
    gl.uniform1f(board.u.uPitch, pitch);
    gl.uniform1f(board.u.uRadius, pitch * 0.36);
    gl.uniform2f(board.u.uGrid, gx, gy);
    gl.uniform4fv(board.u.uSea, SEA); gl.uniform4fv(board.u.uLand, LAND); gl.uniform4fv(board.u.uPlate, PLATE);
    gl.disable(gl.BLEND);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.enable(gl.BLEND);

    const discs = (layer, n) => {
      if (!n) return;
      gl.useProgram(disc.p);
      gl.bindVertexArray(layer.va);
      gl.uniform3f(disc.u.uView, view.ox, view.oy, view.k);
      gl.uniform2f(disc.u.uSize, cw, ch);
      gl.uniform1f(disc.u.uDpr, dpr);
      gl.uniform2f(disc.u.uGrid, gx, gy);
      gl.uniform1f(disc.u.uPitch, pitch);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n);
    };
    discs(lit, placePulses(now));

    if (arcN) {
      gl.useProgram(arc.p);
      gl.bindVertexArray(arcVA);
      gl.uniform3f(arc.u.uView, view.ox, view.oy, view.k);
      gl.uniform2f(arc.u.uSize, cw, ch);
      gl.uniform1f(arc.u.uDpr, dpr);
      gl.uniform1f(arc.u.uWidth, arcWidth);
      gl.uniform4fv(arc.u.uColor, arcColor);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, arcN);
    }
    discs(marks, marks.n);
    gl.bindVertexArray(null);

    if (pulses.length && visible) raf = requestAnimationFrame(draw);
  }
  const redraw = () => { if (!raf && !dead) raf = requestAnimationFrame(draw); };

  const io = new IntersectionObserver((es) => {
    visible = es[es.length - 1].isIntersecting;
    if (visible) redraw();
  });
  io.observe(canvas);
  // A lost context (a GPU reset, a driver update) leaves the canvas blank:
  // the caller rebuilds the map, with WebGL again or the 2D way.
  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    lost = true;
    if (!dead && api.onLost) api.onLost();
  });

  const api = {
    // The view: screen = o + map * k (css px); the canvas size in css px.
    setView(ox, oy, k, w, h) {
      view = { ox, oy, k }; cw = w; ch = h; dpr = window.devicePixelRatio || 1;
      canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
      redraw();
    },
    setPitch(p) { pitch = p; redraw(); },
    // arcs: [{ x0, y0, cx, cy, x1, y1, alpha }] (quadratic curves, map units)
    setArcs(arcs, color, width) {
      const { data, n } = mapglArcData(arcs);
      gl.bindBuffer(gl.ARRAY_BUFFER, arcBuf);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      arcN = n;
      if (color) arcColor = color;
      if (width) arcWidth = width;
      redraw();
    },
    // marks: [{ x, y (map units), r, w (css px), fill, rim ([r,g,b,a] straight) }]
    setMarks(list) {
      gl.bindBuffer(gl.ARRAY_BUFFER, marks.buf);
      gl.bufferData(gl.ARRAY_BUFFER, mapglMarkData(list), gl.DYNAMIC_DRAW);
      marks.n = list.length;
      redraw();
    },
    // pulses: [{ lut, len, dur, off or t0, rgb? }] as the 2D map uses them;
    // call again after adding to the list, to wake the loop
    setPulses(list) { pulses = list; redraw(); },
    destroy() {
      dead = true;
      if (raf) cancelAnimationFrame(raf);
      io.disconnect();
      const ext = gl.getExtension('WEBGL_lose_context');
      if (ext) ext.loseContext();
    },
    onLost: null,
  };
  return api;
}
