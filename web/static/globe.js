// The globe: where DNS requests go, on a sphere of dots that turns by
// itself. Lines rise from home to each place names resolved to; each new
// request sends a pulse, in its device's colour. Drag to turn, scroll or pinch to
// zoom, hover or tap a place for its details.
import {
  WebGLRenderer, Scene, PerspectiveCamera, Group, Mesh, Points, SphereGeometry, BufferGeometry,
  Float32BufferAttribute, BufferAttribute, ShaderMaterial, MeshBasicMaterial, Color, Vector3, AdditiveBlending,
  BackSide, DoubleSide, OrbitControls,
} from './vendor/three.min.js';

const $ = (id) => document.getElementById(id);
const RANGES = ['1h', '24h', '7d', '30d'];
const RANGE_TEXT = { '1h': 'the last hour', '24h': 'the last 24 hours', '7d': 'the last 7 days', '30d': 'the last 30 days' };
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const full = new Intl.NumberFormat('en-US');

const state = {
  range: RANGES.includes(localStorage.getItem('range')) ? localStorage.getItem('range') : '24h', // shared with the dashboard
  filter: ['all', 'allowed', 'blocked'].includes(localStorage.getItem('globeFilter')) ? localStorage.getItem('globeFilter') : 'all',
  client: '',
  data: null,
  world: null,
};

// ------------------------------------------------------------ helpers
const css = getComputedStyle(document.documentElement);
const cssColor = (name) => new Color(css.getPropertyValue(name).trim());
const COLORS = {
  allowed: cssColor('--series'), blocked: cssColor('--blocked'), home: cssColor('--home'),
  slots: [cssColor('--device-other'), cssColor('--device-1'), cssColor('--device-2')],
};
// lat/lon in degrees → a point on the unit sphere (lon 0 faces +z).
function toVec(lat, lon, r = 1, out = new Vector3()) {
  const la = (lat * Math.PI) / 180, lo = (lon * Math.PI) / 180;
  return out.set(r * Math.cos(la) * Math.sin(lo), r * Math.sin(la), r * Math.cos(la) * Math.cos(lo));
}
function placeName(l) {
  const parts = [l.city || l.region, l.country].filter(Boolean);
  return parts.length ? parts.join(', ') : 'Unknown place';
}
// The two busiest devices get their own colour, the rest share one: the
// same rule as the dashboard's map, so a device has one colour everywhere.
function deviceSlot(devices, ip) {
  const i = (devices || []).findIndex((d) => d.ip === ip);
  return i >= 0 && i < 2 ? i + 1 : 0;
}
function deviceName(ip) {
  const d = (state.data && state.data.devices || []).find((x) => x.ip === ip);
  return (d && d.name) || ip;
}

// Equal Earth, as world.json's outline is drawn: to test whether a point
// on the globe is land.
function equalEarth(lon, lat) {
  const A1 = 1.340264, A2 = -0.081106, A3 = 0.000893, A4 = 0.003796, M = Math.sqrt(3) / 2;
  const l = (lon * Math.PI) / 180, p = (lat * Math.PI) / 180;
  const t = Math.asin(M * Math.sin(p)), t2 = t * t, t6 = t2 * t2 * t2;
  return [(l * Math.cos(t)) / (M * (A1 + 3 * A2 * t2 + t6 * (7 * A3 + 9 * A4 * t2))), t * (A1 + A2 * t2 + t6 * (A3 + A4 * t2))];
}
function landTest(world) {
  const MW = 2400, MH = Math.round((MW * world.h) / world.w);
  const c = document.createElement('canvas');
  c.width = MW; c.height = MH;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.scale(MW / world.w, MH / world.h);
  g.fill(new Path2D(world.d));
  const px = g.getImageData(0, 0, MW, MH).data, f = world.frame;
  return (lat, lon) => {
    if (lat < f.minLat) return lat < -60; // below the outline's edge: Antarctica
    const [x, y] = equalEarth(lon, lat);
    const ix = Math.floor((((x + f.xMax) * f.scale) / world.w) * MW), iy = Math.floor((((f.yTop - y) * f.scale) / world.h) * MH);
    return ix >= 0 && iy >= 0 && ix < MW && iy < MH && px[(iy * MW + ix) * 4 + 3] > 96;
  };
}

// ------------------------------------------------------------ scene
const canvas = $('globe');
// Pixel ratio: at most 1.5 (the dots and lines are smoothed in their
// shaders, so more buys little), and lowered further while frames run slow.
const MAX_DPR = Math.min(window.devicePixelRatio || 1, 1.5);
let dprScale = 1;
let renderer;
try {
  // Refuse software WebGL: drawing the globe on the CPU would stall the
  // whole machine. localStorage.mapGL = 'force' allows it anyway.
  renderer = new WebGLRenderer({
    canvas, alpha: false, antialias: MAX_DPR < 1.25,
    failIfMajorPerformanceCaveat: localStorage.getItem('mapGL') !== 'force',
  });
} catch (e) {
  console.warn('globe: no fast WebGL', e);
  $('fallback').hidden = false;
  throw e;
}
renderer.setClearColor(0x0a0b0d, 1);
const scene = new Scene();
const camera = new PerspectiveCamera(40, 1, 0.1, 50);
camera.position.set(0, 0.6, 3.4);
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.enablePan = false;
controls.minDistance = 1.35;
controls.maxDistance = 6;
controls.rotateSpeed = 0.5;
controls.zoomSpeed = 0.8;
controls.autoRotate = !reducedMotion.matches;
controls.autoRotateSpeed = 0.35;
const globe = new Group();
scene.add(globe);

// The body: a dark sphere that hides the far side's dots and lines.
globe.add(new Mesh(new SphereGeometry(0.995, 96, 64), new MeshBasicMaterial({ color: 0x0c0d10 })));

// A faint rim of light around the edge.
const atmosphere = new Mesh(new SphereGeometry(1.12, 64, 48), new ShaderMaterial({
  side: BackSide, transparent: true, depthWrite: false, blending: AdditiveBlending,
  uniforms: { uColor: { value: new Color(0x5b9df5) } },
  vertexShader: `varying vec3 vN; varying vec3 vV;
    void main() { vec4 mv = modelViewMatrix * vec4(position, 1.0); vN = normalize(normalMatrix * normal); vV = normalize(-mv.xyz); gl_Position = projectionMatrix * mv; }`,
  fragmentShader: `uniform vec3 uColor; varying vec3 vN; varying vec3 vV;
    // Back faces of a slightly bigger sphere: brightest next to the globe,
    // fading to nothing at the outer edge.
    void main() { float f = pow(smoothstep(0.0, 0.5, -dot(vN, vV)), 2.0); gl_FragColor = vec4(uColor * f * 0.3, 1.0); }`,
}));
scene.add(atmosphere);

// Dots: a near-even grid of latitude rows, land lit and sea dim, like
// the dashboard's flip-dot map wrapped round a ball.
const DOT_STEP = 0.95; // degrees between dots
const dotUniforms = { uScale: { value: 1 }, uSize: { value: 0.0105 } };
const dotsMat = new ShaderMaterial({
  transparent: true, depthWrite: false, uniforms: dotUniforms,
  vertexShader: `attribute float aLand; uniform float uScale, uSize; varying float vLand; varying float vFacing;
    void main() {
      vec4 mv = modelViewMatrix * vec4(position, 1.0);
      vec3 n = normalize(normalMatrix * position);
      vFacing = dot(n, normalize(-mv.xyz));
      vLand = aLand;
      if (vFacing < 0.0) { gl_PointSize = 0.0; gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; } // far side: no fragments
      gl_PointSize = uSize * uScale / -mv.z;
      gl_Position = projectionMatrix * mv;
    }`,
  fragmentShader: `varying float vLand; varying float vFacing;
    void main() {
      if (vFacing < 0.0) discard;
      vec2 p = gl_PointCoord * 2.0 - 1.0;
      float d = length(p);
      float a = 1.0 - smoothstep(0.62, 0.82, d);
      if (a <= 0.0) discard;
      vec3 sea = vec3(0.085, 0.092, 0.11), land = vec3(0.30, 0.32, 0.37);
      float limb = smoothstep(0.0, 0.35, vFacing);
      gl_FragColor = vec4(mix(sea, land, vLand), a * mix(0.35, 1.0, limb));
    }`,
});
// The grid: rows of latitude, each with as many dots as fit round it,
// odd rows shifted half a step.
const DOT_LAT0 = -84;
const dotRows = [];
for (let r = 0; DOT_LAT0 + r * DOT_STEP <= 84; r++) {
  const lat = DOT_LAT0 + r * DOT_STEP;
  dotRows.push({ lat, n: Math.max(1, Math.round((360 * Math.cos((lat * Math.PI) / 180)) / DOT_STEP)), off: r % 2 ? 0.5 : 0 });
}
// The grid dot nearest a lat/lon: places light whole dots, like the
// dashboard's flip-dot board, rather than sitting between them.
function dotAt(lat, lon) {
  const r = Math.max(0, Math.min(dotRows.length - 1, Math.round((lat - DOT_LAT0) / DOT_STEP)));
  const row = dotRows[r], step = 360 / row.n;
  const i = (((Math.round((lon + 180) / step - row.off)) % row.n) + row.n) % row.n;
  return { key: r * 100000 + i, lat: row.lat, lon: -180 + (i + row.off) * step };
}
let dots = null;
function buildDots(world) {
  const isLand = landTest(world);
  const pos = [], land = [];
  const v = new Vector3();
  for (const { lat, n, off } of dotRows) {
    for (let i = 0; i < n; i++) {
      const lon = -180 + (i + off) * (360 / n);
      toVec(lat, lon, 1.001, v);
      pos.push(v.x, v.y, v.z);
      land.push(isLand(lat, lon) ? 1 : 0);
    }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(pos, 3));
  g.setAttribute('aLand', new Float32BufferAttribute(land, 1));
  dots = new Points(g, dotsMat);
  globe.add(dots);
}

// Places and home: grid dots lit in their colour, the size of a dot (so
// they grow as you zoom in), with a soft glow so they read from afar.
const markUniforms = { uDpr: { value: 1 }, uTime: { value: 0 }, uScale: dotUniforms.uScale, uSize: dotUniforms.uSize };
const marksMat = new ShaderMaterial({
  transparent: true, depthWrite: false, uniforms: markUniforms,
  vertexShader: `attribute vec3 aColor; attribute float aRing; attribute float aFlash;
    uniform float uDpr, uScale, uSize; varying vec3 vColor; varying float vRing; varying float vFacing; varying float vFlash; varying float vBase; varying float vGrow;
    void main() {
      vec4 mv = modelViewMatrix * vec4(position, 1.0);
      vFacing = dot(normalize(normalMatrix * position), normalize(-mv.xyz));
      if (vFacing < 0.0) { gl_PointSize = 0.0; gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
      vColor = aColor; vRing = aRing; vFlash = aFlash;
      vBase = max(uSize * uScale / -mv.z, 3.0 * uDpr); // one grid dot, never tiny
      vGrow = 1.8 + aRing * 1.6 + aFlash * 1.2;       // room for the glow, ripple and flash
      gl_PointSize = vBase * vGrow;
      gl_Position = projectionMatrix * mv;
    }`,
  fragmentShader: `uniform float uTime; varying vec3 vColor; varying float vRing; varying float vFacing; varying float vFlash; varying float vBase; varying float vGrow;
    void main() {
      float d = length(gl_PointCoord * 2.0 - 1.0) * vGrow; // 1.0 = the edge of a grid cell
      float aa = 2.0 / vBase;
      float core = 1.0 - smoothstep(0.86 - aa, 0.86, d);   // a touch bigger than a plain dot
      float glow = (1.0 - smoothstep(0.8, 1.8, d)) * 0.28;
      float a = max(core, glow);
      if (vRing > 0.5) { // home: a ripple going out
        float t = fract(uTime * 0.6);
        float r = mix(0.9, vGrow, t);
        a = max(a, (1.0 - smoothstep(0.0, aa * 2.0 + 0.08, abs(d - r))) * (1.0 - t) * 0.8);
      }
      if (vFlash > 0.0) a = max(a, (1.0 - smoothstep(0.0, vGrow, d)) * vFlash * 0.65);
      a *= smoothstep(0.0, 0.25, vFacing);
      if (a <= 0.0) discard;
      gl_FragColor = vec4(vColor, a);
    }`,
});
let marks = null, flashAttr = null;

// Arcs: great circles from home, lifted off the ground in the middle.
// Each is a ribbon facing the screen, ARC_GLOW px either side of the
// line: a thin bright core with a soft glow fading out to its edges.
const ARC_GLOW = 9;
const arcUniforms = { uColor: { value: COLORS.allowed }, uRes: { value: [1, 1] }, uDpr: markUniforms.uDpr, uWidth: { value: ARC_GLOW } };
const arcMat = new ShaderMaterial({
  transparent: true, depthWrite: false, blending: AdditiveBlending, side: DoubleSide, uniforms: arcUniforms,
  vertexShader: `attribute vec3 aPrev; attribute vec3 aNext; attribute float aSide; attribute float aAlpha;
    uniform vec2 uRes; uniform float uDpr, uWidth; varying float vAlpha; varying float vSide;
    vec2 screen(vec4 c) { return c.xy / c.w * uRes * 0.5; }
    void main() {
      mat4 m = projectionMatrix * modelViewMatrix;
      vec4 c = m * vec4(position, 1.0);
      vec2 d = screen(m * vec4(aNext, 1.0)) - screen(m * vec4(aPrev, 1.0));
      d = length(d) > 1e-4 ? normalize(d) : vec2(1.0, 0.0);
      c.xy += vec2(-d.y, d.x) * aSide * uWidth * uDpr / (uRes * 0.5) * c.w;
      vAlpha = aAlpha; vSide = aSide;
      gl_Position = c;
    }`,
  fragmentShader: `uniform vec3 uColor; uniform float uDpr, uWidth; varying float vAlpha; varying float vSide;
    void main() {
      float px = abs(vSide) * uWidth * uDpr;          // device pixels from the line's centre
      float core = 1.0 - smoothstep(0.5 * uDpr, 1.3 * uDpr, px);
      float glow = exp(-px * px / (12.0 * uDpr * uDpr)) * 0.5 + (1.0 - abs(vSide)) * (1.0 - abs(vSide)) * 0.16;
      gl_FragColor = vec4(uColor * vAlpha * (core * 0.9 + glow), 1.0);
    }`,
});
let arcs = null;

// Pulses: a bright head and a fading tail, in the sender's colour.
const TRAIL = 6;
const pulseMat = new ShaderMaterial({
  transparent: true, depthWrite: false, blending: AdditiveBlending, uniforms: markUniforms,
  vertexShader: `attribute vec3 aColor; attribute float aSize; uniform float uDpr, uScale, uSize; varying vec3 vColor;
    void main() { vColor = aColor; vec4 mv = modelViewMatrix * vec4(position, 1.0);
      gl_PointSize = aSize * max(uSize * uScale / -mv.z, 4.0 * uDpr); // in grid dots
      gl_Position = projectionMatrix * mv; }`,
  fragmentShader: `varying vec3 vColor;
    void main() { vec2 p = gl_PointCoord * 2.0 - 1.0; float d = length(p); float a = 1.0 - smoothstep(0.2, 1.0, d); if (a <= 0.0) discard; gl_FragColor = vec4(vColor * a, 1.0); }`,
});
// A fixed pool: a pulse takes a free slot, gives it back on landing.
const MAX_LIVE = 120;
const live = Array.from({ length: MAX_LIVE }, () => ({ on: false, pts: null, t0: 0, dur: 1, key: 0, slot: 0 }));
const pulseGeo = new BufferGeometry();
pulseGeo.setAttribute('position', new BufferAttribute(new Float32Array(MAX_LIVE * TRAIL * 3), 3));
pulseGeo.setAttribute('aColor', new BufferAttribute(new Float32Array(MAX_LIVE * TRAIL * 3), 3));
pulseGeo.setAttribute('aSize', new BufferAttribute(new Float32Array(MAX_LIVE * TRAIL).map((_, i) => 1.5 * (0.45 + 0.55 * (1 - (i % TRAIL) / TRAIL))), 1));
const pulsePoints = new Points(pulseGeo, pulseMat);
pulsePoints.frustumCulled = false;
pulsePoints.renderOrder = 2;
globe.add(pulsePoints);

const ARC_SEGS = 64;
function arcPath(a, b) {
  // a, b: unit vectors. Points along the great circle, raised by a sine.
  const angle = a.angleTo(b);
  const lift = 0.04 + 0.32 * (angle / Math.PI);
  const pts = [], sinA = Math.sin(angle) || 1;
  for (let i = 0; i <= ARC_SEGS; i++) {
    const t = i / ARC_SEGS;
    const wa = Math.sin((1 - t) * angle) / sinA, wb = Math.sin(t * angle) / sinA;
    const p = angle < 1e-4 ? a.clone() : a.clone().multiplyScalar(wa).addScaledVector(b, wb);
    pts.push(p.normalize().multiplyScalar(1.002 + Math.sin(Math.PI * t) * lift));
  }
  return { pts, angle };
}

function clearData() {
  for (const o of [marks, arcs]) if (o) { globe.remove(o); o.geometry.dispose(); }
  marks = arcs = null;
  arcCache.clear();
}

let places = []; // [{ l, kind, cell }]
let cellByKey = new Map(), homeDir = null, homeKey = -1;
const arcCache = new Map(); // dot key → path from home
let cells = [];  // lit grid dots: [{ v, places (busiest first), allowed, blocked, devices, kind, index }]
function buildData(data) {
  clearData();
  const locs = (data && data.locations) || [];
  const home = data && data.home;
  places = locs.map((l) => ({ l, kind: l.kind }));
  const byKey = new Map();
  for (const p of places) {
    const g = dotAt(p.l.lat, p.l.lon);
    let c = byKey.get(g.key);
    if (!c) { c = { key: g.key, v: toVec(g.lat, g.lon, 1.003), places: [], allowed: 0, blocked: 0, devices: new Map() }; byKey.set(g.key, c); }
    c.places.push(p);
    p.cell = c;
    if (p.kind === 'blocked') c.blocked += p.l.domains;
    else {
      c.allowed += p.l.domains;
      for (const d of p.l.devices || []) c.devices.set(d.ip, (c.devices.get(d.ip) || 0) + d.n);
    }
  }
  cells = [...byKey.values()];
  cellByKey = byKey;
  names = new Map((data.names || []).map((x) => [x.domain, x]));
  for (const c of cells) c.kind = c.allowed >= c.blocked ? 'allowed' : 'blocked';

  // Lit dots, then home on top.
  const n = cells.length + (home ? 1 : 0);
  const pos = new Float32Array(n * 3), col = new Float32Array(n * 3), ring = new Float32Array(n), flash = new Float32Array(n);
  cells.forEach((c, i) => {
    c.index = i;
    pos.set([c.v.x, c.v.y, c.v.z], i * 3);
    const k = c.kind === 'blocked' ? COLORS.blocked : COLORS.allowed;
    col.set([k.r, k.g, k.b], i * 3);
  });
  let homeV = null;
  if (home) {
    const g = dotAt(home.lat, home.lon);
    homeV = toVec(g.lat, g.lon, 1.004);
    homeKey = g.key;
    const i = n - 1;
    pos.set([homeV.x, homeV.y, homeV.z], i * 3);
    col.set([COLORS.home.r, COLORS.home.g, COLORS.home.b], i * 3);
    ring[i] = 1;
  }
  const mg = new BufferGeometry();
  mg.setAttribute('position', new BufferAttribute(pos, 3));
  mg.setAttribute('aColor', new BufferAttribute(col, 3));
  mg.setAttribute('aRing', new BufferAttribute(ring, 1));
  flashAttr = new BufferAttribute(flash, 1);
  mg.setAttribute('aFlash', flashAttr);
  marks = new Points(mg, marksMat);
  marks.frustumCulled = false;
  marks.renderOrder = 3;
  globe.add(marks);

  // Arcs: to the busiest dots names were allowed to (blocked names never
  // left). Pulses run on them, and on any other dot, as requests happen.
  homeDir = homeV ? homeV.clone().normalize() : null;
  if (homeV) {
    const from = homeDir;
    const targets = cells.filter((c) => c.allowed > 0).sort((a, b) => b.allowed - a.allowed).slice(0, 60);
    const max = Math.max(1, ...targets.map((c) => c.allowed));
    const pos = [], prev = [], next = [], side = [], alphaA = [], index = [];
    targets.forEach((c, i) => {
      const to = c.v.clone().normalize();
      if (from.angleTo(to) < 0.002) return; // home's own dot
      const { pts, angle } = arcPath(from, to);
      const alpha = 0.18 + 0.5 * Math.sqrt(c.allowed / max);
      const base = pos.length / 3;
      pts.forEach((pt, j) => {
        const a = pts[Math.max(0, j - 1)], b = pts[Math.min(pts.length - 1, j + 1)];
        const e = alpha * Math.min(1, Math.min(j, ARC_SEGS - j) / 6 + 0.35); // softer at the ends
        for (const sd of [-1, 1]) {
          pos.push(pt.x, pt.y, pt.z); prev.push(a.x, a.y, a.z); next.push(b.x, b.y, b.z);
          side.push(sd); alphaA.push(e);
        }
        if (j) { const k = base + (j - 1) * 2; index.push(k, k + 1, k + 2, k + 1, k + 3, k + 2); }
      });
    });
    const ag = new BufferGeometry();
    ag.setAttribute('position', new Float32BufferAttribute(pos, 3));
    ag.setAttribute('aPrev', new Float32BufferAttribute(prev, 3));
    ag.setAttribute('aNext', new Float32BufferAttribute(next, 3));
    ag.setAttribute('aSide', new Float32BufferAttribute(side, 1));
    ag.setAttribute('aAlpha', new Float32BufferAttribute(alphaA, 1));
    ag.setIndex(index);
    arcs = new Mesh(ag, arcMat);
    arcs.frustumCulled = false;
    arcs.renderOrder = 1;
    globe.add(arcs);

  }
}

// ------------------------------------------------------------ live requests
// Pi-hole writes its query log in batches (once a minute by default), so
// the globe follows the log and plays each request back at its own time
// plus the delay it sees: the pulses keep the real rhythm of the traffic,
// a little behind it.
let names = new Map();     // domain → { lat, lon, kind } from the map data
let queue = [];            // [{ at, domain, client, outcome }], oldest first
let lastId = 0, followKey = '', lag = 75000, summaryBase = '';
function liveNote() {
  const d = state.data;
  if (d && d.pihole && d.domains && summaryBase) $('summary').textContent = `${summaryBase} · live, ~${Math.round(lag / 1000)} s behind`;
}
const ages = [];           // how old new rows were when they arrived
async function follow() {
  if (!state.data || !state.data.pihole) return;
  const key = `${state.filter}|${state.client}`;
  if (key !== followKey) { followKey = key; lastId = 0; queue = []; }
  const q = new URLSearchParams({ range: '1h', limit: '500' });
  if (lastId) q.set('after', lastId);
  if (state.filter !== 'all') q.set('outcome', state.filter);
  if (state.client) q.set('client', state.client);
  const d = await getJSON(`api/log?${q}`);
  if (!d || !d.rows || key !== followKey) return;
  const rows = d.rows.slice().reverse(); // oldest first
  if (!rows.length) return;
  const now = Date.now();
  if (lastId) { // not the first look back: measure the delay
    ages.push(now - rows[0].time * 1000);
    if (ages.length > 12) ages.shift();
    lag = Math.min(120000, Math.max(5000, Math.max(...ages) + 2000));
    liveNote();
  }
  lastId = rows[rows.length - 1].id;
  for (const row of rows) {
    const at = row.time * 1000 + lag;
    if (at < now - 1000) continue; // already past: history, not news
    queue.push({ at, domain: row.domain, client: row.client, blocked: row.outcome === 'blocked' });
  }
  queue.sort((a, b) => a.at - b.at);
  wake();
}
setInterval(() => { if (!document.hidden) follow(); }, 10000);
// The loop may sleep (reduced motion, no spin): wake it for due requests.
setInterval(() => { if (queue.length && queue[0].at <= Date.now()) wake(); }, 250);

function cellFlash(key) {
  const c = cellByKey.get(key);
  if (c && flashAttr) { flashAttr.array[c.index] = 1; flashAttr.needsUpdate = true; }
}
const recent = new Map(); // `${key}|${slot}` → when its last pulse left
function play(ev, now) {
  const n = names.get(ev.domain);
  if (!n) return; // not located (yet)
  const g = dotAt(n.lat, n.lon);
  if (ev.blocked || !homeDir || g.key === homeKey || reducedMotion.matches) { cellFlash(g.key); return; }
  const slot = state.data.pihole ? deviceSlot(state.data.devices, ev.client) : -1;
  const rk = `${g.key}|${slot}`;
  if (now - (recent.get(rk) || -1e9) < 300) return; // a burst to one place: one pulse
  recent.set(rk, now);
  const free = live.find((p) => !p.on);
  if (!free) { cellFlash(g.key); return; }
  let path = arcCache.get(g.key);
  if (!path) { path = arcPath(homeDir, toVec(g.lat, g.lon, 1)); arcCache.set(g.key, path); }
  Object.assign(free, { on: true, pts: path.pts, t0: now, dur: 1100 + 1900 * (path.angle / Math.PI), key: g.key });
  const c = slot < 0 ? new Color(0xd6e6fd) : COLORS.slots[slot];
  const col = pulseGeo.attributes.aColor.array, i0 = live.indexOf(free) * TRAIL;
  for (let k = 0; k < TRAIL; k++) {
    const f = 1 - k / TRAIL;
    col[(i0 + k) * 3] = c.r * f; col[(i0 + k) * 3 + 1] = c.g * f; col[(i0 + k) * 3 + 2] = c.b * f;
  }
  pulseGeo.attributes.aColor.needsUpdate = true;
}

// Plays due requests, moves the pulses; a dot flashes when one lands.
// Returns whether anything is still moving.
const tmp = new Vector3();
function stepPulses(now) {
  const wall = Date.now();
  while (queue.length && queue[0].at <= wall) {
    const ev = queue.shift();
    if (ev.at > wall - 2000) play(ev, now); // skip what piled up while hidden
  }
  if (recent.size > 500) recent.clear();
  let busy = false;
  if (flashAttr) {
    const flash = flashAttr.array;
    for (let i = 0; i < flash.length; i++) if (flash[i] > 0.01) { flash[i] *= 0.92; busy = true; } else flash[i] = 0;
    flashAttr.needsUpdate = true;
  }
  const pos = pulseGeo.attributes.position.array;
  live.forEach((pl, i) => {
    if (!pl.on) return;
    const t = (now - pl.t0) / pl.dur;
    if (t >= 1) { pl.on = false; cellFlash(pl.key); pos.fill(0, i * TRAIL * 3, (i + 1) * TRAIL * 3); busy = true; return; }
    busy = true;
    for (let k = 0; k < TRAIL; k++) {
      const tk = t - k * 0.012, o = (i * TRAIL + k) * 3;
      if (tk <= 0.003) { pos[o] = pos[o + 1] = pos[o + 2] = 0; continue; } // inside the globe until it leaves
      const x = tk * ARC_SEGS, j = Math.min(ARC_SEGS - 1, Math.floor(x)), f = x - j;
      const a = pl.pts[j], b = pl.pts[j + 1];
      pos[o] = a.x + (b.x - a.x) * f; pos[o + 1] = a.y + (b.y - a.y) * f; pos[o + 2] = a.z + (b.z - a.z) * f;
    }
  });
  pulseGeo.attributes.position.needsUpdate = true;
  return busy;
}

// ------------------------------------------------------------ view
function resize() {
  const w = window.innerWidth, h = window.innerHeight, dpr = MAX_DPR * dprScale;
  renderer.setPixelRatio(dpr);
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  // Keep the globe a good size on narrow, tall screens.
  camera.fov = w < h ? 55 : 40;
  camera.updateProjectionMatrix();
  dotUniforms.uScale.value = (h * dpr) / (2 * Math.tan((camera.fov * Math.PI) / 360));
  markUniforms.uDpr.value = dpr;
  arcUniforms.uRes.value = [w * dpr, h * dpr];
  wake();
}
window.addEventListener('resize', resize);

// Turn the camera to look at a lat/lon, keeping its distance.
let fly = null;
function flyTo(lat, lon, dist) {
  const d = dist || camera.position.length();
  const to = toVec(Math.max(-60, Math.min(70, lat)), lon, 1).multiplyScalar(d);
  fly = { from: camera.position.clone(), to, t0: performance.now(), ms: reducedMotion.matches ? 1 : 1100 };
  pauseSpin(6000);
  wake();
}
function homeView() {
  const home = state.data && state.data.home;
  if (home) flyTo(home.lat - 10, home.lon + 25, 3.2);
  else flyTo(25, 0, 3.4);
}

// Turning by itself: on unless the reader turned it off; it pauses while
// they handle the globe and picks up again a few seconds later.
let spinOn = !reducedMotion.matches, spinPausedUntil = 0;
function pauseSpin(ms) { spinPausedUntil = performance.now() + ms; }
function setSpin(on) {
  spinOn = on;
  $('spin').setAttribute('aria-pressed', String(on));
  wake();
}
controls.addEventListener('start', () => { pauseSpin(1e9); canvas.classList.add('dragging'); fly = null; hideTip(); });
controls.addEventListener('end', () => { pauseSpin(5000); canvas.classList.remove('dragging'); });
controls.addEventListener('change', wake);

// ------------------------------------------------------------ hover & tooltip
const tip = $('tip');
let hovered = null, pinned = null, pointer = null;
// The lit dot under the pointer (or close to it).
function nearestPlace(x, y) {
  const r = canvas.getBoundingClientRect(), camDir = camera.position.clone().normalize();
  const dpr = renderer.getPixelRatio();
  let best = null, bestD = Infinity;
  for (const c of cells) {
    if (c.v.clone().normalize().dot(camDir) < 0.15) continue; // the far side
    const dotPx = (dotUniforms.uSize.value * dotUniforms.uScale.value) / camera.position.distanceTo(c.v) / dpr;
    tmp.copy(c.v).project(camera);
    const sx = r.left + ((tmp.x + 1) / 2) * r.width, sy = r.top + ((1 - tmp.y) / 2) * r.height;
    const d = Math.hypot(sx - x, sy - y);
    if (d < Math.max(10, dotPx * 0.7) && d < bestD) { bestD = d; best = c; }
  }
  return best;
}
// A dot's details: its busiest place (or the one picked in the list),
// and the others that share the dot.
function showTip(cell, x, y) {
  const p = cell.focus || cell.places[0];
  const l = p.l, blocked = l.kind === 'blocked';
  tip.replaceChildren();
  const b = document.createElement('b');
  b.textContent = placeName(l);
  const k = document.createElement('div');
  k.className = blocked ? 'k blocked' : 'k';
  k.textContent = `${blocked ? 'Blocked · would have gone here · ' : ''}${full.format(l.domains)} ${l.domains === 1 ? 'name' : 'names'}${l.requests ? ` · ${full.format(l.requests)} requests` : ''}`;
  tip.append(b, k);
  if (l.devices && l.devices.length) {
    const ul = document.createElement('ul');
    for (const d of l.devices.slice(0, 4)) {
      const li = document.createElement('li'), i = document.createElement('i');
      const c = COLORS.slots[deviceSlot(state.data.devices, d.ip)];
      i.style.setProperty('background', `#${c.getHexString()}`);
      li.append(i, `${deviceName(d.ip)} · ${full.format(d.n)}`);
      ul.append(li);
    }
    tip.append(ul);
  }
  if (l.examples && l.examples.length) {
    const ex = document.createElement('div');
    ex.className = 'ex';
    ex.textContent = l.examples.slice(0, 4).join(', ') + (l.domains > 4 ? ` +${full.format(l.domains - 4)} more` : '');
    tip.append(ex);
  }
  const others = cell.places.filter((o) => o !== p);
  if (others.length) {
    const sh = document.createElement('div');
    sh.className = 'ex';
    sh.textContent = `Same dot: ${others.slice(0, 3).map((o) => `${placeName(o.l)}${o.kind === 'blocked' ? ' (blocked)' : ''} · ${full.format(o.l.domains)}`).join(', ')}${others.length > 3 ? ` +${others.length - 3} more` : ''}`;
    tip.append(sh);
  }
  tip.hidden = false;
  const tw = tip.offsetWidth, th = tip.offsetHeight;
  tip.style.setProperty('left', `${Math.min(window.innerWidth - tw - 8, Math.max(8, x + 14))}px`);
  tip.style.setProperty('top', `${Math.min(window.innerHeight - th - 8, Math.max(8, y + 14))}px`);
}
function hideTip() { tip.hidden = true; }
canvas.addEventListener('pointermove', (e) => {
  if (e.buttons) return;
  pointer = { x: e.clientX, y: e.clientY };
  const p = nearestPlace(e.clientX, e.clientY);
  canvas.classList.toggle('over-place', !!p);
  if (pinned) return;
  hovered = p;
  if (p) { showTip(p, e.clientX, e.clientY); pauseSpin(1e9); } else { hideTip(); if (spinPausedUntil > performance.now() + 1e8) pauseSpin(1500); }
});
canvas.addEventListener('pointerleave', () => { if (!pinned) { hideTip(); hovered = null; pauseSpin(1500); } });
let downAt = null;
canvas.addEventListener('pointerdown', (e) => { downAt = { x: e.clientX, y: e.clientY }; });
canvas.addEventListener('pointerup', (e) => {
  if (!downAt || Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > 5) return; // a drag, not a tap
  const p = nearestPlace(e.clientX, e.clientY);
  if (pinned) pinned.focus = null;
  pinned = p && p !== pinned ? p : null;
  if (pinned) { showTip(pinned, e.clientX, e.clientY); pauseSpin(1e9); } else { hideTip(); pauseSpin(3000); }
});

// ------------------------------------------------------------ HUD
function fillHud() {
  const d = state.data;
  for (const b of $('range').querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.range === state.range));
  for (const b of $('filter').querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.filter === state.filter));
  if (!d) return;
  const countries = (d.countries || []).length;
  const what = !d.pihole ? 'names Unbound looked up' : state.filter === 'blocked' ? 'blocked names' : state.filter === 'allowed' ? 'allowed names' : 'names';
  $('summary').textContent = d.domains
    ? `${full.format(d.located)} of ${full.format(d.domains)} ${what} placed · ${full.format(d.locations.length)} places · ${full.format(countries)} ${countries === 1 ? 'country' : 'countries'} · ${RANGE_TEXT[state.range]}`
    : `No requests in ${RANGE_TEXT[state.range]}.`;
  summaryBase = $('summary').textContent;
  liveNote();
  if (!d.geoReady) $('summary').textContent = 'Downloading the location database…';

  // Device filter.
  const sel = $('device');
  sel.hidden = !d.pihole;
  const keep = state.client;
  sel.replaceChildren(new Option('All devices', ''));
  for (const dv of d.devices || []) sel.append(new Option(dv.name || dv.ip, dv.ip));
  sel.value = keep;

  // Top places.
  const ol = $('places');
  ol.replaceChildren();
  for (const p of places.slice(0, 12)) {
    const li = document.createElement('li'), b = document.createElement('button');
    const dot = document.createElement('span'), name = document.createElement('span'), n = document.createElement('span');
    dot.className = p.kind === 'blocked' ? 'dot blocked' : 'dot';
    name.className = 'name'; name.textContent = placeName(p.l);
    n.className = 'n'; n.textContent = full.format(p.l.domains);
    b.type = 'button';
    b.title = `${placeName(p.l)}: ${full.format(p.l.domains)} names${p.kind === 'blocked' ? ' (blocked)' : ''}`;
    b.append(dot, name, n);
    b.addEventListener('click', () => {
      flyTo(p.l.lat, p.l.lon, 2.4);
      if (pinned) pinned.focus = null;
      pinned = p.cell;
      pinned.focus = p;
      setTimeout(() => { if (pinned === p.cell) { tmp.copy(p.cell.v).project(camera); showTip(p.cell, ((tmp.x + 1) / 2) * window.innerWidth, ((1 - tmp.y) / 2) * window.innerHeight); } }, reducedMotion.matches ? 0 : 1150);
    });
    li.append(b);
    ol.append(li);
  }

  // Legend.
  const lg = $('legend');
  lg.replaceChildren();
  const item = (cls, text) => { const s = document.createElement('span'), i = document.createElement('i'); i.className = cls; s.append(i, text); return s; };
  if (d.home) lg.append(item('home', d.home.city ? `Home (${d.home.city})` : 'Home'));
  if (places.some((p) => p.kind !== 'blocked')) lg.append(item('', 'Allowed'));
  if (places.some((p) => p.kind === 'blocked')) lg.append(item('blocked', 'Blocked: where it would have gone'));
  const devs = (d.pihole && d.devices) || [];
  const slots = devs.length ? [1, 2, 0].filter((s) => (s ? s <= devs.length : devs.length > 2)) : [];
  if (slots.length) {
    const g = document.createElement('span');
    g.className = 'group';
    g.textContent = 'Requests from:';
    lg.append(g);
    for (const s of slots) lg.append(item(`slot-${s}`, s ? (d.devices[s - 1].name || d.devices[s - 1].ip) : 'Other devices'));
  }
}

$('range').addEventListener('click', (e) => { const b = e.target.closest('[data-range]'); if (b) setRange(b.dataset.range); });
$('filter').addEventListener('click', (e) => {
  const b = e.target.closest('[data-filter]');
  if (!b) return;
  state.filter = b.dataset.filter;
  localStorage.setItem('globeFilter', state.filter);
  load();
});
$('device').addEventListener('change', (e) => { state.client = e.target.value; load(); });
$('spin').addEventListener('click', () => setSpin(!spinOn));
$('reset').addEventListener('click', homeView);
$('full').addEventListener('click', toggleFull);
function toggleFull() {
  if (document.fullscreenElement) document.exitFullscreen();
  else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen().catch(() => {});
}
function setRange(r) {
  state.range = r;
  localStorage.setItem('range', r);
  load();
}
document.addEventListener('keydown', (e) => {
  if (e.target.closest('select, input') || e.metaKey || e.ctrlKey || e.altKey) return;
  const i = '1234'.indexOf(e.key);
  if (i >= 0) setRange(RANGES[i]);
  else if (e.key === ' ' && !e.target.closest('button')) { e.preventDefault(); setSpin(!spinOn); }
  else if (e.key === 'r' || e.key === 'R') homeView();
  else if (e.key === 'f' || e.key === 'F') toggleFull();
  else if (e.key === 'Escape') {
    if (pinned) { pinned = null; hideTip(); } else if (!document.fullscreenElement) location.href = './';
  }
});

// ------------------------------------------------------------ data
const getJSON = (u) => fetch(u).then((r) => (r.ok ? r.json() : null)).catch(() => null);
let loadSeq = 0, firstLoad = true;
async function load() {
  const seq = ++loadSeq;
  fillHud();
  const q = new URLSearchParams({ range: state.range, filter: state.filter });
  if (state.client) q.set('client', state.client);
  const [data, world] = await Promise.all([getJSON(`api/map?${q}`), state.world ? state.world : getJSON('world.json')]);
  if (seq !== loadSeq) return;
  if (world && !state.world) { state.world = world; buildDots(world); }
  if (!data) { $('summary').textContent = 'Could not load the map data.'; return; }
  state.data = data;
  pinned = null; hovered = null; hideTip();
  buildData(data);
  fillHud();
  if (firstLoad) { firstLoad = false; homeView(); }
  follow();
  wake();
}
setInterval(() => { if (!document.hidden && !pinned) load(); }, 30000);

// ------------------------------------------------------------ loop
// Runs while something moves; sleeps when the globe is still (reduced
// motion, paused, nothing to animate) until the reader touches it.
let raf = 0;
function wake() { if (!raf) raf = requestAnimationFrame(frame); }
function frame(now) {
  raf = 0;
  markUniforms.uTime.value = now / 1000;
  let moving = false;
  if (fly) {
    const t = Math.min(1, (now - fly.t0) / fly.ms), e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    const len = fly.from.length() + (fly.to.length() - fly.from.length()) * e;
    camera.position.copy(fly.from).normalize().lerp(tmp.copy(fly.to).normalize(), e).normalize().multiplyScalar(len);
    camera.lookAt(0, 0, 0);
    if (t >= 1) fly = null;
    moving = true;
  }
  controls.autoRotate = spinOn && now > spinPausedUntil && !fly;
  const changed = controls.update();
  if (stepPulses(now)) moving = true;
  if (pinned && changed) { tmp.copy(pinned.v).project(camera); showTip(pinned, ((tmp.x + 1) / 2) * window.innerWidth, ((1 - tmp.y) / 2) * window.innerHeight); }
  renderer.render(scene, camera);
  const ripple = !reducedMotion.matches && state.data && state.data.home; // home's ripple keeps going
  // wake() may already have queued the next frame (OrbitControls fires
  // 'change' inside update()); never queue a second one.
  if ((moving || controls.autoRotate || changed || ripple) && !raf) raf = requestAnimationFrame(frame);
  adapt(now);
}

// Slow frames: drop the resolution a step (down to 60%), at most once
// every two seconds; the reader's machine decides, not a guess.
let lastFrame = 0, slow = 0, lastAdapt = 0;
function adapt(now) {
  const dt = lastFrame ? now - lastFrame : 0;
  lastFrame = raf ? now : 0; // a gap after sleeping is not a slow frame
  if (!dt || dt > 250) return;
  slow = slow * 0.9 + (dt > 24 ? 1 : 0) * 0.1;
  if (slow > 0.5 && dprScale > 0.6 && now - lastAdapt > 2000) {
    dprScale = Math.max(0.6, dprScale - 0.15);
    lastAdapt = now; slow = 0;
    resize();
  }
}

resize();
fillHud();
load();
