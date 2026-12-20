'use strict';
// Unbound dashboard. Plain DOM + SVG, no dependencies. Every string that comes
// from the API (zones, record data, names) is inserted with textContent.

const $ = (id) => document.getElementById(id);
const SVGNS = 'http://www.w3.org/2000/svg';
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

const state = {
  range: localStorage.getItem('range') || '24h',
  data: null,
  servers: null,
  map: null,
  world: null,
  showAllServers: false,
  tables: {},
  loading: false,
  ph: null, // /api/pihole
  mapFilter: 'all',
  mapClient: '',
  log: { rows: [], next: 0, pages: 0, shown: 15, outcome: '', client: '', q: '', available: true, error: '' },
};

// ------------------------------------------------------------------ helpers

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'style') el.style.cssText = v; // CSSOM: allowed by the CSP, unlike style attributes
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

function s(tag, attrs, ...kids) {
  const el = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null) continue;
    if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid) el.append(kid);
  return el;
}

const nf = new Intl.NumberFormat();
const full = (n) => nf.format(Math.round(n || 0));
function compact(n) {
  n = n || 0;
  if (n < 10000) return full(n);
  if (n < 1e6) return (n / 1e3).toFixed(n < 1e5 ? 1 : 0).replace(/\.0$/, '') + 'K';
  return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
}
function ms(v) {
  if (v == null || isNaN(v)) return '–';
  if (v < 1) return '<1 ms';
  if (v < 10) return v.toFixed(1) + ' ms';
  if (v < 1000) return Math.round(v) + ' ms';
  return (v / 1000).toFixed(v < 10000 ? 2 : 1) + ' s';
}
const mb = (b) => (b / 1048576).toFixed(b < 10485760 ? 1 : 0) + ' MB';
function pct(a, b) {
  if (!b) return '–';
  const p = (a / b) * 100;
  if (p === 0) return '0%';
  if (p < 0.1) return '<0.1%';
  return (p < 10 ? p.toFixed(1) : Math.round(p)) + '%';
}
function dur(sec) {
  sec = Math.floor(sec || 0);
  const d = Math.floor(sec / 86400), hh = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  if (d) return `${d}d ${hh}h`;
  if (hh) return `${hh}h ${m}m`;
  return `${m}m`;
}
const hm = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
const day = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric' });
const dayHour = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const monthDay = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
function tickLabel(t) {
  const d = new Date(t * 1000);
  if (state.range === '1h' || state.range === '24h') return hm.format(d);
  if (state.range === '7d') return day.format(d);
  return monthDay.format(d);
}
function spanLabel(t, bucketSec) {
  const a = new Date(t * 1000), b = new Date((t + bucketSec) * 1000);
  if (bucketSec <= 900) return `${hm.format(a)}–${hm.format(b)}`;
  return `${dayHour.format(a)} – ${hm.format(b)}`;
}

// Small inline icons (stroke, 14px) so status never relies on colour alone.
const ICONS = {
  check: 'M20 6 9 17l-5-5',
  alert: 'M12 9v4m0 4h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z',
  x: 'M18 6 6 18M6 6l12 12',
  lock: 'M7 11V7a5 5 0 0 1 10 0v4M5 11h14v10H5z',
  unlock: 'M7 11V7a5 5 0 0 1 9.9-1M5 11h14v10H5z',
  clock: 'M12 7v5l3 2M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z',
  bolt: 'M13 2 4 14h7l-1 8 9-12h-7z',
  expand: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  pin: 'M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11ZM12 12.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z',
};
function icon(name, color) {
  const el = s('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' },
    s('path', { d: ICONS[name] }));
  if (color) el.style.color = color;
  return el;
}

// Nice y-axis: max rounded up to 1/2/2.5/5 × 10^k with 3–4 ticks.
function niceScale(max) {
  if (!(max > 0)) return { max: 1, step: 1 };
  const raw = max / 3;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((st) => st >= raw);
  return { max: Math.ceil(max / step) * step, step };
}

// ------------------------------------------------------------------ tooltip

const tip = $('tip');
function showTip(x, y, value, label, more, keyClass) {
  tip.replaceChildren(h('strong', { text: value }), h('span', {}, h('span', { class: keyClass ? `key ${keyClass}` : 'key' }), label),
    more ? h('span', { class: 'more', text: more }) : null);
  tip.hidden = false;
  const r = tip.getBoundingClientRect();
  let left = x + 14, top = y - r.height - 12;
  if (left + r.width > window.innerWidth - 8) left = x - r.width - 14;
  if (top < 8) top = y + 16;
  tip.style.left = Math.max(8, left) + 'px';
  tip.style.top = top + 'px';
}
const hideTip = () => { tip.hidden = true; };

// ------------------------------------------------------------------ charts

// Line (optionally with an area wash) over time, gaps where there's no data.
function timeChart(fig, pts, opts) {
  fig.replaceChildren();
  const vals = pts.map((p) => p.v);
  const has = vals.some((v) => v != null);
  if (!has) {
    fig.append(h('p', { class: 'empty', text: opts.empty || 'No data in this range yet.' }));
    return;
  }
  const W = Math.max(280, fig.clientWidth), PH = opts.height || 160;
  const padT = 16, padB = 24, padR = 12;
  const { max, step } = niceScale(Math.max(...vals.filter((v) => v != null)));
  const ticks = [];
  for (let v = 0; v <= max + 1e-9; v += step) ticks.push(v);
  const padL = Math.max(...ticks.map((t) => opts.axis(t).length)) * 6.5 + 10;
  const iw = W - padL - padR;
  const n = pts.length;
  const x = (i) => padL + (n === 1 ? iw / 2 : (i * iw) / (n - 1));
  const y = (v) => padT + PH - (v / max) * PH;
  const svg = s('svg', { viewBox: `0 0 ${W} ${PH + padT + padB}`, height: PH + padT + padB, tabindex: 0, role: 'img', 'aria-label': opts.label });

  for (const t of ticks) {
    svg.append(s('line', { class: t === 0 ? 'baseline' : 'gridline', x1: padL, x2: W - padR, y1: y(t), y2: y(t) }));
    svg.append(s('text', { class: 'tick', x: padL - 8, y: y(t) + 4, 'text-anchor': 'end', text: opts.axis(t) }));
  }
  // x ticks: about one per 110px
  const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(iw / 110))));
  for (let i = 0; i < n; i += every) {
    svg.append(s('text', { class: 'tick', x: x(i), y: PH + padT + 18, 'text-anchor': i === 0 ? 'start' : 'middle', text: tickLabel(pts[i].t) }));
  }

  // Segments split at gaps.
  let seg = [];
  const segs = [];
  vals.forEach((v, i) => {
    if (v == null) { if (seg.length) segs.push(seg); seg = []; }
    else seg.push(i);
  });
  if (seg.length) segs.push(seg);
  for (const sg of segs) {
    const line = sg.map((i, k) => `${k ? 'L' : 'M'}${x(i).toFixed(1)},${y(vals[i]).toFixed(1)}`).join('');
    if (opts.area) {
      svg.append(s('path', { class: 'area', d: `${line}L${x(sg[sg.length - 1]).toFixed(1)},${y(0)}L${x(sg[0]).toFixed(1)},${y(0)}Z` }));
    }
    if (sg.length === 1) svg.append(s('circle', { class: 'cross-dot', cx: x(sg[0]), cy: y(vals[sg[0]]), r: 3 }));
    else svg.append(s('path', { class: 'line', d: line }));
  }
  // End marker + value: the one direct label.
  const last = vals.reduce((acc, v, i) => (v != null ? i : acc), -1);
  svg.append(s('circle', { class: 'cross-dot', cx: x(last), cy: y(vals[last]), r: 4 }));
  svg.append(s('text', { class: 'endlabel', x: x(last) - 8, y: Math.max(12, y(vals[last]) - 10), 'text-anchor': 'end', text: opts.fmt(vals[last]) }));

  // Crosshair.
  const cross = s('line', { class: 'cross', y1: padT, y2: padT + PH, visibility: 'hidden' });
  const dot = s('circle', { class: 'cross-dot', r: 4, visibility: 'hidden' });
  svg.append(cross, dot);
  let cur = last;
  const show = (i, cx, cy) => {
    cur = Math.max(0, Math.min(n - 1, i));
    const v = vals[cur];
    cross.setAttribute('x1', x(cur)); cross.setAttribute('x2', x(cur));
    cross.setAttribute('visibility', 'visible');
    if (v != null) { dot.setAttribute('cx', x(cur)); dot.setAttribute('cy', y(v)); dot.setAttribute('visibility', 'visible'); }
    else dot.setAttribute('visibility', 'hidden');
    const r = svg.getBoundingClientRect();
    const px = cx ?? r.left + (x(cur) / W) * r.width;
    const py = cy ?? r.top + ((v != null ? y(v) : padT) / (PH + padT + padB)) * r.height;
    showTip(px, py, v == null ? 'No data' : opts.fmt(v), spanLabel(pts[cur].t, state.data.bucketSec));
  };
  const hide = () => { cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); hideTip(); };
  svg.addEventListener('pointermove', (e) => {
    const r = svg.getBoundingClientRect();
    const sx = ((e.clientX - r.left) / r.width) * W;
    show(Math.round(((sx - padL) / iw) * (n - 1)), e.clientX, e.clientY);
  });
  svg.addEventListener('pointerleave', hide);
  svg.addEventListener('focus', () => show(cur));
  svg.addEventListener('blur', hide);
  svg.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') { show(cur - 1); e.preventDefault(); }
    if (e.key === 'ArrowRight') { show(cur + 1); e.preventDefault(); }
  });
  fig.append(svg);
}

const HIST_LABELS = ['<2 ms', '2 ms', '4 ms', '8 ms', '16 ms', '33 ms', '66 ms', '131 ms', '262 ms', '524 ms', '1 s', '2 s', '4 s', '≥8 s'];
function binName(b, i) {
  if (i === 0) return 'under 2 ms';
  if (b.hi < 0) return '8 s or more';
  const f = (v) => (v < 1 ? Math.round(v * 1000) + ' ms' : v + ' s');
  return `${f(b.lo)} – ${f(b.hi)}`;
}

function columnChart(fig, bins) {
  fig.replaceChildren();
  const total = bins.reduce((a, b) => a + b.count, 0);
  if (!total) { fig.append(h('p', { class: 'empty', text: 'No uncached lookups in this range yet.' })); return; }
  const W = Math.max(280, fig.clientWidth), PH = 140, padT = 18, padB = 24, padL = 4, padR = 4;
  const n = bins.length, band = (W - padL - padR) / n, bw = Math.min(24, band * 0.62);
  const max = Math.max(...bins.map((b) => b.count));
  const y = (v) => padT + PH - (v / max) * PH;
  const svg = s('svg', { viewBox: `0 0 ${W} ${PH + padT + padB}`, height: PH + padT + padB, role: 'img', 'aria-label': 'Lookup time distribution' });
  svg.append(s('line', { class: 'baseline', x1: padL, x2: W - padR, y1: y(0), y2: y(0) }));
  const labelEvery = band < 34 ? 3 : band < 48 ? 2 : 1;
  const peak = bins.findIndex((b) => b.count === max);
  bins.forEach((b, i) => {
    const cx = padL + band * i + band / 2;
    if (b.count > 0) {
      const top = y(b.count), hgt = Math.max(2, y(0) - top), r = Math.min(4, hgt, bw / 2);
      // 4px rounded data end, square at the baseline.
      const x0 = cx - bw / 2, x1 = cx + bw / 2, yb = y(0), yt = yb - hgt;
      const col = s('path', { class: 'col', d: `M${x0},${yb}V${yt + r}Q${x0},${yt} ${x0 + r},${yt}H${x1 - r}Q${x1},${yt} ${x1},${yt + r}V${yb}Z` });
      svg.append(col);
      if (i === peak) svg.append(s('text', { class: 'endlabel', x: cx, y: yt - 6, 'text-anchor': 'middle', text: pct(b.count, total) }));
      const hit = s('rect', { x: cx - band / 2, y: padT, width: band, height: PH, fill: 'transparent', tabindex: 0, 'aria-label': `${binName(b, i)}: ${full(b.count)} lookups` });
      const on = (e) => {
        col.classList.add('hover');
        const r = hit.getBoundingClientRect();
        showTip(e?.clientX ?? r.left + r.width / 2, e?.clientY ?? r.top + r.height / 2, `${full(b.count)} lookups · ${pct(b.count, total)}`, binName(b, i));
      };
      const off = () => { col.classList.remove('hover'); hideTip(); };
      hit.addEventListener('pointermove', on);
      hit.addEventListener('pointerleave', off);
      hit.addEventListener('focus', () => on());
      hit.addEventListener('blur', off);
      svg.append(hit);
    }
    if (i % labelEvery === 0 || i === n - 1) {
      svg.append(s('text', { class: 'tick', x: cx, y: PH + padT + 18, 'text-anchor': 'middle', text: HIST_LABELS[i] }));
    }
  });
  fig.append(svg);
}

// ---- flip-dot figures
// Big numbers are drawn as a 5×7 grid of discs per character, like a
// flip-dot sign. When a figure changes, only the discs that change flip,
// column by column from the left.
const DOT_FONT = {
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
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  '<': ['0001', '0010', '0100', '1000', '0100', '0010', '0001'],
  '–': ['000', '000', '000', '111', '000', '000', '000'],
  '-': ['000', '000', '000', '111', '000', '000', '000'],
  ',': ['00', '00', '00', '00', '01', '01', '10'],
  '.': ['0', '0', '0', '0', '0', '0', '1'],
  ' ': ['00', '00', '00', '00', '00', '00', '00'],
};
DOT_FONT['\u00a0'] = DOT_FONT['\u202f'] = DOT_FONT[' ']; // locales that group digits with a space
// Columns of 7 booleans, one blank column between characters; null if a
// character isn't in the dot font.
function dotColumns(text) {
  const cols = [];
  for (const ch of String(text)) {
    const g = DOT_FONT[ch];
    if (!g) return null;
    if (cols.length) cols.push([0, 0, 0, 0, 0, 0, 0]);
    for (let c = 0; c < g[0].length; c++) cols.push(g.map((row) => row[c] === '1'));
  }
  return cols;
}
// Draws text into el as discs. prev is what el showed before, so only the
// discs that differ flip (figures are compared from the right, where the
// units are). Falls back to plain text for anything not in the dot font.
function flipDots(el, text, prev) {
  const cols = dotColumns(text);
  if (!cols) { el.classList.remove('dots'); el.textContent = text; return; }
  const was = prev == null ? null : dotColumns(prev);
  el.classList.add('dots');
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', text);
  el.style.setProperty('--cols', cols.length);
  const animate = !reducedMotion.matches && typeof Element.prototype.animate === 'function';
  const frag = document.createDocumentFragment();
  cols.forEach((col, c) => {
    const old = was && was[was.length - cols.length + c];
    col.forEach((lit, r) => {
      const d = document.createElement('i');
      if (lit) d.className = 'on';
      frag.append(d);
      if (animate && (old ? old[r] !== lit : lit)) {
        d.animate([{ transform: 'rotateX(90deg)' }, { transform: 'none' }],
          { duration: 260, delay: c * 18 + r * 6, easing: 'cubic-bezier(.3,1.4,.6,1)', fill: 'backwards' });
      }
    });
  });
  el.replaceChildren(frag);
  el.dataset.text = text;
}
// The figures that stay on the page: flip from what they showed last.
function setFigure(id, text) {
  const el = $(id);
  if (el.dataset.text === text) return;
  flipDots(el, text, el.dataset.text ?? null);
}
const tileShown = new Map(); // tile label -> last value, so tiles flip only what changed

// Equal Earth, the same formula and frame as tools/worldmap/gen.mjs.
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
function placeName(l) {
  const parts = [l.city || l.region, l.country].filter(Boolean);
  return parts.length ? parts.join(', ') : 'Unknown place';
}
// Up to 4 of a place's names; `first` (the name the reader came from via
// "Show on map") leads, so they can see it's there.
function examplesText(l, first) {
  const names = first ? [first, ...l.examples.filter((d) => d !== first)] : l.examples;
  const ex = names.slice(0, 4).join(', ');
  return l.domains > 4 ? `${ex} +${full(l.domains - 4)} more` : ex;
}

// Pulse colours follow the device that sent the traffic: the two busiest
// devices in the range (Pi-hole's device list, busiest first) get their
// own colour, every other device shares one. Two is all a map's scattered
// marks keep apart for every reader (checked for colour blindness against
// the arcs' blue), so the rest fold into "other". The slot follows the
// device, not the filter, so a device keeps its colour when it's picked.
const PULSE_SLOTS = 2;
function deviceSlot(devices, ip) {
  const i = (devices || []).findIndex((d) => d.ip === ip);
  return i >= 0 && i < PULSE_SLOTS ? i + 1 : 0; // 0: other devices
}
function deviceColors() {
  const css = getComputedStyle(document.documentElement);
  return [css.getPropertyValue('--device-other').trim(), css.getPropertyValue('--device-1').trim(), css.getPropertyValue('--device-2').trim()];
}

let mapSeq = 0;
// The visible part of the map in map units. Until the reader zooms or pans
// (mapAuto), it is fitted to home and the places on each redraw; after that
// it is kept, so a data refresh doesn't undo their zoom.
let mapView = null, mapAuto = true;
const MAP_MAX_ZOOM = 64; // deep enough to pull apart places in one metro area
const MAP_FIT_MAX_ZOOM = 6; // the fitted view never zooms in further than this
const MAP_CLUSTER_PX = 12; // places closer than this on screen are drawn as one group

let activeMapGL = null, mapGLLosses = 0; // after three lost contexts, stay with the 2D map
let mapLive = null; // the map on screen takes live requests through this
function mapChart(fig, world, data) {
  if (stopPulses) stopPulses();
  mapLive = null;
  if (activeMapGL) { activeMapGL.destroy(); activeMapGL = null; }
  fig.replaceChildren();
  if (!world) { fig.append(h('p', { class: 'empty', text: 'Loading the map…' })); return; }
  const W = world.w, H = world.h;
  const seq = ++mapSeq;
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', tabindex: 0, class: 'map-svg',
    'aria-label': 'World map: lines run from home to where allowed names resolve; blocked names are marked where they would have gone. Plus and minus zoom, 0 fits it to the places, arrow keys step through places, Enter opens a group; the table lists them all.' });
  const locs = (data && data.locations) || [];
  const max = Math.max(1, ...locs.map((l) => l.domains));
  const share = (n) => Math.sqrt(n / max);
  // Screen sizes in px; converted to map units at the current zoom.
  // The smallest place is one board disc (its 1 px dark rim sits outside
  // the disc's edge), the busiest a little over two.
  const minPx = BOARD_PITCH * 0.36 + 0.5;
  const dotPx = (n) => minPx + 2.5 * share(n); // 3–5.5 px radius
  const pts = locs.map((l) => { const [x, y] = project(world, l.lon, l.lat); return { l, x, y, rpx: dotPx(l.domains) }; });

  const home = data && data.home;
  let hx = 0, hy = 0;
  const pulses = []; // requests in flight, live (drawn by WebGL, or the 2D fallback)
  const devColors = deviceColors();
  const basePx = Math.max(280, fig.clientWidth) / W; // for pulse timing at full view
  const arcList = []; // the arcs as curves, for WebGL
  const extent = pts.map((p) => [p.x, p.y]); // what the fitted view must show
  if (home) {
    [hx, hy] = project(world, home.lon, home.lat);
    const arcs = s('g', { class: 'arcs', 'aria-hidden': 'true' });
    // Lines only for traffic that happened: blocked names never left home.
    pts.filter((p) => p.l.kind !== 'blocked').slice(0, 40).forEach((p, i) => {
      const dx = p.x - hx, dy = p.y - hy, d = Math.hypot(dx, dy);
      if (d < 0.5) return; // same place as home
      let nx = -dy / d, ny = dx / d;
      if (ny > 0) { nx = -nx; ny = -ny; } // bow to the north
      const bend = Math.min(d * 0.28, 140);
      const cx = (hx + p.x) / 2 + nx * bend, cy = (hy + p.y) / 2 + ny * bend;
      extent.push([(hx + p.x) / 2 + (nx * bend) / 2, (hy + p.y) / 2 + (ny * bend) / 2]); // the arc's peak
      const id = `arc-${seq}-${i}`;
      const alpha = 0.16 + 0.42 * share(p.l.domains);
      arcs.append(s('path', {
        id, class: 'arc', d: `M${hx.toFixed(2)},${hy.toFixed(2)}Q${cx.toFixed(2)},${cy.toFixed(2)} ${p.x.toFixed(2)},${p.y.toFixed(2)}`,
        'stroke-opacity': alpha.toFixed(2),
      }));
      arcList.push({ x0: hx, y0: hy, cx, cy, x1: p.x, y1: p.y, alpha });
    });
    svg.append(arcs);
    extent.push([hx, hy]);
  }
  const bySize = [...pts].sort((a, b) => b.rpx - a.rpx); // big under small
  for (const p of bySize) {
    p.el = s('circle', { class: p.l.kind === 'blocked' ? 'bubble blocked' : 'bubble', cx: p.x.toFixed(2), cy: p.y.toFixed(2) });
    svg.append(p.el);
  }
  const clusterLayer = s('g', { class: 'clusters' });
  svg.append(clusterLayer);
  let homeEls = null;
  if (home) {
    homeEls = {
      halo: s('circle', { class: 'home-halo', cx: hx.toFixed(2), cy: hy.toFixed(2) }),
      dot: s('circle', { class: 'home-dot', cx: hx.toFixed(2), cy: hy.toFixed(2) }),
      label: s('text', { class: 'home-label', text: 'Home' }),
    };
    svg.append(homeEls.halo, homeEls.dot, homeEls.label);
  }

  // Zoom controls and the "how to zoom" hint, over the map.
  const btn = (label, title, onClick) => {
    const b = h('button', { type: 'button', class: 'map-btn', 'aria-label': title, title, text: label });
    b.addEventListener('click', onClick);
    return b;
  };
  const toast = h('p', { class: 'map-toast', 'aria-live': 'polite' });
  const isFull = !!fig.closest('.map-full');
  const fullBtn = h('button', { type: 'button', class: 'map-btn', id: 'map-full-btn',
    'aria-label': isFull ? 'Close full screen' : 'Full screen', title: isFull ? 'Close full screen (Esc)' : 'Full screen' }, icon(isFull ? 'x' : 'expand'));
  fullBtn.addEventListener('click', () => (isFull ? closeMapFull() : openMapFull()));
  // WebGL draws the board, the arcs, the pulses and every dot in one
  // canvas; the SVG on top keeps the text and takes the pointer. Where
  // WebGL 2 is missing or would run in software, the 2D layers stand in.
  const glCanvas = h('canvas', { class: 'map-gl', 'aria-hidden': 'true' });
  const wrap = h('div', { class: 'map-wrap' }, glCanvas, svg,
    h('div', { class: 'map-controls' },
      fullBtn,
      btn('+', 'Zoom in', () => zoomBy(2)),
      btn('−', 'Zoom out', () => zoomBy(0.5)),
      btn('⟲', 'Fit home and every place', fitView)),
    toast);
  fig.append(wrap);
  let mgl = null;
  // three.js first (mapthree.js), then the raw WebGL renderer (mapgl.js);
  // both draw the same picture. localStorage.mapGL = 'raw' skips three.js.
  if (mapGLLosses < 3) {
    for (const make of [window.createMapThree, typeof createMapGL === 'function' ? createMapGL : null]) {
      if (typeof make !== 'function') continue;
      try { mgl = make(glCanvas, landMask(world)); } catch (e) { console.warn('map: WebGL renderer failed', e); }
      if (mgl) break;
    }
  }
  let board = null, pulseLayer = null;
  if (mgl) {
    activeMapGL = mgl;
    wrap.classList.add('gl');
    mgl.setPitch(BOARD_PITCH);
    const arcEl = svg.querySelector('.arc');
    const acs = arcEl && getComputedStyle(arcEl);
    mgl.setArcs(arcList, acs ? mapglColor(acs.stroke) : null, acs ? parseFloat(acs.strokeWidth) || 1 : null);
    mgl.setPulses(pulses);
    mgl.onLost = () => { mapGLLosses++; setTimeout(() => { renderMap.last = null; renderMap(); }, 0); };
  } else {
    board = h('canvas', { class: 'map-board', 'aria-hidden': 'true' });
    board.grille = h('div', { class: 'map-grille', 'aria-hidden': 'true' });
    pulseLayer = data && data.pihole ? h('div', { class: 'map-pulses', 'aria-hidden': 'true' }) : null;
    glCanvas.replaceWith(board, board.grille);
    if (pulseLayer) svg.after(pulseLayer);
  }

  // Which colour is which device, for the pulses.
  function pulseLegend() {
    const devs = (data && data.pihole && data.devices) || [];
    if (!devs.length) return null;
    const used = [1, 2, 0].filter((sl) => (sl ? sl <= devs.length : devs.length > 2));
    const name = (sl) => {
      if (!sl) return 'Other devices';
      const dv = data.devices[sl - 1];
      return dv.name || dv.ip;
    };
    return h('span', { class: 'lg-pulses', title: `Each request sends a pulse as Pi-hole logs it, about ${Math.round(mapFollow.lag / 1000)} s after it happens` }, 'Live requests from:',
      ...used.map((sl) => h('span', {}, h('i', { class: `pulse-key slot-${sl}` }), name(sl))));
  }
  if (!locs.length) {
    fig.append(h('p', { class: 'empty', text: data && !data.geoReady ? 'Downloading the location database…' : 'No names in this range yet.' }));
  } else {
    const mid = Math.max(1, Math.round(max / 4));
    const key = (n) => { const d = dotPx(n) * 2; return h('span', {}, h('i', { style: `width:${d}px;height:${d}px` }), `${full(n)}`); };
    const grouped = pts.length > 1;
    const anyBlocked = locs.some((l) => l.kind === 'blocked'), anyAllowed = locs.some((l) => l.kind !== 'blocked');
    fig.append(h('div', { class: 'map-legend' },
      home ? h('span', {}, h('i', { class: 'home-key' }), home.city ? `Home (${home.city})` : 'Home') : null,
      anyAllowed && anyBlocked ? h('span', {}, h('i', { class: 'kind-key' }), 'Allowed') : null,
      anyBlocked ? h('span', {}, h('i', { class: 'kind-key blocked' }), 'Blocked: where it would have gone') : null,
      pulseLegend(),
      h('span', { class: 'lg-size' }, 'Names per place:', key(1), mid > 1 && mid < max ? key(mid) : null, max > 1 ? key(max) : null),
      grouped ? h('span', { class: 'lg-group' }, h('b', { class: 'cluster-key', text: '3' }), 'Places close together; zoom in to separate') : null,
      h('span', { class: 'map-howto', text: isFull ? (matchMedia('(pointer: fine)').matches ? 'Scroll to zoom · drag to move · click a dot' : 'Pinch to zoom · drag to move · tap a dot') : 'Pinch or use + − to zoom · drag to move · tap a dot' })));
  }

  // Height ÷ width of the view in map units. Inline, the whole world's
  // shape; full screen, the screen's, so a phone held upright gets a tall
  // map rather than a strip.
  const R = isFull && wrap.clientWidth > 0 && wrap.clientHeight > 0 ? wrap.clientHeight / wrap.clientWidth : H / W;

  // ---- view: viewBox + screen-constant sizes
  const clampView = (v) => {
    const w = Math.min(W, Math.max(W / MAP_MAX_ZOOM, v.w)), hgt = w * R;
    // Taller than the world (a phone held upright, zoomed out): centre it.
    const y = hgt >= H ? (H - hgt) / 2 : Math.min(H - hgt, Math.max(0, v.y));
    return { w, h: hgt, x: Math.min(W - w, Math.max(0, v.x)), y };
  };
  // The smallest view that shows home, every place and the arcs, with a
  // margin, and keeps them clear of the zoom buttons on the right.
  function fittedView() {
    if (!extent.length) return { x: 0, y: 0, w: W, h: H };
    const xs = extent.map((e) => e[0]), ys = extent.map((e) => e[1]);
    const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    const ctrl = Math.min(0.2, 64 / (fig.clientWidth || W)); // share of the width under the buttons
    const pad = 0.12;
    const w = Math.min(W, Math.max(
      ((x1 - x0) * (1 + 2 * pad)) / (1 - ctrl),
      ((y1 - y0) * (1 + 2 * pad)) / R,
      W / MAP_FIT_MAX_ZOOM));
    const hgt = w * R;
    return clampView({ w, h: hgt, x: (x0 + x1) / 2 - (w * (1 - ctrl)) / 2, y: (y0 + y1) / 2 - hgt / 2 });
  }
  function fitView() { mapAuto = true; mapView = fittedView(); applyView(); }
  // Keep the reader's zoom across redraws; the shape may have changed (full
  // screen, rotation), so re-derive the height from the width.
  mapView = mapAuto || !mapView ? fittedView() : clampView({ ...mapView, y: mapView.y + mapView.h / 2 - (mapView.w * R) / 2 }); // same centre
  // The SVG's size, read once and again only after it resizes: reading it
  // right after a viewBox change would make the browser lay the page out
  // again on every frame of a pan.
  let svgBox = null, rectNow = null;
  // Where the SVG is on screen, read at most once a frame.
  const svgRect = () => {
    if (!rectNow) { rectNow = svg.getBoundingClientRect(); requestAnimationFrame(() => { rectNow = null; }); }
    return rectNow;
  };
  const svgSize = () => {
    if (!svgBox) { const r = svgRect(); svgBox = { w: r.width || fig.clientWidth || W, h: r.height }; }
    return svgBox;
  };
  new ResizeObserver(() => { if (svgBox && svg.isConnected) { svgBox = null; queueBoard(); } }).observe(svg);
  const pxPerUnit = () => svgSize().w / mapView.w;
  // The board: a fixed grid of discs over the whole map, lit where there's
  // land. The grid stays put while the map moves under it, like a sign.
  let boardRaf = 0;
  let movePulses = null, pulseT = 0, pulsesSet = false;
  const queueBoard = () => {
    if (mgl) {
      // Same mapping as the SVG's viewBox (preserveAspectRatio xMidYMid meet).
      const { w: cw, h: ch } = svgSize(), v = mapView, k = Math.min(cw / v.w, ch / v.h);
      mgl.setView((cw - v.w * k) / 2 - v.x * k, (ch - v.h * k) / 2 - v.y * k, k, cw, ch);
      return;
    }
    if (boardRaf) return;
    boardRaf = requestAnimationFrame(() => {
      boardRaf = 0;
      drawBoard(board, svg, landMask(world), mapView);
      if (movePulses) {
        // While the map moves the pulses hide; they take their new paths
        // once it settles, rather than every frame of a drag or a pinch.
        if (pulsesSet) pulseLayer.classList.add('moving');
        clearTimeout(pulseT);
        pulseT = setTimeout(() => {
          if (!pulseLayer.isConnected) return;
          // Same mapping as the SVG's viewBox (preserveAspectRatio xMidYMid meet).
          const cw = svg.clientWidth, ch = svg.clientHeight, v = mapView, k = Math.min(cw / v.w, ch / v.h);
          movePulses((cw - v.w * k) / 2 - v.x * k, (ch - v.h * k) / 2 - v.y * k, k);
          pulseLayer.classList.remove('moving');
          pulsesSet = true;
        }, pulsesSet ? 150 : 0);
      }
    });
  };
  function applyView() {
    queueBoard();
    const v = mapView;
    svg.setAttribute('viewBox', `${v.x.toFixed(2)} ${v.y.toFixed(2)} ${v.w.toFixed(2)} ${v.h.toFixed(2)}`);
    const u = 1 / pxPerUnit(); // map units per screen px
    recluster();
    if (!mgl) for (const p of pts) p.el.setAttribute('r', (p.rpx * u).toFixed(3));
    for (const c of clusterTargets) {
      if (!mgl) {
        c.ring.setAttribute('r', ((c.rpx + 2.5) * u).toFixed(3));
        c.dot.setAttribute('r', (c.rpx * u).toFixed(3));
      }
      c.label.setAttribute('font-size', ((c.members.length > 9 ? 7.5 : 8.5) * u).toFixed(3));
    }
    if (mgl && marksDirty) updateMarks();
    if (homeEls) {
      if (!mgl) {
        homeEls.dot.setAttribute('r', (2.5 * u).toFixed(3));
        homeEls.halo.setAttribute('r', (5.5 * u).toFixed(3));
      }
      // "Home" goes where it covers the least of any place: beside, above or
      // below the dot, then a little farther out. Screen px from home.
      const spots = [[8, -6, 'start'], [-8, -6, 'end'], [0, -11, 'middle'], [0, 17, 'middle'],
        [10, 12, 'start'], [-10, 12, 'end'], [14, -15, 'start'], [-14, -15, 'end'], [17, 4, 'start'], [-17, 4, 'end']];
      const overlap = ([x, y, anchor]) => {
        const lw = 34, x0 = anchor === 'start' ? x : anchor === 'end' ? x - lw : x - lw / 2;
        let a = 0;
        for (const t of targets) {
          if (t.kind === 'home') continue;
          const px = (t.x - hx) / u, py = (t.y - hy) / u, r = t.rpx + (t.kind === 'cluster' ? 2.5 : 1);
          a += Math.max(0, Math.min(x0 + lw, px + r) - Math.max(x0, px - r)) * Math.max(0, Math.min(y + 3, py + r) - Math.max(y - 10, py - r));
        }
        return a;
      };
      let spot = spots[0], least = Infinity;
      for (const sp of spots) { const a = overlap(sp); if (a < least - 0.01) { least = a; spot = sp; } }
      homeEls.label.setAttribute('x', (hx + spot[0] * u).toFixed(2));
      homeEls.label.setAttribute('y', (hy + spot[1] * u).toFixed(2));
      homeEls.label.setAttribute('text-anchor', spot[2]);
      homeEls.label.setAttribute('font-size', (11 * u).toFixed(2));
    }
    svg.classList.toggle('zoomed', v.w < W - 0.5);
    svg.classList.toggle('free', !mapAuto || isFull); // drags move the map, not the page
    if (pinned) placeTip(pinned);
  }
  // The dots WebGL draws, styled by the same CSS rules as the SVG circles
  // they stand in for (hover included). Rebuilt when the groups or the
  // hover change, not on every frame of a pan.
  let marksDirty = true;
  const markStyles = new Map();
  function updateMarks() {
    marksDirty = false;
    const list = [];
    const add = (el, x, y, r, exact) => {
      // A dot's look depends only on its classes and its group's, so each
      // combination is read from the stylesheet once.
      const key = el.getAttribute('class') + '|' + (el.parentNode.getAttribute('class') || '');
      let st = markStyles.get(key);
      if (!st) {
        const cs = getComputedStyle(el);
        const fill = cs.fill === 'none' ? null : mapglColor(cs.fill), rim = cs.stroke === 'none' ? null : mapglColor(cs.stroke);
        if (fill) fill[3] *= parseFloat(cs.fillOpacity);
        if (rim) rim[3] *= parseFloat(cs.strokeOpacity);
        st = { fill, rim, w: rim ? parseFloat(cs.strokeWidth) || 0 : 0 };
        markStyles.set(key, st);
      }
      list.push({ x, y, r, exact, ...st });
    };
    for (const p of bySize) if (!p.el.classList.contains('clustered')) add(p.el, p.x, p.y, p.rpx);
    // Groups and home have labels in the SVG above: they stay exactly put.
    for (const c of clusterTargets) { add(c.ring, c.x, c.y, c.rpx + 2.5, true); add(c.dot, c.x, c.y, c.rpx, true); }
    if (homeEls) { add(homeEls.halo, hx, hy, 5.5, true); add(homeEls.dot, hx, hy, 2.5, true); }
    mgl.setMarks(list);
  }
  function setView(v) {
    mapAuto = false;
    mapView = clampView(v);
    applyView();
  }
  // Zoom by factor around a point given in client px (default: centre).
  function zoomBy(factor, clientX, clientY) {
    const r = svgRect();
    const fx = clientX == null ? 0.5 : (clientX - r.left) / r.width;
    const fy = clientY == null ? 0.5 : (clientY - r.top) / r.height;
    const mx = mapView.x + fx * mapView.w, my = mapView.y + fy * mapView.h;
    const w = Math.min(W, Math.max(W / MAP_MAX_ZOOM, mapView.w / factor)), hgt = w * R;
    setView({ x: mx - fx * w, y: my - fy * hgt, w, h: hgt });
  }
  const toMap = (clientX, clientY) => {
    const r = svgRect();
    return [mapView.x + ((clientX - r.left) / r.width) * mapView.w, mapView.y + ((clientY - r.top) / r.height) * mapView.h];
  };
  const toClient = (x, y) => {
    const r = svgRect();
    return [r.left + ((x - mapView.x) / mapView.w) * r.width, r.top + ((y - mapView.y) / mapView.h) * r.height];
  };

  // ---- targets (places + home) and the tooltip
  for (const p of pts) p.target = { kind: 'place', x: p.x, y: p.y, rpx: p.rpx, p };
  const homeTarget = home ? { kind: 'home', x: hx, y: hy, rpx: 2.5 } : null;
  let targets = [], clusterTargets = [], clusterK = 0;

  // Group places that would overlap at this zoom: the busiest place seeds a
  // group and takes in every place within MAP_CLUSTER_PX of it. Re-run when
  // the zoom changes by more than a few percent, so places separate as the
  // reader zooms in. A grid keeps it cheap during a pinch.
  function recluster() {
    const k = pxPerUnit();
    if (clusterK && Math.abs(Math.log(k / clusterK)) < 0.03) return;
    clusterK = k;
    const reach = MAP_CLUSTER_PX / k;
    const cellOf = (p) => [Math.floor(p.x / reach), Math.floor(p.y / reach)];
    const grid = new Map();
    for (const p of pts) {
      const [cx, cy] = cellOf(p), key = cx + ',' + cy;
      if (!grid.has(key)) grid.set(key, []);
      grid.get(key).push(p);
    }
    const taken = new Set(), groups = [];
    for (const p of pts) { // pts is sorted busiest first
      if (taken.has(p)) continue;
      taken.add(p);
      const members = [p], [cx, cy] = cellOf(p);
      for (let gx = cx - 1; gx <= cx + 1; gx++) for (let gy = cy - 1; gy <= cy + 1; gy++) {
        for (const q of grid.get(gx + ',' + gy) || []) {
          // A group is all allowed or all blocked, never a mix.
          if (!taken.has(q) && q.l.kind === p.l.kind && Math.hypot(q.x - p.x, q.y - p.y) < reach) { taken.add(q); members.push(q); }
        }
      }
      groups.push(members);
    }
    clusterLayer.replaceChildren();
    marksDirty = true;
    clusterTargets = [];
    targets = [];
    for (const m of groups) {
      if (m.length === 1) { m[0].el.classList.remove('clustered'); targets.push(m[0].target); continue; }
      for (const q of m) q.el.classList.add('clustered');
      const seed = m[0];
      const c = {
        kind: 'cluster', x: seed.x, y: seed.y, rpx: m.length > 9 ? 6.5 : 5.5, members: m,
        names: m.reduce((a, q) => a + q.l.domains, 0),
        blocked: seed.l.kind === 'blocked',
        g: s('g', { class: seed.l.kind === 'blocked' ? 'cluster blocked' : 'cluster' }),
        ring: s('circle', { class: 'cluster-ring', cx: seed.x.toFixed(2), cy: seed.y.toFixed(2) }),
        dot: s('circle', { class: 'cluster-dot', cx: seed.x.toFixed(2), cy: seed.y.toFixed(2) }),
        label: s('text', { class: 'cluster-n', x: seed.x.toFixed(2), y: seed.y.toFixed(2), text: m.length > 99 ? '99+' : String(m.length) }),
      };
      c.g.append(c.ring, c.dot, c.label);
      clusterLayer.append(c.g);
      clusterTargets.push(c);
      targets.push(c);
    }
    if (homeTarget) targets.push(homeTarget);
    // A pinned group, or a place that just joined one, no longer exists.
    if (pinned && !targets.includes(pinned)) pin(null);
    if (hovered && !targets.includes(hovered)) hovered = null;
  }
  // Zoom in on a group just far enough for its outermost place to move
  // clear (2–8× a tap, so the reader keeps their bearings); false when
  // already at the deepest zoom.
  function spread(c) {
    if (mapView.w <= W / MAP_MAX_ZOOM + 0.01) return false;
    const seed = c.members[0];
    const farD = Math.max(...c.members.slice(1).map((q) => Math.hypot(q.x - seed.x, q.y - seed.y)));
    const factor = Math.min(8, Math.max(2, (MAP_CLUSTER_PX * 1.4) / (farD * pxPerUnit() || 1e-9)));
    const mx = c.members.reduce((a, q) => a + q.x, 0) / c.members.length;
    const my = c.members.reduce((a, q) => a + q.y, 0) / c.members.length;
    const w = Math.max(W / MAP_MAX_ZOOM, mapView.w / factor), hgt = (w * H) / W;
    setView({ x: mx - w / 2, y: my - hgt / 2, w, h: hgt });
    return true;
  }
  let pinned = null, hovered = null, focusName = null;
  function nearest(clientX, clientY, reachPx) {
    const [mx, my] = toMap(clientX, clientY), k = pxPerUnit();
    // Distance to the dot's edge (0 when on it); when the pointer is on
    // several overlapping dots, the one whose centre is closest wins, so a
    // small dot (home) stays tappable on top of a bigger one.
    let best = null, bestD = Infinity, bestC = Infinity;
    for (const t of targets) {
      const c = Math.hypot(t.x - mx, t.y - my) * k;
      const d = Math.max(0, c - t.rpx);
      if (d < bestD || (d === bestD && c < bestC)) { bestD = d; bestC = c; best = t; }
    }
    return bestD <= reachPx ? best : null;
  }
  function mark(t, on) {
    if (!t) return;
    if (t.kind === 'place') t.p.el.classList.toggle('hover', on);
    else if (t.kind === 'cluster') t.g.classList.toggle('hover', on);
    else homeEls.dot.classList.toggle('hover', on);
    if (mgl) updateMarks();
  }
  function placeTip(t) {
    const [cx, cy] = toClient(t.x, t.y);
    const r = svgRect();
    if (cx < r.left || cx > r.right || cy < r.top || cy > r.bottom) { hideTip(); return; }
    if (t.kind === 'home') {
      showTip(cx, cy, 'Home', [home.city, home.cc].filter(Boolean).join(', ') || 'This network',
        home.source === 'config' ? 'Set in the dashboard config' : 'Placed from this network\'s public IP · lines lead to where names resolve');
    } else if (t.kind === 'cluster') {
      const names = t.members.slice(0, 3).map((q) => placeName(q.l));
      const rest = t.members.length - names.length;
      showTip(cx, cy, `${t.blocked ? 'Blocked · ' : ''}${full(t.members.length)} places · ${full(t.names)} ${t.names === 1 ? 'name' : 'names'}`,
        names.join(' · ') + (rest > 0 ? ` and ${full(rest)} more` : ''),
        mapView.w <= W / MAP_MAX_ZOOM + 0.01 ? 'Too close to separate on this map; the table lists each one' : 'Tap or click to zoom in and separate them',
        t.blocked ? 'blocked' : null);
    } else {
      const l = t.p.l, blocked = l.kind === 'blocked';
      const reqs = l.requests ? ` · ${full(l.requests)} ${l.requests === 1 ? 'request' : 'requests'}` : '';
      showTip(cx, cy, `${blocked ? 'Blocked · ' : ''}${full(l.domains)} ${l.domains === 1 ? 'name' : 'names'}${reqs}`,
        blocked ? `${placeName(l)}: where it would have gone` : placeName(l),
        examplesText(l, t === pinned && focusName && l.domains > 0 ? focusName : null), blocked ? 'blocked' : null);
    }
  }
  function pin(t, name = null) {
    mark(pinned, false);
    pinned = t;
    focusName = name;
    if (t) { mark(t, true); placeTip(t); } else hideTip();
  }
  function hover(t) {
    if (pinned) return;
    if (hovered !== t) { mark(hovered, false); hovered = t; mark(t, true); }
    if (t) placeTip(t); else hideTip();
  }

  // ---- pointer: drag to pan, pinch to zoom, tap/click to pin
  const pointers = new Map();
  let gesture = null; // {kind:'pan'|'pinch', ...}
  let lastTap = { t: 0, x: 0, y: 0 };
  svg.addEventListener('pointerdown', (e) => {
    svg.classList.add('by-pointer'); // no focus ring for taps and clicks
    svg.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY });
    if (pointers.size === 1) gesture = { kind: 'tap', view: { ...mapView } };
    else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      gesture = { kind: 'pinch', dist: Math.hypot(a.x - b.x, a.y - b.y), mid: [(a.x + b.x) / 2, (a.y + b.y) / 2] };
      hover(null);
    }
  });
  svg.addEventListener('pointermove', (e) => {
    const ptr = pointers.get(e.pointerId);
    if (!ptr) { // mouse hovering, no button down
      if (e.pointerType === 'mouse') {
        const t = nearest(e.clientX, e.clientY, 10);
        svg.style.cursor = t ? 'pointer' : '';
        hover(t);
      }
      return;
    }
    ptr.x = e.clientX; ptr.y = e.clientY;
    if (gesture && gesture.kind === 'pinch' && pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y), mid = [(a.x + b.x) / 2, (a.y + b.y) / 2];
      if (gesture.dist > 0) zoomBy(dist / gesture.dist, mid[0], mid[1]);
      // Move with the fingers' midpoint.
      const r = svgRect();
      setView({ ...mapView, x: mapView.x - ((mid[0] - gesture.mid[0]) / r.width) * mapView.w, y: mapView.y - ((mid[1] - gesture.mid[1]) / r.height) * mapView.h });
      gesture.dist = dist; gesture.mid = mid;
      return;
    }
    if (gesture && (gesture.kind === 'tap' || gesture.kind === 'pan')) {
      const moved = Math.hypot(e.clientX - ptr.x0, e.clientY - ptr.y0);
      if (gesture.kind === 'tap' && moved > 5) {
        // Until the reader takes over the map, a mostly vertical finger
        // drag is a page scroll (touch-action: pan-y), not a pan.
        // Full screen has no page to scroll, so every drag moves the map.
        if (e.pointerType !== 'mouse' && mapAuto && !isFull && Math.abs(e.clientY - ptr.y0) > Math.abs(e.clientX - ptr.x0)) { gesture = null; return; }
        gesture.kind = 'pan'; hover(null);
      }
      if (gesture.kind === 'pan') {
        const r = svgRect();
        setView({ ...gesture.view, x: gesture.view.x - ((e.clientX - ptr.x0) / r.width) * gesture.view.w, y: gesture.view.y - ((e.clientY - ptr.y0) / r.height) * gesture.view.h });
        svg.classList.add('panning');
      }
    }
  });
  const end = (e) => {
    const ptr = pointers.get(e.pointerId);
    pointers.delete(e.pointerId);
    svg.classList.remove('panning');
    if (!ptr || !gesture) return;
    if (gesture.kind === 'tap' && e.type === 'pointerup') {
      const now = performance.now();
      const isDouble = now - lastTap.t < 320 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 24;
      const t = nearest(e.clientX, e.clientY, e.pointerType === 'mouse' ? 10 : 18);
      if (isDouble && !t) { zoomBy(2, e.clientX, e.clientY); lastTap.t = 0; }
      else {
        if (t && t.kind === 'cluster' && spread(t)) pin(null);
        else pin(t && t !== pinned ? t : null);
        lastTap = { t: now, x: e.clientX, y: e.clientY };
      }
    }
    gesture = pointers.size >= 2 ? gesture : pointers.size === 1 ? { kind: 'pan-end' } : null;
  };
  svg.addEventListener('pointerup', end);
  svg.addEventListener('pointercancel', end);
  svg.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse' && !pointers.size) { hover(null); svg.style.cursor = ''; } });
  svg.addEventListener('dblclick', (e) => e.preventDefault());

  // Wheel: Ctrl/⌘ + scroll and trackpad pinch zoom; a plain scroll keeps
  // scrolling the page and shows how to zoom.
  let toastTimer;
  svg.addEventListener('wheel', (e) => {
    if (e.ctrlKey || e.metaKey || isFull) { // full screen has no page to scroll
      e.preventDefault();
      zoomBy(Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0025)), e.clientX, e.clientY);
      return;
    }
    toast.textContent = /Mac|iPhone|iPad/.test(navigator.platform) ? 'Hold ⌘ and scroll to zoom, or pinch' : 'Hold Ctrl and scroll to zoom, or pinch';
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('show'), 1400);
  }, { passive: false });

  // Keyboard: + − 0 zoom, arrows step through places, Esc closes.
  let kbd = -1;
  svg.addEventListener('keydown', (e) => {
    svg.classList.remove('by-pointer');
    if (e.key === '+' || e.key === '=') { zoomBy(2); e.preventDefault(); }
    else if (e.key === '-' || e.key === '_') { zoomBy(0.5); e.preventDefault(); }
    else if (e.key === '0') { fitView(); e.preventDefault(); }
    else if (e.key === 'Escape') pin(null);
    else if (e.key === 'Enter' && pinned && pinned.kind === 'cluster') { spread(pinned); e.preventDefault(); }
    else if (['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp'].includes(e.key) && targets.length) {
      const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
      kbd = (kbd + step + targets.length) % targets.length;
      const t = targets[kbd];
      // Bring it into view if it's outside.
      if (t.x < mapView.x || t.x > mapView.x + mapView.w || t.y < mapView.y || t.y > mapView.y + mapView.h) {
        setView({ ...mapView, x: t.x - mapView.w / 2, y: t.y - mapView.h / 2 });
      }
      pin(t);
      e.preventDefault();
    }
  });
  svg.addEventListener('blur', () => { if (kbd >= 0) { pin(null); kbd = -1; } });
  mapChart.unpin = () => pin(null);
  mapChart.reposition = () => { rectNow = null; if (pinned) placeTip(pinned); }; // the page scrolled
  // Opens one name's place, zooming in until it stands apart from its
  // neighbours (or as far as the map goes). false if the name isn't placed.
  mapChart.focus = (domain) => {
    const n = ((data && data.names) || []).find((x) => x.domain === domain);
    if (!n) return false;
    const cell = (lat, lon) => `${lat.toFixed(1)},${lon.toFixed(1)}`;
    const same = pts.filter((q) => q.l.kind === n.kind);
    let p = same.find((q) => cell(q.l.lat, q.l.lon) === cell(n.lat, n.lon));
    if (!p) {
      const [x, y] = project(world, n.lon, n.lat);
      p = same.sort((a, b) => Math.hypot(a.x - x, a.y - y) - Math.hypot(b.x - x, b.y - y))[0];
    }
    if (!p) return false;
    for (let i = 0; i < 10 && !targets.includes(p.target) && mapView.w > W / MAP_MAX_ZOOM + 0.01; i++) {
      const w = Math.max(W / MAP_MAX_ZOOM, mapView.w / 2), hh = w * R;
      setView({ x: p.x - w / 2, y: p.y - hh / 2, w, h: hh });
    }
    if (p.x < mapView.x || p.x > mapView.x + mapView.w || p.y < mapView.y || p.y > mapView.y + mapView.h) {
      setView({ ...mapView, x: p.x - mapView.w / 2, y: p.y - mapView.h / 2 });
    }
    pin(targets.includes(p.target) ? p.target : clusterTargets.find((c) => c.members.includes(p)) || null, domain);
    return true;
  };

  // Live requests: each one sends a pulse from home along the same curve
  // as the arcs, in its device's colour; the place it lands on flashes.
  // A blocked request flashes orange where it would have gone.
  const live2D = pulseLayer ? runPulses(pulseLayer) : null;
  if (live2D) movePulses = live2D.move;
  const namesAt = new Map(((data && data.names) || []).map((n) => [n.domain, n]));
  const blockedColor = getComputedStyle(document.documentElement).getPropertyValue('--blocked').trim();
  const recent = new Map(); // place and device → when its last pulse left
  function pulsePath(x, y) {
    const dx = x - hx, dy = y - hy, d = Math.hypot(dx, dy);
    let nx = -dy / d, ny = dx / d;
    if (ny > 0) { nx = -nx; ny = -ny; } // bow to the north, like the arcs
    const bend = Math.min(d * 0.28, 140);
    const cx = (hx + x) / 2 + nx * bend, cy = (hy + y) / 2 + ny * bend;
    // Arc-length table so the pulse moves at an even speed along the curve.
    const N = 24, lut = new Float32Array(N * 3 + 3);
    let len = 0, px = hx, py = hy;
    for (let j = 0; j <= N; j++) {
      const t = j / N, a = (1 - t) * (1 - t), b = 2 * (1 - t) * t, c = t * t;
      const qx = a * hx + b * cx + c * x, qy = a * hy + b * cy + c * y;
      len += Math.hypot(qx - px, qy - py); px = qx; py = qy;
      lut[j * 3] = qx; lut[j * 3 + 1] = qy; lut[j * 3 + 2] = len;
    }
    return { lut, len, dur: Math.min(4.5, Math.max(1.4, (d * basePx) / 110)) * 1000 };
  }
  if (data && data.pihole) mapLive = (ev) => {
    const n = namesAt.get(ev.domain);
    if (!n || (mgl && pulses.length >= 150)) return; // not placed, or too busy to show
    const [x, y] = project(world, n.lon, n.lat);
    const slot = deviceSlot(data.devices, ev.client);
    const now = performance.now(), rk = `${Math.round(x)},${Math.round(y)},${ev.blocked ? 'b' : slot}`;
    if (now - (recent.get(rk) || -1e9) < 300) return; // a burst to one place: one pulse
    recent.set(rk, now);
    if (recent.size > 500) recent.clear();
    const color = ev.blocked ? blockedColor : devColors[slot];
    const travel = home && !ev.blocked && !reducedMotion.matches && Math.hypot(x - hx, y - hy) >= 0.5;
    const pl = travel ? { ...pulsePath(x, y), t0: now } : { lut: new Float32Array([x, y, 0]), len: 0, dur: 1, t0: now - 1 };
    pl.color = color;
    pl.rgb = color && typeof mapglColor === 'function' ? mapglColor(color) : null;
    if (mgl) { pulses.push(pl); mgl.setPulses(pulses); } else if (live2D) live2D.spawn(pl);
  };
  applyView();
}

// Land as a bitmap, made once from the outline: 1 where there's land.
function landMask(world) {
  if (world.mask) return world.mask;
  const MW = 2400, MH = Math.round((MW * world.h) / world.w);
  const c = document.createElement('canvas');
  c.width = MW; c.height = MH;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.scale(MW / world.w, MH / world.h);
  ctx.fill(new Path2D(world.d));
  const px = ctx.getImageData(0, 0, MW, MH).data, bits = new Uint8Array(MW * MH);
  for (let i = 0; i < bits.length; i++) bits[i] = px[i * 4 + 3] > 96 ? 1 : 0;
  world.mask = { bits, MW, MH, w: world.w, h: world.h };
  return world.mask;
}
const BOARD_PITCH = 7; // px between disc centres on the map; app.css's .map-grille matches it
// The board: one canvas pixel per disc, sea or land colour, blown up by CSS
// (image-rendering: pixelated) and seen through a plate with a round hole
// over each pixel (.map-grille). A redraw while the map moves touches ~30 thousand pixels, where a
// screen-sized canvas of drawn discs moved millions every frame and made
// panning and zooming lag.
const boardColor = (css, name, fallback) => {
  const c = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  c.fillStyle = fallback; c.fillStyle = css.getPropertyValue(name).trim() || fallback;
  c.fillRect(0, 0, 1, 1);
  return new Uint32Array(c.getImageData(0, 0, 1, 1).data.buffer)[0];
};
function drawBoard(canvas, svg, mask, v) {
  if (!canvas.isConnected) return;
  const cw = svg.clientWidth, ch = svg.clientHeight, P = BOARD_PITCH;
  if (!cw || !ch) return;
  const cols = Math.ceil(cw / P), rows = Math.ceil(ch / P);
  const gx = Math.floor((cw - cols * P) / 2), gy = Math.floor((ch - rows * P) / 2); // centre the grid
  const st = canvas.board || (canvas.board = {});
  if (canvas.width !== cols || canvas.height !== rows || !st.img) {
    canvas.width = cols; canvas.height = rows;
    canvas.style.width = cols * P + 'px'; canvas.style.height = rows * P + 'px';
    st.img = new ImageData(cols, rows); st.px = new Uint32Array(st.img.data.buffer);
  }
  canvas.style.transform = `translate(${gx}px,${gy}px)`;
  if (canvas.grille && st.grid !== `${cols},${rows},${gx},${gy}`) {
    st.grid = `${cols},${rows},${gx},${gy}`;
    canvas.grille.style.cssText = `width:${cols * P}px;height:${rows * P}px;transform:translate(${gx}px,${gy}px)`;
  }
  if (!st.sea) {
    const css = getComputedStyle(canvas);
    st.sea = boardColor(css, '--sea', '#17191d'); st.land = boardColor(css, '--land', '#3a3d45');
  }
  // Same mapping as the SVG's viewBox (preserveAspectRatio xMidYMid meet).
  const k = Math.min(cw / v.w, ch / v.h);
  const ox = (cw - v.w * k) / 2 - v.x * k, oy = (ch - v.h * k) / 2 - v.y * k;
  const sx = mask.MW / mask.w, sy = mask.MH / mask.h, px = st.px, { sea, land } = st;
  for (let r = 0; r < rows; r++) {
    const iy = Math.floor(((gy + (r + 0.5) * P - oy) / k) * sy);
    const row = iy >= 0 && iy < mask.MH ? iy * mask.MW : -1;
    for (let c = 0; c < cols; c++) {
      const ix = Math.floor(((gx + (c + 0.5) * P - ox) / k) * sx);
      px[r * cols + c] = row >= 0 && ix >= 0 && ix < mask.MW && mask.bits[row + ix] ? land : sea;
    }
  }
  canvas.getContext('2d').putImageData(st.img, 0, 0);
}

// The 2D map's pulses (without WebGL): one tiny element per request, moved
// once by a Web Animation of transform and opacity, then removed. The
// browser runs those on the compositor, so no script runs per frame.
// Returns spawn(pulse) and move(ox, oy, k), the map-to-screen mapping of
// the current view (pulses in flight take their new paths).
let stopPulses = null;
function runPulses(layer) {
  if (stopPulses) stopPulses();
  const active = new Set();
  let view = null;
  stopPulses = () => { for (const d of active) d.anim.cancel(); active.clear(); stopPulses = null; };
  const fade = (t) => (t < 0.1 ? (t / 0.1) * 0.6 : 0.6);
  const at = (x, y, sc = 1) => `translate(${(view.ox + x * view.k).toFixed(1)}px,${(view.oy + y * view.k).toFixed(1)}px) scale(${sc})`;
  const frames = (pl) => {
    const { lut, len } = pl, n = lut.length;
    if (!len) return [{ opacity: 0, transform: at(lut[0], lut[1], 1) }, { offset: 0.15, opacity: 0.9, transform: at(lut[0], lut[1], 2.4) }, { opacity: 0, transform: at(lut[0], lut[1], 2.4) }];
    const out = [];
    for (let j = 0; j < n; j += 3) {
      const t = Math.min(1, lut[j + 2] / len) * 0.8; // the table is Float32: keep offsets within 0–1
      out.push({ offset: t, opacity: fade(t / 0.8), transform: at(lut[j], lut[j + 1]) });
    }
    // Landed: the place flashes.
    out.push({ offset: 0.86, opacity: 0.9, transform: at(lut[n - 3], lut[n - 2], 2.4) }, { offset: 1, opacity: 0, transform: at(lut[n - 3], lut[n - 2], 2.4) });
    return out;
  };
  return {
    spawn(pl) {
      if (!view || active.size >= 150) return;
      const el = h('i');
      if (pl.color) el.style.setProperty('background', pl.color);
      layer.append(el);
      const d = { pl, anim: el.animate(frames(pl), { duration: pl.len ? pl.dur / 0.8 : 700 }) };
      active.add(d);
      d.anim.onfinish = () => { el.remove(); active.delete(d); };
    },
    move(ox, oy, k) {
      view = { ox, oy, k };
      for (const d of active) d.anim.effect.setKeyframes(frames(d.pl));
    },
  };
}

// A pinned tooltip stays with its dot while the page scrolls.
window.addEventListener('scroll', () => mapChart.reposition && mapChart.reposition(), { passive: true });

// A tap or click outside the map closes its pinned tooltip.
document.addEventListener('pointerdown', (e) => {
  if (mapChart.unpin && !e.target.closest('#chart-map')) mapChart.unpin();
});

// Full screen is the map card laid over the whole page (iPhone Safari can't
// put page elements in true full screen). It's a history entry, so the
// phone's Back gesture closes it.
function setMapFull(on) {
  const card = $('map-card');
  if (on === card.classList.contains('map-full')) return;
  if (mapChart.unpin) mapChart.unpin();
  if (on) mapChart.scrollY = window.scrollY;
  card.classList.toggle('map-full', on);
  document.documentElement.classList.toggle('map-open', on);
  if (on && state.tables.map) state.tables.map = false; // the table has no place full screen
  renderMap.last = null;
  renderMap();
  const b = $('map-full-btn');
  if (b) b.focus({ preventScroll: true });
  if (!on && mapChart.scrollY != null) window.scrollTo(0, mapChart.scrollY);
}
function openMapFull() {
  if ($('map-card').classList.contains('map-full')) return;
  history.pushState({ mapFull: true }, '');
  setMapFull(true);
}
function closeMapFull() {
  if (history.state && history.state.mapFull) history.back(); // popstate closes it
  else setMapFull(false);
}
window.addEventListener('popstate', () => setMapFull(!!(history.state && history.state.mapFull)));
// Esc closes full screen, unless it's closing a pinned tooltip first.
// (Capture phase: this runs before the map's own Esc handling.)
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && $('map-card').classList.contains('map-full') && tip.hidden) { e.preventDefault(); closeMapFull(); }
}, true);

function renderMap() {
  const m = state.map;
  const fig = $('chart-map');
  if (m) {
    const what = !m.pihole ? 'names Unbound looked up' : m.filter === 'blocked' ? 'blocked names' : m.filter === 'allowed' ? 'allowed names' : 'names requested';
    $('map-hint').textContent = m.domains
      ? `${full(m.domains)} ${what} in this range, ${full(m.located)} with a known location`
      : m.pihole ? 'No requests match in this range.' : 'Where the servers behind the names Unbound looked up are';
    $('map-filters').hidden = !m.pihole;
    if (m.pihole) {
      fillDevices($('map-device'), m.devices || [], state.mapClient);
      fillDevices($('log-device'), m.devices || [], state.log.client);
    }
  }
  // Redraw only when something visible changed, so the pulses don't restart
  // on every 30-second refresh.
  const key = JSON.stringify([!!state.tables.map, fig.clientWidth, fig.clientHeight, !!$('map-card').classList.contains('map-full'), !!state.world, reducedMotion.matches, m && m.geoReady, m && m.home,
    m && m.filter, m && m.client, m && m.locations.map((l) => [l.kind, l.lat, l.lon, l.domains, l.examples.length])]);
  if (key !== renderMap.last) {
    renderMap.last = key;
    if (state.tables.map && m) {
      tableView(fig, m.pihole ? ['Place', 'Kind', 'Names', 'Requests', 'Examples'] : ['Place', 'Names', 'Examples'],
        m.locations.map((l) => (m.pihole
          ? [placeName(l), l.kind === 'blocked' ? 'Blocked' : 'Allowed', full(l.domains), full(l.requests), examplesText(l)]
          : [placeName(l), full(l.domains), examplesText(l)])));
    } else {
      mapChart(fig, state.world, m);
    }
  }
  rankedBars($('countries'), ((m && m.countries) || []).map((c) => [c.name || c.cc, c.domains]), (m && m.located) || 0);
  const b = document.querySelector('[data-table="map"]');
  if (b) b.setAttribute('aria-pressed', String(!!state.tables.map));
}

function tableView(fig, head, rows) {
  fig.replaceChildren(h('div', { class: 'table-wrap' },
    h('table', { class: 'data' },
      h('thead', {}, h('tr', {}, head.map((c, i) => h('th', { class: i ? 'num' : null, text: c })))),
      h('tbody', {}, rows.map((r) => h('tr', {}, r.map((c, i) => h('td', { class: i ? 'num' : null, text: c }))))))));
}

function rankedBars(el, entries, total, nameFn) {
  el.replaceChildren();
  entries = entries.filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  if (!entries.length) { el.append(h('p', { class: 'empty', text: 'Nothing in this range yet.' })); return; }
  if (entries.length > 7) {
    const rest = entries.slice(6).reduce((a, [, v]) => a + v, 0);
    entries = [...entries.slice(0, 6), ['Other', rest]];
  }
  const max = entries[0][1];
  for (const [k, v] of entries) {
    const name = nameFn ? nameFn(k) : k;
    el.append(h('div', { class: 'bar-row', title: `${name}: ${full(v)} (${pct(v, total)})` },
      h('span', { class: 'name', text: k }),
      h('span', { class: 'track' }, h('span', { class: 'fill', style: `width:${Math.max(0.5, (v / max) * 100)}%`, role: 'presentation' })),
      h('span', { class: 'val' }, full(v), h('small', { text: pct(v, total) }))));
  }
}

function facts(el, groups) {
  el.replaceChildren();
  for (const [title, rows] of groups) {
    if (title) el.append(h('dt', { class: 'sec', text: title }));
    for (const [k, v] of rows) el.append(h('dt', { text: k }), h('dd', { text: v }));
  }
}


// ------------------------------------------------------------------ pi-hole

// Three outcomes, three categorical colours (validated on the dark surface:
// adjacent CVD ΔE ≥ 16). Order is fixed: blocked, cache, looked up.
const OUTCOMES = [
  { key: 'blocked', name: 'Blocked', cls: 'blocked' },
  { key: 'cache', name: 'Answered from cache', cls: 'cache' },
  { key: 'forwarded', name: 'Looked up', cls: 'lookedup' },
];

function legend(el, items) {
  el.replaceChildren(...items.map((o) => h('span', {}, h('i', { class: `sw ${o.cls}` }), o.name)));
}

// Stacked columns per interval: blocked at the base, then cache, then
// looked up. A 2px surface gap separates segments; a tooltip lists all three.
function stackedChart(fig, series, bucketSec) {
  fig.replaceChildren();
  const tot = (p) => p.blocked + p.cache + p.forwarded;
  if (!series.some((p) => tot(p) > 0)) { fig.append(h('p', { class: 'empty', text: 'No queries in this range yet.' })); return; }
  const W = Math.max(280, fig.clientWidth), PH = 160, padT = 16, padB = 24, padR = 4;
  const { max, step } = niceScale(Math.max(...series.map(tot)));
  const ticks = [];
  for (let v = 0; v <= max + 1e-9; v += step) ticks.push(v);
  const padL = Math.max(...ticks.map((t) => compact(t).length)) * 6.5 + 10;
  const iw = W - padL - padR, n = series.length, band = iw / n;
  const bw = Math.max(1, Math.min(18, band * (band < 4 ? 0.9 : 0.7)));
  const y = (v) => padT + PH - (v / max) * PH;
  const svg = s('svg', { viewBox: `0 0 ${W} ${PH + padT + padB}`, height: PH + padT + padB, tabindex: 0, role: 'img', 'aria-label': 'Queries per interval, blocked, answered from cache and looked up' });
  for (const t of ticks) {
    svg.append(s('line', { class: t === 0 ? 'baseline' : 'gridline', x1: padL, x2: W - padR, y1: y(t), y2: y(t) }));
    svg.append(s('text', { class: 'tick', x: padL - 8, y: y(t) + 4, 'text-anchor': 'end', text: compact(t) }));
  }
  const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(iw / 110))));
  for (let i = 0; i < n; i += every) {
    svg.append(s('text', { class: 'tick', x: padL + band * i + band / 2, y: PH + padT + 18, 'text-anchor': i === 0 ? 'start' : 'middle', text: tickLabel(series[i].t) }));
  }
  // Each interval is a column of discs, like a flip-dot sign: lit discs in
  // the outcome's colour from the bottom up, dark discs above. Whole discs
  // only, so each segment is rounded to rows.
  const P = Math.max(4, Math.min(8, band)), R = Math.floor(PH / P);
  const rd = Math.max(1, Math.min(bw / 2, P / 2 - 0.7));
  const disc = (cx, row) => { const cy = y(0) - P * (row + 0.5); return `M${(cx - rd).toFixed(2)},${cy.toFixed(2)}a${rd},${rd} 0 1,0 ${2 * rd},0a${rd},${rd} 0 1,0 ${-2 * rd},0`; };
  let off = '';
  const cols = series.map((p, i) => {
    const g = s('g', { class: 'stack' });
    const cx = padL + band * i + band / 2;
    const t = tot(p);
    let lit = Math.round((t / max) * R);
    if (t > 0 && lit === 0) lit = 1;
    let row = 0, cum = 0;
    OUTCOMES.forEach((o, k) => {
      cum += p[o.key];
      const upTo = k === OUTCOMES.length - 1 ? lit : Math.min(lit, Math.round((cum / max) * R));
      let d = '';
      for (; row < upTo; row++) d += disc(cx, row);
      if (d) g.append(s('path', { class: `seg-${o.cls}`, d }));
    });
    for (let j = row; j < R; j++) off += disc(cx, j);
    svg.append(g);
    return g;
  });
  if (off) svg.insertBefore(s('path', { class: 'dot-off', d: off }), svg.querySelector('.stack'));
  let cur = n - 1;
  const show = (i, cx, cy) => {
    cur = Math.max(0, Math.min(n - 1, i));
    cols.forEach((g, k) => g.classList.toggle('dim', k !== cur));
    const p = series[cur], t = tot(p);
    const r = svg.getBoundingClientRect();
    const px = cx ?? r.left + ((padL + band * cur + band / 2) / W) * r.width;
    const py = cy ?? r.top + (y(t) / (PH + padT + padB)) * r.height;
    showTip(px, py, `${full(t)} queries`, spanLabel(p.t, bucketSec),
      `Blocked ${full(p.blocked)} · cache ${full(p.cache)} · looked up ${full(p.forwarded)}`);
  };
  const hide = () => { cols.forEach((g) => g.classList.remove('dim')); hideTip(); };
  svg.addEventListener('pointermove', (e) => {
    const r = svg.getBoundingClientRect();
    show(Math.floor((((e.clientX - r.left) / r.width) * W - padL) / band), e.clientX, e.clientY);
  });
  svg.addEventListener('pointerleave', hide);
  svg.addEventListener('focus', () => show(cur));
  svg.addEventListener('blur', hide);
  svg.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') { show(cur - 1); e.preventDefault(); }
    if (e.key === 'ArrowRight') { show(cur + 1); e.preventDefault(); }
  });
  fig.append(svg);
}

// One small single-hue line per device (small multiples: no per-device colours).
function sparkline(values) {
  const W = 120, H = 28, n = values.length, max = Math.max(1, ...values);
  const x = (i) => (n === 1 ? W / 2 : (i * W) / (n - 1)), y = (v) => H - 2 - (v / max) * (H - 4);
  const d = values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
  return s('svg', { class: 'spark', viewBox: `0 0 ${W} ${H}`, width: W, height: H, 'aria-hidden': 'true' },
    s('path', { class: 'spark-area', d: `${d}L${W},${H}L0,${H}Z` }), s('path', { class: 'spark-line', d }));
}

// Device label: its name, else its address; a name shared by several
// addresses (the Pi's own) gets the address too.
function deviceLabels(list) {
  const seen = {};
  for (const d of list) if (d.name) seen[d.name] = (seen[d.name] || 0) + 1;
  const out = {};
  for (const d of list) out[d.ip] = !d.name ? d.ip : seen[d.name] > 1 ? `${d.name} (${d.ip})` : d.name;
  return out;
}

// "https://cdn.jsdelivr.net/gh/hagezi/dns-blocklists@latest/adblock/pro.txt" → "HaGeZi pro"
function listName(by) {
  if (!/^https?:\/\//.test(by || '')) return by;
  if (/stevenblack/i.test(by)) return 'StevenBlack hosts';
  const last = by.split('/').filter(Boolean).pop().replace(/\.(txt|list|hosts)$/, '');
  if (/hagezi/i.test(by)) return `HaGeZi ${last}`;
  try { return `${new URL(by).hostname} · ${last}`; } catch { return by; }
}

function renderPihole() {
  const d = state.ph;
  const unavailable = !d || !d.available;
  $('ph-sub').textContent = '';
  if (unavailable) {
    const msg = d ? `Pi-hole data unavailable: ${d.error || 'unknown error'}` : 'Loading Pi-hole data…';
    for (const id of ['chart-ph', 'funnel', 'ph-types', 'top-allowed', 'top-blocked', 'devices']) $(id).replaceChildren(h('p', { class: 'empty', text: msg }));
    $('ph-tiles').replaceChildren();
    $('ph-legend').replaceChildren();
    setFigure('ph-value', '–');
    setFigure('ph-blocked', '–');
    return;
  }
  const T = d.total, B = d.blocked, C = d.cache + d.stale, F = d.forwarded;
  setFigure('ph-value', full(T));
  setFigure('ph-blocked', pct(B, T));
  const mins = (d.to - d.from) / 60;
  $('ph-sub').textContent = `${full(B)} blocked · ${(T / mins).toFixed(T / mins < 10 ? 1 : 0)} queries a minute on average`;
  legend($('ph-legend'), OUTCOMES);
  const fig = $('chart-ph');
  if (state.tables.ph) {
    tableView(fig, ['Time', 'Queries', 'Blocked', 'From cache', 'Looked up'], d.series.filter((p) => p.blocked + p.cache + p.forwarded > 0).reverse()
      .map((p) => [spanLabel(p.t, d.bucketSec), full(p.blocked + p.cache + p.forwarded), full(p.blocked), full(p.cache), full(p.forwarded)]));
  } else stackedChart(fig, d.series, d.bucketSec);

  // Funnel: Pi-hole's counts, then what was forwarded split by Unbound's own
  // cache-hit ratio over the same range (an estimate: they count differently).
  const ratio = d.unbound && d.unbound.queries > 0 ? Math.min(1, d.unbound.cacheHits / d.unbound.queries) : 0;
  const uHit = Math.round(F * ratio), uFull = F - uHit;
  const rows = [
    ['Queries', T, 0], ['Blocked by Pi-hole', B, 1], ['Answered from Pi-hole\'s cache', C, 1], ['Sent to Unbound', F, 1],
    ['From Unbound\'s cache (est.)', uHit, 2], ['Full lookup (est.)', uFull, 2],
  ];
  $('funnel').replaceChildren(...rows.map(([name, v, lvl]) => h('div', { class: `funnel-row l${lvl}` },
    h('span', { class: 'name', text: name }),
    h('span', { class: 'track' }, h('span', { class: 'fill', style: `width:${T ? Math.max(0.5, (v / T) * 100) : 0}%` })),
    h('span', { class: 'val' }, full(v), h('small', { text: pct(v, T) })))));
  $('funnel-note').textContent = T - B > 0
    ? `Answered without a full lookup: ${pct(C + uHit, T - B)} of the queries that weren't blocked. Pi-hole's cache and Unbound's expire together, so Unbound rarely has what Pi-hole doesn't.`
    : '';

  const devs = d.devices || [];
  const active = devs.filter((x) => x.total > 0);
  const labels = deviceLabels(devs);
  // The hero already says how many and how many were blocked.
  $('ph-tiles').replaceChildren(
    tile('Answered from cache', pct(C, T), null, `${full(C)} by Pi-hole${d.stale ? `, ${full(d.stale)} of them just expired` : ''}`),
    tile('Domains on blocklists', compact(d.listDomains), null, 'From your Pi-hole lists'),
    tile('Devices', full(active.length), null, active.length ? `Busiest: ${labels[active[0].ip]}` : 'None in this range'),
  );
  rankedBars($('ph-types'), Object.entries(d.types || {}), T);
  rankedBars($('top-allowed'), (d.topAllowed || []).map((c) => [c.domain, c.n]), T - B);
  rankedBars($('top-blocked'), (d.topBlocked || []).map((c) => [c.domain, c.n]), B);

  $('devices').replaceChildren(...(active.length ? active.map((x) => h('div', { class: 'device' },
    h('span', { class: 'name', title: x.ip, text: labels[x.ip] }),
    sparkline(x.series || []),
    h('span', { class: 'val' }, full(x.total), h('small', { text: ' queries' })),
    h('span', { class: 'val muted' }, pct(x.blocked, x.total), h('small', { text: ' blocked' })))) : [h('p', { class: 'empty', text: 'No devices in this range yet.' })]));
}

// Fills a device <select>, keeping the current choice.
function fillDevices(sel, list, current) {
  const labels = deviceLabels(list);
  sel.replaceChildren(h('option', { value: '', text: 'All devices' }),
    ...list.map((d) => h('option', { value: d.ip, text: labels[d.ip] })));
  if (current && !list.some((d) => d.ip === current)) sel.append(h('option', { value: current, text: current }));
  sel.value = current || '';
}

const logTime = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const logDayTime = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' });

// Each row's weight follows its importance: blocked requests are what the
// log is for, lookups are new traffic, cache answers are repeats.
const ROW_LEVEL = { blocked: 'is-blocked', forwarded: 'is-lookup', cache: 'is-cache', stale: 'is-cache' };

function resultCell(r) {
  const parts = {
    blocked: ['x', 'var(--blocked)', r.by ? `Blocked · ${listName(r.by)}` : 'Blocked'],
    cache: ['bolt', null, 'Cache'],
    stale: ['clock', null, 'Cache (just expired)'],
    forwarded: ['check', null, 'Looked up'],
  }[r.outcome] || ['alert', null, 'Unknown'];
  return h('td', { class: 'outcome', title: r.by || '' }, h('span', { class: 'flag' }, icon(parts[0], parts[1]), parts[2]));
}

// Devices ask for A, AAAA and HTTPS together: back-to-back requests for the
// same name from the same device with the same result, within 10 s, are one
// row listing the types.
function groupRows(rows) {
  const out = [];
  for (const r of rows) {
    const g = out[out.length - 1];
    if (g && g.domain === r.domain && g.client === r.client && g.outcome === r.outcome && (g.by || '') === (r.by || '') && g.time - r.time <= 10) {
      g.n++;
      if (!g.types.includes(r.type)) g.types.push(r.type);
    } else out.push({ ...r, n: 1, types: [r.type] });
  }
  return out;
}

function renderLog() {
  const L = state.log, t = $('log');
  const more = $('log-more');
  if (!L.available) {
    t.replaceChildren(h('tbody', {}, h('tr', {}, h('td', { class: 'muted', text: `Pi-hole data unavailable: ${L.error}` }))));
    more.hidden = true;
    return;
  }
  const placed = new Set(((state.map && state.map.names) || []).map((n) => n.domain));
  const today = new Date().toDateString();
  const groups = groupRows(L.rows);
  t.replaceChildren(
    h('thead', {}, h('tr', {}, ['Time', 'Device', 'Domain', 'Type', 'Result'].map((c) => h('th', { text: c })), h('th', { class: 'num', text: 'Reply' }))),
    h('tbody', {}, groups.length ? groups.slice(0, L.shown).map((r) => {
      const when = new Date(r.time * 1000);
      const extra = r.n > r.types.length ? h('span', { class: 'times', text: ` ×${r.n}` }) : null;
      return h('tr', { class: ROW_LEVEL[r.outcome] || null },
        h('td', { class: 'when nowrap', text: when.toDateString() === today ? logTime.format(when) : logDayTime.format(when) }),
        h('td', { class: 'dev nowrap', title: r.client, text: r.clientName || r.client }),
        h('td', { class: 'domain' }, placed.has(r.domain)
          ? h('button', { type: 'button', class: 'linkish', 'data-domain': r.domain, title: 'Show on the map' }, r.domain, icon('pin'))
          : r.domain, extra),
        h('td', { class: 'type', text: r.types.join(' · ') }),
        resultCell(r),
        h('td', { class: 'num reply nowrap', text: r.replyMs == null ? '–' : ms(r.replyMs) }));
    }) : [h('tr', {}, h('td', { class: 'muted', colspan: 6, text: 'No requests match.' }))]));
  // The newest 15 first; "Show more" reveals the rest of what's loaded,
  // then fetches older requests.
  more.hidden = !(L.shown < groups.length || L.next);
  more.textContent = L.shown < groups.length ? 'Show more' : 'Show older';
}

async function loadLog(append, refresh) {
  const L = state.log;
  const qs = new URLSearchParams({ range: state.range });
  if (L.outcome) qs.set('outcome', L.outcome);
  if (L.client) qs.set('client', L.client);
  if (L.q) qs.set('q', L.q);
  if (append && L.next) qs.set('before', L.next);
  const want = qs.toString();
  loadLog.want = want;
  try {
    const d = await fetch(`api/log?${want}`).then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status))));
    if (loadLog.want !== want) return; // a newer request replaced this one
    L.available = d.available;
    L.error = d.error || '';
    if (d.available) {
      L.rows = append ? L.rows.concat(d.rows) : d.rows;
      if (!append && !refresh) L.shown = 15; // a new filter starts short again; a refresh keeps it
      L.next = d.next;
      L.pages = append ? L.pages + 1 : 1;
    }
  } catch { /* keep what's shown */ }
  renderLog();
}

// Live requests for the map: Pi-hole writes its query log in batches
// (once a minute by default), so the map follows the log and plays each
// request back at its own time plus the delay it sees, keeping the real
// rhythm of the traffic a little behind it. Same as the globe.
const mapFollow = { lastId: 0, key: '', lag: 75000, ages: [], queue: [], busy: false };
async function followMapLog() {
  const F = mapFollow, m = state.map;
  if (!m || !m.pihole || document.hidden || F.busy) return;
  const key = `${state.mapFilter}|${state.mapClient}`;
  if (key !== F.key) { F.key = key; F.lastId = 0; F.queue = []; }
  const qs = new URLSearchParams({ range: '1h', limit: '500' });
  if (F.lastId) qs.set('after', F.lastId);
  if (state.mapFilter !== 'all') qs.set('outcome', state.mapFilter);
  if (state.mapClient) qs.set('client', state.mapClient);
  F.busy = true;
  const d = await fetch(`api/log?${qs}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  F.busy = false;
  if (!d || !d.rows || !d.rows.length || key !== F.key) return;
  const rows = d.rows.slice().reverse(); // oldest first
  const now = Date.now();
  if (F.lastId) { // not the first look back: measure the delay
    F.ages.push(now - rows[0].time * 1000);
    if (F.ages.length > 12) F.ages.shift();
    F.lag = Math.min(120000, Math.max(5000, Math.max(...F.ages) + 2000));
  }
  F.lastId = rows[rows.length - 1].id;
  for (const row of rows) {
    const at = row.time * 1000 + F.lag;
    if (at >= now - 1000) F.queue.push({ at, domain: row.domain, client: row.client, blocked: row.outcome === 'blocked' });
  }
  F.queue.sort((a, b) => a.at - b.at);
}
setInterval(followMapLog, 10000);
setInterval(() => {
  const F = mapFollow, wall = Date.now();
  while (F.queue.length && F.queue[0].at <= wall) {
    const ev = F.queue.shift();
    if (ev.at > wall - 2000 && mapLive) mapLive(ev); // skip what piled up while hidden
  }
}, 100);

async function loadMap() {
  const qs = new URLSearchParams({ range: state.range, filter: state.mapFilter });
  if (state.mapClient) qs.set('client', state.mapClient);
  const want = qs.toString();
  loadMap.want = want;
  const mp = await fetch(`api/map?${want}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (loadMap.want !== want) return null; // a newer request replaced this one
  if (mp) { state.map = mp; followMapLog(); }
  return mp;
}

function segValue(el, v) {
  for (const b of el.querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.v === v));
}

function managedLink() {
  // https://unbound.<tailnet>.ts.net → https://pihole.<tailnet>.ts.net/admin/
  const parts = location.hostname.split('.');
  const a = $('manage');
  if (parts.length >= 3 && isNaN(Number(parts[parts.length - 1]))) {
    a.href = `https://pihole.${parts.slice(1).join('.')}/admin/`;
    a.hidden = false;
  }
}

// ------------------------------------------------------------------ render

function renderStatus(d) {
  const el = $('status'), txt = $('status-text');
  const ph = state.ph;
  if (d && d.status && d.status.running) {
    const phDown = ph && !ph.available;
    el.dataset.state = phDown ? 'warn' : 'good';
    txt.textContent = phDown
      ? `Unbound running · Pi-hole data unavailable`
      : `Running · Unbound v${d.status.version} · up ${dur(d.status.uptimeSec)}`;
  } else {
    el.dataset.state = 'bad';
    txt.textContent = 'Unbound not reachable';
  }
}

function tile(label, value, unit, note) {
  const fig = h('span', { class: 'tile-dots' });
  flipDots(fig, value, tileShown.has(label) ? tileShown.get(label) : null);
  tileShown.set(label, value);
  return h('div', { class: 'tile' },
    h('p', { class: 'label', text: label }),
    h('p', { class: 'value' }, fig, unit ? h('small', { text: unit }) : null),
    note ? h('p', { class: 'note', text: note }) : null);
}

function render() {
  const d = state.data;
  if (!d) return;
  const T = d.totals, q = T['total.num.queries'] || 0;
  renderStatus(d);

  // Notice: no data yet, or history shorter than the range.
  const notice = $('notice');
  if (!d.samples) {
    notice.hidden = false;
    notice.textContent = 'Collecting data. The first point appears within a minute, then one every minute.';
  } else if (d.dataSince > d.from) {
    notice.hidden = false;
    notice.textContent = `History starts ${dayHour.format(new Date(d.dataSince * 1000))}, when the dashboard was installed.`;
  } else notice.hidden = true;

  // Hero.
  setFigure('hero-value', full(q));
  const minutes = d.samples || 0;
  $('hero-sub').textContent = minutes ? `${(q / minutes).toFixed(q / minutes < 10 ? 1 : 0)} per minute on average · only what Pi-hole didn't block or have cached` : '';

  // Tiles.
  const secure = T['num.answer.secure'] || 0, bogus = T['num.answer.bogus'] || 0;
  const sf = T['num.answer.rcode.SERVFAIL'] || 0;
  $('tiles').replaceChildren(
    tile('Cache hit rate', pct(T['total.num.cachehits'] || 0, q), null, `of what Pi-hole passed on · ${full(T['total.num.cachehits'])} from Unbound's cache`),
    tile('Median lookup', d.medianMs == null ? '–' : ms(d.medianMs).replace(/ (ms|s)$/, ''), d.medianMs == null ? null : ms(d.medianMs).split(' ')[1], d.avgMs == null ? 'No uncached lookups yet' : `Average ${ms(d.avgMs)}`),
    tile('DNSSEC-validated', pct(secure, q), null, `${full(secure)} answers signed and checked`),
    tile('Failed DNSSEC', full(bogus), null, bogus ? 'Rejected: signatures didn\'t check out' : 'No forged or broken answers'),
    tile('Couldn\'t resolve', full(sf), null, `SERVFAIL · ${pct(sf, q)} of queries`),
    tile('Refreshed early', full(T['total.num.prefetch']), null, `Prefetched before expiring · ${full(T['total.num.expired'])} served stale`),
  );

  // Charts (or their tables).
  const series = d.series;
  const qFig = $('chart-queries');
  if (state.tables.queries) {
    tableView(qFig, ['Time', 'Queries', 'Cache hits', 'SERVFAIL'], series.filter((p) => p.queries != null).reverse()
      .map((p) => [spanLabel(p.t, d.bucketSec), full(p.queries), full(p.cacheHits), full(p.servfail)]));
  } else {
    timeChart(qFig, series.map((p) => ({ t: p.t, v: p.queries })), {
      area: true, fmt: (v) => `${full(v)} queries`, axis: compact, label: 'Queries per interval',
    });
  }
  const lFig = $('chart-latency');
  if (state.tables.latency) {
    tableView(lFig, ['Time', 'Average'], series.filter((p) => p.avgMs != null).reverse().map((p) => [spanLabel(p.t, d.bucketSec), ms(p.avgMs)]));
  } else {
    timeChart(lFig, series.map((p) => ({ t: p.t, v: p.avgMs })), {
      area: false, fmt: ms, axis: (v) => (v === 0 ? '0' : ms(v).replace(' ', '')), label: 'Average lookup time', height: 140,
      empty: 'No uncached lookups in this range yet.',
    });
  }
  const hFig = $('chart-hist');
  const histTotal = d.histogram.reduce((a, b) => a + b.count, 0);
  if (state.tables.hist) tableView(hFig, ['Time to answer', 'Lookups', 'Share'], d.histogram.map((b, i) => [binName(b, i), full(b.count), pct(b.count, histTotal)]));
  else columnChart(hFig, d.histogram);

  // Breakdowns.
  const rc = Object.entries(d.rcodes).map(([k, v]) => [k === 'nodata' ? 'NODATA' : k, v]);
  rankedBars($('rcodes'), rc, Object.values(d.rcodes).reduce((a, b) => a + b, 0));
  rankedBars($('qtypes'), Object.entries(d.qtypes), q);

  // Cache meters + facts.
  const N = d.now || {}, L = d.limits || {};
  const meter = (name, used, limit) => h('div', { class: 'meter' },
    h('div', { class: 'row' }, h('span', { text: name }), h('span', { text: limit ? `${mb(used)} of ${mb(limit)} · ${pct(used, limit)}` : mb(used) })),
    h('div', { class: 'track', role: 'meter', 'aria-label': name, 'aria-valuemin': 0, 'aria-valuemax': limit || used, 'aria-valuenow': used },
      h('div', { class: 'fill', style: `width:${limit ? Math.max(1, Math.min(100, (used / limit) * 100)) : 0}%` })));
  $('meters').replaceChildren(
    meter('Records (RRset cache)', N['mem.cache.rrset'] || 0, L['rrset-cache-size']),
    meter('Answers (message cache)', N['mem.cache.message'] || 0, L['msg-cache-size']),
  );
  facts($('cache-facts'), [[null, [
    ['Cached answers', full(N['msg.cache.count'])],
    ['Cached records', full(N['rrset.cache.count'])],
    ['Name servers known', full(N['infra.cache.count'])],
    ['DNSSEC keys cached', full(N['key.cache.count'])],
    ['Validator memory', mb(N['mem.mod.validator'] || 0)],
    ['Lookups in progress', full(N['total.requestlist.current.all'])],
  ]]]);

  const tcp = T['num.query.tcp'] || 0, tls = T['num.query.tls'] || 0, https = T['num.query.https'] || 0;
  facts($('more-facts'), [
    ['From Pi-hole', [
      ['Over UDP', full(Math.max(0, q - tcp - tls - https))],
      ['Over TCP', full(tcp)],
      ['Asked for DNSSEC records', full(T['num.query.edns.DO'])],
    ]],
    ['To name servers', [
      ['Queries sent (UDP)', full(T['num.query.udpout'])],
      ['Queries sent (TCP)', full(T['num.query.tcpout'])],
      ['DNSSEC checks run', full(T['num.valops'])],
      ['Answered from NSEC proofs', full((T['num.query.aggressive.NOERROR'] || 0) + (T['num.query.aggressive.NXDOMAIN'] || 0))],
      ['Timed out', full(T['total.num.queries_timed_out'])],
      ['Unexpected replies', full(T['unwanted.replies'])],
    ]],
  ]);

  renderPihole();
  for (const b of document.querySelectorAll('[data-table]')) b.setAttribute('aria-pressed', String(!!state.tables[b.dataset.table]));
  $('updated').textContent = `Updated ${hm.format(new Date())} · refreshes every 30 s`;
  renderMap();
}

function renderServers() {
  const list = state.servers;
  const t = $('servers');
  if (!list) return;
  $('servers-hint').textContent = `${full(list.length)} authoritative servers Unbound has asked recently, slowest first · now`;
  const shown = state.showAllServers ? list : list.slice(0, 10);
  t.replaceChildren(
    h('thead', {}, h('tr', {}, h('th', { text: 'Zone' }), h('th', { class: 'num', text: 'Round trip' }), h('th', { class: 'num', text: 'Timeout' }), h('th', { text: 'Location' }), h('th', { text: 'Server' }), h('th', { text: 'Notes' }))),
    h('tbody', {}, shown.map((sv) => {
      const notes = [];
      if (sv.dnssecLame) notes.push('no DNSSEC');
      else if (sv.lame) notes.push('lame');
      if (sv.timeouts) notes.push(`${sv.timeouts} timeouts`);
      if (!sv.edns) notes.push('no EDNS');
      return h('tr', {},
        h('td', { text: sv.zone === '.' ? '(root)' : sv.zone }),
        h('td', { class: 'num', text: sv.pingMs ? `${sv.pingMs} ms` : '<1 ms' }),
        h('td', { class: 'num muted', text: `${sv.timeoutMs} ms` }),
        h('td', { class: 'muted', text: sv.cc ? [sv.city, sv.cc].filter(Boolean).join(', ') : '–' }),
        h('td', { class: 'mono muted', text: sv.ip }),
        h('td', { class: 'muted', text: notes.join(', ') || '–' }));
    })));
  const more = $('servers-more');
  more.hidden = list.length <= 10;
  more.textContent = state.showAllServers ? 'Show fewer' : `Show all ${full(list.length)}`;
}

// ------------------------------------------------------------------ data

async function load() {
  if (state.loading) return;
  state.loading = true;
  $('content').classList.add('loading');
  try {
    // Pi-hole's long ranges can take seconds on a full log the first time,
    // so Unbound's sections don't wait for them.
    const range = state.range;
    const later = Promise.all([
      fetch(`api/pihole?range=${encodeURIComponent(range)}`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      loadMap(),
      // Auto-refresh replaces only the first page: someone reading older
      // pages keeps them.
      state.log.pages > 1 ? null : loadLog(false, true),
    ]);
    const [ov, sv, world] = await Promise.all([
      fetch(`api/overview?range=${encodeURIComponent(range)}`).then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status)))),
      fetch('api/servers').then((r) => (r.ok ? r.json() : null)).catch(() => null),
      state.world ? state.world : fetch('world.json').then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    state.data = ov;
    if (sv) state.servers = sv.servers || [];
    if (world) state.world = world;
    render();
    renderServers();
    state.loading = false; // a range change from here on starts its own load
    $('content').classList.remove('loading');
    const [ph] = await later;
    if (range !== state.range) return; // the range changed meanwhile
    if (ph) state.ph = ph;
    render();
    renderLog();
  } catch (e) {
    renderStatus(null);
    const n = $('notice');
    n.hidden = false;
    n.dataset.kind = 'bad';
    n.textContent = 'Couldn\'t reach the dashboard server. Showing the last data loaded.';
    return;
  } finally {
    state.loading = false;
    $('content').classList.remove('loading');
  }
  delete $('notice').dataset.kind;
}

function setRange(r) {
  if (r !== state.range) state.ph = null; // don't show another range's numbers
  state.range = r;
  localStorage.setItem('range', r);
  for (const b of $('range').querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.range === r));
  load();
}

// ------------------------------------------------------------------ lookup

async function lookup(e) {
  e.preventDefault();
  const name = $('lookup-name').value.trim(), type = $('lookup-type').value;
  if (!name) return;
  const out = $('lookup-result'), btn = e.submitter || document.querySelector('#lookup-form .primary');
  btn.disabled = true;
  out.replaceChildren(h('p', { class: 'hint result', text: 'Asking Unbound…' }));
  try {
    const checkP = fetch(`api/check?domain=${encodeURIComponent(name)}`).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    const r = await fetch('api/lookup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, type }) });
    const d = await r.json();
    const ck = await checkP;
    if (!r.ok) { out.replaceChildren(h('p', { class: 'result err', text: d.error || 'Lookup failed.' })); return; }
    const badges = [];
    if (ck && ck.available) {
      const deny = (ck.matches || []).find((m) => !m.kind.includes('allow'));
      const allow = (ck.matches || []).find((m) => m.kind.includes('allow'));
      if (ck.blocked) badges.push(h('span', { class: 'badge blocked', title: deny ? deny.source : '' }, icon('x', 'var(--blocked)'), `Blocked by Pi-hole · ${deny ? listName(deny.source) : 'a blocklist'}`));
      else if (allow && deny) badges.push(h('span', { class: 'badge', title: allow.source }, icon('check', 'var(--muted)'), `On a blocklist, but allowed by ${allow.kind === 'allow' ? 'your allow list' : 'an allow rule'}`));
      else badges.push(h('span', { class: 'badge' }, icon('check', 'var(--muted)'), 'Not on any blocklist'));
    }
    const ok = d.rcode === 'NOERROR';
    badges.push(h('span', { class: 'badge' }, icon(ok ? 'check' : d.rcode === 'NXDOMAIN' ? 'x' : 'alert', ok ? 'var(--good)' : d.rcode === 'NXDOMAIN' ? 'var(--muted)' : 'var(--bad)'),
      d.rcode === 'NXDOMAIN' ? 'No such name (NXDOMAIN)' : d.rcode === 'SERVFAIL' ? 'Failed (SERVFAIL)' : ok && !(d.answers || []).length ? 'No records of this type' : d.rcode));
    if (d.bogus) badges.push(h('span', { class: 'badge' }, icon('alert', 'var(--bad)'), 'Failed DNSSEC validation: Unbound refused the answer'));
    else if (d.secure) badges.push(h('span', { class: 'badge' }, icon('lock', 'var(--good)'), 'DNSSEC validated'));
    else badges.push(h('span', { class: 'badge' }, icon('unlock', 'var(--muted)'), 'Not signed with DNSSEC'));
    badges.push(h('span', { class: 'badge' }, icon(d.cached ? 'bolt' : 'clock', 'var(--muted)'), d.cached ? 'From cache' : `Resolved in ${ms(d.timeMs)}`));
    const rows = (d.answers || []).map((a) => h('tr', {},
      h('td', { text: a.type }), h('td', { class: 'mono', style: 'word-break:break-all', text: a.data }), h('td', { class: 'num muted', text: `${full(a.ttl)} s` })));
    out.replaceChildren(h('div', { class: 'result' },
      h('div', { class: 'badges' }, badges),
      rows.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'data' },
        h('thead', {}, h('tr', {}, h('th', { text: 'Type' }), h('th', { text: 'Answer' }), h('th', { class: 'num', text: 'TTL' }))),
        h('tbody', {}, rows))) : null));
  } catch {
    out.replaceChildren(h('p', { class: 'result err', text: 'Couldn\'t reach the dashboard server.' }));
  } finally {
    btn.disabled = false;
  }
}

// ------------------------------------------------------------------ wire up

$('range').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setRange(b.dataset.range); });
$('range').addEventListener('keydown', (e) => {
  const order = ['1h', '24h', '7d', '30d'];
  const i = order.indexOf(state.range);
  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    const next = order[(i + (e.key === 'ArrowRight' ? 1 : order.length - 1)) % order.length];
    setRange(next);
    $('range').querySelector(`[data-range="${next}"]`).focus();
  }
});
for (const b of document.querySelectorAll('[data-table]')) {
  b.addEventListener('click', () => { state.tables[b.dataset.table] = !state.tables[b.dataset.table]; render(); });
}
$('servers-more').addEventListener('click', () => { state.showAllServers = !state.showAllServers; renderServers(); });
$('lookup-form').addEventListener('submit', lookup);

function segKeys(el, onPick) {
  el.addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) onPick(b.dataset.v); });
  el.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const bs = [...el.querySelectorAll('button')];
    const i = bs.findIndex((b) => b.getAttribute('aria-checked') === 'true');
    const n = bs[(i + (e.key === 'ArrowRight' ? 1 : bs.length - 1)) % bs.length];
    onPick(n.dataset.v);
    n.focus();
  });
}
async function refreshMap() {
  mapAuto = true; // a new set of places: fit the view to them again
  if (mapChart.unpin) mapChart.unpin();
  await loadMap();
  renderMap();
  renderLog(); // "Show on map" depends on which names are placed
}
segKeys($('map-filter'), (v) => { state.mapFilter = v; segValue($('map-filter'), v); refreshMap(); });
$('map-device').addEventListener('change', (e) => { state.mapClient = e.target.value; refreshMap(); });
segKeys($('log-filter'), (v) => { state.log.outcome = v; segValue($('log-filter'), v); loadLog(false); });
$('log-device').addEventListener('change', (e) => { state.log.client = e.target.value; loadLog(false); });
let searchT;
$('log-search').addEventListener('input', (e) => {
  clearTimeout(searchT);
  searchT = setTimeout(() => { state.log.q = e.target.value.trim(); loadLog(false); }, 300);
});
$('log-more').addEventListener('click', () => {
  const L = state.log;
  if (L.shown < groupRows(L.rows).length) { L.shown = Infinity; renderLog(); return; }
  L.shown = Infinity; // everything that arrives with the older page
  loadLog(true);
});
$('log').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-domain]');
  if (!b) return;
  if (state.tables.map) { state.tables.map = false; renderMap(); }
  $('chart-map').scrollIntoView({ behavior: reducedMotion.matches ? 'auto' : 'smooth', block: 'center' });
  mapChart.focus(b.dataset.domain);
});
managedLink();
{
  const more = $('unbound-more');
  more.open = localStorage.getItem('resolverDetails') === 'open';
  more.addEventListener('toggle', () => {
    localStorage.setItem('resolverDetails', more.open ? 'open' : 'closed');
    if (more.open) { render(); renderServers(); } // charts measure their width, which is 0 while closed
  });
}

let resizeT;
new ResizeObserver(() => { clearTimeout(resizeT); resizeT = setTimeout(render, 120); }).observe($('content'));
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) load();
});
reducedMotion.addEventListener('change', () => renderMap());
setInterval(() => { if (!document.hidden) load(); }, 30000);

if (!['1h', '24h', '7d', '30d'].includes(state.range)) state.range = '24h';
setRange(state.range);
