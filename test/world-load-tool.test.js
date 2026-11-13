// The load tool's rules (tools/load/world-load-lib.mjs): the room and key it connects with, the hosts it may reach, and
// when a run stops on its own.
import test from 'node:test'; import assert from 'node:assert/strict';
import { socketUrl, hostAllowed, abortWhy, mainUrl, presenceUrl, startRefusal, mainWatchRefusal, MAIN_PING_P95_MS, BUSY_MAX } from '../tools/load/world-load-lib.mjs';

const K = '0123456789abcdef';

test('socketUrl: room=load takes its key from LOAD_KEY, never from the command line', () => {
  assert.equal(socketUrl('ws://127.0.0.1:8787/ws?room=load', { LOAD_KEY: K }), `ws://127.0.0.1:8787/ws?room=load&key=${K}`);
  assert.equal(socketUrl('wss://w.example/ws?room=load', { LOAD_KEY: K }), `wss://w.example/ws?room=load&key=${K}`);
  assert.throws(() => socketUrl('ws://127.0.0.1:8787/ws?room=load', {}), /LOAD_KEY/);
  assert.throws(() => socketUrl('ws://127.0.0.1:8787/ws?room=load', { LOAD_KEY: 'short' }), /LOAD_KEY/);
  assert.throws(() => socketUrl(`ws://127.0.0.1:8787/ws?room=load&key=${K}`, { LOAD_KEY: K }), /key/, 'a key in --url would land in shell history');
  assert.equal(socketUrl('ws://127.0.0.1:8787/ws', {}), 'ws://127.0.0.1:8787/ws', 'the main room needs no key (and sends no x-load-ip)');
});

test('hostAllowed: localhost only, unless --remote-ok', () => {
  for (const u of ['ws://127.0.0.1:8787/ws', 'ws://localhost:8787/ws', 'ws://[::1]:8787/ws']) assert.equal(hostAllowed(u, false), true, u);
  assert.equal(hostAllowed('wss://copilot-world.example.workers.dev/ws?room=load', false), false);
  assert.equal(hostAllowed('wss://copilot-world.example.workers.dev/ws?room=load', true), true);
});

test('abortWhy: stop at the first step where ping p95 passes 500 ms, relay p95 passes 1 s, or the server closes with anything but 1000', () => {
  const ok = { rttMs: { p95: 500 }, relayMs: { p95: 1000 }, serverClosed: {} };
  assert.equal(abortWhy(ok), null);
  assert.equal(abortWhy({ ...ok, serverClosed: { 1000: 3 } }), null);
  assert.match(abortWhy({ ...ok, rttMs: { p95: 501 } }), /ping p95 501 ms/);
  assert.match(abortWhy({ ...ok, relayMs: { p95: 1200 } }), /relay p95 1200 ms/);
  assert.match(abortWhy({ ...ok, serverClosed: { '1008 flood': 2, 1000: 1 } }), /1008 flood ×2/);
  assert.match(abortWhy({ ...ok, serverClosed: { 1006: 1 } }), /1006/);
  assert.equal(abortWhy({ ...ok, rttMs: { p95: null }, relayMs: { p95: null } }), null, 'no samples is no reason');
});

test('the main-room watch (review I1.2): a plain socket on main, no key, no room; /presence on the same host', () => {
  assert.equal(mainUrl('wss://w.example/ws?room=load'), 'wss://w.example/ws');
  assert.equal(mainUrl('ws://127.0.0.1:8787/ws?room=load&key=' + K + '&x=1'), 'ws://127.0.0.1:8787/ws?x=1');
  assert.equal(presenceUrl('wss://w.example/ws?room=load'), 'https://w.example/presence');
  assert.equal(presenceUrl('ws://127.0.0.1:8787/ws?room=load'), 'http://127.0.0.1:8787/presence');
  assert.equal(MAIN_PING_P95_MS, 250);
  const ok = { rttMs: { p95: 10 }, relayMs: { p95: 100 }, serverClosed: {}, main: { pingMs: { p95: 250 }, refused: false, closed: null } };
  assert.equal(abortWhy(ok), null);
  assert.match(abortWhy({ ...ok, main: { ...ok.main, pingMs: { p95: 251 } } }), /main room ping p95 251 ms/);
  assert.match(abortWhy({ ...ok, main: { ...ok.main, refused: true } }), /main room refused/);
  assert.match(abortWhy({ ...ok, main: { ...ok.main, closed: '1001 paused' } }), /main room closed the watch socket \(1001 paused\)/);
  assert.equal(abortWhy({ ...ok, main: null }), null, 'no watch (a local run with --no-main-watch)');
  // --no-main-watch is for local runs only
  assert.equal(mainWatchRefusal({ remote: false, noMainWatch: true }), null);
  assert.match(mainWatchRefusal({ remote: true, noMainWatch: true }), /local runs only/);
  assert.equal(mainWatchRefusal({ remote: true, noMainWatch: false }), null);
});

test('a remote run starts only while the main room holds 3 or fewer, unless --busy-ok (review I1.3)', () => {
  assert.equal(BUSY_MAX, 3);
  assert.equal(startRefusal({ online: 3, remote: true, busyOk: false }), null);
  assert.match(startRefusal({ online: 4, remote: true, busyOk: false }), /4 people .* more than 3/);
  assert.equal(startRefusal({ online: 40, remote: true, busyOk: true }), null);
  assert.equal(startRefusal({ online: 40, remote: false, busyOk: false }), null, 'local: no real visitors');
  assert.match(startRefusal({ online: null, remote: true, busyOk: false }), /could not read/);
});

test('--observer: one socket in the load room for the whole run; the report says whether it was ever closed, with code, reason and when', async () => {
  const { observerReport } = await import('../tools/load/world-load-lib.mjs');
  assert.equal(observerReport({ joined: true, closes: [] }), 'observer: in the load room for the whole run, never closed');
  assert.equal(observerReport({ joined: false, closes: [] }), 'observer: never got its ok');
  assert.equal(observerReport({ joined: true, closes: [{ code: 1001, reason: 'closed', when: 'the end of the 200-driver step' }] }),
    'observer: CLOSED 1 time: 1001 closed at the end of the 200-driver step');
  assert.match(observerReport({ joined: true, closes: [{ code: 1006, reason: '', when: 'the gap after 100' }, { code: 1001, reason: 'closed', when: 'step 150' }] }), /CLOSED 2 times: 1006 at the gap after 100; 1001 closed at step 150/);
});

// ── Real-trace replay (13 Nov 2026): the generator's cars move smoothly along the line, and say where they truly were ──
test('lineAt: a point on the Enzo line by distance, interpolated between its 2 m points (the cars no longer jump 2 or 4 m a pose)', async () => {
  const { lineAt } = await import('../tools/load/world-load-lib.mjs');
  const L = { len: 4, step: 2, p: [[0, 0, 0, 10], [0, -2, 0.2, 20]] }; // two points; the lap closes back to the first
  assert.deepEqual(lineAt(L, 0, 0), { x: 0, z: 0, h: 0, v: 10, l: 0 });
  const mid = lineAt(L, 1, 0);
  assert.ok(Math.abs(mid.z + 1) < 1e-9 && Math.abs(mid.h - 0.1) < 1e-9 && Math.abs(mid.v - 15) < 1e-9, JSON.stringify(mid));
  const wrap = lineAt(L, 5, 0); // 5 m is 1 m into the lap again
  assert.ok(Math.abs(wrap.z + 1) < 1e-9);
  const off = lineAt(L, 0, 4); // 4 m right of the line: right of forward (-sin h, -cos h) at h 0 is +x
  assert.ok(Math.abs(off.x - 4) < 1e-9 && Math.abs(off.z) < 1e-9);
});

test('truthLine: [room id, epoch ms to 0.01, x, z, h, s, l] for each pose sent, the clock the recorder writes as ep', async () => {
  const { truthLine } = await import('../tools/load/world-load-lib.mjs');
  assert.equal(truthLine('ab12cd34', 1763000000123.4567, { t: 'p', x: 1.2, z: -3.4, h: 0.12, s: 30 }), '["ab12cd34",1763000000123.46,1.2,-3.4,0.12,30,0]');
  assert.equal(truthLine('x', 1, { t: 'p', x: 0, z: 0, h: 0, s: 0, l: 1 }), '["x",1,0,0,0,0,1]');
});

test('worstSecond: the most frames in any whole second between two times (the storms\' measure)', async () => {
  const { worstSecond } = await import('../tools/load/world-load-lib.mjs');
  const m = new Map([[10, 5], [11, 900], [12, 40], [20, 5000]]);
  assert.equal(worstSecond(m, 10_000, 13_000), 900);
  assert.equal(worstSecond(m, 10_000, 12_999), 900);
  assert.equal(worstSecond(m, 0, 5_000), 0);
});
