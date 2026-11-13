#!/usr/bin/env node
// Records what one page in the load room receives, for a replay of real network timing through the page's drawing code
// (site qa/smooth-replay.mjs). Its own process, so a load generator beside it does not disturb its timing.
//
//   LOAD_KEY=<16 hex> node tools/load/world-record.mjs --out rec.ndjson [--url ws://127.0.0.1:8787/ws?room=load]
//        [--seconds 600] [--remote-ok] [--origin http://localhost:8766]
//
// It joins the load room as one more socket (x-load-ip "recorder"), says hi as a page that knows `near`, and sends a heartbeat
// pose once a second at Circuito Enzo's start line (tools/load/enzo-line.json, its first point), so the room's near filter gives
// it the cars there. It pings once a second. Every frame it receives is one NDJSON line:
//   { pn, ep, dn, len, m }   pn performance.now() at arrival (ms), ep the same moment as epoch ms (performance.timeOrigin + pn,
//                            sub-ms, the clock world-load's --truth uses), dn Date.now(), len the raw text length, m the message
// The first line is a header { rec: 1, url (no key), at, timeOrigin, pose }, the last a footer { end: 1, frames, pn, ep }.
// Pings it sends are lines { ping: echo, pn, ep }. Stops on SIGINT or after --seconds. Local hosts only unless --remote-ok.
import { createWriteStream, readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { socketUrl, hostAllowed } from './world-load-lib.mjs';

const argv = process.argv.slice(2);
const flag = n => argv.includes('--' + n);
const opt = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d; };
const A = { url: opt('url', 'ws://127.0.0.1:8787/ws?room=load'), out: opt('out', null), seconds: Number(opt('seconds', 600)), remoteOk: flag('remote-ok'), origin: opt('origin', 'http://localhost:8766'), zone: opt('zone', 'hub') };
if (!A.out) { console.error('--out <file.ndjson> is required'); process.exit(2); }
if (!hostAllowed(A.url, A.remoteOk)) { console.error(`refusing ${new URL(A.url).hostname}: local only without --remote-ok`); process.exit(2); }
let wsUrl;
try { wsUrl = socketUrl(A.url); } catch (e) { console.error(e.message); process.exit(2); }

const LINE = JSON.parse(readFileSync(new URL('./enzo-line.json', import.meta.url), 'utf8'));
const [sx, sz, sh] = LINE.p[0]; // the start line
const ep = pn => performance.timeOrigin + pn;
const out = createWriteStream(A.out);
const write = o => out.write(JSON.stringify(o) + '\n');
write({ rec: 1, url: A.url, at: new Date().toISOString(), timeOrigin: performance.timeOrigin, pose: { x: sx, z: sz, h: sh }, zone: A.zone });

let frames = 0, timers = [], stopping = false;
const ws = new WebSocket(wsUrl, { headers: { origin: A.origin, 'user-agent': 'world-record', 'x-load-ip': 'recorder' } });
ws.addEventListener('open', () => {
  ws.send(JSON.stringify({ t: 'hi', v: 1, name: 'Recorder', zone: A.zone, raceTracks: true, near: true, batch: true }));
  timers.push(setInterval(() => { try { ws.send(JSON.stringify({ t: 'p', x: sx, z: sz, h: sh, s: 0 })); } catch { /* closing */ } }, 1000));
  timers.push(setInterval(() => { const pn = performance.now(); try { ws.send(JSON.stringify({ t: 'ping', echo: pn })); write({ ping: pn, pn, ep: ep(pn) }); } catch { /* closing */ } }, 1000));
  console.log(`recording ${A.url} into ${A.out}`);
});
ws.addEventListener('message', ev => {
  const pn = performance.now(), dn = Date.now(), raw = String(ev.data);
  let m = null; try { m = JSON.parse(raw); } catch { /* kept as null */ }
  frames++;
  write({ pn, ep: ep(pn), dn, len: raw.length, m });
});
ws.addEventListener('close', ev => { if (!stopping) { console.log(`closed by the room: ${ev.code} ${ev.reason}`); write({ closed: ev.code, reason: ev.reason, pn: performance.now() }); stop(); } });
ws.addEventListener('error', () => {});
function stop() {
  if (stopping && !out.writable) return;
  stopping = true;
  timers.forEach(t => clearInterval(t));
  try { ws.close(1000, 'done'); } catch { /* gone */ }
  const pn = performance.now();
  write({ end: 1, frames, pn, ep: ep(pn) });
  out.end(() => { console.log(`${frames} frames written to ${A.out}`); process.exit(0); });
}
process.on('SIGINT', stop);
setTimeout(stop, A.seconds * 1000);
