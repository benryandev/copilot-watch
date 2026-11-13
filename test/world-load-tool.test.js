// The load tool's rules (tools/load/world-load-lib.mjs): the room and key it connects with, the hosts it may reach, and
// when a run stops on its own.
import test from 'node:test'; import assert from 'node:assert/strict';
import { socketUrl, hostAllowed, abortWhy } from '../tools/load/world-load-lib.mjs';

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
