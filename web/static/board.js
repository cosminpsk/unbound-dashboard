// Flip-dot board: the dashboard's presentation mode. The screen is one board
// of discs that shows a page at a time and moves on by itself, like a
// station board: every disc whose colour changes flips over, in a wave from
// the left. Data refreshes and the clock flip only what changed. No
// dependencies.
'use strict';

const $ = (id) => document.getElementById(id);
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

// ------------------------------------------------------------------ fonts
// BIG is 5×7 (headings, figures; drawn at 1–3× for big numbers), SMALL is
// 3×5 (everything else). Rows of '0'/'1'; widths vary per glyph.
const BIG = { h: 7, g: {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01111'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['111', '010', '010', '010', '010', '010', '111'],
  J: ['00111', '00010', '00010', '00010', '00010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '10001', '11001', '10101', '10011', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '10101', '01010'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  0: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  2: ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  3: ['11111', '00010', '00100', '00010', '00001', '10001', '01110'],
  4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  5: ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  6: ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  8: ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  9: ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  '%': ['11000', '11001', '00010', '00100', '01000', '10011', '00011'],
  '<': ['0001', '0010', '0100', '1000', '0100', '0010', '0001'],
  '>': ['1000', '0100', '0010', '0001', '0010', '0100', '1000'],
  '-': ['000', '000', '000', '111', '000', '000', '000'],
  '–': ['000', '000', '000', '111', '000', '000', '000'],
  '+': ['000', '000', '010', '111', '010', '000', '000'],
  '/': ['00001', '00010', '00010', '00100', '01000', '01000', '10000'],
  ',': ['00', '00', '00', '00', '01', '01', '10'],
  '.': ['0', '0', '0', '0', '0', '0', '1'],
  ':': ['0', '0', '1', '0', '1', '0', '0'],
  '·': ['0', '0', '0', '1', '0', '0', '0'],
  "'": ['1', '1', '0', '0', '0', '0', '0'],
  '?': ['01110', '10001', '00001', '00010', '00100', '00000', '00100'],
  '!': ['1', '1', '1', '1', '1', '0', '1'],
  '(': ['01', '10', '10', '10', '10', '10', '01'],
  ')': ['10', '01', '01', '01', '01', '01', '10'],
  ' ': ['00', '00', '00', '00', '00', '00', '00'],
} };
const SMALL = { h: 5, g: {
  A: ['010', '101', '111', '101', '101'], B: ['110', '101', '110', '101', '110'],
  C: ['011', '100', '100', '100', '011'], D: ['110', '101', '101', '101', '110'],
  E: ['111', '100', '110', '100', '111'], F: ['111', '100', '110', '100', '100'],
  G: ['011', '100', '101', '101', '011'], H: ['101', '101', '111', '101', '101'],
  I: ['111', '010', '010', '010', '111'], J: ['001', '001', '001', '101', '010'],
  K: ['101', '101', '110', '101', '101'], L: ['100', '100', '100', '100', '111'],
  M: ['10001', '11011', '10101', '10001', '10001'], N: ['1001', '1101', '1011', '1001', '1001'],
  O: ['010', '101', '101', '101', '010'], P: ['110', '101', '110', '100', '100'],
  Q: ['010', '101', '101', '110', '011'], R: ['110', '101', '110', '101', '101'],
  S: ['011', '100', '010', '001', '110'], T: ['111', '010', '010', '010', '010'],
  U: ['101', '101', '101', '101', '111'], V: ['101', '101', '101', '101', '010'],
  W: ['10001', '10001', '10101', '11011', '10001'], X: ['101', '101', '010', '101', '101'],
  Y: ['101', '101', '010', '010', '010'], Z: ['111', '001', '010', '100', '111'],
  0: ['111', '101', '101', '101', '111'], 1: ['010', '110', '010', '010', '111'],
  2: ['110', '001', '010', '100', '111'], 3: ['110', '001', '010', '001', '110'],
  4: ['101', '101', '111', '001', '001'], 5: ['111', '100', '110', '001', '110'],
  6: ['011', '100', '111', '101', '111'], 7: ['111', '001', '010', '010', '010'],
  8: ['111', '101', '111', '101', '111'], 9: ['111', '101', '111', '001', '110'],
  '.': ['0', '0', '0', '0', '1'], ',': ['00', '00', '00', '01', '10'],
  ':': ['0', '1', '0', '1', '0'], '-': ['000', '000', '111', '000', '000'],
  '–': ['000', '000', '111', '000', '000'], '_': ['000', '000', '000', '000', '111'],
  '%': ['101', '001', '010', '100', '101'], '/': ['001', '001', '010', '100', '100'],
  '(': ['01', '10', '10', '10', '01'], ')': ['10', '01', '01', '01', '10'],
  '·': ['0', '0', '1', '0', '0'], '<': ['001', '010', '100', '010', '001'],
  '>': ['100', '010', '001', '010', '100'], '+': ['000', '010', '111', '010', '000'],
  "'": ['1', '1', '0', '0', '0'], '?': ['110', '001', '010', '000', '010'],
  '!': ['1', '1', '1', '0', '1'], '×': ['000', '101', '010', '101', '000'],
  '^': ['010', '111', '010', '010', '010'],
  '←': ['0100', '1000', '1111', '1000', '0100'], '→': ['0010', '0001', '1111', '0001', '0010'], v: ['010', '010', '010', '111', '010'],
  ' ': ['00', '00', '00', '00', '00'],
} };
function glyph(font, ch) {
  return font.g[ch] || font.g[ch.toUpperCase()] || (/\s/.test(ch) ? font.g[' '] : font.g['?']);
}
function textWidth(str, font, scale = 1) {
  let w = 0, n = 0;
  for (const ch of String(str)) { w += glyph(font, ch)[0].length; n++; }
  return (w + Math.max(0, n - 1)) * scale;
}
// Shortens str with '..' until it fits in w columns.
function fit(str, font, w) {
  str = String(str);
  if (textWidth(str, font) <= w) return str;
  while (str.length > 1 && textWidth(str + '..', font) > w) str = str.slice(0, -1);
  return str + '..';
}

// ------------------------------------------------------------------ palette
// Index 0 is a dark disc. The others are the painted sides.
const C = { OFF: 0, LIT: 1, TEXT: 2, DIM: 3, BLUE: 4, ORANGE: 5, GREEN: 6, LAND: 7, BAD: 8, GOOD: 9, ARC: 10, FAINT: 11 };
const COLORS = ['#17191d', '#ffd23a', '#ecebe4', '#8d9199', '#5b9df5', '#f07a2e', '#1fc29a', '#363a43', '#ff6455', '#3dd68c', '#27466f', '#24272d'];

// ------------------------------------------------------------------ document
// A tall grid of colour indices, as wide as the board, plus click/hover
// regions in document cells.
class Doc {
  constructor(cols) { this.cols = cols; this.rows = 0; this.cells = new Uint8Array(cols * 256); this.hits = []; }
  grow(rows) {
    if (rows * this.cols <= this.cells.length) return;
    const n = new Uint8Array(Math.max(rows * this.cols, this.cells.length * 2));
    n.set(this.cells);
    this.cells = n;
  }
  set(x, y, c) {
    if (x < 0 || x >= this.cols || y < 0) return;
    this.grow(y + 1);
    this.cells[y * this.cols + x] = c;
    if (y + 1 > this.rows) this.rows = y + 1;
  }
  get(x, y) { return x < 0 || y < 0 || x >= this.cols || y >= this.rows ? 0 : this.cells[y * this.cols + x]; }
  rect(x, y, w, h, c) { for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) this.set(x + i, y + j, c); }
  // Writes str at (x, y) (top left); returns its width.
  text(x, y, str, color = C.TEXT, font = SMALL, scale = 1) {
    let cx = x;
    for (const ch of String(str)) {
      const g = glyph(font, ch);
      for (let r = 0; r < font.h; r++) for (let c = 0; c < g[r].length; c++) {
        if (g[r][c] === '1') this.rect(cx + c * scale, y + r * scale, scale, scale, color);
      }
      cx += (g[0].length + 1) * scale;
    }
    this.rows = Math.max(this.rows, y + font.h * scale);
    return cx - x - scale;
  }
  textRight(xr, y, str, color, font = SMALL, scale = 1) { return this.text(xr - textWidth(str, font, scale), y, str, color, font, scale); }
  hit(x, y, w, h, opts) { this.hits.push({ x0: x, y0: y, x1: x + w, y1: y + h, ...opts }); }
}

// ------------------------------------------------------------------ formats
const nf = new Intl.NumberFormat('en-US');
const full = (n) => nf.format(Math.round(n || 0));
function compact(n) {
  n = n || 0;
  if (n < 10000) return full(n);
  if (n < 1e6) return (n / 1e3).toFixed(n < 1e5 ? 1 : 0).replace(/\.0$/, '') + 'K';
  return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
}
function pct(a, b) {
  if (!b) return '–';
  const p = (a / b) * 100;
  if (p === 0) return '0%';
  if (p < 0.1) return '<0.1%';
  return (p < 10 ? p.toFixed(1) : Math.round(p)) + '%';
}
function ms(v) {
  if (v == null || isNaN(v)) return '–';
  if (v < 1) return '<1 MS';
  if (v < 10) return v.toFixed(1) + ' MS';
  if (v < 1000) return Math.round(v) + ' MS';
  return (v / 1000).toFixed(1) + ' S';
}
function dur(sec) {
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  return d ? `${d}D ${h}H` : h ? `${h}H ${m}M` : `${m}M`;
}
const hm = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
const hms = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const dayFmt = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric' });
function tickLabel(t, range) { const d = new Date(t * 1000); return range === '7d' || range === '30d' ? dayFmt.format(d) : hm.format(d); }

// ------------------------------------------------------------------ map
function equalEarth(lon, lat) {
  const A1 = 1.340264, A2 = -0.081106, A3 = 0.000893, A4 = 0.003796, M = Math.sqrt(3) / 2;
  const l = (lon * Math.PI) / 180, p = (lat * Math.PI) / 180;
  const t = Math.asin(M * Math.sin(p)), t2 = t * t, t6 = t2 * t2 * t2;
  return [(l * Math.cos(t)) / (M * (A1 + 3 * A2 * t2 + t6 * (7 * A3 + 9 * A4 * t2))), t * (A1 + A2 * t2 + t6 * (A3 + A4 * t2))];
}
function project(world, lon, lat) {
  const f = world.frame;
  const [x, y] = equalEarth(lon, Math.max(f.minLat, lat));
  return [(x + f.xMax) * f.scale, (f.yTop - y) * f.scale];
}
// Land as w×h cells: the outline drawn small, a cell is land when mostly covered.
const landCache = new Map();
function landCells(world, w, h) {
  const key = w + 'x' + h;
  if (landCache.has(key)) return landCache.get(key);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.scale(w / world.w, h / world.h);
  ctx.fill(new Path2D(world.d));
  const px = ctx.getImageData(0, 0, w, h).data, out = new Uint8Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = px[i * 4 + 3] > 90 ? 1 : 0;
  landCache.set(key, out);
  return out;
}

// ------------------------------------------------------------------ state
const RANGES = ['1h', '24h', '7d', '30d'];
const state = {
  range: RANGES.includes(localStorage.getItem('range')) ? localStorage.getItem('range') : '24h', // shared with the dashboard
  ov: null, ph: null, map: null, log: null, world: null, updated: null, error: false,
  hover: null, // {chart, i}: a chart column under the pointer
};
// Moving dots on the map's arcs: lists of document cells, filled by build().
let arcPaths = [];

// ------------------------------------------------------------------ pages
// Presentation mode: the board shows one page at a time and moves on by
// itself, like a station board. Each page fills the board exactly.
const PAGES = [
  { id: 'overview', title: 'PI-HOLE', secs: 14, needs: 'ph', draw: pageOverview },
  { id: 'numbers', title: 'KEY NUMBERS', secs: 12, needs: 'ph', draw: pageNumbers },
  { id: 'map', title: 'WHERE REQUESTS GO', secs: 16, needs: 'map', draw: pageMap },
  { id: 'blocked', title: 'TOP BLOCKED', secs: 12, needs: 'ph', draw: (d, a) => pageList(d, a, 'blocked') },
  { id: 'allowed', title: 'TOP ALLOWED', secs: 12, needs: 'ph', draw: (d, a) => pageList(d, a, 'allowed') },
  { id: 'devices', title: 'DEVICES', secs: 12, needs: 'ph', draw: pageDevices },
  { id: 'unbound', title: 'UNBOUND', secs: 12, needs: 'ov', draw: pageUnbound },
  { id: 'requests', title: 'LATEST REQUESTS', secs: 16, needs: 'log', draw: pageRequests },
];
function pagesAvailable() {
  const ph = state.ph && state.ph.available, has = { ph, ov: !!state.ov, map: !!(state.world && state.map), log: !!(state.log && state.log.available && state.log.rows && state.log.rows.length) };
  const list = PAGES.filter((p) => has[p.needs]);
  return list.length ? list : [LOADING];
}
// Shown until the first data arrives (or while the server can't be reached).
const LOADING = { id: 'loading', title: '', secs: 3600, draw: (d, { x, y, w, h }) => {
  const t = state.error ? 'NO DATA' : 'LOADING', s = scaleFor(t, BIG, w, Math.floor(h / 3), 6);
  d.text(x + Math.floor((w - textWidth(t, BIG, s)) / 2), y + Math.floor((h - 7 * s) / 2), t, state.error ? C.BAD : C.LIT, BIG, s);
} };
const show = { page: 0, start: performance.now(), paused: false };

// The frame around every page: title and clock on top, page dots and the
// countdown to the next page at the bottom. Returns the content area.
function build(cols, rows) {
  const d = new Doc(cols);
  d.rows = rows;
  arcPaths = [];
  const M = cols >= 120 ? 4 : 2, W = cols - 2 * M;
  const pages = pagesAvailable(), page = pages[show.page % pages.length];
  const ov = state.ov, st = ov && ov.status && ov.status.running;

  // ---- top: DNS, the page's title, the clock
  let y = 3;
  const tw = d.text(M, y, 'DNS', C.LIT, BIG);
  d.text(M + tw + 8, y, fit(page.title, BIG, Math.floor(W * 0.55)), C.TEXT, BIG);
  const clock = hms.format(new Date());
  d.textRight(cols - M, y, clock, C.LIT, BIG);
  const status = state.error ? 'SERVER NOT REACHABLE' : !ov ? 'CONNECTING' : st ? `UNBOUND ${ov.status.version} · UP ${dur(ov.status.uptimeSec)} · LAST ${state.range.toUpperCase()}` : 'UNBOUND NOT REACHABLE';
  const sx = cols - M - textWidth(status, SMALL);
  d.rect(sx - 5, y + 10, 3, 3, state.error || (ov && !st) ? C.BAD : st ? C.GOOD : C.DIM);
  d.text(sx, y + 9, status, C.DIM);
  y += 17;
  d.rect(M, y, W, 1, C.FAINT);
  y += 4;

  // ---- bottom: page dots, hints, countdown bar
  const fy = rows - 12;
  d.rect(M, fy, W, 1, C.FAINT);
  let px = M;
  pages.forEach((p, i) => {
    const on = i === show.page % pages.length;
    d.rect(px, fy + 4, 3, 3, on ? C.LIT : C.FAINT);
    d.hit(px - 1, fy + 3, 5, 5, { click: () => goPage(i), label: p.title });
    px += 6;
  });
  const hint = show.paused ? 'PAUSED · SPACE TO RESUME · ← → PAGES · 1-4 RANGE · F FULL SCREEN · ESC EXIT'
    : '← → PAGES · SPACE PAUSE · 1-4 RANGE · F FULL SCREEN · ESC EXIT';
  d.textRight(cols - M, fy + 3, fit(hint, SMALL, cols - 2 * M - (px - M) - 4), C.DIM);
  const elapsed = (performance.now() - show.start) / 1000;
  const done = show.paused ? 0 : Math.min(1, elapsed / page.secs);
  d.rect(M, fy + 9, Math.round(W * done), 1, show.paused ? C.DIM : C.LIT);

  page.draw(d, { x: M, y, w: W, h: fy - 3 - y });
  return d;
}

// Largest scale (1..max) at which str fits in w × h.
function scaleFor(str, font, w, h, max = 8) {
  let s = 1;
  while (s < max && textWidth(str, font, s + 1) <= w && font.h * (s + 1) <= h) s++;
  return s;
}
function legend(d, x, y, items, maxX) {
  for (let [c, name] of items) {
    if (x + textWidth(name, SMALL) + 6 > maxX) name = fit(name.split(' (')[0], SMALL, maxX - x - 6);
    d.rect(x, y + 1, 3, 3, c);
    x += 5 + d.text(x + 5, y, name, C.DIM) + 7;
  }
}

function pageOverview(d, { x, y, w, h }) {
  const ph = state.ph;
  const a = full(ph.total), b = pct(ph.blocked, ph.total);
  const s = Math.min(scaleFor(a, BIG, Math.floor(w * 0.58), Math.floor(h * 0.3)), scaleFor(b, BIG, Math.floor(w * 0.36), Math.floor(h * 0.3)));
  d.text(x, y + 2, a, C.LIT, BIG, s);
  d.text(x, y + 4 + 7 * s, 'QUERIES', C.DIM);
  const bx = x + w - textWidth(b, BIG, s);
  d.text(bx, y + 2, b, C.ORANGE, BIG, s);
  d.text(bx, y + 4 + 7 * s, 'BLOCKED', C.DIM);
  let cy = y + 7 * s + 14;
  const sub = `${full(ph.blocked)} BLOCKED · ${(ph.total / ((ph.to - ph.from) / 60)).toFixed(0)} QUERIES A MINUTE ON AVERAGE`;
  const keys = [[C.ORANGE, 'BLOCKED'], [C.BLUE, 'FROM CACHE'], [C.GREEN, 'LOOKED UP']];
  const keysW = keys.reduce((a, [, n]) => a + textWidth(n, SMALL) + 12, 0);
  const subW = d.text(x, cy, fit(sub, SMALL, w), C.TEXT);
  if (subW + 12 + keysW <= w) legend(d, x + w - keysW + 7, cy, keys, x + w);
  else { cy += 9; legend(d, x, cy, keys, x + w); }
  cy += 10;
  columns(d, cy, x, w, ph.series.map((p) => [p.blocked, p.cache, p.forwarded]), [C.ORANGE, C.BLUE, C.GREEN],
    ph.series.map((p) => p.t), Math.max(8, y + h - cy - 20), 'ph', (i) => {
      const p = ph.series[i];
      return `${tickLabel(p.t, state.range)} · ${full(p.blocked + p.cache + p.forwarded)} QUERIES · ${full(p.blocked)} BLOCKED · ${full(p.cache)} CACHE · ${full(p.forwarded)} LOOKED UP`;
    });
}

function pageNumbers(d, { x, y, w, h }) {
  const ph = state.ph, ov = state.ov;
  const devs = (ph.devices || []).filter((v) => v.total > 0);
  const items = [
    ['ANSWERED FROM CACHE', pct(ph.cache + ph.stale, ph.total), `${full(ph.cache + ph.stale)} BY PI-HOLE`, C.LIT],
    ['BLOCKED', full(ph.blocked), `${pct(ph.blocked, ph.total)} OF ${full(ph.total)} QUERIES`, C.ORANGE],
    ['DEVICES', full(devs.length), devs.length ? `BUSIEST: ${devs[0].name || devs[0].ip}` : 'NONE IN THIS RANGE', C.LIT],
    ['DOMAINS ON BLOCKLISTS', compact(ph.listDomains), 'FROM YOUR PI-HOLE LISTS', C.LIT],
  ];
  if (ov) {
    const T = ov.totals || {}, q = T['total.num.queries'] || 0;
    items.push(['MEDIAN LOOKUP', ov.medianMs == null ? '–' : ms(ov.medianMs).replace(' ', ''), ov.avgMs == null ? 'NO UNCACHED LOOKUPS YET' : `AVERAGE ${ms(ov.avgMs)}`, C.LIT]);
    items.push(['DNSSEC-VALIDATED', pct(T['num.answer.secure'] || 0, q), `${full(T['num.answer.secure'])} ANSWERS SIGNED AND CHECKED`, C.GREEN]);
  }
  const per = w >= 200 ? 3 : 2, lines = Math.ceil(items.length / per);
  const cw = Math.floor((w - (per - 1) * 8) / per), ch = Math.floor(h / lines);
  items.forEach(([label, value, note, color], i) => {
    const tx = x + (i % per) * (cw + 8), ty = y + Math.floor(i / per) * ch + 2;
    d.text(tx, ty, fit(label, SMALL, cw), C.DIM);
    const s = scaleFor(value, BIG, cw, ch - 26, 7);
    d.text(tx, ty + 9, value, color, BIG, s);
    d.text(tx, ty + 9 + 7 * s + 4, fit(note, SMALL, cw), C.DIM);
  });
}

function pageMap(d, { x, y, w, h }) {
  const mp = state.map, world = state.world;
  const wide = w >= 150, listW = wide ? Math.min(84, Math.max(60, Math.floor(w * 0.26))) : 0;
  let mw = wide ? w - listW - 8 : w, mh = Math.round((mw * world.h) / world.w);
  const room = h - 12;
  if (mh > room) { mh = room; mw = Math.round((mh * world.w) / world.h); }
  const mx = x + (wide ? 0 : Math.floor((w - mw) / 2));
  const land = landCells(world, mw, mh);
  for (let j = 0; j < mh; j++) for (let i = 0; i < mw; i++) if (land[j * mw + i]) d.set(mx + i, y + j, C.LAND);
  const k = mw / world.w;
  const cell = (wx, wy) => [mx + Math.floor(wx * k), y + Math.floor(wy * k)];
  const locs = mp.locations || [], home = mp.home;
  if (home) {
    const [hx, hy] = project(world, home.lon, home.lat);
    locs.filter((l) => l.kind !== 'blocked').slice(0, 40).forEach((l, n) => {
      const [qx, qy] = project(world, l.lon, l.lat);
      const dx = qx - hx, dy = qy - hy, dist = Math.hypot(dx, dy);
      if (dist * k < 2) return;
      let nx = -dy / dist, ny = dx / dist;
      if (ny > 0) { nx = -nx; ny = -ny; }
      const bend = Math.min(dist * 0.28, 140), cx = (hx + qx) / 2 + nx * bend, cy = (hy + qy) / 2 + ny * bend;
      const steps = Math.ceil(dist * k * 2.5), path = [];
      for (let s = 0; s <= steps; s++) {
        const t = s / steps, a = (1 - t) * (1 - t), b = 2 * (1 - t) * t, c = t * t;
        const [px, py] = cell(a * hx + b * cx + c * qx, a * hy + b * cy + c * qy);
        const last = path[path.length - 1];
        if (!last || last[0] !== px || last[1] !== py) path.push([px, py]);
      }
      for (const [px, py] of path) d.set(px, py, C.ARC);
      arcPaths.push({ path, off: n * 0.37 });
    });
  }
  const max = Math.max(1, ...locs.map((l) => l.domains));
  for (const l of [...locs].reverse()) {
    const [px, py] = cell(...project(world, l.lon, l.lat));
    const big = l.domains >= max / 4 && mw >= 100;
    d.rect(px, py, big ? 2 : 1, big ? 2 : 1, l.kind === 'blocked' ? C.ORANGE : C.BLUE);
  }
  if (home) {
    const [px, py] = cell(...project(world, home.lon, home.lat));
    for (const [i, j] of [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1]]) d.set(px + i, py + j, C.LIT);
    d.text(px + 3, py - 7, 'HOME', C.LIT);
  }
  legend(d, x, y + mh + 4, [[C.LIT, home && home.city ? `HOME (${home.city})` : 'HOME'], [C.BLUE, 'ALLOWED'], [C.ORANGE, 'BLOCKED (WHERE IT WOULD HAVE GONE)']], wide ? x + mw : x + w);
  if (!wide) return;
  // countries beside the map, as many as fit
  const lx = x + w - listW;
  let ly = y;
  d.text(lx, ly, 'COUNTRIES', C.TEXT, BIG);
  d.text(lx, ly + 10, fit(`${full(mp.located)} NAMES PLACED`, SMALL, listW), C.DIM);
  ly += 20;
  const cs = (mp.countries || []).slice(0, Math.max(1, Math.floor((h - 22) / 9)));
  const cmax = Math.max(1, ...cs.map((c) => c.domains)), nw = Math.floor(listW * 0.55);
  for (const c of cs) {
    d.text(lx, ly, fit(c.name || c.cc, SMALL, nw), C.TEXT);
    const bwMax = listW - nw - 4 - textWidth('0000', SMALL) - 2;
    d.rect(lx + nw + 3, ly + 1, Math.max(1, Math.round((c.domains / cmax) * bwMax)), 3, C.BLUE);
    d.textRight(lx + listW, ly, full(c.domains), C.DIM);
    ly += 9;
  }
}

// A ranked list that fills the page: big type when there's room, like the
// lines of a departures board.
function pageList(d, { x, y, w, h }, which) {
  const ph = state.ph;
  const blocked = which === 'blocked';
  const rows = ((blocked ? ph.topBlocked : ph.topAllowed) || []).map((c) => [c.domain, c.n]);
  const total = blocked ? ph.blocked : ph.total - ph.blocked, color = blocked ? C.ORANGE : C.BLUE;
  d.text(x, y, blocked ? `MOST OFTEN STOPPED · ${full(ph.blocked)} BLOCKED IN ALL` : `MOST REQUESTED · ${full(total)} ALLOWED IN ALL`, C.DIM);
  y += 10;
  if (!rows.length) { d.text(x, y, 'NOTHING IN THIS RANGE', C.DIM, BIG); return; }
  const n = Math.min(rows.length, 10);
  const big = (h - 10) / n >= 11;
  const font = big ? BIG : SMALL, lh = Math.floor((h - 10) / n);
  const max = Math.max(...rows.slice(0, n).map((r) => r[1]));
  const pctW = textWidth('00.0%', font), valW = textWidth('000,000', font) + pctW + 6;
  const nameW = Math.floor(w * 0.5), barW = w - nameW - valW - 8;
  rows.slice(0, n).forEach(([name, v], i) => {
    const ty = y + i * lh;
    d.text(x, ty, fit(name, font, nameW), C.TEXT, font);
    d.rect(x + nameW + 4, ty + 1, Math.max(1, Math.round((v / max) * barW)), font.h - 2, color);
    d.textRight(x + w - pctW - 6, ty, full(v), C.TEXT, font);
    d.textRight(x + w, ty, pct(v, total), C.DIM, font);
  });
}

function pageDevices(d, { x, y, w, h }) {
  const devs = (state.ph.devices || []).filter((v) => v.total > 0);
  d.text(x, y, 'QUERIES PER DEVICE OVER THE RANGE, AND HOW MANY WERE BLOCKED', C.DIM);
  y += 10;
  const n = Math.min(devs.length, Math.max(1, Math.floor(h / 12)));
  const lh = Math.min(16, Math.floor((h - 10) / Math.max(1, n)));
  const nameW = Math.floor(w * 0.3), valW = textWidth('000,000', BIG) + 4, pW = textWidth('100% BLOCKED', SMALL);
  const sparkX = x + nameW + 4, sparkW = Math.max(10, w - nameW - valW - pW - 16), sh = Math.min(lh - 3, 9);
  devs.slice(0, n).forEach((v, k) => {
    const ty = y + k * lh;
    d.text(x, ty + 1, fit(v.name || v.ip, BIG, nameW), C.TEXT, BIG);
    const s = v.series || [], per = Math.max(1, Math.ceil(s.length / sparkW)), agg = [];
    for (let i = 0; i < s.length; i += per) agg.push(s.slice(i, i + per).reduce((a, b) => a + b, 0));
    const smax = Math.max(1, ...agg);
    agg.forEach((val, i) => { const hh = val ? Math.max(1, Math.round((val / smax) * sh)) : 0; for (let j = 0; j < hh; j++) d.set(sparkX + i, ty + sh - 1 - j, C.BLUE); });
    d.textRight(x + w - pW - 6, ty + 1, full(v.total), C.LIT, BIG);
    d.textRight(x + w, ty + 2, `${pct(v.blocked, v.total)} BLOCKED`, v.blocked / v.total > 0.3 ? C.ORANGE : C.DIM);
  });
}

function pageUnbound(d, { x, y, w, h }) {
  const ov = state.ov, T = ov.totals || {}, q = T['total.num.queries'] || 0;
  const a = full(q), s = scaleFor(a, BIG, Math.floor(w * 0.5), Math.floor(h * 0.28));
  d.text(x, y + 2, a, C.LIT, BIG, s);
  d.text(x, y + 4 + 7 * s, 'LOOKUPS · ONLY WHAT PI-HOLE DIDN\'T BLOCK OR HAVE CACHED', C.DIM);
  // three small figures beside the big one
  const sf = T['num.answer.rcode.SERVFAIL'] || 0;
  const side = [['CACHE HITS', pct(T['total.num.cachehits'] || 0, q)], ['MEDIAN', ov.medianMs == null ? '–' : ms(ov.medianMs).replace(' ', '')], ['SERVFAIL', full(sf)]];
  const sx = x + Math.floor(w * 0.55), sw = Math.floor((w * 0.45 - 12) / 3);
  side.forEach(([label, value], i) => {
    const tx = sx + i * (sw + 6);
    d.text(tx, y + 2, fit(label, SMALL, sw), C.DIM);
    d.text(tx, y + 10, value, C.TEXT, BIG, scaleFor(value, BIG, sw, 7 * s - 8, 3));
  });
  const cy = y + 7 * s + 16;
  columns(d, cy, x, w, ov.series.map((p) => [p.queries || 0]), [C.BLUE], ov.series.map((p) => p.t), Math.max(8, y + h - cy - 20), 'ub',
    (i) => `${tickLabel(ov.series[i].t, state.range)} · ${full(ov.series[i].queries)} QUERIES · ${full(ov.series[i].cacheHits)} CACHE HITS`);
}

// The request log as a departures board: time, device, name, result.
function pageRequests(d, { x, y, w, h }) {
  const log = state.log.rows || [];
  const font = w >= 200 ? BIG : SMALL, lh = font.h + (font === BIG ? 4 : 3);
  const tW = textWidth('00:00:00', font), devW = Math.floor(w * 0.22), resW = textWidth('LOOKED UP', font);
  const domX = x + tW + 6 + devW + 6, domW = x + w - resW - 6 - domX;
  d.text(x, y, 'TIME', C.DIM); d.text(x + tW + 6, y, 'DEVICE', C.DIM); d.text(domX, y, 'NAME', C.DIM); d.textRight(x + w, y, 'RESULT', C.DIM);
  y += 9;
  const n = Math.min(log.length, Math.floor((h - 9) / lh));
  for (const r of log.slice(0, n)) {
    const blocked = r.outcome === 'blocked', fwd = r.outcome === 'forwarded';
    d.text(x, y, hms.format(new Date(r.time * 1000)), C.DIM, font);
    d.text(x + tW + 6, y, fit(r.clientName || r.client, font, devW), C.DIM, font);
    d.text(domX, y, fit(r.domain, font, domW), blocked ? C.ORANGE : fwd ? C.LIT : C.TEXT, font);
    const res = blocked ? 'BLOCKED' : fwd ? 'LOOKED UP' : r.outcome === 'cache' || r.outcome === 'stale' ? 'CACHE' : String(r.outcome || '').toUpperCase();
    d.textRight(x + w, y, fit(res, font, resW), blocked ? C.ORANGE : fwd ? C.GREEN : C.DIM, font);
    y += lh;
  }
}

// Columns of discs from the bottom up, one stack per interval (several
// intervals share a column when there are more than the board is wide).
// parts[i] is the values per colour; returns the next free row.
function columns(d, y, x, w, parts, colors, times, H, id, info) {
  const n = parts.length;
  if (!n) return y;
  const tot = parts.map((p) => p.reduce((a, b) => a + b, 0));
  const axisW = textWidth(compact(Math.max(...tot)), SMALL) + 2;
  const cx0 = x + axisW, cw = w - axisW;
  const per = Math.max(1, Math.ceil(n / cw));
  const groups = [];
  for (let i = 0; i < n; i += per) groups.push([i, Math.min(n, i + per)]);
  // Column g covers [gx(g), gx(g + 1)); a gap of one disc when there's room.
  const G = groups.length, gx = (g) => cx0 + Math.floor((g * cw) / G);
  const gapped = cw / G >= 3;
  const sums = groups.map(([a, b]) => colors.map((_, k) => { let s = 0; for (let i = a; i < b; i++) s += parts[i][k]; return s; }));
  const max = Math.max(1, ...sums.map((s) => s.reduce((a, b) => a + b, 0)));
  d.textRight(cx0 - 2, y, compact(max), C.DIM);
  d.textRight(cx0 - 2, y + H - 5, '0', C.DIM);
  const hov = state.hover && state.hover.chart === id ? state.hover.i : null;
  groups.forEach(([a], g) => {
    const s = sums[g], total = s.reduce((p, q) => p + q, 0);
    let lit = Math.round((total / max) * H);
    if (total > 0 && lit === 0) lit = 1;
    let row = 0, cum = 0;
    const dim = hov != null && hov !== g;
    s.forEach((v, k) => {
      cum += v;
      const upTo = k === s.length - 1 ? lit : Math.min(lit, Math.round((cum / max) * H));
      const x0 = gx(g), bw = Math.max(1, gx(g + 1) - x0 - (gapped ? 1 : 0));
      for (; row < upTo; row++) for (let b = 0; b < bw; b++) d.set(x0 + b, y + H - 1 - row, dim ? C.FAINT : colors[k]);
    });
    d.hit(gx(g), y, Math.max(1, gx(g + 1) - gx(g)), H, { hover: { chart: id, i: g, a } });
  });
  y += H + 2;
  // time labels: first, middle, last
  const labels = [0, Math.floor(groups.length / 2), groups.length - 1];
  for (const g of labels) {
    const t = tickLabel(times[groups[g][0]], state.range), lx = gx(g);
    if (g === 0) d.text(lx, y, t, C.DIM);
    else if (g === groups.length - 1) d.textRight(x + w, y, t, C.DIM);
    else d.text(lx - Math.floor(textWidth(t, SMALL) / 2), y, t, C.DIM);
  }
  y += 8;
  // the hovered column's numbers, on the board
  if (hov != null) d.text(x, y, fit(info(groups[hov][0]), SMALL, w), C.TEXT);
  return y + 10;
}

// ------------------------------------------------------------------ board
// The screen: rows × cols discs. shown[] is the colour each disc shows
// (or is flipping to); flips run in a requestAnimationFrame loop.
const canvas = $('board'), ctx = canvas.getContext('2d');
const FLIP_MS = 170;
let pitch = 8, cols = 0, rows = 0, ox = 0, oy = 0, dpr = 1;
let doc = null; const topRow = 0; // pages fill the board; nothing scrolls
let from, to, t0, lvl, active = [], sprites = [], raf = 0;

function measure() {
  dpr = window.devicePixelRatio || 1;
  const vw = document.documentElement.clientWidth, vh = window.innerHeight;
  // About 290 discs across a laptop screen; bigger discs on phones.
  pitch = vw < 600 ? Math.max(4, Math.floor(vw / 92)) : Math.max(4, Math.min(8, Math.round(vw / 290)));
  cols = Math.floor(vw / pitch);
  rows = Math.ceil(vh / pitch) + 1;
  ox = Math.floor((vw - cols * pitch) / 2);
  oy = 0;
  canvas.width = Math.round(vw * dpr);
  canvas.height = Math.round(vh * dpr);
  canvas.style.width = vw + 'px';
  canvas.style.height = vh + 'px';
  // One pre-drawn disc per colour, with a soft highlight up and to the left.
  const size = Math.ceil(pitch * dpr);
  sprites = COLORS.map((col, i) => {
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const g = c.getContext('2d'), r = size * 0.42, m = size / 2;
    const grad = g.createRadialGradient(m - r * 0.35, m - r * 0.4, r * 0.1, m, m, r);
    grad.addColorStop(0, i === 0 ? '#202227' : mix(col, '#ffffff', 0.45));
    grad.addColorStop(0.65, col);
    grad.addColorStop(1, mix(col, '#000000', 0.25));
    g.fillStyle = grad;
    g.beginPath(); g.arc(m, m, r, 0, Math.PI * 2); g.fill();
    return c;
  });
  from = new Uint8Array(rows * cols);
  to = new Uint8Array(rows * cols);
  t0 = new Float64Array(rows * cols).fill(-1);
  lvl = new Int8Array(rows * cols).fill(-1);
  measure.vw = vw; measure.vh = vh;
  active = [];
}
function mix(a, b, t) {
  const p = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const [x, y] = [p(a), p(b)];
  return '#' + x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, '0')).join('');
}

function drawCell(i, c, s = 1) {
  const col = i % cols, row = (i - col) / cols;
  const x = (ox + col * pitch) * dpr, y = (oy + row * pitch) * dpr, size = sprites[0].width;
  ctx.clearRect(x, y, size, size);
  if (s <= 0.02) return;
  const h = size * s;
  ctx.drawImage(sprites[c], x, y + (size - h) / 2, size, h);
}

// The colour the board should show at screen cell i: the document, plus
// the moving dots on the map's arcs.
let overlay = new Map();
function wanted(i) {
  const col = i % cols, row = (i - col) / cols, di = (row + topRow) * cols + col;
  const o = overlay.get(di);
  if (o != null) return o;
  return doc ? doc.get(col, row + topRow) : 0;
}

// Flip every screen disc that should change. Discs further right start a
// little later, so the change sweeps across the board.
function retarget(instant = false, wave = 1.1) {
  const now = performance.now();
  const anim = !instant && !reducedMotion.matches;
  for (let i = 0; i < rows * cols; i++) {
    const c = wanted(i);
    if (c === to[i]) continue;
    if (!anim) { from[i] = to[i] = c; t0[i] = -1; drawCell(i, c); continue; }
    const col = i % cols;
    const start = now + col * wave + ((i * 2654435761) % 997) / 997 * 35;
    if (t0[i] < 0) { from[i] = to[i]; t0[i] = start; lvl[i] = -1; active.push(i); }
    else if (now - t0[i] > FLIP_MS / 2) { from[i] = to[i]; t0[i] = start; lvl[i] = -1; } // already showing the new side: flip again
    to[i] = c;
  }
  if (anim && active.length && !raf) raf = requestAnimationFrame(frame);
}
function retargetCells(list) {
  const now = performance.now();
  for (const i of list) {
    if (i < 0 || i >= rows * cols) continue;
    const c = wanted(i);
    if (c === to[i]) continue;
    if (reducedMotion.matches) { from[i] = to[i] = c; drawCell(i, c); continue; }
    if (t0[i] < 0) { from[i] = to[i]; t0[i] = now; lvl[i] = -1; active.push(i); }
    to[i] = c;
  }
  if (active.length && !raf) raf = requestAnimationFrame(frame);
}
function frame(now) {
  raf = 0;
  const next = [];
  for (const i of active) {
    const p = (now - t0[i]) / FLIP_MS;
    if (p < 0) { next.push(i); continue; }
    if (p >= 1 || from[i] === to[i]) { drawCell(i, to[i]); from[i] = to[i]; t0[i] = -1; lvl[i] = -1; continue; }
    // Five steps per flip: old side narrowing, edge on, new side widening.
    // Each disc is redrawn only when its step changes, which keeps a
    // board-wide flip cheap.
    const L = Math.min(4, Math.floor(p * 5));
    if (L !== lvl[i]) {
      lvl[i] = L;
      drawCell(i, L < 2 ? from[i] : to[i], [0.6, 0.2, 0, 0.2, 0.6][L]);
    }
    next.push(i);
  }
  active = next;
  if (active.length) raf = requestAnimationFrame(frame);
}

// Rebuild the page and flip whatever changed. A new page sweeps across
// more slowly than an update.
function rebuild(instant, wave) {
  doc = build(cols, Math.floor(measure.vh / pitch));
  retarget(instant, wave);
  updateText();
}
function boot() {
  measure();
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  for (let i = 0; i < rows * cols; i++) drawCell(i, 0);
  rebuild(false, 2.2); // the first time, everything flips in
}

// ---- the page cycle
function goPage(i) {
  const n = pagesAvailable().length;
  show.page = ((i % n) + n) % n;
  show.start = performance.now();
  state.hover = null;
  overlay = new Map();
  rebuild(false, 2.2);
}
setInterval(() => {
  if (document.hidden || !doc) return;
  const pages = pagesAvailable(), page = pages[show.page % pages.length];
  // Paused, or someone is reading a column: the countdown waits.
  if (show.paused || state.hover) show.start += 500;
  if (performance.now() - show.start >= page.secs * 1000) goPage(show.page + 1);
  else rebuild(); // the clock and the countdown bar
}, 500);

// ---- moving dots on the arcs
function tickArcs(now) {
  if (reducedMotion.matches || !doc) return;
  const next = new Map();
  for (const a of arcPaths) {
    const n = a.path.length, period = Math.min(4500, Math.max(1400, n * 45));
    const t = ((now / period + a.off) % 1);
    const k = Math.floor(t * n);
    for (let j = 0; j < 2; j++) {
      const p = a.path[k - j];
      if (p && doc.get(p[0], p[1]) === C.ARC) next.set(p[1] * cols + p[0], j ? C.BLUE : C.TEXT);
    }
  }
  const changed = new Set([...overlay.keys(), ...next.keys()]);
  overlay = next;
  const list = [];
  for (const di of changed) { const r = Math.floor(di / cols) - topRow; if (r >= 0 && r < rows) list.push(r * cols + (di % cols)); }
  retargetCells(list);
}
setInterval(() => { if (!document.hidden) tickArcs(performance.now()); }, 110);

// ---- pointer: hover a column for its numbers; click a range or a link
function hitAt(e) {
  if (!doc) return null;
  const col = Math.floor((e.clientX - ox) / pitch), row = Math.floor((e.clientY - oy) / pitch) + topRow;
  return doc.hits.find((h) => col >= h.x0 && col < h.x1 && row >= h.y0 && row < h.y1) || null;
}
canvas.addEventListener('pointermove', (e) => {
  const h = hitAt(e);
  canvas.classList.toggle('link', !!(h && h.click));
  const hv = h && h.hover ? h.hover : null;
  const same = (a, b) => (a && b ? a.chart === b.chart && a.i === b.i : a === b);
  if (!same(hv, state.hover)) { state.hover = hv; rebuild(); }
});
canvas.addEventListener('pointerleave', () => { if (state.hover) { state.hover = null; rebuild(); } });
canvas.addEventListener('click', (e) => { const h = hitAt(e); if (h && h.click) h.click(); else goPage(show.page + 1); });
document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const i = ['1', '2', '3', '4'].indexOf(e.key);
  if (i >= 0) setRange(RANGES[i]);
  else if (e.key === 'ArrowRight') goPage(show.page + 1);
  else if (e.key === 'ArrowLeft') goPage(show.page - 1);
  else if (e.key === ' ') { e.preventDefault(); show.paused = !show.paused; rebuild(); }
  else if (e.key === 'f' || e.key === 'F') {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen?.().catch(() => {});
  } else if (e.key === 'Escape' && !document.fullscreenElement) location.href = './';
});
setInterval(() => {
  if (document.documentElement.clientWidth !== measure.vw || window.innerHeight !== measure.vh) window.dispatchEvent(new Event('resize'));
}, 500);
let resizeT;
window.addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(() => { measure(); for (let i = 0; i < rows * cols; i++) drawCell(i, 0); overlay = new Map(); rebuild(true); }, 150); });

// ------------------------------------------------------------------ data
function setRange(r) {
  if (r === state.range) return;
  state.range = r;
  localStorage.setItem('range', r);
  state.hover = null;
  rebuild(false, 2.2);
  load();
}
const getJSON = (u) => fetch(u).then((r) => (r.ok ? r.json() : null)).catch(() => null);
let loading = false;
async function load() {
  if (loading) return;
  loading = true;
  const range = state.range, q = `range=${encodeURIComponent(range)}`;
  try {
    const [ov, ph, mp, log, world] = await Promise.all([
      getJSON(`api/overview?${q}`), getJSON(`api/pihole?${q}`), getJSON(`api/map?${q}&filter=all`),
      getJSON(`api/log?${q}`), state.world ? state.world : getJSON('world.json'),
    ]);
    if (range !== state.range) return;
    state.error = !ov;
    if (ov) state.ov = ov;
    if (ph) state.ph = ph;
    if (mp) state.map = mp;
    if (log) state.log = log;
    if (world) state.world = world;
    state.updated = new Date();
    rebuild();
  } finally {
    loading = false;
    if (range !== state.range) load();
  }
}

// The same numbers as text, for screen readers.
function updateText() {
  const ph = state.ph && state.ph.available ? state.ph : null, ov = state.ov;
  const lines = [];
  if (ph) lines.push(`Pi-hole, last ${state.range}: ${full(ph.total)} queries, ${pct(ph.blocked, ph.total)} blocked, ${pct(ph.cache + ph.stale, ph.total)} answered from cache.`);
  if (state.map && state.map.countries) lines.push(`Where requests go: ${state.map.countries.slice(0, 5).map((c) => `${c.name || c.cc} ${full(c.domains)}`).join(', ')}.`);
  if (ph && ph.topBlocked) lines.push(`Top blocked: ${ph.topBlocked.slice(0, 5).map((c) => `${c.domain} ${full(c.n)}`).join(', ')}.`);
  if (ov) lines.push(`Unbound: ${full((ov.totals || {})['total.num.queries'])} lookups, median ${ms(ov.medianMs).toLowerCase()}.`);
  $('text-body').textContent = lines.join(' ') || 'Loading…';
}

boot();
load();
setInterval(() => { if (!document.hidden) load(); }, 30000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
