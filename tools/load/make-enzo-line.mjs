// Builds tools/load/enzo-line.json, the lap the load test drives: Circuito Enzo's centreline in world coordinates, every 2 m,
// with the car's heading convention (forward = (-sin h, -cos h), car.js), a speed from the bends, and the bridge deck level.
// It is a centreline walk, not a recorded lap: the speed profile is a simple grip/accel/brake model scaled to a ~40 s lap.
// Usage: node tools/load/make-enzo-line.mjs ../copilot-check-enzo   (the site worktree; read only)
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const site = resolve(process.argv[2] || '../copilot-check-enzo');
const { ENZO } = await import(pathToFileURL(`${site}/ecosystem/js/content.js`).href);
const STEP = 2, LEN = ENZO.len, n = Math.round(LEN / STEP);
const pts = [];
for (let i = 0; i < n; i++) {
  const s = (i * LEN) / n, a = ENZO.at(s);
  pts.push({ s, x: a.x, z: a.z, h: Math.atan2(-a.fx, -a.fz) });
}
// Speed: lateral grip limit from the curvature, then accelerate/brake passes round the loop
const GRIP = 16, VMAX = 30, ACC = 7, BRK = 14;
const dh = (a, b) => { let d = b - a; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; return d; };
const v = pts.map((p, i) => { const k = Math.abs(dh(pts[(i - 3 + n) % n].h, pts[(i + 3) % n].h)) / (6 * STEP); return Math.min(VMAX, k > 1e-6 ? Math.sqrt(GRIP / k) : VMAX); });
for (let pass = 0; pass < 3; pass++) {
  for (let i = 0; i < n; i++) { const j = (i + 1) % n; v[j] = Math.min(v[j], Math.sqrt(v[i] ** 2 + 2 * ACC * STEP)); }
  for (let i = n - 1; i >= 0; i--) { const j = (i + 1) % n; v[i] = Math.min(v[i], Math.sqrt(v[j] ** 2 + 2 * BRK * STEP)); }
}
// The bridge: where the line crosses itself, the first pass is on the deck (bridge.over = "first") for bridge.run metres
let cross = null;
for (let i = 0; i < n && !cross; i++) for (let j = i + 60; j < n; j++) if (Math.hypot(pts[i].x - pts[j].x, pts[i].z - pts[j].z) < STEP * 0.75) { cross = [i, j]; break; }
const run = ENZO.bridge?.run ?? 46, over = cross ? (ENZO.bridge?.over === 'second' ? cross[1] : cross[0]) : null;
const lapS = v.reduce((t, x) => t + STEP / x, 0);
const r1 = x => Math.round(x * 10) / 10, r2 = x => Math.round(x * 100) / 100;
const out = { track: 'enzo-v1', source: 'centreline walk of ENZO (site ecosystem/js/content.js), 2 m steps, modelled speeds', len: r1(LEN), lapS: r1(lapS), step: STEP,
  p: pts.map((p, i) => { const row = [r1(p.x), r1(p.z), r2(p.h), r1(v[i])]; if (over != null && Math.abs(i - over) * STEP <= run / 2) row.push(1); return row; }) };
writeFileSync(new URL('./enzo-line.json', import.meta.url), JSON.stringify(out));
console.log(`enzo-line.json: ${n} points, ${r1(LEN)} m, modelled lap ${r1(lapS)} s, deck ${cross ? 'found' : 'not found'}, max |x,z| ${r1(Math.max(...pts.map(p => Math.hypot(p.x, p.z))))} m`);
