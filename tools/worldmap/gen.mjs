// Builds web/static/world.json: Natural Earth 1:110m countries (public
// domain), projected with Equal Earth into a 1000-wide viewBox, as one SVG
// path. The page projects points with the same formula (app.js: equalEarth).
//
//   node tools/worldmap/gen.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = JSON.parse(readFileSync(join(here, 'ne_110m_admin_0_countries.geojson'), 'utf8'));

// Equal Earth (Šavrič, Patterson & Jenny 2018), unit sphere.
const A1 = 1.340264, A2 = -0.081106, A3 = 0.000893, A4 = 0.003796, M = Math.sqrt(3) / 2;
function equalEarth(lon, lat) {
  const l = (lon * Math.PI) / 180, p = (lat * Math.PI) / 180;
  const t = Math.asin(M * Math.sin(p)), t2 = t * t, t6 = t2 * t2 * t2;
  const x = (l * Math.cos(t)) / (M * (A1 + 3 * A2 * t2 + t6 * (7 * A3 + 9 * A4 * t2)));
  const y = t * (A1 + A2 * t2 + t6 * (A3 + A4 * t2));
  return [x, y];
}

// Frame: full longitude range; latitude from 84°N down to 58°S (Antarctica is
// left out: nothing resolves there and it takes a fifth of the height).
const W = 1000;
const xMax = equalEarth(180, 0)[0];
const yTop = equalEarth(0, 84)[1], yBot = equalEarth(0, -58)[1];
const S = W / (2 * xMax);
const H = Math.round((yTop - yBot) * S);
const proj = (lon, lat) => {
  const [x, y] = equalEarth(lon, Math.max(-58, lat));
  return [(x + xMax) * S, (yTop - y) * S];
};

const r1 = (v) => Math.round(v * 10) / 10;
let d = '';
for (const f of src.features) {
  if (f.properties.ISO_A2_EH === 'AQ' || f.properties.NAME === 'Antarctica') continue;
  const g = f.geometry;
  const polys = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
  for (const poly of polys) {
    for (const ring of poly) {
      let prev = '';
      ring.forEach(([lon, lat], i) => {
        const [x, y] = proj(lon, lat);
        const pt = `${r1(x)} ${r1(y)}`;
        if (pt === prev) return;
        d += (i === 0 ? 'M' : 'L') + pt;
        prev = pt;
      });
      d += 'Z';
    }
  }
}
const out = { w: W, h: H, frame: { xMax, yTop, scale: S, minLat: -58 }, d };
writeFileSync(join(here, '../../web/static/world.json'), JSON.stringify(out));
console.log(`world.json: ${W}×${H}, path ${(d.length / 1024).toFixed(0)} KB`);
